// Pure code, copied verbatim to dashboard/src/lib/summaries/trend.ts (only the contract import differs): keep them the same.
import type { SummaryBetter, SummaryKpi, SummaryMetricDef, SummaryUnit } from '../../api/contract';

/**
 * A KPI with its previous value, and which way it moved. A move is "flat" when it's small: within ±2% (shares: half a
 * percentage point), or when both counts are so small that the change means nothing (3 → 5 errors isn't +67%).
 */

const FLAT_RELATIVE = 0.02;
const FLAT_POINTS = 0.005;
/** Counts where both values are at or below this don't trend. */
const SMALL_COUNT = 5;

export interface KpiInput {
  value: number | null;
  previous: number | null;
  series?: number[];
  note?: string;
  currency?: string;
  rating?: SummaryKpi['rating'];
  label?: string; // instead of the catalog's (e.g. the goal's name)
}

const finite = (v: number | null | undefined): number | null => (v == null || !Number.isFinite(v) ? null : v);

export function trendOf(unit: SummaryUnit, value: number | null, previous: number | null): SummaryKpi['trend'] {
  if (value == null || previous == null) return null;
  const delta = value - previous;
  if (delta === 0) return 'flat';
  if (unit === 'percent') return Math.abs(delta) < FLAT_POINTS ? 'flat' : delta > 0 ? 'up' : 'down';
  if (unit === 'count' && Math.max(Math.abs(value), Math.abs(previous)) <= SMALL_COUNT) return 'flat';
  if (previous === 0) return delta > 0 ? 'up' : 'down';
  return Math.abs(delta / previous) < FLAT_RELATIVE ? 'flat' : delta > 0 ? 'up' : 'down';
}

export function verdictOf(better: SummaryBetter, trend: SummaryKpi['trend']): SummaryKpi['verdict'] {
  if (!trend) return null;
  if (trend === 'flat' || better === 'none') return 'neutral';
  return (trend === 'up') === (better === 'up') ? 'good' : 'bad';
}

export function kpi(def: Pick<SummaryMetricDef, 'id' | 'label' | 'unit' | 'better'>, input: KpiInput): SummaryKpi {
  const value = finite(input.value);
  const previous = value == null ? null : finite(input.previous);
  const delta = value != null && previous != null ? value - previous : null;
  const change = delta != null && previous ? delta / Math.abs(previous) : null;
  const trend = trendOf(def.unit, value, previous);
  const out: SummaryKpi = {
    id: def.id, label: input.label ?? def.label, unit: def.unit, better: def.better,
    value, previous, change, delta, trend, verdict: verdictOf(def.better, trend),
  };
  if (input.currency) out.currency = input.currency;
  if (input.rating) out.rating = input.rating;
  if (input.series?.length) out.series = input.series.map((v) => (Number.isFinite(v) ? v : 0));
  if (input.note) out.note = input.note;
  return out;
}

/** Google's Web Vitals thresholds (p75): good up to the first, poor above the second. */
const VITAL_BANDS: Record<string, [number, number]> = { lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25], fcp: [1800, 3000], ttfb: [800, 1800] };

export function vitalRating(metric: string, v: number | null): SummaryKpi['rating'] | undefined {
  const band = VITAL_BANDS[metric];
  if (!band || v == null) return undefined;
  return v <= band[0] ? 'good' : v <= band[1] ? 'needs_improvement' : 'poor';
}

/** Relative change of two values, or null when there's nothing to compare with. */
export const changeOf = (value: number, previous: number | null | undefined): number | null =>
  previous == null || previous === 0 ? null : (value - previous) / Math.abs(previous);
