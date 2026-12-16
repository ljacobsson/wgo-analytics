import { Fragment, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import type { Competitor, CompetitorComparison, CompetitorItem, CompetitorTopic, TopicCoverage, TopicStanding } from '../../api/contract';
import { cn } from '../../lib/format';
import { Popover } from '../../ui/Popover';
import { Card, CardHeader } from '../../ui/kit';
import { PageLink } from './shared';
import { covered, THEM_C, tint, useTip, YOU_C } from './StandingCharts';
import { type Circle, fit, layout2, layout3, nameSpot, spots } from './venn';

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

// ---------------------------------------------------------------- the Venns, to scale

const BITS = (k: string) => [...k].filter((b) => b === '1').length;

/**
 * Circles placed by venn.ts, with a count in each region. Hovering a region (or its entry in the list beside it)
 * lights it up. Regions too thin for their count get it outside, on a line.
 */
function VennSvg({ W, H, circles, colors, names, counts, labels, hover, setHover }: {
  W: number; H: number; circles: Circle[]; colors: string[]; names: string[]; counts: Record<string, number>;
  labels: Record<string, string>; hover: string | null; setHover: (k: string | null) => void;
}) {
  const uid = `v${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const at = useMemo(() => spots(circles, W, H), [circles, W, H]);
  const on = circles.filter((c) => c.r > 0);
  const mid = on.length ? { x: on.reduce((s, c) => s + c.x, 0) / on.length, y: on.reduce((s, c) => s + c.y, 0) / on.length } : { x: W / 2, y: H / 2 };
  const keys = Object.keys(counts).filter((k) => at[k]).sort((a, b) => BITS(a) - BITS(b));
  const inAny = (x: number, y: number) => on.some((c) => Math.hypot(x - c.x, y - c.y) < c.r + 12);
  const prefer = [-2.2, -0.94, Math.PI / 2];
  const empty = circles.map((c, i) => (c.r > 0 ? null : names[i])).filter((n): n is string => !!n);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="mx-auto block w-full max-w-[420px] select-none" role="img"
      aria-label={Object.keys(counts).map((k) => `${labels[k]}: ${counts[k]}`).join(', ')}>
      <defs>
        {circles.map((c, i) => <clipPath key={i} id={`${uid}c${i}`}><circle cx={c.x} cy={c.y} r={c.r} /></clipPath>)}
        {keys.map((k) => (
          <mask key={k} id={`${uid}m${k}`}>
            <rect width={W} height={H} fill="white" />
            {circles.map((c, i) => k[i] === '0' && c.r > 0 && <circle key={i} cx={c.x} cy={c.y} r={c.r} fill="black" />)}
          </mask>
        ))}
      </defs>
      {circles.map((c, i) => c.r > 0 && <circle key={i} cx={c.x} cy={c.y} r={c.r} fill={tint(colors[i], 16)} />)}
      {/* one shape per region, the ones in more circles on top so the pointer finds the right one */}
      {keys.map((k) => {
        const shape = <rect width={W} height={H} mask={`url(#${uid}m${k})`} fill={hover === k ? 'color-mix(in oklab, var(--fg) 24%, transparent)' : 'transparent'}
          className="transition-[fill] duration-150" onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)} />;
        return <g key={k}>{[...k].reduceRight<ReactNode>((inner, bit, i) => (bit === '1' ? <g clipPath={`url(#${uid}c${i})`}>{inner}</g> : inner), shape)}</g>;
      })}
      {circles.map((c, i) => c.r > 0 && <circle key={i} cx={c.x} cy={c.y} r={c.r} fill="none" stroke={colors[i]} strokeWidth={2} className="pointer-events-none" />)}
      {circles.map((c, i) => {
        if (c.r <= 0) return null;
        const p = nameSpot(circles, i, prefer[i]), cos = Math.cos(p.angle), sin = Math.sin(p.angle);
        const name = names[i].length > 20 ? `${names[i].slice(0, 19)}…` : names[i];
        const w = name.length * 7;
        const anchor = cos > 0.35 ? 'start' : cos < -0.35 ? 'end' : 'middle';
        const x = anchor === 'start' ? Math.min(p.x, W - 4 - w) : anchor === 'end' ? Math.max(p.x, 4 + w) : Math.max(4 + w / 2, Math.min(W - 4 - w / 2, p.x));
        return <text key={i} x={x} y={p.y} dy={sin > 0.3 ? '0.8em' : sin < -0.3 ? 0 : '0.35em'} textAnchor={anchor} fontSize={12.5} fontWeight={600} className="pointer-events-none fill-fg">{name}</text>;
      })}
      {keys.map((k) => {
        const s = at[k], n = counts[k];
        if (!n && s.clear < 12) return null;
        const size = Math.max(12, Math.min(26, s.clear * 1.1));
        const big = hover === k ? size * 1.15 : size;
        if (s.clear >= 8 || !n) {
          return <text key={k} x={s.x} y={s.y} dy="0.35em" textAnchor="middle" fontSize={big} fontWeight={600}
            className={cn('tnum pointer-events-none transition-all', n ? 'fill-fg' : 'fill-faint')}>{n}</text>;
        }
        // too thin: out along the line from the middle, past every circle
        const a = Math.atan2(s.y - mid.y, s.x - mid.x) || -Math.PI / 2;
        let t = 0;
        while (t < 200 && inAny(s.x + t * Math.cos(a), s.y + t * Math.sin(a))) t += 2;
        const x = Math.max(10, Math.min(W - 10, s.x + t * Math.cos(a))), y = Math.max(10, Math.min(H - 6, s.y + t * Math.sin(a)));
        return (
          <g key={k} className="cursor-default" onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}>
            <line x1={s.x} y1={s.y} x2={x - 8 * Math.cos(a)} y2={y - 8 * Math.sin(a)} stroke="var(--faint)" strokeWidth={1} />
            <circle cx={s.x} cy={s.y} r={1.8} fill="var(--fg)" />
            <text x={x} y={y} dy="0.35em" textAnchor="middle" fontSize={hover === k ? 16 : 14} fontWeight={600} className="tnum fill-fg transition-all">{n}</text>
          </g>
        );
      })}
      {!on.length && <text x={W / 2} y={H / 2} textAnchor="middle" fontSize={12.5} className="fill-faint">None of these topics is covered yet</text>}
      {on.length > 0 && empty.length > 0 && <text x={W / 2} y={H - 6} textAnchor="middle" fontSize={11.5} className="fill-faint">{empty.join(' and ')}: none of these topics</text>}
    </svg>
  );
}

