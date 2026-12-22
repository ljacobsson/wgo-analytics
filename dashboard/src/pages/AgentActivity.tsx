import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Bot, BotMessageSquare, Bug, CircleAlert, CircleCheck, CircleSlash, ExternalLink, Gauge, GitMerge, GitPullRequest, GitPullRequestClosed, History, Loader2, MessagesSquare,
  ScanSearch, Search, Server, Square,
} from 'lucide-react';
import type { FixRun } from '../api/contract';
import { useAgentActivity, useFeatures } from '../api/hooks';
import { cn, fmtDateTime, fmtNum, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { useRoute, useSetParams } from '../lib/router';
import { useTime } from '../lib/time';
import { Card, EmptyState, ErrorState, Segmented, Skeleton } from '../ui/kit';
import { runHref } from './FixAgent';

/**
 * Everything the GitHub Agent did or is doing in the project, over the time range: each run as a timeline from what
 * started it (an error, a site review or AI search finding, Lighthouse audits), through the agent's work and what it
 * concluded, to the pull request and its review. Filters live in the URL, so a filtered view can be shared.
 */

type Status = 'all' | 'working' | 'open' | 'merged' | 'closed' | 'none';
type Source = 'js' | 'backend' | 'site' | 'ai' | 'lighthouse' | 'session';

const LIVE = (r: FixRun) => r.status === 'queued' || r.status === 'running';
const statusOf = (r: FixRun): Exclude<Status, 'all'> =>
  LIVE(r) ? 'working' : r.prState === 'merged' ? 'merged' : r.prState === 'closed' ? 'closed' : r.prNumber ? 'open' : 'none';
/** Site runs are for site review findings or AI search's (AI visibility) ones; their message says which. */
export const sourceOf = (r: FixRun): Source =>
  r.kind === 'site' ? (/^AI search:|AI visibility/.test(r.message ?? '') ? 'ai' : 'site')
    : r.kind === 'lighthouse' ? 'lighthouse' : r.kind === 'span' || r.kind === 'log' ? 'backend' : r.kind === 'session' ? 'session' : 'js';

const STATUS_LABEL: Record<Status, string> = { all: 'All', working: 'Working', open: 'Open pull request', merged: 'Merged', closed: 'Closed', none: 'No pull request' };
const SOURCE: Record<Source, { label: string; icon: typeof Bug; what: string }> = {
  js: { label: 'JavaScript error', icon: Bug, what: 'the error' },
  backend: { label: 'Backend error', icon: Server, what: 'the error' },
  site: { label: 'Site review findings', icon: ScanSearch, what: 'the findings' },
  ai: { label: 'AI search', icon: BotMessageSquare, what: 'the opportunities' },
  lighthouse: { label: 'Lighthouse audits', icon: Gauge, what: 'the audits' },
  session: { label: 'Development session', icon: MessagesSquare, what: 'the session' },
};
const OUTCOME: Record<string, string> = {
  fixed: 'Proposed a change',
  not_fixable: 'No change: the cause is outside what it may change',
  needs_more_info: 'No change: not enough to go on',
};

const usd = (n: number | null) => (n === null ? null : n < 0.01 ? '< $0.01' : `$${n.toFixed(2)}`);
const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const duration = (a: string, b: string) => {
  const s = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${(s / 3600).toFixed(1)} h` : `${(s / 86400).toFixed(1)} days`;
};
const dayLabel = (iso: string) => {
  const d = new Date(iso), today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86400e3);
  return diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : d.toLocaleDateString('en-GB', { weekday: 'long', month: 'short', day: 'numeric' });
};
const titleOf = (r: FixRun) => r.result?.prTitle ?? r.message?.replace(/^(AI search|Site review): /, '') ?? `Fix for ${r.fingerprint}`;

// ---------------------------------------------------------------- one run's timeline

type Tone = 'done' | 'good' | 'bad' | 'muted' | 'live' | 'pending';
const DOT: Record<Tone, string> = {
  done: 'border-accent bg-accent', good: 'border-good bg-good', bad: 'border-bad bg-bad', muted: 'border-[var(--line-strong)] bg-[var(--line-strong)]',
  live: 'border-accent bg-transparent pulse-dot', pending: 'border-[var(--line-strong)] bg-transparent',
};

function Stage({ label, at, tone, last, children }: { label: string; at?: string | null; tone: Tone; last?: boolean; children: ReactNode }) {
  return (
    <li className="relative min-w-0 pb-4 pl-5 lg:pb-0 lg:pl-0 lg:pr-4 lg:pt-5">
      {/* the line to the next stage: down on narrow screens, across on wide ones */}
      {!last && <i className="absolute left-[4.5px] top-3 h-full w-px bg-line lg:left-3 lg:top-[4.5px] lg:h-px lg:w-full" />}
      <i className={cn('absolute left-0 top-1 h-2.5 w-2.5 rounded-full border-2 lg:top-0', DOT[tone])} />
      <div className="flex items-baseline gap-2 text-[11.5px] text-faint">
        <span className="font-medium text-muted">{label}</span>
        {at && <span title={new Date(at).toLocaleString()}>{fmtDateTime(at)}</span>}
      </div>
      <div className={cn('mt-0.5 text-[12.5px] leading-relaxed', tone === 'pending' ? 'text-faint' : 'text-fg')}>{children}</div>
    </li>
  );
}

function RunTimeline({ r, pid }: { r: FixRun; pid: string }) {
  const [showSteps, setShowSteps] = useState(false);
  const src = SOURCE[sourceOf(r)];
  const SrcIcon = src.icon;
  const live = LIVE(r);
  const steps = r.steps.filter((s) => s.tool !== 'submit_result');
  const cost = usd(r.costUsd);
  const st = statusOf(r);
  const HeadIcon = live ? Loader2 : st === 'merged' ? GitMerge : st === 'closed' ? GitPullRequestClosed : st === 'open' ? GitPullRequest
    : r.status === 'failed' ? CircleAlert : r.status === 'cancelled' ? Square : CircleSlash;
  const headTone = live ? 'animate-spin text-accent' : st === 'merged' ? 'text-good' : st === 'open' ? 'text-accent' : r.status === 'failed' ? 'text-bad' : 'text-faint';

  const agentWork = r.startedAt
    ? `${live ? `Working for ${duration(r.startedAt, new Date().toISOString())}` : `Worked for ${duration(r.startedAt, r.finishedAt ?? r.startedAt)}`}, ${steps.length} step${steps.length === 1 ? '' : 's'}${r.inputTokens + r.outputTokens > 0 ? `, ${tokens(r.inputTokens + r.outputTokens)} tokens` : ''}${cost ? `, about ${cost}` : ''}`
    : null;
  const latest = steps.at(-1);

  const result = live ? <Stage label="Result" tone="pending">Not yet</Stage>
    : r.status === 'pr_opened' ? (
      <Stage label="Result" at={r.finishedAt} tone="done">
        <span className="flex items-center gap-1.5 font-medium"><CircleCheck size={13} className="text-good" />{OUTCOME.fixed}</span>
        {r.result?.summary && <p className="line-clamp-3 text-muted">{r.result.summary}</p>}
        {!!r.result?.files.length && <p className="truncate text-[11.5px] text-faint" title={r.result.files.join(', ')}>{r.result.files.length} file{r.result.files.length === 1 ? '' : 's'}: <span className="font-mono">{r.result.files.join(', ')}</span></p>}
      </Stage>
    ) : r.status === 'no_fix' ? (
      <Stage label="Result" at={r.finishedAt} tone="muted">
        <span className="font-medium">{OUTCOME[r.result?.outcome ?? ''] ?? 'No change'}</span>
        {(r.result?.rootCause || r.result?.summary) && <p className="line-clamp-3 text-muted">{r.result.rootCause || r.result.summary}</p>}
      </Stage>
    ) : r.status === 'cancelled' ? <Stage label="Result" at={r.finishedAt} tone="muted"><span className="font-medium">Stopped</span></Stage>
      : <Stage label="Result" at={r.finishedAt} tone="bad"><span className="font-medium text-bad">The run failed</span>{r.error && <p className="line-clamp-2 text-muted">{r.error}</p>}</Stage>;

  const pr = r.prUrl ? (
    <Stage label="Pull request" at={r.finishedAt} tone="done">
      <a href={r.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-accent hover:underline">#{r.prNumber}<ExternalLink size={11} /></a>
      <span className="text-muted"> draft in <span className="font-mono text-[11.5px]">{r.repo}</span></span>
      {r.branch && <p className="truncate font-mono text-[11px] text-faint" title={r.branch}>{r.branch}</p>}
    </Stage>
  ) : <Stage label="Pull request" tone="pending">{live ? 'Not yet' : 'None'}</Stage>;

  const review = r.prState === 'merged' ? <Stage label="Review" at={r.prMergedAt} tone="good" last><span className="flex items-center gap-1.5 font-medium"><GitMerge size={13} className="text-good" />Merged</span></Stage>
    : r.prState === 'closed' ? <Stage label="Review" tone="muted" last><span className="flex items-center gap-1.5"><GitPullRequestClosed size={13} className="text-faint" />Closed without merging</span></Stage>
      : r.prState === 'open' ? <Stage label="Review" tone="live" last>Waiting for review</Stage>
        : <Stage label="Review" tone="pending" last>{live ? 'Not yet' : 'Nothing to review'}</Stage>;

  return (
    <Card className="px-4 py-3">
      <div className="flex items-start gap-2.5">
        <HeadIcon size={15} className={cn('mt-0.5 shrink-0', headTone)} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-medium" title={titleOf(r)}>{titleOf(r)}</div>
          <div className="flex flex-wrap gap-x-2 text-[12px] text-faint">
            <span>{STATUS_LABEL[st]}</span><span>·</span>
            <span>{r.trigger === 'auto' ? 'started automatically' : `started by ${r.requestedBy ?? 'someone'}`} {relTime(r.createdAt)}</span>
          </div>
        </div>
      </div>

      <ol className="mt-3 grid grid-cols-1 lg:grid-cols-5">
        <Stage label="Trigger" at={r.createdAt} tone="done">
          <span className="flex items-center gap-1.5 font-medium"><SrcIcon size={13} className="shrink-0 text-muted" />{src.label}</span>
          {r.message && <p className="line-clamp-2 break-words text-muted" title={r.message}>{r.message.replace(/^(AI search|Site review): /, '')}</p>}
          <a className="text-[11.5px] text-accent hover:underline" href={runHref(pid, r)}>View {src.what}</a>
        </Stage>
        <Stage label="Agent" at={r.startedAt} tone={live ? 'live' : r.startedAt ? 'done' : 'pending'}>
          {r.status === 'queued' ? 'Starting…' : agentWork ?? 'Didn’t start'}
          {live && latest && <p className="truncate font-mono text-[11px] text-muted" title={`${latest.tool} ${latest.summary}`}>{latest.tool} {latest.summary}</p>}
          {!live && steps.length > 0 && <button className="block text-[11.5px] text-faint hover:text-fg cursor-pointer" onClick={() => setShowSteps(!showSteps)}>{showSteps ? 'Hide steps' : 'Show steps'}</button>}
        </Stage>
        {result}
        {pr}
        {review}
      </ol>

      {(showSteps || (live && steps.length > 1)) && (
        <ol className="mt-2 max-h-56 space-y-0.5 overflow-y-auto rounded-lg border border-line p-2 font-mono text-[11px] text-muted">
          {(showSteps ? steps : steps.slice(-6)).map((s, i) => (
            <li key={i} className={cn('flex gap-2', s.error && 'text-bad')}>
              <span className="shrink-0 text-faint tnum">{new Date(s.ts).toLocaleTimeString('en-GB')}</span>
              <span className="min-w-0 truncate"><span className="text-faint">{s.tool}</span> {s.summary}</span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- the page

export function AgentActivityPage() {
  const { project } = useProject();
  const on = useFeatures().fixAgent;
  const { range } = useTime();
  const runs = useAgentActivity(project.id, range, on);
  const { params } = useRoute();
  const set = useSetParams();
  const status = (params.get('status') ?? 'all') as Status;
  const source = (params.get('source') ?? '') as Source | '';
  const by = params.get('by') ?? ''; // 'auto' | 'people' | an email
  const repo = params.get('repo') ?? '';
  const q = params.get('q') ?? '';
  const [qIn, setQIn] = useState(q);
  useEffect(() => setQIn(q), [q]);

  const all = useMemo(() => runs.data ?? [], [runs.data]);
  const repos = useMemo(() => [...new Set(all.map((r) => r.repo))].sort(), [all]);
  const people = useMemo(() => [...new Set(all.map((r) => r.requestedBy).filter((x): x is string => !!x))].sort(), [all]);
  // every filter but status, so the status counts say what each choice would show
  const base = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return all.filter((r) => (!source || sourceOf(r) === source)
      && (!by || (by === 'auto' ? r.trigger === 'auto' : by === 'people' ? r.trigger === 'manual' : r.requestedBy === by))
      && (!repo || r.repo === repo)
      && (!needle || [r.message, r.result?.prTitle, r.result?.summary, r.result?.rootCause, r.repo, r.branch, r.prNumber ? `#${r.prNumber}` : null]
        .some((t) => t?.toLowerCase().includes(needle))));
  }, [all, source, by, repo, q]);
  const counts = useMemo(() => {
    const c: Record<Status, number> = { all: base.length, working: 0, open: 0, merged: 0, closed: 0, none: 0 };
    for (const r of base) c[statusOf(r)]++;
    return c;
  }, [base]);
  const shown = status === 'all' ? base : base.filter((r) => statusOf(r) === status);
  const days = useMemo(() => {
    const out: Array<{ day: string; runs: FixRun[] }> = [];
    for (const r of shown) {
      const d = dayLabel(r.createdAt);
      if (out.at(-1)?.day === d) out.at(-1)!.runs.push(r); else out.push({ day: d, runs: [r] });
    }
    return out;
  }, [shown]);
  const filtered = !!(source || by || repo || q || status !== 'all');
  const spent = shown.reduce((n, r) => n + (r.costUsd ?? 0), 0);

  if (!on) {
    return <Card><EmptyState icon={<Bot size={22} />} title="The GitHub Agent is off">What it does shows up here once an admin turns it on on the <a className="text-accent hover:underline" href={`#/p/${project.id}/fix-agent`}>GitHub Agent page</a>.</EmptyState></Card>;
  }
  if (runs.isError) return <ErrorState error={runs.error} retry={() => runs.refetch()} />;

  const select = 'field !h-8 !w-auto !py-0 text-[12.5px]';
  return (
    <div className="mx-auto max-w-[1300px] space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<Status> value={status} onChange={(v) => set({ status: v === 'all' ? null : v })}
          options={(['all', 'working', 'open', 'merged', 'closed', 'none'] as const).map((s) => ({ value: s, label: `${STATUS_LABEL[s]} ${counts[s]}` }))} />
        <select className={select} aria-label="What started it" value={source} onChange={(e) => set({ source: e.target.value || null })}>
          <option value="">Everything</option>
          {(Object.keys(SOURCE) as Source[]).map((s) => <option key={s} value={s}>{SOURCE[s].label}</option>)}
        </select>
        <select className={select} aria-label="Started by" value={by} onChange={(e) => set({ by: e.target.value || null })}>
          <option value="">Started by anyone</option>
          <option value="people">Started by people</option>
          <option value="auto">Started automatically</option>
          {people.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        {repos.length > 1 && (
          <select className={select} aria-label="Repository" value={repo} onChange={(e) => set({ repo: e.target.value || null })}>
            <option value="">All repositories</option>
            {repos.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        )}
        <div className="relative w-full sm:w-64">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
          <input className="field !h-8 !pl-8 text-[12.5px]" placeholder="Search titles, summaries, #PR…" value={qIn}
            onChange={(e) => setQIn(e.target.value)} onBlur={() => set({ q: qIn.trim() || null })} onKeyDown={(e) => { if (e.key === 'Enter') set({ q: qIn.trim() || null }); }} />
        </div>
        {filtered && <button className="text-[12px] text-faint hover:text-fg cursor-pointer" onClick={() => set({ status: null, source: null, by: null, repo: null, q: null })}>Clear filters</button>}
        <span className="ml-auto text-[12px] text-faint">
          {runs.data && `${fmtNum(shown.length)} run${shown.length === 1 ? '' : 's'} started in this range${spent > 0 ? `, about ${usd(spent)}` : ''}`}
          {all.length >= 500 && ' (the latest 500)'}
        </span>
      </div>

      {runs.isPending ? <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-40" />)}</div>
        : !shown.length ? (
          <Card>
            <EmptyState icon={<History size={22} />} title={all.length ? 'Nothing matches these filters' : 'No agent activity in this range'}>
              {all.length ? 'Try other filters.' : <>Pick a longer time range, or hand something to the agent: <span className="text-fg">Fix with GitHub Agent</span> on an error, a failed span or log, site review findings, AI search opportunities or Lighthouse audits.</>}
            </EmptyState>
          </Card>
        ) : days.map(({ day, runs: list }) => (
          <section key={day} className="space-y-2">
            <h2 className="px-1 pt-1 text-[12.5px] font-medium text-muted">{day}</h2>
            {list.map((r) => <RunTimeline key={r.runId} r={r} pid={project.id} />)}
          </section>
        ))}
    </div>
  );
}
