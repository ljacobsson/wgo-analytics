import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { ArrowUpRight, Hourglass } from 'lucide-react';
import { ApiError } from '../api/client';
import { useDemoState } from '../api/hooks';
import type { DemoState, Project } from '../api/contract';
import { clearDemoToken, DEMO_RANGE, DemoCtx, DEMO_TOKEN, isDemoPage } from '../lib/demo';
import { demoTrack } from '../lib/demoTrack';
import { ProjectCtx } from '../lib/project';
import { navigate, useRoute } from '../lib/router';
import { cn } from '../lib/format';
import { LiveProvider } from '../live/LiveProvider';
import { Shell } from '../shell/Shell';
import { LogoMark } from '../ui/Logo';
import { Skeleton, ToastProvider } from '../ui/kit';
import { Overview } from '../pages/Overview';
import { LivePage } from '../pages/LivePage';
import { EventsPage } from '../pages/Events';
import { ClicksPage } from '../pages/Clicks';
import { RecordingsPage } from '../pages/Recordings';
import { RecordingPlayerPage } from '../pages/RecordingPlayer';
import { FlowsPage } from '../pages/Flows';
import { ErrorsPage } from '../pages/Errors';
import { NetworkPage } from '../pages/Network';
import { DemoBar } from './DemoBar';
import { DemoProgress } from './DemoProgress';
import { DemoReportPage } from './DemoReport';

/**
 * The Instant Demo: the normal dashboard, read-only, for a temporary project that simulated visitors are browsing.
 * The token in the link (lib/demo.ts) authenticates every request like a kiosk token. The hash is replaced by the
 * project's own routes as soon as the project is known, so the token doesn't stay in the address bar or the history.
 */
const TRY_URL = 'https://wgo-analytics.com/try/';

const is401 = (e: unknown) => e instanceof ApiError && e.status === 401;

export function DemoApp() {
  const demo = useDemoState();
  const expired = !DEMO_TOKEN || is401(demo.error);
  useEffect(() => { if (expired) clearDemoToken(); }, [expired]);

  if (expired) return <Expired />;
  if (!demo.data) {
    return <div className="bg-atmos h-full p-8"><Skeleton className="h-10 w-60" /><Skeleton className="mt-6 h-64" />
      {demo.isError && <p className="mt-4 text-[13px] text-muted">Can’t reach WGO yet. Retrying.</p>}</div>;
  }
  return <ToastProvider><DemoRoot st={demo.data} /></ToastProvider>;
}

function DemoRoot({ st }: { st: DemoState }) {
  const { project } = st;
  const route = useRoute();
  const [seg0, pid, page = 'overview', sub] = route.segments;
  const at = seg0 === 'p' && pid === project.id && isDemoPage(page);
  const active = st.status === 'queued' || st.status === 'running';

  // anything else (the #/demo/<token> link, a page a demo doesn't have) goes to the overview
  useLayoutEffect(() => {
    if (!at) navigate(`/p/${project.id}/overview?range=${DEMO_RANGE}`, true);
  }, [at, project.id]);

  useEffect(() => { document.title = `Demo of ${st.host} · WGO`; }, [st.host]);
  const opened = useRef(false);
  useEffect(() => { if (!opened.current) { opened.current = true; demoTrack('demo_dashboard_opened'); } }, []);
  useEffect(() => { if (at) demoTrack('demo_page_viewed', { page }); }, [at, page]);
  useEffect(() => { if (at && page === 'recordings' && sub) demoTrack('demo_recording_opened'); }, [at, page, sub]);

  const projectCtx = useMemo(() => ({
    // a demo only knows the project's id and name; pages don't need more
    project: { id: project.id, name: project.name, role: 'member', writeKey: '', createdAt: st.createdAt, retention: { days: 14, defaultDays: 14, maxDays: 14 }, devTraffic: { hosts: [] } } as Project,
    projects: [], email: '',
  }), [project.id, project.name, st.createdAt]);
  const demoCtx = useMemo(() => ({ state: st, active }), [st, active]);

  const body = (() => {
    switch (page) {
      case 'report': return <DemoReportPage />;
      case 'live': return <LivePage />;
      case 'events': return <EventsPage />;
      case 'clicks': return <ClicksPage />;
      case 'recordings': return sub ? <RecordingPlayerPage sessionId={decodeURIComponent(sub)} /> : <RecordingsPage />;
      case 'flows': return <FlowsPage />;
      case 'errors': return <ErrorsPage />;
      case 'network': return <NetworkPage />;
      default: return <><DemoProgress st={st} /><Overview /></>;
    }
  })();

  return (
    <DemoCtx.Provider value={demoCtx}>
      <ProjectCtx.Provider value={projectCtx}>
        <LiveProvider pid={project.id}>
          <div className="flex h-full flex-col">
            <DemoBar st={st} />
            <div className="min-h-0 flex-1">{at && <Shell page={page}><div key={project.id}>{body}</div></Shell>}</div>
          </div>
        </LiveProvider>
      </ProjectCtx.Provider>
    </DemoCtx.Provider>
  );
}

/** The demo is over (or the link is wrong): the only way forward is a new one. */
function Expired() {
  return (
    <div className="bg-atmos grid h-full place-items-center p-8">
      <div className="max-w-[480px] text-center">
        <div className={cn('mx-auto mb-5 grid h-16 w-16 place-items-center rounded-2xl bg-[var(--hl)] text-muted')}><Hourglass size={28} /></div>
        <h1 className="text-[24px] font-semibold tracking-tight">This demo has expired</h1>
        <p className="mt-3 text-[14px] text-muted">Demos are temporary. Start a new one for your website.</p>
        <a href={TRY_URL} className="mt-6 inline-flex items-center gap-1.5 rounded-lg grad-bg px-4 py-2 text-[13px] font-medium text-white shadow-[0_6px_20px_-6px_rgba(124,108,240,.7)] hover:brightness-110">
          Try it on your website<ArrowUpRight size={14} />
        </a>
        <div className="mt-8 flex justify-center opacity-60"><LogoMark size={24} /></div>
      </div>
    </div>
  );
}

