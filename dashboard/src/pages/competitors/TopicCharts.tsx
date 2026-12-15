import { Fragment, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import type { Competitor, CompetitorComparison, CompetitorItem, CompetitorTopic, TopicCoverage, TopicStanding } from '../../api/contract';
import { cn } from '../../lib/format';
import { Popover } from '../../ui/Popover';
import { Card, CardHeader } from '../../ui/kit';
import { PageLink } from './shared';
import { covered, THEM_C, tint, useTip, YOU_C } from './StandingCharts';

/**
 * The topic pictures on "Where you stand", from the latest comparison (contract: TopicStanding):
 * - You against all your competitors: a two-set Venn of the topics you cover and the ones any of them covers.
 * - You and two competitors: a three-set Venn, the two picked by the owner of the page (the two closest at first).
 * - The quadrant: you and each competitor placed by how well they cover the topics picked for each axis.
 * - The matrix: every topic, you and each competitor, with the note and the items of their site it rests on.
 * Covered means yes or partly.
 */

const SECOND_C = 'var(--s3)';
export const COVERAGE_LABEL: Record<TopicCoverage, string> = { yes: 'Covers it', partly: 'Partly', no: 'Doesn’t', unknown: 'Can’t tell' };

export interface TopicView { topic: CompetitorTopic; s: TopicStanding | null }
export const topicViews = (topics: CompetitorTopic[], cmp: CompetitorComparison): TopicView[] =>
  topics.map((topic) => ({ topic, s: cmp.standings.find((x) => x.topicId === topic.id) ?? null }));
const theirs = (v: TopicView, id: string) => v.s?.competitors.find((x) => x.competitorId === id) ?? null;

/** yes: a filled dot; partly: half; no: an empty ring; unknown: a question mark. */
export function CovMark({ c, color, size = 16 }: { c: TopicCoverage; color: string; size?: number }) {
  const r = size / 2 - 2, m = size / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0" role="img" aria-label={COVERAGE_LABEL[c]}>
      {c === 'yes' && <circle cx={m} cy={m} r={r} fill={color} />}
      {c === 'partly' && <>
        <circle cx={m} cy={m} r={r} fill="none" stroke={color} strokeWidth={1.6} />
        <path d={`M${m} ${m - r} A${r} ${r} 0 0 0 ${m} ${m + r} Z`} fill={color} />
      </>}
      {c === 'no' && <circle cx={m} cy={m} r={r - 0.5} fill="none" stroke="var(--line-strong)" strokeWidth={1.6} />}
      {c === 'unknown' && <text x={m} y={m} dy="0.36em" textAnchor="middle" fontSize={size * 0.72} className="fill-faint">?</text>}
    </svg>
  );
}

export function CoverageLegend() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-faint">
      {(['yes', 'partly', 'no', 'unknown'] as const).map((c) => (
        <span key={c} className="flex items-center gap-1.5"><CovMark c={c} color="var(--muted)" size={13} />{COVERAGE_LABEL[c]}</span>
      ))}
    </div>
  );
}

