import { useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, ArrowLeft, MonitorPlay, Pause, Pencil, Play, Rocket, Trash2 } from 'lucide-react';
import type { ExperimentMetric, ExperimentResults, ExperimentVariantStat, Flag } from '../../api/contract';
import { useDeleteFlag, useExperimentResults, useFlag, useSaveFlag, useShipExperiment } from '../../api/hooks';
import { TimeChart } from '../../charts/TimeChart';
import { cn, fmtDateTime, fmtMs, fmtNum } from '../../lib/format';
import { useProject } from '../../lib/project';
import { navigate, pageHref, useRoute } from '../../lib/router';
import { Button, Card, CardHeader, ErrorState, Segmented, Skeleton, useToast } from '../../ui/kit';
import { InfoTip } from '../../ui/InfoTip';
import { Popover } from '../../ui/Popover';
import { describeConditions, EditOnSite, experimentStatus, FlagStatusText, pagesText, splitText, VARIANT_COLORS, variantName } from './shared';

// ---------------------------------------------------------------- formatting

const pct = (n: number | null | undefined, d = 1) => (n == null ? '–' : `${(n * 100).toFixed(d)}%`);
const signed = (n: number | null | undefined, d = 1) => (n == null ? '–' : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n * 100).toFixed(d)}%`);
const fmtP = (p: number | null) => (p == null ? '–' : p < 0.001 ? '< 0.001' : p.toFixed(3));
function fmtSeconds(s: number): string {
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(Math.round(s % 60)).padStart(2, '0')}s`;
}
export function fmtValue(m: Pick<ExperimentMetric, 'format'>, v: number | null): string {
  if (v == null) return '–';
  switch (m.format) {
    case 'rate': return pct(v, v < 0.1 ? 2 : 1);
    case 'ms': return fmtMs(v);
    case 'seconds': return fmtSeconds(v);
    case 'score': return v.toFixed(3);
    default: return v >= 100 ? fmtNum(Math.round(v)) : v.toFixed(2);
  }
}

/** Better, worse or no clear difference than the control, at p < 0.05. */
function verdict(m: ExperimentMetric, s: ExperimentVariantStat): 'better' | 'worse' | null {
  if (!m.tested || s.pValue == null || s.pValue >= 0.05 || s.uplift == null || s.uplift === 0) return null;
  return (s.uplift > 0) === m.higherIsBetter ? 'better' : 'worse';
}
const toneOf = (v: 'better' | 'worse' | null) => (v === 'better' ? 'text-good' : v === 'worse' ? 'text-bad' : '');

// ---------------------------------------------------------------- pieces

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-[12px] font-medium text-muted">{label}</div>
      <div className="mt-1 tnum text-[22px] font-semibold tracking-tight">{value}</div>
      {sub && <div className="text-[11.5px] text-faint">{sub}</div>}
    </Card>
  );
}

function Swatch({ i }: { i: number }) {
  return <i className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: VARIANT_COLORS[i % VARIANT_COLORS.length] }} />;
}

/** The uplift's 95% interval on an axis around 0, shared by the rows of one table. */
function Interval({ s, scale, m }: { s: ExperimentVariantStat; scale: number; m: ExperimentMetric }) {
  if (s.upliftLow == null || s.upliftHigh == null || s.uplift == null) return <div className="h-4" />;
  const x = (v: number) => 50 + (Math.max(-scale, Math.min(scale, v)) / scale) * 50;
  const v = verdict(m, s);
  const color = v === 'better' ? 'var(--good)' : v === 'worse' ? 'var(--bad)' : 'var(--muted)';
  return (
    <div className="relative h-4 w-full" title={`${signed(s.upliftLow)} to ${signed(s.upliftHigh)}`}>
      <div className="absolute inset-y-0 left-1/2 w-px bg-[var(--line-strong)]" />
      <div className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full opacity-40" style={{ left: `${x(s.upliftLow)}%`, width: `${x(s.upliftHigh) - x(s.upliftLow)}%`, background: color }} />
      <div className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full" style={{ left: `${x(s.uplift)}%`, background: color }} />
    </div>
  );
}

