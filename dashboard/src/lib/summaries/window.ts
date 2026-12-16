// Pure code, copied verbatim to dashboard/src/lib/summaries/window.ts (only the contract import differs): keep them the same.
import type { SummaryPeriod, SummaryRange } from '../../api/contract';

/**
 * The period an executive summary covers and the one it's compared with, in the summary's time zone. Days start at
 * local midnight, so "last 7 days" run at 06:00 in Stockholm covers the 7 whole Stockholm days before today.
 */

export const SUMMARY_RANGE_IDS: readonly SummaryRange[] = ['last_7d', 'last_14d', 'last_28d', 'last_30d', 'last_90d', 'last_week', 'last_month', 'last_quarter', 'month_to_date'];

export interface Windows { period: { from: Date; to: Date }; previous: { from: Date; to: Date } }

const formats = new Map<string, Intl.DateTimeFormat>();
/** The local calendar date and time of `t` in `tz`. */
function parts(t: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; s: number; wd: number } {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' });
    formats.set(tz, f);
  }
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(t))) o[p.type] = p.value;
  return {
    y: Number(o.year), mo: Number(o.month), d: Number(o.day), h: Number(o.hour), mi: Number(o.minute), s: Number(o.second),
    wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday),
  };
}

/** tz's offset from UTC at `t`, in ms. */
function offset(t: number, tz: string): number {
  const p = parts(t, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000;
}

/** Epoch ms of local midnight on y-mo-d in tz (month and day may overflow: Date.UTC normalizes them). */
export function localMidnight(y: number, mo: number, d: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d);
  let t = guess - offset(guess, tz);
  // across a DST change the offset at midnight differs from the one at the guess
  const again = guess - offset(t, tz);
  if (again !== t) t = again;
  return t;
}

/** Midnight `days` local days after the local day of `t` (negative: before). */
function dayStart(t: number, tz: string, days = 0): number {
  const p = parts(t, tz);
  return localMidnight(p.y, p.mo, p.d + days, tz);
}

export function summaryWindows(range: SummaryRange, tz: string, now = Date.now()): Windows {
  const span = (from: number, to: number) => ({ from: new Date(from), to: new Date(to) });
  const p = parts(now, tz);
  const today = localMidnight(p.y, p.mo, p.d, tz);
  const rolling = /^last_(\d+)d$/.exec(range);
  if (rolling) {
    const n = Number(rolling[1]);
    const from = dayStart(today, tz, -n);
    return { period: span(from, today), previous: span(dayStart(from, tz, -n), from) };
  }
  switch (range) {
    case 'last_week': {
      const monday = dayStart(today, tz, -((p.wd + 6) % 7)); // this week's Monday
      const from = dayStart(monday, tz, -7);
      return { period: span(from, monday), previous: span(dayStart(from, tz, -7), from) };
    }
    case 'last_month': {
      const thisMonth = localMidnight(p.y, p.mo, 1, tz);
      const from = localMidnight(p.y, p.mo - 1, 1, tz);
      return { period: span(from, thisMonth), previous: span(localMidnight(p.y, p.mo - 2, 1, tz), from) };
    }
    case 'last_quarter': {
      const q = Math.floor((p.mo - 1) / 3) * 3 + 1; // first month of this quarter
      const thisQuarter = localMidnight(p.y, q, 1, tz);
      const from = localMidnight(p.y, q - 3, 1, tz);
      return { period: span(from, thisQuarter), previous: span(localMidnight(p.y, q - 6, 1, tz), from) };
    }
    case 'month_to_date': {
      const from = localMidnight(p.y, p.mo, 1, tz);
      // on the 1st before any of the month has passed, the month so far is empty: show the last hour at least
      const to = Math.max(now, from + 3600_000);
      const prevFrom = localMidnight(p.y, p.mo - 1, 1, tz);
      return { period: span(from, to), previous: span(prevFrom, Math.min(prevFrom + (to - from), from)) };
    }
    default:
      throw new RangeError(`range must be one of ${SUMMARY_RANGE_IDS.join(', ')}`); // sanitizeConfig checks it first
  }
}

export const toPeriod = (w: { from: Date; to: Date }): SummaryPeriod => ({ from: w.from.toISOString(), to: w.to.toISOString() });

const DATE = new Map<string, Intl.DateTimeFormat>();
/** "8–14 Dec 2026", "1 Nov – 30 Nov 2026", "Oct – Dec 2026": the period's days in tz, the end day inclusive. */
export function periodLabel(w: { from: string | Date; to: string | Date }, tz: string): string {
  const key = tz;
  let f = DATE.get(key);
  if (!f) DATE.set(key, (f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric' })));
  const from = new Date(w.from).getTime();
  const last = new Date(w.to).getTime() - 1;
  const a = f.formatToParts(from).reduce<Record<string, string>>((o, x) => ({ ...o, [x.type]: x.value }), {});
  const b = f.formatToParts(last).reduce<Record<string, string>>((o, x) => ({ ...o, [x.type]: x.value }), {});
  if (a.year === b.year && a.month === b.month) return a.day === b.day ? `${a.day} ${a.month} ${a.year}` : `${a.day}–${b.day} ${a.month} ${a.year}`;
  if (a.year === b.year) return `${a.day} ${a.month} – ${b.day} ${b.month} ${b.year}`;
  return `${a.day} ${a.month} ${a.year} – ${b.day} ${b.month} ${b.year}`;
}

/** Local midnights from the day of w.from up to w.to: the starts of the period's days. */
export function localDays(w: { from: Date; to: Date }, tz: string): number[] {
  const p = parts(w.from.getTime(), tz);
  const out: number[] = [];
  for (let i = 0; i < 400; i++) {
    const t = localMidnight(p.y, p.mo, p.d + i, tz);
    if (t >= w.to.getTime()) break;
    out.push(t);
  }
  return out;
}
