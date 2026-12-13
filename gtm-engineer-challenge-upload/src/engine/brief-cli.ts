/**
 * Deterministic check of the engine, no LLM: `npm run brief [-- --top 10] [-- --owner jordan.lee]`.
 * Prints the ranked accounts with their score breakdown and writes the full book to out/book.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { buildBook, CATEGORY_LABEL } from "./book.ts";
import { money } from "./config.ts";

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : undefined; };
const top = Number(arg("top") ?? 10);
const owner = arg("owner");

const t0 = Date.now();
const book = await buildBook();
mkdirSync("out", { recursive: true });
writeFileSync("out/book.json", JSON.stringify(book, null, 2));

const list = book.accounts.filter((a) => !owner || a.owner === owner);
console.log(`Book as of ${book.today} · ${book.accounts.length} accounts · built in ${Date.now() - t0} ms · match: ${JSON.stringify(book.matchStats)}`);
const byLead = new Map<string, number>();
for (const a of list) if (a.score.lead) byLead.set(a.score.lead, (byLead.get(a.score.lead) ?? 0) + 1);
console.log(`Accounts with actionable signals by lead category: ${[...byLead].map(([k, v]) => `${k} ${v}`).join(" · ")}\n`);

list.slice(0, top).forEach((a, i) => {
  console.log(`${i + 1}. ${a.name} (${a.id}) · ${a.stage} · owner ${a.owner} · score ${a.score.total} · confidence ${a.confidence.level}`);
  console.log(`   ${a.score.lead ? CATEGORY_LABEL[a.score.lead] : "-"} · at stake ${money(a.score.value)} · ${a.score.formula}`);
  for (const s of a.signals) console.log(`   - [${s.category}${s.points ? ` +${+s.points.toFixed(2)}` : ""}] ${s.label}: ${s.evidence}`);
  console.log(`   → ${a.suggestedAction}`);
  console.log(`   confidence: ${a.confidence.reasons.join("; ")}\n`);
});
if (book.orphanTenants.length)
  console.log(`Usage accounts with no CRM account (${book.orphanTenants.length}): ${book.orphanTenants.map((t) => `${t.name} (${t.recentAvg} req/wk${t.contract ? `, contract ${money(t.contract.amount)}` : ""}${t.alerts.length ? ", alert" : ""})`).join(", ")}`);