// ---------------------------------------------------------------- you and all of them

export function VennAll({ views, competitors, onTopic }: { views: TopicView[]; competitors: Competitor[]; onTopic: (id: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const judged = views.filter((v) => v.s);
  const anyone = (v: TopicView) => competitors.some((c) => covered(theirs(v, c.id)?.coverage));
  const regions = {
    '10': judged.filter((v) => covered(v.s!.you.coverage) && !anyone(v)),
    '11': judged.filter((v) => covered(v.s!.you.coverage) && anyone(v)),
    '01': judged.filter((v) => !covered(v.s!.you.coverage) && anyone(v)),
  };
  const nobody = judged.filter((v) => !covered(v.s!.you.coverage) && !anyone(v));
  const [you, both, them] = [regions['10'].length, regions['11'].length, regions['01'].length];
  const W = 400, H = 250;
  const circles = useMemo(() => fit(layout2(you + both, them + both, both), W, H, { x: 24, y: 34 }), [you, both, them]);
  const col = (k: keyof typeof regions, title: string, sub: string) => (
    <div className={cn('rounded-lg px-3 py-2 transition-colors', hover === k && 'bg-[var(--hl)]')} onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}>
      <div className="text-[12.5px] font-medium">{title} <span className="tnum font-normal text-faint">{regions[k].length}</span></div>
      <div className="mb-1.5 text-[11.5px] text-faint">{sub}</div>
      <TopicList views={regions[k]} onTopic={onTopic} />
    </div>
  );
  return (
    <Card>
      <CardHeader title="You and your competitors" sub={`The ${judged.length} topics: the ones you cover, the ones any of your ${competitors.length} competitors covers, and where they meet. Areas are to scale; partly counts as covering it.`} />
      <div className="grid items-start gap-4 px-4 pb-4 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.3fr)]">
        <VennSvg W={W} H={H} circles={circles} colors={[YOU_C, THEM_C]} names={['You', 'Competitors']}
          counts={{ '10': you, '11': both, '01': them }} labels={{ '10': 'Only you', '11': 'You and them', '01': 'Only them' }} hover={hover} setHover={setHover} />
        <div className="grid gap-2 sm:grid-cols-3">
          {col('10', 'Only you', 'Where you stand out')}
          {col('11', 'You and them', 'Where you compete head on')}
          {col('01', 'Only them', 'Your gaps')}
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
const KEYS3: Exclude<Key, '000'>[] = ['111', '110', '101', '011', '100', '010', '001'];

export function VennThree({ views, competitors, closest, onTopic }: { views: TopicView[]; competitors: Competitor[]; closest: string[]; onTopic: (id: string) => void }) {
  const [pick, setPick] = useState<[string, string]>(() => [closest[0] ?? competitors[0]?.id, closest[1] ?? competitors[1]?.id] as [string, string]);
  const [hover, setHover] = useState<string | null>(null);
  const a = competitors.find((c) => c.id === pick[0]) ?? competitors[0];
  const b = competitors.find((c) => c.id === pick[1] && c.id !== a?.id) ?? competitors.find((c) => c.id !== a?.id);
  const judged = views.filter((v) => v.s);
  const byKey = new Map<Key, TopicView[]>();
  if (a && b) {
    for (const v of judged) {
      const k = `${covered(v.s!.you.coverage) ? 1 : 0}${covered(theirs(v, a.id)?.coverage) ? 1 : 0}${covered(theirs(v, b.id)?.coverage) ? 1 : 0}` as Key;
      byKey.set(k, [...(byKey.get(k) ?? []), v]);
    }
  }
  const counts = Object.fromEntries(KEYS3.map((k) => [k, byKey.get(k)?.length ?? 0])) as Record<Exclude<Key, '000'>, number>;
  const sig = KEYS3.map((k) => counts[k]).join(',');
  const W = 420, H = 320;
  const circles = useMemo(() => fit(layout3(counts), W, H, { x: 30, y: 34 }), [sig]);
  if (!a || !b) return null;
  const labels: Record<Exclude<Key, '000'>, string> = {
    '111': 'All three', '110': `You and ${a.name}`, '101': `You and ${b.name}`, '011': `${a.name} and ${b.name}, not you`,
    '100': 'Only you', '010': `Only ${a.name}`, '001': `Only ${b.name}`,
  };
  const colors = [YOU_C, THEM_C, SECOND_C];
  const select = (i: 0 | 1) => (
    <select className="field !w-44" value={i === 0 ? a.id : b.id} aria-label={i === 0 ? 'First competitor' : 'Second competitor'}
      onChange={(e) => setPick((p) => (i === 0 ? [e.target.value, p[1] === e.target.value ? p[0] : p[1]] : [p[0] === e.target.value ? p[1] : p[0], e.target.value]))}>
      {competitors.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select>
  );
  return (
    <Card>
      <CardHeader title="You and two competitors" sub="Which topics each of you covers, and which you share. Areas are as close to scale as three circles allow. Pick any two."
        right={<div className="flex items-center gap-2">{select(0)}{select(1)}</div>} />
      <div className="grid items-start gap-4 px-4 pb-4 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.3fr)]">
        <VennSvg W={W} H={H} circles={circles} colors={colors} names={['You', a.name, b.name]} counts={counts} labels={labels} hover={hover} setHover={setHover} />
        <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
          {KEYS3.map((k) => (
            <div key={k} className={cn('rounded-lg px-3 py-1.5 transition-colors', hover === k && 'bg-[var(--hl)]')} onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}>
              <div className="flex items-center gap-1.5 text-[12px] font-medium">
                <span className="flex gap-[3px]">{[...k].map((bit, i) => <i key={i} className="h-2 w-2 rounded-sm" style={{ background: bit === '1' ? colors[i] : 'var(--hl)', boxShadow: bit === '1' ? undefined : 'inset 0 0 0 1px var(--line-strong)' }} />)}</span>
                <span className="truncate">{labels[k]}</span><span className="tnum font-normal text-faint">{counts[k]}</span>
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

// ---------------------------------------------------------------- the spider

const SERIES = ['var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)', 'var(--s7)', 'var(--s8)'];
const AVG = 'avg';

/**
 * One spoke per topic, and a shape for you and each competitor picked: out to the rim where they cover it, halfway for
 * partly, on the inner ring for no. Can't tell sits on the inner ring as an open dot. The competitors' average is the
 * mean of the ones that can be told.
 */
export function TopicSpider({ views, competitors, closest, onTopic, onCompetitor }: {
  views: TopicView[]; competitors: Competitor[]; closest: string[]; onTopic: (id: string) => void; onCompetitor: (id: string) => void;
}) {
  const judged = views.filter((v) => v.s);
  const [shown, setShown] = useState<string[]>(() => ['you', ...(closest.length ? closest : competitors.map((c) => c.id)).slice(0, 2)]);
  const [hover, setHover] = useState<string | null>(null);
  const [axis, setAxis] = useState<string | null>(null);
  const tip = useTip();
  if (judged.length < 3) return null;
  const colorOf = (id: string) => (id === 'you' ? YOU_C : id === AVG ? THEM_C : SERIES[competitors.findIndex((c) => c.id === id) % SERIES.length]);
  const who = [
    { id: 'you', name: 'You' },
    ...competitors.map((c) => ({ id: c.id, name: c.name })),
    ...(competitors.length > 1 ? [{ id: AVG, name: 'Competitors’ average' }] : []),
  ];
  const cov = (v: TopicView, id: string): TopicCoverage => (id === 'you' ? v.s!.you.coverage : theirs(v, id)?.coverage ?? 'unknown');
  const value = (v: TopicView, id: string): number | null => {
    if (id !== AVG) return SCORE[cov(v, id)];
    const xs = competitors.map((c) => SCORE[cov(v, c.id)]).filter((n): n is number => n != null);
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  };
  const W = 700, H = 440, cx = W / 2, cy = H / 2 + 4, R = 150, R0 = R * 0.14;
  const ang = (i: number) => -Math.PI / 2 + (i / judged.length) * 2 * Math.PI;
  const pt = (i: number, v: number) => ({ x: cx + (R0 + v * (R - R0)) * Math.cos(ang(i)), y: cy + (R0 + v * (R - R0)) * Math.sin(ang(i)) });
  const ring = (v: number) => judged.map((_, i) => pt(i, v)).map((p) => `${p.x},${p.y}`).join(' ');
  const order = who.filter((w) => shown.includes(w.id)).sort((a, b) => (a.id === hover ? 1 : b.id === hover ? -1 : 0));
  const toggle = (id: string) => setShown((s) => (s.includes(id) ? (s.length > 1 ? s.filter((x) => x !== id) : s) : [...s, id]));
  const dotTip = (v: TopicView, id: string, name: string) => {
    const val = value(v, id);
    return (
      <>
        <div className="font-medium text-fg">{name}</div>
        <div className="mt-0.5 text-muted">{v.topic.name}: <span className="text-fg">{id === AVG ? (val == null ? 'Can’t tell' : `${Math.round(val * 100)}%`) : COVERAGE_LABEL[cov(v, id)]}</span></div>
        {id !== AVG && id !== 'you' && <div className="mt-1 text-faint">Click to open {name}.</div>}
      </>
    );
  };
  return (
    <Card>
      <CardHeader title="Topic by topic, at a glance" sub="Each spoke a topic: out to the rim where it’s covered, halfway for partly, the inner ring for no. Pick who to show." />
      <div ref={tip.box} className="relative grid items-start gap-4 px-4 pb-4 md:grid-cols-[minmax(0,1.6fr)_minmax(0,0.7fr)]">
        <svg viewBox={`0 0 ${W} ${H}`} className="mx-auto block w-full max-w-[720px] select-none" role="img"
          aria-label={`Spider chart of ${judged.length} topics for ${order.map((w) => w.name).join(', ')}`}>
          {[0, 0.5, 1].map((v) => <polygon key={v} points={ring(v)} fill={v === 1 ? 'var(--hl)' : 'none'} fillOpacity={0.5} stroke="var(--line-strong)" strokeWidth={1} strokeDasharray={v === 0.5 ? '3 3' : undefined} />)}
          {judged.map((v, i) => {
            const end = pt(i, 1), lab = pt(i, 1.13), cos = Math.cos(ang(i)), sin = Math.sin(ang(i));
            const name = v.topic.name.length > 30 ? `${v.topic.name.slice(0, 29)}…` : v.topic.name;
            return (
              <g key={v.topic.id}>
                <line x1={pt(i, 0).x} y1={pt(i, 0).y} x2={end.x} y2={end.y} stroke={axis === v.topic.id ? 'var(--fg)' : 'var(--line-strong)'} strokeWidth={axis === v.topic.id ? 1.5 : 1} />
                <text x={lab.x} y={lab.y} dy={sin > 0.5 ? '0.8em' : sin < -0.5 ? 0 : '0.35em'} textAnchor={cos > 0.2 ? 'start' : cos < -0.2 ? 'end' : 'middle'} fontSize={11.5}
                  className={cn('cursor-pointer', axis === v.topic.id ? 'fill-fg' : 'fill-muted')}
                  onMouseEnter={() => setAxis(v.topic.id)} onMouseLeave={() => setAxis(null)} onClick={() => onTopic(v.topic.id)}>
                  <title>{v.topic.name}{v.topic.description ? ` — ${v.topic.description}` : ''}</title>{name}
                </text>
              </g>
            );
          })}
          {/* the scale, between the first spoke and the last */}
          {([[0.5, 'partly'], [1, 'covers it']] as const).map(([v, l]) => {
            const a = -Math.PI / 2 - Math.PI / judged.length, rr = R0 + v * (R - R0);
            return <text key={l} x={cx + rr * Math.cos(a)} y={cy + rr * Math.sin(a)} dy="-0.3em" textAnchor="middle" fontSize={10} className="pointer-events-none fill-faint">{l}</text>;
          })}
          {order.map((w) => {
            const color = colorOf(w.id), dim = hover && hover !== w.id;
            const ps = judged.map((v, i) => pt(i, value(v, w.id) ?? 0));
            return (
              <g key={w.id} opacity={dim ? 0.18 : 1} className="transition-opacity duration-200">
                <polygon points={ps.map((p) => `${p.x},${p.y}`).join(' ')} fill={tint(color, w.id === 'you' ? 16 : 9)} stroke={color} strokeWidth={w.id === 'you' ? 2.5 : 1.8}
                  strokeDasharray={w.id === AVG ? '6 4' : undefined} strokeLinejoin="round" className="pointer-events-none" />
                {judged.map((v, i) => {
                  const known = value(v, w.id) != null;
                  return (
                    <g key={v.topic.id} className={cn(w.id !== 'you' && w.id !== AVG && 'cursor-pointer')}
                      onMouseEnter={(e) => { setHover(w.id); setAxis(v.topic.id); tip.show(e, dotTip(v, w.id, w.name)); }}
                      onMouseLeave={() => { setHover(null); setAxis(null); tip.hide(); }}
                      onClick={() => w.id !== 'you' && w.id !== AVG && onCompetitor(w.id)}>
                      <circle cx={ps[i].x} cy={ps[i].y} r={9} fill="transparent" />
                      <circle cx={ps[i].x} cy={ps[i].y} r={known ? 3.2 : 3} fill={known ? color : 'var(--raised)'} stroke={known ? 'var(--raised)' : color} strokeWidth={known ? 1.2 : 1.5} />
                    </g>
                  );
                })}
              </g>
            );
          })}
        </svg>
        {tip.el}
        <div className="space-y-0.5">
          {who.map((w) => {
            const on = shown.includes(w.id);
            return (
              <button key={w.id} className={cn('flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-[var(--hl)]', !on && 'text-faint')}
                aria-pressed={on} onClick={() => toggle(w.id)} onMouseEnter={() => on && setHover(w.id)} onMouseLeave={() => setHover(null)}>
                <span className={cn('grid h-4 w-4 shrink-0 place-items-center rounded border', !on && 'border-[var(--line-strong)]')}
                  style={on ? { background: colorOf(w.id), borderColor: colorOf(w.id) } : undefined}>{on && <Check size={11} strokeWidth={3} className="text-white" />}</span>
                <span className="truncate">{w.name}</span>
              </button>
            );
          })}
        </div>
      </div>
    </Card>
  );
}
