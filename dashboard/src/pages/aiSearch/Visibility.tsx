import type { ReactNode } from 'react';
import { Info, MessageSquareText } from 'lucide-react';
import type { AiVisibility, AiVisibilityMetrics } from '../../api/contract';
import { useAiSearchSettings, useAiVisibility, type AiReportFilters } from '../../api/hooks';
import { TimeChart } from '../../charts/TimeChart';
import { cn, fmtNum } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useRoute, useSetParams } from '../../lib/router';
import { useTime } from '../../lib/time';
import { Button, Card, CardHeader, EmptyState, ErrorState, Skeleton } from '../../ui/kit';
import { fmtRate } from '../Goals';
import { CompetitorsCard } from './Competitors';
import { RateCell, RateTile } from './shared';

/**
 * How visible the brand is in AI answers over the time range: the share of answers that mention it, cite the
 * project's site or used its pages, its average place in numbered lists, per day and per model, topic and question.
 */

export function Visibility() {
  const { project } = useProject(); const { range } = useTime();
  const route = useRoute(); const set = useSetParams();
  const f: AiReportFilters = { model: route.params.get('model') ?? undefined, topic: route.params.get('topic') ?? undefined };
  const settings = useAiSearchSettings(project.id);
  const vis = useAiVisibility(project.id, range, f);
  const data = vis.data;
  const short = range.ms < 2 * 86400e3;

  if (vis.isError) return <ErrorState error={vis.error} retry={() => vis.refetch()} />;
  if (!data || !settings.data) return <div className="space-y-4"><Skeleton className="h-24" /><Skeleton className="h-72" /><Skeleton className="h-56" /></div>;
  const s = settings.data;
  const none = data.responses === 0 && data.failed === 0 && !f.model && !f.topic;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="mr-auto text-[12.5px] text-muted">
          What AI assistants answered to {s.brand ? <>the questions about <span className="text-fg">{s.brand}</span></> : 'this project’s questions'}, asked through their APIs with web search.
        </p>
        <Filters data={data} f={f} set={set} />
      </div>
      {short && (
        <Card className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-[12.5px] text-muted">
          <Info size={14} className="text-faint" />
          <span className="mr-auto">Questions are asked once a run, daily or weekly: a longer range shows more answers and a trend.</span>
          <Button size="sm" onClick={() => set({ range: '7d', from: null, to: null })}>Last 7 days</Button>
          <Button size="sm" onClick={() => set({ range: '30d', from: null, to: null })}>Last 30 days</Button>
        </Card>
      )}
      {none ? (
        <Card>
          <EmptyState icon={<MessageSquareText size={22} />} title="No answers in this range"
            action={!s.enabled ? <Button onClick={() => set({ tab: 'setup' })}>Set up monitoring</Button> : <Button onClick={() => set({ tab: 'prompts' })}>Questions</Button>}>
            {!s.enabled ? 'Turn monitoring on in Setup: name the brand, pick the models to ask, then add questions.' : 'Add questions and run them now, or wait for the next scheduled run. Or try a longer range.'}
          </EmptyState>
        </Card>
      ) : (<>
        <Kpis data={data} />
        <Card>
          <CardHeader title="Mentions and citations per day" sub="The share of each day’s answers that mention the brand, and that cite your site in the text." />
          <div className="px-4 pb-4"><Trend data={data} /></div>
        </Card>
        <CompetitorsCard f={f} />
        <Breakdown title="By model" sub="Each model, asked the same questions." rows={data.byModel.map((r) => ({ key: `${r.provider}:${r.model}`, label: <span className="font-mono text-[12px]">{r.model}</span>, m: r, onClick: () => set({ model: f.model === r.model ? null : r.model }) }))} />
        {data.byTopic.some((t) => t.topic) && (
          <Breakdown title="By topic" sub="Questions grouped by the topic they were given." rows={data.byTopic.map((r) => ({ key: r.topic ?? '-', label: r.topic ?? <span className="text-faint">No topic</span>, m: r, onClick: r.topic ? () => set({ topic: f.topic === r.topic ? null : r.topic }) : undefined }))} />
        )}
        <Breakdown title="By question" sub="Open one for its answers." rows={data.byPrompt.map((r) => ({ key: r.promptId, label: r.prompt, m: r, onClick: () => set({ tab: 'prompts', prompt: r.promptId }) }))} />
        <Limitations data={data} />
      </>)}
    </div>
  );
}

