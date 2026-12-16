import type { SummaryCompetitorBrief, SummaryMatrixChart, SummaryRadarChart } from '../../api/contract';
import { useSize } from '../../charts/util';
import { cn } from '../../lib/format';
import { DigestSummary } from '../competitors/Report';
import { THEM_C, tint, YOU_C } from '../competitors/StandingCharts';
import { COVERAGE_LABEL, CoverageLegend, CovMark } from '../competitors/TopicCharts';

/**
 * The competitors section of an executive summary (contract: SummaryRadarChart, SummaryMatrixChart,
 * SummaryCompetitorBrief), drawn like "Where you stand" and the report on the Competitors page, without what you click
 * there: a summary is read, or printed.
 */

const SERIES = ['var(--s3)', 'var(--s4)', 'var(--s5)'];
const colorsOf = (c: SummaryRadarChart) => {
  let k = 0;
  return c.series.map((x) => (x.role === 'you' ? YOU_C : x.role === 'average' ? THEM_C : SERIES[k++ % SERIES.length]));
};

/** A topic's name in at most two lines of about this many characters. */
function wrap(text: string, chars: number): string[] {
  const max = Math.max(8, Math.floor(chars));
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (!line) line = word;
    else if ((line + ' ' + word).length <= max) line += ' ' + word;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  const out = lines.slice(0, 2);
  if (lines.length > 2) out[1] = out[1] + '…';
  return out.map((l) => (l.length > max + 2 ? `${l.slice(0, max)}…` : l));
}

