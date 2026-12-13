/**
 * "Today" for this dataset. Both systems stop on 2025-03-14 (latest CRM activity and last usage day),
 * so we anchor every "days ago / days until" calculation there instead of the wall clock.
 * Override with AS_OF=YYYY-MM-DD.
 */
export const TODAY_ISO = process.env.AS_OF ?? "2025-03-14";
export const TODAY = new Date(`${TODAY_ISO}T00:00:00Z`);
export const WEEKS = 13; // 90 days of usage history

const DAY = 86_400_000;
export function daysBetween(from: string | null | undefined, to: string | null | undefined): number | null {
  if (!from || !to) return null;
  return Math.round((Date.parse(to.slice(0, 10) + "T00:00:00Z") - Date.parse(from.slice(0, 10) + "T00:00:00Z")) / DAY);
}
export const daysSince = (d: string | null | undefined) => daysBetween(d, TODAY_ISO);
export const daysUntil = (d: string | null | undefined) => daysBetween(TODAY_ISO, d);

export const money = (v: number | null | undefined) =>
  v == null ? "n/a" : v >= 1_000_000 ? `$${(v / 1_000_000).toFixed(2)}M` : v >= 1000 ? `$${Math.round(v / 1000)}k` : `$${Math.round(v)}`;
export const pct = (v: number | null | undefined) => (v == null ? "n/a" : `${v >= 0 ? "+" : ""}${Math.round(v * 100)}%`);
