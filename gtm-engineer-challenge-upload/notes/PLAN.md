# Game plan

Started 13:00 · hard stop 16:00 (3-hour budget) · GitHub push must be done by 16:00.

## Time map

| Time | Block | Output |
|---|---|---|
| 13:00–13:30 ✅ | Setup + first look at the data | Project folder, Corti login working, CSVs and workbooks, `DATA_FINDINGS.md` |
| 13:30–13:50 | **You** review the workbooks; we agree on the priority rules below | Final signal list and ranking order (edit this file) |
| 13:50–14:50 | Build the engine (no LLM yet) | CRM API client (paging, retries, missing fields), analytics queries, CRM↔analytics join with match confidence, rule-based scoring, "fact sheet" per account |
| 14:50–15:20 | Build the conversation | Corti token login in `lib/corti.ts`; chat that answers from the fact sheets, cites the numbers and states confidence; simple web chat page |
| 15:20–15:40 | Test like an AE | Ask 8–10 real questions (see below), fix wrong or vague answers |
| 15:40–16:00 | Write-up and ship | README (approach, assumptions, tradeoffs, next steps), push to a public GitHub repo, send the link |

Rule: if a block overruns by 10 minutes, cut scope (cut from the "nice to have" list) rather than eat into the 15:40 ship block.

## What we're building

A chat tool for an account executive (AE). When it opens, it gives **today's briefing**: the handful
of accounts that most need attention, ranked. Each one comes with:

- **what's happening**: the evidence, with numbers from both systems
- **why it matters**: money at stake and how urgent it is
- **what to do**: a concrete next action
- **how sure we are**: high, medium or low, and why (e.g. "usage match is name-only")

The AE can then ask follow-ups: "tell me about CrestlineMedical", "which renewals are coming up?",
"what changed last week?", "show me only my accounts (jordan.lee)", "why is X ranked above Y?".

Split of work: **plain code finds and scores the signals**, so the numbers are reliable and can be
checked. **The LLM only explains and converses** over those facts. It never invents numbers, and
it says when data is missing or conflicting.

## Priority logic (draft: edit freely)

Ranked by **money at stake × urgency × confidence**, in this order of importance:

1. **Protect existing revenue (churn risk).** Paying customers showing:
   usage falling (last 4 weeks vs the 8 before), a negative meeting or a complaint note, revoked API keys,
   overdue tasks, a contract ending soon with no renewal activity.
   *Example: CrestlineMedical: negative meeting, "upgrade concerns", usage −38%, 2 overdue tasks.*
2. **Save deals about to close (pipeline risk).** Open MVP or evaluation deals closing within ~60 days
   where the product isn't being used, or the champion has gone quiet.
   *Example: CascadePartners: $1.02M MVP closing 04-13, trial account has zero real usage.*
3. **Expansion.** Customers who will run out of contract balance before the contract ends, have
   low-balance alerts, or are growing fast. They need more capacity, so it's an upsell conversation.
   *Example: IronwoodSurgical: usage +107%, prepaid balance runs out months before the contract ends.*
4. **Hidden pipeline (CRM vs reality).** The CRM says prospect or closed-lost, but production usage
   is active or growing. Convert them, or fix the CRM.
   *Example: CornerstoneClinical: "lost on price", started using the product again last week.*
5. **Data hygiene (shown, not ranked).** Duplicate accounts, usage accounts with no CRM owner,
   unsure matches. Mentioned so the AE knows what to trust.

### Stages (in buying order)

`prospect` → `evaluation` (testing whether it fits) → `mvp` (live pilot, one step before buying) → `customer` (paying).
`closed_lost` is the exit. The CRM's own stage changes confirm this order (evaluation → mvp, 13 times).
So an **MVP deal is closer to money than an evaluation**. A shaky MVP is the more urgent of the two.

### How many accounts per day

- **Top 5 "do today"**: each with the reason, the next action and a confidence level. That's what fits in 30 minutes before standup.
- **Then a "watch list" of ~5 more**: one line each.
- Everything else only comes up when asked ("what about my renewals?").
- The AE can filter by owner (10 owners, about 20 accounts each).

### Signal catalogue (what the engine looks for)

