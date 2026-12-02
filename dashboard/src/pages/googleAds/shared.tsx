import type { AdsChange, AdsPlanStatus, AdsVerdict } from '../../api/contract';

const DAY = 86400e3;
/** Google Ads' numbers are per whole day: ranges under 7 days show the last 30 days instead. */
export const ADS_DAYS = 30;
export const adsRange = (to: string): { from: string; to: string } => ({ from: new Date(Date.parse(to) - ADS_DAYS * DAY).toISOString(), to });

export const VERDICT: Record<AdsVerdict, { dot: string; label: string; order: number }> = {
  working: { dot: 'bg-good', label: 'Working', order: 0 },
  limited: { dot: 'bg-warn', label: 'Limited by budget', order: 1 },
  weak: { dot: 'bg-warn', label: 'Weak', order: 2 },
  not_converting: { dot: 'bg-bad', label: 'Not converting', order: 3 },
  little_data: { dot: 'bg-faint', label: 'Too little data', order: 4 },
};
export const PLAN_STATUS: Record<AdsPlanStatus, string> = { queued: 'Starting', running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
export const isLivePlan = (s: AdsPlanStatus) => s === 'queued' || s === 'running';
export const usd = (n: number | null) => (n === null ? '–' : n < 0.01 ? '< $0.01' : `$${n.toFixed(2)}`);

/** Money in the Ads account's currency: whole units from 100 up, cents below (or when `cents`). */
export function money(n: number | null | undefined, currency: string | null | undefined, cents?: boolean): string {
  if (n == null) return '–';
  const digits = cents || Math.abs(n) < 100 ? 2 : 0;
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);
  } catch {
    return `${n.toFixed(digits)} ${currency ?? ''}`.trim();
  }
}
/** 1234567890 becomes 123-456-7890 */
export const fmtCustomerId = (id: string | null) => (id && /^\d{10}$/.test(id) ? `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}` : id ?? '–');
export const fmtShare = (r: number | null) => (r == null ? '–' : r < 0.005 ? '<1%' : `${Math.round(r * 100)}%`);
export const fmtRoas = (r: number | null) => (r == null ? '–' : `${r.toFixed(r < 10 ? 2 : 1)}×`);
export const fmtDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** "Daily budget of A: €20.00 → €35.00", "Pause A", "Enable A". */
export function changeSentence(c: AdsChange, currency: string | null): string {
  const names = c.campaigns.map((x) => x.name).join(', ') || 'a campaign';
  if (c.kind === 'pause') return `Pause ${names}`;
  if (c.kind === 'enable') return `Enable ${names}`;
  const what = c.campaigns.length > 1 ? `Shared daily budget of ${names}` : `Daily budget of ${names}`;
  return `${what}: ${money(c.before, currency, true)} → ${money(c.after, currency, true)}`;
}
