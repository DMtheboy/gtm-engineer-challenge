/**
 * Views = the slices of the book the chat can answer from. Each returns compact, plain text
 * (numbers already computed and labelled with their source) that is handed to the LLM as CONTEXT.
 */
import type { Book, Category, FactSheet } from "./book.ts";
import { CATEGORY_LABEL } from "./book.ts";
import { money, pct } from "./config.ts";

const RISK_CATS: Category[] = ["churn", "pipeline", "expansion", "hidden"];

export function scoped(book: Book, owner?: string | null): FactSheet[] {
  return owner ? book.accounts.filter((a) => a.owner === owner) : book.accounts;
}

export const owners = (book: Book) => [...new Set(book.accounts.map((a) => a.owner).filter(Boolean) as string[])].sort();

/** One-paragraph summary of an account for lists. */
export function line(a: FactSheet, rank?: number): string {
  const lead = a.score.lead;
  const why = a.signals.filter((s) => s.category === lead && s.points > 0).map((s) => `${s.label} (${s.evidence})`).join("; ");
  const support = a.signals.filter((s) => s.category === "support").map((s) => s.label).join(", ");
  const flags = a.signals.filter((s) => s.category === "hygiene").map((s) => s.label).join(", ");
  return [
    `${rank != null ? `#${rank} ` : ""}${a.name} [${a.id}] - owner ${a.owner ?? "unassigned"} - stage ${a.stage} - at stake ${money(a.score.value)} - score ${a.score.total} - ${lead ? CATEGORY_LABEL[lead] : "no actionable signals"} - confidence ${a.confidence.level} (${a.confidence.reasons.join("; ") || "n/a"})`,
    why && `   why: ${why}`,
    support && `   also: ${support}`,
    flags && `   data flags: ${flags}`,
    a.suggestedAction && `   suggested action: ${a.suggestedAction}`,
  ].filter(Boolean).join("\n");
}

/** Full fact sheet for one account. */
export function accountDetail(book: Book, a: FactSheet): string {
  const rank = book.accounts.indexOf(a) + 1;
  const ownerRank = scoped(book, a.owner).indexOf(a) + 1;
  const p = a.product;
  const w = p.weeklyRequests;
  return [
    `ACCOUNT ${a.name} [${a.id}] - overall priority #${rank} of ${book.accounts.length}, #${ownerRank} for ${a.owner}`,
    `CRM: owner ${a.owner}; stage ${a.stage}${a.deal.stageSince ? ` since ${a.deal.stageSince} (${a.deal.daysInStage} days)` : ""}; ICP ${a.icpTier ?? "n/a"}; ${a.industry ?? "industry n/a"}; ${a.employees ?? "?"} employees; domain ${a.domain ?? "none"}; next step "${a.nextStep ?? "none"}"; last contact ${a.lastContact ?? "n/a"} (${a.daysSinceContact ?? "?"} days ago)`,
    `Deals: ${a.deal.opps.length ? a.deal.opps.map((o) => `${o.name} ${money(o.value)} (${o.stage}) closes ${o.closeDate} (${o.daysToClose} days), next step "${o.nextStep ?? "none"}"`).join("; ") : "no open opportunity"}`,
    `Tasks: ${a.tasks.open} open${a.tasks.overdue.length ? `; OVERDUE: ${a.tasks.overdue.map((t) => `"${t.title}" due ${t.due}`).join(", ")}` : ""}${a.tasks.upcoming.length ? `; upcoming: ${a.tasks.upcoming.map((t) => `"${t.title}" ${t.due ?? ""}`).join(", ")}` : ""}`,
    `Engagement: last activity ${a.engagement.lastActivity ?? "n/a"}; emails last 30d: ${a.engagement.inbound30d} in / ${a.engagement.outbound30d} out; last inbound ${a.engagement.lastInbound ?? "none on record"}; meetings: ${a.engagement.meetings.map((m) => `${m.date} ${m.outcome ?? "no outcome"}`).join(", ") || "none"}`,
    `CRM notes: ${a.engagement.notes.map((n) => `${n.date} "${n.text}"`).join(" | ") || "none"}`,
    `Contacts (${a.contacts.count}): ${a.contacts.people.slice(0, 8).map((c) => `${c.name} - ${c.title ?? "?"} (${c.persona ?? "?"})`).join("; ")}`,
    `PRODUCT (matched ${p.match.confidence}: ${p.match.how}${p.match.sharedWith.length ? `; also matched to ${p.match.sharedWith.map((id) => { const o = book.accounts.find((x) => x.id === id); return `${id} ${o?.name ?? ""} owned by ${o?.owner ?? "?"}`; }).join(", ")}` : ""}): usage accounts ${p.tenants.map((t) => `${t.name}${t.isTrial ? " (trial)" : ""}`).join(", ") || "none"}`,
    p.tenants.length ? `Usage: production requests/week, oldest→newest (13 wks to ${book.today}): ${w.join(", ")}; last 4 wks avg ${Math.round(p.recentAvg)}/wk vs prior 8 wks ${Math.round(p.priorAvg)}/wk (${pct(p.change)}); sandbox requests 90d: ${p.sandboxRequests90d}; first prod usage ${p.firstUsage ?? "none"}` : "",
    p.contract ? `Contract: ${money(p.contract.amount)}, balance ${money(p.contract.balance)} (${Math.round((p.contract.usedPct ?? 0) * 100)}% used), ${p.contract.start} → ${p.contract.end} (${p.contract.daysToEnd} days left)${p.contract.runwayDays != null ? `; at current burn the balance lasts ~${p.contract.runwayDays} days` : ""}` : "Contract: none on record",
    `Alerts: ${p.alerts.map((x) => `${x.date} ${x.name}`).join(", ") || "none"}; API keys ${p.apiKeys.active} active / ${p.apiKeys.inactive} inactive`,
    `Last 7 days: ${a.last7Days.join("; ") || "nothing recorded"}`,
    `SIGNALS:`,
    ...a.signals.map((s) => `  - [${s.category}, ${s.source}, ${+s.points.toFixed(2)} pts${s.weak ? ", weak" : ""}] ${s.label}: ${s.evidence}`),
    `SCORE: ${a.score.formula}`,
    `CONFIDENCE: ${a.confidence.level} - ${a.confidence.reasons.join("; ") || "n/a"}`,
    `SUGGESTED ACTION: ${a.suggestedAction ?? "none"}`,
  ].filter(Boolean).join("\n");
}

