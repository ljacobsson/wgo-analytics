import { Info } from 'lucide-react';
import type { AiCompetitorReport } from '../../api/contract';
import { useAiCompetitors, type AiReportFilters } from '../../api/hooks';
import { TimeChart, type ChartMarker } from '../../charts/TimeChart';
import { cn, fmtNum } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useSetParams } from '../../lib/router';
import { useTime } from '../../lib/time';
import { Card, CardHeader, ErrorState, Skeleton } from '../../ui/kit';
import { fmtRate } from '../Goals';
import { RateCell } from './shared';

/**
 * The brand next to its competitors on the Visibility tab: how often answers mention and cite each, where they place
 * them, each one's share of all their mentions, and per topic and day.
 */

const COLORS = ['var(--s1)', 'var(--s5)', 'var(--s3)', 'var(--s7)', 'var(--s2)', 'var(--s6)', 'var(--s4)', 'var(--s8)'];
const COLS = 'grid-cols-[minmax(180px,1.8fr)_repeat(4,minmax(74px,0.6fr))_minmax(150px,1.2fr)_minmax(92px,0.7fr)]';
// with a Recommended column, when answers were classified
const COLS_REC = 'grid-cols-[minmax(180px,1.8fr)_repeat(5,minmax(74px,0.6fr))_minmax(150px,1.2fr)_minmax(92px,0.7fr)]';

/** markers: the model changes, as on the Visibility trend. */
export function CompetitorsCard({ f, markers }: { f: AiReportFilters; markers?: ChartMarker[] }) {
  const { project } = useProject(); const { range } = useTime();
  const set = useSetParams();
  const q = useAiCompetitors(project.id, range, f);
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <Skeleton className="h-64" />;
  const c = q.data;
  if (c.entities.length < 2) {
    return (
      <Card className="flex flex-wrap items-center gap-2 px-4 py-3 text-[12.5px] text-muted">
        <span className="mr-auto">Name competitors in Setup to see how often answers mention them next to you.</span>
        {project.role === 'owner' && <button className="text-accent hover:underline cursor-pointer" onClick={() => set({ tab: 'setup' })}>Add competitors</button>}
      </Card>
    );
  }
  const rec = c.entities.some((e) => e.recommended.denominator > 0);
  const cols = rec ? COLS_REC : COLS;
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="You and your competitors" sub="How often answers mention and cite each, where numbered lists place them, and each one’s share of all their mentions." />
      <div className={rec ? 'min-w-[940px]' : 'min-w-[860px]'}>
        <div className={`grid ${cols} gap-4 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
          <span />{['Answers', 'Mentioned', ...(rec ? ['Recommended'] : []), 'Cited', 'Avg. place'].map((h) => (
            <span key={h} className="text-right" title={h === 'Recommended' ? 'Of the answers the agents’ model read: the ones recommending each' : undefined}>{h}</span>
          ))}
          <span>Share of voice</span><span className="text-right" title="Answers that mention the competitor but not you">Without you</span>
        </div>
        {c.entities.map((e, i) => (
          <div key={e.id} className={cn(`grid ${cols} items-center gap-4 border-b border-line/60 px-4 py-2.5 text-[13px] last:border-b-0`, e.brand && 'bg-[var(--hl)]')}>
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
          </div>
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
