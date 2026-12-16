import { Play, Plus, Presentation } from 'lucide-react';
import type { Summary } from '../../api/contract';
import { SUMMARY_PRESETS, SUMMARY_RANGES, SUMMARY_SECTIONS } from '../../api/contract';
import { useStartSummaryRun, useSummaries } from '../../api/hooks';
import { cn, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { navigate, pageHref, useRoute } from '../../lib/router';
import { arrow, formatChange, formatValue } from '../../lib/summaries/format';
import { Button, Card, EmptyState, ErrorState, Skeleton, useToast } from '../../ui/kit';
import { trendWords, verdictColor } from './KpiTile';
import { scheduleText } from './schedule';
import { SummaryReportPage } from './SummaryReport';
import { SummaryWizard } from './SummaryWizard';

/** summaries, summaries/new, summaries/{id}[?run=…&download=pptx], summaries/{id}/edit */
export function SummariesRoute({ sub }: { sub: string | null }) {
  const route = useRoute();
  if (!sub) return <SummariesPage />;
  if (sub === 'new') return <SummaryWizard id={null} preset={route.params.get('preset')} />;
  if (route.segments[4] === 'edit') return <SummaryWizard key={sub} id={sub} />;
  return <SummaryReportPage key={sub} id={sub} />;
}

const sectionTitles = (s: Summary) => s.config.sections.map((x) => SUMMARY_SECTIONS.find((d) => d.id === x.id)?.title ?? x.id).join(', ');

function SummaryCard({ s }: { s: Summary }) {
  const { project } = useProject();
  const route = useRoute();
  const toast = useToast();
  const start = useStartSummaryRun(project.id);
  const last = s.lastRun;
  const href = '#' + pageHref(project.id, `summaries/${s.id}`, route.params);
  return (
    <Card hover className="flex h-full flex-col p-4">
      <a href={href} className="block min-w-0">
        <div className="truncate text-[14px] font-semibold">{s.name}</div>
        <div className="mt-1 line-clamp-2 text-[12px] text-muted">{sectionTitles(s)}</div>
        <div className="mt-1 text-[12px] text-faint">{SUMMARY_RANGES.find((r) => r.id === s.config.range)?.label} · {scheduleText(s)}</div>
      </a>
      {last?.headline.length ? (
        <a href={href} className="mt-3 grid grid-cols-3 gap-2 border-t border-line pt-3">
          {last.headline.map((k) => (
            <div key={k.id} className="min-w-0" title={`${k.label}: ${trendWords(k)}`}>
              <div className="truncate text-[11.5px] text-faint">{k.label}</div>
              <div className="text-[14px] font-semibold tnum">{formatValue(k.value, k.unit, k.currency)}</div>
              {k.trend && <div className="text-[11.5px] tnum"><span aria-hidden className={cn('text-[9px]', verdictColor(k.verdict))}>{arrow(k.trend)}</span> {k.trend === 'flat' ? 'No change' : formatChange(k)}</div>}
            </div>))}
        </a>
      ) : null}
      <div className="mt-auto flex items-center justify-between gap-2 pt-3 text-[12px] text-faint">
        <span className="truncate">
          {!last ? 'Not run yet' : last.status === 'running' ? 'Running now…' : last.status === 'failed' ? `Last run failed ${relTime(last.createdAt)}` : `Last run ${relTime(last.createdAt)}`}
        </span>
        <Button size="sm" disabled={start.isPending || last?.status === 'running'}
          onClick={() => start.mutate(s.id, {
            onSuccess: (r) => navigate(pageHref(project.id, `summaries/${s.id}`, route.params, { run: r.id })),
            onError: (e) => toast({ title: 'Could not start the run', body: (e as Error).message, tone: 'bad' }),
          })}><Play size={12} />Run now</Button>
      </div>
    </Card>
  );
}

/** The project's executive summaries. */
export function SummariesPage() {
  const { project } = useProject();
  const route = useRoute();
  const list = useSummaries(project.id);
  const create = (preset?: string) => navigate(pageHref(project.id, 'summaries/new', route.params, preset ? { preset } : {}));

  if (list.isError) return <ErrorState error={list.error} retry={() => list.refetch()} />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[680px] text-[13px] text-muted">
          A one-page view of how {project.name} is doing, for people who don’t open WGO every day: the numbers you pick, each against the period before, with charts and what changed.
          Run one when you need it or on a schedule, and download it as a PowerPoint.
        </p>
        <Button variant="primary" onClick={() => create()}><Plus size={14} />New summary</Button>
      </div>
      {list.isPending ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-[168px]" />)}</div>
      ) : !list.data?.length ? (
        <Card className="p-6">
          <EmptyState icon={<Presentation size={22} />} title="No executive summaries yet" action={<Button variant="primary" onClick={() => create()}><Plus size={14} />Create a summary</Button>}>
            Pick what it covers, from only search and AI visibility to everything WGO measures, and the period it compares.
          </EmptyState>
          <div className="mx-auto mt-5 grid max-w-[760px] gap-2 sm:grid-cols-2">
            {SUMMARY_PRESETS.map((p) => (
              <button key={p.id} onClick={() => create(p.id)} className="cursor-pointer rounded-xl border border-line p-3 text-left transition-colors hover:border-[var(--line-strong)]">
                <div className="text-[13px] font-semibold">{p.label}</div>
                <div className="mt-0.5 text-[12px] text-muted">{p.description}</div>
              </button>))}
          </div>
        </Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{list.data.map((s) => <SummaryCard key={s.id} s={s} />)}</div>
      )}
    </div>
  );
}
