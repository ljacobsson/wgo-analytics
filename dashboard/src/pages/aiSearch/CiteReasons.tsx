import { AlertTriangle, Bot, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import type { AiCiteReason, AiCompetitorCrawl, AiCrawledPage, AiPageSignals, AiSiteSignals } from '../../api/contract';
import { cn, fmtDateTime, fmtNum } from '../../lib/format';
import { Button, Skeleton } from '../../ui/kit';
import { PrLine } from '../siteReview/Report';
import { usd } from './shared';

/**
 * Why answers cite a competitor, under its row on the Visibility tab: what the latest crawl of its cited pages found
 * (the model's reasons, each with where the brand stands), the pages it read (theirs and the brand's) with what WGO
 * measured on each, and what their sites' robots.txt and llms.txt say. A reason the brand doesn't fully do yet can be
 * handed to the GitHub Agent: it becomes an AI visibility finding (also on the Opportunities tab) and the reason shows
 * the run and its pull request.
 */

export const crawling = (c: AiCompetitorCrawl | undefined) => !!c && (c.status === 'queued' || c.status === 'running');

const BRAND: Record<AiCiteReason['brand'], { label: string; tone: string }> = {
  yes: { label: 'You do this too', tone: 'text-good' },
  partly: { label: 'You partly do this', tone: 'text-warn' },
  no: { label: 'You don’t do this yet', tone: 'text-bad' },
  unknown: { label: 'Couldn’t tell for your site', tone: 'text-faint' },
};

const day = (iso: string) => iso.slice(0, 10);
const shortUrl = (url: string) => {
  try {
    const u = new URL(url);
    return `${u.hostname.replace(/^www\./, '')}${u.pathname === '/' ? '' : u.pathname}${u.search}`;
  } catch {
    return url;
  }
};
const plural = (n: number, one: string, many = `${one}s`) => `${fmtNum(n)} ${n === 1 ? one : many}`;

/** What WGO measured on a page, as a short line. */
function facts(s: AiPageSignals): string[] {
  const out: string[] = [];
  if (s.pageType) out.push(`${s.pageType} page`);
  if (s.structuredData.length) out.push(s.structuredData.slice(0, 4).join(', '));
  else out.push('no structured data');
  if (s.modifiedAt) out.push(`updated ${s.modifiedAt}`);
  else if (s.publishedAt) out.push(`published ${s.publishedAt}`);
  if (s.words != null) out.push(`${plural(s.words, 'word')}${s.wordsWithoutJs != null && s.wordsWithoutJs < s.words / 2 ? ` (${fmtNum(s.wordsWithoutJs)} without JavaScript)` : ''}`);
  else if (s.wordsWithoutJs != null) out.push(plural(s.wordsWithoutJs, 'word'));
  if (s.tables) out.push(plural(s.tables, 'table'));
  if (s.lists) out.push(plural(s.lists, 'numbered list'));
  if (s.questionHeadings) out.push(plural(s.questionHeadings, 'question heading'));
  if (s.matchesQuestion != null) out.push(`${Math.round(s.matchesQuestion * 100)}% of the question’s words in its headings`);
  if (s.namesBrand) out.push('names you');
  return out;
}

function PageRow({ p }: { p: AiCrawledPage }) {
  const why = p.chosenBy === 'cited' ? `cited in ${plural(p.answers, 'answer')}`
    : p.chosenBy === 'cited_same_questions' ? `cited in ${plural(p.answers, 'answer')} to the same questions`
      : p.chosenBy === 'sitemap' ? 'from your sitemap' : 'your home page';
  return (
    <li className="min-w-0 py-1.5">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-mono text-[11px] text-faint">{p.ref}</span>
        <a className="inline-flex min-w-0 items-center gap-1 text-accent hover:underline" href={p.url} target="_blank" rel="noreferrer noopener" title={p.url}>
          <span className="truncate">{shortUrl(p.url)}</span><ExternalLink size={11} className="shrink-0" />
        </a>
        <span className="shrink-0 text-[11.5px] text-faint">{why}</span>
      </div>
      <p className="mt-0.5 pl-6 text-[11.5px] text-muted">
        {p.signals ? facts(p.signals).join(' · ') : <span className="text-warn">Didn’t load{p.error ? `: ${p.error}` : ''}</span>}
      </p>
    </li>
  );
}

function SiteLine({ s }: { s: AiSiteSignals }) {
  const host = shortUrl(s.origin);
  const parts = [
    s.blockedCrawlers.length ? `robots.txt blocks ${s.blockedCrawlers.join(', ')}` : 'robots.txt lets the AI search crawlers in',
    s.llmsTxt == null ? 'llms.txt unknown' : s.llmsTxt ? 'has an llms.txt' : 'no llms.txt',
  ];
  return <li><span className={cn(s.brand && 'font-medium')}>{s.brand ? `${host} (you)` : host}</span>: <span className="text-muted">{parts.join(' · ')}</span></li>;
}

/** What the GitHub Agent did with a reason, and the button that hands it over (when the project uses the agent). */
function ReasonFix({ r, ready, pending, onFix }: { r: AiCiteReason; ready: boolean; pending: boolean; onFix: () => void }) {
  const f = r.finding ?? null;
  const busy = !!f?.fix && (f.fix.status === 'queued' || f.fix.status === 'running' || f.fix.prState === 'open');
  const can = ready && !!r.fixable && (!f || (f.status === 'open' && !busy));
  const closed = f?.status === 'dismissed' ? 'Dismissed on the Opportunities tab.' : f?.status === 'done' && !f.fix ? 'Marked done on the Opportunities tab.' : null;
  if (!f && !can) return null;
  return (
    <div className="mt-1.5 space-y-1">
      {f && <PrLine f={f} />}
      {closed && <p className="text-[12px] text-faint">{closed}</p>}
      {can && (
        <Button size="sm" variant="ghost" disabled={pending} onClick={onFix}
          title="The agent changes your repository for this and opens a draft pull request. It also shows on the Opportunities tab">
          {pending ? <Loader2 size={12} className="animate-spin" /> : <Bot size={12} />}{f?.fix ? 'Try again with GitHub Agent' : 'Fix with GitHub Agent'}
        </Button>
      )}
    </div>
  );
}

function Reason({ r, pages, fix }: { r: AiCiteReason; pages: Map<string, AiCrawledPage>; fix: { ready: boolean; pending: boolean; onFix: () => void } }) {
  const b = BRAND[r.brand];
  const quoted = r.quote ? pages.get(r.quote.page) : undefined;
  return (
    <li className="py-2.5">
      <div className="text-[13px] font-medium">{r.title}</div>
      <p className="mt-0.5 text-[12.5px] text-muted">{r.detail} <span className="font-mono text-[11px] text-faint">{r.pages.join(', ')}</span></p>
      {r.quote && (
        <p className="mt-1 text-[12px] italic text-muted">
          “{r.quote.text}”{quoted && <span className="not-italic text-faint"> on {shortUrl(quoted.url)}</span>}
        </p>
      )}
      <p className="mt-1 text-[12.5px]">
        <span className={b.tone}>{b.label}</span>
        {r.brandNote && <span className="text-muted">: {r.brandNote}</span>}
        {r.brandPages.length > 0 && <span className="font-mono text-[11px] text-faint"> {r.brandPages.join(', ')}</span>}
      </p>
      {r.suggestion && <p className="mt-0.5 text-[12.5px]"><span className="text-faint">What you could do: </span>{r.suggestion}</p>}
      <ReasonFix r={r} {...fix} />
    </li>
  );
}

/** fixReady: the project uses the GitHub Agent; onFix(i) hands reason i over, fixing while one is being handed over. */
export function CiteReasonsPanel({ crawl, name, owner, starting, onCrawl, model, fixReady, fixing, onFix }: {
  crawl: AiCompetitorCrawl | undefined; name: string; owner: boolean; starting: boolean; onCrawl: () => void; model: string | undefined;
  fixReady: boolean; fixing: boolean; onFix: (index: number) => void;
}) {
  if (!crawl || crawling(crawl)) {
    return (
      <div className="space-y-2 border-b border-line/60 bg-[var(--hl)]/40 px-4 py-3">
        <p className="text-[12.5px] text-muted">Crawling the pages answers cite for {name}, and your closest pages. This takes a minute or two.</p>
        <Skeleton className="h-16" />
      </div>
    );
  }
  const pages = new Map(crawl.pages.map((p) => [p.ref, p]));
  const theirs = crawl.pages.filter((p) => p.ref.startsWith('p'));
  const ours = crawl.pages.filter((p) => p.ref.startsWith('b'));
  return (
    <div className="border-b border-line/60 bg-[var(--hl)]/40 px-4 py-3 text-[12.5px]">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-[13px] font-medium">Why answers cite {name}</span>
        <span className="text-[11.5px] text-faint">
          answers from {day(crawl.from)} to {day(crawl.to)}, crawled {crawl.finishedAt ? fmtDateTime(crawl.finishedAt) : fmtDateTime(crawl.createdAt)}
        </span>
        {owner && (
          <Button size="sm" variant="ghost" className="ml-auto" disabled={starting} onClick={onCrawl}><RefreshCw size={12} />Crawl again</Button>
        )}
      </div>

      {crawl.error && (
        <p className={cn('mt-2 flex items-start gap-1.5', crawl.status === 'failed' ? 'text-bad' : 'text-warn')}>
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />{crawl.error}
        </p>
      )}

      {crawl.reasons && crawl.reasons.length > 0 && (
        <ol className="mt-1 divide-y divide-line/60">{crawl.reasons.map((r, i) => <Reason key={i} r={r} pages={pages} fix={{ ready: fixReady, pending: fixing, onFix: () => onFix(i) }} />)}</ol>
      )}
      {crawl.reasons && !crawl.reasons.length && <p className="mt-2 text-muted">The model found no obvious reason on these pages.</p>}

      {crawl.questions.length > 0 && (
        <div className="mt-3">
          <div className="text-[12px] font-medium text-muted">Cited for</div>
          <ul className="mt-0.5 list-disc pl-5 text-muted">{crawl.questions.slice(0, 5).map((q) => <li key={q.promptId}>{q.text}</li>)}</ul>
          {crawl.questions.length > 5 && <p className="pl-5 text-faint">and {plural(crawl.questions.length - 5, 'more question')}</p>}
        </div>
      )}
      <div className="mt-3 grid gap-x-6 gap-y-3 lg:grid-cols-2">
        <div className="min-w-0">
          <div className="text-[12px] font-medium text-muted">Their pages</div>
          <ul>{theirs.map((p) => <PageRow key={p.ref} p={p} />)}</ul>
        </div>
        <div className="min-w-0">
          <div className="text-[12px] font-medium text-muted">Your pages compared</div>
          {ours.length ? <ul>{ours.map((p) => <PageRow key={p.ref} p={p} />)}</ul> : <p className="py-1.5 text-faint">None: set the project’s site to compare your pages.</p>}
        </div>
      </div>
      {crawl.sites.length > 0 && <ul className="mt-2 space-y-0.5 text-[12px]">{crawl.sites.map((s) => <SiteLine key={s.origin} s={s} />)}</ul>}

      <p className="mt-3 text-[11.5px] text-faint">
        {crawl.reasons ? `Reasons by ${model ?? 'the agents’ model'}${crawl.costUsd != null ? ` for about ${usd(crawl.costUsd)}` : ''}; quotes are checked word for word on the pages. ` : ''}
        The page facts are WGO’s own readings. Assistants also weigh things a crawl can’t see, such as links from other sites.
      </p>
    </div>
  );
}
