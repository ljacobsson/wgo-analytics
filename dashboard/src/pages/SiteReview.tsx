import { ScanSearch } from 'lucide-react';
import { useFeatures, useMe, useSiteReviewSettings } from '../api/hooks';
import { useProject } from '../lib/project';
import { useRoute, useSetParams } from '../lib/router';
import { Card, EmptyState, ErrorState, Segmented, Skeleton } from '../ui/kit';
import { History } from './siteReview/History';
import { Report } from './siteReview/Report';
import { Setup } from './siteReview/Setup';

/**
 * Site review: an agent renders the project's public website in headless Chrome, combines it with the traffic and
 * lists improvements. Opt-in: an admin turns Site reviews on for the install (Me.features.siteReview).
 */
type Tab = 'report' | 'history' | 'setup';
const TABS: Array<{ value: Tab; label: string }> = [{ value: 'report', label: 'Report' }, { value: 'history', label: 'History' }, { value: 'setup', label: 'Setup' }];

export function SiteReviewPage() {
  const { project } = useProject();
  const on = useFeatures().siteReview;
  const admin = !!useMe().data?.admin;
  const route = useRoute();
  const set = useSetParams();
  const raw = route.params.get('tab');
  const tab: Tab = raw === 'history' || raw === 'setup' ? raw : 'report';
  const settings = useSiteReviewSettings(project.id, on);

  if (!on) {
    return (
      <div className="mx-auto max-w-[920px]">
        <Card>
          <EmptyState icon={<ScanSearch size={22} />} title="Site reviews are off">
            An agent can open your public website, check it against your traffic and list what to improve: typos, search and AI-answer visibility, conversion and more.{' '}
            {admin
              ? <>Turn it on under Site reviews on the <a className="text-accent hover:underline" href={`#/p/${project.id}/fix-agent`}>GitHub Agent page</a>.</>
              : 'An admin of this WGO turns it on on the GitHub Agent page.'}
          </EmptyState>
        </Card>
      </div>
    );
  }
  if (settings.isError) return <ErrorState error={settings.error} retry={() => settings.refetch()} />;
  if (settings.isPending) return <div className="mx-auto max-w-[1100px] space-y-3"><Skeleton className="h-9 w-64" /><Skeleton className="h-32" /><Skeleton className="h-48" /></div>;
  const s = settings.data;
  if (!s.origin) {
    return (
      <div className="mx-auto max-w-[920px]">
        <Card>
          <EmptyState icon={<ScanSearch size={22} />} title="No public website found yet">
            WGO picks the project’s public site once a day: the public address with the most pageviews. Nothing can be reviewed until it has one, so check back after the site has had some traffic.
          </EmptyState>
        </Card>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-[1100px] space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented<Tab> value={tab} onChange={(t) => set({ tab: t === 'report' ? null : t, })} options={TABS} />
        <span className="ml-auto text-[12px] text-faint">Reviewing <a className="text-accent hover:underline" href={s.origin} target="_blank" rel="noreferrer">{s.origin}</a></span>
      </div>
      {tab === 'report' && <Report settings={s} />}
      {tab === 'history' && <History settings={s} />}
      {tab === 'setup' && <Setup settings={s} />}
    </div>
  );
}
