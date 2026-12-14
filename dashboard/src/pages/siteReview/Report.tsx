import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Bot, Check, CircleAlert, ExternalLink, GitMerge, GitPullRequest, GitPullRequestClosed, Loader2, Rocket, ScanSearch, Square } from 'lucide-react';
import type { SiteFinding, SiteFindingCategory, SiteFindingOutcome, SiteFindingSeverity, SiteFindingStatus, SiteReview, SiteReviewSettings, SiteReviewSummary } from '../../api/contract';
import { SITE_FINDING_CATEGORIES } from '../../api/contract';
import { useCancelReview, useSiteFindings, useSiteReview, useSiteReviews, useStartFix, useStartReview, useUpdateFindings } from '../../api/hooks';
import { copy, fmtDateTime, fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Button, Card, CardHeader, EmptyState, ErrorState, Segmented, Skeleton, useToast } from '../../ui/kit';
import { Measurement } from './Outcome';
import { CATEGORY_HINT, CATEGORY_LABEL, isLive, Markdown, SEVERITY, TRIGGER, usd } from './shared';

export const MAX_FIX = 20;
export type StatusFilter = SiteFindingStatus | 'all';

/** "Run review now": shared by the report and the history. */
export function RunReviewButton({ settings, variant = 'primary' }: { settings: SiteReviewSettings; variant?: 'primary' | 'secondary' }) {
  const { project } = useProject();
  const reviews = useSiteReviews(project.id);
  const start = useStartReview(project.id);
  const toast = useToast();
  const live = !!reviews.data?.some((r) => isLive(r.status));
  return (
    <Button variant={variant} size="sm" disabled={start.isPending || live || !settings.origin} title={live ? 'A review is already running' : `Opens ${settings.origin} in a headless browser and reviews it`}
      onClick={() => start.mutate(undefined, { onError: (er) => toast({ title: 'Couldn’t start the review', body: (er as Error).message, tone: 'bad' }) })}>
      {start.isPending || live ? <Loader2 size={13} className="animate-spin" /> : <ScanSearch size={13} />}Run review now
    </Button>
  );
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : null);

function Counts({ r }: { r: SiteReviewSummary }) {
  return (
    <span className="tnum">{fmtNum(r.pages)} pages reviewed · <span className="text-fg">{fmtNum(r.found)}</span> new · {fmtNum(r.stillOpen)} still open · {fmtNum(r.resolved)} resolved{r.costUsd !== null ? ` · about ${usd(r.costUsd)}` : ''}</span>
  );
}

/** What a review did, while it runs: the latest steps, and Stop. */
function LiveReview({ r }: { r: SiteReview }) {
  const { project } = useProject();
  const cancel = useCancelReview(project.id);
  const steps = r.steps.slice(-6);
  return (
    <div className="space-y-2 px-4 pb-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex items-center gap-2 text-[13px] font-medium"><Loader2 size={14} className="animate-spin text-accent" />{r.status === 'queued' ? 'Starting…' : `Reviewing ${r.origin}…`}</span>
        {r.pages > 0 && <span className="text-[12px] text-faint tnum">{r.pages} pages so far</span>}
        <Button size="sm" variant="ghost" className="ml-auto" disabled={cancel.isPending} onClick={() => cancel.mutate(r.id)}><Square size={12} />Cancel</Button>
      </div>
      {steps.length > 0 && (
        <ol className="space-y-1 font-mono text-[11.5px] text-muted">
          {steps.map((s, i) => <li key={i} className={s.error ? 'text-bad' : ''}><span className="text-faint">{s.tool}</span> {s.summary}</li>)}
        </ol>
      )}
    </div>
  );
}

