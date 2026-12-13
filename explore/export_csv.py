"""Export the CRM and analytics tables to CSV (data/csv/) for browsing in Excel/Numbers.
usage_events (2.2M rows) is too big for a spreadsheet, so it is summarised per customer per day."""
import os, csv, sqlite3
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'data', 'csv')
def db(name): return sqlite3.connect(f"file:{ROOT}/data/{name}?immutable=1", uri=True)
def dump(con, sql, fname):
    cur = con.execute(sql)
    with open(os.path.join(OUT, fname), 'w', newline='', encoding='utf-8-sig') as f:   # BOM so Excel reads UTF-8
        w = csv.writer(f); w.writerow([d[0] for d in cur.description]); n = 0
        for r in cur: w.writerow(r); n += 1
    print(f'{fname:40s} {n:>7} rows')
crm, an = db('crm/crm.sqlite'), db('analytics/analytics.sqlite')
for t in ['accounts', 'contacts', 'activities', 'opportunities', 'tasks']:
    dump(crm, f'select * from {t} order by 1', f'crm_{t}.csv')
for t in ['customers', 'projects', 'api_keys', 'contracts', 'alerts', 'customer_alert_history']:
    dump(an, f'select * from {t} order by 1', f'analytics_{t}.csv')
dump(an, """
  select u.customer_id, c.customer_name, u.event_date,
    sum(case when event_type='request'    and u.environment_type='PRODUCTION' and is_nfr=0 then quantity else 0 end) as prod_requests,
    round(sum(case when event_type='tokens'     and u.environment_type='PRODUCTION' and is_nfr=0 then quantity else 0 end)) as prod_tokens,
    round(sum(case when event_type='transcribe' and u.environment_type='PRODUCTION' and is_nfr=0 then quantity else 0 end),2) as prod_transcribe,
    sum(case when event_type='request' and is_nfr=1 then quantity else 0 end) as nfr_requests,
    sum(case when event_type='request' and u.environment_type='SANDBOX' then quantity else 0 end) as sandbox_requests
  from usage_events u join customers c on c.id = u.customer_id
  group by u.customer_id, u.event_date order by u.customer_id, u.event_date""", 'analytics_usage_daily_by_customer.csv')
# Weekly production requests, one row per customer, oldest week on the left (week ending 2025-03-14 is the last column)
weeks = list(range(12, -1, -1))
cols = ",\n    ".join(f"sum(case when wk={w} then q else 0 end) as w{12-w+1:02d}_{'latest' if w==0 else str(w)+'wk_ago'}" for w in weeks)
dump(an, f"""
  select x.customer_id, c.customer_name, {cols}
  from (select customer_id, cast((julianday('2025-03-14')-julianday(event_date))/7 as int) wk, sum(quantity) q
        from usage_events where event_type='request' and environment_type='PRODUCTION' and is_nfr=0 group by 1,2) x
  join customers c on c.id = x.customer_id group by x.customer_id order by x.customer_id""", 'analytics_usage_weekly_requests.csv')
