import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SummaryKpi, SummarySection } from '../src/contract';
import { highlights, sectionBullets } from '../src/lib/summaries/bullets';
import { formatChange, formatValue, kpiLine } from '../src/lib/summaries/format';
import { kpi, trendOf, verdictOf, vitalRating } from '../src/lib/summaries/trend';

const count = { id: 'visitors', label: 'Visitors', unit: 'count' as const, better: 'up' as const };
const share = { id: 'bounce_rate', label: 'Bounce rate', unit: 'percent' as const, better: 'down' as const };

describe('kpi trends', () => {
  it('computes change, delta, trend and verdict', () => {
    const k = kpi(count, { value: 1200, previous: 1000 });
    expect(k).toMatchObject({ value: 1200, previous: 1000, delta: 200, change: 0.2, trend: 'up', verdict: 'good' });
    expect(kpi(share, { value: 0.5, previous: 0.4 })).toMatchObject({ trend: 'up', verdict: 'bad' });
  });
  it('calls small moves flat', () => {
    expect(trendOf('count', 1010, 1000)).toBe('flat');
    expect(trendOf('count', 5, 2)).toBe('flat'); // tiny counts
    expect(trendOf('count', 12, 2)).toBe('up');
    expect(trendOf('percent', 0.403, 0.4)).toBe('flat'); // 0.3 points
    expect(trendOf('percent', 0.41, 0.4)).toBe('up');
    expect(verdictOf('up', 'flat')).toBe('neutral');
    expect(verdictOf('none', 'up')).toBe('neutral');
  });
  it('has no trend without a previous value, and no change from zero', () => {
    expect(kpi(count, { value: 10, previous: null })).toMatchObject({ trend: null, verdict: null, change: null, delta: null });
    expect(kpi(count, { value: 10, previous: 0 })).toMatchObject({ trend: 'up', change: null, delta: 10 });
    expect(kpi(count, { value: null, previous: 4 })).toMatchObject({ value: null, previous: null });
    expect(kpi(count, { value: Number.NaN, previous: 4 }).value).toBeNull();
  });
  it('rates Web Vitals by Google’s thresholds', () => {
    expect(vitalRating('lcp', 2400)).toBe('good');
    expect(vitalRating('lcp', 3000)).toBe('needs_improvement');
    expect(vitalRating('cls', 0.3)).toBe('poor');
    expect(vitalRating('lcp', null)).toBeUndefined();
  });
});

describe('format', () => {
  it('formats values per unit', () => {
    expect(formatValue(4210, 'count')).toBe('4,210');
    expect(formatValue(234_000, 'count')).toBe('234k');
    expect(formatValue(0.034, 'percent')).toBe('3.4%');
    expect(formatValue(0.0042, 'percent')).toBe('0.42%');
    expect(formatValue(2140, 'ms')).toBe('2.14 s');
    expect(formatValue(180, 'ms')).toBe('180 ms');
    expect(formatValue(1240, 'money', 'EUR')).toBe('€1,240');
    expect(formatValue(null, 'count')).toBe('–');
  });
  it('formats changes, shares in points', () => {
    expect(formatChange(kpi(count, { value: 1120, previous: 1000 }))).toBe('+12%');
    expect(formatChange(kpi(share, { value: 0.42, previous: 0.5 }))).toBe('−8 pts');
    expect(formatChange(kpi(count, { value: 10, previous: null }))).toBe('');
    expect(kpiLine(kpi(count, { value: 1120, previous: 1000 }))).toBe('Visitors: 1,120 ▲ +12%');
  });
});

const section = (kpis: SummaryKpi[], extra: Partial<SummarySection> = {}): SummarySection =>
  ({ id: 'traffic', title: 'Traffic', page: 'overview', status: 'ok', note: null, kpis, charts: [], bullets: [], ...extra });
const WEEK = 7 * 86_400_000;

