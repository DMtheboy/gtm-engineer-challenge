/**
 * Web server for the AE co-pilot. Serves the chat page and a small JSON API.
 * Starts the mock CRM automatically if it isn't already running, then builds the book.
 */
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBook, CATEGORY_LABEL, type Book } from "./engine/book.ts";
import { CRM_BASE, crmPost } from "./engine/crm.ts";
import { owners, scoped } from "./engine/views.ts";
import { answer, ANSWER_MODEL, type ChatRequest } from "./chat.ts";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PORT = Number(process.env.PORT ?? 3002);

async function crmUp(): Promise<boolean> {
  try { return (await fetch(`${CRM_BASE}/health`)).ok; } catch { return false; }
}

async function ensureCrm(): Promise<void> {
  if (await crmUp()) return;
  console.log(`CRM not reachable at ${CRM_BASE} - starting the mock CRM...`);
  const child = spawn(process.execPath, ["--env-file-if-exists=.env.local", "--import", "tsx", "mock-crm/server.ts"], { cwd: ROOT, stdio: "ignore" });
  process.on("exit", () => child.kill());
  for (let i = 0; i < 40; i++) { if (await crmUp()) return; await new Promise((r) => setTimeout(r, 250)); }
  throw new Error(`Could not start or reach the mock CRM at ${CRM_BASE}`);
}

let book: Book | null = null;
let building: Promise<Book> | null = null;
async function getBook(force = false): Promise<Book> {
  if (book && !force) return book;
  if (!building) building = buildBook().then((b) => { book = b; building = null; return b; }).catch((e) => { building = null; throw e; });
  return building;
}

/** Card data for the side panel: deterministic, straight from the engine (no LLM). */
function cards(b: Book, owner: string | null, n = 10) {
  return scoped(b, owner).filter((a) => a.score.total > 0).slice(0, n).map((a) => ({
    teamRank: b.accounts.indexOf(a) + 1, // position across the whole book; ≤ 10 = in this week's team top 10
    id: a.id, name: a.name, owner: a.owner, stage: a.stage, score: a.score.total, value: a.score.value,
    lead: a.score.lead, leadLabel: a.score.lead ? CATEGORY_LABEL[a.score.lead] : null, confidence: a.confidence.level,
    confidenceWhy: a.confidence.reasons.join("; "),
    why: a.signals.filter((s) => s.category === a.score.lead && s.points >= 1).map((s) => s.label),
    flags: a.signals.filter((s) => s.category === "hygiene").map((s) => s.label),
    action: a.suggestedAction, weekly: a.product.weeklyRequests, formula: a.score.formula,
  }));
}

export function createServer() {
  const app = new Hono();
  app.get("/", (c) => c.html(readFileSync(resolve(ROOT, "src/ui/index.html"), "utf8")));
  app.get("/api/meta", async (c) => {
    const b = await getBook();
    return c.json({ today: b.today, owners: owners(b), matchStats: b.matchStats, accounts: b.accounts.length, model: ANSWER_MODEL, warnings: b.dataWarnings });
  });
  app.get("/api/cards", async (c) => c.json(cards(await getBook(), c.req.query("owner") || null)));
  app.post("/api/chat", async (c) => {
    const body = (await c.req.json()) as Partial<ChatRequest>;
    if (!body.message?.trim()) return c.json({ error: "empty message" }, 400);
    try {
      const res = await answer(await getBook(), { message: body.message, history: body.history ?? [], owner: body.owner ?? null, focus: body.focus ?? [] });
      return c.json(res);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });
  // CRM writes happen only here, after the AE pressed Confirm on a drafted note/task.
  app.post("/api/confirm", async (c) => {
    const p = (await c.req.json()) as { kind: "note" | "task"; accountId: string; text: string; dueDate?: string | null; ownerId?: string | null };
    if (!p.accountId || !p.text?.trim()) return c.json({ error: "accountId and text required" }, 400);
    try {
      const saved = p.kind === "note"
        ? await crmPost(`/accounts/${encodeURIComponent(p.accountId)}/notes`, { text: p.text })
        : await crmPost("/tasks", { accountId: p.accountId, title: p.text, ownerId: p.ownerId ?? undefined, dueDate: p.dueDate ?? undefined });
      await getBook(true); // re-read so the new note/task shows up in answers
      return c.json({ ok: true, saved });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });
  app.post("/api/refresh", async (c) => { await getBook(true); return c.json({ ok: true }); });
  return app;
}

export async function startServer(): Promise<void> {
  await ensureCrm();
  console.log("Building the book of business (CRM API + analytics)...");
  const t0 = Date.now();
  const b = await getBook();
  console.log(`Ready: ${b.accounts.length} accounts scored in ${Date.now() - t0} ms (data as of ${b.today}).`);
  serve({ fetch: createServer().fetch, port: PORT });
  console.log(`\n  AE co-pilot running at http://localhost:${PORT}\n`);
}
