import os; ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # repo root
import sqlite3,statistics as st
an=sqlite3.connect('file:'+ROOT+'/data/analytics/analytics.sqlite?immutable=1',uri=True)
# weekly request counts (prod, non-nfr), week 0 = most recent 7d ending 2025-03-14
rows=an.execute("""select customer_id, cast((julianday('2025-03-14')-julianday(event_date))/7 as int) wk,
 sum(case when event_type='request' then quantity end), sum(case when event_type='tokens' then quantity end), sum(case when event_type='transcribe' then quantity end)
 from usage_events where environment_type='PRODUCTION' and is_nfr=0 group by 1,2""").fetchall()
W={}
for c,w,r,t,x in rows: W.setdefault(c,{})[w]=(r or 0,t or 0,x or 0)
names=dict(an.execute('select id,customer_name from customers'))
out=[]
for c,d in W.items():
    req=[d.get(w,(0,0,0))[0] for w in range(13)]
    rec=sum(req[0:4])/4; pri=sum(req[4:12])/8
    ch=(rec-pri)/pri if pri else None
    out.append((ch if ch is not None else 9,c,names[c],req))
out.sort()
print('distribution of 4wk vs prior-8wk change in requests:')
chs=[o[0] for o in out]; import collections
b=collections.Counter(round(x,1) if x<5 else 'new' for x in chs); print(sorted(b.items(),key=lambda x:str(x[0])))
print('\nBiggest declines:')
for o in out[:20]: print(f'{o[0]:+.0%}',o[1],o[2],'weekly(new→old):',o[3])
print('\nBiggest growth:')
for o in out[-15:]: print(f'{o[0]:+.0%}',o[1],o[2],o[3])
print('\nno prod usage at all:',[ (c,n) for c,n in names.items() if c not in W])
