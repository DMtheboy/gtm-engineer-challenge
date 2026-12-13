# AE Co-Pilot: what deserves attention today, and why

A conversational tool for an account executive with 30 minutes before standup. It opens with
**today's briefing**: the accounts that most need attention, ranked, each with the evidence, the money
at stake, a next action and a confidence level. The AE can then ask anything about one account, their
book, what's risky, where to grow or what happened last week. It can draft a CRM note or task, which
is saved only after the AE presses **Confirm**.

> The original challenge brief is in [`CHALLENGE.md`](./CHALLENGE.md).

![AE Co-Pilot: ranked cards on the left, chat on the right (noah.patel view)](docs/screenshot.jpg)

## Run it

```bash
npm install
cp .env.example .env.local        # add the Corti credentials (API key OR client id/secret)
# place the supplied analytics DB at data/analytics/analytics.sqlite (537 MB, not in this repo)
npm run challenge                 # → open http://localhost:3002
```

`npm run challenge` starts the mock CRM on :3001 if it isn't already running, builds the book (about 6 s)
and serves the web app.

| Command | What it does |
|---|---|
| `npm run challenge` | The AE co-pilot (web chat + ranked cards) |
| `npm run brief -- --top 10 [--owner jordan.lee]` | The same ranking in the terminal, no LLM; writes `out/book.json` |
| `npm test` | Starter tests + unit tests for the CRM↔analytics join |

## How it works

```
CRM API (paged, retried) ─┐                          ┌─ ranked cards (no LLM)
                          ├─ join ─ signals ─ score ─┤
analytics SQLite ─────────┘   (fact sheet per        └─ chat: router (corti-s1-instant)
                               account, with sources)       → facts for that question
                                                            → answer (corti-s1)
```

**Code finds and scores the signals. The LLM only explains them.** Every number the AE sees is
computed in `src/engine/` and can be checked. The model gets a compact, pre-computed context for
the question asked (a few thousand characters, not raw tables). It is told to cite only those facts,
name the source system, keep the engine's confidence level, and say when something isn't in the data.

1. **Load** (`crm.ts`, `analytics.ts`): every CRM resource through the HTTP API. This includes paging,
   retries with backoff on 5xx/429/network errors, and safe fallbacks for missing fields. Usage counts
   production, non-NFR requests per week over 13 weeks; sandbox and trial tenants are kept apart.
2. **Join** (`match.ts`): there is no shared key, and the `acc_`/`cust_` numbers drift apart from 012
   onwards. Accounts are matched on domain (including billing/owner email domain), then name with legal
   suffixes stripped, then name prefix. Each match carries a label:
   - **high**: domain match (164 accounts)
   - **medium**: name only (20)
   - **ambiguous**: duplicate CRM records share one usage account (14)
   - **none**: no match (2)

   8 usage accounts aren't in the CRM at all; they are reported as hidden pipeline or data issues.
3. **Signals** (`book.ts`): each is tagged with its source and points:

   | Category | Signals |
   |---|---|
   | Churn | negative meeting, complaint note, usage down ≥25%, keys revoked, renewal close |
   | Deal at risk | open deal with no production usage, closing ≤60 days, stuck in stage, current contract ending before the deal is signed |
   | Expansion | balance runs out before contract end, usage up ≥50% |
   | Hidden pipeline | CRM says prospect or closed-lost but production usage is real |
   | Supporting | overdue tasks, no customer reply |
4. **Score**: `value × urgency × signal strength × category weight`.
   - **Value**: log scale, so one $1M deal doesn't drown everything.
   - **Urgency**: from the nearest real deadline.
   - **Strength**: the leading category's points plus supporting points. Product-side points are scaled
     down when the match is weak.
   - **Category weight**: follows the priority order (1) keep paying customers ×1.3, (2) save deals
     closest to money ×1.2, (3) expansion ×1.0, (4) hidden pipeline ×0.9.
5. **Confidence**: based only on the evidence behind the headline.
   - **High**: several strong signals, or CRM and product data agree.
   - **Medium**: one system only, or a name-only match.
   - **Low**: weak signals only, or a duplicate or uncertain match.

   The reason is shown on every card.