| Signal | Source | Feeds priority |
|---|---|---|
| Usage falling (last 4 weeks vs prior 8, ≤ −25%) | product | 1 churn |
| Negative meeting / complaint note | CRM | 1 churn |
| Most API keys revoked | product | 1 churn (weak) |
| Contract ends ≤ 90 days | product | 1 churn / renewal |
| Overdue tasks (due before today, not done) | CRM | 1, 2 (slipping follow-through) |
| No reply from customer (only outbound emails) / days since contact | CRM | 1, 2 |
| Deal closes ≤ 60 days | CRM | 2 pipeline |
| Deal with no production usage (trial or sandbox only) | both | 2 pipeline |
| Long time in stage (e.g. MVP since Aug 2024) | CRM | 2 pipeline |
| Balance runs out before contract end / balance alert | product | 3 expansion |
| Usage growing fast (≥ +50%) | product | 3 expansion |
| CRM says prospect / closed-lost but production usage active | both | 4 hidden pipeline |
| Usage account not in CRM / ambiguous match | both | 5 data hygiene and lower confidence |

Money at stake = contract value for customers, deal value for open opportunities.

### Scoring matrix

```
priority score = value × urgency × signal strength × category weight
```

| Factor | How it's set | Range |
|---|---|---|
| **Value** (money at stake) | `1 + log10(value / $10k)`: $10k → 1, $100k → 2, $1M → 3. A log scale so one huge deal doesn't drown everything | 1 – ~3 |
| **Urgency** (how soon it bites) | Nearest deadline among the account's signals (close date, contract end, balance runs out). Problems happening now (negative meeting, overdue task) count as ≤ 14 days. ≤14 days ×2.0 · ≤30 ×1.75 · ≤60 ×1.5 · ≤90 ×1.25 · later ×1.0 | 1 – 2 |
| **Signal strength** | Sum of the points of each signal found (table below), capped at 8. Product-side points are scaled by match confidence: high ×1 · medium ×0.85 · low/ambiguous ×0.6 | 0 – 8 |
| **Category weight** | Your priority order: churn ×1.3 · pipeline ×1.2 · expansion ×1.0 · hidden pipeline ×0.9 | 0.9 – 1.3 |

Worked example: a medium deal ($150k → value 2.2) closing in 10 days (×2.0) with no product usage (3 points) scores 2.2 × 2 × 3 × 1.2 ≈ 16. A $1M deal (value 3) closing in 4 months (×1.0) with one weak signal (1 point) scores 3 × 1 × 1 × 1.2 ≈ 3.6. The urgent medium deal ranks higher, as it should.

**Signal points** (strong = 3, clear = 2, supporting = 1, weak = 0.5)

| Signal | Points | Category |
|---|---|---|
| Negative meeting in last 30 days | 3 | churn |
| Complaint / concern in a CRM note | 2 | churn |
| Usage down ≥ 25% (≥ 35%: 3 points) | 2–3 | churn |
| Most API keys revoked | 1 | churn |
| Contract ends ≤ 90 days (≤ 45 days: 2 points) | 1–2 | churn (renewal) |
| Open deal with no production usage | 3 | pipeline |
| Deal closes ≤ 60 days | 1 | pipeline |
| Stuck in stage > 60 days (> 120 days: 2 points) | 1–2 | pipeline |
| Overdue tasks | 1 each, max 2 | whichever category leads |
| No customer reply in 30 days (only outbound) | 1 | whichever category leads |
| Balance runs out before contract ends | 2 | expansion |
| Usage up ≥ 50% (customers / MVPs) | 2 | expansion |
| Positive meeting in last 14 days | 1 | expansion / pipeline momentum |
| Balance alert in last 30 days | 0.5 (alerts disagree with balances) | expansion |
| Prospect / closed-lost with real usage (growing ≥ 30% or brand-new usage: 3 points) | 2–3 | hidden pipeline |
| CRM note says "quiet / low priority" but usage is growing | 2 | hidden pipeline |

**Confidence label per account** (shown to the AE):
- **High:** 2+ signals, ideally from both systems, and a domain-level match.
- **Medium:** one strong signal, or a name-only match.
- **Low:** only weak signals (alerts, no reply), or an ambiguous or prefix match. The tool says why.