function LatestReview({ settings, latest }: { settings: SiteReviewSettings; latest: SiteReviewSummary | undefined }) {
  const { project } = useProject();
  const full = useSiteReview(project.id, latest?.id ?? null);
  const r = full.data && full.data.id === latest?.id ? full.data : null;
  const next = when(settings.nextRunAt);
  const right = <RunReviewButton settings={settings} variant={latest ? 'secondary' : 'primary'} />;
  if (!latest) {
    return (
      <Card>
        <CardHeader title="Latest review" right={right} />
        <p className="px-4 pb-4 text-[12.5px] leading-relaxed text-muted">No review of {settings.origin} yet. A review opens the site and its most visited pages in a headless browser, checks them against your traffic and lists what to improve.{next ? ` The first scheduled one runs ${next}.` : ''}</p>
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader title="Latest review" right={isLive(latest.status) ? undefined : right}
        sub={<>{relTime(latest.finishedAt ?? latest.createdAt)}, {latest.trigger === 'manual' ? `started by ${latest.requestedBy ?? 'someone'}` : TRIGGER[latest.trigger]}{next ? ` · next scheduled review ${next}` : ''}</>} />
      {isLive(latest.status) ? <LiveReview r={r ?? { ...latest, summary: null, steps: [], error: null, modelId: '', inputTokens: 0, outputTokens: 0, startedAt: null }} />
        : (
          <div className="space-y-2 px-4 pb-4">
            {latest.status === 'done' && <p className="text-[12.5px] text-muted"><Counts r={latest} /></p>}
            {latest.status === 'failed' && <p className="flex items-start gap-2 text-[12.5px] text-bad"><CircleAlert size={14} className="mt-0.5 shrink-0" />The review failed{r?.error ? `: ${r.error}` : '.'}</p>}
            {latest.status === 'cancelled' && <p className="text-[12.5px] text-muted">This review was cancelled.</p>}
            {r?.summary && <Markdown text={r.summary} />}
            {!r && latest.status === 'done' && full.isPending && <Skeleton className="h-16" />}
          </div>
        )}
    </Card>
  );
}

// ---------------------------------------------------------------- findings

/** When the change of a merged pull request went live (SiteFinding.outcome), for the line under the pull request. */
export function deployText(o: SiteFindingOutcome): string {
  if (!o.deployedAt) return 'Waiting for the first release after the merge to say when it went live.';
  if (o.basis === 'release') return `Deployed with release ${o.release}, first seen ${relTime(o.deployedAt)}.`;
  return `Taken as deployed when it was merged: ${o.basis === 'no_releases' ? 'the site sends no releases' : 'no new release came within 7 days'}.`;
}

function DeployLine({ o, pr, path }: { o: SiteFindingOutcome; pr: boolean; path: string }) {
  return (
    <>
    <p className="flex items-center gap-1.5 text-[12px] text-faint" title={o.deployedAt ? `Merged ${fmtDateTime(o.mergedAt)}, deployed ${fmtDateTime(o.deployedAt)}` : `Merged ${fmtDateTime(o.mergedAt)}`}>
      <Rocket size={12} className="shrink-0" />
      {pr && <><a href={o.prUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">Pull request #{o.prNumber}</a>, merged {relTime(o.mergedAt)}. </>}
      {deployText(o)}
    </p>
    {o.measurement && <Measurement m={o.measurement} path={path} />}
    </>
  );
}

export function PrLine({ f }: { f: SiteFinding }) {
  const fix = f.fix;
  const o = f.outcome;
  // the outcome of an earlier pull request, when a later run replaced it
  const earlier = o && o.runId !== fix?.runId ? <DeployLine o={o} pr path={f.path} /> : null;
  if (!fix) return earlier;
  if (fix.status === 'queued' || fix.status === 'running') return <>{earlier}<p className="flex items-center gap-1.5 text-[12px] text-muted"><Loader2 size={12} className="animate-spin text-accent" />The GitHub Agent is working on this.</p></>;
  if (fix.prUrl) {
    const Icon = fix.prState === 'merged' ? GitMerge : fix.prState === 'closed' ? GitPullRequestClosed : GitPullRequest;
    const mine = o && o.runId === fix.runId ? o : null;
    return (
      <>
        {earlier}
        <a href={fix.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-[12px] text-accent hover:underline">
          <Icon size={12} />Pull request #{fix.prNumber}, {fix.prState === 'merged' ? `merged${mine ? ` ${relTime(mine.mergedAt)}` : ''}` : fix.prState === 'closed' ? 'closed' : 'open, waiting for review'}<ExternalLink size={10} />
        </a>
        {mine && <DeployLine o={mine} pr={false} path={f.path} />}
      </>
    );
  }
  return <>{earlier}<p className="text-[12px] text-faint">The GitHub Agent {fix.status === 'no_fix' ? 'found nothing to change' : fix.status === 'cancelled' ? 'was stopped' : 'couldn’t finish'}.</p></>;
}

/** Who finds a finding again, or finds it fixed: a review, or AI search's checks. */
const finder = (f: SiteFinding) => (f.source === 'ai_search' ? 'a later AI search check' : 'a later review');

export function statusLine(f: SiteFinding): string | null {
  if (f.status === 'open') return null;
  if (f.status === 'done' && !f.statusBy && f.fix?.prState === 'merged') return null; // its merge marked it done: the pull request line says so
  if (f.status === 'resolved') return `Resolved: ${finder(f)} found it fixed${f.statusAt ? `, ${relTime(f.statusAt)}` : ''}.`;
  const word = f.status === 'done' ? 'Marked done' : 'Dismissed';
  return `${word} by ${f.statusBy ?? 'someone'}${f.statusAt ? ` ${relTime(f.statusAt)}` : ''}${f.statusNote ? `: ${f.statusNote}` : '.'}`;
}

export function NoteForm({ label, onSubmit, onCancel, busy }: { label: string; onSubmit: (note: string) => void; onCancel: () => void; busy: boolean }) {
  const [note, setNote] = useState('');
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); onSubmit(note.trim()); }}>
      <input className="field !w-72 max-w-full !py-1 text-[12.5px]" autoFocus maxLength={500} placeholder="Note (optional), e.g. why" value={note} onChange={(e) => setNote(e.target.value)} />
      <Button size="sm" variant="secondary" type="submit" disabled={busy}>{label}</Button>
      <Button size="sm" variant="ghost" type="button" onClick={onCancel}>Cancel</Button>
    </form>
  );
}

