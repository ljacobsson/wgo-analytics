import type { ReactNode } from 'react';
import { BotMessageSquare, Info } from 'lucide-react';
import type { AiTrafficReport, AiTrafficRow, Filter, Goal } from '../api/contract';
import { useAiTraffic, useFeatures, useGoals, useMe } from '../api/hooks';
import { TimeChart } from '../charts/TimeChart';
import { BarList } from '../charts/BarList';
import { aiSourceLabel } from '../lib/aiSources';
import { cn, fmtMs, fmtNum } from '../lib/format';
import { currentFilters, FILTER_PARAM, mergeFilters } from '../lib/filters';
import { useProject } from '../lib/project';
import { pageHref, useRoute, useSetParams } from '../lib/router';
import { useTime } from '../lib/time';
import { Card, CardHeader, EmptyState, ErrorState, Segmented, Skeleton } from '../ui/kit';
import { Opportunities } from './aiSearch/Opportunities';
import { AiSearchAdmin } from './aiSearch/Providers';
import { Prompts } from './aiSearch/Prompts';
import { ProjectSetup } from './aiSearch/Setup';
import { Visibility } from './aiSearch/Visibility';
import { fmtRate } from './Goals';
import { Kpi } from './Search';

/**
 * AI search: visits that came from AI assistants (ChatGPT, Claude, Perplexity, Gemini…), next to organic search and
 * all traffic; and, when an admin turned AI search on, what assistants answer to the project's questions (Visibility,
 * Questions), what to improve (Opportunities: the checks after each run) and its settings (Setup: owners; admins also manage the provider keys and budgets there).
 */

type Tab = 'traffic' | 'visibility' | 'opportunities' | 'prompts' | 'setup';

const COLORS = ['var(--s1)', 'var(--s5)', 'var(--s3)', 'var(--s7)', 'var(--s2)', 'var(--s6)', 'var(--s4)', 'var(--s8)'];
const ratio = (a: number, b: number) => (b ? a / b : null);

export function AiSearchPage() {
  const admin = !!useMe().data?.admin;
  const on = useFeatures().aiSearch;
  const owner = useProject().project.role === 'owner';
  const route = useRoute(); const set = useSetParams();
  const tabs: Array<{ value: Tab; label: string }> = [
    { value: 'traffic', label: 'Traffic' },
    ...(on ? [{ value: 'visibility' as const, label: 'Visibility' }, { value: 'opportunities' as const, label: 'Opportunities' }, { value: 'prompts' as const, label: 'Questions' }] : []),
    ...((on && owner) || admin ? [{ value: 'setup' as const, label: 'Setup' }] : []),
  ];
  const asked = route.params.get('tab');
  const tab: Tab = tabs.find((t) => t.value === asked)?.value ?? 'traffic';
  return (
    <div className="space-y-4">
      {tabs.length > 1 && <Segmented<Tab> value={tab} onChange={(t) => set({ tab: t === 'traffic' ? null : t, prompt: null, run: null, model: null, topic: null })} options={tabs} />}
      {tab === 'visibility' ? <Visibility />
        : tab === 'opportunities' ? <Opportunities />
        : tab === 'prompts' ? <Prompts />
          : tab === 'setup' ? <Setup project={on && owner} admin={admin} />
            : <Traffic />}
    </div>
  );
}

function Setup({ project, admin }: { project: boolean; admin: boolean }) {
  if (!admin) return <ProjectSetup />;
  if (!project) return <AiSearchAdmin />;
  return (
    <div className="space-y-8">
      <ProjectSetup />
      <section className="space-y-3">
        <div className="max-w-[920px]">
          <h2 className="text-[15px] font-semibold tracking-tight">AI providers for this WGO</h2>
          <p className="text-[12.5px] text-muted">Only admins see this: the keys, models and budgets every project shares.</p>
        </div>
        <AiSearchAdmin />
      </section>
    </div>
  );
}

