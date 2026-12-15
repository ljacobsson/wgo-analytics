import { AlertTriangle } from 'lucide-react';
import type { CompetitorWatchState } from '../api/contract';
import { useCheckCompetitors, useCompetitorWatch } from '../api/competitors';
import { useProject } from '../lib/project';
import { useRoute, useSetParams } from '../lib/router';
import { Button, Card, ErrorState, Segmented, Skeleton, useToast } from '../ui/kit';
import { Manage } from './competitors/Manage';
import { ProfileDrawer } from './competitors/Profiles';
import { Standing } from './competitors/Standing';
import { ReportView } from './competitors/Report';
import { SettingsCard } from './competitors/Settings';
import { usd } from './competitors/shared';

/**
 * Competitors: WGO reads the sites of the competitors a project watches on a schedule and reports what they changed
 * (backend lib/competitors/). Tabs: the report (?report=id for an earlier one), the watched competitors and suggested
 * ones, where you stand (you and them compared on your market's topics: competitors/Standing.tsx), and the schedule. ?competitor=id opens one's profile.
 */
type Tab = 'report' | 'competitors' | 'standing' | 'settings';
const TABS: Tab[] = ['report', 'competitors', 'standing', 'settings'];

export function CompetitorsPage() {
  const { project } = useProject();
  const q = useCompetitorWatch(project.id);
  const params = useRoute().params;
  const setParams = useSetParams();
  const check = useCheckCompetitors(project.id);
  const toast = useToast();
  if (q.isError) return <ErrorState error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <div className="mx-auto max-w-[920px] space-y-4"><Skeleton className="h-24" /><Skeleton className="h-72" /></div>;
  const s = q.data;
  const t = params.get('tab') as Tab | null;
  const tab: Tab = t && TABS.includes(t) ? t : s.latest ? 'report' : 'competitors';
  const competitor = params.get('competitor');
  const openCompetitor = (id: string) => setParams({ competitor: id });
  const run = () => check.mutate(undefined, {
    onSuccess: () => setParams({ tab: 'report', report: null }),
    onError: (e) => toast({ title: 'Couldn’t check competitors', body: (e as Error).message, tone: 'bad' }),
  });
  return (
    <div className="mx-auto max-w-[920px] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-[13px] text-muted">
          WGO reads your competitors’ websites {s.settings.schedule === 'off' || !s.settings.nextRunAt ? 'when you ask' : s.settings.schedule === 'daily' ? 'every day' : s.settings.schedule === 'weekly' ? 'every week' : 'every month'} and keeps what they say: products, prices, offers, claims, integrations and customers. Each report shows what changed since the last one.
        </p>
        {s.latest && <Segmented<Tab> value={tab} onChange={(v) => setParams({ tab: v, report: null })} options={[
          { value: 'report', label: 'Report' }, { value: 'competitors', label: 'Competitors' }, { value: 'standing', label: 'Where you stand' }, { value: 'settings', label: 'Settings' },
        ]} />}
      </div>
      {s.ready && (
        <Card className="flex items-start gap-2 px-4 py-3 text-[12.5px] text-muted">
          <AlertTriangle size={14} className="mt-px shrink-0 text-warn" /><span>{s.ready}.</span>
        </Card>
      )}
      {!s.latest ? <Start state={s} onCheck={run} checking={check.isPending} onCompetitor={openCompetitor} />
        : tab === 'report' ? <ReportView state={s} reportId={params.get('report')} onPick={(id) => setParams({ report: id })} onCheck={run} checking={check.isPending} onCompetitor={openCompetitor} />
        : tab === 'competitors' ? <Manage state={s} onCompetitor={openCompetitor} />
        : tab === 'standing' ? <Standing state={s} onCompetitor={openCompetitor} />
        : <SettingsCard state={s} />}
      <ProfileDrawer id={competitor} onClose={() => setParams({ competitor: null })} />
    </div>
  );
}

/** Before the first report: pick the competitors, then start watching. */
function Start({ state, onCheck, checking, onCompetitor }: { state: CompetitorWatchState; onCheck: () => void; checking: boolean; onCompetitor: (id: string) => void }) {
  const n = state.competitors.length;
  const per = state.estimate.perCompetitorUsd;
  return (
    <div className="space-y-4">
      <Card className="px-5 py-5">
        <div className="text-[15px] font-semibold">Keep an eye on your competitors</div>
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-[13px] text-muted">
          <li>Choose who to watch: AI search’s competitors are here already, add others by their website, or have WGO suggest some.</li>
          <li>The first check reads up to {state.settings.maxPages} pages of each site (home, pricing, features, integrations, customers, news) and describes each competitor.</li>
          <li>After that WGO checks them {state.settings.schedule === 'off' ? 'when you ask' : `${state.settings.schedule}`} and reports only what changed, with what it means for you and what you could do.</li>
        </ol>
        {state.canManage && (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button variant="primary" disabled={!n || checking || !!state.ready} title={state.ready ?? (!n ? 'Add a competitor first' : undefined)} onClick={onCheck}>
              {checking ? 'Starting…' : n ? `Start watching ${n} competitor${n === 1 ? '' : 's'}` : 'Start watching'}
            </Button>
            {per != null && n > 0 && <span className="text-[12px] text-faint">The first look costs up to about {usd(per * n + (state.estimate.digestUsd ?? 0))} on {state.model}; later checks cost only when pages changed.</span>}
          </div>
        )}
      </Card>
      <Manage state={state} onCompetitor={onCompetitor} />
    </div>
  );
}