const SOURCE: Record<SiteFinding['source'], { label: string; hint: string }> = {
  check: { label: 'Fixed check', hint: 'Found by a fixed rule that checks every page the same way' },
  agent: { label: 'Agent', hint: 'Found by the agent’s own judgement' },
  ai_search: { label: 'AI search check', hint: 'Found by a fixed check over the AI answers to your questions, your traffic and the site' },
};

/** What a finding's impact counts: pageviews for site reviews; for AI search, the answers or conversions it rests on. */
function impactLabel(f: SiteFinding): string | null {
  if (f.source !== 'ai_search') return `${fmtNum(f.impact)} views over 14 days`;
  const m = f.refs?.metrics ?? {};
  if (m.conversions !== undefined) return `${fmtNum(m.conversions)} conversion${m.conversions === 1 ? '' : 's'} over 14 days`;
  if (m.answers !== undefined) return `from ${fmtNum(m.answers)} answer${m.answers === 1 ? '' : 's'}`;
  return null;
}

/** One finding with its evidence, suggestion and status; `extra` goes under the suggestion (AI search: its answers). */
export function FindingRow({ f, selected, onSelect, onSet, dismissing, setDismissing, busy, extra }: {
  f: SiteFinding; selected: boolean; onSelect: (on: boolean) => void; onSet: (status: 'open' | 'dismissed' | 'done', note?: string) => void;
  dismissing: boolean; setDismissing: (on: boolean) => void; busy: boolean; extra?: ReactNode;
}) {
  const sev = SEVERITY[f.severity];
  const st = statusLine(f);
  const dim = f.status !== 'open';
  return (
    <li className={`flex items-start gap-3 px-4 py-3 text-[13px] ${selected ? 'bg-[var(--hl)]' : ''}`}>
      <input type="checkbox" className="mt-1 h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--accent)]" checked={selected} onChange={(e) => onSelect(e.target.checked)} aria-label={`Select: ${f.title}`} />
      <div className={`min-w-0 flex-1 space-y-1.5 ${dim ? 'opacity-80' : ''}`}>
        <div className="flex items-start gap-2">
          <span className="mt-[3px] flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted" title={`${sev.label} severity`}><i className={`h-2 w-2 rounded-full ${sev.dot}`} />{sev.label}</span>
          <span className="font-medium leading-snug">{f.title}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-faint">
          <a href={f.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline"><span className="font-mono text-[11.5px]">{f.path}</span><ExternalLink size={10} /></a>
          <span>·</span>
          {impactLabel(f) && <><span className="tnum">{impactLabel(f)}</span><span>·</span></>}
          <span title={SOURCE[f.source].hint}>{SOURCE[f.source].label}</span>
        </div>
        <p className="whitespace-pre-line text-[12.5px] leading-relaxed text-muted">{f.evidence}</p>
        {(f.before !== null || f.after !== null) && (
          <div className="space-y-1 font-mono text-[11.5px] leading-relaxed">
            {f.before !== null && <div className="whitespace-pre-wrap rounded-md bg-bad/10 px-2 py-1 text-bad line-through decoration-bad/50"><span className="sr-only">Now: </span>{f.before}</div>}
            {f.after !== null && <div className="whitespace-pre-wrap rounded-md bg-good/10 px-2 py-1 text-good"><span className="sr-only">Should be: </span>{f.after}</div>}
          </div>
        )}
        <Markdown text={f.suggestion} className="!text-fg/85" />
        {extra}
        {st && <p className="text-[12px] text-faint">{st}</p>}
        <PrLine f={f} />
        {dismissing
          ? <NoteForm label="Dismiss" busy={busy} onCancel={() => setDismissing(false)} onSubmit={(note) => { onSet('dismissed', note || undefined); setDismissing(false); }} />
          : (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {f.status === 'open'
                ? <>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => onSet('done')}><Check size={12} />Mark done</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDismissing(true)}>Dismiss</Button>
                </>
                : <Button size="sm" variant="ghost" disabled={busy || f.status === 'resolved'} title={f.status === 'resolved' ? `${finder(f).replace(/^a/, 'A')} found it fixed` : undefined} onClick={() => onSet('open')}>Reopen</Button>}
            </div>
          )}
      </div>
    </li>
  );
}