/** Today's briefing: top 5, best of each other category, watch list. */
export function briefing(book: Book, owner?: string | null, topN = 5): string {
  const list = scoped(book, owner).filter((a) => a.score.total > 0);
  const top = list.slice(0, topN);
  const shown = new Set(top.map((a) => a.id));
  const bestOf = RISK_CATS.map((c) => list.find((a) => a.score.lead === c && !shown.has(a.id))).filter((a): a is FactSheet => !!a);
  bestOf.forEach((a) => shown.add(a.id));
  const watch = list.filter((a) => !shown.has(a.id)).slice(0, 5);
  return [
    `BRIEFING for ${owner ?? "the whole book (all AEs)"} as of ${book.today}. ${list.length} of ${scoped(book, owner).length} accounts have actionable signals.`,
    `TOP ${top.length}:`, ...top.map((a) => line(a, list.indexOf(a) + 1)),
    `BEST OF OTHER CATEGORIES (so nothing important is buried):`, ...bestOf.map((a) => line(a, list.indexOf(a) + 1)),
    `WATCH LIST:`, ...watch.map((a) => `#${list.indexOf(a) + 1} ${a.name} [${a.id}] (${a.owner}, ${a.stage}) - ${a.score.lead ? CATEGORY_LABEL[a.score.lead] : ""}: ${a.signals.filter((s) => s.category === a.score.lead).map((s) => s.label).join(", ")} - confidence ${a.confidence.level}`),
  ].join("\n");
}

export function byCategory(book: Book, cat: Category, owner?: string | null, limit = 10): string {
  const list = scoped(book, owner).filter((a) => a.score.lead === cat || (a.signals.some((s) => s.category === cat && s.points >= 1) && cat !== "hidden"));
  const sorted = list.sort((x, y) => (y.score.lead === cat ? 1 : 0) - (x.score.lead === cat ? 1 : 0) || y.score.total - x.score.total);
  return [`${CATEGORY_LABEL[cat].toUpperCase()} - ${list.length} accounts${owner ? ` for ${owner}` : ""} (showing ${Math.min(limit, list.length)}):`,
    ...sorted.slice(0, limit).map((a) => line(a, book.accounts.indexOf(a) + 1))].join("\n");
}

export function renewals(book: Book, owner?: string | null, days = 90): string {
  const list = scoped(book, owner).filter((a) => a.product.contract?.daysToEnd != null && a.product.contract.daysToEnd >= 0 && a.product.contract.daysToEnd <= days)
    .sort((x, y) => x.product.contract!.daysToEnd! - y.product.contract!.daysToEnd!);
  return [`CONTRACTS ENDING IN ${days} DAYS${owner ? ` for ${owner}` : ""}: ${list.length}`,
    ...list.map((a) => `${a.name} [${a.id}] (${a.owner}, ${a.stage}) - ${money(a.product.contract!.amount)} ends ${a.product.contract!.end} (${a.product.contract!.daysToEnd} days); usage ${pct(a.product.change)}; ${a.engagement.notes.length ? `latest note "${a.engagement.notes[0].text}"` : "no notes"}; overall priority #${book.accounts.indexOf(a) + 1}`)].join("\n");
}

