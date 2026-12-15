import { useMemo, useState, type ReactNode } from 'react';
import { BrainCircuit } from 'lucide-react';
import type { Filter, LlmCall, LlmGroupBy, LlmGroupRow, LlmUsageResponse } from '../api/contract';
import { useLlmCalls, useLlmUsage, type LlmCallsQuery } from '../api/hooks';
import { TimeChart, type ChartSeries } from '../charts/TimeChart';
import { cn, fmtMs, fmtNum, relTime } from '../lib/format';
import { useFilters } from '../lib/filters';
import { useProject } from '../lib/project';
import { navigate, pageHref, useRoute, useSetParams } from '../lib/router';
import { useTime } from '../lib/time';
import { FilterBar } from '../ui/FilterBar';
import { InfoTip } from '../ui/InfoTip';
import { Card, CardHeader, Delta, EmptyState, ErrorState, Mono, Segmented, Skeleton, Switch } from '../ui/kit';
import { RowsSkeleton, TableHead } from './common';

/** Dollars with as many decimals as small amounts need: $1,234 · $12.34 · $0.123 · $0.0042. */
export function fmtUsd(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return '–';
  const a = Math.abs(n);
  if (a === 0) return '$0';
  if (a >= 100) return '$' + Math.round(n).toLocaleString('en-US');
  if (a >= 1) return '$' + n.toFixed(2);
  if (a >= 0.01) return '$' + n.toFixed(3).replace(/0$/, '');
  if (a >= 0.0001) return '$' + n.toFixed(4);
  return '<$0.0001';
}
const share = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(n / d < 0.1 ? 1 : 0)}%` : '–');

const GROUPS: Array<{ value: LlmGroupBy; label: string }> = [
  { value: 'model', label: 'Model' }, { value: 'function', label: 'Function' }, { value: 'user', label: 'User' },
  { value: 'page', label: 'Page' }, { value: 'provider', label: 'Provider' }, { value: 'service', label: 'Service' },
];
const NONE: Record<LlmGroupBy, string> = {
  model: 'No model', provider: 'Unknown provider', function: 'No function name', user: 'No user', page: 'Not started in the browser', service: 'No service',
};
/** The llm filter field a group row narrows the page to (page groups don't map to one). */
const GROUP_FIELD: Partial<Record<LlmGroupBy, string>> = { model: 'model', provider: 'provider', function: 'function', user: 'userId', service: 'service' };
const COLORS = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)'];

function groupLabel(g: Pick<LlmGroupRow, 'key' | 'label'> | { key: string | null; label?: string | null }, by: LlmGroupBy): ReactNode {
  if (g.key == null) return <span className="text-muted">{NONE[by]}</span>;
  if (by === 'page' && g.key.startsWith('click ')) {
    const sel = g.key.slice(6);
    return <span className="min-w-0">Click on {g.label ? <>“{g.label}”</> : <Mono>{sel}</Mono>}{g.label && <Mono className="ml-1.5 text-faint">{sel}</Mono>}</span>;
  }
  return by === 'page' ? <Mono>{g.key}</Mono> : <span>{g.key}</span>;
}
const plainLabel = (key: string | null, by: LlmGroupBy, label?: string | null) =>
  key == null ? NONE[by] : key === '(other)' ? 'Everything else' : by === 'page' && key.startsWith('click ') ? `Click on ${label ? `“${label}”` : key.slice(6)}` : key;

// ---------- KPIs ----------
function Kpi({ label, value, sub, tip }: { label: string; value: ReactNode; sub?: ReactNode; tip?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-1 text-[12px] font-medium text-muted">{label}{tip && <InfoTip label={`About ${label.toLowerCase()}`}>{tip}</InfoTip>}</div>
      <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">{value}</div>
      {sub && <div className="mt-0.5 text-[12px] text-faint">{sub}</div>}
    </Card>
  );
}

function Kpis({ d }: { d: LlmUsageResponse }) {
  const t = d.totals, p = d.previous, tokens = t.inputTokens + t.outputTokens, unpriced = t.calls - t.pricedCalls;
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
      <Kpi label="Spend" value={fmtUsd(t.costUsd)}
        sub={<>{p && <Delta cur={t.costUsd} prev={p.costUsd} invert />}{unpriced > 0 && <span className={cn(p && 'ml-1.5')}>{fmtNum(unpriced)} calls not priced</span>}</>}
        tip={<><b className="text-fg">What the model calls cost.</b> The provider’s own figure when it reports one (AI Gateway, OpenRouter), else the list price of the model.{t.unpricedModels.length > 0 && <> No list price for {t.unpricedModels.join(', ')}: those calls aren’t in the total.</>}</>} />
      <Kpi label="Model calls" value={fmtNum(t.calls)} sub={<>{p && <Delta cur={t.calls} prev={p.calls} />}<span className={cn(p && 'ml-1.5')}>{fmtNum(t.runs)} agent runs · {fmtNum(t.tools)} tool calls</span></>} />
      <Kpi label="Tokens" value={fmtNum(tokens)} sub={<>{fmtNum(t.inputTokens)} in · {fmtNum(t.outputTokens)} out{t.cacheReadTokens > 0 && ` · ${share(t.cacheReadTokens, t.inputTokens)} of input cached`}</>} />
      <Kpi label="Errors" value={<span className={cn(t.errors > 0 && 'text-bad')}>{fmtNum(t.errors)}</span>} sub={<>{share(t.errors, t.calls)} of calls{t.toolErrors > 0 && ` · ${fmtNum(t.toolErrors)} failed tool calls`}</>} />
      <Kpi label="p95 latency" value={fmtMs(t.p95Ms)} sub={t.p95TtftMs != null ? <>first token {fmtMs(t.p95TtftMs)} (p95)</> : <>median {fmtMs(t.p50Ms)}</>}
        tip={<><b className="text-fg">95% of model calls finished faster than this.</b> Time to first token is how long a streaming call took to start answering.</>} />
      <Kpi label="Users" value={fmtNum(t.users)} sub={t.users > 0 ? <>{fmtUsd(t.costUsd / t.users)} per user</> : 'no user ids sent'}
        tip={<>Users come from <Mono>enduser.id</Mono> or <Mono>user.id</Mono> on the spans (wgo-ai on Convex sends the signed-in user).</>} />
    </div>
  );
}

// ---------- spend over time ----------
type Metric = 'costUsd' | 'calls' | 'tokens';
function SpendChart({ d, by }: { d: LlmUsageResponse; by: LlmGroupBy }) {
  const [metric, setMetric] = useState<Metric>('costUsd');
  const times = d.series[0]?.points.map((p) => Date.parse(p.t)) ?? [];
  const series: ChartSeries[] = useMemo(() => {
    const order = new Map(d.groups.map((g, i) => [g.key, i]));
    return [...d.series]
      .sort((a, b) => (a.key === '(other)' ? 1 : b.key === '(other)' ? -1 : (order.get(a.key) ?? 99) - (order.get(b.key) ?? 99)))
      .map((s, i) => ({ key: String(s.key), label: plainLabel(s.key, by, d.groups.find((g) => g.key === s.key)?.label), color: s.key === '(other)' ? 'var(--s7)' : COLORS[i % COLORS.length], values: s.points.map((p) => p[metric]) }));
  }, [d, by, metric]);
  return (
    <Card>
      <CardHeader title={metric === 'costUsd' ? 'Spend over time' : metric === 'calls' ? 'Model calls over time' : 'Tokens over time'} sub={`by ${GROUPS.find((g) => g.value === by)?.label.toLowerCase()}`}
        right={<Segmented value={metric} onChange={setMetric} options={[{ value: 'costUsd', label: 'Spend' }, { value: 'calls', label: 'Calls' }, { value: 'tokens', label: 'Tokens' }]} />} />
      <div className="px-3 pb-3">
        {times.length ? <TimeChart times={times} series={series} mode="bars" height={240} bucketMs={d.bucketSeconds * 1000} format={metric === 'costUsd' ? fmtUsd : fmtNum} axisFormat={metric === 'costUsd' ? fmtUsd : undefined} />
          : <div className="grid h-[240px] place-items-center text-[13px] text-faint">No model calls in this range</div>}
      </div>
    </Card>
  );
}

// ---------- breakdown ----------
const GCOLS = 'grid-cols-[minmax(220px,2fr)_80px_70px_90px_minmax(140px,1.2fr)_80px_70px]';
function Breakdown({ d, by, setBy }: { d: LlmUsageResponse; by: LlmGroupBy; setBy: (b: LlmGroupBy) => void }) {
  const [filters, setFilters] = useFilters('llm');
  const field = GROUP_FIELD[by];
  const narrow = (g: LlmGroupRow) => {
    if (!field) return;
    const f: Filter = g.key == null ? { field, op: 'not_set' } : { field, op: 'eq', value: g.key };
    if (!filters.some((x) => x.field === f.field && x.op === f.op && x.value === f.value)) setFilters([...filters.filter((x) => x.field !== field), f]);
  };
  const max = Math.max(...d.groups.map((g) => g.costUsd), 1e-9);
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Breakdown" sub={field ? 'click a row to filter the page by it' : 'the page or click in the browser that started each call'} right={<Segmented value={by} onChange={setBy} options={GROUPS} />} />
      <div className="min-w-[820px]">
        <TableHead className={GCOLS} cols={[GROUPS.find((g) => g.value === by)!.label, ['Calls', 'text-right'], ['Errors', 'text-right'], ['Tokens', 'text-right'], 'Spend', ['p95', 'text-right'], ['Users', 'text-right']]} />
        {!d.groups.length ? <div className="px-4 py-8 text-center text-[13px] text-faint">No model calls in this range</div> : d.groups.map((g) => (
          <div key={String(g.key)} role={field ? 'button' : undefined} tabIndex={field ? 0 : undefined} onClick={() => narrow(g)} onKeyDown={(e) => { if (e.key === 'Enter') narrow(g); }}
            className={cn('grid items-center gap-4 border-b border-line/60 px-4 py-2 text-[13px] tnum', GCOLS, field && 'cursor-pointer transition-colors hover:bg-[var(--hl)]')}>
            <div className="flex min-w-0 items-center truncate font-medium">{groupLabel(g, by)}</div>
            <span className="text-right text-muted">{fmtNum(g.calls)}</span>
            <span className={cn('text-right', g.errors ? 'text-bad' : 'text-faint')}>{g.errors ? fmtNum(g.errors) : '–'}</span>
            <span className="text-right text-muted">{fmtNum(g.inputTokens + g.outputTokens)}</span>
            <div className="flex items-center gap-2.5">
              <span className="w-16 shrink-0 font-medium" title={g.pricedCalls < g.calls ? `${g.calls - g.pricedCalls} of these calls have no price` : undefined}>{g.pricedCalls ? fmtUsd(g.costUsd) : '–'}{g.pricedCalls > 0 && g.pricedCalls < g.calls && <span className="text-faint">*</span>}</span>
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--hl)]"><div className="h-full rounded-full bg-[var(--s1)]" style={{ width: `${Math.max(g.costUsd > 0 ? 2 : 0, (g.costUsd / max) * 100)}%` }} /></div>
            </div>
            <span className="text-right text-muted">{fmtMs(g.p95Ms)}</span>
            <span className="text-right text-muted">{g.users ? fmtNum(g.users) : '–'}</span>
          </div>))}
      </div>
    </Card>
  );
}

// ---------- calls ----------
function Origin({ c }: { c: LlmCall }) {
  const o = c.origin;
  if (!o) return <span className="text-faint">–</span>;
  return (
    <span className="min-w-0 truncate" title={o.selector ?? o.path ?? undefined}>
      {o.type === 'click' ? <>Click on {o.label ? `“${o.label}”` : <Mono>{o.selector}</Mono>} <span className="text-faint">on</span> <Mono>{o.path}</Mono></> : <Mono>{o.path}</Mono>}
    </span>
  );
}

const CCOLS = 'grid-cols-[90px_minmax(130px,1fr)_minmax(150px,1.2fr)_minmax(90px,0.8fr)_minmax(180px,1.4fr)_90px_80px_80px]';
function Calls() {
  const { project } = useProject(); const { range } = useTime(); const route = useRoute(); const set = useSetParams();
  const kind = (route.params.get('kind') ?? 'model') as NonNullable<LlmCallsQuery['kind']>;
  const sort = (route.params.get('sort') ?? 'recent') as NonNullable<LlmCallsQuery['sort']>;
  const errorsOnly = route.params.get('errors') === '1';
  const calls = useLlmCalls(project.id, range, { kind, sort, errorsOnly });
  const open = (c: LlmCall) => navigate(pageHref(project.id, `traces/${c.traceId}`, route.params, { at: c.ts }));
  const what = kind === 'tool' ? 'Tool' : kind === 'run' ? 'Agent' : 'Model';
  return (
    <Card className="overflow-x-auto">
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
        <h3 className="text-[14px] font-semibold">Calls</h3>
        <Segmented value={kind} onChange={(v) => set({ kind: v === 'model' ? null : v })} options={[{ value: 'model', label: 'Model calls' }, { value: 'tool', label: 'Tool calls' }, { value: 'run', label: 'Agent runs' }]} />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <Switch checked={errorsOnly} onChange={(b) => set({ errors: b ? '1' : null })} label="Errors only" />
          <Segmented value={sort} onChange={(v) => set({ sort: v === 'recent' ? null : v })} options={[{ value: 'recent', label: 'Newest' }, { value: 'cost', label: 'Costliest' }, { value: 'latency', label: 'Slowest' }, { value: 'tokens', label: 'Most tokens' }]} />
        </div>
      </div>
      <div className="min-w-[980px]">
        <TableHead className={CCOLS} cols={['When', 'Function', what, 'User', 'Started from', ['Tokens', 'text-right'], ['Cost', 'text-right'], ['Duration', 'text-right']]} />
        {calls.isPending ? <RowsSkeleton /> : calls.isError ? <ErrorState error={calls.error} retry={() => calls.refetch()} /> : !calls.data.calls.length ? <div className="px-4 py-8 text-center text-[13px] text-faint">No {kind === 'tool' ? 'tool calls' : kind === 'run' ? 'agent runs' : 'model calls'} match</div> :
          calls.data.calls.map((c) => (
            <div key={c.spanId} role="button" tabIndex={0} onClick={() => open(c)} onKeyDown={(e) => { if (e.key === 'Enter') open(c); }}
              className={cn('grid cursor-pointer items-center gap-4 border-b border-line/60 px-4 py-2 text-[13px] transition-colors hover:bg-[var(--hl)]', CCOLS)}>
              <span className="text-[12px] text-faint tnum" title={c.ts}>{relTime(c.ts)}</span>
              <span className="truncate">{c.function ?? <span className="text-faint">–</span>}</span>
              <span className="min-w-0 truncate" title={c.error ?? c.model ?? undefined}>
                {kind === 'tool' ? c.toolName : kind === 'run' ? c.function ?? c.operation : c.model}
                {c.status === 'error' && <span className="ml-1.5 text-[12px] text-bad">failed</span>}
              </span>
              <span className="truncate text-muted">{c.userId ?? <span className="text-faint">–</span>}</span>
              <Origin c={c} />
              <span className="text-right text-muted tnum" title={c.inputTokens != null ? `${fmtNum(c.inputTokens)} in · ${fmtNum(c.outputTokens)} out${c.cacheReadTokens ? ` · ${fmtNum(c.cacheReadTokens)} cached` : ''}` : undefined}>
                {c.inputTokens != null || c.outputTokens != null ? fmtNum((c.inputTokens ?? 0) + (c.outputTokens ?? 0)) : '–'}
              </span>
              <span className="text-right tnum" title={c.costSource === 'reported' ? 'Reported by the provider' : c.costSource === 'list' ? 'List price' : undefined}>{fmtUsd(c.costUsd)}</span>
              <span className="text-right text-muted tnum">{fmtMs(c.durationMs)}</span>
            </div>))}
      </div>
    </Card>
  );
}

export function LlmPage() {
  const { project } = useProject(); const { range } = useTime(); const route = useRoute(); const set = useSetParams();
  const by = (route.params.get('by') ?? 'model') as LlmGroupBy;
  const usage = useLlmUsage(project.id, range, by);
  const setBy = (b: LlmGroupBy) => set({ by: b === 'model' ? null : b });
  if (usage.isError) return <ErrorState error={usage.error} retry={() => usage.refetch()} />;
  const d = usage.data;
  if (d && !d.dataSince && !d.totals.calls && !d.totals.runs) {
    return (
      <EmptyState icon={<BrainCircuit size={22} />} title="No LLM calls yet"
        action={<a href="#/docs/llm" target="_blank" rel="noreferrer" className="inline-flex items-center rounded-lg border border-line px-3 py-1.5 text-[13px] font-medium hover:bg-[var(--hl)]">Read the setup guide</a>}>
        Send your LLM app’s traces to WGO: <Mono>wgo-ai</Mono> for the AI SDK and Convex, or the OpenTelemetry exporter built into Strands Agents and other frameworks. Each model call then shows its cost, tokens, user and the page that started it.
      </EmptyState>
    );
  }
  return (
    <div className="space-y-4">
      <FilterBar scope="llm" />
      {!d ? <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">{[0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="h-[92px]" />)}</div> : <Kpis d={d} />}
      {!d ? <Skeleton className="h-[300px]" /> : <SpendChart d={d} by={by} />}
      {!d ? <Skeleton className="h-[320px]" /> : <Breakdown d={d} by={by} setBy={setBy} />}
      <Calls />
    </div>
  );
}
