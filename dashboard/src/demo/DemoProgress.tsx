import { useState } from 'react';
import { ChevronDown, FileChartColumn, Loader, Monitor, MonitorPlay, Smartphone, X } from 'lucide-react';
import type { DemoFeedItem, DemoState, DemoVisitorProgress } from '../api/contract';
import { cn, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { pageHref, useRoute } from '../lib/router';
import { Badge, Card } from '../ui/kit';

const LEFT_REASON: Record<string, string> = {
  done: 'Finished', slow: 'Page too slow', blocked: 'Blocked', robots: 'Not allowed by robots.txt',
  'no-links': 'No more links', error: 'Error', deadline: 'Out of time', 'http-error': 'Page error',
};
const reasonText = (r: string | null) => (r ? LEFT_REASON[r] ?? r : 'Left');

/** Why a run produced no data, or null when it did. */
function problem(st: DemoState): string | null {
  if (st.outcome === 'robots') return 'This site’s robots.txt asks automated visitors to stay away, so the demo didn’t visit it.';
  if (st.outcome === 'unreachable') return 'The demo couldn’t reach this site.';
  if (st.outcome === 'invalid-url') return 'This address isn’t a public website, so the demo didn’t visit it.';
  if (st.status === 'failed' || (st.outcome && st.outcome !== 'done')) return 'The demo run failed. Try again in a moment.';
  return null;
}

function feedText(f: DemoFeedItem): string {
  return f.kind === 'page' ? `Viewed ${f.text}` : f.kind === 'interaction' ? `Used ${f.text}` : `Left: ${reasonText(f.text)}`;
}

/** A visitor that left normally is followed by the next one of its kind, while the run lasts. */
const NEXT_REASONS = new Set(['done', 'slow', 'no-links']);
const plural = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`;

function VisitorRow({ v, running }: { v: DemoVisitorProgress; running: boolean }) {
  const Icon = v.device === 'mobile' ? Smartphone : Monitor;
  const between = running && v.state === 'left' && NEXT_REASONS.has(v.reason ?? '');
  return (
    <div className="flex items-center gap-3 px-4 py-2 text-[12.5px]">
      <Icon size={15} className="shrink-0 text-faint" aria-label={v.device} />
      <span className="w-32 shrink-0 truncate font-medium">{v.label}</span>
      <span className="w-28 shrink-0">
        <Badge tone={v.state === 'browsing' ? 'good' : 'neutral'}>{between ? 'Next one coming' : v.state === 'left' ? reasonText(v.reason) : v.state === 'browsing' ? 'Browsing' : 'Waiting'}</Badge>
      </span>
      <span className="w-36 shrink-0 tnum text-muted">{v.visits > 1 ? `${plural(v.visits, 'visit')} · ` : ''}{plural(v.pages, 'page')}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted">{v.state === 'browsing' ? v.path ?? '' : ''}</span>
    </div>
  );
}

/** Progress of the run on the overview: the visitors and what they did last, then a summary when they are done. */
export function DemoProgress({ st }: { st: DemoState }) {
  const { project } = useProject();
  const route = useRoute();
  const [open, setOpen] = useState(true);
  const [dismissed, setDismissed] = useState(false);
  const active = st.status === 'queued' || st.status === 'running';
  const bad = problem(st);

  if (bad) {
    return <Card className="mb-4 px-4 py-3 text-[13px] text-muted" role="status">{bad}</Card>;
  }
  if (st.status === 'done') {
    if (dismissed) return null;
    return (
      <Card className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-[13px]" role="status">
        <span className="min-w-0 flex-1">The visitors are done: {plural(st.visitors.reduce((n, v) => n + v.visits, 0), 'visit')}, {plural(st.pages, 'page')} viewed, {plural(st.interactions, 'interaction')}.</span>
        <a href={'#' + pageHref(project.id, 'report', route.params)} className="inline-flex items-center gap-1.5 font-medium text-accent hover:underline"><FileChartColumn size={14} />See the report</a>
        <a href={'#' + pageHref(project.id, 'recordings', route.params)} className="inline-flex items-center gap-1.5 text-accent hover:underline"><MonitorPlay size={14} />Watch the recordings</a>
        <button onClick={() => setDismissed(true)} aria-label="Dismiss" className="rounded-md p-1 text-faint hover:text-fg cursor-pointer"><X size={14} /></button>
      </Card>
    );
  }
  if (!active) return null;

  const names = new Map(st.visitors.map((v) => [v.id, v.label]));
  const feed = st.feed.slice(-5).reverse();
  return (
    <Card className="mb-4 overflow-hidden" role="status">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-[13px] cursor-pointer">
        <Loader size={14} className="shrink-0 animate-spin text-accent" />
        <span className="min-w-0 flex-1 truncate font-medium">
          {st.status === 'queued'
            ? st.queuePosition ? `Waiting for a free slot: ${st.queuePosition} ${st.queuePosition === 1 ? 'demo' : 'demos'} ahead` : 'Starting the visitors'
            : `Visitors are browsing ${st.host}`}
        </span>
        {st.status === 'running' && <span className="tnum text-[12px] text-muted">{st.pages} pages · {st.interactions} interactions</span>}
        <ChevronDown size={14} className={cn('shrink-0 text-faint transition-transform', open && 'rotate-180')} />
      </button>
      {open && st.status === 'running' && (
        <div className="border-t border-line">
          <div className="divide-y divide-line">{st.visitors.map((v) => <VisitorRow key={v.id} v={v} running />)}</div>
          {feed.length > 0 && (
            <ul className="space-y-1 border-t border-line px-4 py-2.5 text-[12px] text-muted">
              {feed.map((f, i) => (
                <li key={`${f.at}-${i}`} className="flex gap-2">
                  <span className="w-14 shrink-0 text-faint">{relTime(f.at)}</span>
                  <span className="w-28 shrink-0 truncate">{names.get(f.visitor) ?? f.visitor}</span>
                  <span className="min-w-0 flex-1 truncate">{feedText(f)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
