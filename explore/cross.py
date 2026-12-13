import os; ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # repo root
import sqlite3,re,collections,datetime as dt
R=ROOT+'/data/'
crm=sqlite3.connect('file:'+R+'crm/crm.sqlite?immutable=1',uri=True)
an=sqlite3.connect('file:'+R+'analytics/analytics.sqlite?immutable=1',uri=True)
norm=lambda s:re.sub(r'[^a-z0-9]','',(s or '').lower())
custs=an.execute('select id,customer_name,domain,billing_email from customers').fetchall()
def ck(c):
    k={norm(c[2])} if c[2] else set()
    k.add(norm(re.sub(r'-?(prod|cloud|trial|sandbox|us|eu|holdings|group|health-group)$','',c[1])))
    if c[3]: k.add(norm(c[3].split('@')[1].split('.')[0]))
    return k
idx=collections.defaultdict(set)
for c in custs:
    for k in ck(c): idx[k].add(c[0])
tr={}
for c,w,r in an.execute("select customer_id, cast((julianday('2025-03-14')-julianday(event_date))/7 as int), sum(quantity) from usage_events where event_type='request' and environment_type='PRODUCTION' and is_nfr=0 group by 1,2"):
    tr.setdefault(c,[0]*13)[w]+=r
T='2025-03-14'
print('stage | acct | name | owner | tenants | req last4wk/wk | change vs prior8 | open opp | overdue tasks')
for a in crm.execute('select id,name,domain,stage,owner_id,close_date,opportunity_amount,next_step from accounts order by stage,id').fetchall():
    keys={norm(a[2].split('.')[0])} if a[2] else set()
    keys.add(norm(re.sub(r'\b(group|llc|ltd|inc|healthcare)\b','',a[1].lower())))
    ts=set().union(*[idx.get(k,set()) for k in keys])
    req=[sum(tr.get(t,[0]*13)[w] for t in ts) for w in range(13)]
    rec=sum(req[:4])/4; pri=sum(req[4:12])/8
    ch=f'{(rec-pri)/pri:+.0%}' if pri else ('NEW' if rec else '-')
    od=crm.execute('select count(*) from tasks where account_id=? and completed=0 and due_date<?',(a[0],T)).fetchone()[0]
    opp=crm.execute("select group_concat(stage||':'||cast(value as int)||' close '||close_date||' lastmove '||substr(last_stage_change_at,1,10)) from opportunities where account_id=? and status='open'",(a[0],)).fetchone()[0]
    flag = (a[3] in('prospect','closed_lost') and rec>0) or (a[3]=='customer' and pri and (rec-pri)/pri<-0.25) or (a[3] in ('evaluation','mvp') and (not pri or (rec-pri)/pri>0.5)) or not ts
    if flag: print(a[3],a[0],a[1],a[4],len(ts),round(rec),ch,opp,od)
print('\nopen opps past close date:',crm.execute("select count(*) from opportunities where status='open' and close_date<?",(T,)).fetchone())
print('opps stuck >60d in stage:',crm.execute("select count(*) from opportunities where status='open' and julianday(?)-julianday(last_stage_change_at)>60",(T,)).fetchone())
print('customer accounts with no contract tenant / prospects with contract: computed later')
