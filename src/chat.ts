/**
 * The conversation layer. Two LLM calls per question:
 *
 *  1. ROUTE  (fast model)  - turn the AE's question into a structured request: which view(s),
 *                            which accounts, which owner. Deterministic fallbacks cover failures.
 *  2. ANSWER (corti-s1)    - answer using ONLY the context the engine produced for that request.
 *
 * The model never sees raw tables and never computes numbers; every figure it can quote is
 * already in the context, labelled with its source and confidence.
 */
import { chat, type ChatMessage } from "../lib/corti.ts";
import type { Book, Category } from "./engine/book.ts";
import * as V from "./engine/views.ts";

export const ANSWER_MODEL = process.env.ANSWER_MODEL ?? "corti-s1";
export const ROUTER_MODEL = process.env.ROUTER_MODEL ?? "corti-s1-instant";
// corti-s1 at default effort spent its whole budget "thinking" (25s+, empty answer, then a slow retry);
// at low effort it answers in ~3-4s with the same grounded quality, because the engine already did the reasoning.
export const ANSWER_EFFORT = (process.env.ANSWER_EFFORT ?? "low") as "low" | "high" | "max";

export type Intent =
  | "briefing" | "account" | "churn" | "pipeline" | "expansion" | "hidden" | "renewals" | "last_week"
  | "per_owner" | "data_quality" | "compare" | "add_note" | "add_task" | "other";

export interface Route { intents: Intent[]; accounts: string[]; owner: string | null; note_text?: string | null; task_title?: string | null; due_date?: string | null }

export interface Turn { role: "user" | "assistant"; content: string }

export interface ChatRequest { message: string; history: Turn[]; owner: string | null; focus: string[] }
export interface ProposedWrite { kind: "note" | "task"; accountId: string; accountName: string; text: string; dueDate?: string | null }
export interface ChatResponse { reply: string; route: Route; focus: string[]; contextChars: number; proposal: ProposedWrite | null; model: string }

const INTENTS: Intent[] = ["briefing", "account", "churn", "pipeline", "expansion", "hidden", "renewals", "last_week", "per_owner", "data_quality", "compare", "add_note", "add_task", "other"];

function routerPrompt(book: Book): string {
  return `You route questions from a sales Account Executive (AE) to data views. Reply with ONLY a JSON object, no prose:
{"intents": [...], "accounts": [...], "owner": null, "note_text": null, "task_title": null, "due_date": null}

intents (one or more):
- briefing: what to focus on today / priorities / where to start / top accounts
- account: about one or more specific accounts (put their names or ids in "accounts")
- churn: customers at risk of leaving, unhappy customers, falling usage
- pipeline: deals at risk, deals closing soon, stalled deals, forecast
- expansion: upsell, growth, ready to expand, running out of balance
- hidden: using the product but not in pipeline / prospects or lost accounts with usage
- renewals: contracts ending / upcoming renewals
- last_week: what happened / changed recently / last week / this week
- per_owner: comparison across AEs / top accounts per rep / team view
- data_quality: duplicates, data problems, accounts missing from CRM, how reliable the data is
- compare: why is X ranked above Y / compare accounts (put both in "accounts")
- add_note: the AE wants to save a note on an account (put the note text in "note_text")
- add_task: the AE wants to create a follow-up task (title in "task_title", date YYYY-MM-DD in "due_date" if given)
- other: anything else

"accounts": account names or ids exactly as written by the user; if they say "it/that account/them", use the accounts currently in focus.
"owner": one of ${V.owners(book).join(", ")} if the user names an AE or says "my accounts" while an owner is selected, else null.
Today is ${book.today}.`;
}

