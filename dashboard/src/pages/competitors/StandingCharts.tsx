import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { AiCompetitorEntity, Competitor, CompetitorDetail, CompetitorItemKind } from '../../api/contract';
import { useAiCompetitors, useFeatures } from '../../api/hooks';
import { cn, fmtNum } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Card, CardHeader, Segmented } from '../../ui/kit';
import { KIND_LABEL } from './shared';

/**
 * The pictures on "Where you stand", from each competitor's ledger: every item is tagged with whether you offer or say
 * the same (`you`). Only their sites are read, so the overlap is of what *they* say: how much of it you share, and what
 * you lack. Nothing here matches items across competitors.
 *
 * - Overlap: you in the middle, each competitor a circle around you. Its area is the items judged, and the part
 *   inside your circle is the share you offer too (an Euler diagram, true to area per competitor).
 * - Gap matrix: kinds by competitor, how many things they say that you don't. A cell filters the lists below.
 * - Rival map: overlap against how much they change (or, with AI search, how often AI answers mention them).
 */

// Blue is you, orange is them, everywhere on this tab.
const YOU_C = 'var(--s1)';
const THEM_C = 'var(--s2)';
const tint = (c: string, pct: number) => `color-mix(in oklab, ${c} ${pct}%, transparent)`;
const pct = (r: number | null) => (r == null ? '–' : `${Math.round(r * 100)}%`);

export interface Tally { have: number; lack: number; unknown: number }
export interface StandingRow {
  c: Competitor;
  all: Tally;
  byKind: Partial<Record<CompetitorItemKind, Tally>>;
  share: number | null; // have / (have + lack): null when nothing was judged
  changes: number; // across its recent checks after the first look
  checks: number; // those checks
  ai: AiCompetitorEntity | null;
}
export interface StandingFilter { competitorId?: string; kind?: CompetitorItemKind }

const empty = (): Tally => ({ have: 0, lack: 0, unknown: 0 });

export function standingRows(details: CompetitorDetail[], kinds: CompetitorItemKind[], ai: AiCompetitorEntity[] | null): StandingRow[] {
  return details.map((d) => {
    const all = empty();
    const byKind: StandingRow['byKind'] = {};
    for (const i of d.items) {
      if (!kinds.includes(i.kind)) continue;
      const k = (byKind[i.kind] ??= empty());
      const y = i.you ?? 'unknown';
      k[y]++; all[y]++;
    }
    const judged = all.have + all.lack;
    const later = d.history.filter((h) => !h.baseline);
    return {
      c: d.competitor, all, byKind,
      share: judged ? all.have / judged : null,
      changes: later.reduce((n, h) => n + h.changes.length, 0),
      checks: later.length,
      ai: ai?.find((e) => !e.brand && e.id === d.competitor.aiCompetitorId) ?? null,
    };
  });
}

/** AI search's view of the watched competitors, over the last 30 days, when it's on and one of them came from it. */
export function useAiEntities(competitors: Competitor[]) {
  const { project } = useProject();
  const on = useFeatures().aiSearch && competitors.some((c) => c.aiCompetitorId);
  const range = useMemo(() => {
    const to = new Date(); to.setMinutes(0, 0, 0);
    return { from: new Date(+to - 30 * 86_400_000).toISOString(), to: to.toISOString() };
  }, []);
  const q = useAiCompetitors(project.id, range, {}, on);
  return on && q.data && q.data.entities.length > 1 ? q.data.entities : null;
}

// ---------------------------------------------------------------- hover card