function TopicList({ views, onTopic, empty = 'None' }: { views: TopicView[]; onTopic: (id: string) => void; empty?: string }) {
  if (!views.length) return <p className="text-[12px] text-faint">{empty}</p>;
  return (
    <ul className="space-y-0.5">
      {views.map((v) => (
        <li key={v.topic.id}>
          <button className="cursor-pointer text-left text-[12.5px] leading-snug hover:text-accent hover:underline" title={v.topic.description ?? undefined} onClick={() => onTopic(v.topic.id)}>{v.topic.name}</button>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- you and all of them

export function VennAll({ views, competitors, onTopic }: { views: TopicView[]; competitors: Competitor[]; onTopic: (id: string) => void }) {
  const [hover, setHover] = useState<'you' | 'both' | 'them' | null>(null);
  const judged = views.filter((v) => v.s);
  const anyone = (v: TopicView) => competitors.some((c) => covered(theirs(v, c.id)?.coverage));
  const regions = {
    you: judged.filter((v) => covered(v.s!.you.coverage) && !anyone(v)),
    both: judged.filter((v) => covered(v.s!.you.coverage) && anyone(v)),
    them: judged.filter((v) => !covered(v.s!.you.coverage) && anyone(v)),
  };
  const nobody = judged.filter((v) => !covered(v.s!.you.coverage) && !anyone(v));
  const W = 400, H = 230, r = 96, ya = 160, yb = 240, cy = 122;
  const count = (k: keyof typeof regions, x: number) => (
    <g className="cursor-default" onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}>
      <circle cx={x} cy={cy} r={26} fill="transparent" />
      <text x={x} y={cy} dy="0.35em" textAnchor="middle" fontSize={hover === k ? 30 : 26} fontWeight={600} className="tnum fill-fg transition-all">{regions[k].length}</text>
    </g>
  );
  const col = (k: keyof typeof regions, title: string, sub: string) => (
    <div className={cn('rounded-lg px-3 py-2 transition-colors', hover === k && 'bg-[var(--hl)]')} onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}>
      <div className="text-[12.5px] font-medium">{title} <span className="tnum font-normal text-faint">{regions[k].length}</span></div>
      <div className="mb-1.5 text-[11.5px] text-faint">{sub}</div>
      <TopicList views={regions[k]} onTopic={onTopic} />
    </div>
  );
  return (
    <Card>
      <CardHeader title="You and your competitors" sub={`The ${judged.length} topics: the ones you cover, the ones any of your ${competitors.length} competitors covers, and where they meet. Partly counts as covering it.`} />
      <div className="grid items-start gap-4 px-4 pb-4 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.3fr)]">
        <svg viewBox={`0 0 ${W} ${H}`} className="mx-auto block w-full max-w-[420px] select-none" role="img"
          aria-label={`Only you: ${regions.you.length} topics. Both: ${regions.both.length}. Only your competitors: ${regions.them.length}.`}>
          <circle cx={ya} cy={cy} r={r} fill={tint(YOU_C, 18)} stroke={YOU_C} strokeWidth={2} />
          <circle cx={yb} cy={cy} r={r} fill={tint(THEM_C, 18)} stroke={THEM_C} strokeWidth={2} />
          <text x={ya - 40} y={14} textAnchor="middle" fontSize={13} fontWeight={600} className="fill-fg">You</text>
          <text x={yb + 40} y={14} textAnchor="middle" fontSize={13} fontWeight={600} className="fill-fg">Competitors</text>
          {count('you', ya - 48)}{count('both', (ya + yb) / 2)}{count('them', yb + 48)}
        </svg>
        <div className="grid gap-2 sm:grid-cols-3">
          {col('you', 'Only you', 'Where you stand out')}
          {col('both', 'You and them', 'Where you compete head on')}
          {col('them', 'Only them', 'Your gaps')}
        </div>
      </div>
      {nobody.length > 0 && (
        <p className="border-t border-line px-4 py-2.5 text-[12px] text-faint">
          Nobody covers{' '}
          {nobody.map((v, i) => (
            <Fragment key={v.topic.id}>{i > 0 && (i === nobody.length - 1 ? ' and ' : ', ')}<button className="cursor-pointer text-muted hover:text-accent hover:underline" onClick={() => onTopic(v.topic.id)}>{v.topic.name}</button></Fragment>
          ))}, as far as their sites and yours show.
        </p>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- you and two of them

type Key = `${0 | 1}${0 | 1}${0 | 1}`; // you, A, B
const C3 = [{ x: 168, y: 112 }, { x: 252, y: 112 }, { x: 210, y: 184 }];
const R3 = 86;
/** Where each region's count goes: the middle of the points of the drawing that fall in it. */
const CENTRES: Partial<Record<Key, { x: number; y: number }>> = (() => {
  const acc: Partial<Record<Key, { x: number; y: number; n: number }>> = {};
  for (let x = 60; x < 360; x += 3) for (let y = 20; y < 280; y += 3) {
    const k = C3.map((c) => (Math.hypot(x - c.x, y - c.y) < R3 ? 1 : 0)).join('') as Key;
    if (k === '000') continue;
    const a = (acc[k] ??= { x: 0, y: 0, n: 0 });
    a.x += x; a.y += y; a.n++;
  }
  return Object.fromEntries(Object.entries(acc).map(([k, a]) => [k, { x: a!.x / a!.n, y: a!.y / a!.n }]));
})();

export function VennThree({ views, competitors, closest, onTopic }: { views: TopicView[]; competitors: Competitor[]; closest: string[]; onTopic: (id: string) => void }) {
  const [pick, setPick] = useState<[string, string]>(() => [closest[0] ?? competitors[0]?.id, closest[1] ?? competitors[1]?.id] as [string, string]);
  const [hover, setHover] = useState<Key | null>(null);
  const a = competitors.find((c) => c.id === pick[0]) ?? competitors[0];
  const b = competitors.find((c) => c.id === pick[1] && c.id !== a?.id) ?? competitors.find((c) => c.id !== a?.id);
  const judged = views.filter((v) => v.s);
  const byKey = useMemo(() => {
    const m = new Map<Key, TopicView[]>();
    if (!a || !b) return m;
    for (const v of judged) {
      const k = `${covered(v.s!.you.coverage) ? 1 : 0}${covered(theirs(v, a.id)?.coverage) ? 1 : 0}${covered(theirs(v, b.id)?.coverage) ? 1 : 0}` as Key;
      m.set(k, [...(m.get(k) ?? []), v]);
    }
    return m;
  }, [judged, a, b]);
  if (!a || !b) return null;
  const regions: Array<[Key, string]> = [
    ['111', 'All three'], ['110', `You and ${a.name}`], ['101', `You and ${b.name}`], ['011', `${a.name} and ${b.name}, not you`],
    ['100', 'Only you'], ['010', `Only ${a.name}`], ['001', `Only ${b.name}`],
  ];
  const colors = [YOU_C, THEM_C, SECOND_C];
  const names = ['You', a.name, b.name];
  const labelAt = [{ x: 150, y: 16, anchor: 'end' }, { x: 270, y: 16, anchor: 'start' }, { x: 210, y: 292, anchor: 'middle' }] as const;
  const select = (i: 0 | 1) => (
    <select className="field !w-44" value={i === 0 ? a.id : b.id} aria-label={i === 0 ? 'First competitor' : 'Second competitor'}
      onChange={(e) => setPick((p) => (i === 0 ? [e.target.value, p[1] === e.target.value ? p[0] : p[1]] : [p[0] === e.target.value ? p[1] : p[0], e.target.value]))}>
      {competitors.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select>
  );
  return (
    <Card>
      <CardHeader title="You and two competitors" sub="Which topics each of you covers, and which you share. Pick any two."
        right={<div className="flex items-center gap-2">{select(0)}{select(1)}</div>} />
      <div className="grid items-start gap-4 px-4 pb-4 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.3fr)]">
        <svg viewBox="0 0 420 300" className="mx-auto block w-full max-w-[420px] select-none" role="img"
          aria-label={regions.map(([k, l]) => `${l}: ${byKey.get(k)?.length ?? 0}`).join(', ')}>
          {C3.map((c, i) => <circle key={i} cx={c.x} cy={c.y} r={R3} fill={tint(colors[i], 16)} stroke={colors[i]} strokeWidth={2} />)}
          {labelAt.map((l, i) => <text key={i} x={l.x} y={l.y} textAnchor={l.anchor} fontSize={12.5} fontWeight={600} className="fill-fg">{names[i].length > 20 ? `${names[i].slice(0, 19)}…` : names[i]}</text>)}
          {regions.map(([k]) => {
            const p = CENTRES[k];
            if (!p) return null;
            const n = byKey.get(k)?.length ?? 0;
            return (
              <g key={k} className="cursor-default" onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}>
                <circle cx={p.x} cy={p.y} r={18} fill="transparent" />
                <text x={p.x} y={p.y} dy="0.35em" textAnchor="middle" fontSize={hover === k ? 22 : 18} fontWeight={600}
                  className={cn('tnum transition-all', n ? 'fill-fg' : 'fill-faint')}>{n}</text>
              </g>
            );
          })}
        </svg>
        <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
          {regions.map(([k, label]) => (
            <div key={k} className={cn('rounded-lg px-3 py-1.5 transition-colors', hover === k && 'bg-[var(--hl)]')} onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}>
              <div className="flex items-center gap-1.5 text-[12px] font-medium">
                <span className="flex gap-[3px]">{[...k].map((bit, i) => <i key={i} className="h-2 w-2 rounded-sm" style={{ background: bit === '1' ? colors[i] : 'var(--hl)', boxShadow: bit === '1' ? undefined : 'inset 0 0 0 1px var(--line-strong)' }} />)}</span>
                <span className="truncate">{label}</span><span className="tnum font-normal text-faint">{byKey.get(k)?.length ?? 0}</span>
              </div>
              <div className="mt-0.5 pl-[39px]"><TopicList views={byKey.get(k) ?? []} onTopic={onTopic} empty="–" /></div>
            </div>
          ))}
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the matrix

export function TopicMatrix({ views, competitors, items, open, onOpen, onCompetitor }: {
  views: TopicView[]; competitors: Competitor[]; items: Map<string, Map<string, CompetitorItem>>;
  open: string | null; onOpen: (id: string | null) => void; onCompetitor: (id: string) => void;
}) {
  const cols = { gridTemplateColumns: `minmax(200px,1.6fr) repeat(${competitors.length + 1}, minmax(68px,0.6fr))` };
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Topic by topic" sub="Who covers what. Open a topic to see why, and what on their sites it rests on." right={<CoverageLegend />} />
      <div className="pb-2" style={{ minWidth: 200 + (competitors.length + 1) * 76 + 32 }}>
        <div className="grid items-end gap-2 border-b border-line px-4 pb-2 text-[11.5px] font-medium text-muted" style={cols}>
          <span />
          <span className="text-center text-fg">You</span>
          {competitors.map((c) => (
            <button key={c.id} className="cursor-pointer truncate text-center hover:text-fg hover:underline" title={c.name} onClick={() => onCompetitor(c.id)}>{c.name}</button>
          ))}
        </div>
        {views.map((v) => {
          const isOpen = open === v.topic.id;
          const gap = v.s && !covered(v.s.you.coverage) && competitors.some((c) => theirs(v, c.id)?.coverage === 'yes');
          const lead = v.s && covered(v.s.you.coverage) && !competitors.some((c) => covered(theirs(v, c.id)?.coverage));
          return (
            <div key={v.topic.id} id={`topic-${v.topic.id}`} className={cn('border-b border-line/60 last:border-b-0', isOpen && 'bg-[var(--hl)]')}>
              <button className="grid w-full cursor-pointer items-center gap-2 px-4 py-2 text-left hover:bg-[var(--hl)]" style={cols} aria-expanded={isOpen} onClick={() => onOpen(isOpen ? null : v.topic.id)}>
                <span className="flex min-w-0 items-start gap-1.5">
                  {isOpen ? <ChevronDown size={14} className="mt-0.5 shrink-0 text-faint" /> : <ChevronRight size={14} className="mt-0.5 shrink-0 text-faint" />}
                  <span className="min-w-0">
                    <span className="block text-[13px] leading-snug">{v.topic.name}
                      {gap && <span className="ml-2 text-[11.5px] text-warn">gap</span>}
                      {lead && <span className="ml-2 text-[11.5px] text-good">only you</span>}
                    </span>
                    {v.topic.description && <span className="block truncate text-[11.5px] text-faint">{v.topic.description}</span>}
                  </span>
                </span>
                {v.s ? (
                  <>
                    <span className="flex justify-center" title={`You: ${COVERAGE_LABEL[v.s.you.coverage]}`}><CovMark c={v.s.you.coverage} color={YOU_C} /></span>
                    {competitors.map((c) => {
                      const x = theirs(v, c.id);
                      return <span key={c.id} className="flex justify-center" title={`${c.name}: ${COVERAGE_LABEL[x?.coverage ?? 'unknown']}`}><CovMark c={x?.coverage ?? 'unknown'} color={THEM_C} /></span>;
                    })}
                  </>
                ) : <span className="text-[12px] text-faint" style={{ gridColumn: `span ${competitors.length + 1}` }}>Not compared yet</span>}
              </button>
              {isOpen && v.s && (
                <div className="space-y-3 px-4 pb-3 pl-[38px]">
                  <Evidence name="You" color={YOU_C} c={v.s.you.coverage} note={v.s.you.note} />
                  {competitors.map((c) => {
                    const x = theirs(v, c.id);
                    return <Evidence key={c.id} name={c.name} color={THEM_C} c={x?.coverage ?? 'unknown'} note={x?.note ?? null}
                      items={(x?.itemKeys ?? []).map((k) => items.get(c.id)?.get(k)).filter((i): i is CompetitorItem => !!i)} onName={() => onCompetitor(c.id)} />;
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function Evidence({ name, color, c, note, items = [], onName }: { name: string; color: string; c: TopicCoverage; note: string | null; items?: CompetitorItem[]; onName?: () => void }) {
  return (
    <div className="flex gap-2.5">
      <span className="mt-0.5"><CovMark c={c} color={color} size={14} /></span>
      <div className="min-w-0 space-y-1">
        <p className="text-[12.5px] leading-snug">
          {onName ? <button className="cursor-pointer font-medium hover:text-accent hover:underline" onClick={onName}>{name}</button> : <span className="font-medium">{name}</span>}
          <span className="text-faint"> · {COVERAGE_LABEL[c]}</span>
          {note && <span className="text-muted"> · {note}</span>}
        </p>
        {items.map((i) => (
          <div key={i.key} className="text-[12px] text-muted">
            {i.text}{i.quote && <span className="italic"> “{i.quote}”</span>} <PageLink url={i.url} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the quadrant

/** How well a topic is covered, 0 to 1; unknown has no score. */
const SCORE: Record<TopicCoverage, number | null> = { yes: 1, partly: 0.5, no: 0, unknown: null };

function AxisPicker({ label, views, value, onChange }: { label: string; views: TopicView[]; value: string[]; onChange: (v: string[]) => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const names = views.filter((v) => value.includes(v.topic.id)).map((v) => v.topic.name);
  return (
    <>
      <button ref={ref} className="field flex !w-56 cursor-pointer items-center gap-1.5 text-left" onClick={() => setOpen(!open)} aria-haspopup="listbox" aria-expanded={open}>
        <span className="shrink-0 text-faint">{label}</span>
        <span className="min-w-0 flex-1 truncate">{names.length ? names.join(', ') : 'Pick topics'}</span>
        <ChevronDown size={13} className="shrink-0 text-faint" />
      </button>
      <Popover anchor={ref} open={open} onClose={() => setOpen(false)} width={300}>
        <div role="listbox" aria-multiselectable className="max-h-80 overflow-y-auto p-1">
          <p className="px-2 py-1.5 text-[11.5px] text-faint">One topic, or several: the axis is how well they’re covered on average.</p>
          {views.filter((v) => v.s).map((v) => {
            const on = value.includes(v.topic.id);
            return (
              <button key={v.topic.id} role="option" aria-selected={on} className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-[var(--hl)]"
                onClick={() => onChange(on ? value.filter((x) => x !== v.topic.id) : [...value, v.topic.id])}>
                <span className={cn('grid h-4 w-4 shrink-0 place-items-center rounded border', on ? 'border-accent bg-accent text-white' : 'border-[var(--line-strong)]')}>{on && <Check size={11} strokeWidth={3} />}</span>
                <span className="truncate">{v.topic.name}</span>
              </button>
            );
          })}
        </div>
      </Popover>
    </>
  );
}

interface Dot { id: string; name: string; you: boolean; x: number; y: number; xn: number; yn: number }

export function TopicQuadrant({ views, competitors, onCompetitor }: { views: TopicView[]; competitors: Competitor[]; onCompetitor: (id: string) => void }) {
  const judged = views.filter((v) => v.s);
  // at first: the two topics that spread everyone out the most
  const [axes, setAxes] = useState<[string[], string[]]>(() => {
    const spread = (v: TopicView) => {
      const xs = [SCORE[v.s!.you.coverage], ...v.s!.competitors.map((c) => SCORE[c.coverage])].filter((n): n is number => n != null);
      if (xs.length < 2) return -1;
      const m = xs.reduce((a, b) => a + b, 0) / xs.length;
      return xs.reduce((a, b) => a + (b - m) ** 2, 0);
    };
    const best = [...judged].sort((a, b) => spread(b) - spread(a)).map((v) => v.topic.id);
    return [best.slice(0, 1), best.slice(1, 2)];
  });
  const [hover, setHover] = useState<string | null>(null);
  const tip = useTip();
  const nameOf = (ids: string[]) => {
    const ns = ids.map((id) => judged.find((v) => v.topic.id === id)?.topic.name).filter((n): n is string => !!n);
    const all = ns.join(' + ');
    return all.length <= 48 || ns.length < 2 ? all : `${ns[0]} + ${ns.length - 1} more`;
  };
  const score = (ids: string[], who: string) => {
    const xs = ids.map((id) => judged.find((v) => v.topic.id === id)).filter((v): v is TopicView => !!v)
      .map((v) => SCORE[(who === 'you' ? v.s!.you.coverage : theirs(v, who)?.coverage) ?? 'unknown']).filter((n): n is number => n != null);
    return { v: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null, n: xs.length };
  };
  const all = [{ id: 'you', name: 'You', you: true }, ...competitors.map((c) => ({ id: c.id, name: c.name, you: false }))];
  const placed: Dot[] = [], unplaced: string[] = [];
  for (const e of all) {
    const x = score(axes[0], e.id), y = score(axes[1], e.id);
    if (x.v == null || y.v == null) unplaced.push(e.name);
    else placed.push({ ...e, x: x.v, y: y.v, xn: x.n, yn: y.n });
  }
  // dots at the same place spread out around it
  const groups = new Map<string, Dot[]>();
  for (const d of placed) groups.set(`${d.x}:${d.y}`, [...(groups.get(`${d.x}:${d.y}`) ?? []), d]);
  const W = 860, H = 400, P = { l: 40, r: 24, t: 20, b: 40 }, pw = W - P.l - P.r, ph = H - P.t - P.b;
  // inset from the quadrants' edges, so a dot at 0% or 100% clears their labels
  const X = (v: number) => P.l + 44 + v * (pw - 88), Y = (v: number) => P.t + 40 + (1 - v) * (ph - 72);
  const xName = nameOf(axes[0]), yName = nameOf(axes[1]);
  const ready = axes[0].length > 0 && axes[1].length > 0;
  const body = (d: Dot) => (
    <>
      <div className="font-medium text-fg">{d.name}</div>
      <div className="mt-1 space-y-0.5 tnum text-muted">
        <div className="flex justify-between gap-3"><span className="truncate">{xName}</span><span className="text-fg">{Math.round(d.x * 100)}%</span></div>
        <div className="flex justify-between gap-3"><span className="truncate">{yName}</span><span className="text-fg">{Math.round(d.y * 100)}%</span></div>
      </div>
      {(d.xn < axes[0].length || d.yn < axes[1].length) && <div className="mt-1 text-faint">Topics we can’t tell about aren’t counted.</div>}
    </>
  );
  return (
    <Card>
      <CardHeader title="Quadrant" sub="You and each competitor, placed by how well you cover the topics on each axis: yes counts fully, partly half, no not at all."
        right={<div className="flex flex-wrap items-center gap-2"><AxisPicker label="Across" views={judged} value={axes[0]} onChange={(v) => setAxes([v, axes[1]])} /><AxisPicker label="Up" views={judged} value={axes[1]} onChange={(v) => setAxes([axes[0], v])} /></div>} />
      <div ref={tip.box} className="relative px-4 pb-4">
        {!ready ? <p className="py-10 text-center text-[12.5px] text-faint">Pick a topic for each axis.</p> : (
          <svg viewBox={`0 0 ${W} ${H}`} className="block w-full select-none" role="img"
            aria-label={`${xName} across, ${yName} up: ${placed.map((d) => `${d.name} ${Math.round(d.x * 100)}% and ${Math.round(d.y * 100)}%`).join('; ')}`}>
            {/* the four quadrants */}
            <rect x={P.l} y={P.t} width={pw / 2 - 1} height={ph / 2 - 1} rx={6} fill="var(--hl)" />
            <rect x={P.l + pw / 2 + 1} y={P.t} width={pw / 2 - 1} height={ph / 2 - 1} rx={6} fill={tint(YOU_C, 9)} />
            <rect x={P.l} y={P.t + ph / 2 + 1} width={pw / 2 - 1} height={ph / 2 - 1} rx={6} fill="var(--hl)" opacity={0.5} />
            <rect x={P.l + pw / 2 + 1} y={P.t + ph / 2 + 1} width={pw / 2 - 1} height={ph / 2 - 1} rx={6} fill="var(--hl)" />
            <g fontSize={11.5} className="fill-faint">
              <text x={P.l + 10} y={P.t + 18}>Strong on {yName.length > 34 ? 'the second' : yName}</text>
              <text x={P.l + pw - 10} y={P.t + 18} textAnchor="end" className="fill-muted" fontWeight={600}>Strong on both</text>
              <text x={P.l + 10} y={P.t + ph - 10}>Weak on both</text>
              <text x={P.l + pw - 10} y={P.t + ph - 10} textAnchor="end">Strong on {xName.length > 34 ? 'the first' : xName}</text>
            </g>
            <text x={P.l + pw / 2} y={H - 8} textAnchor="middle" fontSize={11.5} className="fill-muted">{xName} →</text>
            <text transform={`translate(14 ${P.t + ph / 2}) rotate(-90)`} textAnchor="middle" fontSize={11.5} className="fill-muted">{yName} →</text>
            {[0, 0.5, 1].map((v) => <text key={`x${v}`} x={X(v)} y={P.t + ph + 15} textAnchor="middle" fontSize={10.5} className="tnum fill-faint">{Math.round(v * 100)}%</text>)}
            {[...groups.values()].flatMap((g) => g.map((d, i) => {
              const a = (i / g.length) * 2 * Math.PI - Math.PI / 2, spread = g.length > 1 ? 15 : 0;
              const cx = X(d.x) + spread * Math.cos(a), cy = Y(d.y) + spread * Math.sin(a);
              const on = hover === d.id, right = cx < W - 170;
              const color = d.you ? YOU_C : THEM_C;
              return (
                <g key={d.id} tabIndex={0} role={d.you ? 'img' : 'button'} aria-label={d.name} className={cn('outline-none transition-opacity duration-200', !d.you && 'cursor-pointer')}
                  opacity={hover && !on ? 0.35 : 1}
                  onMouseEnter={(e) => { setHover(d.id); tip.show(e, body(d)); }} onMouseMove={(e) => tip.show(e, body(d))}
                  onMouseLeave={() => { setHover(null); tip.hide(); }} onFocus={(e) => { setHover(d.id); tip.show(e, body(d)); }} onBlur={() => { setHover(null); tip.hide(); }}
                  onClick={() => !d.you && onCompetitor(d.id)}>
                  <circle cx={cx} cy={cy} r={16} fill="transparent" />
                  <circle cx={cx} cy={cy} r={d.you ? 8 : 7} fill={color} stroke="var(--raised)" strokeWidth={2} />
                  <text x={right ? cx + 12 : cx - 12} y={cy} dy="0.35em" textAnchor={right ? 'start' : 'end'} fontSize={12.5}
                    className={cn('pointer-events-none', d.you || on ? 'fill-fg font-semibold' : 'fill-muted')}>{d.name}</text>
                </g>
              );
            }))}
          </svg>
        )}
        {tip.el}
        {ready && unplaced.length > 0 && <p className="mt-1 text-[11.5px] text-faint">Not placed, too little to tell on these topics: {unplaced.join(', ')}.</p>}
      </div>
    </Card>
  );
}
