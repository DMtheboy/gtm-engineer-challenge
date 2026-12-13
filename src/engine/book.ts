/**
 * Builds the "book of business": one fact sheet per CRM account, joining CRM + product data,
 * detecting signals, and scoring them with the matrix documented in notes/PLAN.md:
 *
 *   priority = value × urgency × signal strength × category weight
 *
 * Everything here is deterministic. The LLM never computes numbers; it only explains these facts.
 */
import { loadCrm, type Account, type CrmAccountBundle } from "./crm.ts";
import { loadAnalytics, type Tenant } from "./analytics.ts";
import { matchAccounts, type Match, type MatchConfidence } from "./match.ts";
import { TODAY_ISO, daysSince, daysUntil, daysBetween, money, pct } from "./config.ts";

export type Category = "churn" | "pipeline" | "expansion" | "hidden" | "support" | "hygiene";
export const CATEGORY_LABEL: Record<Category, string> = {
  churn: "Churn / renewal risk", pipeline: "Deal at risk", expansion: "Expansion", hidden: "Hidden pipeline (CRM vs usage)",
  support: "Supporting", hygiene: "Data quality",
};
const CATEGORY_WEIGHT: Partial<Record<Category, number>> = { churn: 1.3, pipeline: 1.2, expansion: 1.0, hidden: 0.9 };
const MATCH_FACTOR: Record<MatchConfidence, number> = { high: 1, medium: 0.85, low: 0.6, ambiguous: 0.6, none: 0 };

export interface Signal {
  code: string; category: Category; source: "crm" | "product" | "both";
  basePoints: number; points: number; // points = basePoints scaled by match confidence for product signals
  label: string; evidence: string;
  deadlineDays: number | null;        // how soon it bites (0 = now); drives urgency
  weak?: boolean;
}

export interface FactSheet {
  id: string; name: string; owner: string | null; stage: Account["stage"]; icpTier: string | null; industry: string | null;
  employees: number | null; domain: string | null; nextStep: string | null;
  lastContact: string | null; daysSinceContact: number | null;
  deal: {
    openValue: number; accountAmount: number | null; closeDate: string | null;
    opps: { name: string | null; stage: string | null; value: number | null; closeDate: string | null; daysToClose: number | null; nextStep: string | null }[];
    stageSince: string | null; daysInStage: number | null;
  };
  tasks: { open: number; overdue: { title: string | null; due: string; daysOverdue: number }[]; upcoming: { title: string | null; due: string | null }[] };
  engagement: {
    lastActivity: string | null; inbound30d: number; outbound30d: number; lastInbound: string | null;
    meetings: { date: string; outcome: string | null }[]; notes: { date: string; text: string }[];
  };
  contacts: { count: number; people: { name: string; title: string | null; persona: string | null }[] };
  product: {
    match: Match; tenants: { id: string; name: string; isTrial: boolean }[];
    weeklyRequests: number[]; // oldest -> newest, last element = week ending TODAY
    recentAvg: number; priorAvg: number; change: number | null;
    productionActive: boolean; trialOnly: boolean; sandboxRequests90d: number; firstUsage: string | null; lastUsage: string | null;
    contract: null | { amount: number; balance: number; usedPct: number | null; start: string | null; end: string | null; daysToEnd: number | null; runwayDays: number | null; runsOutBeforeEnd: boolean };
    alerts: Tenant["alerts"]; apiKeys: { active: number; inactive: number };
  };
  last7Days: string[];
  signals: Signal[];
  score: { total: number; value: number | null; valueFactor: number; urgencyFactor: number; strength: number; weight: number; lead: Category | null; formula: string };
  confidence: { level: "high" | "medium" | "low"; reasons: string[] };
  suggestedAction: string | null;
}

export interface Book {
  today: string; generatedAt: string; accounts: FactSheet[];
  orphanTenants: { id: string; name: string; recentAvg: number; change: number | null; contract: Tenant["contract"]; alerts: Tenant["alerts"] }[];
  matchStats: Record<MatchConfidence, number>;
  dataWarnings: string[];
}

