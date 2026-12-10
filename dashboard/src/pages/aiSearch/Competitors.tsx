import { Fragment, useState } from 'react';
import { AlertTriangle, Info, Plus, X } from 'lucide-react';
import type { AiCompetitorReport, AiCompetitorSuggestion } from '../../api/contract';
import {
  useAcceptAiCompetitorSuggestion, useAiCompetitorCrawls, useAiCompetitors, useAiCompetitorSuggestions, useDismissAiCompetitorSuggestion, useSiteReviewSettings,
  useStartAiCompetitorCrawl, useStartFix, type AiReportFilters,
} from '../../api/hooks';
import { TimeChart, type ChartMarker } from '../../charts/TimeChart';
import { cn, fmtNum } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useSetParams } from '../../lib/router';
import { useTime } from '../../lib/time';
import { Button, Card, CardHeader, ErrorState, Skeleton, useToast } from '../../ui/kit';
import { fmtRate } from '../Goals';
import { CiteReasonsPanel, crawling } from './CiteReasons';
import { RateCell, usd } from './shared';

/**
 * The brand next to its competitors on the Visibility tab: how often answers mention and cite each, where they place
 * them, each one's share of all their mentions, and per topic and day; on each competitor's row, why answers cite it
 * (a crawl of its cited pages: CiteReasons.tsx). Above it, the businesses the latest run's
 * answers name that aren't competitors yet, for owners to add or dismiss.
 */

const COLORS = ['var(--s1)', 'var(--s5)', 'var(--s3)', 'var(--s7)', 'var(--s2)', 'var(--s6)', 'var(--s4)', 'var(--s8)'];
const COLS = 'grid-cols-[minmax(180px,1.8fr)_repeat(4,minmax(74px,0.6fr))_minmax(150px,1.2fr)_minmax(92px,0.7fr)_minmax(104px,0.7fr)]';
// with a Recommended column, when answers were classified
const COLS_REC = 'grid-cols-[minmax(180px,1.8fr)_repeat(5,minmax(74px,0.6fr))_minmax(150px,1.2fr)_minmax(92px,0.7fr)_minmax(104px,0.7fr)]';