export const claudePrompt = (pid: string, ids: string[]) =>
  `Use the WGO MCP server to implement these site review findings in this repository. Call get_site_review with projectId ${pid} and findingIds [${ids.map((i) => `"${i}"`).join(', ')}] to read them (page URL, evidence, suggestion, and exact before/after text for text fixes). Make the changes in the code, then call update_site_findings with those findingIds and status "done" (add a note naming the commit). Skip any you can't do here and say why.`;

/** The runs' heading: when, and how it started. A run older than the reviews listed has only its findings to go on. */
function runLabel(r: SiteReviewSummary | undefined, first: SiteFinding): { title: string; sub: string } {
  if (!r) return { title: `Review of ${fmtDateTime(first.createdAt)}`, sub: relTime(first.createdAt) };
  const how = r.trigger === 'manual' ? `started by ${r.requestedBy ?? 'someone'}` : TRIGGER[r.trigger];
  return { title: `Review of ${fmtDateTime(r.createdAt)}`, sub: `${relTime(r.finishedAt ?? r.createdAt)}, ${how}` };
}

function Findings({ settings, latest, reviews }: { settings: SiteReviewSettings; latest: SiteReviewSummary | undefined; reviews: SiteReviewSummary[] }) {
  const { project } = useProject();
  const toast = useToast();
  const qc = useQueryClient();
  const [status, setStatus] = useState<StatusFilter>('open');
  const [category, setCategory] = useState<SiteFindingCategory | ''>('');
  const [severity, setSeverity] = useState<SiteFindingSeverity | ''>('');
  const findings = useSiteFindings(project.id, { status, categories: category ? [category] : undefined });
  const update = useUpdateFindings(project.id);
  const startFix = useStartFix(project.id);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [dismissing, setDismissing] = useState<string | null>(null); // a finding id, or 'bulk'
  const [copied, setCopied] = useState(false);
  const [started, setStarted] = useState<number | null>(null);

  // a review that just finished brings new findings
  const live = latest ? isLive(latest.status) : false;
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live) void qc.invalidateQueries({ queryKey: ['site-findings', project.id] });
    wasLive.current = live;
  }, [live, qc, project.id]);

  // what AI search's own checks found is listed on the AI search page (Opportunities), with the reviews' ai_visibility findings
  const all = useMemo(() => (findings.data ?? []).filter((f) => f.source !== 'ai_search' && (!severity || f.severity === severity)), [findings.data, severity]);
  const selected = useMemo(() => all.filter((f) => sel.has(f.id)), [all, sel]);
  const selectedOpen = selected.filter((f) => f.status === 'open');
  // one list per run: the run that first found each finding, newest first; inside a run, by category
  const runs = useMemo(() => {
    const byRun = new Map<string, SiteFinding[]>();
    for (const f of all) byRun.set(f.reviewId, [...(byRun.get(f.reviewId) ?? []), f]);
    const order = new Map(reviews.map((r, i) => [r.id, i]));
    const at = (id: string) => order.get(id) ?? reviews.length;
    return [...byRun.entries()]
      .sort(([a, fa], [b, fb]) => at(a) - at(b) || fb[0].createdAt.localeCompare(fa[0].createdAt))
      .map(([id, items]) => ({
        id, review: reviews.find((r) => r.id === id), items,
        cats: SITE_FINDING_CATEGORIES.map((c) => ({ c, items: items.filter((f) => f.category === c) })).filter((g) => g.items.length),
      }));
  }, [all, reviews]);
  const toggle = (ids: string[], on: boolean) => setSel((s) => { const n = new Set(s); for (const id of ids) { if (on) n.add(id); else n.delete(id); } return n; });

  const apply = (ids: string[], st: 'open' | 'dismissed' | 'done', note?: string) => update.mutate({ ids, status: st, ...(note ? { note } : {}) }, {
    onSuccess: () => { toast({ title: st === 'done' ? 'Marked done' : st === 'dismissed' ? 'Dismissed' : 'Reopened', body: `${ids.length} finding${ids.length === 1 ? '' : 's'}`, tone: 'good' }); toggle(ids, false); },
    onError: (er) => toast({ title: 'Couldn’t update', body: (er as Error).message, tone: 'bad' }),
  });
  const fixWithAgent = () => startFix.mutate({ kind: 'site', findingIds: selectedOpen.map((f) => f.id) }, {
    onSuccess: () => { setStarted(selectedOpen.length); toggle(selectedOpen.map((f) => f.id), false); },
    onError: (er) => toast({ title: 'Couldn’t start the GitHub Agent', body: (er as Error).message, tone: 'bad' }),
  });
  const copyPrompt = () => {
    void copy(claudePrompt(project.id, selected.map((f) => f.id)));
    setCopied(true);
    toast({ title: 'Copied', body: 'Paste it into Claude Code in this repository.', tone: 'good' });
    setTimeout(() => setCopied(false), 2000);
  };
  const busy = update.isPending;
  const tooMany = selectedOpen.length > MAX_FIX;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented<StatusFilter> value={status} onChange={(v) => { setStatus(v); setSel(new Set()); }}
          options={[{ value: 'open', label: 'Open' }, { value: 'done', label: 'Done' }, { value: 'dismissed', label: 'Dismissed' }, { value: 'resolved', label: 'Resolved' }, { value: 'all', label: 'All' }]} />
        <select className="field !w-auto !py-1 text-[12px]" value={category} onChange={(e) => setCategory(e.target.value as SiteFindingCategory | '')} aria-label="Category">
          <option value="">All categories</option>
          {SITE_FINDING_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}
        </select>
        <select className="field !w-auto !py-1 text-[12px]" value={severity} onChange={(e) => setSeverity(e.target.value as SiteFindingSeverity | '')} aria-label="Severity">
          <option value="">All severities</option>
          {(Object.keys(SEVERITY) as SiteFindingSeverity[]).map((s) => <option key={s} value={s}>{SEVERITY[s].label}</option>)}
        </select>
        <span className="ml-auto text-[12px] text-faint tnum">{findings.data ? `${all.length} finding${all.length === 1 ? '' : 's'}` : ''}</span>
      </div>

      {started !== null && (
        <Card className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-[12.5px]">
          <Bot size={14} className="text-accent" />
          <span>The GitHub Agent is working on {started} finding{started === 1 ? '' : 's'} and will open one draft pull request.</span>
          <a className="text-accent hover:underline" href={`#/p/${project.id}/pull-requests`}>See Pull requests</a>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setStarted(null)}>Close</Button>
        </Card>
      )}

      {selected.length > 0 && (
        <Card className="sticky top-2 z-10 space-y-2 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-1 text-[12.5px] font-medium tnum">{selected.length} selected</span>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => apply(selected.map((f) => f.id), 'done')}><Check size={12} />Mark done</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setDismissing('bulk')}>Dismiss</Button>
            {settings.fixAgent && (
              <Button size="sm" variant="secondary" disabled={startFix.isPending || !selectedOpen.length || tooMany}
                title={!selectedOpen.length ? 'Select open findings' : tooMany ? `Select at most ${MAX_FIX} at a time` : 'The agent changes your repository for these findings and opens one draft pull request'} onClick={fixWithAgent}>
                {startFix.isPending ? <Loader2 size={12} className="animate-spin" /> : <Bot size={12} />}Fix with GitHub Agent{selectedOpen.length !== selected.length && selectedOpen.length > 0 ? ` (${selectedOpen.length} open)` : ''}
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={copyPrompt} title="Copies a prompt for Claude Code that reads these findings over the WGO MCP server">{copied ? <Check size={12} /> : null}{copied ? 'Copied' : 'Copy for Claude Code'}</Button>
            <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setSel(new Set())}>Clear</Button>
          </div>
          {tooMany && <p className="text-[12px] text-faint">The GitHub Agent takes at most {MAX_FIX} findings at a time.</p>}
          {dismissing === 'bulk' && <NoteForm label="Dismiss" busy={busy} onCancel={() => setDismissing(null)} onSubmit={(note) => { apply(selected.map((f) => f.id), 'dismissed', note); setDismissing(null); }} />}
        </Card>
      )}

      {findings.isError ? <ErrorState error={findings.error} retry={() => findings.refetch()} />
        : findings.isPending ? <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24" />)}</div>
          : !runs.length ? (
            <Card>
              <EmptyState icon={<ScanSearch size={22} />} title={latest ? (status === 'open' && !category && !severity ? 'Nothing open' : 'No findings here') : 'No findings yet'}>
                {latest ? (status === 'open' && !category && !severity ? 'Every finding is done, dismissed or resolved. The next review looks again.' : 'Try another filter.') : 'Run a review to get the first list.'}
              </EmptyState>
            </Card>
          ) : runs.map((run) => {
            const ids = run.items.map((f) => f.id);
            const allOn = ids.every((id) => sel.has(id));
            const { title, sub } = runLabel(run.review, run.items[0]);
            return (
              <Card key={run.id} className="overflow-hidden">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-line/60 px-4 py-2.5">
                  <input type="checkbox" className="h-3.5 w-3.5 cursor-pointer accent-[var(--accent)]" checked={allOn} onChange={(e) => toggle(ids, e.target.checked)} aria-label={`Select all from ${title}`} />
                  <h3 className="text-[13px] font-semibold tracking-tight">{title} <span className="font-normal text-faint tnum">{run.items.length}</span></h3>
                  <span className="text-[11.5px] text-faint">{run.review?.id === latest?.id ? `Latest review, ${sub}` : sub}</span>
                </div>
                {run.cats.map(({ c, items }) => (
                  <section key={c} aria-label={CATEGORY_LABEL[c]} className="border-b border-line/60 last:border-b-0">
                    <div className="flex items-baseline gap-2 border-b border-line/60 bg-[var(--hl)]/40 px-4 py-1.5 pl-11">
                      <h4 className="text-[12px] font-medium">{CATEGORY_LABEL[c]} <span className="font-normal text-faint tnum">{items.length}</span></h4>
                      <span className="text-[11.5px] text-faint">{CATEGORY_HINT[c]}</span>
                    </div>
                    <ul className="divide-y divide-line/60">
                      {items.map((f) => (
                        <FindingRow key={f.id} f={f} selected={sel.has(f.id)} onSelect={(on) => toggle([f.id], on)} onSet={(st, note) => apply([f.id], st, note)}
                          dismissing={dismissing === f.id} setDismissing={(on) => setDismissing(on ? f.id : null)} busy={busy} />
                      ))}
                    </ul>
                  </section>
                ))}
              </Card>
            );
          })}
    </div>
  );
}

export function Report({ settings }: { settings: SiteReviewSettings }) {
  const { project } = useProject();
  const reviews = useSiteReviews(project.id);
  const latest = reviews.data?.[0];
  if (reviews.isError) return <ErrorState error={reviews.error} retry={() => reviews.refetch()} />;
  if (reviews.isPending) return <div className="space-y-3"><Skeleton className="h-28" /><Skeleton className="h-48" /></div>;
  return (
    <div className="space-y-4">
      <LatestReview settings={settings} latest={latest} />
      <Findings settings={settings} latest={latest} reviews={reviews.data ?? []} />
    </div>
  );
}
