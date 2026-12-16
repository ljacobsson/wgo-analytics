import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Download, Pencil, Play, Printer, Trash2 } from 'lucide-react';
import type { SummaryBarChart, SummaryBullet, SummaryChart, SummaryLineChart, SummaryReport, SummarySection } from '../../api/contract';
import { SUMMARY_RANGES } from '../../api/contract';
import { downloadSummaryDeck, useDeleteSummary, useStartSummaryRun, useSummary, useSummaryRun, useSummaryRuns } from '../../api/hooks';
import { BarList } from '../../charts/BarList';
import { TimeChart } from '../../charts/TimeChart';
import { cn, fmtDateTime, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { navigate, pageHref, useRoute, useSetParams } from '../../lib/router';
import { formatChange, formatValue } from '../../lib/summaries/format';
import { periodLabel } from '../../lib/summaries/window';
import { Button, Card, Dialog, EmptyState, ErrorState, Skeleton, useToast } from '../../ui/kit';
import { BriefView, MatrixView, RadarView } from './CompetitorViews';
import { KpiTile } from './KpiTile';
import { scheduleText } from './schedule';

// ---------------------------------------------------------------- the report

const toneGlyph = (t: SummaryBullet['tone']) => (t === 'good' ? '▲' : t === 'bad' ? '▼' : '•');
const toneColor = (t: SummaryBullet['tone']) => (t === 'good' ? 'text-good' : t === 'bad' ? 'text-bad' : 'text-faint');

function Bullets({ items, size = 'md' }: { items: SummaryBullet[]; size?: 'md' | 'lg' }) {
  return (
    <ul className={cn('space-y-1.5', size === 'lg' ? 'text-[13.5px]' : 'text-[12.5px]')}>
      {items.map((b, i) => (
        <li key={i} className="flex gap-2 leading-snug">
          <span aria-hidden className={cn('mt-[3px] w-3 shrink-0 text-center text-[9px]', toneColor(b.tone))}>{toneGlyph(b.tone)}</span>
          <span>{b.text}<span className="sr-only">{b.tone === 'good' ? ' (good)' : b.tone === 'bad' ? ' (bad)' : ''}</span></span>
        </li>))}
    </ul>
  );
}

function LineChartView({ c, report }: { c: SummaryLineChart; report: SummaryReport }) {
  const times = useMemo(() => c.t.map((t) => Date.parse(t)), [c.t]);
  const series = c.series.map((s, i) => ({
    key: String(i), values: s.values, dash: !!s.previous,
    label: s.previous ? `Previous period (${periodLabel(report.previous, report.tz)})` : `This period (${periodLabel(report.period, report.tz)})`,
    color: s.previous ? 'var(--faint)' : 'var(--s1)',
  })).reverse(); // the previous period first, so this period draws on top
  const fmt = (n: number) => formatValue(n, c.unit, c.currency);
  return <TimeChart times={times} series={series} mode="line" height={200} format={fmt} axisFormat={c.unit === 'percent' || c.unit === 'money' ? fmt : undefined} zoom={false} />;
}

function BarChartView({ c }: { c: SummaryBarChart }) {
  if (!c.rows.length) return <p className="px-4 pb-4 text-[12.5px] text-faint">Nothing in this period.</p>;
  return (
    <BarList format={(n) => formatValue(n, c.unit, c.currency)} rows={c.rows.map((r) => {
      const ch = r.previous == null ? '' : formatChange({ unit: c.unit, change: r.change, delta: r.value - r.previous, trend: r.value === r.previous ? 'flat' : r.value > r.previous ? 'up' : 'down' });
      return {
        key: r.label, label: <span title={r.label}>{r.label}</span>,
        sub: r.previous == null ? undefined : ch === 'new' ? 'new' : ch ? <span title={`Previous period: ${formatValue(r.previous, c.unit, c.currency)}`}>{ch}</span> : undefined,
        value: r.value,
      };
    })} />
  );
}

function ChartCard({ c, report, wide }: { c: SummaryChart; report: SummaryReport; wide: boolean }) {
  return (
    <div className={cn('min-w-0 rounded-xl border border-line break-inside-avoid', wide && 'md:col-span-2')}>
      <div className="px-4 pb-2 pt-3 text-[12.5px] font-medium">{c.title}</div>
      {c.kind === 'line' ? <div className="px-2 pb-2"><LineChartView c={c} report={report} /></div>
        : c.kind === 'bars' ? <BarChartView c={c} />
        : c.kind === 'radar' ? <RadarView c={c} />
        : <MatrixView c={c} />}
    </div>
  );
}

/** In the two-column grid of a section's charts, a matrix takes a row of its own, and so does a chart that would be alone in its row. */
function wideAt(charts: SummaryChart[], i: number): boolean {
  if (charts.length < 2 || charts[i].kind === 'matrix') return true;
  let col = 0;
  for (let j = 0; j < i; j++) col = charts[j].kind === 'matrix' ? 0 : (col + 1) % 2;
  const next = charts[i + 1];
  return col === 0 && (!next || next.kind === 'matrix');
}

function SectionView({ s, report }: { s: SummarySection; report: SummaryReport }) {
  const { project } = useProject();
  const route = useRoute();
  const link = <a href={'#' + pageHref(project.id, s.page, route.params)} className="inline-flex items-center gap-1 text-[12px] text-accent hover:underline print:hidden">View in WGO<ArrowRight size={12} /></a>;
  if (s.status !== 'ok') {
    return (
      <Card className="p-4 break-inside-avoid">
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-[14px] font-semibold">{s.title}</h2>{link}</div>
        <p className="mt-1 text-[12.5px] text-muted">{s.note ?? (s.status === 'no_data' ? 'No data in this period.' : 'This section couldn’t be computed.')}</p>
      </Card>
    );
  }
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[14px] font-semibold">{s.title}</h2>
          {s.note && <p className="mt-0.5 text-[12px] text-faint">{s.note}</p>}
        </div>
        {link}
      </div>
      {s.kpis.length > 0 && (
        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-5">{s.kpis.map((k) => <KpiTile key={k.id} k={k} />)}</div>
      )}
      {(s.charts.length > 0 || s.bullets.length > 0) && (
        <div className={cn('mt-3 grid gap-3', s.bullets.length ? 'lg:grid-cols-[minmax(0,1fr)_280px]' : '')}>
          <div className={cn('grid gap-3', s.charts.length > 1 ? 'md:grid-cols-2' : '')}>{s.charts.map((c, i) => <ChartCard key={c.id} c={c} report={report} wide={wideAt(s.charts, i)} />)}</div>
          {s.bullets.length > 0 && (
            <div className="rounded-xl border border-line p-4 break-inside-avoid">
              <div className="mb-2 text-[12.5px] font-medium">What changed</div>
              <Bullets items={s.bullets} />
            </div>
          )}
        </div>
      )}
      {s.brief && <div className="mt-3"><BriefView b={s.brief} /></div>}
    </Card>
  );
}