const ACTIONS: Record<string, string> = {
  NEG_MEETING: "Call the main contact this week: acknowledge the concerns raised and agree a concrete fix/plan.",
  COMPLAINT_NOTE: "Follow up on the concern in the CRM note; get a call with the champion and an exec sponsor.",
  USAGE_DROP: "Book a health check: ask why production usage is falling (team change, competitor, product issue?).",
  RENEWAL_SOON: "Open the renewal conversation now; confirm budget owner and decision date.",
  KEYS_REVOKED: "Check why API keys were revoked; confirm the integration is still in use.",
  NO_PROD_USAGE: "Before pushing to close, verify adoption: who is deploying it, and when does production go live?",
  NOTE_STALLED: "Re-engage the champion directly (call, not email); unblock the stalled step named in the note.",
  STALLED: "Re-qualify the deal: confirm the decision process and a date for the next stage.",
  CLOSE_SOON: "Confirm the close plan: signatories, paperwork, and any open blockers.",
  RUNS_OUT_EARLY: "Start an expansion conversation before their balance runs out: propose more capacity.",
  FAST_GROWTH: "Usage is growing fast: propose an expansion / higher tier while momentum is high.",
  POSITIVE_MEETING: "Strike while it's warm: send the follow-up and propose the next step from the positive meeting.",
  BALANCE_ALERT: "Check the balance alert with the customer; it may be an upsell moment.",
  HIDDEN_ACTIVE: "They're using the product but the CRM says otherwise: reach out and open a deal (or fix the CRM stage).",
  NEW_USAGE: "They've started using the product again: reach out while interest is fresh.",
  NOTE_CONFLICT: "The CRM note looks outdated: usage is growing. Reach out and update the account plan.",
};

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function productView(m: Match, tenants: Map<string, Tenant>): FactSheet["product"] {
  const ts = m.tenantIds.map((id) => tenants.get(id)!).filter(Boolean);
  const weeksNewestFirst = Array.from({ length: 13 }, (_, i) => sum(ts.map((t) => t.weeklyRequests[i] ?? 0)));
  const recentAvg = sum(weeksNewestFirst.slice(0, 4)) / 4;
  const priorAvg = sum(weeksNewestFirst.slice(4, 12)) / 8;
  const cs = ts.map((t) => t.contract).filter((c): c is NonNullable<Tenant["contract"]> => !!c && c.amount != null);
  let contract: FactSheet["product"]["contract"] = null;
  if (cs.length) {
    const amount = sum(cs.map((c) => c.amount ?? 0)), balance = sum(cs.map((c) => c.balance ?? 0));
    const start = cs.map((c) => c.start).filter(Boolean).sort()[0] ?? null;
    const end = cs.map((c) => c.end).filter(Boolean).sort()[0] ?? null;
    const elapsed = daysBetween(start, TODAY_ISO), daysToEnd = daysUntil(end);
    const burnPerDay = elapsed && elapsed > 0 && amount > balance ? (amount - balance) / elapsed : null;
    const runwayDays = burnPerDay ? Math.round(balance / burnPerDay) : null;
    contract = {
      amount, balance, usedPct: amount ? 1 - balance / amount : null, start, end, daysToEnd, runwayDays,
      runsOutBeforeEnd: runwayDays != null && daysToEnd != null && daysToEnd > 0 && runwayDays < daysToEnd - 14,
    };
  }
  return {
    match: m, tenants: ts.map((t) => ({ id: t.id, name: t.name, isTrial: t.isTrial })),
    weeklyRequests: [...weeksNewestFirst].reverse(), recentAvg, priorAvg, change: priorAvg > 0 ? (recentAvg - priorAvg) / priorAvg : null,
    productionActive: recentAvg > 0, trialOnly: ts.length > 0 && ts.every((t) => t.isTrial),
    sandboxRequests90d: sum(ts.map((t) => t.sandboxRequests90d)),
    firstUsage: ts.map((t) => t.firstUsage).filter(Boolean).sort()[0] ?? null,
    lastUsage: ts.map((t) => t.lastUsage).filter(Boolean).sort().at(-1) ?? null,
    contract,
    alerts: ts.flatMap((t) => t.alerts).sort((a, b) => b.date.localeCompare(a.date)),
    apiKeys: { active: sum(ts.map((t) => t.apiKeys.active)), inactive: sum(ts.map((t) => t.apiKeys.inactive)) },
  };
}

