import { useMemo, useState } from 'react';
import type { CostCategory, CostsResponse, IngestionPaths, SignalCounts } from '../api/contract';
import { ApiError } from '../api/client';
import { useCosts } from '../api/hooks';
import { BarList } from '../charts/BarList';
import { TimeChart } from '../charts/TimeChart';
import { fmtNum, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { Card, CardHeader, EmptyState, ErrorState, Segmented, Skeleton } from '../ui/kit';
import { BudgetsCard, CostDisclaimer } from './Budgets';

const bytes = (n: number | null) => {
  if (n === null) return 'not available';
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  return `${Math.round(n / 1e3)} kB`;
};

const CATEGORY: Record<CostCategory, { label: string; color: string; about: string }> = {
  storage: { label: 'Storage', color: 'var(--s1)', about: 'Keeping events, recordings and logs: S3, the database and log storage.' },
  ingestion: { label: 'Ingestion', color: 'var(--s3)', about: 'Taking events in and writing them: the intake API, queues and writers.' },
  querying: { label: 'Querying', color: 'var(--s2)', about: 'Reading them back: the dashboard, MCP, widgets, kiosks and the live view.' },
  other: { label: 'Other', color: 'var(--faint)', about: 'Background jobs, uptime checks, notifications, sign-in and logging.' },
};

const SIGNALS: Array<{ key: keyof SignalCounts; label: string; plural: string }> = [
  { key: 'events', label: 'Events', plural: 'events' },
  { key: 'recordings', label: 'Recordings', plural: 'recordings' },
  { key: 'spans', label: 'Spans', plural: 'spans' },
  { key: 'logs', label: 'Log records', plural: 'log records' },
  { key: 'metricPoints', label: 'Metric points', plural: 'metric points' },
];
const allOf = (c: SignalCounts) => c.events + (c.recordings ?? 0) + c.spans + c.logs + c.metricPoints;
const listed = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? '');

type MonthKey = 'this' | 'last';
/** One month of the report: this month so far, or the whole of last month. */
interface View {
  key: MonthKey;
  name: string; // "this month", "November"
  total: number;
  categories: CostsResponse['categories'];
  services: CostsResponse['services'];
  ingestionPaths?: IngestionPaths;
  signals: SignalCounts;
  projectSignals?: SignalCounts;
  projectEvents?: number;
  projectShare?: number;
  daily: CostsResponse['daily'];
}

const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });

function viewOf(d: CostsResponse, key: MonthKey): View {
  const prev = d.previousMonth;
  if (key === 'last' && prev) {
    return {
      key, name: monthName(prev.month), total: prev.total, categories: prev.categories, services: prev.services, ingestionPaths: prev.ingestionPaths,
      signals: prev.signals, projectSignals: prev.projectSignals, projectEvents: prev.projectSignals?.events, projectShare: prev.projectShare,
      daily: d.daily.filter((x) => x.day.startsWith(prev.month)),
    };
  }
  // the daily series reaches back to the 1st of last month; this month's chart shows the last 30 days
  const since = new Date(Date.parse(d.fetchedAt) - 30 * 86_400_000).toISOString().slice(0, 10);
  return {
    key: 'this', name: 'this month', total: d.monthToDate, categories: d.categories, services: d.services, ingestionPaths: d.ingestionPaths,
    signals: d.usage.signalsThisMonth ?? { events: d.usage.eventsThisMonth, recordings: 0, spans: 0, logs: 0, metricPoints: 0 },
    projectSignals: d.usage.projectSignalsThisMonth, projectEvents: d.usage.projectEventsThisMonth, projectShare: d.usage.projectShare,
    daily: d.daily.filter((x) => x.day >= since),
  };
}

/** What came in, and the kinds to show: browser events always, the others once any came in. */
function takenIn(v: View) {
  const month = v.signals;
  const kinds = SIGNALS.filter((s) => s.key === 'events' || (month[s.key] ?? 0) > 0 || v.daily.some((x) => (x.signals?.[s.key] ?? 0) > 0));
  return { month, kinds, total: allOf(month), rates: rates(v.ingestionPaths, month) };
}

/**
 * What taking in a million browser events, a thousand recorded sessions and a million OpenTelemetry items (spans,
 * log records and metric points together) cost. Each has its own rate, since recordings are far bigger than events
 * and OpenTelemetry takes other functions and queues; null: nothing to divide.
 */
