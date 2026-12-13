"""Build two human-readable workbooks for browsing the data (needs openpyxl):

  data/Sales_CRM.xlsx          - CRM: one-row-per-account overview + every CRM table with names joined in
  data/Product_Analytics.xlsx  - Analytics: one-row-per-customer overview with a weekly usage heatmap + tables

These are a static snapshot for *looking at* the data, not a model: overview columns are
computed here in Python from the other tabs (no live formulas), as noted on each Read me tab.
"today" is 2025-03-14, the last date present in both systems.
"""
import os, re, sqlite3, datetime as dt
from collections import defaultdict
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.formatting.rule import ColorScaleRule, CellIsRule
from openpyxl.utils import get_column_letter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TODAY = dt.date(2025, 3, 14)
FONT = "Arial"
HDR_FILL = PatternFill("solid", fgColor="1F3864")
STAGE_FILL = {  # soft fills so the stage column reads at a glance
    "customer": "C6EFCE", "mvp": "DDEBF7", "evaluation": "FFF2CC", "prospect": "EDEDED", "closed_lost": "F8CBAD"}


def db(rel):
    c = sqlite3.connect(f"file:{ROOT}/data/{rel}?immutable=1", uri=True)
    c.row_factory = sqlite3.Row
    return c


def d(s):
    """ISO string -> date (or None)."""
    return dt.date.fromisoformat(s[:10]) if s else None


def days_between(a, b):
    return (b - a).days if a and b else None


def add_sheet(wb, title, headers, rows, widths=None, fmts=None, wrap=()):
    """Write a formatted table: bold header, frozen top row + first column, filters, widths, number formats."""
    ws = wb.create_sheet(title)
    ws.append(headers)
    for r in rows:
        ws.append(list(r))
    for c in ws[1]:
        c.font = Font(name=FONT, bold=True, color="FFFFFF")
        c.fill = HDR_FILL
        c.alignment = Alignment(wrap_text=True, vertical="center")
    ws.row_dimensions[1].height = 32
    body = Font(name=FONT, size=10)
    fmts = fmts or {}
    for row in ws.iter_rows(min_row=2):
        for c in row:
            c.font = body
            h = headers[c.column - 1]
            if h in fmts:
                c.number_format = fmts[h]
            if h in wrap:
                c.alignment = Alignment(wrap_text=True, vertical="top")
    ws.freeze_panes = "C2" if len(headers) > 4 else "A2"
    ws.auto_filter.ref = ws.dimensions
    for i, h in enumerate(headers, 1):
        ws.column_dimensions[get_column_letter(i)].width = (widths or {}).get(h, max(10, min(28, len(h) + 4)))
    return ws


def col(ws, headers, name):
    return get_column_letter(headers.index(name) + 1)


def read_me(wb, lines):
    ws = wb.active
    ws.title = "Read me"
    ws.column_dimensions["A"].width = 120
    for i, line in enumerate(lines, 1):
        c = ws.cell(row=i, column=1, value=line)
        c.font = Font(name=FONT, size=14 if i == 1 else 10, bold=(i == 1 or line.endswith(":")))
        c.alignment = Alignment(wrap_text=True, vertical="top")


DATE, MONEY, PCT, INT = "yyyy-mm-dd", "$#,##0;($#,##0);-", "0%", "#,##0"


# --------------------------------------------------------------------------- CRM <-> analytics matching
# There is no shared ID (acc_NNN and cust_NNN numbers drift apart from 012 on), so we match on
# domain and name, and label how sure we are:
#   high      - CRM domain matches the tenant's domain / billing-email domain / owner-email domain
#   medium    - only the company name matches (CRM account has no domain, or domains differ)
#   low       - only a name prefix matches (e.g. a rebrand: billing domain 'pinnacleoutpatientold')
#   ambiguous - several CRM accounts point at the same usage account(s); usage can't be split between them
LEGAL = r"\b(group|llc|ltd|inc|healthcare)\b"
TENANT_SUFFIX = r"-?(prod|cloud|trial|sandbox|us|eu|holdings|health-group)$"