function detectSignals(f: Omit<FactSheet, "signals" | "score" | "confidence" | "suggestedAction">): Signal[] {
  const s: Signal[] = [];
  const p = f.product, mf = MATCH_FACTOR[p.match.confidence];
  const add = (x: Omit<Signal, "points">) => s.push({ ...x, points: x.source === "crm" ? x.basePoints : x.basePoints * mf });
  const isCustomer = f.stage === "customer", isDeal = f.deal.opps.length > 0;
  const hasProduct = p.match.confidence !== "none";
  const usageTxt = `${Math.round(p.recentAvg)} prod requests/wk (last 4 wks) vs ${Math.round(p.priorAvg)}/wk (prior 8 wks), ${pct(p.change)}`;

  // ---- churn / renewal (CRM sentiment)
  for (const m of f.engagement.meetings) {
    const ago = daysSince(m.date)!;
    if (m.outcome === "negative" && ago <= 30) add({ code: "NEG_MEETING", category: "churn", source: "crm", basePoints: 3, label: "Negative meeting", evidence: `Meeting on ${m.date} marked negative (${ago} days ago)`, deadlineDays: 0 });
  }
  for (const n of f.engagement.notes) {
    const ago = daysSince(n.date)!;
    if (/concern|dissatisf|complain|unhappy|frustrat|cancel|churn|escalat/i.test(n.text) && ago <= 60)
      add({ code: "COMPLAINT_NOTE", category: "churn", source: "crm", basePoints: 2, label: "Concern in CRM note", evidence: `Note ${n.date}: "${n.text}"`, deadlineDays: 0 });
    if (/no response|unclear|stalled|gone quiet|ghost/i.test(n.text) && isDeal && ago <= 60)
      add({ code: "NOTE_STALLED", category: "pipeline", source: "crm", basePoints: 2, label: "Deal stalled (CRM note)", evidence: `Note ${n.date}: "${n.text}"`, deadlineDays: 14 });
    if (/low priority|quiet/i.test(n.text) && hasProduct && p.change != null && p.change >= 0.3)
      add({ code: "NOTE_CONFLICT", category: "hidden", source: "both", basePoints: 2, label: "CRM note contradicts usage", evidence: `Note ${n.date} says "${n.text}" but usage is ${pct(p.change)} (${Math.round(p.recentAvg)} req/wk)`, deadlineDays: null });
  }

  // ---- churn / renewal (product)
  if (hasProduct && (isCustomer || f.stage === "mvp") && p.change != null && p.change <= -0.25 && p.priorAvg >= 20)
    add({ code: "USAGE_DROP", category: "churn", source: "product", basePoints: p.change <= -0.35 ? 3 : 2, label: "Usage falling", evidence: usageTxt, deadlineDays: 30 });
  if (hasProduct && p.apiKeys.inactive >= 2 && p.apiKeys.inactive >= p.apiKeys.active)
    add({ code: "KEYS_REVOKED", category: "churn", source: "product", basePoints: 1, label: "API keys revoked", evidence: `${p.apiKeys.inactive} of ${p.apiKeys.active + p.apiKeys.inactive} API keys inactive`, deadlineDays: null });
  if (p.contract?.daysToEnd != null && p.contract.daysToEnd >= 0 && p.contract.daysToEnd <= 90 && f.stage !== "closed_lost")
    add({ code: "RENEWAL_SOON", category: isCustomer ? "churn" : "pipeline", source: "product", basePoints: p.contract.daysToEnd <= 45 ? 2 : 1,
      label: isCustomer ? "Contract ending soon" : "Current contract ends before the deal is signed", evidence: `Contract (${money(p.contract.amount)}) ends ${p.contract.end}, in ${p.contract.daysToEnd} days`, deadlineDays: p.contract.daysToEnd });

  // ---- pipeline
  for (const o of f.deal.opps) {
    if (o.daysToClose != null && o.daysToClose >= 0 && o.daysToClose <= 60)
      add({ code: "CLOSE_SOON", category: "pipeline", source: "crm", basePoints: 1, label: "Closing soon", evidence: `${o.name ?? "Deal"} (${money(o.value)}, ${o.stage}) closes ${o.closeDate}, in ${o.daysToClose} days`, deadlineDays: o.daysToClose });
  }
  if (isDeal && hasProduct && !p.productionActive) {
    const nearest = Math.min(...f.deal.opps.map((o) => o.daysToClose ?? 999));
    add({ code: "NO_PROD_USAGE", category: "pipeline", source: "product", basePoints: 3, label: "Open deal, no production usage",
      evidence: `No production usage in the last 4 weeks${p.trialOnly ? `; only a trial account (${p.tenants.map((t) => t.name).join(", ")}) with ${p.sandboxRequests90d} sandbox requests in 90 days` : ""}`,
      deadlineDays: nearest === 999 ? null : nearest });
  }
  if (isDeal && f.deal.daysInStage != null && f.deal.daysInStage > 60)
    add({ code: "STALLED", category: "pipeline", source: "crm", basePoints: f.deal.daysInStage > 120 ? 2 : 1, label: `Long time in ${f.stage}`, evidence: `In ${f.stage} since ${f.deal.stageSince} (${f.deal.daysInStage} days)`, deadlineDays: null });

  // ---- expansion
  if (p.contract?.runsOutBeforeEnd)
    add({ code: "RUNS_OUT_EARLY", category: "expansion", source: "product", basePoints: 2, label: "Balance runs out before contract end",
      evidence: `${Math.round((p.contract.usedPct ?? 0) * 100)}% of ${money(p.contract.amount)} used; at the current burn the balance (${money(p.contract.balance)}) lasts ~${p.contract.runwayDays} days, contract ends in ${p.contract.daysToEnd}`,
      deadlineDays: p.contract.runwayDays });
  if (hasProduct && (isCustomer || f.stage === "mvp") && p.change != null && p.change >= 0.5 && p.recentAvg >= 20)
    add({ code: "FAST_GROWTH", category: "expansion", source: "product", basePoints: 2, label: "Usage growing fast", evidence: usageTxt, deadlineDays: null });
  for (const m of f.engagement.meetings)
    if (m.outcome === "positive" && daysSince(m.date)! <= 14)
      add({ code: "POSITIVE_MEETING", category: isCustomer ? "expansion" : "pipeline", source: "crm", basePoints: 1, label: "Positive meeting", evidence: `Positive meeting on ${m.date}`, deadlineDays: 7 });
  const recentAlert = p.alerts.find((a) => daysSince(a.date)! <= 30);
  if (recentAlert)
    add({ code: "BALANCE_ALERT", category: "expansion", source: "product", basePoints: 0.5, weak: true, label: "Balance alert",
      evidence: `"${recentAlert.name}" alert on ${recentAlert.date}${p.contract ? ` (contract shows ${Math.round((1 - (p.contract.usedPct ?? 0)) * 100)}% balance left; alerts don't always agree with balances)` : ""}`, deadlineDays: null });

  // ---- hidden pipeline: CRM says not a customer, product says otherwise
  if ((f.stage === "prospect" || f.stage === "closed_lost") && hasProduct && p.productionActive) {
    if (p.priorAvg === 0)
      add({ code: "NEW_USAGE", category: "hidden", source: "product", basePoints: 3, label: `New usage from a ${f.stage} account`, evidence: `Production usage started recently (first: ${p.firstUsage}); ${Math.round(p.recentAvg)} req/wk`, deadlineDays: null });
    else if (p.recentAvg >= 50)
      add({ code: "HIDDEN_ACTIVE", category: "hidden", source: "product", basePoints: p.change != null && p.change >= 0.3 ? 3 : 2, label: `CRM says ${f.stage}, but they use the product`, evidence: usageTxt, deadlineDays: null });
  }

  // ---- supporting
  if (f.tasks.overdue.length)
    add({ code: "OVERDUE_TASKS", category: "support", source: "crm", basePoints: Math.min(2, f.tasks.overdue.length), label: "Overdue tasks",
      evidence: f.tasks.overdue.map((t) => `"${t.title}" due ${t.due} (${t.daysOverdue}d overdue)`).join("; "), deadlineDays: 90 });
  if ((isDeal || isCustomer) && f.engagement.outbound30d > 0 && f.engagement.inbound30d === 0)
    add({ code: "NO_REPLY", category: "support", source: "crm", basePoints: 0.5, weak: true, label: "No reply from customer", evidence: `${f.engagement.outbound30d} outbound email(s) in 30 days, no inbound reply${f.engagement.lastInbound ? ` (last inbound ${f.engagement.lastInbound})` : ""}`, deadlineDays: null });

  // ---- data quality (no points, but shown and lowers confidence)
  if (p.match.confidence === "ambiguous")
    add({ code: "AMBIGUOUS_MATCH", category: "hygiene", source: "both", basePoints: 0, label: "Duplicate CRM records", evidence: `Usage account(s) ${p.tenants.map((t) => t.name).join(", ")} are also matched to ${p.match.sharedWith.join(", ")}; usage shown is combined`, deadlineDays: null });
  if (p.match.confidence === "none")
    add({ code: "NO_USAGE_ACCOUNT", category: "hygiene", source: "both", basePoints: 0, label: "No usage account found", evidence: "No analytics customer matches this account's domain or name", deadlineDays: null });
  if (p.match.confidence === "low")
    add({ code: "WEAK_MATCH", category: "hygiene", source: "both", basePoints: 0, label: "Uncertain usage match", evidence: `Matched by ${p.match.how}: ${p.tenants.map((t) => t.name).join(", ")}`, deadlineDays: null });
  return s;
}

function urgencyFactor(days: number | null): number {
  if (days == null) return 1;
  return days <= 14 ? 2 : days <= 30 ? 1.75 : days <= 60 ? 1.5 : days <= 90 ? 1.25 : 1;
}

function score(f: FactSheet): Pick<FactSheet, "score" | "confidence" | "suggestedAction"> {
  const s = f.signals.filter((x) => x.points > 0);
  const byCat = new Map<Category, number>();
  for (const x of s) if (CATEGORY_WEIGHT[x.category]) byCat.set(x.category, (byCat.get(x.category) ?? 0) + x.points);
  const order: Category[] = ["churn", "pipeline", "expansion", "hidden"];
  const lead = [...byCat.entries()].sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0]))[0]?.[0] ?? null;

  const value = f.stage === "customer"
    ? Math.max(f.product.contract?.amount ?? 0, f.deal.openValue, f.deal.accountAmount ?? 0) || null
    : f.stage === "evaluation" || f.stage === "mvp"
      ? (f.deal.openValue || f.deal.accountAmount || null)
      : (f.product.contract?.amount ?? null);
  const valueFactor = 1 + Math.log10(Math.max(value ?? 10_000, 10_000) / 10_000);
  const deadlines = s.filter((x) => x.category === lead && x.deadlineDays != null).map((x) => x.deadlineDays!);
  const support = s.filter((x) => x.category === "support" && x.deadlineDays != null).map((x) => x.deadlineDays!);
  const urgency = Math.max(urgencyFactor(deadlines.length ? Math.min(...deadlines) : null), urgencyFactor(support.length ? Math.min(...support) : null));
  // strength counts the lead category plus supporting signals; other categories are context, not added
  // (e.g. "usage falling" and "balance runs out early" point in opposite directions)
  const strength = Math.min(8, s.filter((x) => x.category === lead || x.category === "support").reduce((a, x) => a + x.points, 0));
  const weight = lead ? CATEGORY_WEIGHT[lead]! : 0;
  const total = lead ? valueFactor * urgency * strength * weight : 0;

  // confidence
  const reasons: string[] = [];
  const core = s.filter((x) => x.category === lead);               // the evidence behind the headline
  const strong = core.filter((x) => x.basePoints >= 2);
  const sources = new Set(core.flatMap((x) => (x.source === "both" ? ["crm", "product"] : [x.source])));
  const leansOnProduct = s.some((x) => x.category === lead && x.source !== "crm");
  let level: "high" | "medium" | "low" =
    strong.length >= 2 || (strong.length >= 1 && sources.size === 2) ? "high" : strong.length >= 1 ? "medium" : "low";
  if (strong.length === 0) reasons.push("no strong signal behind the headline, only supporting ones");
  if (strong.length >= 2) reasons.push(`${strong.length} strong signals`);
  if (sources.size === 2) reasons.push("CRM and product data point the same way");
  else if (sources.size === 1) reasons.push(`evidence from ${[...sources][0] === "crm" ? "CRM only" : "product data only"}`);
  const mc = f.product.match.confidence;
  if (leansOnProduct && (mc === "ambiguous" || mc === "low")) { level = "low"; reasons.push(`usage match is ${mc} (${f.product.match.how})`); }
  else if (leansOnProduct && mc === "medium" && level === "high") { level = "medium"; reasons.push("usage matched by company name only"); }
  if (lead && s.filter((x) => x.category === lead).every((x) => x.weak)) { level = "low"; reasons.push("lead signal is a balance alert, which doesn't always match contract data"); }
  if (value == null && lead) reasons.push("money at stake unknown (no deal or contract value)");

  const top = [...s].filter((x) => ACTIONS[x.code]).sort((a, b) => (b.category === lead ? 1 : 0) - (a.category === lead ? 1 : 0) || b.points - a.points)[0];
  return {
    score: {
      total: Math.round(total * 10) / 10, value, valueFactor: Math.round(valueFactor * 100) / 100, urgencyFactor: urgency,
      strength: Math.round(strength * 10) / 10, weight, lead,
      formula: lead ? `value ${valueFactor.toFixed(2)} (${value == null ? "unknown" : money(value)}) × urgency ${urgency} × strength ${strength.toFixed(1)} × ${lead} weight ${weight} = ${total.toFixed(1)}` : "no actionable signals",
    },
    confidence: { level, reasons },
    suggestedAction: top ? ACTIONS[top.code] : null,
  };
}

