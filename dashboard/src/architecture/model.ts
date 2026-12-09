import type { TopologyEdge, TopologyNodeKind, TopologyResponse, TopologyTrigger, TopologyTriggerType } from '../api/contract';
import { fmtNum } from '../lib/format';

/** A value of a per-bucket series at a fractional bucket position, eased between buckets so playback glides. */
export function valueAt(series: number[], t: number): number {
  if (!series.length) return 0;
  const i = Math.max(0, Math.min(series.length - 1, Math.floor(t)));
  const j = Math.min(series.length - 1, i + 1);
  const f = Math.max(0, Math.min(1, t - i));
  const s = f * f * (3 - 2 * f);
  return series[i] * (1 - s) + series[j] * s;
}

/** "42/min" (or per hour/day for coarse buckets): a bucket's count as a rate. */
export function rateLabel(n: number, bucketMs: number): string {
  const per = bucketMs >= 86_400_000 ? ['day', 86_400_000] as const : bucketMs >= 3_600_000 ? ['h', 3_600_000] as const : ['min', 60_000] as const;
  const v = (n / bucketMs) * per[1];
  return `${v >= 10 ? fmtNum(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '')}/${per[0]}`;
}

export const triggerId = (t: Pick<TopologyTrigger, 'type' | 'key'>) => `${t.type}\u0000${t.key}`;

/** What a trigger is, in words: "Click Add to cart", "Load /products", "GET /healthz". */
export function triggerVerb(type: TopologyTriggerType): string {
  return type === 'click' ? 'Click' : type === 'pageview' ? 'Load' : 'Call';
}

/** The series an edge shows: all its traffic, or (following one trigger) that trigger's share. */
export function edgeSeries(e: TopologyEdge, follow: string | null): { series: number[]; errorShare: (t: number) => number } | null {
  if (!follow) {
    return { series: e.series, errorShare: (t) => { const v = valueAt(e.series, t); return v > 0 ? valueAt(e.errorSeries, t) / v : 0; } };
  }
  const tr = e.triggers.find((x) => triggerId(x) === follow);
  if (!tr) return null;
  const share = tr.count ? tr.errors / tr.count : 0;
  return { series: tr.series, errorShare: () => share };
}

/** The triggers busiest at `t`, with their value there. */
export function triggersAt(e: TopologyEdge, t: number): Array<{ trigger: TopologyTrigger; value: number }> {
  return e.triggers.map((trigger) => ({ trigger, value: valueAt(trigger.series, t) })).filter((x) => x.value > 0.05).sort((a, b) => b.value - a.value);
}

export const KIND_LABEL: Record<TopologyNodeKind, string> = {
  visitors: 'On your sites', web: 'Website', callers: 'Not from your sites', service: 'Service', database: 'Database', queue: 'Queue', external: 'External API',
};

/** The bucket to open on: the last one that's complete (a range ending now has a partial last bucket). */
export function initialBucket(d: TopologyResponse, now = Date.now()): number {
  const from = Date.parse(d.from);
  for (let b = d.buckets - 1; b >= 0; b--) if (from + (b + 1) * d.bucketMs <= now) return b;
  return Math.max(0, d.buckets - 1);
}

/** The highest single-bucket value over all edges: the scale for line thickness, constant while time moves. */
export function maxValue(edges: TopologyEdge[]): number {
  let m = 1;
  for (const e of edges) for (const v of e.series) if (v > m) m = v;
  return m;
}

/** The time a fractional bucket position stands for (its bucket's start, plus the fraction). */
export const timeAt = (d: Pick<TopologyResponse, 'from' | 'bucketMs'>, t: number) => Date.parse(d.from) + t * d.bucketMs;