function rates(ingestion: IngestionPaths | undefined, c: SignalCounts | undefined) {
  const otel = c ? c.spans + c.logs + c.metricPoints : 0;
  const per = (cost: number | undefined, n: number | undefined, unit: number) => (cost && cost > 0 && n && n > 0 ? (cost / n) * unit : null);
  return {
    events: per(ingestion?.events, c?.events, 1e6),
    recordings: per(ingestion?.recordings, c?.recordings, 1e3),
    otel: per(ingestion?.otel, otel, 1e6),
  };
}

/** "$0.21 per million events, $1.40 per thousand recordings and $0.08 per million OpenTelemetry items", or null. */
function ratesText(r: ReturnType<typeof rates>, money: (n: number) => string, otelLabel = 'OpenTelemetry items') {
  const parts = [
    r.events !== null && `${money(r.events)} per million events`,
    r.recordings !== null && `${money(r.recordings)} per thousand recordings`,
    r.otel !== null && `${money(r.otel)} per million ${otelLabel}`,
  ].filter((x): x is string => !!x);
  return parts.length ? listed(parts) : null;
}

const subOf = (v: View) => (v.key === 'this' ? 'This month' : v.name);

/** Shorter AWS service names for the per-category lists. */
const shortService = (s: string) => s.replace(/^(Amazon|AWS)\s*/, '').replace('Simple Storage Service', 'S3').replace('Simple Queue Service', 'SQS');

