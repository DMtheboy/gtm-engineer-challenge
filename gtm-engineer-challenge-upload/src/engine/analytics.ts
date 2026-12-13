/**
 * Reads the analytics SQLite DB (read-only) and returns one usage/billing summary per tenant.
 * Usage = PRODUCTION, non-NFR events only (NFR = not-for-resale/internal; sandbox = testing).
 */
import Database from "better-sqlite3";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TODAY_ISO, WEEKS } from "./config.ts";

export const ANALYTICS_PATH =
  process.env.ANALYTICS_DB ?? resolve(fileURLToPath(new URL("../..", import.meta.url)), "data/analytics/analytics.sqlite");

export interface Tenant {
  id: string; name: string; domain: string | null; billingEmail: string | null; ownerEmail: string | null; region: string | null;
  environmentType: string; createdAt: string | null; isTrial: boolean;
  /** production non-NFR requests per week; index 0 = 7 days ending TODAY */
  weeklyRequests: number[];
  firstUsage: string | null; lastUsage: string | null;
  sandboxRequests90d: number;
  contract: { type: string; amount: number | null; balance: number | null; start: string | null; end: string | null } | null;
  alerts: { type: string; name: string; date: string }[];
  apiKeys: { active: number; inactive: number; lastUsed: string | null };
}

export function loadAnalytics(path = ANALYTICS_PATH): Tenant[] {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const customers = db.prepare("SELECT * FROM customers ORDER BY id").all() as Record<string, string | null>[];
    const weekly = new Map<string, number[]>();
    for (const r of db.prepare(`
        SELECT customer_id c, CAST((julianday(?) - julianday(event_date)) / 7 AS INTEGER) wk, SUM(quantity) q
        FROM usage_events WHERE event_type='request' AND environment_type='PRODUCTION' AND is_nfr=0 GROUP BY 1, 2`).all(TODAY_ISO) as { c: string; wk: number; q: number }[]) {
      if (r.wk < 0 || r.wk >= WEEKS) continue;
      if (!weekly.has(r.c)) weekly.set(r.c, new Array(WEEKS).fill(0));
      weekly.get(r.c)![r.wk] += r.q;
    }
    const span = new Map((db.prepare(`
        SELECT customer_id c, MIN(event_date) f, MAX(event_date) l FROM usage_events
        WHERE environment_type='PRODUCTION' AND is_nfr=0 GROUP BY 1`).all() as { c: string; f: string; l: string }[]).map((r) => [r.c, r]));
    const sandbox = new Map((db.prepare(`
        SELECT customer_id c, SUM(quantity) q FROM usage_events WHERE event_type='request' AND environment_type='SANDBOX' GROUP BY 1`)
      .all() as { c: string; q: number }[]).map((r) => [r.c, r.q]));
    const contracts = new Map((db.prepare("SELECT * FROM contracts").all() as Record<string, string | number | null>[]).map((r) => [r.customer_id as string, r]));
    const alertNames = new Map((db.prepare("SELECT id, name FROM alerts").all() as { id: string; name: string }[]).map((r) => [r.id, r.name]));
    const alerts = new Map<string, Tenant["alerts"]>();
    for (const r of db.prepare("SELECT * FROM customer_alert_history WHERE alert_status='triggered' ORDER BY created_at DESC").all() as Record<string, string>[]) {
      if (!alerts.has(r.customer_id)) alerts.set(r.customer_id, []);
      alerts.get(r.customer_id)!.push({ type: r.alert_id, name: alertNames.get(r.alert_id) ?? r.alert_id, date: r.created_at.slice(0, 10) });
    }
    const keys = new Map((db.prepare(`SELECT customer_id c, SUM(active=1) a, SUM(active=0) i, MAX(last_used_at) l FROM api_keys GROUP BY 1`)
      .all() as { c: string; a: number; i: number; l: string | null }[]).map((r) => [r.c, r]));

    return customers.map((c) => {
      const id = c.id as string;
      const k = contracts.get(id);
      const kk = keys.get(id);
      const s = span.get(id);
      return {
        id, name: c.customer_name as string, domain: c.domain, billingEmail: c.billing_email, ownerEmail: c.owner_email, region: c.region,
        environmentType: c.environment_type as string, createdAt: c.created_at,
        isTrial: /-(trial|sandbox)$/.test(c.customer_name as string) || c.environment_type === "SANDBOX",
        weeklyRequests: weekly.get(id) ?? new Array(WEEKS).fill(0),
        firstUsage: s?.f ?? null, lastUsage: s?.l ?? null,
        sandboxRequests90d: sandbox.get(id) ?? 0,
        contract: k ? { type: k.type as string, amount: k.amount as number | null, balance: k.balance as number | null,
          start: (k.starting_at as string | null)?.slice(0, 10) ?? null, end: (k.ending_before as string | null)?.slice(0, 10) ?? null } : null,
        alerts: alerts.get(id) ?? [],
        apiKeys: { active: kk?.a ?? 0, inactive: kk?.i ?? 0, lastUsed: kk?.l?.slice(0, 10) ?? null },
      };
    });
  } finally {
    db.close();
  }
}