function fallbackRoute(text: string): Route {
  const t = text.toLowerCase();
  const intents: Intent[] = [];
  const has = (re: RegExp) => re.test(t);
  if (has(/today|focus|priorit|start|top|standup|attention/)) intents.push("briefing");
  if (has(/churn|risk of (leaving|losing)|unhappy|leav|falling|drop/)) intents.push("churn");
  if (has(/deal|pipeline|clos|forecast|stall/)) intents.push("pipeline");
  if (has(/upsell|expan|grow/)) intents.push("expansion");
  if (has(/renew|contract.*end/)) intents.push("renewals");
  if (has(/last week|this week|happened|changed|recent/)) intents.push("last_week");
  if (has(/duplicate|data quality|missing|reliab/)) intents.push("data_quality");
  if (has(/each (ae|rep)|per (ae|rep)|team|everyone/)) intents.push("per_owner");
  if (has(/\bnote\b/) && has(/add|save|log|record/)) intents.push("add_note");
  if (has(/task|remind/) && has(/add|create|set/)) intents.push("add_task");
  return { intents: intents.length ? intents : ["other"], accounts: [], owner: null };
}

async function route(book: Book, req: ChatRequest): Promise<Route> {
  const focusNames = req.focus.map((id) => book.accounts.find((a) => a.id === id)?.name).filter(Boolean);
  const recent = req.history.slice(-4).map((t) => `${t.role}: ${t.content.slice(0, 300)}`).join("\n");
  try {
    const r = await chat({
      model: ROUTER_MODEL, temperature: 0, maxTokens: 400,
      messages: [
        { role: "system", content: routerPrompt(book) },
        { role: "user", content: `Selected AE: ${req.owner ?? "none (whole book)"}\nAccounts in focus: ${focusNames.join(", ") || "none"}\nRecent conversation:\n${recent || "(none)"}\n\nQuestion: ${req.message}` },
      ],
    }, { timeoutMs: 30_000 });
    const json = JSON.parse(r.content.slice(r.content.indexOf("{"), r.content.lastIndexOf("}") + 1));
    const intents = (Array.isArray(json.intents) ? json.intents : []).filter((i: string) => INTENTS.includes(i as Intent)) as Intent[];
    return { intents: intents.length ? intents : fallbackRoute(req.message).intents, accounts: Array.isArray(json.accounts) ? json.accounts.map(String) : [],
      owner: typeof json.owner === "string" ? json.owner : null, note_text: json.note_text ?? null, task_title: json.task_title ?? null, due_date: json.due_date ?? null };
  } catch {
    return fallbackRoute(req.message);
  }
}

/** Build the CONTEXT block for a route. Deterministic: same question, same facts. */
export function buildContext(book: Book, r: Route, req: ChatRequest): { context: string; focus: string[] } {
  const owner = (r.owner && V.owners(book).includes(r.owner) ? r.owner : null) ?? V.findOwner(book, req.message) ?? req.owner;
  // accounts: named in the question, named by the router, or (for follow-ups) the ones already in focus
  const named = new Map<string, Book["accounts"][number]>();
  for (const a of V.findAccounts(book, req.message)) named.set(a.id, a);
  for (const name of r.accounts) for (const a of V.findAccounts(book, name)) named.set(a.id, a);
  const wantsAccount = r.intents.some((i) => ["account", "compare", "add_note", "add_task"].includes(i));
  if (!named.size && wantsAccount) for (const id of req.focus) { const a = book.accounts.find((x) => x.id === id); if (a) named.set(a.id, a); }

  const parts: string[] = [];
  const add = (s: string) => { if (s && !parts.includes(s)) parts.push(s); };
  for (const i of r.intents) {
    if (i === "briefing") add(V.briefing(book, owner));
    if (["churn", "pipeline", "expansion", "hidden"].includes(i)) add(V.byCategory(book, i as Category, owner));
    if (i === "hidden" && !owner) add(V.dataQuality(book, null).split("\n").filter((l) => l.startsWith("Usage accounts with NO CRM")).join("\n"));
    if (i === "renewals") add(V.renewals(book, owner));
    if (i === "last_week") add(V.lastWeek(book, owner));
    if (i === "per_owner") add(V.perOwner(book));
    if (i === "data_quality") add(V.dataQuality(book, owner));
  }
  for (const a of [...named.values()].slice(0, 4)) add(V.accountDetail(book, a));
  if (!parts.length) add(V.briefing(book, owner)); // "other": give the model the overview so it can still help

  const header = `DATA AS OF ${book.today} (treat this as today). View: ${owner ? `AE ${owner}` : "whole book, all AEs"}. Book: ${book.accounts.length} CRM accounts, 10 AEs.`;
  return { context: `${header}\n\n${parts.join("\n\n")}`, focus: named.size ? [...named.keys()] : req.focus };
}

