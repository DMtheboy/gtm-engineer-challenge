# Data exploration findings

Exploration scripts live in `explore/` (run with `python3 -I explore/<script>.py`).
These read the CRM SQLite file directly for speed; the tool itself goes through the
CRM HTTP API as required.

## "Today"

Both systems stop on **2025-03-14**: the newest CRM activity and the last usage date.
The tool should treat 2025-03-14 as "today", not the wall clock.

## CRM (200 accounts, 10 owners)

| stage | accounts | notes |
|---|---|---|
| customer | 77 | 63 have the templated next step "Execute renewal" |
| evaluation | 48 | open opps worth $10.2M in total |
| mvp | 13 | open opps worth $3.1M in total |
| prospect | 35 | no opps |
| closed_lost | 27 | no opps |

- **Activity is sparse and mostly templated.** There are 267 activities in total. All email
  subjects are one of two strings, and stage changes are generic. The signal lives in a few
  free-text items:
  - **acc_022 CrestlineMedical** has a *negative* meeting (03-08) and the note "Upgrade concerns; AE
    needs to follow up on dissatisfaction."
  - **acc_001 HearthPediatrics** has the note "No response since the security review. Next step unclear."
  - **acc_017 FieldstoneUrgent** has the note "Quiet for a while, low priority."
  - **acc_005 CornerstoneClinical** has the note "Lost on price in Q3. Keep warm."
  - Positive meetings this week at acc_010, acc_004 and acc_021.
  - Unique next steps such as "Propose capacity expansion", "Approve expansion" and
    "Call scheduled for tomorrow".
- **Tasks:** 161 are open. Due dates run from 02-28 to 03-14, so many are overdue as of today.
- **Opportunities:** none are past their close date and none have been stuck for more than 60 days.
  Deal hygiene alone won't surface much.
- **Data quality:**
  - 23 accounts have no domain.
  - There are duplicate accounts: LakeviewMen ×2, PrairieAmbulatory ×2, TrinityRehabilitation ×2,
    WindsorFamily ×2 (two different domains), VeridianSleep ×2 and CrestlineSenior ×2. They often
    have different owners and stages.
  - There is a parent/child hierarchy: **SageMedGroup** has two accounts on the same domain
    (one customer, one in evaluation), plus "- North" and "- West" child accounts with their own
    domains. The children have no usage tenants of their own.

## Analytics (207 customers, 2.2M usage events, 90 days: 2024-12-15 to 2025-03-14)

- **Usage events:** `request` (a count), `tokens` and `transcribe`.
  - Exclude `is_nfr=1` (about 2% of events) and `environment_type='SANDBOX'`.
  - Model, agent, route and language look randomly mixed, with no customer-specific shifts.
    Probably not worth surfacing.
- **Trends are smooth and linear.** Over the last 4 weeks against the prior 8, tenants cluster
  into flat, declining (−25% to −41%) and growing (+50% to +107%). Some tenants went from zero
  to steady usage partway through the window (e.g. ironwoodsurgical, hearthpediatrics, atlashealth).
- **Spikes:** only one real one: lakeviewmen (cust_046) at 3× average on 2025-03-05.
- **Contracts:** 129 tenants have exactly one contract each (credit, prepaid or postpaid) with
  amount, balance, start and end dates.
  - Linear burn (amount − balance over elapsed days) gives a runway. About 15 tenants run out
    more than 6 months before their contract ends, which is an expansion or true-up signal.
  - 21 contracts end within 90 days, which is a renewal signal.
- **Alerts:** 35 alerts triggered between 02-22 and 03-13, all for low credit or low commit balance.
  The usage-spike alert never fired.
  ⚠ **Alert history does not agree with the contracts table.** Alerts fired with balances at
  39–68% remaining, while the thresholds are 15–20%. Treat alerts as a corroborating signal,
  not as ground truth, and say so.
- **API keys:** 137 are inactive. A few tenants revoked most of their keys (cascadehealthnet 4/6,
  unityfamily 3/5, orioncommunity 3/4, novanetwork 3/4). This is weak churn evidence.
- **Tenant names carry suffixes:** `-prod`, `-cloud`, `-trial`, `-sandbox`, `-us`, `-eu`,
  `-holdings`, `-health-group`, or `prod` with no dash. `environment_type` says PRODUCTION even
  for `-trial` tenants. **trinityspecialty-trial, cascadepartners-trial and aspenmedical-sandbox have no
  production usage at all.**

## Joining CRM ↔ analytics

- **The ID numbers are a trap.** `acc_NNN` and `cust_NNN` line up only up to 011. From acc_012 on
  they are off by one, and the duplicates shift them further. Never join on the number.