export function lastWeek(book: Book, owner?: string | null): string {
  const list = scoped(book, owner);
  const withEvents = list.filter((a) => a.last7Days.some((e) => !e.startsWith("usage last 7 days")));
  const moves = list.filter((a) => a.product.weeklyRequests.at(-2)).map((a) => {
    const w = a.product.weeklyRequests; return { a, ch: (w.at(-1)! - w.at(-2)!) / w.at(-2)!, w };
  }).filter((x) => Math.abs(x.ch) >= 0.15 && x.w.at(-2)! >= 20).sort((x, y) => x.ch - y.ch);
  return [
    `LAST 7 DAYS (to ${book.today})${owner ? ` for ${owner}` : ""}:`,
    `CRM events and alerts (${withEvents.length} accounts):`,
    ...withEvents.sort((x, y) => y.score.total - x.score.total).map((a) => `- ${a.name} [${a.id}] (${a.owner}, ${a.stage}): ${a.last7Days.filter((e) => !e.startsWith("usage last 7 days")).join("; ")}`),
    `Biggest week-on-week usage moves (production requests, ≥15%):`,
    ...[...new Set([...moves.slice(0, 5), ...moves.slice(-5).reverse()])].map((x) => `- ${x.a.name} [${x.a.id}] (${x.a.owner}): ${x.w.at(-2)} → ${x.w.at(-1)} (${pct(x.ch)})`),
    `Note: weekly usage in this dataset moves smoothly; the 4-week vs 8-week trend in each account is a more reliable signal than one week.`,
  ].join("\n");
}

export function perOwner(book: Book, n = 3): string {
  return [`TOP ${n} PER AE (same scoring):`, ...owners(book).flatMap((o) => {
    const l = scoped(book, o).filter((a) => a.score.total > 0);
    return [`${o} (${scoped(book, o).length} accounts):`, ...l.slice(0, n).map((a, i) => `  ${i + 1}. ${a.name} [${a.id}] ${a.stage}, ${money(a.score.value)}, score ${a.score.total}, ${a.score.lead ? CATEGORY_LABEL[a.score.lead] : ""} (${a.signals.filter((s) => s.category === a.score.lead && s.points >= 1).map((s) => s.label).join(", ")}), confidence ${a.confidence.level}`)];
  })].join("\n");
}

export function dataQuality(book: Book, owner?: string | null): string {
  const list = scoped(book, owner);
  const dups = list.filter((a) => a.product.match.confidence === "ambiguous");
  return [
    `DATA QUALITY. Match of CRM accounts to usage accounts: ${JSON.stringify(book.matchStats)} (high = domain, medium = name only, ambiguous = duplicate CRM records share usage, none = no usage account).`,
    `Possible duplicate CRM records (${dups.length}):`,
    ...dups.map((a) => `- ${a.name} [${a.id}] owner ${a.owner}, stage ${a.stage} ↔ ${a.product.match.sharedWith.map((id) => { const o = book.accounts.find((x) => x.id === id)!; return `${o.name} [${id}] owner ${o.owner}, stage ${o.stage}`; }).join(", ")}${a.engagement.notes.some((n) => /duplicate|same company|same as/i.test(n.text)) ? ` - AE note: "${a.engagement.notes.find((n) => /duplicate|same company|same as/i.test(n.text))!.text}"` : ""}`),
    `No usage account found: ${list.filter((a) => a.product.match.confidence === "none").map((a) => `${a.name} [${a.id}]`).join(", ") || "none"}`,
    owner ? "" : `Usage accounts with NO CRM account (revenue nobody owns): ${book.orphanTenants.map((t) => `${t.name} (${t.recentAvg} req/wk${t.contract ? `, contract ${money(t.contract.amount)} ends ${t.contract.end}` : ""}${t.alerts.length ? ", balance alert" : ""})`).join("; ")}`,
    `Known data caveats: ${book.dataWarnings.join(" ")}`,
  ].filter(Boolean).join("\n");
}

/** Find accounts mentioned in free text by id or (fuzzy) name. */
export function findAccounts(book: Book, text: string): FactSheet[] {
  const t = text.toLowerCase();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const tn = norm(text);
  const hits = new Map<string, FactSheet>();
  for (const id of t.match(/acc_\d{3}/g) ?? []) { const a = book.accounts.find((x) => x.id === id); if (a) hits.set(a.id, a); }
  for (const a of book.accounts) {
    const core = norm(a.name.replace(/\b(group|llc|ltd|inc|healthcare)\b/gi, ""));
    if (core.length >= 5 && tn.includes(core)) hits.set(a.id, a);
  }
  // prefer exact full-name hits when a core name matches several (e.g. "LakeviewMen" -> Group and LLC both kept)
  return [...hits.values()];
}

export function findOwner(book: Book, text: string): string | null {
  const t = text.toLowerCase();
  for (const o of owners(book)) {
    const [first, last] = o.split(".");
    if (t.includes(o) || t.includes(`${first} ${last}`) || new RegExp(`\\b${first}\\b`).test(t)) return o;
  }
  return null;
}
