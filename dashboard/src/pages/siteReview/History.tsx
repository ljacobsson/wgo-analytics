import { useState } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleSlash, Loader2, ScanSearch } from 'lucide-react';
import type { SiteReviewSettings, SiteReviewSummary } from '../../api/contract';
import { useSiteReview, useSiteReviews } from '../../api/hooks';
import { fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Card, EmptyState, ErrorState, Skeleton } from '../../ui/kit';
import { RunReviewButton } from './Report';
import { isLive, Markdown, REVIEW_STATUS, TRIGGER, usd } from './shared';

function StatusIcon({ s }: { s: SiteReviewSummary['status'] }) {
  if (isLive(s)) return <Loader2 size={14} className="animate-spin text-accent" aria-label={REVIEW_STATUS[s]} />;
  if (s === 'done') return <CircleCheck size={14} className="text-good" aria-label="Done" />;
  if (s === 'failed') return <CircleAlert size={14} className="text-bad" aria-label="Failed" />;
  return <CircleSlash size={14} className="text-faint" aria-label="Cancelled" />;
}

function Detail({ id }: { id: string }) {
  const { project } = useProject();
  const r = useSiteReview(project.id, id);
  if (r.isError) return <p className="px-4 pb-3 text-[12.5px] text-bad">{(r.error as Error).message}</p>;
  if (!r.data) return <div className="px-4 pb-3"><Skeleton className="h-20" /></div>;
  const d = r.data;
  const steps = d.steps.filter((s) => s.tool !== 'submit_review');
  return (
    <div className="space-y-3 px-4 pb-4 pl-11">
      {d.error && <p className="text-[12.5px] text-bad">{d.error}</p>}
      {d.summary && <Markdown text={d.summary} />}
      <p className="text-[11.5px] text-faint tnum">
        {d.modelId ? <>Model <span className="font-mono">{d.modelId}</span> · </> : null}{fmtNum(d.inputTokens + d.outputTokens)} tokens
        {d.startedAt && d.finishedAt ? ` · took ${Math.max(1, Math.round((Date.parse(d.finishedAt) - Date.parse(d.startedAt)) / 1000))} s` : ''}
      </p>
      {steps.length > 0 ? (
        <ol className="max-h-64 space-y-0.5 overflow-y-auto rounded-lg border border-line p-2 font-mono text-[11px] text-muted">
          {steps.map((s, i) => <li key={i} className={s.error ? 'text-bad' : ''}><span className="text-faint">{s.tool}</span> {s.summary}</li>)}
        </ol>
      ) : <p className="text-[12px] text-faint">No steps were recorded.</p>}
    </div>
  );
}

export function History({ settings }: { settings: SiteReviewSettings }) {
  const { project } = useProject();
  const reviews = useSiteReviews(project.id);
  const [open, setOpen] = useState<string | null>(null);
  if (reviews.isError) return <ErrorState error={reviews.error} retry={() => reviews.refetch()} />;
  const list = reviews.data ?? [];
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <span className="text-[12px] text-faint">Recent reviews of {settings.origin}. Scheduled and manual ones are listed together.</span>
        <span className="ml-auto"><RunReviewButton settings={settings} /></span>
      </div>
      <Card className="overflow-hidden">
        {reviews.isPending ? <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          : !list.length ? <EmptyState icon={<ScanSearch size={22} />} title="No reviews yet">Run one now, or set a schedule on the Setup tab.</EmptyState>
            : (
              <ul className="divide-y divide-line/60">
                {list.map((r) => {
                  const on = open === r.id;
                  return (
                    <li key={r.id}>
                      <button className="flex w-full cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left text-[13px] hover:bg-[var(--hl)]" onClick={() => setOpen(on ? null : r.id)} aria-expanded={on}>
                        {on ? <ChevronDown size={14} className="text-faint" /> : <ChevronRight size={14} className="text-faint" />}
                        <span className="flex w-24 items-center gap-2 font-medium"><StatusIcon s={r.status} />{REVIEW_STATUS[r.status]}</span>
                        <span className="min-w-[8rem] text-muted">{relTime(r.createdAt)}</span>
                        <span className="min-w-[10rem] text-[12px] text-faint">{r.trigger === 'manual' ? `Manual, ${r.requestedBy ?? 'someone'}` : TRIGGER[r.trigger].replace(/^./, (c) => c.toUpperCase())}</span>
                        <span className="ml-auto flex flex-wrap gap-x-4 text-[12px] text-muted tnum">
                          <span>{fmtNum(r.pages)} pages</span>
                          <span><span className="text-fg">{fmtNum(r.found)}</span> new</span>
                          <span>{fmtNum(r.stillOpen)} still open</span>
                          <span>{fmtNum(r.resolved)} resolved</span>
                          <span className="w-14 text-right text-faint">{usd(r.costUsd)}</span>
                        </span>
                      </button>
                      {on && <Detail id={r.id} />}
                    </li>
                  );
                })}
              </ul>
            )}
      </Card>
    </div>
  );
}