- **What works:** normalize the CRM domain root (`crestline-medical.example` → `crestlinemedical`)
  and compare it to the analytics `domain` field, the billing email domain, and the customer
  name with its suffix stripped. The CRM name with legal suffixes removed is the fallback.
  This matches **197 of 200 accounts**.
- Cases the tool has to label rather than hide:
  - **Duplicate on both sides (7 pairs).** For example, two LakeviewMen accounts and two lakeviewmen-prod
    tenants. They can't be paired one-to-one with confidence, so the tool should report usage at
    the group level and say it is ambiguous.
  - **Rebrand.** acc_016 PinnacleOutpatient maps to `pinnacleoutpatient-health-group`, whose
    billing email is `@pinnacleoutpatientold.example`. Only the name prefix links them, so
    this is a medium-confidence match.
  - **Multi-region tenant.** acc_011 CrestlineChild maps to `-us` and `-eu`, so sum the two.
  - **Parent/child.** SageMedGroup North and West have no tenant. They roll up under the parent's
    `-holdings` and `-prod` tenants.
  - **Orphan tenants (cust_200–207, 8 of them).** These have usage and contracts but no CRM account:
    meridianwellness, windsorclinics, hearthsurgical, graniteintegrated, windsorpartners,
    brightregional, silverlinesystems and luminaprimary. silverlinesystems and luminaprimary also
    have balance alerts, and graniteintegrated's contract ends in 78 days. That is revenue nobody owns.

## The main insight: CRM stage contradicts product reality

- **26 of 27 `closed_lost` accounts have steady production usage**, some of it growing:
  PrairieContinuum +50%, OrionDiagnostics +72%, VeridianSleep +46%.
- **34 of 35 `prospect` accounts are already using production**, e.g. WindsorEndocrinology
  +53% and RidgelineFamily +41%.

So either the CRM stage is stale, or these are pay-as-you-go users who were never
converted. Either way, the tool shouldn't trust CRM stage alone. **Usage is the better
measure of what is actually happening, and the CRM is the better source for the
relationship and the deal.** Disagreement between the two is itself something to surface.

## Accounts where several signals agree (good test cases for the tool)

| account | signals | read |
|---|---|---|
| acc_022 CrestlineMedical (customer) | negative meeting + "upgrade concerns" note, usage −38%, credit-low alert, 2 overdue tasks | **highest-confidence churn risk** |
| acc_008 CascadePartners (mvp, $1.02M opp, close 04-13) | trial tenant with **zero** prod usage, credit-low alert, contract ends in 50 days | largest deal; the MVP shows no usage |
| acc_002 TrinitySpecialty (eval, $742k, close 04-28) | trial tenant with zero prod usage, 2 overdue tasks | big deal, no product adoption |
| acc_001 HearthPediatrics (eval, $108k) | "no response since security review", but usage doubled since onboarding; contract ends in 81 days | mixed: the champion has gone quiet but the product is in use |
| acc_017 FieldstoneUrgent (prospect) | note says "quiet, low priority", but usage is +74% and there's a credit-low alert | **the CRM note is wrong**, so this is an opportunity |
| acc_005 CornerstoneClinical (closed_lost, "lost on price") | brand-new prod usage last week | re-engagement signal |
| acc_109 IronwoodSurgical (mvp, $166k, close 04-06) | usage +107%, runs out of prepaid balance before contract end, 2 overdue tasks | expansion, but the tasks are slipping |
| acc_016 PinnacleOutpatient (customer + open eval) | usage −37%, matched to a renamed tenant | risk, with a medium-confidence join |
| customer accounts −29% to −41% | AspenCommunity, VanguardMedGroup, FieldstoneNeurology, SolsticeIntegrated, PrimroseCare, CobaltSurgical, LuminaSenior | quiet churn risk; no CRM text supports it |

## Implications for the build

1. Precompute an **account fact sheet** for each account. Join deterministically with an
   explicit match confidence (exact domain / name-only / ambiguous group / none). Store
   computed trends, runway and alerts with the evidence behind each.
2. Score with **transparent rules** (risk, growth, deal urgency, data conflicts), not an LLM.
   The LLM's job is to answer the AE's question using retrieved fact sheets, citing the
   numbers and stating confidence.
3. Treat "today" as 2025-03-14. Exclude NFR and sandbox usage, and label `-trial` tenants as trials.
4. Surface conflicts between the CRM and product usage as their own category.

## Repo hygiene

- `data/analytics/analytics.sqlite` is **537 MB**, well over GitHub's 100 MB file limit. Either
  keep `data/` out of the public repo and document where to put the files, or use Git LFS.
- `.env.local` has been added to `.gitignore`.
