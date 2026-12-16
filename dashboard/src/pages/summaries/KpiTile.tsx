import { Info } from 'lucide-react';
import type { SummaryKpi } from '../../api/contract';
import { Sparkline } from '../../charts/Sparkline';
import { cn } from '../../lib/format';
import { arrow, formatChange, formatValue } from '../../lib/summaries/format';

const RATING: Record<NonNullable<SummaryKpi['rating']>, { label: string; color: string }> = {
  good: { label: 'Good', color: 'var(--good)' },
  needs_improvement: { label: 'Needs improvement', color: 'var(--warn)' },
  poor: { label: 'Poor', color: 'var(--bad)' },
};

/** The ▲/▼ carries the verdict's colour; the number next to it stays in the text colour. */
export const verdictColor = (v: SummaryKpi['verdict']) => (v === 'good' ? 'text-good' : v === 'bad' ? 'text-bad' : 'text-faint');

/** What the trend means, for screen readers and the tooltip: "Up 12% from 1,020, which is good". */
export function trendWords(k: SummaryKpi): string {
  if (!k.trend) return k.note ?? 'No comparison with the previous period';
  const prev = formatValue(k.previous, k.unit, k.currency);
  if (k.trend === 'flat') return `About the same as the previous period (${prev})`;
  const verdict = k.verdict === 'good' ? ', which is good' : k.verdict === 'bad' ? ', which is bad' : '';
  return `${k.trend === 'up' ? 'Up' : 'Down'} ${formatChange(k).replace(/^[+−]/, '')} from ${prev}${verdict}`;
}

/** One number: its value, the trend against the previous period, and how it went over the period. */
export function KpiTile({ k, compact }: { k: SummaryKpi; compact?: boolean }) {
  const change = formatChange(k);
  return (
    <div className="flex min-w-0 flex-col rounded-xl border border-line bg-[var(--raised)] p-3.5 break-inside-avoid">
      <div className="flex items-start justify-between gap-2">
        <span className="truncate text-[12px] text-muted">{k.label}</span>
        {k.note && <span title={k.note} className="shrink-0 text-faint"><Info size={13} aria-label={k.note} /></span>}
      </div>
      <div className={cn('mt-1 font-semibold tnum tracking-tight', compact ? 'text-[19px]' : 'text-[23px]')}>{formatValue(k.value, k.unit, k.currency)}</div>
      <div className="mt-0.5 flex min-h-[18px] flex-wrap items-center gap-x-1.5 text-[12px] tnum" title={trendWords(k)}>
        {k.trend ? (
          <>
            <span aria-hidden className={cn('text-[10px]', verdictColor(k.verdict))}>{arrow(k.trend)}</span>
            <span className="font-medium text-fg">{k.trend === 'flat' ? 'No change' : change}</span>
            <span className="text-faint">vs {formatValue(k.previous, k.unit, k.currency)}</span>
            <span className="sr-only">{trendWords(k)}</span>
          </>
        ) : <span className="text-faint">{k.value == null ? 'No data' : 'No comparison'}</span>}
      </div>
      {k.rating && (
        <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-muted">
          <i className="h-2 w-2 rounded-full" style={{ background: RATING[k.rating].color }} />{RATING[k.rating].label}
        </div>
      )}
      {!compact && k.series && k.series.length > 1 && <Sparkline data={k.series} height={28} className="mt-auto pt-2" />}
    </div>
  );
}
