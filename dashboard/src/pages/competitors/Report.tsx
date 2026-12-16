import { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, ExternalLink, Loader2 } from 'lucide-react';
import type { CompetitorCheck, CompetitorDigestShot, CompetitorReport, CompetitorWatchState } from '../../api/contract';
import { useCompetitorReport, useCompetitorShot } from '../../api/competitors';
import { cn, fmtNum } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Button, Card, CardHeader, Dialog, ErrorState, Skeleton } from '../../ui/kit';
import { Markdown } from '../siteReview/shared';
import { ChangeRow, dayTime, hostOf, ItemList, pathOf, PageLink, usd } from './shared';

/**
 * A report (the latest, or ?report=id): the digest, then each competitor's changes, or on a first look what each one's
 * site says. Checks still running show as they go.
 */
export function ReportView({ state, reportId, onPick, onCheck, checking, onCompetitor }: {
  state: CompetitorWatchState; reportId: string | null; onPick: (id: string | null) => void; onCheck: () => void; checking: boolean; onCompetitor: (id: string) => void;
}) {
  const { project } = useProject();
  const picked = reportId && reportId !== state.latest?.id ? reportId : null;
  const q = useCompetitorReport(project.id, picked, false);
  const r = picked ? q.data : state.latest;
  if (picked && q.isError) return <ErrorState error={q.error} retry={() => void q.refetch()} />;
  if (picked && !r) return <Skeleton className="h-72" />;
  if (!r) return null;
  const running = r.status === 'running';
  const checking_ = r.checks.filter((c) => c.status === 'queued' || c.status === 'running').length;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex-fill">
          <div className="text-[15px] font-semibold">{r.baseline ? 'First look at your competitors' : 'What changed'}</div>
          <div className="text-[12px] text-muted">
            {running ? `Checking ${r.checks.length} competitors: ${fmtNum(r.checks.length - checking_)} of ${r.checks.length} done` : [
              `${r.trigger === 'scheduled' ? 'Scheduled check' : 'Check'} of ${dayTime(r.finishedAt ?? r.createdAt)}`,
              r.baseline ? `${r.checks.length} competitors` : `${fmtNum(r.changes)} change${r.changes === 1 ? '' : 's'} across ${r.checks.length} competitors`,
              r.costUsd != null ? `cost ${usd(r.costUsd)}` : null,
            ].filter(Boolean).join(' · ')}
          </div>
        </div>
        {state.reports.length > 1 && (
          <select className="field !w-auto" aria-label="Report" value={r.id} onChange={(e) => onPick(e.target.value === state.latest?.id ? null : e.target.value)}>
            {state.reports.map((x) => (
              <option key={x.id} value={x.id}>
                {dayTime(x.finishedAt ?? x.createdAt)} · {x.status === 'running' ? 'running' : x.baseline ? 'first look' : `${x.changes} change${x.changes === 1 ? '' : 's'}`}
              </option>
            ))}
          </select>
        )}
        {state.canManage && !picked && (
          <Button variant="primary" disabled={running || checking || !!state.ready} title={state.ready ?? undefined} onClick={onCheck}>
            {running || checking ? <><Loader2 size={14} className="animate-spin" />Checking…</> : 'Check now'}
          </Button>
        )}
      </div>

      {running && <Progress r={r} />}
      {!running && r.digest && <Digest r={r} onCompetitor={onCompetitor} />}
      {!running && !r.digest && r.status === 'done' && r.changes === 0 && !r.baseline && (
        <Card className="px-4 py-5 text-center">
          <div className="text-[14px] font-medium">Nothing changed</div>
          <p className="mt-1 text-[12.5px] text-muted">None of the pages WGO reads on your competitors’ sites changed what they say since the check before.</p>
        </Card>
      )}
      {r.error && !running && <p className="flex items-center gap-1.5 text-[12px] text-muted"><AlertTriangle size={12} className="text-warn" />{r.error}</p>}
      {r.checks.map((c) => <CheckCard key={c.id} c={c} onCompetitor={onCompetitor} running={running} />)}
    </div>
  );
}

function Progress({ r }: { r: CompetitorReport }) {
  return (
    <Card>
      <div className="divide-y divide-line/60">
        {r.checks.map((c) => (
          <div key={c.id} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
            {c.status === 'queued' || c.status === 'running' ? <Loader2 size={14} className="animate-spin text-accent" /> : c.status === 'failed' ? <AlertTriangle size={14} className="text-bad" /> : <span className="h-2 w-2 rounded-full bg-[var(--good,#22c55e)]" />}
            <span className="font-medium">{c.name}</span>
            <span className="text-[12px] text-faint">{hostOf(c.origin)}</span>
            <span className="ml-auto text-[12px] text-muted">
              {c.status === 'queued' ? 'Waiting' : c.status === 'running' ? (c.baseline ? 'Reading their site for the first time' : 'Reading their site') : c.status === 'failed' ? c.error ?? 'Failed'
                : c.baseline ? `${fmtNum(c.items?.length ?? 0)} things kept` : c.changes.length ? `${c.changes.length} change${c.changes.length === 1 ? '' : 's'}` : 'Nothing changed'}
            </span>
          </div>
        ))}
      </div>
      <p className="border-t border-line px-4 py-2 text-[11.5px] text-faint">Each site takes a minute or a few. You can leave this page: the report is kept.</p>
    </Card>
  );
}