function Filters({ data, f, set }: { data: AiVisibility; f: AiReportFilters; set: (p: Record<string, string | null>) => void }) {
  const models = [...new Set([...data.byModel.map((m) => m.model), ...(f.model ? [f.model] : [])])];
  const topics = [...new Set([...data.byTopic.map((t) => t.topic).filter((t): t is string => !!t), ...(f.topic ? [f.topic] : [])])];
  return (
    <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
      <label className="flex items-center gap-1.5">Model
        <select className="field !h-8 !w-auto !py-0 text-[12.5px]" value={f.model ?? ''} onChange={(e) => set({ model: e.target.value || null })}>
          <option value="">All</option>{models.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </label>
      {topics.length > 0 && (
        <label className="flex items-center gap-1.5">Topic
          <select className="field !h-8 !w-auto !py-0 text-[12.5px]" value={f.topic ?? ''} onChange={(e) => set({ topic: e.target.value || null })}>
            <option value="">All</option>{topics.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}

function Kpis({ data }: { data: AiVisibility }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <RateTile label="Mentioned" r={data.mentioned} tip="Answers with the brand’s name, another name of it or one of its domains in the text, outside links." />
      <RateTile label="Your site cited" r={data.cited} tip="Answers that cite a page of your domains in their text." />
      <RateTile label="Your pages used" r={data.sourced} tip="Answers that cited or consulted at least one page of your domains while searching." />
      <Card className="p-4">
        <div className="text-[12px] font-medium text-muted">Average place in lists</div>
        <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">{data.rank.average == null ? <span className="text-faint">–</span> : data.rank.average.toFixed(1)}</div>
        <div className="mt-0.5 text-[12px] text-faint">{data.rank.n ? `over ${fmtNum(data.rank.n)} answers that list the brand in a numbered list` : 'no numbered list has the brand'}</div>
      </Card>
      <Card className="p-4">
        <div className="text-[12px] font-medium text-muted">Answers</div>
        <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">{fmtNum(data.responses)}</div>
        <div className="mt-0.5 text-[12px] text-faint">{data.failed ? `${fmtNum(data.failed)} more weren’t answered and aren’t counted` : 'every question was answered'}; {fmtRate(data.searched.rate)} searched the web</div>
      </Card>
    </div>
  );
}

function Trend({ data }: { data: AiVisibility }) {
  const pts = data.series.points;
  if (pts.length < 2) return <p className="py-8 text-center text-[12.5px] text-faint">One day of answers so far: a trend shows from the second day.</p>;
  const share = (n: number, d: number) => (d ? n / d : null);
  return (
    <TimeChart mode="line" height={220} bucketMs={data.series.bucketSeconds * 1000} zoom={false}
      times={pts.map((p) => Date.parse(p.t))}
      series={[
        { key: 'mentioned', label: 'Mentioned', color: 'var(--s1)', values: pts.map((p) => share(p.mentioned, p.responses)) },
        { key: 'cited', label: 'Your site cited', color: 'var(--s5)', values: pts.map((p) => share(p.cited, p.responses)) },
      ]}
      format={(n) => fmtRate(n)} axisFormat={(n) => `${Math.round(n * 100)}%`}
      tipRows={(i) => [{ label: 'Answers', value: fmtNum(pts[i].responses) }, { label: 'Mentioned', value: `${pts[i].mentioned} of ${pts[i].responses}` }, { label: 'Cited', value: `${pts[i].cited} of ${pts[i].responses}` }]} />
  );
}

const COLS = 'grid-cols-[minmax(220px,2.4fr)_repeat(5,minmax(78px,0.7fr))]';

function Breakdown({ title, sub, rows }: { title: string; sub: string; rows: Array<{ key: string; label: ReactNode; m: AiVisibilityMetrics; onClick?: () => void }> }) {
  return (
    <Card className="overflow-x-auto">
      <CardHeader title={title} sub={sub} />
      <div className="min-w-[720px]">
        <div className={`grid ${COLS} gap-4 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
          <span />{['Answers', 'Mentioned', 'Cited', 'Pages used', 'Avg. place'].map((h) => <span key={h} className="text-right">{h}</span>)}
        </div>
        {rows.map((r) => (
          <div key={r.key} onClick={r.onClick} className={cn(`grid ${COLS} items-center gap-4 border-b border-line/60 px-4 py-2.5 text-[13px] last:border-b-0`, r.onClick && 'cursor-pointer hover:bg-[var(--hl)]')}>
            <span className="min-w-0 truncate">{r.label}</span>
            <span className="text-right tnum text-muted">{fmtNum(r.m.responses)}</span>
            <RateCell r={r.m.mentioned} />
            <RateCell r={r.m.cited} />
            <RateCell r={r.m.sourced} className="text-muted" />
            <span className="text-right tnum text-muted" title={r.m.rank.n ? `over ${r.m.rank.n} numbered lists` : undefined}>{r.m.rank.average == null ? '–' : r.m.rank.average.toFixed(1)}</span>
          </div>
        ))}
      </div>
      <p className="px-4 py-2.5 text-[11.5px] text-faint">Under 5 answers, a share isn’t given: the counts show instead.</p>
    </Card>
  );
}

function Limitations({ data }: { data: AiVisibility }) {
  return (
    <Card className="p-4">
      <h3 className="flex items-center gap-1.5 text-[13px] font-semibold tracking-tight"><Info size={14} className="text-faint" />What these numbers can’t show</h3>
      <ul className="mt-2 space-y-1.5 text-[12.5px] text-muted">
        {data.limitations.map((l) => <li key={l} className="flex gap-2"><span className="text-faint">–</span><span>{l}</span></li>)}
      </ul>
    </Card>
  );
}