describe('bullets', () => {
  it('says what moved, biggest first, and skips small moves', () => {
    const b = sectionBullets(section([
      kpi(count, { value: 1050, previous: 1000 }),
      kpi({ ...count, id: 'sessions', label: 'Sessions' }, { value: 1500, previous: 1000 }),
      kpi(share, { value: 0.35, previous: 0.4 }),
    ]), WEEK);
    expect(b.map((x) => x.text)).toEqual(['Sessions up 50% to 1,500', 'Bounce rate down 5 points to 35%']);
    expect(b[0].tone).toBe('good');
    expect(b[1].tone).toBe('good');
  });
  it('says doubled and fell', () => {
    expect(sectionBullets(section([kpi(count, { value: 2500, previous: 1000 })]), WEEK)[0].text).toBe('Visitors more than doubled to 2,500');
    expect(sectionBullets(section([kpi(count, { value: 200, previous: 1000 })]), WEEK)[0].text).toBe('Visitors fell to 200, from 1,000');
    const pos = { id: 'position', label: 'Avg. position', unit: 'position' as const, better: 'down' as const };
    expect(sectionBullets(section([kpi(pos, { value: 6.4, previous: 8.1 })]), WEEK)[0]).toMatchObject({ text: 'Avg. position improved from 8.1 to 6.4', tone: 'good' });
  });
  it('notes a Web Vital changing band and uptime falling short', () => {
    const lcp = { id: 'lcp', label: 'Largest Contentful Paint', unit: 'ms' as const, better: 'down' as const };
    const b = sectionBullets(section([kpi(lcp, { value: 2900, previous: 2300, rating: 'needs_improvement' })], { id: 'performance' }), WEEK);
    expect(b[0]).toMatchObject({ text: 'LCP went from good to needs improvement (2.9 s at p75)', tone: 'bad' });
    const up = { id: 'uptime', label: 'Uptime', unit: 'percent' as const, better: 'up' as const };
    expect(sectionBullets(section([kpi(up, { value: 0.995, previous: 1 })], { id: 'reliability' }), WEEK)[0].text).toBe('Uptime was 99.5%: about 50 minutes down');
    expect(sectionBullets(section([kpi(up, { value: 0.99, previous: 1 })], { id: 'reliability' }), WEEK)[0].text).toBe('Uptime was 99%: about 2 hours down');
    expect(sectionBullets(section([kpi(up, { value: 0.994, previous: 1 })], { id: 'reliability' }), 86_400_000)[0].text).toBe('Uptime was 99.4%: about 9 minutes down');
  });
  it('finds risers in breakdowns', () => {
    const b = sectionBullets(section([], {
      charts: [{
        id: 'referrers', title: 'Top referrers (visits)', kind: 'bars', unit: 'count', rows: [
          { label: 'google.com', value: 500, previous: 480, change: 0.04 },
          { label: 'chatgpt.com', value: 220, previous: 100, change: 1.2 },
          { label: 'news.ycombinator.com', value: 90, previous: 0, change: null },
        ],
      }],
    }), WEEK);
    expect(b.map((x) => x.text)).toEqual(['chatgpt.com up 120% to 220 in top referrers (visits)']);
  });
  it('writes nothing for sections without data, and ranks highlights across sections', () => {
    expect(sectionBullets(section([kpi(count, { value: 2500, previous: 1000 })], { status: 'not_connected' }), WEEK)).toEqual([]);
    const a = section([], { bullets: [{ text: 'a', tone: 'good', weight: 1 }, { text: 'b', tone: 'neutral', weight: 1 }] });
    const c = section([], { id: 'conversions', bullets: [{ text: 'c', tone: 'bad', weight: 0.9 }] });
    expect(highlights([a, c]).map((h) => [h.section, h.text])).toEqual([['conversions', 'c'], ['traffic', 'a'], ['traffic', 'b']]);
  });
});

describe('format positions', () => {
  it('moves an average rank in places', () => {
    const pos = { id: 'position', label: 'Avg. position', unit: 'position' as const, better: 'down' as const };
    expect(formatChange(kpi(pos, { value: 6.4, previous: 8.1 }))).toBe('−1.7');
  });
});

describe('dashboard copies', () => {
  it('are the same code as the backend’s (the wizard, the report and mock mode use them)', () => {
    for (const f of ['window', 'format', 'trend', 'bullets', 'slides', 'pptx', 'html']) {
      const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
      expect(read(`../../dashboard/src/lib/summaries/${f}.ts`).replace("'../../api/contract'", "'../../contract'"), f).toBe(read(`../src/lib/summaries/${f}.ts`));
    }
  });
});