function Digest({ r, onCompetitor }: { r: CompetitorReport; onCompetitor: (id: string) => void }) {
  const d = r.digest!;
  const names = new Map(r.checks.map((c) => [c.competitorId, c.name]));
  return (
    <Card>
      <div className="px-5 pb-4 pt-5">
        <p className="text-[17px] font-semibold leading-snug">{d.headline}</p>
        <DigestSummary text={d.summary} shots={d.shots ?? []} names={names} />
      </div>
      {d.moves.length > 0 && (
        <div className="border-t border-line px-5 py-4">
          <div className="mb-2 text-[12px] font-medium text-muted">What you could do</div>
          <ol className="space-y-2.5">
            {d.moves.map((m, i) => (
              <li key={i} className="flex gap-3">
                <span className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--hl)] text-[11px] font-semibold tnum text-muted">{i + 1}</span>
                <div className="min-w-0 text-[13px]">
                  <div className="font-medium">{m.title}</div>
                  <div className="text-muted">{m.why}</div>
                  {m.competitorIds.length > 0 && (
                    <div className="mt-0.5 text-[11.5px] text-faint">
                      Answers {m.competitorIds.map((id, j) => (
                        <span key={id}>{j > 0 && (j === m.competitorIds.length - 1 ? ' and ' : ', ')}
                          <button className="hover:text-accent hover:underline cursor-pointer" onClick={() => onCompetitor(id)}>{names.get(id) ?? 'a competitor'}</button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
      <p className="border-t border-line px-5 py-2 text-[11.5px] text-faint">Written by the agents’ model from what WGO found on their sites, your site and your company context. Check what matters before acting on it.</p>
    </Card>
  );
}

/** The digest's summary, a paragraph at a time, with the screenshots the digest placed after each one (also in executive summaries). */
export function DigestSummary({ text, shots, names }: { text: string; shots: CompetitorDigestShot[]; names: Map<string, string> }) {
  const paragraphs = text.split(/\n\s*\n/);
  if (!shots.length) return <Markdown text={text} className="mt-3 !text-[13px]" />;
  return (
    <div className="mt-3 space-y-3">
      {paragraphs.map((p, i) => {
        const here = shots.filter((x) => x.after === i || (i === paragraphs.length - 1 && x.after >= paragraphs.length));
        return (
          <div key={i} className="space-y-3">
            <Markdown text={p} className="!text-[13px]" />
            {here.length > 0 && (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {here.map((x) => <Shot key={`${x.checkId}:${x.path}`} shot={x} name={names.get(x.competitorId) ?? null} />)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** One screenshot: the top of it, the whole window on a click; under it whose page it is. */
function Shot({ shot, name }: { shot: CompetitorDigestShot; name: string | null }) {
  const { project } = useProject();
  const q = useCompetitorShot(project.id, shot.checkId, shot.path);
  const [open, setOpen] = useState(false);
  if (q.isError) return null;
  // page titles often end in the site's name ("Pricing | Acme"): it's said once
  const title = name ? shot.caption.split(/\s+[|–—·-]\s+/).filter((x) => x.toLowerCase() !== name.toLowerCase()).join(' · ') : shot.caption;
  const label = [name, title].filter(Boolean).join(' · ');
  return (
    <figure className="min-w-0">
      <button className="block w-full overflow-hidden rounded-lg border border-line bg-[var(--hl)] cursor-zoom-in" onClick={() => setOpen(true)} disabled={!q.data} aria-label={`Show the screenshot of ${label}`}>
        {q.data ? <img src={q.data} alt={`Screenshot of ${label}`} className="aspect-[16/10] w-full object-cover object-top" loading="lazy" /> : <div className="aspect-[16/10] w-full animate-pulse" />}
      </button>
      <figcaption className="mt-1 flex min-w-0 flex-col gap-x-1.5 text-[11.5px] text-faint sm:flex-row sm:items-center">
        <span className="min-w-0 truncate" title={label}>{label}</span>
        <a href={shot.url} target="_blank" rel="noreferrer noopener" className="inline-flex min-w-0 items-center gap-1 font-mono hover:text-accent sm:ml-auto sm:shrink-0" title={shot.url}>
          <span className="truncate">{pathOf(shot.url)}</span><ExternalLink size={10} className="shrink-0" />
        </a>
      </figcaption>
      {q.data && (
        <Dialog open={open} onClose={() => setOpen(false)} title={label} width={1100}>
          <img src={q.data} alt={`Screenshot of ${label}`} className="w-full rounded-lg border border-line" />
          <p className="mt-2 text-[11.5px] text-faint">
            How <a href={shot.url} target="_blank" rel="noreferrer noopener" className="font-mono hover:text-accent">{shot.url}</a> looked when WGO checked it.
          </p>
        </Dialog>
      )}
    </figure>
  );
}

function CheckCard({ c, onCompetitor, running }: { c: CompetitorCheck; onCompetitor: (id: string) => void; running: boolean }) {
  const [pagesOpen, setPagesOpen] = useState(false);
  if (running && (c.status === 'queued' || c.status === 'running')) return null;
  const quiet = !c.baseline && !c.changes.length && !c.prices.length && !c.newPages.length && !c.gonePages.length;
  const sub = c.status === 'failed' ? c.error ?? 'The check failed'
    : c.baseline ? c.summary ?? 'What their site says now'
    : quiet ? (c.skipped === 'unchanged' ? 'No page changed since the check before' : 'Nothing that matters changed') : null;
  return (
    <Card className={cn(quiet && 'opacity-90')}>
      <CardHeader
        title={<button className="hover:text-accent cursor-pointer" onClick={() => onCompetitor(c.competitorId)}>{c.name}</button>}
        sub={sub ?? undefined}
        right={<a className="text-[12px] text-faint hover:text-accent" href={c.origin} target="_blank" rel="noreferrer noopener">{hostOf(c.origin)}</a>} />
      {c.status === 'done' && c.baseline && c.items && <div className="border-t border-line"><ItemList items={c.items} /></div>}
      {c.changes.length > 0 && <div className="divide-y divide-line/60 border-t border-line">{c.changes.map((x) => <ChangeRow key={`${x.type}:${x.key}`} c={x} />)}</div>}
      {(c.prices.length > 0 || c.newPages.length > 0 || c.gonePages.length > 0) && (
        <div className="space-y-2 border-t border-line px-4 py-3 text-[12.5px]">
          {c.prices.map((p) => (
            <div key={p.url} className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-muted">Prices on</span><PageLink url={p.url} />
              {p.before.length > 0 && <span className="tnum text-faint line-through">{p.before.slice(0, 6).join(', ')}</span>}
              {p.after.length > 0 && <span className="tnum">{p.after.slice(0, 6).join(', ')}</span>}
            </div>
          ))}
          {c.newPages.length > 0 && (
            <div>
              <span className="text-muted">New in their sitemap: </span>
              {c.newPages.slice(0, 8).map((p, i) => (
                <span key={p.url}>{i > 0 && ', '}<a className="font-mono text-[11.5px] hover:text-accent" href={p.url} target="_blank" rel="noreferrer noopener" title={p.title ?? p.url}>{pathOf(p.url)}</a></span>
              ))}
              {c.newPages.length > 8 && <span className="text-faint"> and {c.newPages.length - 8} more</span>}
            </div>
          )}
          {c.gonePages.length > 0 && <div><span className="text-muted">Gone: </span>{c.gonePages.map((u, i) => <span key={u} className="font-mono text-[11.5px] text-faint">{i > 0 && ', '}{pathOf(u)}</span>)}</div>}
        </div>
      )}
      {c.skipped === 'cap' && <p className="border-t border-line px-4 py-2 text-[12px] text-warn">{c.error}</p>}
      {c.skipped === 'model' && c.status === 'done' && <p className="border-t border-line px-4 py-2 text-[12px] text-muted">{c.error}. The prices and pages above are WGO’s own findings.</p>}
      {c.pages.length > 0 && (
        <div className="border-t border-line">
          <button className="flex w-full items-center gap-1.5 px-4 py-2 text-left text-[11.5px] text-faint hover:text-fg cursor-pointer" aria-expanded={pagesOpen} onClick={() => setPagesOpen(!pagesOpen)}>
            {pagesOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {c.pages.length} pages read{c.pages.some((p) => p.changed) ? `, ${c.pages.filter((p) => p.changed).length} changed` : ''}{c.costUsd != null ? ` · ${usd(c.costUsd)}` : ''}
          </button>
          {pagesOpen && (
            <div className="px-4 pb-3">
              {c.pages.map((p) => (
                <div key={p.url} className="grid grid-cols-[minmax(0,1fr)_90px_110px] items-center gap-3 py-1 text-[12px]">
                  <span className="min-w-0 truncate" title={p.title ?? undefined}><span className="font-mono text-[11.5px]">{p.path}</span>{p.title && <span className="ml-2 text-faint">{p.title}</span>}</span>
                  <span className="text-faint">{p.role === 'other' ? '' : p.role}{p.rendered ? ', with JS' : ''}</span>
                  <span className={cn('text-right', p.error ? 'text-bad' : p.changed ? 'text-fg' : 'text-faint')}>
                    {p.error ?? (p.changed == null ? 'first read' : p.changed ? 'changed' : 'same')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