function factSheet(b: CrmAccountBundle, m: Match, tenants: Map<string, Tenant>): FactSheet {
  const a = b.account;
  const openOpps = b.opportunities.filter((o) => o.status === "open");
  const stageChange = b.activities.find((x) => x.type === "stage_change" && x.to === a.stage);
  const stageSince = stageChange?.timestamp.slice(0, 10) ?? openOpps.map((o) => o.lastStageChangeAt?.slice(0, 10)).filter(Boolean).sort()[0] ?? null;
  const openTasks = b.tasks.filter((t) => !t.completed);
  const within = (ts: string, days: number) => (daysSince(ts) ?? 999) <= days;
  const emails = b.activities.filter((x): x is Extract<typeof x, { type: "email" }> => x.type === "email");
  const product = productView(m, tenants);

  const last7: string[] = [];
  for (const x of b.activities.filter((x) => within(x.timestamp, 7))) {
    const d = x.timestamp.slice(0, 10);
    if (x.type === "email") last7.push(`${d}: ${x.direction} email`);
    if (x.type === "meeting") last7.push(`${d}: meeting (${x.outcome ?? "no outcome"})`);
    if (x.type === "note") last7.push(`${d}: note "${x.text ?? ""}"`);
    if (x.type === "stage_change") last7.push(`${d}: stage ${x.from ?? "?"} → ${x.to ?? "?"}`);
  }
  for (const al of product.alerts.filter((x) => within(x.date, 7))) last7.push(`${al.date}: ${al.name} alert`);
  for (const t of openTasks.filter((t) => t.dueDate && t.dueDate < TODAY_ISO && within(t.dueDate, 7))) last7.push(`${t.dueDate}: task "${t.title}" became overdue`);
  const w = product.weeklyRequests;
  if (w.at(-2)) last7.push(`usage last 7 days: ${w.at(-1)} prod requests vs ${w.at(-2)} the week before (${pct((w.at(-1)! - w.at(-2)!) / w.at(-2)!)})`);

  const base = {
    id: a.id, name: a.name, owner: a.ownerId, stage: a.stage, icpTier: a.icpTier, industry: a.industry, employees: a.employeeCount,
    domain: a.domain, nextStep: a.nextStep, lastContact: a.lastContactAt?.slice(0, 10) ?? null, daysSinceContact: daysSince(a.lastContactAt),
    deal: {
      openValue: sum(openOpps.map((o) => o.value ?? 0)), accountAmount: a.opportunityAmount, closeDate: a.closeDate,
      opps: openOpps.map((o) => ({ name: o.name, stage: o.stage, value: o.value, closeDate: o.closeDate, daysToClose: daysUntil(o.closeDate), nextStep: o.nextStep })),
      stageSince, daysInStage: daysSince(stageSince),
    },
    tasks: {
      open: openTasks.length,
      overdue: openTasks.filter((t) => t.dueDate && t.dueDate < TODAY_ISO).map((t) => ({ title: t.title, due: t.dueDate!, daysOverdue: daysSince(t.dueDate)! })),
      upcoming: openTasks.filter((t) => !t.dueDate || t.dueDate >= TODAY_ISO).map((t) => ({ title: t.title, due: t.dueDate })),
    },
    engagement: {
      lastActivity: b.activities[0]?.timestamp.slice(0, 10) ?? null,
      inbound30d: emails.filter((e) => e.direction === "inbound" && within(e.timestamp, 30)).length,
      outbound30d: emails.filter((e) => e.direction === "outbound" && within(e.timestamp, 30)).length,
      lastInbound: emails.find((e) => e.direction === "inbound")?.timestamp.slice(0, 10) ?? null,
      meetings: b.activities.filter((x) => x.type === "meeting").map((x) => ({ date: x.timestamp.slice(0, 10), outcome: (x as { outcome?: string | null }).outcome ?? null })),
      notes: b.activities.filter((x) => x.type === "note").map((x) => ({ date: x.timestamp.slice(0, 10), text: (x as { text?: string | null }).text ?? "" })),
    },
    contacts: { count: b.contacts.length, people: b.contacts.map((c) => ({ name: c.name, title: c.title, persona: c.persona })) },
    product, last7Days: last7,
  };
  const signals = detectSignals(base);
  const f = { ...base, signals } as FactSheet;
  return { ...f, ...score(f) };
}