def norm(s):
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def match_accounts(accts, custs):
    """Return {account_id: {"tenants": [cust_id], "confidence": str, "how": str}} and the reverse map."""
    t_domain, t_name = defaultdict(set), defaultdict(set)
    for c in custs:
        for dom in (c["domain"], (c["billing_email"] or "@").split("@")[1].split(".")[0], (c["owner_email"] or "@").split("@")[1].split(".")[0]):
            if dom:
                t_domain[norm(dom)].add(c["id"])
        t_name[norm(re.sub(TENANT_SUFFIX, "", c["customer_name"]))].add(c["id"])
    out = {}
    for a in accts:
        dkey = norm(a["domain"].split(".")[0]) if a["domain"] else None
        nkey = norm(re.sub(LEGAL, "", a["name"].lower()))
        if dkey and t_domain.get(dkey):
            out[a["id"]] = {"tenants": sorted(t_domain[dkey] | t_name.get(dkey, set())), "confidence": "high", "how": "domain"}
        elif t_name.get(nkey) or t_domain.get(nkey):
            out[a["id"]] = {"tenants": sorted(t_name.get(nkey, set()) | t_domain.get(nkey, set())), "confidence": "medium", "how": "name only"}
        else:
            pref = sorted({cid for k, ids in list(t_domain.items()) + list(t_name.items()) if len(nkey) >= 8 and k.startswith(nkey) for cid in ids})
            out[a["id"]] = ({"tenants": pref, "confidence": "low", "how": "name prefix (possible rebrand)"} if pref
                            else {"tenants": [], "confidence": "none", "how": "no usage account found"})
    rev = defaultdict(list)
    for aid, m in out.items():
        for t in m["tenants"]:
            rev[t].append(aid)
    for aid, m in out.items():  # several CRM records sharing tenants -> we can't attribute usage to one of them
        sharers = {x for t in m["tenants"] for x in rev[t]}
        if len(sharers) > 1:
            m["confidence"], m["how"] = "ambiguous", f'{m["how"]}; shared with {", ".join(sorted(sharers - {aid}))}'
    return out, rev


def weekly_requests(an):
    """{cust_id: [13 weekly prod non-NFR request counts]}, index 0 = 7 days ending 2025-03-14."""
    w = defaultdict(lambda: [0] * 13)
    for r in an.execute("""select customer_id, cast((julianday('2025-03-14')-julianday(event_date))/7 as int) wk, sum(quantity) q
                           from usage_events where event_type='request' and environment_type='PRODUCTION' and is_nfr=0 group by 1,2"""):
        w[r["customer_id"]][r["wk"]] = r["q"]
    return w


def trend(weeks):
    rec, pri = sum(weeks[0:4]) / 4, sum(weeks[4:12]) / 8
    return rec, pri, ((rec - pri) / pri) if pri else None


CONF_FILL = {"high": "C6EFCE", "medium": "FFF2CC", "low": "F8CBAD", "ambiguous": "F8CBAD", "none": "EDEDED"}


def product_cols(m, cust_name, weekly, contract, n_alerts):
    """The product-side columns for one CRM account (usage summed over all its matched tenants)."""
    ts = m["tenants"]
    w = [sum(weekly[t][i] for t in ts if t in weekly) for i in range(13)]
    rec, _, ch = trend(w)
    cs = [contract[t] for t in ts if t in contract]
    amt = sum(c["amount"] or 0 for c in cs)
    bal = sum(c["balance"] or 0 for c in cs)
    return [", ".join(cust_name[t] for t in ts) or None, m["confidence"], m["how"],
            round(rec) if ts else None, ch,
            amt or None, (1 - bal / amt) if amt else None,
            min((d(c["ending_before"]) for c in cs), default=None),
            sum(n_alerts.get(t, 0) for t in ts) or None]


def color_conf(ws, headers, nrows, colname="Match confidence"):
    cc = col(ws, headers, colname)
    for r in range(2, nrows + 1):
        f = CONF_FILL.get(ws[f"{cc}{r}"].value)
        if f:
            ws[f"{cc}{r}"].fill = PatternFill("solid", fgColor=f)


