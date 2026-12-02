import { useEffect } from 'react';
import { useAdsSetup } from '../api/hooks';
import { useProject } from '../lib/project';
import { useRoute, useSetParams } from '../lib/router';
import { Megaphone } from 'lucide-react';
import { Button, Card, EmptyState, ErrorState, Segmented, Skeleton, useToast } from '../ui/kit';
import { Campaigns } from './googleAds/Campaigns';
import { History } from './googleAds/History';
import { Plan } from './googleAds/Plan';
import { Setup } from './googleAds/Setup';

/**
 * Google Ads: which campaigns work (Ads spend next to the WGO goals their visitors reached), and budget plans an agent
 * proposes within a monthly budget, applied to Google Ads by a project owner.
 */
type Tab = 'campaigns' | 'plan' | 'history' | 'setup';
const TABS: Array<{ value: Tab; label: string }> = [
  { value: 'campaigns', label: 'Campaigns' }, { value: 'plan', label: 'Plan' }, { value: 'history', label: 'History' }, { value: 'setup', label: 'Setup' },
];
const isTab = (t: string | null): t is Tab => t === 'campaigns' || t === 'plan' || t === 'history' || t === 'setup';

export function GoogleAdsPage() {
  const { project } = useProject();
  const setup = useAdsSetup(project.id);
  const route = useRoute();
  const set = useSetParams();
  const toast = useToast();

  // back from "Sign in with Google": ?googleads=connected|cancelled|scopes|error
  const result = route.params.get('googleads');
  useEffect(() => {
    if (!result) return;
    if (result === 'connected') toast({ title: 'Google account connected', body: 'Now pick the Google Ads account', tone: 'good' });
    else if (result === 'cancelled') toast({ title: 'Sign-in cancelled', body: 'Google Ads wasn’t connected', tone: 'bad' });
    else if (result === 'scopes') toast({ title: 'Google Ads access wasn’t granted', body: 'Tick the Google Ads box on Google’s consent screen', tone: 'bad' });
    else if (result === 'error') toast({ title: 'Connecting Google failed', body: 'Try again', tone: 'bad' });
    set(result === 'connected' ? { googleads: null, tab: 'setup' } : { googleads: null });
    void setup.refetch();
  }, [result]); // eslint-disable-line react-hooks/exhaustive-deps

  if (setup.isError) return <ErrorState error={setup.error} retry={() => setup.refetch()} />;
  if (!setup.data) return <div className="mx-auto max-w-[1100px] space-y-3"><Skeleton className="h-9 w-64" /><Skeleton className="h-32" /><Skeleton className="h-48" /></div>;
  const s = setup.data;
  const raw = route.params.get('tab');
  const tab: Tab = isTab(raw) ? raw : s.connection?.customerId ? 'campaigns' : 'setup';
  const needAccount = !s.connection?.customerId;
  return (
    <div className="mx-auto max-w-[1100px] space-y-4">
      <Segmented<Tab> value={tab} onChange={(t) => set({ tab: t, plan: null })} options={TABS} />
      {tab === 'setup' && <Setup setup={s} />}
      {tab === 'campaigns' && needAccount && <NeedAccount />}
      {tab === 'campaigns' && !needAccount && <Campaigns />}
      {tab === 'plan' && <Plan setup={s} />}
      {tab === 'history' && <History setup={s} />}
    </div>
  );
}

function NeedAccount() {
  const set = useSetParams();
  return (
    <Card>
      <EmptyState icon={<Megaphone size={22} />} title="No Google Ads account yet"
        action={<Button variant="primary" onClick={() => set({ tab: 'setup' })}>Go to Setup</Button>}>
        Connect an account to see which campaigns work.
      </EmptyState>
    </Card>
  );
}