6. **Conversation** (`src/chat.ts`):
   - **Routing**: a fast router call turns the question into views (briefing, account, churn, pipeline,
     expansion, hidden, renewals, last week, per-AE, data quality, compare, add note/task), accounts
     and owner. If it fails, a keyword fallback takes over.
   - **Answering**: `corti-s1` (low reasoning effort, ~3–4 s) writes the answer as what's happening
     → why it matters → next action → confidence.
   - **Follow-ups**: the accounts in focus carry over, so "tell me more about that one" works.
7. **UI** (`src/ui/index.html`): one page with no build step.
   - **Left**: the ranked cards, with a 13-week usage sparkline per card.
   - **Right**: the chat, with suggested questions.
   - **Owner switcher**: narrows both sides to one AE's accounts. A **★ Team top 10** badge marks an
     AE's account that is also in the whole team's top 10.
   - **"How the ranking works"**: a fold-out panel explaining the formula.

## Key assumptions

- **"Today" is 2025-03-14**, the last date in both datasets (`AS_OF` to override).
- **Usage is more trustworthy than CRM stage.** 26 of 27 closed-lost and 34 of 35 prospect accounts
  are actively using the product. Those disagreements are surfaced as hidden pipeline, not hidden.
- **Stage order** is prospect → evaluation → mvp → customer; the CRM's own stage history confirms it.
  An MVP deal is closer to money than an evaluation.
- **Money at stake** is the contract value for customers and the deal value for open opportunities.
- **Alerts are weak evidence**: alert history often disagrees with contract balances.
- **"An AE"**: the book has 200 accounts across 10 owners (15–29 each). The tool works for any of
  them (owner switcher, or "I'm jordan.lee…") and for the sales lead (whole book, top 3 per AE).

## Tradeoffs

- **Rules over a learned model.** The weights are hand-set and explainable, not trained; there is no
  outcome data to learn from. The weights are easy to tune in `book.ts`.
- **Context per question, not RAG or tools.** The router picks pre-built views and the answer model
  sees only those. This is predictable and grounded, but a question outside the views gets a generic
  context. Tool-calling would be the next step.
- **Book built once at start-up** (~6 s) and rebuilt after a CRM write or on refresh. Fine for 200
  accounts; it would need incremental loading at scale.
- **Duplicates are flagged, not merged.** Whether "LakeviewMen Group" and "LakeviewMen LLC" are one
  company worked by two AEs is a human decision. The AE can record it as a CRM note from the chat.
  The mock CRM keeps writes in memory only.
- **Low reasoning effort** for answers. At default effort `corti-s1` took 25–70 s and sometimes
  returned nothing; at low effort it takes ~3.5 s, with the same quality because the engine has
  already done the reasoning.
- **UI**: one static page. Polish wasn't the goal; it is styled with Corti's palette.

## What I'd do next

1. **Close the loop on AE feedback.** Have the engine read resolution notes ("same company") back
   into matching and confidence. Let the AE snooze or dismiss a card with a reason, and use those
   reasons to tune the weights.
2. **Evaluate answers properly.** Build a fixed set of AE questions with expected facts, and check
   automatically that every number in an answer appears in the context (catches hallucination).
3. **Tool-calling instead of a router**, so the model can request more facts mid-answer, still only
   from engine functions.
4. **Signals from text.** Use a Corti model to classify CRM notes and meeting summaries (sentiment,
   competitor mentions, champion leaving) instead of keyword rules.
5. **Weekly diff.** Show what moved into or out of the top 10 since last week, and why.
6. **Production basics.** Persist the book, refresh incrementally, add auth, push to Slack or email
   at 8:30.

## Repo map

| Path | What's there |
|---|---|
| `src/engine/` | CRM client, analytics queries, join, signals and scoring, views |
| `src/chat.ts`, `src/server.ts`, `src/ui/` | Conversation layer and web app |
| `lib/corti.ts` | Corti client, extended with OAuth client-credentials and `reasoningEffort` |
| `notes/DATA_FINDINGS.md` | What the data exploration found |
| `notes/PLAN.md` | Plan, scoring matrix and timestamped decision log |
| `explore/` | Python scripts used to explore the data and build review spreadsheets |

Built in about 3 hours with Claude Code as the agentic tooling. Inside the tool, only Corti models are used.