const GOAL_COLS = 'grid-cols-[minmax(200px,1.6fr)_80px_90px_minmax(120px,1fr)_minmax(110px,1fr)_minmax(140px,1.2fr)_80px_90px_90px]';

/** One goal: per variant its rate with a 95% interval, the uplift on the control, p-value and chances. */
function GoalTable({ m, r, conversions }: { m: ExperimentMetric; r: ExperimentResults; conversions?: boolean }) {
  const scale = Math.max(0.05, ...m.variants.flatMap((s) => [Math.abs(s.upliftLow ?? 0), Math.abs(s.upliftHigh ?? 0)]));
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[960px]">
        <div className={`grid ${GOAL_COLS} gap-3 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
          <span>Variant</span><span className="text-right">{m.kind === 'value' ? 'Users' : 'Users'}</span><span className="text-right">{m.kind === 'value' ? '' : 'Converted'}</span>
          <span className="text-right">{m.kind === 'value' ? 'Per user' : 'Conversion rate'}</span><span className="text-right">Change</span>
          <span className="text-center">95% interval of the change</span><span className="text-right">p-value</span>
          <span className="text-right inline-flex items-center justify-end gap-1">Beats control<InfoTip label="What is this?" align="end">The probability that the variant’s true rate is better than the control’s, from Bayesian (Beta) posteriors of both. It’s easier to read than a p-value, but don’t stop the test the moment it crosses 95%: wait for the sample size.</InfoTip></span>
          <span className="text-right">Best of all</span>
        </div>
        {m.variants.map((s, i) => {
          const v = verdict(m, s);
          const name = variantName(r.variants[i] ?? { key: s.key }, i);
          return (
            <div key={s.key} className={`grid ${GOAL_COLS} items-center gap-3 border-b border-line/60 px-4 py-2.5 text-[12.5px]`}>
              <span className="flex min-w-0 items-center gap-2"><Swatch i={i} /><span className="truncate font-medium" title={name}>{name}</span>{i === 0 && <span className="text-faint">(control)</span>}</span>
              <span className="text-right tnum">{fmtNum(s.n)}</span>
              <span className="text-right tnum text-muted">{m.kind === 'value' || s.value == null ? '' : fmtNum(Math.round(s.value * s.n))}</span>
              <span className="text-right tnum"><span className="font-semibold">{fmtValue(m, s.value)}</span>{s.low != null && s.high != null && <span className="ml-1 text-[11px] text-faint">{fmtValue(m, s.low)}–{fmtValue(m, s.high)}</span>}</span>
              <span className={cn('text-right tnum font-medium', toneOf(v))}>{i === 0 ? '' : signed(s.uplift)}</span>
              <span className="px-2">{i > 0 && <Interval s={s} scale={scale} m={m} />}</span>
              <span className={cn('text-right tnum', s.pValue != null && s.pValue < 0.05 ? 'font-medium' : 'text-muted')}>{i === 0 ? '' : fmtP(s.pValue)}</span>
              <span className="text-right tnum">{i === 0 || s.chanceToBeat == null ? '' : pct(s.chanceToBeat, 0)}</span>
              <span className="text-right tnum text-muted">{s.chanceBest == null ? '' : pct(s.chanceBest, 0)}</span>
            </div>
          );
        })}
        {conversions && <p className="px-4 py-2 text-[11.5px] text-faint">Users who reached the goal after they first saw the experiment, out of the users who saw it.</p>}
      </div>
    </div>
  );
}

function Guardrails({ r }: { r: ExperimentResults }) {
  const keys = r.variants.map((v) => v.key);
  const cols = ['grid-cols-[minmax(220px,2fr)_repeat(2,minmax(120px,1fr))]', 'grid-cols-[minmax(220px,2fr)_repeat(3,minmax(120px,1fr))]', 'grid-cols-[minmax(220px,2fr)_repeat(4,minmax(120px,1fr))]', 'grid-cols-[minmax(220px,2fr)_repeat(5,minmax(120px,1fr))]'][keys.length - 2];
  const bad = r.guardrails.filter((m) => m.variants.some((s) => verdict(m, s) === 'worse'));
  return (
    <Card>
      <CardHeader title="Guardrails" sub={bad.length ? `${bad.length} worse than the control: ${bad.map((m) => m.name.toLowerCase()).join(', ')}` : 'Did a variant hurt anything else? Red: worse than the control, at p < 0.05.'} />
      <div className="overflow-x-auto">
        <div className="min-w-[600px]">
          <div className={`grid ${cols} gap-3 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
            <span>Metric</span>{r.variants.map((v, i) => <span key={v.key} className="flex items-center justify-end gap-1.5 truncate"><Swatch i={i} />{variantName(v, i)}</span>)}
          </div>
          {r.guardrails.map((m) => (
            <div key={m.id} className={`grid ${cols} items-center gap-3 border-b border-line/60 px-4 py-2 text-[12.5px]`}>
              <span className="truncate" title={m.name}>{m.name}{!m.tested && <span className="ml-1 text-[11px] text-faint">(not tested)</span>}</span>
              {m.variants.map((s, i) => {
                const v = verdict(m, s);
                return (
                  <span key={s.key} className="text-right tnum">
                    {fmtValue(m, s.value)}
                    {i > 0 && s.uplift != null && <span className={cn('ml-1.5 text-[11.5px]', v ? toneOf(v) + ' font-medium' : 'text-faint')}>{signed(s.uplift, 0)}</span>}
                  </span>
                );
              })}
            </div>
          ))}
          <p className="px-4 py-2 text-[11.5px] text-faint">Errors, failed requests, rage clicks and Web Vitals count after a visitor first saw the experiment; bounce, pages and duration cover that whole session. Web Vitals are 75th percentiles, shown but not tested.</p>
        </div>
      </div>
    </Card>
  );
}