export async function buildBook(): Promise<Book> {
  const [crm, tenantList] = await Promise.all([loadCrm(), Promise.resolve().then(() => loadAnalytics())]);
  const tenants = new Map(tenantList.map((t) => [t.id, t]));
  const { byAccount, byTenant } = matchAccounts(crm.bundles.map((b) => b.account), tenantList);
  const accounts = crm.bundles.map((b) => factSheet(b, byAccount.get(b.account.id)!, tenants)).sort((x, y) => y.score.total - x.score.total);
  const matchStats = { high: 0, medium: 0, low: 0, ambiguous: 0, none: 0 } as Record<MatchConfidence, number>;
  for (const m of byAccount.values()) matchStats[m.confidence]++;
  const orphanTenants = tenantList.filter((t) => !byTenant.has(t.id)).map((t) => {
    const r = sum(t.weeklyRequests.slice(0, 4)) / 4, p = sum(t.weeklyRequests.slice(4, 12)) / 8;
    return { id: t.id, name: t.name, recentAvg: Math.round(r), change: p ? (r - p) / p : null, contract: t.contract, alerts: t.alerts };
  });
  return {
    today: TODAY_ISO, generatedAt: new Date().toISOString(), accounts, orphanTenants, matchStats,
    dataWarnings: [
      ...crm.errors.map((e) => `CRM fetch problem: ${e}`),
      "Alert history doesn't always agree with contract balances; alerts are treated as weak evidence.",
      "CRM stage is often out of date relative to product usage (most prospects and closed-lost accounts use the product).",
      "Email content isn't available (subjects are generic), so sentiment comes only from meeting outcomes and notes.",
    ],
  };
}