function Categories({ d, v, money }: { d: CostsResponse; v: View; money: (n: number) => string }) {
  const total = v.categories.reduce((a, c) => a + c.amount, 0);
  const perMillion = ratesText(takenIn(v).rates, money, 'OTel items');
  const stored = (d.usage.dataBucketBytes ?? 0) + (d.usage.dsqlStorageBytes ?? 0);
  const unit = (c: CostsResponse['categories'][number]) => {
    if (c.category === 'ingestion' && perMillion) return <>About {perMillion}</>;
    if (c.category === 'storage' && stored > 0) return <>For {bytes(stored)} stored{v.key === 'last' ? ' now' : ''}</>;
    return null;
  };
  return (
    <Card>
      <CardHeader title="Storage, ingestion and querying" sub={subOf(v)} />
      <div className="grid gap-x-6 gap-y-5 px-4 pb-4 pt-1 sm:grid-cols-2 xl:grid-cols-4">
        {v.categories.map((c) => {
          const meta = CATEGORY[c.category];
          return (
            <div key={c.category} className="min-w-0">
              <div className="flex items-center gap-2 text-[12.5px] font-medium">
                <span className="h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ background: meta.color }} />
                {meta.label}
              </div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="tnum text-[20px] font-semibold leading-none">{money(c.amount)}</span>
                {total > 0 && <span className="tnum text-[12px] text-muted">{Math.round((c.amount / total) * 100)}%</span>}
              </div>
              {/* a blank line keeps the service lists level when the columns sit side by side */}
              <p className={`mt-1.5 text-[12px] text-muted ${unit(c) ? '' : 'hidden sm:block'}`}>{unit(c) ?? '\u00a0'}</p>
              <p className="mt-1 text-[11.5px] leading-snug text-faint">{meta.about}</p>
              {c.services.length > 0 && (
                <dl className="mt-2.5 space-y-1 text-[12px]">
                  {c.services.slice(0, 4).map((s) => (
                    <div key={s.service} className="flex justify-between gap-3"><dt className="truncate text-muted">{shortService(s.service)}</dt><dd className="tnum">{money(s.amount)}</dd></div>
                  ))}
                </dl>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

const SOURCE = {
  web: { label: 'Web traffic', color: 'var(--s4)', about: 'Browser events and session recordings from the WGO script.' },
  otel: { label: 'OpenTelemetry', color: 'var(--s7)', about: 'Spans, log records and metric points from your services.' },
  rest: { label: 'Not split', color: 'var(--faint)', about: 'Surveys, source maps and intake costs WGO cannot assign to either.' },
} as const;

/**
 * The ingestion cost split by where the data came from: web traffic (browser events and recordings) or OpenTelemetry
 * (spans, logs and metric points). Storage and querying serve both and are not divided, so the card says so.
 */
function Sources({ v, money, projectName }: { v: View; money: (n: number) => string; projectName: string }) {
  const p = v.ingestionPaths;
  if (!p) return null;
  const c = v.signals;
  const web = p.events + p.recordings;
  const otel = p.otel;
  const ingestion = v.categories.find((x) => x.category === 'ingestion')?.amount ?? web + otel;
  const rest = Math.max(0, ingestion - web - otel);
  if (web + otel <= 0) return null;
  const whole = web + otel + rest;
  const pct = (n: number) => (whole > 0 ? Math.round((n / whole) * 100) : 0);
  const r = rates(p, c);
  const otelCount = c.spans + c.logs + c.metricPoints;

  // the project's part of each source: its share of each kind, times what taking that kind in cost
  const ps = v.projectSignals;
  const share = (a: number, b: number) => (b > 0 ? a / b : 0);
  const projectWeb = ps ? p.events * share(ps.events, c.events) + p.recordings * share(ps.recordings ?? 0, c.recordings ?? 0) : null;
  const projectOtel = ps ? p.otel * share(ps.spans + ps.logs + ps.metricPoints, otelCount) : null;

  const shown = (['web', 'otel', 'rest'] as const).filter((k) => k !== 'rest' || rest >= whole * 0.005);
  const amount = { web, otel, rest };
  const detail = {
    web: {
      took: listed([`${fmtNum(c.events)} events`, ...((c.recordings ?? 0) > 0 ? [`${fmtNum(c.recordings)} recordings`] : [])]),
      rate: listed([r.events !== null && `${money(r.events)} per million events`, r.recordings !== null && `${money(r.recordings)} per thousand recordings`].filter((x): x is string => !!x)),
      project: projectWeb,
    },
    otel: {
      took: otelCount > 0
        ? listed([[c.spans, 'spans'], [c.logs, 'log records'], [c.metricPoints, 'metric points']].filter(([n]) => (n as number) > 0).map(([n, l]) => `${fmtNum(n as number)} ${l}`))
        : 'Nothing came in',
      rate: r.otel !== null ? `${money(r.otel)} per million items` : '',
      project: projectOtel,
    },
    rest: { took: '', rate: '', project: null },
  };
  const others = v.categories.filter((x) => x.category === 'storage' || x.category === 'querying');

  return (
    <Card>
      <CardHeader title="Web traffic and OpenTelemetry" sub={`Ingestion cost, ${subOf(v).toLowerCase()}`} />
      <div className="px-4 pb-4 pt-1">
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-[var(--hl)]" role="img"
          aria-label={shown.map((k) => `${SOURCE[k].label} ${pct(amount[k])}%`).join(', ')}>
          {shown.map((k) => amount[k] > 0 && (
            <div key={k} className="h-full" style={{ width: `${(amount[k] / whole) * 100}%`, background: SOURCE[k].color }} title={`${SOURCE[k].label}: ${money(amount[k])}`} />
          ))}
        </div>
        <div className={`mt-4 grid gap-x-6 gap-y-5 ${shown.length > 2 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
          {shown.map((k) => {
            const d = detail[k];
            return (
              <div key={k} className="min-w-0">
                <div className="flex items-center gap-2 text-[12.5px] font-medium">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ background: SOURCE[k].color }} />
                  {SOURCE[k].label}
                </div>
                <div className="mt-1.5 flex items-baseline gap-2">
                  <span className="tnum text-[24px] font-semibold leading-none">{money(amount[k])}</span>
                  <span className="tnum text-[12.5px] text-muted">{pct(amount[k])}%</span>
                </div>
                <p className="mt-1 text-[11.5px] leading-snug text-faint">{SOURCE[k].about}</p>
                {d.took && <p className="mt-2 text-[12.5px] text-muted">{d.took}</p>}
                {d.rate && <p className="mt-0.5 text-[12px] text-muted">About {d.rate}</p>}
                {d.project !== null && <p className="mt-1.5 text-[12.5px]"><b>{projectName}</b>: about {money(d.project)}</p>}
              </div>
            );
          })}
        </div>
        {others.length > 0 && (
          <p className="mt-4 text-[12px] text-muted">
            Only taking data in is split by source. {listed(others.map((x, i) => `${i ? CATEGORY[x.category].label.toLowerCase() : CATEGORY[x.category].label} (${money(x.amount)})`))} serve{others.length > 1 ? '' : 's'} both and {others.length > 1 ? 'are' : 'is'} not divided.
          </p>
        )}
      </div>
    </Card>
  );
}

function Setup({ reason }: { reason?: string }) {
  return (
    <Card className="p-5">
      <h2 className="text-[15px] font-semibold">Turn on cost reporting</h2>
      <p className="mt-1 text-[13px] text-muted">WGO reads what this install costs from AWS Cost Explorer. It needs one setting in your AWS account, once:</p>
      <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-[13px]">
        <li>In the AWS Billing console, open <b>Cost allocation tags</b>.</li>
        <li>Find <code className="font-mono text-[12px]">aws:cloudformation:stack-name</code> under <b>AWS-generated tags</b> and activate it.</li>
        <li>Costs show up here about a day later.</li>
      </ol>
      <p className="mt-4 text-[12.5px] text-muted">Cost Explorer charges $0.01 per request. WGO asks at most twice a day and keeps the answer in between.</p>
      {reason && <p className="mt-3 text-[11.5px] text-faint">Last answer from AWS: {reason}</p>}
    </Card>
  );
}

function Report({ d }: { d: CostsResponse }) {
  const { project } = useProject();
  const [monthKey, setMonthKey] = useState<MonthKey>('this');
  const v = useMemo(() => viewOf(d, monthKey), [d, monthKey]);
  const money = useMemo(() => {
    const f = new Intl.NumberFormat('en-US', { style: 'currency', currency: d.currency });
    const small = new Intl.NumberFormat('en-US', { style: 'currency', currency: d.currency, minimumFractionDigits: 2, maximumFractionDigits: 3 });
    return (n: number) => (Math.abs(n) < 0.1 && n !== 0 ? small.format(n) : f.format(n));
  }, [d.currency]);
  const { month, kinds, total, rates: monthRates } = takenIn(v);
  const perMillion = ratesText(monthRates, money);
  const projectTaken = v.projectSignals ? allOf(v.projectSignals) : v.projectEvents;
  const share = v.projectShare ?? (projectTaken !== undefined && total > 0 ? projectTaken / total : null);
  // "12% of the events, 40% of the recordings and 90% of the OpenTelemetry items" (the share of the cost weighs them by what taking each in cost)
  const projectParts = (() => {
    const p = v.projectSignals;
    if (!p) return null;
    const otel = (c: SignalCounts) => c.spans + c.logs + c.metricPoints;
    const pct = (a: number, b: number) => `${Math.round((a / b) * 100)}%`;
    return listed([
      month.events > 0 && `${pct(p.events, month.events)} of the events`,
      (month.recordings ?? 0) > 0 && `${pct(p.recordings ?? 0, month.recordings)} of the recordings`,
      otel(month) > 0 && `${pct(otel(p), otel(month))} of the OpenTelemetry items`,
    ].filter((x): x is string => !!x)) || null;
  })();
  const days = v.daily;
  const chart = useMemo(() => ({
    times: days.map((x) => Date.parse(x.day + 'T12:00:00Z')),
    series: days.every((x) => x.byCategory)
      ? (Object.keys(CATEGORY) as CostCategory[]).map((c) => ({ key: c, label: CATEGORY[c].label, color: CATEGORY[c].color, values: days.map((x) => x.byCategory[c]) }))
      : [{ key: 'cost', label: 'Cost', color: 'var(--s1)', values: days.map((x) => x.amount) }],
  }), [days]);
  // what came in each day, and what taking a million of each kind in cost that day
  const dayRows = (i: number) => {
    const c = days[i]?.signals;
    if (!c) return [];
    const r = rates(days[i].ingestion, c);
    const fmt = (n: number | null) => (n === null ? '–' : money(n));
    return [
      ...kinds.map((k) => ({ label: k.label, value: fmtNum(c[k.key]) })),
      ...(days[i].ingestion ? [
        { label: 'Ingestion, web traffic', value: money(days[i].ingestion!.events + days[i].ingestion!.recordings) },
        { label: 'Ingestion, OpenTelemetry', value: money(days[i].ingestion!.otel) },
        { label: 'Ingestion per million events', value: fmt(r.events) },
        ...(kinds.some((k) => k.key === 'recordings') ? [{ label: 'Ingestion per thousand recordings', value: fmt(r.recordings) }] : []),
        ...(kinds.some((k) => k.key !== 'events' && k.key !== 'recordings') ? [{ label: 'Ingestion per million OTel items', value: fmt(r.otel) }] : []),
      ] : []),
    ];
  };

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="text-[20px] font-semibold leading-snug">
            WGO cost {money(v.total)} {v.key === 'this' ? 'so far this month' : `in ${v.name}`}{total > 0 ? <> for {fmtNum(total)} {kinds.length > 1 ? 'items taken in' : 'events'}</> : null}
          </h2>
          {d.previousMonth && (
            <Segmented value={monthKey} onChange={setMonthKey} options={[{ value: 'this', label: 'This month' }, { value: 'last', label: monthName(d.previousMonth.month) }]} />
          )}
        </div>
        <p className="mt-1 text-[13px] text-muted">
          {kinds.length > 1 && total > 0 ? <>That is {listed(kinds.map((k) => `${fmtNum(month[k.key] ?? 0)} ${k.plural}`))}. </> : null}
          {perMillion ? <>Taking {kinds.length > 1 ? 'them' : 'events'} in cost about {perMillion}. </> : null}
          {v.key === 'this' && <>Last month: {money(d.lastMonth)}.{d.forecast !== undefined && <> At this pace the month ends near {money(d.forecast)}.</>}</>}
        </p>
        {share !== null && (
          <p className="mt-3 text-[13px]">
            <b>{project.name}</b> {projectParts ? <>sent about {projectParts}</> : <>is about {Math.round(share * 100)}% of what came in</>}, so about {money(v.total * share)} of the cost.
          </p>
        )}
      </Card>

      <Sources v={v} money={money} projectName={project.name} />

      {v.categories?.length > 0 && <Categories d={d} v={v} money={money} />}

      <Card>
        <CardHeader title="Cost per day" sub={v.key === 'this' ? 'Last 30 days' : v.name} />
        <div className="px-3 pb-3"><TimeChart zoom={false} times={chart.times} series={chart.series} mode="bars" height={kinds.length > 1 ? 290 : 220} format={money} legend={chart.series.length > 1} tipRows={dayRows} /></div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="By AWS service" sub={subOf(v)} />
          <BarList rows={v.services.map((s) => ({ key: s.service, label: s.service, value: s.amount }))} format={money} />
        </Card>
        <Card>
          <CardHeader title="Usage" sub={subOf(v)} />
          <dl className="space-y-2.5 px-4 pb-4 text-[13px]">
            {kinds.map((k) => <div key={k.key} className="flex justify-between gap-4"><dt className="text-muted">{k.label}, whole install</dt><dd className="tnum font-medium">{fmtNum(month[k.key] ?? 0)}</dd></div>)}
            {projectTaken !== undefined && <div className="flex justify-between gap-4"><dt className="text-muted">{kinds.length > 1 ? 'Everything' : 'Events'}, {project.name}</dt><dd className="tnum font-medium">{fmtNum(projectTaken)}</dd></div>}
            <div className="flex justify-between gap-4"><dt className="text-muted">Data bucket size{v.key === 'last' ? ', now' : ''}</dt><dd className="tnum font-medium">{bytes(d.usage.dataBucketBytes)}</dd></div>
            <div className="flex justify-between gap-4"><dt className="text-muted">Database storage{v.key === 'last' ? ', now' : ''}</dt><dd className="tnum font-medium">{bytes(d.usage.dsqlStorageBytes)}</dd></div>
          </dl>
        </Card>
      </div>
      <p className="text-[11.5px] text-faint">
        From AWS Cost Explorer, for the resources of this stack. Updated {relTime(d.fetchedAt)}; WGO asks at most twice a day, since each request costs $0.01. Recent days can still change.
        {' '}Lambda and database compute serve several jobs at once, so WGO divides them by each function's compute time and the database's read and write units.
        {' '}Ingestion is divided between browser data and OpenTelemetry (spans, log records and metric points together) by the compute time of the functions that take each in and the messages on their queues; the shared intake, CloudFront and storage writes by requests. Browser data is divided between events and recordings by the bytes stored of each. Surveys and source maps are in none of them. Those parts are estimates.
      </p>
    </div>
  );
}

export function CostsPage() {
  const { project } = useProject();
  const costs = useCosts(project.id);
  if (costs.isPending) return <div className="space-y-4"><Skeleton className="h-28" /><Skeleton className="h-64" /></div>;
  if (costs.isError) {
    if (costs.error instanceof ApiError && costs.error.status === 403) {
      return <div className="space-y-4"><CostDisclaimer /><EmptyState title="Only admins can see costs">The cost of the install covers every project in it, so WGO shows it only to admins: the emails in the ADMIN_EMAILS deploy setting, or, without it, the owners of the first project. Ask one of them to open this page.</EmptyState></div>;
    }
    return <ErrorState error={costs.error} retry={() => costs.refetch()} />;
  }
  return (
    <div className="space-y-4">
      <CostDisclaimer />
      {costs.data.setup ? <Setup reason={costs.data.reason} /> : <Report d={costs.data} />}
      <BudgetsCard />
    </div>
  );
}
