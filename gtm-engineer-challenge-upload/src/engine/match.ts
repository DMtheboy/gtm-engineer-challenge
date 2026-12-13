/**
 * Join CRM accounts to analytics tenants. There is NO shared key: acc_NNN / cust_NNN numbers drift
 * apart from 012 onwards, so matching is on domain and name, with an explicit confidence label:
 *
 *   high      CRM domain root == tenant domain / billing-email domain / owner-email domain
 *   medium    only the company name matches (CRM has no domain, or the domains differ)
 *   low       only a name prefix matches (e.g. a rebrand)
 *   ambiguous several CRM records resolve to the same tenant(s) (duplicate accounts) - usage can't be split
 *   none      nothing found
 */
import type { Account } from "./crm.ts";
import type { Tenant } from "./analytics.ts";

export type MatchConfidence = "high" | "medium" | "low" | "ambiguous" | "none";
export interface Match { tenantIds: string[]; confidence: MatchConfidence; how: string; sharedWith: string[] }

const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const emailRoot = (e: string | null) => (e && e.includes("@") ? e.split("@")[1].split(".")[0] : null);
const LEGAL = /\b(group|llc|ltd|inc|healthcare)\b/g;
const TENANT_SUFFIX = /-?(prod|cloud|trial|sandbox|us|eu|holdings|health-group)$/;

export function matchAccounts(accounts: Account[], tenants: Tenant[]): { byAccount: Map<string, Match>; byTenant: Map<string, string[]> } {
  const tDomain = new Map<string, Set<string>>();
  const tName = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, id: string) => { if (!k) return; if (!m.has(k)) m.set(k, new Set()); m.get(k)!.add(id); };
  for (const t of tenants) {
    for (const d of [t.domain?.split(".")[0], emailRoot(t.billingEmail), emailRoot(t.ownerEmail)]) add(tDomain, norm(d), t.id); // tenant domains are usually bare roots, a few include the TLD
    add(tName, norm(t.name.replace(TENANT_SUFFIX, "")), t.id);
  }

  const byAccount = new Map<string, Match>();
  for (const a of accounts) {
    const dKey = a.domain ? norm(a.domain.split(".")[0]) : "";
    const nKey = norm(a.name.toLowerCase().replace(LEGAL, ""));
    const union = (...sets: (Set<string> | undefined)[]) => [...new Set(sets.flatMap((s) => [...(s ?? [])]))].sort();
    let m: Match;
    if (dKey && tDomain.get(dKey)?.size) {
      m = { tenantIds: union(tDomain.get(dKey), tName.get(dKey)), confidence: "high", how: "domain match", sharedWith: [] };
    } else if (tName.get(nKey)?.size || tDomain.get(nKey)?.size) {
      m = { tenantIds: union(tName.get(nKey), tDomain.get(nKey)), confidence: "medium", how: "company name only", sharedWith: [] };
    } else {
      const prefix = nKey.length >= 8
        ? union(...[...tDomain.entries(), ...tName.entries()].filter(([k]) => k.startsWith(nKey)).map(([, v]) => v)) : [];
      m = prefix.length
        ? { tenantIds: prefix, confidence: "low", how: "name prefix only (possible rebrand)", sharedWith: [] }
        : { tenantIds: [], confidence: "none", how: "no usage account found", sharedWith: [] };
    }
    byAccount.set(a.id, m);
  }

  const byTenant = new Map<string, string[]>();
  for (const [aid, m] of byAccount) for (const t of m.tenantIds) byTenant.set(t, [...(byTenant.get(t) ?? []), aid]);
  for (const [aid, m] of byAccount) {
    const sharers = new Set(m.tenantIds.flatMap((t) => byTenant.get(t) ?? []));
    sharers.delete(aid);
    if (sharers.size) { m.confidence = "ambiguous"; m.sharedWith = [...sharers].sort(); m.how += " - shared with duplicate CRM record(s)"; }
  }
  return { byAccount, byTenant };
}