Confidence drops when: the CRM↔usage match is name-only or ambiguous, the signal comes from alerts
only (alerts don't agree with balances), or the data is old.

## What the AE will ask → what the tool needs

The brief names four kinds of question: **a specific account**, **their book of business**, **what's
risky or ready to grow**, and **what happened last week**. No output format or number of accounts is
prescribed. Each question type maps to a view the engine must provide; the chat routes the question
to the right view and the LLM explains it.

| AE asks | Brief's category | Engine view the chat uses | Status |
|---|---|---|---|
| "What should I focus on today?" | book | Top 5 overall + best of each other category + watch list | ranking ✅, briefing format to build |
| "Tell me about CrestlineMedical" / "what's going on with acc_022?" | specific account | Full fact sheet for one account (find by fuzzy name) | ✅ |
| "Who's at risk of churning?" | risky | Accounts led by churn, sorted by score | ✅ |
| "Which deals closing this month look shaky?" | risky | Pipeline-led accounts, filtered by close date | ✅ |
| "Where can I grow / upsell?" | ready to grow | Expansion-led accounts (balance running out, fast growth) | ✅ |
| "Who's using us but isn't in the pipeline?" | ready to grow | Hidden-pipeline accounts + usage accounts not in the CRM | ✅ |
| "What happened last week?" | last week | Book-wide digest of each account's `last7Days`: new meetings and notes, alerts, tasks gone overdue, biggest usage moves | **to build** (data exists per account) |
| "Show me only my accounts" (jordan.lee) | book | Owner filter on any view | to build (trivial) |
| "Which renewals are coming up?" | risky | Contracts ending ≤ 90 days | ✅ (signal exists) |
| "Why is X ranked above Y?" | trust | Score formula + signals for both | ✅ |
| "How sure are you?" / "where's this from?" | trust | Confidence level + reasons + source system | ✅ |
| "Create a follow-up task for that" | act | CRM `POST /tasks` / note, **only after the AE confirms** | nice to have |
| Something the data can't answer ("what did the CFO say?") | — | Say so plainly; suggest what is known | prompt rule |

## AE questions to test with

1. What should I focus on today?
2. Which customers are at risk of churning, and why?
3. Tell me everything about CrestlineMedical.
4. Which deals closing this quarter look shaky?
5. Where's my best expansion opportunity?
6. What happened in the last week?
7. Show me jordan.lee's accounts only.
8. Why is X above Y?
9. Something it can't know, e.g. "what did the CFO say on the last call?". It should say it doesn't know.

## Nice to have (only if ahead of time)

- Write actions back to the CRM (create a task or note) after the AE confirms
- Filter by owner
- Usage chart per account in the web page

## Decision log (we add to this as we go; it feeds the README)

- 13:15 Treat **2025-03-14** as "today": both systems stop there.
- 13:15 Join CRM and analytics on domain/name, never on ID numbers (they're offset). Keep a match-confidence label.
- 13:20 Corti gives OAuth client credentials, not an API key. Extend `lib/corti.ts` to fetch and refresh the token.
- 13:25 Exclude not-for-resale and sandbox usage; treat `-trial` accounts as trials.
- 13:30 Usage is more reliable than CRM stage (26/27 closed-lost and 34/35 prospect accounts are actively using the product). Show disagreements between them instead of hiding them.
- 13:30 Alert history doesn't agree with contract balances, so use alerts as supporting evidence only.
- 13:35 Keep `data/` out of the public repo (537 MB file > GitHub's limit); reviewers already have it.
- 13:45 Built review workbooks (`explore/build_workbooks.py`) so a human can sanity-check the data before trusting any scoring. Overviews are sorted by money (deal / contract size), with filters on every column.
- 13:45 Priority order confirmed: (1) paying customers about to leave, (2) big deals closing soon that look shaky. Expansion and hidden pipeline come after.
- 13:45 Deliverable: a chat assistant the AE talks to, shown as a local web page. It's read-only by default; any CRM write (task/note) needs the AE to confirm.
- 14:05 Matching rules decided and checked in the workbooks:
  - **high** = domain match: 164 accounts
  - **medium** = name only: 20
  - **ambiguous** = duplicate CRM records sharing usage accounts: 14
  - **none**: 2 (the SageMedGroup North/West child accounts)
  - 8 usage accounts aren't in the CRM at all.
- 14:05 Daily output = top 5 actions + ~5 watch-list accounts. Stage order prospect → evaluation → mvp → customer.
- 14:20 Engine v1 built (`src/engine/`, run with `npm run brief`). Two fixes after the first run:
  - **Strength now counts only the lead category plus supporting signals.** Adding everything together mixed contradictory signals, e.g. usage falling (churn) and balance running out early (expansion).
  - **Confidence now judges only the evidence behind the headline.** "No reply" is weak (0.5 points), since almost every account has one unanswered outbound email.
  - Result: 9 high, 132 medium, 59 low confidence. 31 accounts have nothing actionable.
- 14:20 Hidden-pipeline accounts (e.g. CornerstoneClinical, FieldstoneUrgent) rank low overall because their value is unknown. The briefing should show "the best one from each other category" as well as the overall top 5.
- 14:30 Two views using the same scoring:
  - **Team view:** top 10 across all 10 AEs, each with its owner, for the sales lead and standup.
  - **AE view:** top 3 per AE, which every AE gets (e.g. "I'm jordan.lee").
  The book has 10 owners with 15–29 accounts each, so any AE can use the tool.
- 14:30 Fix: "contract ending soon" now counts as churn only for customers. For evaluation/MVP accounts it's a deal deadline ("current contract ends before the deal is signed").
- 14:30 Finding: duplicate CRM records can split one company between two AEs (LakeviewMen Group → tom.wright, LakeviewMen LLC → maria.chen; both evaluation deals on the same usage). The tool should flag possible double-working.
- 14:35 Duplicates need a human decision, not a guess. Two "LakeviewMen" records may be one company worked by two AEs (together, or by accident), or genuinely two buying units. The data can't tell which. So:
  - the tool **flags** it ("possible duplicate: also matched to acc_010, owned by maria.chen") and lowers confidence;
  - the AE can **record the answer from the chat** ("same company, Tom and Maria are working it together"). This is saved as a CRM note via `POST /accounts/:id/notes`, only after the AE confirms the text;
  - the engine **reads those notes back** and shows the resolution next to the flag, so the next person doesn't have to re-investigate.
  Caveat: the mock CRM keeps writes in memory only, so they're lost when the CRM server restarts. A real CRM would keep them.
- ~14:15 Conversation built:
  - `lib/corti.ts` now supports Corti OAuth client credentials (token cached and refreshed); a plain API key still works. All 11 starter tests pass.
  - Two LLM calls per question. A fast **router** (`corti-s1-instant`) turns the question into views, accounts and owner, with keyword fallbacks if it fails. Then **`corti-s1`** answers using only the context the engine built for those views.
  - The model never sees raw tables or computes numbers.
- ~14:15 UI: a local web page (`npm run challenge` → http://localhost:3002). Engine-ranked cards on the left (no LLM), chat on the right, owner switcher, suggested questions, and a Confirm button for CRM writes.
  - Styled with corti.ai's palette (near-black, lime accent, mono labels) but no logo, so it doesn't pass as an official Corti product.
  - Not a published Claude artifact: an artifact can't reach the local CRM or Corti, so it would only be a static mock-up.
- ~14:20 Test round (6 questions) and fixes:
  - **Truncated answer.** `corti-s1` reasons before answering and can use up its token budget, so we retry with a bigger budget when the answer is empty or cut off.
  - **Duplicate in the "last week" usage moves.** Fixed by de-duplicating.
  - **The "CFO said" trap worked.** It answered "I don't have that data", explained why, and suggested adding the CFO as a CRM contact.
- ~14:25 **Speed fix.** Answers took 60–70 s. At default reasoning effort, `corti-s1` spent its whole 4,000-token budget thinking (25 s, empty answer), then a slow retry ran. At `reasoning_effort: low` it answers in **~3.5 s with the same grounded quality**, because the engine has already done the reasoning. Added a `reasoningEffort` option to `lib/corti.ts`.
- ~14:25 UI additions from AE feedback:
  - **★ Team top 10** badge on an AE's cards when the account is also in the company-wide top 10 that week.
  - A collapsible **"How the ranking works"** panel, so the AE can trust the order without a separate page.
  - The Corti logo, loaded from corti.ai (not copied into the repo), with a "GTM Engineer challenge" tag so it reads as a candidate submission.
- 13:45 Submission is the public GitHub repo link, not a zip: code, README, `notes/` and `explore/` (to show the working), without `data/`.