const ANSWER_RULES = `You are a sales co-pilot for an Account Executive (AE) who has 30 minutes before standup. You help them decide what deserves attention today and why.

Ground rules - follow them strictly:
1. Use ONLY facts in CONTEXT. Never invent accounts, numbers, people, dates or events. If something isn't in CONTEXT, say you don't have that data (e.g. email/call content is not recorded) and say what you do know.
2. Quote the actual numbers and say where they come from: "CRM" (deals, tasks, notes, meetings) or "product data" (usage, contract, alerts).
3. Every account you recommend gets: what's happening → why it matters (money at stake, deadline) → the concrete next action → confidence (high/medium/low) with the reason given in CONTEXT. Never upgrade the confidence CONTEXT gives.
4. Flag data problems when relevant (duplicate CRM records, name-only matches, alerts that disagree with balances, CRM stage contradicting usage).
5. Lead with the answer. Be concise: short bullets, account names in bold, owner in brackets. No preamble, no generic sales advice.
6. Priority order when choosing: keep paying customers first (churn risk), then deals closest to money (MVP before evaluation), then expansion, then hidden pipeline.
7. If asked to save a note or create a task, do NOT claim it is saved. Say: "I've drafted it - press Confirm to save it to the CRM."
8. "Today" is the DATA AS OF date in CONTEXT, not the real calendar date.`;

export async function answer(book: Book, req: ChatRequest): Promise<ChatResponse> {
  const r = await route(book, req);
  const { context, focus } = buildContext(book, r, req);

  // CRM writes are proposed here and only executed when the AE presses Confirm in the UI.
  let proposal: ProposedWrite | null = null;
  const target = book.accounts.find((a) => a.id === focus[0]);
  if (target && r.intents.includes("add_note")) proposal = { kind: "note", accountId: target.id, accountName: target.name, text: r.note_text || req.message };
  if (target && r.intents.includes("add_task")) proposal = { kind: "task", accountId: target.id, accountName: target.name, text: r.task_title || req.message, dueDate: r.due_date ?? null };

  const messages: ChatMessage[] = [
    { role: "system", content: ANSWER_RULES },
    ...req.history.slice(-6).map((t) => ({ role: t.role, content: t.content }) as ChatMessage),
    { role: "user", content: `CONTEXT:\n${context}\n\n${proposal ? `PENDING CRM WRITE (not saved yet): ${proposal.kind} on ${proposal.accountName}: "${proposal.text}"\n\n` : ""}QUESTION: ${req.message}` },
  ];
  // corti-s1 reasons before it answers; if the reasoning uses up the budget the visible answer is empty,
  // so retry once with a larger budget rather than show nothing.
  let res = await chat({ model: ANSWER_MODEL, messages, temperature: 0.2, maxTokens: 4000, reasoningEffort: ANSWER_EFFORT }, { timeoutMs: 120_000 });
  if (!res.content.trim() || res.finishReason === "length") res = await chat({ model: ANSWER_MODEL, messages, temperature: 0.2, maxTokens: 10_000, reasoningEffort: "low" }, { timeoutMs: 180_000 });
  return { reply: res.content.trim() || "(no answer returned - please try again)", route: r, focus, contextChars: context.length, proposal, model: res.model };
}