function useTip() {
  const box = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ x: number; y: number; body: ReactNode } | null>(null);
  const show = (e: React.MouseEvent | React.FocusEvent, body: ReactNode) => {
    const b = box.current?.getBoundingClientRect();
    if (!b) return;
    const p = 'clientX' in e ? { x: e.clientX, y: e.clientY } : (() => { const r = (e.target as Element).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top }; })();
    setTip({ x: p.x - b.left, y: p.y - b.top, body });
  };
  const el = tip && (
    <div className="pointer-events-none absolute z-10 w-60 rounded-lg border border-line bg-[var(--raised)] px-3 py-2 text-[12px] shadow-[var(--shadow)]"
      style={{ left: Math.min(tip.x + 14, (box.current?.clientWidth ?? 0) - 244), top: tip.y + 14 }}>
      {tip.body}
    </div>
  );
  return { box, show, hide: () => setTip(null), el };
}

function TallyLines({ t }: { t: Tally }) {
  return (
    <div className="mt-1 space-y-0.5 tnum text-muted">
      <div className="flex items-center gap-2"><i className="h-2 w-2 rounded-sm" style={{ background: YOU_C }} />You offer too<span className="ml-auto text-fg">{t.have}</span></div>
      <div className="flex items-center gap-2"><i className="h-2 w-2 rounded-sm" style={{ background: THEM_C }} />Only they offer<span className="ml-auto text-fg">{t.lack}</span></div>
      {t.unknown > 0 && <div className="flex items-center gap-2"><i className="h-2 w-2 rounded-sm bg-[var(--line-strong)]" />Couldn’t tell<span className="ml-auto text-fg">{t.unknown}</span></div>}
    </div>
  );
}

// ---------------------------------------------------------------- overlap (Euler)