function Traffic() {
  const { project } = useProject(); const { range } = useTime();
  const route = useRoute(); const set = useSetParams();
  const goals = useGoals(project.id);
  // conversions on the first goal unless another (or none) is picked, as on the Google Search page
  const picked = route.params.get('goal');
  const goalId = picked === 'none' ? undefined : picked ?? goals.data?.[0]?.id;
  const report = useAiTraffic(project.id, range, goalId, !goals.isLoading);
  const data = report.data;

  return (
    <div className="space-y-4">
      <p className="text-[12.5px] text-muted">
        Visits from people who followed a link in an AI assistant, recognised by where they came from, next to organic search and all traffic.
      </p>
      {report.isError ? <ErrorState error={report.error} retry={() => report.refetch()} />
        : !data ? <><Skeleton className="h-24" /><Skeleton className="h-72" /><Skeleton className="h-56" /></>
          : (<>
            <Kpis data={data} />
            {data.ai.sessions === 0 ? (
              <Card>
                <EmptyState icon={<BotMessageSquare size={22} />} title="No visits from AI assistants in this range">
                  A visit counts when someone follows a link in ChatGPT, Claude, Perplexity, Gemini, Copilot or another assistant to the site. Try a longer range.
                </EmptyState>
              </Card>
            ) : (<>
              <Card>
                <CardHeader title="Visits from AI assistants" sub="Per assistant, by when the visit started." />
                <div className="px-4 pb-4"><SeriesChart data={data} /></div>
              </Card>
              <SourcesCard data={data} goals={goals.data ?? []} goalId={goalId} setGoal={(g) => set({ goal: g })} />
              <LandingCard data={data} />
            </>)}
            <Limitations data={data} />
          </>)}
    </div>
  );
}

function Kpis({ data }: { data: AiTrafficReport }) {
  const { ai, organic, all } = data;
  const vsOrganic = (v: string) => (organic.sessions ? `organic search: ${v}` : 'no organic search to compare');
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <Kpi label="Visits from AI" value={fmtNum(ai.sessions)} sub={`${fmtRate(ratio(ai.sessions, all.sessions))} of all visits`} />
      <Kpi label="Visitors" value={fmtNum(ai.visitors)} sub="people, each counted once" />
      <Kpi label="Pages per visit" value={fmtPpv(ai.pageviewsPerSession)} sub={vsOrganic(fmtPpv(organic.pageviewsPerSession))} />
      <Kpi label="Bounce rate" value={fmtRate(ai.bounceRate)} sub={vsOrganic(fmtRate(organic.bounceRate))}
        tip="Visits that viewed one page and clicked nothing." />
      <Kpi label={data.goal ? `Converted: ${data.goal.name}` : 'Conversions'} value={data.goal ? fmtRate(ai.conversionRate) : '–'}
        sub={data.goal ? `${fmtNum(ai.conversions ?? 0)} visits; all traffic: ${fmtRate(all.conversionRate)}` : 'no goal'} />
    </div>
  );
}

const fmtPpv = (v: number | null) => (v == null ? '–' : v.toFixed(1));

function SeriesChart({ data }: { data: AiTrafficReport }) {
  const times = data.series.map((s) => Date.parse(s.t));
  const series = data.sources.map((s, i) => ({
    key: s.key, label: s.label, color: COLORS[i % COLORS.length], values: data.series.map((p) => p.sessions[s.key as keyof typeof p.sessions] ?? 0),
  }));
  return <TimeChart times={times} series={series} mode="bars" height={220} bucketMs={data.bucketSeconds * 1000} />;
}

// ---------------------------------------------------------------- per assistant

const COLS = 'grid-cols-[minmax(170px,1.6fr)_repeat(7,minmax(70px,0.7fr))_minmax(200px,1.5fr)]';

