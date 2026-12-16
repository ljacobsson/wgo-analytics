// Pure code, copied verbatim to dashboard/src/lib/summaries/format.ts (only the contract import differs): keep them the same.
import type { SummaryKpi, SummaryUnit } from '../../api/contract';

/** Values as the report, the deck, Slack and email show them: "4,210", "3.4%", "2.1 s", "€1,240", "6.4". */

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const one = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const two = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const money = new Map<string, Intl.NumberFormat>();

export function formatValue(v: number | null | undefined, unit: SummaryUnit, currency?: string): string {
  if (v == null || !Number.isFinite(v)) return '–';
  switch (unit) {
    case 'count': return Math.abs(v) >= 100_000 ? `${one.format(v / 1000)}k` : int.format(v);
    case 'percent': return `${Math.abs(v) < 0.1 ? two.format(v * 100) : one.format(v * 100)}%`;
    case 'ms': return Math.abs(v) >= 1000 ? `${two.format(v / 1000)} s` : `${int.format(v)} ms`;
    case 'score': return int.format(v);
    case 'position': return one.format(v);
    case 'money': {
      const cur = currency || 'USD';
      let f = money.get(cur);
      if (!f) {
        try {
          f = new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 });
        } catch {
          f = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
        }
        money.set(cur, f);
      }
      return f.format(v);
    }
    default: return Math.abs(v) < 1 ? two.format(v) : one.format(v);
  }
}

/** The change as shown next to a value: "+12%", "−0.8 pts" (shares), or "" without one. */
export function formatChange(k: Pick<SummaryKpi, 'unit' | 'change' | 'delta' | 'trend'>): string {
  if (k.trend == null || k.delta == null) return '';
  if (k.unit === 'percent') {
    const pts = k.delta * 100;
    return `${pts >= 0 ? '+' : '−'}${one.format(Math.abs(pts))} pts`;
  }
  // an average rank moves in places, not percent
  if (k.unit === 'position') return `${k.delta >= 0 ? '+' : '−'}${one.format(Math.abs(k.delta))}`;
  if (k.change == null) return k.delta > 0 ? 'new' : '';
  const pct = k.change * 100;
  return `${pct >= 0 ? '+' : '−'}${Math.abs(pct) >= 10 ? int.format(Math.abs(pct)) : one.format(Math.abs(pct))}%`;
}

export const arrow = (trend: SummaryKpi['trend']): string => (trend === 'up' ? '▲' : trend === 'down' ? '▼' : trend === 'flat' ? '–' : '');

/** "Visitors: 4,210 ▲ +12%" */
export function kpiLine(k: SummaryKpi): string {
  const ch = formatChange(k);
  return `${k.label}: ${formatValue(k.value, k.unit, k.currency)}${ch ? ` ${arrow(k.trend)} ${ch}` : ''}`;
}
