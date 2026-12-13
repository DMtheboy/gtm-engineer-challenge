import os; ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # repo root
import sqlite3,sys
dbs={'crm':ROOT+'/data/crm/crm.sqlite','an':ROOT+'/data/analytics/analytics.sqlite'}
c=sqlite3.connect('file:'+dbs[sys.argv[1]]+'?immutable=1',uri=True)
for q in sys.stdin.read().split(';;'):
    q=q.strip()
    if not q: continue
    print('>>',q.splitlines()[0][:100])
    cur=c.execute(q); print(' | '.join(d[0] for d in cur.description))
    for r in cur.fetchall(): print(' | '.join(str(x) for x in r))
    print()