function Charts({ r }: { r: ExperimentResults }) {
  const [mode, setMode] = useState<'rate' | 'users'>('rate');
  const times = r.series.map((s) => Date.parse(s.day + 'T00:00:00Z'));
  const cum = r.variants.map(() => ({ u: 0, c: 0 }));
  const rate = r.variants.map(() => [] as Array<number | null>);
  for (const s of r.series) r.variants.forEach((v, i) => { const x = s.variants[v.key]; cum[i].u += x?.users ?? 0; cum[i].c += x?.converted ?? 0; rate[i].push(cum[i].u ? cum[i].c / cum[i].u : null); });
  if (times.length < 2) return null;
  return (
    <Card>
      <CardHeader title={mode === 'rate' ? 'Conversion rate so far' : 'New users per day'} sub={mode === 'rate' ? 'Primary goal, cumulative: the lines settle as users add up' : 'Users seeing the experiment for the first time'}
        right={<Segmented value={mode} onChange={setMode} options={[{ value: 'rate', label: 'Conversion' }, { value: 'users', label: 'Users' }]} />} />
      <div className="px-3 pb-3">
        {mode === 'rate'
          ? <TimeChart mode="line" height={240} zoom={false} times={times} format={(n) => pct(n, 2)} axisFormat={(n) => pct(n, 1)}
              series={r.variants.map((v, i) => ({ key: v.key, label: variantName(v, i), color: VARIANT_COLORS[i], values: rate[i] }))} />
          : <TimeChart mode="bars" height={240} zoom={false} bucketMs={86400e3} times={times}
              series={r.variants.map((v, i) => ({ key: v.key, label: variantName(v, i), color: VARIANT_COLORS[i], values: r.series.map((s) => s.variants[v.key]?.users ?? 0) }))} />}
      </div>
    </Card>
  );
}