# --------------------------------------------------------------------------- Sales (CRM)
def build_sales():
    crm = db("crm/crm.sqlite")
    accts = crm.execute("select * from accounts order by id").fetchall()
    name = {a["id"]: a["name"] for a in accts}
    owner = {a["id"]: a["owner_id"] for a in accts}
    contacts = crm.execute("select * from contacts order by account_id, id").fetchall()
    cname = {c["id"]: c["name"] for c in contacts}
    acts = crm.execute("select * from activities order by account_id, timestamp desc").fetchall()
    opps = crm.execute("select * from opportunities order by account_id, id").fetchall()
    tasks = crm.execute("select * from tasks order by account_id, due_date").fetchall()

    by = defaultdict(lambda: defaultdict(list))
    for c in contacts: by[c["account_id"]]["contacts"].append(c)
    for a in acts: by[a["account_id"]]["acts"].append(a)
    for o in opps: by[o["account_id"]]["opps"].append(o)
    for t in tasks: by[t["account_id"]]["tasks"].append(t)

    # product side, linked via match_accounts
    an = db("analytics/analytics.sqlite")
    custs = an.execute("select * from customers").fetchall()
    cust_name = {c["id"]: c["customer_name"] for c in custs}
    matches, _ = match_accounts(accts, custs)
    weekly = weekly_requests(an)
    contract = {c["customer_id"]: c for c in an.execute("select * from contracts")}
    n_alerts = dict(an.execute("select customer_id, count(*) from customer_alert_history group by 1").fetchall())

    H = ["Account ID", "Account", "Owner", "Stage", "ICP tier", "Industry", "Employees", "Domain",
         "Deal amount ($)", "Close date", "Days to close", "Next step", "Last contact", "Days since contact",
         "Contacts", "Activities", "Last activity", "Last activity type", "Emails in", "Emails out",
         "Meetings (+ / − / =)", "Open opps", "Open opp value ($)", "Won opps", "Open tasks", "Overdue tasks",
         "Notes & meeting outcomes (newest first)",
         "▶ Usage account(s)", "Match confidence", "How matched", "Prod requests / wk (last 4 wks)", "Usage change (last 4 vs prior 8 wks)",
         "Contract ($)", "Contract used", "Contract end", "Balance alerts"]
    rows = []
    for a in accts:
        b = by[a["id"]]
        acts_ = b["acts"]
        last = acts_[0] if acts_ else None
        mtg = [x["outcome"] for x in acts_ if x["activity_type"] == "meeting"]
        notes = []
        for x in acts_:
            if x["activity_type"] == "note":
                notes.append(f'{x["timestamp"][:10]} note: {x["text"]}')
            elif x["activity_type"] == "meeting":
                notes.append(f'{x["timestamp"][:10]} meeting: {x["outcome"] or "no outcome"}')
        open_t = [t for t in b["tasks"] if not t["completed"]]
        open_o = [o for o in b["opps"] if o["status"] == "open"]
        rows.append([
            a["id"], a["name"], a["owner_id"], a["stage"], a["icp_tier"], a["industry"], a["employee_count"], a["domain"],
            a["opportunity_amount"], d(a["close_date"]), days_between(TODAY, d(a["close_date"])), a["next_step"],
            d(a["last_contact_at"]), days_between(d(a["last_contact_at"]), TODAY),
            len(b["contacts"]), len(acts_), d(last["timestamp"]) if last else None, last["activity_type"] if last else None,
            sum(1 for x in acts_ if x["activity_type"] == "email" and x["direction"] == "inbound"),
            sum(1 for x in acts_ if x["activity_type"] == "email" and x["direction"] == "outbound"),
            f'{mtg.count("positive")} / {mtg.count("negative")} / {mtg.count("neutral")}' if mtg else None,
            len(open_o), sum(o["value"] or 0 for o in open_o) or None,
            sum(1 for o in b["opps"] if o["status"] == "won"),
            len(open_t), sum(1 for t in open_t if t["due_date"] and d(t["due_date"]) < TODAY),
            "\n".join(notes) or None,
            *product_cols(matches[a["id"]], cust_name, weekly, contract, n_alerts),
        ])

    rows.sort(key=lambda r: -(r[H.index("Deal amount ($)")] or 0))  # biggest deal first; no-deal accounts last
    wb = Workbook()
    read_me(wb, [
        "Sales side — CRM data",
        "Snapshot of the mock CRM (data/crm/crm.sqlite). 'Today' = 2025-03-14, the latest date in the data.",
        "",
        "Tabs:",
        "• Accounts overview — one row per account (200), sorted biggest deal first. Every column has a filter (e.g. Stage, Employees, Deal amount).",
        "• Activities — every email, meeting, note and stage change, newest first per account.",
        "• Opportunities — deals, with days until close.",
        "• Tasks — to-dos; 'Overdue' = not completed and due before 2025-03-14.",
        "• Contacts — people at each account.",
        "",
        "How to read the overview:",
        "• Stage is colour-coded: green customer · blue mvp · yellow evaluation · grey prospect · orange closed_lost.",
        "• Red cells in 'Overdue tasks'; 'Days since contact' shades from white (recent) to red (long ago).",
        "• 'Notes & meeting outcomes' holds the only hand-written CRM text.",
        "• Columns from '▶ Usage account(s)' rightwards come from the PRODUCT data, linked by domain / name (there is no shared ID).",
        "  Match confidence: green high (domain) · yellow medium (name only) · orange low (name prefix) or ambiguous (duplicates share it) · grey none.",
        "  Usage = production requests per week, excluding not-for-resale; 'ambiguous' rows show the combined usage of the duplicates.",
        "• Overview columns are computed from the other tabs when this file is built (explore/build_workbooks.py) — they are values, not live formulas.",
        "",
        "Data quirks to keep in mind:",
        "• 23 accounts have no domain; some companies appear twice (e.g. LakeviewMen, PrairieAmbulatory, WindsorFamily).",
        "• Email subjects are all one of two generic strings — the content of emails isn't available.",
    ])
    ws = add_sheet(wb, "Accounts overview", H, rows,
                   widths={"Account": 30, "Next step": 30, "Notes & meeting outcomes (newest first)": 70, "Industry": 14, "Domain": 28},
                   fmts={"Deal amount ($)": MONEY, "Open opp value ($)": MONEY, "Close date": DATE, "Last contact": DATE,
                         "Last activity": DATE, "Employees": INT, "Contract ($)": MONEY, "Contract used": PCT,
                         "Contract end": DATE, "Prod requests / wk (last 4 wks)": INT,
                         "Usage change (last 4 vs prior 8 wks)": "+0%;-0%;0%"},
                   wrap=("Notes & meeting outcomes (newest first)",))
    n = len(rows) + 1
    color_conf(ws, H, n)
    c = col(ws, H, "Usage change (last 4 vs prior 8 wks)")
    ws.conditional_formatting.add(f"{c}2:{c}{n}", ColorScaleRule(start_type="num", start_value=-0.4, start_color="F8696B",
                                  mid_type="num", mid_value=0, mid_color="FFFFFF", end_type="num", end_value=0.8, end_color="63BE7B"))
    c = col(ws, H, "▶ Usage account(s)")
    for r in range(1, n + 1):  # mark where the product-side columns start
        ws[f"{c}{r}"].border = Border(left=Side(style="thick", color="1F3864"))
    sc = col(ws, H, "Stage")
    for r in range(2, n + 1):
        fill = STAGE_FILL.get(ws[f"{sc}{r}"].value)
        if fill:
            ws[f"{sc}{r}"].fill = PatternFill("solid", fgColor=fill)
    c = col(ws, H, "Overdue tasks")
    ws.conditional_formatting.add(f"{c}2:{c}{n}", CellIsRule(operator="greaterThan", formula=["0"],
                                  fill=PatternFill("solid", fgColor="F4B6B6"), font=Font(name=FONT, bold=True, color="9C0006")))
    c = col(ws, H, "Days since contact")
    ws.conditional_formatting.add(f"{c}2:{c}{n}", ColorScaleRule(start_type="num", start_value=0, start_color="FFFFFF",
                                                                  end_type="num", end_value=120, end_color="F8696B"))

    add_sheet(wb, "Activities",
              ["Account ID", "Account", "Owner", "Date", "Type", "Direction", "Contact", "Subject", "Meeting outcome", "From stage", "To stage", "Note text", "Activity ID"],
              [[x["account_id"], name.get(x["account_id"]), owner.get(x["account_id"]), d(x["timestamp"]), x["activity_type"], x["direction"],
                cname.get(x["contact_id"]), x["subject"], x["outcome"], x["from_stage"], x["to_stage"], x["text"], x["id"]] for x in acts],
              widths={"Account": 30, "Subject": 32, "Note text": 60}, fmts={"Date": DATE})
    add_sheet(wb, "Opportunities",
              ["Account ID", "Account", "Opportunity", "Status", "Stage", "Value ($)", "Opened", "Close date", "Days to close",
               "Last stage change", "Days in stage", "Next step", "Owner", "Opportunity ID"],
              [[o["account_id"], name.get(o["account_id"]), o["name"], o["status"], o["stage"], o["value"], d(o["opened_at"]), d(o["close_date"]),
                days_between(TODAY, d(o["close_date"])) if o["status"] == "open" else None, d(o["last_stage_change_at"]),
                days_between(d(o["last_stage_change_at"]), TODAY) if o["status"] == "open" else None, o["next_step"], o["owner_id"], o["id"]] for o in opps],
              widths={"Account": 30, "Opportunity": 40, "Next step": 30},
              fmts={"Value ($)": MONEY, "Opened": DATE, "Close date": DATE, "Last stage change": DATE})
    ws = add_sheet(wb, "Tasks",
                   ["Account ID", "Account", "Title", "Due", "Completed", "Overdue", "Contact", "Owner", "Created", "Description", "Task ID"],
                   [[t["account_id"], name.get(t["account_id"]), t["title"], d(t["due_date"]), "yes" if t["completed"] else "no",
                     "OVERDUE" if (not t["completed"] and t["due_date"] and d(t["due_date"]) < TODAY) else None,
                     cname.get(t["contact_id"]), t["owner_id"], d(t["created_at"]), t["description"], t["id"]] for t in tasks],
                   widths={"Account": 30, "Title": 34, "Description": 50}, fmts={"Due": DATE, "Created": DATE})
    ws.conditional_formatting.add(f"F2:F{len(tasks) + 1}", CellIsRule(operator="equal", formula=['"OVERDUE"'],
                                  fill=PatternFill("solid", fgColor="F4B6B6"), font=Font(name=FONT, bold=True, color="9C0006")))
    add_sheet(wb, "Contacts",
              ["Account ID", "Account", "Name", "Title", "Persona", "Email", "Last contacted", "Days since contacted", "Contact ID"],
              [[c["account_id"], name.get(c["account_id"]), c["name"], c["title"], c["persona"], c["email"], d(c["last_contacted_at"]),
                days_between(d(c["last_contacted_at"]), TODAY), c["id"]] for c in contacts],
              widths={"Account": 30, "Title": 30, "Email": 34}, fmts={"Last contacted": DATE})
    out = os.path.join(ROOT, "data", "Sales_CRM.xlsx")
    wb.save(out)
    print("wrote", out)


