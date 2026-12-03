/**
 * Web Vitals: what each one measures, Google's thresholds, and the good / needs improvement / poor bar. Shared by the
 * Overview (real visitors) and Lighthouse (lab runs), so both rate a value the same way.
 */

// What each Web Vital measures; thresholds are added from RATINGS so the text always matches the bars.
export const VITAL_INFO: Record<string, { name: string; what: string }> = {
  lcp: { name: 'Largest Contentful Paint', what: 'How long until the main content (the largest image or text block) has rendered. The best single measure of perceived load speed.' },
  fcp: { name: 'First Contentful Paint', what: 'How long until anything (text, an image) first appears, so the visitor sees the page is loading.' },
  cls: { name: 'Cumulative Layout Shift', what: 'How much the content jumps around while it loads, as a score (lower is better). Unexpected shifts make people click the wrong thing.' },
  inp: { name: 'Interaction to Next Paint', what: 'How quickly the page visibly responds to clicks, taps and key presses, measured over the visit.' },
  ttfb: { name: 'Time to First Byte', what: 'How long until the first byte of the page arrives from the server: network plus server time.' },
  tbt: { name: 'Total Blocking Time', what: 'How long the main thread was blocked by long tasks between first paint and the page becoming interactive. The lab stand-in for INP: a lab run has no real clicks.' },
  si: { name: 'Speed Index', what: 'How quickly the visible part of the page fills in while it loads.' },
};

export interface Rating { good: number; poor: number; unit: string; label: string }

/** Real-visitor Web Vitals (p75), as Google rates them. */
export const RATINGS: Record<string, Rating> = {
  lcp: { good: 2500, poor: 4000, unit: 'ms', label: 'LCP' }, fcp: { good: 1800, poor: 3000, unit: 'ms', label: 'FCP' },
  cls: { good: 0.1, poor: 0.25, unit: '', label: 'CLS' }, inp: { good: 200, poor: 500, unit: 'ms', label: 'INP' }, ttfb: { good: 800, poor: 1800, unit: 'ms', label: 'TTFB' },
};

/** Lab-only metrics, with Lighthouse's mobile thresholds. */
export const LAB_RATINGS: Record<string, Rating> = {
  tbt: { good: 200, poor: 600, unit: 'ms', label: 'TBT' }, si: { good: 3400, poor: 5800, unit: 'ms', label: 'SI' },
};

export const fmtThreshold = (v: number, unit: string) => (unit === 'ms' ? (v >= 1000 ? `${v / 1000} s` : `${v} ms`) : String(v));

export type VitalRating = 'good' | 'needs improvement' | 'poor';
export const rate = (val: number | null | undefined, r: Rating): VitalRating | null =>
  val == null ? null : val <= r.good ? 'good' : val <= r.poor ? 'needs improvement' : 'poor';
export const toneOf = (rating: VitalRating | null) => (rating === 'good' ? 'var(--good)' : rating === 'poor' ? 'var(--bad)' : rating ? 'var(--warn)' : 'var(--faint)');
export const fmtVital = (k: string, val: number | null | undefined) => (val == null ? '–' : k === 'cls' ? val.toFixed(3) : String(Math.round(val)));

/** Good / needs improvement / poor as three segments, with markers where the values fall (the first one solid). */
export function VitalBar({ r, values }: { r: Rating; values: Array<{ value: number | null | undefined; title?: string; hollow?: boolean }> }) {
  return (
    <div className="relative mt-1.5 flex h-1.5 gap-[2px] overflow-visible">
      <i className="rounded-l-full" style={{ flex: `${r.good * 1000} 1 0`, background: 'color-mix(in srgb, var(--good) 45%, transparent)' }} />
      <i style={{ flex: `${(r.poor - r.good) * 1000} 1 0`, background: 'color-mix(in srgb, var(--warn) 45%, transparent)' }} />
      <i className="rounded-r-full" style={{ flex: `${r.poor * 500} 1 0`, background: 'color-mix(in srgb, var(--bad) 45%, transparent)' }} />
      {values.map((v, i) => v.value == null ? null : (
        <b key={i} title={v.title}
          className={v.hollow ? 'absolute -top-[3px] h-3 w-[5px] rounded border-[1.5px] border-fg bg-[var(--bg)] transition-all duration-500' : 'absolute -top-[3px] h-3 w-[3px] rounded bg-fg shadow transition-all duration-500'}
          style={{ left: `calc(${Math.min(1, v.value / (r.poor * 1.5)) * 100}% - ${v.hollow ? 2.5 : 1.5}px)` }} />
      ))}
    </div>
  );
}

/** Lighthouse's score colours: 90-100 good, 50-89 needs improvement, 0-49 poor. */
export const scoreTone = (s: number | null | undefined) => (s == null ? 'var(--faint)' : s >= 90 ? 'var(--good)' : s >= 50 ? 'var(--warn)' : 'var(--bad)');