function Breakdown({ r }: { r: ExperimentResults }) {
  const [dim, setDim] = useState<'device' | 'browser' | 'country'>('device');
  const rows = r.breakdown.find((b) => b.dimension === dim)?.rows ?? [];
  const label = { device: 'Device', browser: 'Browser', country: 'Country' }[dim];
  return (
    <Card>
      <CardHeader title="By segment" sub="Primary goal’s conversion rate. Small segments swing a lot: use them to explain, not to decide."
        right={<Segmented value={dim} onChange={setDim} options={[{ value: 'device', label: 'Device' }, { value: 'browser', label: 'Browser' }, { value: 'country', label: 'Country' }]} />} />
      <div className="overflow-x-auto px-4 pb-3">
        <table className="w-full min-w-[480px] text-[12.5px]">
          <thead><tr className="text-left text-[11.5px] text-faint"><th className="py-1.5 font-medium">{label}</th>{r.variants.map((v, i) => <th key={v.key} className="py-1.5 text-right font-medium"><span className="inline-flex items-center gap-1.5"><Swatch i={i} />{variantName(v, i)}</span></th>)}</tr></thead>
          <tbody>
            {rows.map((row) => {
              const c0 = row.variants[r.variants[0].key];
              const r0 = c0 && c0.users ? c0.converted / c0.users : null;
              return (
                <tr key={row.key} className="border-t border-line/60">
                  <td className="py-1.5">{row.key}</td>
                  {r.variants.map((v, i) => {
                    const x = row.variants[v.key];
                    const rate = x && x.users ? x.converted / x.users : null;
                    const up = i && rate != null && r0 ? rate / r0 - 1 : null;
                    return <td key={v.key} className="py-1.5 text-right tnum">{pct(rate, 1)}<span className="ml-1 text-[11px] text-faint">{fmtNum(x?.users ?? 0)}</span>{up != null && <span className="ml-1.5 text-[11.5px] text-muted">{signed(up, 0)}</span>}</td>;
                  })}
                </tr>
              );
            })}
            {!rows.length && <tr><td colSpan={r.variants.length + 1} className="py-4 text-center text-faint">No users yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Recordings({ r }: { r: ExperimentResults }) {
  const { project } = useProject(); const route = useRoute();
  if (!Object.values(r.recordings).some((x) => x.length)) return null;
  return (
    <Card>
      <CardHeader title="Watch sessions" sub="Recorded sessions of users in each variant, newest first" />
      <div className="grid gap-4 px-4 pb-4 sm:grid-cols-2 xl:grid-cols-5">
        {r.variants.map((v, i) => (
          <div key={v.key}>
            <div className="mb-1.5 flex items-center gap-1.5 text-[12.5px] font-medium"><Swatch i={i} />{variantName(v, i)}</div>
            {(r.recordings[v.key] ?? []).length ? (
              <ul className="space-y-1">{r.recordings[v.key].map((sid) => (
                <li key={sid}><a className="inline-flex items-center gap-1.5 font-mono text-[12px] text-accent hover:underline" href={'#' + pageHref(project.id, `recordings/${encodeURIComponent(sid)}`, route.params)}><MonitorPlay size={13} />{sid.slice(0, 12)}</a></li>
              ))}</ul>
            ) : <p className="text-[12px] text-faint">None recorded</p>}
          </div>
        ))}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- what it says

function Summary({ f, r, onShip }: { f: Flag; r: ExperimentResults; onShip: (variant: string) => void }) {
  const { project } = useProject(); const route = useRoute();
  const m = r.primary;
  const days = Math.max(0, Math.floor((Date.parse(r.to) - Date.parse(r.from)) / 86400e3));
  const minUsers = Math.min(...r.variants.map((v) => v.users));
  const li = r.variants.findIndex((v) => v.key === r.leader);
  const lead = m && li >= 0 ? m.variants[li] : null;
  const leadName = li >= 0 ? variantName(r.variants[li], li) : '';
  let title: ReactNode, body: ReactNode, tone = '';
  if (!m) {
    title = 'No primary goal';
    body = <>Pick the goal the test is decided on. <a className="font-medium text-accent hover:underline" href={'#' + pageHref(project.id, `experiments/${f.id}/edit`, route.params)}>Edit the experiment</a></>;
  } else if (r.status === 'no_data') {
    title = f.status === 'draft' ? 'Not started' : 'Nobody has seen it yet';
    body = f.status === 'draft' ? 'It’s a draft: start it to split visitors on your site. Until then, preview the variants with Edit on site.'
      : 'Users count once they open one of its pages while an element it changes is there. Check the pages and selectors with Edit on site.';
  } else if (r.status === 'too_early') {
    title = 'Too early to call';
    body = <>The smallest variant has {fmtNum(minUsers)} users{minUsers < 100 ? ' of at least 100' : ''}{days < 7 ? `, after ${days} of at least 7 days` : ''}. Early numbers swing a lot{lead && li > 0 ? `: ${leadName} is ${signed(lead.uplift)} for now` : ''}.</>;
  } else if (r.status === 'winner' && lead) {
    tone = 'border-good/40 bg-good/[.06]';
    title = `${leadName} wins on ${m.name.toLowerCase()}`;
    body = <>{signed(lead.uplift)} conversion (95% interval {signed(lead.upliftLow)} to {signed(lead.upliftHigh)}), p = {fmtP(lead.pValue)}, a {pct(lead.chanceToBeat, 0)} chance it beats the control.{r.guardrails.some((g) => g.variants[li] && verdict(g, g.variants[li]) === 'worse') && ' Check the guardrails below first: one got worse.'}</>;
  } else if (r.status === 'loser') {
    tone = 'border-bad/30 bg-bad/[.05]';
    title = `The control does better than every variant`;
    body = <>On {m.name.toLowerCase()}, each variant converts less than the control at p &lt; 0.05. Keep your site as it is.</>;
  } else {
    title = 'No clear difference yet';
    body = <>{lead && li > 0 ? <>{leadName} is ahead ({signed(lead.uplift)}, p = {fmtP(lead.pValue)}), but not by enough to be sure. </> : 'The control is ahead, but not by enough to be sure. '}
      {r.sampleSize.daysLeft != null && r.sampleSize.daysLeft > 0 ? <>About {fmtNum(r.sampleSize.daysLeft)} more day{r.sampleSize.daysLeft === 1 ? '' : 's'} to see a {pct(r.sampleSize.mde, 0)} change.</> : r.sampleSize.daysLeft === 0 ? `It has enough users to see a ${pct(r.sampleSize.mde, 0)} change: the difference is likely smaller than that.` : ''}</>;
  }
  const canShip = f.status !== 'completed' && (r.status === 'winner' || r.status === 'loser');
  return (
    <Card className={cn('flex flex-wrap items-center gap-4 p-4 sm:p-5', tone)}>
      <div className="flex-fill">
        <div className="text-[15px] font-semibold">{title}</div>
        <p className="mt-1 text-[13px] text-muted">{body}</p>
      </div>
      {canShip && <Button variant="primary" onClick={() => onShip(r.status === 'winner' && r.leader ? r.leader : r.variants[0].key)}><Rocket size={14} />Ship {r.status === 'winner' ? leadName : 'the control'}</Button>}
    </Card>
  );
}

function ShipMenu({ f, onShip }: { f: Flag; onShip: (variant: string) => void }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <span ref={anchor} className="inline-flex"><Button onClick={() => setOpen(true)}><Rocket size={14} />End and ship…</Button></span>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={320}>
        <div className="p-2">
          <p className="px-2 pb-2 pt-1 text-[12.5px] text-muted">End the test and show one variant to its whole audience. Results stay here.</p>
          {f.variants.map((v, i) => (
            <button key={v.key} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-[var(--hl)] cursor-pointer" onClick={() => { setOpen(false); onShip(v.key); }}>
              <Swatch i={i} /><span className="min-w-0 flex-1 truncate">{variantName(v, i)}</span><span className="text-[11.5px] text-faint">{v.changes.length} change{v.changes.length === 1 ? '' : 's'}</span>
            </button>
          ))}
        </div>
      </Popover>
    </>
  );
}

// ---------------------------------------------------------------- the page

export function ExperimentResultsPage({ id }: { id: string }) {
  const { project } = useProject(); const route = useRoute();
  const flag = useFlag(project.id, id);
  const [mde, setMde] = useState(0.1);
  const results = useExperimentResults(project.id, id, mde);
  const save = useSaveFlag(project.id);
  const del = useDeleteFlag(project.id);
  const ship = useShipExperiment(project.id);
  const toast = useToast();

  if (flag.isError) return <ErrorState error={flag.error} retry={() => flag.refetch()} />;
  const f = flag.data;
  if (!f) return <div className="space-y-4"><Skeleton className="h-10 w-80" /><Skeleton className="h-24" /><div className="grid gap-4 md:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24" />)}</div><Skeleton className="h-64" /></div>;
  const r = results.data;
  const doShip = (variant: string) => {
    const i = f.variants.findIndex((v) => v.key === variant);
    const name = variantName(f.variants[i], i);
    if (!confirm(`End “${f.name}” and show ${name} to everyone in its audience?${i === 0 ? ' The control has no changes, so your site stays as it is.' : ''}`)) return;
    ship.mutate({ id, variant }, {
      onSuccess: () => toast({ title: `${name} shipped`, body: i === 0 ? 'The experiment has ended.' : 'Everyone in the audience gets it within a minute. Put it in your site’s code when you can, then delete the experiment.', tone: 'good' }),
      onError: (e) => toast({ title: 'Could not ship it', body: (e as Error).message, tone: 'bad' }),
    });
  };
  const days = r ? Math.max(0, (Date.parse(r.to) - Date.parse(r.from)) / 86400e3) : 0;
  const total = r ? r.variants.reduce((a, v) => a + v.users, 0) : 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-3">
        <button onClick={() => navigate(pageHref(project.id, 'experiments', route.params))} className="mt-0.5 rounded-lg p-1.5 text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer" title="All experiments"><ArrowLeft size={17} /></button>
        <div className="flex-fill">
          <h2 className="truncate text-[17px] font-semibold tracking-tight">{f.name}</h2>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-muted">
            <FlagStatusText s={f.status} label={experimentStatus(f)} /><span className="font-mono">{f.key}</span><span>{splitText(f)} on {pagesText(f.pages)}</span>
            {f.audience.conditions.length > 0 && <span>{describeConditions(f.audience.conditions)}</span>}
            {f.audience.traffic < 100 && <span>{f.audience.traffic}% of traffic</span>}
          </div>
          {f.description && <p className="mt-1.5 max-w-3xl text-[12.5px] text-muted">{f.description}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {f.status === 'active' && <Button onClick={() => save.mutate({ id, input: { status: 'paused' } })}><Pause size={14} />Pause</Button>}
          {(f.status === 'draft' || f.status === 'paused') && <Button onClick={() => {
            if (!f.goals.primary) { toast({ title: 'Pick a primary goal first', body: 'It’s what the test is decided on.', tone: 'bad' }); return; }
            save.mutate({ id, input: { status: 'active' } }, { onSuccess: () => toast({ title: 'Experiment running', body: 'Visitors get a variant within a minute.', tone: 'good' }) });
          }}><Play size={14} />{f.status === 'draft' ? 'Start' : 'Resume'}</Button>}
          {f.status !== 'completed' && <ShipMenu f={f} onShip={doShip} />}
          <EditOnSite flag={f} />
          <Button onClick={() => navigate(pageHref(project.id, `experiments/${id}/edit`, route.params))}><Pencil size={14} />Edit</Button>
          <button onClick={() => { if (confirm(`Delete experiment “${f.name}”? Its results go with it, and your site goes back to how it is without it.`)) { del.mutate(id); navigate(pageHref(project.id, 'experiments', route.params)); } }}
            className="rounded-lg p-2 text-muted hover:bg-bad/15 hover:text-bad cursor-pointer" title="Delete"><Trash2 size={15} /></button>
        </div>
      </div>

      {results.isError ? <ErrorState error={results.error} retry={() => results.refetch()} /> : !r ? (
        <><Skeleton className="h-24" /><div className="grid gap-4 md:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24" />)}</div><Skeleton className="h-64" /></>
      ) : (
        <>
          <Summary f={f} r={r} onShip={doShip} />
          {r.srm.mismatch && (
            <div className="flex items-start gap-2 rounded-lg bg-warn/10 px-3 py-2 text-[12.5px] text-warn"><AlertTriangle size={15} className="mt-0.5 shrink-0" />
              <span>Sample ratio mismatch: the users per variant don’t fit the {splitText(f)} split (p = {fmtP(r.srm.pValue)}). Something counts one variant more than the other, e.g. a variant that redirects or removes the element the exposure waits for, or a split changed mid-test. Don’t trust the results until it’s fixed.</span></div>
          )}
          {r.clamped && <p className="text-[12px] text-warn">It started before the oldest raw data the project keeps, so the earliest users aren’t in these numbers.</p>}

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4 [&>*]:min-w-0">
            <Stat label="Users in the test" value={fmtNum(total)} sub={r.excludedUsers ? `${fmtNum(r.excludedUsers)} left out: seen in more than one variant` : `${r.variants.map((v) => fmtNum(v.users)).join(' / ')}`} />
            <Stat label="Running for" value={`${Math.floor(days)} day${Math.floor(days) === 1 ? '' : 's'}`} sub={f.startedAt ? `since ${fmtDateTime(f.startedAt)}` : 'Not started'} />
            <Stat label={r.primary ? `${r.primary.name}, control` : 'Primary goal'} value={r.primary ? fmtValue(r.primary, r.primary.variants[0].value) : '–'} sub="conversion rate" />
            <Card className="p-4">
              <div className="flex items-center justify-between gap-2"><span className="text-[12px] font-medium text-muted">Users needed per variant</span>
                <select className="field !w-auto !py-0.5 text-[12px]" aria-label="Smallest change to detect" value={mde} onChange={(e) => setMde(Number(e.target.value))}>
                  {[0.05, 0.1, 0.2, 0.3].map((x) => <option key={x} value={x}>for a {x * 100}% change</option>)}
                </select></div>
              <div className="mt-1 tnum text-[22px] font-semibold tracking-tight">{r.sampleSize.perVariant ? fmtNum(r.sampleSize.perVariant) : '–'}</div>
              <div className="text-[11.5px] text-faint">{r.sampleSize.perVariant == null ? 'Needs conversions in the control first'
                : r.sampleSize.daysLeft === 0 ? 'Reached' : r.sampleSize.daysLeft != null ? `about ${fmtNum(r.sampleSize.daysLeft)} more days at this pace` : 'Two-sided 5%, 80% power'}</div>
            </Card>
          </div>

          {r.primary && (
            <Card>
              <CardHeader title={`Primary goal: ${r.primary.name}`} sub="Since it started, not the page’s time range. Refreshed every minute." />
              <GoalTable m={r.primary} r={r} conversions />
            </Card>
          )}
          <Charts r={r} />
          {(r.secondary.length > 0 || r.value) && (
            <Card>
              <CardHeader title="Other goals" sub="Shown to explain the primary result. With several goals, one will look significant by chance now and then." />
              {r.secondary.map((m) => <div key={m.id}><div className="px-4 pt-3 text-[12.5px] font-medium">{m.name}</div><GoalTable m={m} r={r} /></div>)}
              {r.value && <div><div className="px-4 pt-3 text-[12.5px] font-medium">{r.value.name}</div><GoalTable m={r.value} r={r} /></div>}
            </Card>
          )}
          <Guardrails r={r} />
          <Breakdown r={r} />
          <Recordings r={r} />
          {f.rules.length > 0 && <p className="text-[12px] text-faint">Visitors matching an assignment ({f.rules.map((x) => `${describeConditions(x.conditions)} → ${x.variant}`).join('; ')}) get their variant without the random split, and count in the results.</p>}
        </>
      )}
    </div>
  );
}