/** The area two circles share, radii R and r, centres d apart. */
function lens(R: number, r: number, d: number): number {
  if (d >= R + r) return 0;
  if (d <= Math.abs(R - r)) return Math.PI * Math.min(R, r) ** 2;
  const a = Math.acos((d * d + R * R - r * r) / (2 * d * R));
  const b = Math.acos((d * d + r * r - R * R) / (2 * d * r));
  return R * R * (a - Math.sin(2 * a) / 2) + r * r * (b - Math.sin(2 * b) / 2);
}
/** The distance at which a circle of radius r has `share` of its area inside the one of radius R (R ≥ r). */
function distanceFor(R: number, r: number, share: number): number {
  if (share >= 1) return R - r;
  if (share <= 0) return R + r + 6; // clearly apart
  const want = share * Math.PI * r * r;
  let lo = R - r, hi = R + r;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (lens(R, r, mid) > want) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

const CX = 0, CY = 0, R = 92;

interface Placed { row: StandingRow; r: number; x: number; y: number; angle: number; d: number }

function place(rows: StandingRow[]): Placed[] {
  const judged = rows.filter((x) => x.share != null);
  if (!judged.length) return [];
  const n = Math.max(...judged.map((x) => x.all.have + x.all.lack));
  // most alike at the top, then clockwise
  const order = [...judged].sort((a, b) => b.share! - a.share! || a.c.name.localeCompare(b.c.name));
  for (let k = 0.42 * R / Math.sqrt(n); ; k *= 0.92) {
    const out = order.map((row, i) => {
      const r = Math.max(9, k * Math.sqrt(row.all.have + row.all.lack));
      const angle = -Math.PI / 2 + (i / order.length) * 2 * Math.PI;
      const d = distanceFor(R, r, row.share!);
      return { row, r, angle, d, x: CX + d * Math.cos(angle), y: CY + d * Math.sin(angle) };
    });
    const clear = out.every((a, i) => out.every((b, j) => j <= i || Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r + 4));
    if (clear || k < 1) return out;
  }
}

export function OverlapCard({ rows, onCompetitor }: { rows: StandingRow[]; onCompetitor: (id: string) => void }) {
  const placed = useMemo(() => place(rows), [rows]);
  const [hover, setHover] = useState<string | null>(null);
  const tip = useTip();
  const ranked = [...rows].sort((a, b) => (b.share ?? -1) - (a.share ?? -1));
  const maxN = Math.max(1, ...rows.map((x) => x.all.have + x.all.lack + x.all.unknown));
  const shared = rows.reduce((n, x) => n + x.all.have, 0), lacking = rows.reduce((n, x) => n + x.all.lack, 0);
  // fit the drawing to the circles and their labels
  const box = placed.reduce((b, p) => {
    const lx = CX + (p.d + p.r + 10) * Math.cos(p.angle), ly = CY + (p.d + p.r + 10) * Math.sin(p.angle);
    const tw = 6.4 * p.row.c.name.length, c = Math.cos(p.angle);
    const [l, r] = Math.abs(c) < 0.3 ? [lx - tw / 2, lx + tw / 2] : c > 0 ? [lx, lx + tw] : [lx - tw, lx];
    return { x0: Math.min(b.x0, p.x - p.r, l), x1: Math.max(b.x1, p.x + p.r, r), y0: Math.min(b.y0, p.y - p.r, ly - 18), y1: Math.max(b.y1, p.y + p.r, ly + 18) };
  }, { x0: CX - R, x1: CX + R, y0: CY - R, y1: CY + R });
  const vb = `${box.x0 - 8} ${box.y0 - 8} ${box.x1 - box.x0 + 16} ${box.y1 - box.y0 + 16}`;
  const body = (x: StandingRow) => (
    <>
      <div className="font-medium text-fg">{x.c.name}</div>
      <div className="text-faint">{x.share == null ? 'Nothing judged yet' : `You offer ${pct(x.share)} of what their site says`}</div>
      <TallyLines t={x.all} />
    </>
  );
  return (
    <Card>
      <CardHeader title="How much you overlap"
        sub={`Each circle is a competitor, sized by what their site says. The part inside yours is what you offer too: ${fmtNum(shared)} things shared, ${fmtNum(lacking)} only they offer.`} />
      <div className="grid items-center gap-4 px-4 pb-4 md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <div ref={tip.box} className="relative">
          <svg viewBox={vb} className="mx-auto block max-h-[420px] w-full select-none" role="img"
            aria-label={`Overlap with ${placed.length} competitors: ${ranked.map((x) => `${x.c.name} ${pct(x.share)}`).join(', ')}`}>
            <circle cx={CX} cy={CY} r={R} fill={tint(YOU_C, 16)} stroke={YOU_C} strokeWidth={2} />
            {placed.map((p) => {
              const dim = hover != null && hover !== p.row.c.id;
              const cos = Math.cos(p.angle), sin = Math.sin(p.angle);
              const lx = CX + (p.d + p.r + 10) * cos, ly = CY + (p.d + p.r + 10) * sin;
              const anchor = Math.abs(cos) < 0.3 ? 'middle' : cos > 0 ? 'start' : 'end';
              return (
                <g key={p.row.c.id} tabIndex={0} role="button" aria-label={`${p.row.c.name}: you offer ${pct(p.row.share)} of what they say`}
                  className="cursor-pointer outline-none transition-opacity duration-200" opacity={dim ? 0.35 : 1}
                  onMouseEnter={(e) => { setHover(p.row.c.id); tip.show(e, body(p.row)); }} onMouseMove={(e) => tip.show(e, body(p.row))}
                  onMouseLeave={() => { setHover(null); tip.hide(); }} onFocus={(e) => { setHover(p.row.c.id); tip.show(e, body(p.row)); }} onBlur={() => { setHover(null); tip.hide(); }}
                  onClick={() => onCompetitor(p.row.c.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onCompetitor(p.row.c.id); } }}>
                  <circle cx={p.x} cy={p.y} r={p.r + 2} fill="var(--raised)" opacity={0.0001} />
                  <circle cx={p.x} cy={p.y} r={p.r} fill={tint(THEM_C, hover === p.row.c.id ? 30 : 18)} stroke={THEM_C} strokeWidth={hover === p.row.c.id ? 2.5 : 1.5} />
                  {p.r >= 20 && <text x={p.x} y={p.y} dy="0.35em" textAnchor="middle" fontSize={12} fontWeight={600} className="tnum fill-fg pointer-events-none">{pct(p.row.share)}</text>}
                  <text x={lx} y={ly} dy={sin > 0.7 ? '0.9em' : sin < -0.7 ? '-0.2em' : '0.35em'} textAnchor={anchor} fontSize={11}
                    className={cn('pointer-events-none', hover === p.row.c.id ? 'fill-fg font-medium' : 'fill-muted')}>{p.row.c.name}</text>
                </g>
              );
            })}
            <text x={CX} y={CY} dy="0.35em" textAnchor="middle" fontSize={13} fontWeight={600} className="pointer-events-none fill-fg">You</text>
          </svg>
          {tip.el}
        </div>
        <div className="space-y-2.5">
          {ranked.map((x) => {
            const n = x.all.have + x.all.lack + x.all.unknown;
            return (
              <button key={x.c.id} className={cn('block w-full cursor-pointer rounded-md px-2 py-1 text-left transition-colors hover:bg-[var(--hl)]', hover === x.c.id && 'bg-[var(--hl)]')}
                onMouseEnter={() => setHover(x.c.id)} onMouseLeave={() => setHover(null)} onClick={() => onCompetitor(x.c.id)}>
                <div className="flex items-baseline justify-between gap-3 text-[12.5px]">
                  <span className="truncate">{x.c.name}</span>
                  <span className="shrink-0 tnum text-faint"><span className="font-medium text-fg">{pct(x.share)}</span> shared · {x.all.lack} only theirs</span>
                </div>
                <div className="mt-1 flex h-2 gap-[2px]" style={{ width: `${Math.max(8, (n / maxN) * 100)}%` }}>
                  {x.all.have > 0 && <i className="rounded-l-[3px] last:rounded-r-[3px]" style={{ flex: x.all.have, background: YOU_C }} />}
                  {x.all.lack > 0 && <i className="first:rounded-l-[3px] last:rounded-r-[3px]" style={{ flex: x.all.lack, background: THEM_C }} />}
                  {x.all.unknown > 0 && <i className="rounded-r-[3px] first:rounded-l-[3px] bg-[var(--line-strong)]" style={{ flex: x.all.unknown }} />}
                </div>
              </button>
            );
          })}
          <div className="flex flex-wrap gap-x-4 gap-y-1 px-2 pt-1 text-[11.5px] text-faint">
            <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-sm" style={{ background: YOU_C }} />You offer too</span>
            <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-sm" style={{ background: THEM_C }} />Only they offer</span>
            <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-sm bg-[var(--line-strong)]" />Couldn’t tell</span>
          </div>
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- gap matrix

export function GapMatrix({ rows, kinds, filter, onFilter }: { rows: StandingRow[]; kinds: CompetitorItemKind[]; filter: StandingFilter | null; onFilter: (f: StandingFilter | null) => void }) {
  const tip = useTip();
  const used = kinds.filter((k) => rows.some((x) => x.byKind[k]));
  const total = (k: CompetitorItemKind): Tally => rows.reduce((t, x) => ({ have: t.have + (x.byKind[k]?.have ?? 0), lack: t.lack + (x.byKind[k]?.lack ?? 0), unknown: t.unknown + (x.byKind[k]?.unknown ?? 0) }), empty());
  const max = Math.max(1, ...used.flatMap((k) => rows.map((x) => x.byKind[k]?.lack ?? 0)));
  const maxAll = Math.max(1, ...used.map((k) => total(k).lack));
  const is = (f: StandingFilter) => filter?.competitorId === f.competitorId && filter?.kind === f.kind;
  const toggle = (f: StandingFilter) => onFilter(is(f) ? null : f);
  const cols = { gridTemplateColumns: `minmax(150px,1.1fr) repeat(${rows.length}, minmax(76px,1fr)) minmax(76px,0.9fr)` };
  const cell = (t: Tally | undefined, f: StandingFilter, scale: number, label: string) => {
    if (!t) return <span key={label} className="grid h-11 place-items-center text-[12px] text-faint">–</span>;
    const n = t.have + t.lack;
    const body = (
      <>
        <div className="font-medium text-fg">{label}</div>
        <TallyLines t={t} />
        <div className="mt-1.5 text-faint">{is(f) ? 'Click to show everything again' : 'Click to list them below'}</div>
      </>
    );
    return (
      <button key={label} aria-pressed={is(f)} aria-label={`${label}: ${t.lack} you don’t offer, ${t.have} you do`}
        className={cn('relative flex h-11 cursor-pointer flex-col items-center justify-center rounded-md border transition-colors',
          is(f) ? 'border-[var(--fg)]' : 'border-transparent hover:border-[var(--line-strong)]')}
        style={{ background: t.lack ? `color-mix(in oklab, ${THEM_C} ${Math.round(10 + (t.lack / scale) * 55)}%, var(--raised))` : 'var(--hl)' }}
        onClick={() => toggle(f)} onMouseEnter={(e) => tip.show(e, body)} onMouseMove={(e) => tip.show(e, body)} onMouseLeave={tip.hide} onFocus={(e) => tip.show(e, body)} onBlur={tip.hide}>
        <span className={cn('tnum text-[14px] font-semibold leading-none', !t.lack && 'text-faint')}>{t.lack}</span>
        {n > 0 && <span className="mt-1 tnum text-[10.5px] leading-none text-muted">of {n}</span>}
      </button>
    );
  };
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Where the gaps are" sub="What each competitor’s site says that you don’t offer, by kind, out of what the model could judge. Click a cell to list those things below." />
      <div ref={tip.box} className="relative px-4 pb-4" style={{ minWidth: 150 + (rows.length + 1) * 84 + 32 }}>
        <div className="grid items-end gap-1.5 pb-1.5 text-[11.5px] font-medium text-muted" style={cols}>
          <span />
          {rows.map((x) => (
            <button key={x.c.id} className={cn('cursor-pointer truncate rounded px-1 text-center hover:text-fg', is({ competitorId: x.c.id }) && 'text-fg underline underline-offset-4')}
              title={`${x.c.name}: list all its gaps`} onClick={() => toggle({ competitorId: x.c.id })}>{x.c.name}</button>
          ))}
          <span className="text-center text-faint">All</span>
        </div>
        <div className="space-y-1.5">
          {used.map((k) => (
            <div key={k} className="grid items-center gap-1.5" style={cols}>
              <button className={cn('cursor-pointer truncate text-left text-[12.5px] hover:text-fg', is({ kind: k }) ? 'text-fg underline underline-offset-4' : 'text-muted')}
                onClick={() => toggle({ kind: k })}>{KIND_LABEL[k]}</button>
              {rows.map((x) => cell(x.byKind[k], { competitorId: x.c.id, kind: k }, max, `${x.c.name} · ${KIND_LABEL[k]}`))}
              {cell(total(k), { kind: k }, maxAll, `All competitors · ${KIND_LABEL[k]}`)}
            </div>
          ))}
        </div>
        {tip.el}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- rival map

type Axis = 'activity' | 'ai';
const MW = 860, MH = 330, PAD = { l: 52, r: 24, t: 18, b: 40 };

/** Round ticks from 0 to past max, about four steps of 1, 2, 2.5 or 5 times a power of ten (at least minStep). */
function niceTicks(max: number, minStep: number): number[] {
  const raw = Math.max(minStep, max / 4), mag = 10 ** Math.floor(Math.log10(raw)), norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const top = Math.max(step, Math.ceil(max / step - 1e-9) * step);
  return Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
}

/** brand: AI search's row for the brand, for its mention rate as the line to beat. */
export function RivalMap({ rows, brand, onCompetitor }: { rows: StandingRow[]; brand: AiCompetitorEntity | null; onCompetitor: (id: string) => void }) {
  const hasAi = rows.some((x) => x.ai?.mentioned.rate != null);
  const [axis, setAxis] = useState<Axis>(hasAi ? 'ai' : 'activity');
  const ax: Axis = axis === 'ai' && !hasAi ? 'activity' : axis;
  const [hover, setHover] = useState<string | null>(null);
  const tip = useTip();
  const pts = rows.filter((x) => x.share != null && (ax === 'activity' || x.ai?.mentioned.rate != null));
  if (pts.length < 1) return null;
  const yv = (x: StandingRow) => (ax === 'ai' ? x.ai!.mentioned.rate! : x.changes);
  const brandRate = ax === 'ai' ? brand?.mentioned.rate ?? null : null;
  const yTicks = ax === 'ai' ? niceTicks(Math.min(1, Math.max(0.2, brandRate ?? 0, ...pts.map(yv)) * 1.08), 0.05).filter((v) => v <= 1)
    : niceTicks(Math.max(4, ...pts.map(yv)) * 1.08, 1);
  const yMax = yTicks[yTicks.length - 1];
  const pw = MW - PAD.l - PAD.r, ph = MH - PAD.t - PAD.b;
  const X = (s: number) => PAD.l + s * pw, Y = (v: number) => PAD.t + ph - (v / yMax) * ph;
  const maxN = Math.max(1, ...pts.map((x) => x.all.have + x.all.lack));
  const rad = (x: StandingRow) => 6 + 12 * Math.sqrt((x.all.have + x.all.lack) / maxN);
  const fmtY = (v: number) => (ax === 'ai' ? `${Math.round(v * 100)}%` : fmtNum(Math.round(v)));
  // the line between the top and bottom quadrants: your own rate in AI answers, else the competitors' average
  const yMid = brandRate ?? pts.reduce((n, x) => n + yv(x), 0) / pts.length;
  const corner = ax === 'ai'
    ? { tl: 'Different, named more than you', tr: 'Close rivals, named more than you', bl: 'Different, named less', br: 'Close rivals, named less' }
    : { tl: 'Different, busier', tr: 'Close rivals, busier', bl: 'Different, quieter', br: 'Close rivals, quieter' };
  const body = (x: StandingRow) => (
    <>
      <div className="font-medium text-fg">{x.c.name}</div>
      <div className="mt-1 space-y-0.5 tnum text-muted">
        <div className="flex justify-between gap-3"><span>You offer of what they say</span><span className="text-fg">{pct(x.share)}</span></div>
        <div className="flex justify-between gap-3"><span>Changes in {x.checks} check{x.checks === 1 ? '' : 's'}</span><span className="text-fg">{fmtNum(x.changes)}</span></div>
        {x.ai?.mentioned.rate != null && <div className="flex justify-between gap-3"><span>AI answers naming them</span><span className="text-fg">{pct(x.ai.mentioned.rate)}</span></div>}
        <div className="flex justify-between gap-3"><span>Things judged</span><span className="text-fg">{x.all.have + x.all.lack}</span></div>
      </div>
    </>
  );
  return (
    <Card>
      <CardHeader title="Rival map"
        sub={ax === 'ai' ? 'How alike each competitor is to you, against how often AI answers name them (last 30 days). Bigger dots say more on their sites.'
          : 'How alike each competitor is to you, against how much their site changed since the first look. Bigger dots say more on their sites.'}
        right={hasAi ? <Segmented<Axis> value={ax} onChange={setAxis} options={[{ value: 'ai', label: 'AI answers' }, { value: 'activity', label: 'Changes' }]} /> : undefined} />
      <div ref={tip.box} className="relative px-4 pb-4">
        <svg viewBox={`0 0 ${MW} ${MH}`} className="block w-full select-none" role="img"
          aria-label={`Rival map: ${pts.map((x) => `${x.c.name}, ${pct(x.share)} alike, ${fmtY(yv(x))}`).join('; ')}`}>
          {yTicks.map((v) => (
            <g key={v}>
              <line x1={PAD.l} x2={MW - PAD.r} y1={Y(v)} y2={Y(v)} stroke="var(--grid)" strokeWidth={1} />
              <text x={PAD.l - 8} y={Y(v)} dy="0.35em" textAnchor="end" fontSize={11} className="tnum fill-faint">{fmtY(v)}</text>
            </g>
          ))}
          {[0, 0.25, 0.5, 0.75, 1].map((s) => (
            <text key={s} x={X(s)} y={MH - PAD.b + 16} textAnchor="middle" fontSize={11} className="tnum fill-faint">{Math.round(s * 100)}%</text>
          ))}
          <text x={PAD.l + pw / 2} y={MH - 4} textAnchor="middle" fontSize={11.5} className="fill-muted">Share of what they say that you offer too →</text>
          {/* the quadrants */}
          <line x1={X(0.5)} x2={X(0.5)} y1={PAD.t} y2={PAD.t + ph} stroke="var(--line-strong)" strokeDasharray="3 4" />
          {brandRate == null && <line x1={PAD.l} x2={MW - PAD.r} y1={Y(yMid)} y2={Y(yMid)} stroke="var(--line-strong)" strokeDasharray="3 4" />}
          <g fontSize={11} className="fill-faint">
            <text x={PAD.l + 8} y={PAD.t + 14}>{corner.tl}</text>
            <text x={MW - PAD.r - 8} y={PAD.t + 14} textAnchor="end">{corner.tr}</text>
            <text x={PAD.l + 8} y={PAD.t + ph - 8}>{corner.bl}</text>
            <text x={MW - PAD.r - 8} y={PAD.t + ph - 8} textAnchor="end">{corner.br}</text>
          </g>
          {brandRate != null && (
            <g>
              <line x1={PAD.l} x2={MW - PAD.r} y1={Y(brandRate)} y2={Y(brandRate)} stroke={YOU_C} strokeWidth={2} />
              <text x={PAD.l + 8} y={Y(brandRate) - 6} fontSize={11.5} fontWeight={600} className="fill-fg">You: named in {pct(brandRate)} of answers</text>
            </g>
          )}
          {[...pts].sort((a, b) => rad(b) - rad(a)).map((x) => {
            const cx = X(x.share!), cy = Y(yv(x)), r = rad(x), on = hover === x.c.id;
            const right = cx < MW - PAD.r - 140;
            return (
              <g key={x.c.id} tabIndex={0} role="button" aria-label={x.c.name} className="cursor-pointer outline-none transition-opacity duration-200"
                opacity={hover && !on ? 0.35 : 1}
                onMouseEnter={(e) => { setHover(x.c.id); tip.show(e, body(x)); }} onMouseMove={(e) => tip.show(e, body(x))}
                onMouseLeave={() => { setHover(null); tip.hide(); }} onFocus={(e) => { setHover(x.c.id); tip.show(e, body(x)); }} onBlur={() => { setHover(null); tip.hide(); }}
                onClick={() => onCompetitor(x.c.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onCompetitor(x.c.id); } }}>
                <circle cx={cx} cy={cy} r={r + 6} fill="transparent" />
                <circle cx={cx} cy={cy} r={r} fill={tint(THEM_C, on ? 45 : 28)} stroke={THEM_C} strokeWidth={on ? 2.5 : 1.5} />
                <circle cx={cx} cy={cy} r={r + 2} fill="none" stroke="var(--raised)" strokeWidth={2} opacity={0.9} />
                <text x={right ? cx + r + 7 : cx - r - 7} y={cy} dy="0.35em" textAnchor={right ? 'start' : 'end'} fontSize={12.5}
                  className={cn('pointer-events-none', on ? 'fill-fg font-medium' : 'fill-muted')}>{x.c.name}</text>
              </g>
            );
          })}
        </svg>
        {tip.el}
        {ax === 'activity' && pts.every((x) => !x.checks) && <p className="mt-1 text-[11.5px] text-faint">No check after the first look yet, so nobody has moved. Later checks spread the dots out.</p>}
      </div>
    </Card>
  );
}