/** One spoke per topic: out to the rim where it's covered, halfway for partly, the inner ring for doesn't and can't tell. */
export function RadarView({ c }: { c: SummaryRadarChart }) {
  // drawn at its own width (not a scaled viewBox) so the topics stay readable on a phone
  const [ref, measured] = useSize<HTMLDivElement>();
  const W = Math.min(measured || 560, 640);
  const room = Math.round(Math.min(130, Math.max(64, W * 0.26))); // each side, for the topics' names
  const perLine = Math.floor(room / 6.2);
  const R = Math.max(50, Math.min(125, W / 2 - room - 6)), R0 = R * 0.14;
  const H = 2 * R + 64, cx = W / 2, cy = H / 2;
  const n = c.axes.length;
  const colors = colorsOf(c);
  const ang = (i: number) => -Math.PI / 2 + (i / n) * 2 * Math.PI;
  const pt = (i: number, v: number) => ({ x: cx + (R0 + v * (R - R0)) * Math.cos(ang(i)), y: cy + (R0 + v * (R - R0)) * Math.sin(ang(i)) });
  const ring = (v: number) => c.axes.map((_, i) => pt(i, v)).map((p) => `${p.x},${p.y}`).join(' ');
  return (
    <div ref={ref} className="px-3 pb-3">
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="mx-auto block max-w-full" role="img" aria-label={`Spider chart of ${n} topics for ${c.series.map((x) => x.label).join(', ')}`}>
        {[0, 0.5, 1].map((v) => <polygon key={v} points={ring(v)} fill="none" stroke="var(--line-strong)" strokeWidth={1} strokeDasharray={v === 0.5 ? '3 3' : undefined} />)}
        {c.axes.map((a, i) => {
          const p0 = pt(i, 0), p1 = pt(i, 1), lab = pt(i, 1.1), cos = Math.cos(ang(i)), sin = Math.sin(ang(i));
          // under the chart a name's lines go down, above it up, beside it they're centred on the spoke
          const lines = wrap(a, cos > 0.2 || cos < -0.2 ? perLine : perLine * 1.6);
          const first = sin > 0.5 ? 0.8 : sin < -0.5 ? 0.2 - (lines.length - 1) * 1.15 : 0.35 - ((lines.length - 1) * 1.15) / 2;
          return (
            <g key={i}>
              <line x1={p0.x} y1={p0.y} x2={p1.x} y2={p1.y} stroke="var(--line-strong)" strokeWidth={1} />
              <text x={lab.x} y={lab.y} textAnchor={cos > 0.2 ? 'start' : cos < -0.2 ? 'end' : 'middle'} fontSize={11} className="fill-muted">
                <title>{a}</title>
                {lines.map((l, j) => <tspan key={j} x={lab.x} dy={j === 0 ? `${first}em` : '1.15em'}>{l}</tspan>)}
              </text>
            </g>
          );
        })}
        {c.series.map((s, k) => ({ s, k })).reverse().map(({ s, k }) => {
          const ps = s.values.map((v, i) => pt(i, v ?? 0));
          return (
            <g key={k}>
              <polygon points={ps.map((p) => `${p.x},${p.y}`).join(' ')} fill={tint(colors[k], s.role === 'you' ? 16 : 7)} stroke={colors[k]}
                strokeWidth={s.role === 'you' ? 2.5 : 1.6} strokeDasharray={s.role === 'average' ? '6 4' : undefined} strokeLinejoin="round" />
              {ps.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={3} fill={s.values[i] == null ? 'var(--raised)' : colors[k]} stroke={s.values[i] == null ? colors[k] : 'var(--raised)'} strokeWidth={1.2} />)}
            </g>
          );
        })}
      </svg>
      <div className="mt-1 flex flex-wrap justify-center gap-x-4 gap-y-1 text-[11.5px] text-muted">
        {c.series.map((s, k) => (
          <span key={k} className="inline-flex items-center gap-1.5">
            <svg width="18" height="8" aria-hidden><line x1="1" x2="17" y1="4" y2="4" stroke={colors[k]} strokeWidth={s.role === 'you' ? 2.5 : 1.8} strokeDasharray={s.role === 'average' ? '4 3' : undefined} /></svg>
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Who covers what: a row per topic, you and each competitor. */
export function MatrixView({ c }: { c: SummaryMatrixChart }) {
  const cols = { gridTemplateColumns: `minmax(150px,1.6fr) repeat(${c.columns.length}, minmax(56px,0.6fr))` };
  return (
    <div className="overflow-x-auto pb-2">
      <div style={{ minWidth: 150 + c.columns.length * 64 + 32 }}>
        <div className="grid items-end gap-2 border-b border-line px-4 pb-2 text-[11.5px] font-medium text-muted" style={cols}>
          <span />
          {c.columns.map((name, i) => <span key={i} className={cn('truncate text-center', i === 0 && 'text-fg')} title={name}>{name}</span>)}
        </div>
        {c.rows.map((r, j) => (
          <div key={j} className="grid items-center gap-2 border-b border-line/60 px-4 py-1.5 last:border-b-0" style={cols}>
            <span className="min-w-0 text-[12.5px] leading-snug">
              {r.label}
              {r.mark === 'gap' && <span className="ml-2 text-[11.5px] text-warn">gap</span>}
              {r.mark === 'lead' && <span className="ml-2 text-[11.5px] text-good">only you</span>}
            </span>
            {r.cells.map((cell, i) => (
              <span key={i} className="flex justify-center" title={`${c.columns[i]}: ${COVERAGE_LABEL[cell]}`}><CovMark c={cell} color={i === 0 ? YOU_C : THEM_C} size={14} /></span>
            ))}
          </div>
        ))}
        <div className="px-4 pt-2"><CoverageLegend /></div>
      </div>
    </div>
  );
}

/** The latest competitor report: its headline and summary with the screenshots it placed, then what you could do. */
export function BriefView({ b }: { b: SummaryCompetitorBrief }) {
  const names = new Map(b.shots.map((x) => [x.competitorId, x.competitor]));
  const when = new Date(b.at).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
  return (
    <div className="rounded-xl border border-line break-inside-avoid">
      <div className="px-4 pb-3 pt-3">
        <div className="text-[12.5px] font-medium">The latest competitor report</div>
        <div className="text-[11.5px] text-faint">{b.current ? `From ${when}` : `From ${when}, before this period`}</div>
        <p className="mt-2 text-[15px] font-semibold leading-snug">{b.headline}</p>
        <DigestSummary text={b.summary} shots={b.shots} names={names} />
      </div>
      {b.moves.length > 0 && (
        <div className="border-t border-line px-4 py-3">
          <div className="mb-2 text-[12px] font-medium text-muted">What you could do</div>
          <ol className="space-y-2.5">
            {b.moves.map((m, i) => (
              <li key={i} className="flex gap-3">
                <span className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--hl)] text-[11px] font-semibold tnum text-muted">{i + 1}</span>
                <div className="min-w-0 text-[13px]">
                  <div className="font-medium">{m.title}</div>
                  <div className="text-muted">{m.why}</div>
                  {m.competitors.length > 0 && <div className="mt-0.5 text-[11.5px] text-faint">Answers {m.competitors.join(', ')}</div>}
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
      <p className="border-t border-line px-4 py-2 text-[11.5px] text-faint">Written by the agents’ model from what WGO found on their sites, your site and your company context.</p>
    </div>
  );
}