/** markers: the model changes, as on the Visibility trend. */
export function CompetitorsCard({ f, markers }: { f: AiReportFilters; markers?: ChartMarker[] }) {
  const { project } = useProject(); const { range } = useTime();
  const set = useSetParams();
  const q = useAiCompetitors(project.id, range, f);
  const owner = project.role === 'owner';
  const crawlsQ = useAiCompetitorCrawls(project.id, !!q.data && q.data.entities.length > 1);
  const start = useStartAiCompetitorCrawl(project.id);
  const fixReady = !!useSiteReviewSettings(project.id).data?.fixAgent;
  const startFix = useStartFix(project.id);
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <Skeleton className="h-64" />;
  const c = q.data;
  if (c.entities.length < 2) {
    return (
      <Card className="flex flex-wrap items-center gap-2 px-4 py-3 text-[12.5px] text-muted">
        <span className="mr-auto">Name competitors in Setup to see how often answers mention them next to you.</span>
        {owner && <button className="text-accent hover:underline cursor-pointer" onClick={() => set({ tab: 'setup' })}>Add competitors</button>}
      </Card>
    );
  }
  const rec = c.entities.some((e) => e.recommended.denominator > 0);
  const cols = rec ? COLS_REC : COLS;
  const crawls = new Map((crawlsQ.data?.crawls ?? []).map((x) => [x.competitorId, x]));
  const crawl = (id: string, name: string) => start.mutate({ competitorId: id, from: range.from, to: range.to }, {
    onSuccess: () => setOpen(id),
    onError: (er) => toast({ title: `Couldn’t crawl ${name}`, body: (er as Error).message, tone: 'bad' }),
  });
  const fixReason = (crawlId: string, reason: number) => startFix.mutate({ kind: 'cite_reason', crawlId, reason }, {
    onSuccess: () => toast({ title: 'The GitHub Agent is on it', body: 'It opens a draft pull request for you to review. The reason shows how it goes, and so does the Opportunities tab.', tone: 'good' }),
    onError: (er) => toast({ title: 'Couldn’t start the GitHub Agent', body: (er as Error).message, tone: 'bad' }),
  });
  /** The row's action: start a crawl (owners), or show and hide the latest one. */
  const action = (e: (typeof c.entities)[number]) => {
    if (e.brand) return <span />;
    const last = crawls.get(e.id);
    if (last) {
      return (
        <span className="text-right">
          <Button size="sm" variant="ghost" aria-expanded={open === e.id} onClick={() => setOpen(open === e.id ? null : e.id)}>
            {open === e.id ? 'Hide' : crawling(last) ? 'Crawling…' : 'Why cited?'}
          </Button>
        </span>
      );
    }
    if (!owner) return <span />;
    const est = crawlsQ.data?.estimateUsd;
    const title = !e.cited.numerator ? 'No answer in this range cites them'
      : `Crawl the pages answers cite for ${e.name} and your closest pages, and ask ${crawlsQ.data?.model ?? 'the agents’ model'} why they’re cited${est != null ? ` (about ${usd(est)})` : ''}`;
    return (
      <span className="text-right" title={title}>
        <Button size="sm" variant="ghost" disabled={!e.cited.numerator || start.isPending || !crawlsQ.data} onClick={() => crawl(e.id, e.name)}>Why cited?</Button>
      </span>
    );
  };
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="You and your competitors" sub="How often answers mention and cite each, where numbered lists place them, and each one’s share of all their mentions." />
      <div className={rec ? 'min-w-[1050px]' : 'min-w-[970px]'}>
        <div className={`grid ${cols} gap-4 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
          <span />{['Answers', 'Mentioned', ...(rec ? ['Recommended'] : []), 'Cited', 'Avg. place'].map((h) => (
            <span key={h} className="text-right" title={h === 'Recommended' ? 'Of the answers the agents’ model read: the ones recommending each' : undefined}>{h}</span>
          ))}
          <span>Share of voice</span><span className="text-right" title="Answers that mention the competitor but not you">Without you</span><span />
        </div>
        {c.entities.map((e, i) => (
          <Fragment key={e.id}>
            <div className={cn(`grid ${cols} items-center gap-4 border-b border-line/60 px-4 py-2.5 text-[13px] last:border-b-0`, e.brand && 'bg-[var(--hl)]')}>
              <span className="flex min-w-0 items-center gap-2">
                <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: COLORS[i % COLORS.length] }} />
                <span className={cn('truncate', e.brand && 'font-medium')}>{e.name}</span>{e.brand && <span className="text-[11.5px] text-faint">you</span>}
              </span>
              <span className="text-right tnum text-muted">{fmtNum(e.responses)}</span>
              <RateCell r={e.mentioned} />
              {rec && <RateCell r={e.recommended} />}
              <RateCell r={e.cited} className="text-muted" />
              <span className="text-right tnum text-muted" title={e.rank.n ? `over ${e.rank.n} numbered lists` : undefined}>{e.rank.average == null ? '–' : e.rank.average.toFixed(1)}</span>
              <span className="flex items-center gap-2">
                <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--hl)]">
                  <span className="block h-full rounded-full" style={{ width: `${(e.shareOfVoice ?? 0) * 100}%`, background: COLORS[i % COLORS.length] }} />
                </span>
                <span className="w-12 text-right tnum text-[12.5px]">{e.shareOfVoice == null ? <span className="text-faint">–</span> : fmtRate(e.shareOfVoice)}</span>
              </span>
              <span className={cn('text-right tnum', e.mentionedWithoutBrand ? 'text-fg' : 'text-faint')}>{e.brand ? '' : fmtNum(e.mentionedWithoutBrand)}</span>
              {action(e)}
            </div>
            {open === e.id && (
              <CiteReasonsPanel crawl={crawls.get(e.id)} name={e.name} owner={owner} starting={start.isPending} model={crawlsQ.data?.model}
                onCrawl={() => crawl(e.id, e.name)} fixReady={fixReady} fixing={startFix.isPending}
                onFix={(i) => { const x = crawls.get(e.id); if (x) fixReason(x.id, i); }} />
            )}
          </Fragment>
        ))}
      </div>
      <Trend c={c} markers={markers} />
      {c.byTopic.some((t) => t.topic) && <Topics c={c} />}
      <div className="space-y-1 px-4 py-3 text-[11.5px] text-faint">
        {c.unanalysed > 0 && <p className="flex items-center gap-1.5 text-muted"><Info size={12} />{fmtNum(c.unanalysed)} earlier answers were checked before competitors were compared and aren’t counted here.</p>}
        {c.limitations.map((l) => <p key={l}>{l}</p>)}
      </div>
    </Card>
  );
}

function Trend({ c, markers }: { c: AiCompetitorReport; markers?: ChartMarker[] }) {
  const pts = c.series.points;
  if (pts.length < 2) return null;
  return (
    <div className="border-t border-line px-4 pb-4 pt-3">
      <div className="mb-1 text-[12px] font-medium text-muted">Share of each day’s answers that mention each</div>
      <TimeChart mode="line" height={200} bucketMs={c.series.bucketSeconds * 1000} zoom={false} markers={markers}
        times={pts.map((p) => Date.parse(p.t))}
        series={c.entities.map((e, i) => ({ key: e.id, label: e.name, color: COLORS[i % COLORS.length], values: pts.map((p) => (p.responses ? (p.mentioned[e.id] ?? 0) / p.responses : null)) }))}
        format={(n) => fmtRate(n)} axisFormat={(n) => `${Math.round(n * 100)}%`}
        tipRows={(i) => [{ label: 'Answers', value: fmtNum(pts[i].responses) }]} />
    </div>
  );
}

function Topics({ c }: { c: AiCompetitorReport }) {
  // one column per entity: an inline template, since a class built at runtime isn't in the stylesheet
  const cols = { gridTemplateColumns: `minmax(160px,1.6fr) minmax(64px,0.5fr) repeat(${c.entities.length}, minmax(84px,0.7fr))` };
  return (
    <div className="border-t border-line">
      <div className="px-4 pt-3 text-[12px] font-medium text-muted">Mentioned, by topic</div>
      <div className="grid gap-4 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint" style={cols}>
        <span /><span className="text-right">Answers</span>
        {c.entities.map((e) => <span key={e.id} className="truncate text-right" title={e.name}>{e.brand ? 'You' : e.name}</span>)}
      </div>
      {c.byTopic.map((t) => {
        // the leader of the topic, when someone leads it
        const best = Math.max(...c.entities.map((e) => t.mentioned[e.id]?.rate ?? -1));
        return (
          <div key={t.topic ?? '-'} className="grid items-center gap-4 border-b border-line/60 px-4 py-2 text-[12.5px] last:border-b-0" style={cols}>
            <span className="truncate">{t.topic ?? <span className="text-faint">No topic</span>}</span>
            <span className="text-right tnum text-muted">{fmtNum(t.responses)}</span>
            {c.entities.map((e) => {
              const r = t.mentioned[e.id];
              return r ? <RateCell key={e.id} r={r} className={cn(r.rate != null && r.rate === best && best > 0 && 'font-semibold')} /> : <span key={e.id} className="text-right text-faint">–</span>;
            })}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Businesses the latest run's answers name that aren't in Setup (found by the agents' model after each run). Owners
 * add one as a competitor, or dismiss it; members see them. Nothing to suggest: nothing shown, except to owners a scan
 * that failed.
 */
export function SuggestedCompetitorsCard() {
  const { project } = useProject();
  const set = useSetParams();
  const toast = useToast();
  const q = useAiCompetitorSuggestions(project.id);
  const accept = useAcceptAiCompetitorSuggestion(project.id);
  const dismiss = useDismissAiCompetitorSuggestion(project.id);
  const [added, setAdded] = useState<string[]>([]);
  const owner = project.role === 'owner';
  if (!q.data) return null;
  const { suggestions, latest } = q.data;
  const busy = accept.isPending || dismiss.isPending;

  if (!suggestions.length && !added.length) {
    if (!owner || latest?.status !== 'failed') return null;
    return (
      <Card className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-[12.5px] text-muted">
        <AlertTriangle size={13} className="text-warn" />
        <span className="mr-auto">Couldn’t look for other competitors in the latest run’s answers{latest.error ? `: ${latest.error}` : ''}.</span>
      </Card>
    );
  }
  const add = (x: AiCompetitorSuggestion) => accept.mutate(x.id, {
    onSuccess: () => setAdded((l) => [...l, x.name]),
    onError: (er) => toast({ title: `Couldn’t add ${x.name}`, body: (er as Error).message, tone: 'bad' }),
  });
  const drop = (x: AiCompetitorSuggestion) => dismiss.mutate(x.id, {
    onError: (er) => toast({ title: 'Couldn’t dismiss it', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Card>
      <CardHeader title="Other businesses in the answers"
        sub={owner
          ? 'The latest run’s answers also name these, and they aren’t among your competitors. Add the ones that compete with you to compare them with you.'
          : 'The latest run’s answers also name these, and they aren’t among the project’s competitors. An owner can add them.'} />
      {suggestions.length > 0 && (
        <div className="border-t border-line">
          {suggestions.map((x) => (
            <div key={x.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line/60 px-4 py-2.5 text-[13px] last:border-b-0">
              <div className="min-w-[180px] flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{x.name}</span>
                  {x.aliases.length > 0 && <span className="text-[11.5px] text-faint">also {x.aliases.join(', ')}</span>}
                  {x.domains.length > 0 && <span className="font-mono text-[11.5px] text-faint">{x.domains.join(', ')}</span>}
                </div>
                {x.evidence[0] && <p className="mt-0.5 truncate text-[12px] italic text-muted" title={x.evidence[0].quote}>“{x.evidence[0].quote}”</p>}
              </div>
              <span className="tnum text-[12.5px] text-muted" title="Answers of the latest run that name it">in {fmtNum(x.answers)} of {fmtNum(x.of)} answers</span>
              {owner && (
                <span className="flex gap-1.5">
                  <Button size="sm" disabled={busy} onClick={() => add(x)}><Plus size={13} />Add</Button>
                  <Button size="sm" variant="ghost" disabled={busy} aria-label={`Dismiss ${x.name}`} title="Not a competitor: don’t suggest it again" onClick={() => drop(x)}><X size={13} /></Button>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {added.length > 0 && (
        <p className="flex flex-wrap items-center gap-x-1.5 border-t border-line px-4 py-2.5 text-[12px] text-muted">
          <Info size={12} className="text-faint" />
          Added {added.join(', ')}: answers from the next run on compare {added.length === 1 ? 'it' : 'them'} with you. To count earlier answers too,
          <button className="text-accent hover:underline cursor-pointer" onClick={() => set({ tab: 'setup' })}>analyse them again in Setup</button>.
        </p>
      )}
      <p className="border-t border-line px-4 py-2 text-[11.5px] text-faint">Found by the agents’ model; WGO checks each name is in the answers and counts them itself. Quotes are the answers’ words.</p>
    </Card>
  );
}
