import { describe, expect, it } from 'vitest';
import { localDays, localMidnight, periodLabel, summaryWindows } from '../src/lib/summaries/window';

const at = (iso: string) => Date.parse(iso);
const iso = (w: { from: Date; to: Date }) => [w.from.toISOString(), w.to.toISOString()];

describe('summaryWindows', () => {
  it('covers whole local days before today, compared with as many days before', () => {
    // Wed 16 Dec 2026 06:00 in Stockholm (UTC+1)
    const w = summaryWindows('last_7d', 'Europe/Stockholm', at('2026-12-16T05:00:00Z'));
    expect(iso(w.period)).toEqual(['2026-12-08T23:00:00.000Z', '2026-12-15T23:00:00.000Z']);
    expect(iso(w.previous)).toEqual(['2026-12-01T23:00:00.000Z', '2026-12-08T23:00:00.000Z']);
  });

  it('uses the local day, not the UTC one', () => {
    // 23:30 UTC on 15 Dec is already 16 Dec in Stockholm
    const w = summaryWindows('last_7d', 'Europe/Stockholm', at('2026-12-15T23:30:00Z'));
    expect(w.period.to.toISOString()).toBe('2026-12-15T23:00:00.000Z');
  });

  it('takes last week as Monday to Sunday', () => {
    const w = summaryWindows('last_week', 'UTC', at('2026-12-16T10:00:00Z')); // a Wednesday
    expect(iso(w.period)).toEqual(['2026-12-07T00:00:00.000Z', '2026-12-14T00:00:00.000Z']);
    expect(iso(w.previous)).toEqual(['2026-11-30T00:00:00.000Z', '2026-12-07T00:00:00.000Z']);
    // on a Monday, last week is the week that just ended
    expect(summaryWindows('last_week', 'UTC', at('2026-12-14T06:00:00Z')).period.from.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    // on a Sunday too
    expect(summaryWindows('last_week', 'UTC', at('2026-12-13T06:00:00Z')).period.from.toISOString()).toBe('2026-11-30T00:00:00.000Z');
  });

  it('compares calendar months and quarters with the ones before, across years', () => {
    const m = summaryWindows('last_month', 'UTC', at('2027-01-05T06:00:00Z'));
    expect(iso(m.period)).toEqual(['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z']);
    expect(iso(m.previous)).toEqual(['2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z']);
    const q = summaryWindows('last_quarter', 'UTC', at('2027-02-10T06:00:00Z'));
    expect(iso(q.period)).toEqual(['2026-10-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z']);
    expect(iso(q.previous)).toEqual(['2026-07-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z']);
  });

  it('compares month to date with as long a start of the month before', () => {
    const w = summaryWindows('month_to_date', 'UTC', at('2026-12-10T12:00:00Z'));
    expect(iso(w.period)).toEqual(['2026-12-01T00:00:00.000Z', '2026-12-10T12:00:00.000Z']);
    expect(iso(w.previous)).toEqual(['2026-11-01T00:00:00.000Z', '2026-11-10T12:00:00.000Z']);
    // March 30 → February has fewer days: the previous period stops at the end of February
    const mar = summaryWindows('month_to_date', 'UTC', at('2027-03-31T00:00:00Z'));
    expect(mar.previous.to.toISOString()).toBe('2027-03-01T00:00:00.000Z');
    // just after midnight on the 1st: never empty
    const first = summaryWindows('month_to_date', 'UTC', at('2026-12-01T00:00:00Z'));
    expect(first.period.to.getTime() - first.period.from.getTime()).toBe(3600_000);
  });

  it('keeps days whole across a DST change', () => {
    // Stockholm leaves summer time on 25 Oct 2026: that day has 25 hours
    const w = summaryWindows('last_7d', 'Europe/Stockholm', at('2026-10-28T08:00:00Z'));
    expect(iso(w.period)).toEqual(['2026-10-20T22:00:00.000Z', '2026-10-27T23:00:00.000Z']);
    expect(localDays(w.period, 'Europe/Stockholm')).toHaveLength(7);
    expect(new Date(localMidnight(2026, 10, 26, 'Europe/Stockholm')).toISOString()).toBe('2026-10-25T23:00:00.000Z');
    expect(new Date(localMidnight(2026, 3, 29, 'America/New_York')).toISOString()).toBe('2026-03-29T04:00:00.000Z');
  });

  it('rejects unknown ranges', () => {
    expect(() => summaryWindows('last_year' as never, 'UTC')).toThrow(/range must be one of/);
  });
});

describe('periodLabel', () => {
  it('names the days, the end inclusive', () => {
    expect(periodLabel({ from: '2026-12-08T00:00:00Z', to: '2026-12-15T00:00:00Z' }, 'UTC')).toBe('8–14 Dec 2026');
    expect(periodLabel({ from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }, 'UTC')).toBe('1–30 Nov 2026');
    expect(periodLabel({ from: '2026-11-23T00:00:00Z', to: '2026-12-07T00:00:00Z' }, 'UTC')).toBe('23 Nov – 6 Dec 2026');
    expect(periodLabel({ from: '2026-12-29T00:00:00Z', to: '2027-01-05T00:00:00Z' }, 'UTC')).toBe('29 Dec 2026 – 4 Jan 2027');
    expect(periodLabel({ from: '2026-12-08T00:00:00Z', to: '2026-12-09T00:00:00Z' }, 'UTC')).toBe('8 Dec 2026');
  });
});