function SourcesCard({ data, goals, goalId, setGoal }: { data: AiTrafficReport; goals: Goal[]; goalId: string | undefined; setGoal: (g: string | null) => void }) {
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="By assistant" sub="Each assistant’s visits, and what visitors did, next to organic search and all traffic."
        right={goals.length > 0 && (
          <label className="flex items-center gap-2 text-[12px] text-muted">Goal
            <select className="field !h-8 !w-auto !py-0 text-[12.5px]" value={goalId ?? 'none'}
              onChange={(e) => setGoal(e.target.value === goals[0]?.id ? null : e.target.value)}>
              {goals.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              <option value="none">No goal</option>
            </select>
          </label>)} />
      <div className="min-w-[1080px]">
        <div className={`grid ${COLS} gap-4 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
          <span>Source</span>
          {['Visits', 'Share', 'Visitors', 'Pages/visit', 'Avg. time', 'Bounced', 'Converted'].map((h) => <span key={h} className="text-right">{h}</span>)}
          <span className="pl-2">Open with this filter</span>
        </div>
        {data.sources.map((r) => <SourceRow key={r.key} r={r} all={data.all} filter={{ field: 'aiSource', op: 'eq', value: r.key }} ai={r.key} />)}
        <SourceRow r={data.ai} all={data.all} filter={{ field: 'aiSource', op: 'set' }} ai="any" strong />
        <SourceRow r={data.organic} all={data.all} muted />
        <SourceRow r={data.all} all={data.all} muted />
      </div>
      <p className="px-4 py-2.5 text-[11.5px] text-faint">
        Organic search is a visit from Google, Bing, DuckDuckGo, Ecosia, Brave, Yahoo, Yandex or Baidu without an ad click. Avg. time runs from a visit’s first to its last event.
      </p>
    </Card>
  );
}

function SourceRow({ r, all, filter, ai, strong, muted }: { r: AiTrafficRow; all: AiTrafficRow; filter?: Filter; ai?: string; strong?: boolean; muted?: boolean }) {
  const { project } = useProject(); const route = useRoute();
  const withFilter = (page: string) => '#' + pageHref(project.id, page, route.params, { [FILTER_PARAM.events]: JSON.stringify(mergeFilters(currentFilters('events'), [filter!])) });
  return (
    <div className={cn(`grid ${COLS} items-center gap-4 border-b border-line/60 px-4 py-2.5 text-[13px]`, strong && 'border-t border-line bg-[var(--hl)]', muted && 'text-muted')}>
      <span className={cn('min-w-0 truncate', !muted && 'font-medium')}>{r.label}</span>
      <span className="text-right tnum">{fmtNum(r.sessions)}</span>
      <span className="text-right tnum text-muted">{fmtRate(ratio(r.sessions, all.sessions))}</span>
      <span className="text-right tnum text-muted">{fmtNum(r.visitors)}</span>
      <span className="text-right tnum">{fmtPpv(r.pageviewsPerSession)}</span>
      <span className="text-right tnum text-muted">{fmtMs(r.avgDurationMs)}</span>
      <span className="text-right tnum">{fmtRate(r.bounceRate)}</span>
      <span className="text-right tnum">{r.conversionRate == null ? '–' : fmtRate(r.conversionRate)}</span>
      <span className="flex gap-3 pl-2 text-[12px]">
        {filter && ai ? (<>
          <a className="text-accent hover:underline" href={withFilter('overview')}>Overview</a>
          <a className="text-accent hover:underline" href={withFilter('goals')}>Goals</a>
          <a className="text-accent hover:underline" href={'#' + pageHref(project.id, 'recordings', route.params, { ai })}>Recordings</a>
        </>) : null}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- landing pages

function LandingCard({ data }: { data: AiTrafficReport }) {
  const rows = data.landingPages.slice(0, 15).map((p) => ({
    key: p.path, label: p.path, value: p.sessions,
    sub: <>mostly {aiSourceLabel(p.source)}, {fmtRate(ratio(p.bounces, p.sessions))} bounced{p.conversions != null ? `, ${fmtRate(ratio(p.conversions, p.sessions))} converted` : ''}</>,
  }));
  return (
    <Card>
      <CardHeader title="Where AI visits land" sub="The page each visit from an AI assistant started on, with the assistant that sent most of them." />
      <BarList rows={rows} mono color="var(--s1)" />
    </Card>
  );
}

// ---------------------------------------------------------------- limits

function Limitations({ data }: { data: AiTrafficReport }) {
  return (
    <Card className="p-4">
      <h3 className="flex items-center gap-1.5 text-[13px] font-semibold tracking-tight"><Info size={14} className="text-faint" />What these numbers can’t show</h3>
      <ul className="mt-2 space-y-1.5 text-[12.5px] text-muted">
        {data.limitations.map((l): ReactNode => <li key={l} className="flex gap-2"><span className="text-faint">–</span><span>{l}</span></li>)}
      </ul>
    </Card>
  );
}