/** A report: the highlights and the headline numbers, then each section. The wizard's preview shows the same. */
export function ReportView({ report }: { report: SummaryReport }) {
  const ok = report.sections.filter((s) => s.status === 'ok');
  const headline = ok.flatMap((s) => s.kpis.filter((k) => k.value != null).slice(0, 2)).slice(0, 6);
  return (
    <div className="space-y-4">
      {(report.highlights.length > 0 || headline.length > 0) && (
        <Card className="p-4 break-inside-avoid">
          <h2 className="text-[14px] font-semibold">Highlights</h2>
          <div className={cn('mt-3 grid gap-4', report.highlights.length && headline.length ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]' : '')}>
            {report.highlights.length > 0 && <Bullets items={report.highlights} size="lg" />}
            {headline.length > 0 && <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">{headline.map((k, i) => <KpiTile key={i} k={k} compact />)}</div>}
          </div>
        </Card>
      )}
      {report.sections.map((s) => <SectionView key={s.id} s={s} report={report} />)}
    </div>
  );
}

export const periodText = (r: Pick<SummaryReport, 'period' | 'previous' | 'tz'>) => `${periodLabel(r.period, r.tz)}, compared with ${periodLabel(r.previous, r.tz)}`;
const TRIGGER: Record<string, string> = { manual: 'started by hand', scheduled: 'scheduled', mcp: 'started from MCP' };

// ---------------------------------------------------------------- the page

/** A saved summary: its latest run (or ?run=), the run history, Run now and the slides (PowerPoint or PDF). */
export function SummaryReportPage({ id }: { id: string }) {
  const { project } = useProject();
  const route = useRoute();
  const set = useSetParams();
  const toast = useToast();
  const summary = useSummary(project.id, id);
  const runs = useSummaryRuns(project.id, id);
  const start = useStartSummaryRun(project.id);
  const del = useDeleteSummary(project.id);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [downloading, setDownloading] = useState<'pptx' | 'pdf' | null>(null);
  const wanted = route.params.get('run');
  const runId = wanted ?? runs.data?.find((r) => r.status === 'done')?.id ?? runs.data?.[0]?.id ?? null;
  const run = useSummaryRun(project.id, id, runId);
  // a new run finished: show it in the history
  useEffect(() => { if (run.data?.status !== 'running') void runs.refetch(); }, [run.data?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const download = async (format: 'pptx' | 'pdf') => {
    if (!runId) return;
    setDownloading(format);
    try { await downloadSummaryDeck(project.id, id, runId, format); } catch (e) { toast({ title: format === 'pdf' ? 'Could not make the PDF' : 'Could not make the PowerPoint', body: (e as Error).message, tone: 'bad' }); } finally { setDownloading(null); }
  };
  // the email's download links: ?run=…&download=pptx (or pdf), once the run is there
  useEffect(() => {
    const format = route.params.get('download');
    if ((format !== 'pptx' && format !== 'pdf') || run.data?.status !== 'done') return;
    set({ download: null });
    void download(format);
  }, [run.data?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const runNow = () => start.mutate(id, {
    onSuccess: (r) => set({ run: r.id }),
    onError: (e) => toast({ title: 'Could not start the run', body: (e as Error).message, tone: 'bad' }),
  });

  if (summary.isError) return <ErrorState error={summary.error} retry={() => summary.refetch()} />;
  const s = summary.data;
  const r = run.data;
  const range = s ? SUMMARY_RANGES.find((x) => x.id === s.config.range)?.label : null;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <a href={'#' + pageHref(project.id, 'summaries', route.params)} className="inline-flex items-center gap-1 text-[12px] text-muted hover:text-fg print:hidden"><ArrowLeft size={12} />Executive summaries</a>
          {s ? <h1 className="mt-1 text-[20px] font-semibold tracking-tight">{s.name}</h1> : <Skeleton className="mt-1 h-7 w-64" />}
          <p className="mt-0.5 text-[12.5px] text-muted">
            {project.name}
            {r?.report ? ` · ${periodText(r.report)}` : r ? ` · ${periodLabel(r.period, s?.config.tz ?? 'UTC')}` : range ? ` · ${range}` : ''}
          </p>
          {s && <p className="mt-0.5 text-[12px] text-faint print:hidden">{scheduleText(s)}{s.nextRunAt ? `, next ${fmtDateTime(s.nextRunAt)}` : ''}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          {runs.data && runs.data.length > 0 && (
            <select aria-label="Run" className="field !w-auto max-w-[260px]" value={runId ?? ''} onChange={(e) => set({ run: e.target.value })}>
              {runs.data.map((x) => <option key={x.id} value={x.id}>{fmtDateTime(x.createdAt)}, {TRIGGER[x.trigger] ?? x.trigger}{x.status === 'running' ? ' (running)' : x.status === 'failed' ? ' (failed)' : ''}</option>)}
            </select>
          )}
          <Button onClick={runNow} disabled={start.isPending || r?.status === 'running'}><Play size={13} />Run now</Button>
          <Button variant="primary" onClick={() => download('pptx')} disabled={!!downloading || r?.status !== 'done'}><Download size={13} />{downloading === 'pptx' ? 'Making the PowerPoint…' : 'Download PowerPoint'}</Button>
          <Button onClick={() => download('pdf')} disabled={!!downloading || r?.status !== 'done'}><Download size={13} />{downloading === 'pdf' ? 'Making the PDF…' : 'Download PDF'}</Button>
          <Button variant="ghost" onClick={() => window.print()} disabled={r?.status !== 'done'} title="Print this page"><Printer size={13} /></Button>
          <Button variant="ghost" onClick={() => navigate(pageHref(project.id, `summaries/${id}/edit`, route.params))} title="Edit"><Pencil size={13} /></Button>
          <Button variant="ghost" onClick={() => setConfirmDelete(true)} title="Delete"><Trash2 size={13} /></Button>
        </div>
      </div>

      {runs.isPending || (runId && run.isPending) ? <div className="space-y-3"><Skeleton className="h-40" /><Skeleton className="h-72" /></div>
        : !runId ? (
          <Card className="p-6">
            <EmptyState title="No runs yet" action={<Button variant="primary" onClick={runNow} disabled={start.isPending}><Play size={13} />Run it now</Button>}>
              {s?.schedule === 'off' ? 'This summary only runs when you start it.' : 'The first scheduled run hasn’t happened yet. Run it now to see the report.'}
            </EmptyState>
          </Card>
        ) : run.isError ? <ErrorState error={run.error} retry={() => run.refetch()} />
        : r?.status === 'running' ? (
          <Card className="p-6">
            <p className="text-[13px] font-medium">Computing the report…</p>
            <p className="mt-1 text-[12.5px] text-muted">Started {relTime(r.createdAt)}. It reads each section’s numbers for {periodLabel(r.period, s?.config.tz ?? 'UTC')} and the period before, usually in under a minute.</p>
            <div className="mt-4 space-y-3"><Skeleton className="h-28" /><Skeleton className="h-56" /></div>
          </Card>
        ) : r?.status === 'failed' ? (
          <Card className="p-6">
            <p className="text-[13px] font-medium">This run failed</p>
            <p className="mt-1 text-[12.5px] text-muted">{r.error ?? 'Something went wrong.'} Run it again, or pick an earlier run.</p>
          </Card>
        ) : r?.report ? <ReportView report={r.report} /> : null}

      <Dialog open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete this summary?"
        footer={<><Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button><Button variant="danger" disabled={del.isPending} onClick={() => del.mutate(id, { onSuccess: () => navigate(pageHref(project.id, 'summaries', route.params)) })}>Delete</Button></>}>
        <p className="text-[13px] text-muted">{s?.name} and all its runs are deleted. Triggers for it stop firing.</p>
      </Dialog>
    </div>
  );
}
