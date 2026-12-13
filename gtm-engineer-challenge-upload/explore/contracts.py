import os; ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # repo root
import sqlite3,datetime as dt
an=sqlite3.connect('file:'+ROOT+'/data/analytics/analytics.sqlite?immutable=1',uri=True)
T=dt.date(2025,3,14)
names=dict(an.execute('select id,customer_name from customers'))
print('contracts per customer:',an.execute('select n,count(*) from (select customer_id,count(*) n from contracts group by 1) group by 1').fetchall())
print('contract name vs type:',an.execute('select name,type,count(*) from contracts group by 1,2 order by 3 desc limit 12').fetchall())
rows=an.execute('select customer_id,type,amount,balance,starting_at,ending_before from contracts').fetchall()
res=[]
for c,t,a,b,s,e in rows:
    s=dt.date.fromisoformat(s[:10]); e=dt.date.fromisoformat(e[:10])
    el=(T-s).days; left=(e-T).days
    used=(a-b)/a if a else None
    burn=(a-b)/el if el>0 else None
    runway=b/burn if burn else None
    res.append((runway-left if runway is not None else 0,c,names[c],t,a,b,round(used,2),el,left,round(runway) if runway else None))
res.sort()
print('\nrunway - days_left (neg = runs out BEFORE contract end); type, amount, balance, used%, elapsed, daysLeft, runwayDays')
for r in res[:15]: print(r)
print('...'); 
for r in res[-5:]: print(r)
print('\nexpired or ending within 90d:',[(r[2],r[8]) for r in res if r[8]<=90])
print('\nalerts vs computed balance ratio:')
for c,aid,cr in an.execute("select customer_id,alert_id,created_at from customer_alert_history").fetchall()[:8]:
    print(' ',names[c],aid,[ (round(b/a,2)) for cc,t,a,b,*_ in rows if cc==c])
