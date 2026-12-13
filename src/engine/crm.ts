/**
 * CRM HTTP client. The CRM is only reachable through its API (by design), so this handles
 * pagination, transient failures (retries with backoff on network errors / 5xx / 429) and
 * missing optional fields (normalised to null).
 */

export const CRM_BASE = process.env.CRM_BASE_URL ?? "http://localhost:3001";

export type Stage = "prospect" | "evaluation" | "mvp" | "customer" | "closed_lost";

export interface Account {
  id: string; name: string; domain: string | null; industry: string | null; employeeCount: number | null;
  ownerId: string | null; stage: Stage; createdAt: string; updatedAt: string; lastContactAt: string | null;
  nextStep: string | null; opportunityAmount: number | null; closeDate: string | null; icpTier: string | null;
}
export interface Contact { id: string; accountId: string; name: string; email: string | null; title: string | null; persona: string | null; lastContactedAt: string | null }
export type Activity =
  | { id: string; accountId: string; type: "email"; direction: "inbound" | "outbound"; timestamp: string; contactId?: string | null; subject?: string | null }
  | { id: string; accountId: string; type: "meeting"; timestamp: string; contactIds?: string[]; outcome?: "positive" | "neutral" | "negative" | null }
  | { id: string; accountId: string; type: "stage_change"; timestamp: string; from?: string | null; to?: string | null }
  | { id: string; accountId: string; type: "note"; timestamp: string; text?: string | null };
export interface Opportunity {
  id: string; accountId: string; name: string | null; stage: string | null; value: number | null; openedAt: string | null;
  closeDate: string | null; lastStageChangeAt: string | null; nextStep: string | null; ownerId: string | null; status: string | null;
}
export interface Task { id: string; accountId: string; contactId: string | null; ownerId: string | null; title: string | null; description: string | null; dueDate: string | null; completed: boolean; createdAt: string | null }

export interface CrmAccountBundle { account: Account; contacts: Contact[]; activities: Activity[]; opportunities: Opportunity[]; tasks: Task[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class CrmError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

/** GET with retries. 4xx (other than 429) are not retried: they won't get better. */
export async function crmGet<T>(path: string, { retries = 3, timeoutMs = 10_000 } = {}): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${CRM_BASE}${path}`, { signal: ctrl.signal });
      if (res.ok) return (await res.json()) as T;
      const body = await res.text().catch(() => "");
      const err = new CrmError(`CRM ${res.status} on GET ${path}: ${body.slice(0, 200)}`, res.status);
      if (res.status < 500 && res.status !== 429) throw err;
      lastErr = err;
    } catch (e) {
      if (e instanceof CrmError && e.status && e.status < 500 && e.status !== 429) throw e;
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
    await sleep(200 * 2 ** attempt);
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Follow limit/offset pagination until has_more is false. */
export async function crmGetAll<T>(path: string, key: string): Promise<T[]> {
  const out: T[] = [];
  let offset = 0;
  for (let guard = 0; guard < 1000; guard++) {
    const sep = path.includes("?") ? "&" : "?";
    const page = await crmGet<Record<string, unknown>>(`${path}${sep}limit=100&offset=${offset}`);
    const items = (page[key] as T[] | undefined) ?? [];
    out.push(...items);
    const meta = page.meta as { has_more?: boolean; next_offset?: number | null } | undefined;
    if (!meta?.has_more || items.length === 0) break;
    offset = meta.next_offset ?? offset + items.length;
  }
  return out;
}

const nn = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

function normAccount(a: Partial<Account> & { id: string; name: string; stage: Stage }): Account {
  return {
    id: a.id, name: a.name, stage: a.stage, domain: nn(a.domain) ?? null, industry: nn(a.industry) ?? null,
    employeeCount: nn(a.employeeCount) ?? null, ownerId: nn(a.ownerId) ?? null, createdAt: a.createdAt ?? "", updatedAt: a.updatedAt ?? "",
    lastContactAt: nn(a.lastContactAt) ?? null, nextStep: nn(a.nextStep) ?? null, opportunityAmount: nn(a.opportunityAmount) ?? null,
    closeDate: nn(a.closeDate) ?? null, icpTier: nn(a.icpTier) ?? null,
  };
}

/** Run async work over items with a small concurrency limit. */
async function pool<I, O>(items: I[], limit: number, fn: (i: I) => Promise<O>): Promise<O[]> {
  const out: O[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

export interface CrmLoadResult { bundles: CrmAccountBundle[]; errors: string[] }

/** Load every account with its contacts, activities, opportunities and tasks. Partial failures are recorded, not fatal. */
export async function loadCrm(): Promise<CrmLoadResult> {
  const errors: string[] = [];
  const accounts = (await crmGetAll<Account>("/accounts", "accounts")).map((a) => normAccount(a));
  const bundles = await pool(accounts, 8, async (account) => {
    const id = encodeURIComponent(account.id);
    const safe = async <T>(what: string, p: Promise<T>, fallback: T): Promise<T> => {
      try { return await p; } catch (e) { errors.push(`${account.id} ${what}: ${(e as Error).message}`); return fallback; }
    };
    const [contacts, activities, oppsRes, tasks] = await Promise.all([
      safe("contacts", crmGetAll<Contact>(`/accounts/${id}/contacts`, "contacts"), []),
      safe("activities", crmGetAll<Activity>(`/accounts/${id}/activities`, "activities"), []),
      safe("opportunities", crmGet<{ opportunities: Opportunity[] }>(`/accounts/${id}/opportunities`), { opportunities: [] }),
      safe("tasks", crmGetAll<Task>(`/accounts/${id}/tasks`, "tasks"), []),
    ]);
    activities.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return { account, contacts, activities, opportunities: oppsRes.opportunities ?? [], tasks } satisfies CrmAccountBundle;
  });
  return { bundles, errors };
}

/** Write helpers (in-memory on the mock CRM). Only called after the AE confirms. */
export async function crmPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${CRM_BASE}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new CrmError(`CRM ${res.status} on POST ${path}: ${(await res.text()).slice(0, 200)}`, res.status);
  return (await res.json()) as T;
}
