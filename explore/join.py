import os; ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # repo root
import sqlite3,re,collections
R=ROOT+'/data/'
crm=sqlite3.connect('file:'+R+'crm/crm.sqlite?immutable=1',uri=True)
an=sqlite3.connect('file:'+R+'analytics/analytics.sqlite?immutable=1',uri=True)
accts=crm.execute('select id,name,domain,stage from accounts').fetchall()
custs=an.execute('select id,customer_name,domain,billing_email,owner_email,environment_type from customers').fetchall()
def norm(s): return re.sub(r'[^a-z0-9]','',(s or '').lower())
def dom_root(d): return norm((d or '').split('.')[0]) if d else ''
sfx=collections.Counter(c[1].rsplit('-',1)[-1] for c in custs if '-' in c[1]); print('name suffixes',sfx)
# keys per customer
def ckeys(c):
    k=set()
    if c[2]: k.add(norm(c[2]))
    for e in (c[3],c[4]):
        if e and '@' in e: k.add(dom_root(e.split('@')[1]))
    k.add(norm(c[1].rsplit('-',1)[0]))
    return k
idx=collections.defaultdict(set)
for c in custs:
    for k in ckeys(c): idx[k].add(c[0])
matched={};un=[]
for a in accts:
    keys=set()
    if a[2]: keys.add(dom_root(a[2]))
    base=re.sub(r'\b(group|llc|ltd|inc|healthcare|health)\b','',a[1].lower())
    keys.add(norm(base))
    hits=set().union(*[idx.get(k,set()) for k in keys])
    if hits: matched[a[0]]=hits
    else: un.append(a)
print('accounts matched',len(matched),'unmatched',len(un))
for a in un: print('  UNMATCHED',a)
multi={k:v for k,v in matched.items() if len(v)>1}
print('multi',len(multi))
cn={c[0]:c for c in custs}; an_={a[0]:a for a in accts}
for k,v in multi.items(): print(' ',an_[k][:3],[cn[x][1] for x in v])
used=collections.Counter(x for v in matched.values() for x in v)
print('customers hit by >1 account:')
for c,n in used.items():
    if n>1: print('  ',cn[c][1],[ (a,an_[a][1]) for a,v in matched.items() if c in v])
print('customers never matched:',[cn[c][1] for c in cn if c not in used])
print('\n=== id-number alignment ===')
agree=dis=0
for a,v in matched.items():
    n=a.split('_')[1]
    if 'cust_'+n in v: agree+=1
    else: dis+=1; print('  no numeric match',an_[a][:3],[cn[x][:2] for x in v])
print('agree',agree,'disagree',dis)
print('\n=== unmatched customer details + same-number crm account ===')
for c in cn.values():
    if c[0] not in used:
        n=c[0].split('_')[1]; print(' ',c, '| acc_'+n, an_.get('acc_'+n))
print('\n=== dup tenant details ===')
for nm in ['lakeviewmen','prairieambulatory','trinityrehabilitation','veridiansleep','crestlinesenior','windsorfamily','sagemedgroup','crestlinechild']:
    for c in custs:
        if norm(c[1]).startswith(nm): print(' ',c, an.execute('select count(*),max(event_date) from usage_events where customer_id=?',(c[0],)).fetchone(), an.execute('select count(*) from contracts where customer_id=?',(c[0],)).fetchone())