# --------------------------------------------------------------------------- Product (analytics)
def build_product():
    an = db("analytics/analytics.sqlite")
    custs = an.execute("select * from customers order by id").fetchall()
    cn = {c["id"]: c["customer_name"] for c in custs}
    contracts = {c["customer_id"]: c for c in an.execute("select * from contracts")}
    alert_name = {a["id"]: a["name"] for a in an.execute("select * from alerts")}
    hist = an.execute("select * from customer_alert_history order by created_at desc").fetchall()
    alerts_by = defaultdict(list)
    for h in hist: alerts_by[h["customer_id"]].append(h)
    keys = an.execute("select * from api_keys order by customer_id, id").fetchall()
    keys_by = defaultdict(list)
    for k in keys: keys_by[k["customer_id"]].append(k)
    projects = an.execute("select * from projects order by customer_id, id").fetchall()
    proj_by = defaultdict(list)
    for p in projects: proj_by[p["customer_id"]].append(p)
    crm = db("crm/crm.sqlite")
    accts = {a["id"]: a for a in crm.execute("select * from accounts")}
    matches, rev = match_accounts(list(accts.values()), custs)

    # weekly production, non-NFR requests; week index 0 = the 7 days ending 2025-03-14
    weekly = defaultdict(lambda: [0] * 13)
    for r in an.execute("""select customer_id, cast((julianday('2025-03-14')-julianday(event_date))/7 as int) wk, sum(quantity) q
                           from usage_events where event_type='request' and environment_type='PRODUCTION' and is_nfr=0 group by 1,2"""):
        weekly[r["customer_id"]][r["wk"]] = r["q"]
    tot = {r["customer_id"]: r for r in an.execute("""select customer_id,
            sum(case when event_type='tokens' and environment_type='PRODUCTION' and is_nfr=0 then quantity else 0 end) tokens,
            sum(case when event_type='transcribe' and environment_type='PRODUCTION' and is_nfr=0 then quantity else 0 end) transcribe,
            sum(case when is_nfr=1 then 1 else 0 end) nfr_events, sum(case when environment_type='SANDBOX' then 1 else 0 end) sandbox_events,
            min(event_date) first_use, max(event_date) last_use from usage_events group by 1""")}

    week_hdr = [f"Wk {i:02d}" + (" (latest)" if i == 13 else "") for i in range(1, 14)]
    H = ["Customer ID", "Customer", "▶ CRM account(s)", "CRM stage", "CRM owner", "Match confidence", "Domain", "Region", "Environment", "Billing email", "Created", "Projects",
         "API keys active", "API keys inactive", "Key last used", "Contract type", "Contract ($)", "Balance left ($)",
         "% of contract used", "Contract start", "Contract end", "Days to contract end", "Alerts", "Latest alert",
         "Latest alert date", "First usage", "Last usage", "Requests last 4 wks (avg/wk)", "Requests prior 8 wks (avg/wk)",
         "Change: last 4 vs prior 8", *week_hdr, "Tokens (90d)", "Transcribe (90d)", "NFR events", "Sandbox events"]
    rows = []
    for c in custs:
        k, ct, al, t = keys_by[c["id"]], contracts.get(c["id"]), alerts_by[c["id"]], tot.get(c["id"])
        w = weekly.get(c["id"], [0] * 13)
        rec, pri = sum(w[0:4]) / 4, sum(w[4:12]) / 8
        rows.append([
            c["id"], c["customer_name"],
            ", ".join(f'{accts[a]["name"]} ({a})' for a in rev.get(c["id"], [])) or "NOT IN CRM",
            ", ".join(sorted({accts[a]["stage"] for a in rev.get(c["id"], [])})) or None,
            ", ".join(sorted({accts[a]["owner_id"] or "?" for a in rev.get(c["id"], [])})) or None,
            (sorted({matches[a]["confidence"] for a in rev[c["id"]]}, key=["ambiguous", "low", "medium", "high"].index)[0]
             if rev.get(c["id"]) else "none"),
            c["domain"], c["region"], c["environment_type"], c["billing_email"], d(c["created_at"]),
            len(proj_by[c["id"]]), sum(1 for x in k if x["active"]), sum(1 for x in k if not x["active"]),
            d(max((x["last_used_at"] for x in k if x["last_used_at"]), default=None)),
            ct["type"] if ct else None, ct["amount"] if ct else None, ct["balance"] if ct else None,
            (1 - ct["balance"] / ct["amount"]) if ct and ct["amount"] else None,
            d(ct["starting_at"]) if ct else None, d(ct["ending_before"]) if ct else None,
            days_between(TODAY, d(ct["ending_before"])) if ct else None,
            len(al) or None, alert_name.get(al[0]["alert_id"]) if al else None, d(al[0]["created_at"]) if al else None,
            d(t["first_use"]) if t else None, d(t["last_use"]) if t else None,
            round(rec), round(pri), ((rec - pri) / pri) if pri else None,
            *list(reversed(w)),  # oldest -> newest, left to right
            round(t["tokens"]) if t else 0, round(t["transcribe"], 1) if t else 0, t["nfr_events"] if t else 0, t["sandbox_events"] if t else 0,
        ])

    rows.sort(key=lambda r: -(r[H.index("Contract ($)")] or 0))  # biggest contract first; no-contract customers last
    wb = Workbook()
    read_me(wb, [
        "Product side — usage & billing analytics",
        "Snapshot of data/analytics/analytics.sqlite. 90 days of usage: 2024-12-15 to 2025-03-14 ('today').",
        "",
        "Tabs:",
        "• Customers overview — one row per analytics customer/tenant (207), sorted biggest contract first, with contract, alerts, API keys and 13 weeks of usage.",
        "• Daily usage — per customer per day (18,430 rows), split into production / not-for-resale (NFR) / sandbox.",
        "• Contracts — one contract per customer that has one (129).",
        "• Alert history — low-balance / low-credit alerts that fired (35).",
        "• API keys, Projects — raw tables with customer names added.",
        "",
        "How to read the overview:",
        "• Wk 01 … Wk 13 = production requests per week (excluding NFR), oldest on the left, Wk 13 = the 7 days ending 2025-03-14.",
        "  Each row is shaded white → blue on its own scale, so you can see each customer's shape (rising, falling, flat, just started).",
        "• 'Change: last 4 vs prior 8' compares the average week of the last 4 weeks with the 8 weeks before. Red = falling, green = growing.",
        "• '% of contract used' shades towards red as the balance runs out; 'Days to contract end' shades red when the end is near.",
        "• Overview columns are computed when this file is built (explore/build_workbooks.py) — values, not live formulas.",
        "• '▶ CRM account(s)' links each usage account to the CRM by domain / name. 'NOT IN CRM' = usage with no CRM account.",
        "  Match confidence: green high (domain) · yellow medium (name only) · orange low (name prefix) or ambiguous (duplicates share it).",
        "",
        "Data quirks to keep in mind:",
        "• Customer names differ from CRM account names (e.g. 'hearthpediatrics-prod' vs 'HearthPediatrics Group'). There is no shared ID —",
        "  matching to the CRM must be done on domain / name. The numeric IDs (cust_012 vs acc_012) do NOT line up.",
        "• Names ending -trial / -sandbox are trial tenants even where Environment says PRODUCTION.",
        "• Alert history doesn't always agree with the contract balances (some alerts fired with 40–70% balance left).",
    ])
    ws = add_sheet(wb, "Customers overview", H, rows,
                   widths={"Customer": 30, "▶ CRM account(s)": 34, "Billing email": 32, "Domain": 20, "Latest alert": 22, **{h: 8 for h in week_hdr}},
                   fmts={"Created": DATE, "Key last used": DATE, "Contract start": DATE, "Contract end": DATE, "Latest alert date": DATE,
                         "First usage": DATE, "Last usage": DATE, "Contract ($)": MONEY, "Balance left ($)": MONEY,
                         "% of contract used": PCT, "Change: last 4 vs prior 8": "+0%;-0%;0%", "Tokens (90d)": INT,
                         "Requests last 4 wks (avg/wk)": INT, "Requests prior 8 wks (avg/wk)": INT, **{h: INT for h in week_hdr}})
    n = len(rows) + 1
    color_conf(ws, H, n)
    sc = col(ws, H, "CRM stage")
    for r in range(2, n + 1):
        fill = STAGE_FILL.get(ws[f"{sc}{r}"].value)
        if fill:
            ws[f"{sc}{r}"].fill = PatternFill("solid", fgColor=fill)
    w1, w13 = col(ws, H, week_hdr[0]), col(ws, H, week_hdr[-1])
    for r in range(2, n + 1):  # per-row heatmap so each customer's trend shape is visible
        ws.conditional_formatting.add(f"{w1}{r}:{w13}{r}", ColorScaleRule(start_type="min", start_color="FFFFFF", end_type="max", end_color="5B9BD5"))
    c = col(ws, H, "Change: last 4 vs prior 8")
    ws.conditional_formatting.add(f"{c}2:{c}{n}", ColorScaleRule(start_type="num", start_value=-0.4, start_color="F8696B",
                                  mid_type="num", mid_value=0, mid_color="FFFFFF", end_type="num", end_value=0.8, end_color="63BE7B"))
    c = col(ws, H, "% of contract used")
    ws.conditional_formatting.add(f"{c}2:{c}{n}", ColorScaleRule(start_type="num", start_value=0, start_color="FFFFFF", end_type="num", end_value=1, end_color="F8696B"))
    c = col(ws, H, "Days to contract end")
    ws.conditional_formatting.add(f"{c}2:{c}{n}", ColorScaleRule(start_type="num", start_value=30, start_color="F8696B", end_type="num", end_value=180, end_color="FFFFFF"))

    daily = an.execute("""select customer_id, event_date,
        sum(case when event_type='request' and environment_type='PRODUCTION' and is_nfr=0 then quantity else 0 end) req,
        sum(case when event_type='tokens' and environment_type='PRODUCTION' and is_nfr=0 then quantity else 0 end) tok,
        sum(case when event_type='transcribe' and environment_type='PRODUCTION' and is_nfr=0 then quantity else 0 end) tr,
        sum(case when event_type='request' and is_nfr=1 then quantity else 0 end) nfr,
        sum(case when event_type='request' and environment_type='SANDBOX' then quantity else 0 end) sbx
        from usage_events group by 1,2 order by 1,2""").fetchall()
    add_sheet(wb, "Daily usage", ["Customer ID", "Customer", "Date", "Prod requests", "Prod tokens", "Prod transcribe", "NFR requests", "Sandbox requests"],
              [[r["customer_id"], cn.get(r["customer_id"]), d(r["event_date"]), r["req"], round(r["tok"]), round(r["tr"], 2), r["nfr"], r["sbx"]] for r in daily],
              widths={"Customer": 30}, fmts={"Date": DATE, "Prod tokens": INT, "Prod requests": INT})
    add_sheet(wb, "Contracts", ["Customer ID", "Customer", "Contract", "Type", "Amount ($)", "Balance ($)", "% used", "Start", "End", "Days to end", "Contract ID"],
              [[c["customer_id"], cn.get(c["customer_id"]), c["name"], c["type"], c["amount"], c["balance"],
                (1 - c["balance"] / c["amount"]) if c["amount"] else None, d(c["starting_at"]), d(c["ending_before"]),
                days_between(TODAY, d(c["ending_before"])), c["id"]] for c in sorted(contracts.values(), key=lambda x: x["customer_id"])],
              widths={"Customer": 30, "Contract": 26}, fmts={"Amount ($)": MONEY, "Balance ($)": MONEY, "% used": PCT, "Start": DATE, "End": DATE})
    add_sheet(wb, "Alert history", ["Customer ID", "Customer", "Alert", "Alert type", "Status", "Date", "History ID"],
              [[h["customer_id"], cn.get(h["customer_id"]), alert_name.get(h["alert_id"]), h["alert_id"], h["alert_status"], d(h["created_at"]), h["id"]] for h in hist],
              widths={"Customer": 30, "Alert": 24, "Alert type": 22}, fmts={"Date": DATE})
    add_sheet(wb, "API keys", ["Customer ID", "Customer", "Label", "Project ID", "Environment", "Active", "Created", "Last used", "Key ID"],
              [[k["customer_id"], cn.get(k["customer_id"]), k["label"], k["project_id"], k["environment_type"], "yes" if k["active"] else "no",
                d(k["created_at"]), d(k["last_used_at"]), k["id"]] for k in keys],
              widths={"Customer": 30}, fmts={"Created": DATE, "Last used": DATE})
    add_sheet(wb, "Projects", ["Customer ID", "Customer", "Project", "Environment", "Created", "Last active", "Project ID"],
              [[p["customer_id"], cn.get(p["customer_id"]), p["name"], p["environment_type"], d(p["created_at"]), d(p["last_active_at"]), p["id"]] for p in projects],
              widths={"Customer": 30, "Project": 30}, fmts={"Created": DATE, "Last active": DATE})
    out = os.path.join(ROOT, "data", "Product_Analytics.xlsx")
    wb.save(out)
    print("wrote", out)


if __name__ == "__main__":
    build_sales()
    build_product()
