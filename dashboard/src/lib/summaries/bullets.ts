// Pure code, copied verbatim to dashboard/src/lib/summaries/bullets.ts (only the contract import differs): keep them the same.
import type { SummaryBullet, SummaryKpi, SummarySection, SummarySectionId } from '../../api/contract';
import { formatValue } from './format';
import { vitalRating } from './trend';

/**
 * Short, computed bullets: the numbers that moved most, a Web Vital changing band, uptime that fell short, and the
 * risers in the breakdowns. Rules, not a model: the same report always gets the same bullets.
 */

const MAX_PER_SECTION = 4;
const MAX_HIGHLIGHTS = 5;
/** Relative moves smaller than this aren't worth a bullet (shares: in points, see below). */
const MIN_CHANGE = 0.1;
const MIN_POINTS = 0.01;
/** A riser in a breakdown must have at least this much now. */
const MIN_ROW_VALUE = 10;

/** How much a section's news counts for the highlights. */
const SECTION_WEIGHT: Record<SummarySectionId, number> = {
  traffic: 1, conversions: 1.2, seo: 1, ai_visibility: 1, ai_traffic: 0.9, paid: 1, performance: 0.8, reliability: 0.9, site_health: 0.7, competitors: 0.9, custom: 1,
};

const pct = (v: number) => `${Math.round(Math.abs(v) * 100)}%`;
const lower = (s: string) => (/^[A-Z][a-z]/.test(s) && !/^(Google|Lighthouse|AI|JavaScript)\b/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
const VITAL_NAMES: Record<string, string> = { lcp: 'LCP', inp: 'INP', cls: 'CLS' };
const RATING: Record<string, string> = { good: 'good', needs_improvement: 'needs improvement', poor: 'poor' };

function kpiBullet(k: SummaryKpi, rank: number): SummaryBullet | null {
  if (k.trend !== 'up' && k.trend !== 'down') return null;
  if (k.value == null || k.previous == null || k.delta == null) return null;
  const now = formatValue(k.value, k.unit, k.currency);
  const before = formatValue(k.previous, k.unit, k.currency);
  const tone = k.verdict === 'good' ? 'good' : k.verdict === 'bad' ? 'bad' : 'neutral';
  const importance = 1 / (1 + rank * 0.25); // the section's first KPIs matter most
  if (k.unit === 'percent') {
    if (Math.abs(k.delta) < MIN_POINTS) return null;
    const pts = Math.round(Math.abs(k.delta) * 1000) / 10;
    return { text: `${k.label} ${k.trend} ${pts} points to ${now}`, tone, weight: Math.min(Math.abs(k.delta) * 10, 3) * importance };
  }
  if (k.unit === 'position') {
    const better = k.trend === 'down';
    return { text: `${k.label} ${better ? 'improved' : 'slipped'} from ${before} to ${now}`, tone, weight: Math.min(Math.abs(k.delta) / 3, 3) * importance };
  }
  if (k.change == null) {
    return k.previous === 0 ? { text: `${k.label}: ${now}, none in the previous period`, tone, weight: 1 * importance } : null;
  }
  if (Math.abs(k.change) < MIN_CHANGE) return null;
  const weight = Math.min(Math.abs(k.change), 3) * importance;
  if (k.change >= 1) return { text: `${k.label} ${k.change >= 2 ? `grew ${Math.round(k.value / k.previous)}×` : 'more than doubled'} to ${now}`, tone, weight };
  if (k.change <= -0.5) return { text: `${k.label} ${k.change <= -0.75 ? 'fell' : 'halved'} to ${now}, from ${before}`, tone, weight };
  return { text: `${k.label} ${k.trend} ${pct(k.change)} to ${now}`, tone, weight };
}

function ratingBullet(k: SummaryKpi): SummaryBullet | null {
  const name = VITAL_NAMES[k.id];
  if (!name || !k.rating || k.value == null) return null;
  const before = vitalRating(k.id, k.previous);
  const now = formatValue(k.value, k.unit);
  if (before && before !== k.rating) {
    const worse = ['good', 'needs_improvement', 'poor'].indexOf(k.rating) > ['good', 'needs_improvement', 'poor'].indexOf(before);
    return { text: `${name} went from ${RATING[before]} to ${RATING[k.rating]} (${now} at p75)`, tone: worse ? 'bad' : 'good', weight: 2 };
  }
  if (k.rating === 'poor') return { text: `${name} is poor: ${now} at p75`, tone: 'bad', weight: 1.5 };
  return null;
}

function uptimeBullet(k: SummaryKpi, periodMs: number): SummaryBullet | null {
  if (k.id !== 'uptime' || k.value == null || k.value >= 0.999) return null;
  const hours = (1 - k.value) * periodMs / 3600_000;
  const h = Math.round(hours), mins = Math.max(1, Math.round(hours * 60));
  const down = hours >= 1.5 ? `about ${h} hours` : hours >= 1 ? 'about an hour' : `about ${mins} minute${mins === 1 ? '' : 's'}`;
  return { text: `Uptime was ${formatValue(k.value, 'percent')}: ${down} down`, tone: 'bad', weight: k.value < 0.99 ? 2.5 : 1.5 };
}

/** Breakdown rows that grew a lot, or are new, e.g. "chatgpt.com up 120% to 340 in top referrers". */
function riserBullets(s: SummarySection): SummaryBullet[] {
  const out: SummaryBullet[] = [];
  for (const ch of s.charts) {
    if (ch.kind !== 'bars' || ch.unit === 'percent' || ch.unit === 'score') continue;
    const comparable = ch.rows.filter((r) => r.previous != null);
    if (!comparable.length) continue;
    const risers = comparable
      .filter((r) => r.value >= MIN_ROW_VALUE && (r.previous === 0 || (r.change != null && r.change >= 0.5)))
      .sort((a, b) => (b.value - (b.previous ?? 0)) - (a.value - (a.previous ?? 0)));
    const r = risers[0];
    if (!r) continue;
    const where = lower(ch.title);
    const value = formatValue(r.value, ch.unit, ch.currency);
    out.push(r.previous === 0
      ? { text: `New in ${where}: ${r.label} (${value})`, tone: 'neutral', weight: 0.6 }
      : { text: `${r.label} up ${pct(r.change!)} to ${value} in ${where}`, tone: 'neutral', weight: Math.min(r.change!, 2) * 0.4 });
  }
  return out;
}

export function sectionBullets(s: SummarySection, periodMs: number): SummaryBullet[] {
  if (s.status !== 'ok') return [];
  const all: SummaryBullet[] = [];
  s.kpis.forEach((k, i) => {
    const special = ratingBullet(k) ?? uptimeBullet(k, periodMs);
    const b = special ?? (k.rating || k.id === 'uptime' ? null : kpiBullet(k, i));
    if (b) all.push(b);
  });
  all.push(...riserBullets(s));
  // the latest competitor report's headline, when it's of this period: the news in a sentence
  if (s.brief?.current) all.push({ text: s.brief.headline, tone: 'neutral', weight: 1.2 });
  const seen = new Set<string>();
  return all
    .filter((b) => !seen.has(b.text) && !!seen.add(b.text))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_PER_SECTION)
    .map((b) => ({ ...b, weight: Math.round(b.weight * 1000) / 1000 }));
}

export function highlights(sections: SummarySection[]): Array<SummaryBullet & { section: SummarySectionId }> {
  return sections
    .flatMap((s) => s.bullets.map((b) => ({ ...b, section: s.id, score: b.weight * SECTION_WEIGHT[s.id] * (b.tone === 'neutral' ? 0.7 : 1) })))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_HIGHLIGHTS)
    .map(({ score: _score, ...b }) => b);
}
