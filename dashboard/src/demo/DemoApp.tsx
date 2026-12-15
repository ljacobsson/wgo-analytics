import { useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { ArrowUpRight, Hourglass } from 'lucide-react';
import { ApiError } from '../api/client';
import { useDemoState, useGoals, useReplayEvents } from '../api/hooks';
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
import { GoalFunnelPage } from '../pages/GoalFunnel';
import { DemoBar } from './DemoBar';
import { DemoProgress } from './DemoProgress';
import { DemoReportPage } from './DemoReport';
import { ReplayStage } from './ReplayStage';
import { replayRange, runRange, useReplayClock } from './replay';

/**
 * The Instant Demo: the normal dashboard, read-only, for a temporary project that simulated visitors are browsing.
 * The token in the link (lib/demo.ts) authenticates every request like a kiosk token. The hash is replaced by the
 * project's own routes as soon as the project is known, so the token doesn't stay in the address bar or the history.
 */
const TRY_URL = 'https://wgo-analytics.com/try/';

const NO_EVENTS: import('../api/contract').LiveEvent[] = [];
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
  // a shared replay (DemoState.replay) opens on its stage (ReplayStage), which only it has
  const stage = st.replay && page === 'replay';
  const at = seg0 === 'p' && pid === project.id && (isDemoPage(page) || stage);
  const active = st.status === 'queued' || st.status === 'running';

  // anything else (the #/demo/<token> link, a page a demo doesn't have) goes to the overview, or the replay's stage
  useLayoutEffect(() => {
    if (!at) navigate(st.replay ? `/p/${project.id}/replay` : `/p/${project.id}/overview?range=${DEMO_RANGE}`, true);
  }, [at, project.id, st.replay]);

  // what the pages show: the run up to the replay's position, a finished run's own window, or (while the visitors
  // browse) the time picker's last hour
  const clock = useReplayClock(st, st.replay);
  const { t0, t1, at: clockAt, restart, round } = clock;
  const replay = useMemo(() => (st.replay ? { t0, t1, at: clockAt, restart, round } : undefined), [st.replay, t0, t1, clockAt, restart, round]);
  const finished = st.status === 'done' || st.status === 'failed';
  const fixed = st.replay ? replayRange(st, clock.now) : finished ? runRange(st) : undefined;
  const range = useMemo(() => fixed, [fixed?.from, fixed?.to]); // eslint-disable-line react-hooks/exhaustive-deps
  const watchAgain = () => { restart(); demoTrack('demo_replay_restarted'); navigate(`/p/${project.id}/replay`); };

  // the replay's live feed: the run's own events, played back by the clock instead of a connection
  const events = useReplayEvents(project.id, useMemo(() => runRange(st), [st.id, st.firstDataAt, st.finishedAt]), st.replay); // eslint-disable-line react-hooks/exhaustive-deps
  const roundRef = useRef(round);
  roundRef.current = round;
  const liveReplay = useMemo(() => (st.replay ? { events: events.data ?? NO_EVENTS, clock: () => ({ at: clockAt(), round: roundRef.current }) } : null), [st.replay, events.data, clockAt]);

  useEffect(() => { document.title = `${st.replay ? 'Replay' : 'Demo'} of ${st.host} · WGO`; }, [st.host, st.replay]);
  const opened = useRef(false);
  useEffect(() => { if (!opened.current) { opened.current = true; demoTrack(st.replay ? 'demo_replay_opened' : 'demo_dashboard_opened'); } }, [st.replay]);
  useEffect(() => { if (at) demoTrack('demo_page_viewed', { page }); }, [at, page]);
  useEffect(() => { if (at && page === 'recordings' && sub) demoTrack('demo_recording_opened'); }, [at, page, sub]);

  const projectCtx = useMemo(() => ({
    // a demo only knows the project's id and name; pages don't need more
    project: { id: project.id, name: project.name, role: 'member', writeKey: '', createdAt: st.createdAt, retention: { days: 14, defaultDays: 14, maxDays: 14 }, devTraffic: { hosts: [] } } as Project,
    projects: [], email: '',
  }), [project.id, project.name, st.createdAt]);
  const demoCtx = useMemo(() => ({ state: st, active, range, replay }), [st, active, range, replay]);

  const body = (() => {
    switch (page) {
      case 'report': return <DemoReportPage />;
      case 'live': return <LivePage />;
      case 'events': return <EventsPage />;
      case 'clicks': return <ClicksPage />;
      case 'recordings': return sub ? <RecordingPlayerPage sessionId={decodeURIComponent(sub)} /> : <RecordingsPage />;
      case 'flows': return <FlowsPage />;
      case 'goals': return <DemoFunnel goalId={sub} />;
      case 'errors': return <ErrorsPage />;
      case 'network': return <NetworkPage />;
      default: return <>{!st.replay && <DemoProgress st={st} />}<Overview /></>;
    }
  })();

  return (
    <DemoCtx.Provider value={demoCtx}>
      <ProjectCtx.Provider value={projectCtx}>
        <LiveProvider pid={project.id} replay={liveReplay}>
          <div className="flex h-full flex-col">
            <DemoBar st={st} replay={replay} now={clock.now} onAgain={watchAgain} />
            <div className="min-h-0 flex-1">
              {at && (stage
                ? <ReplayStage />
                : <Shell page={page}><div key={project.id}>{body}</div></Shell>)}
            </div>
          </div>
        </LiveProvider>
      </ProjectCtx.Provider>
    </DemoCtx.Provider>
  );
}

/** A demo's funnel: the goal its run got when it finished (backend lib/demos.ts demoGoal), or the one asked for. */
function DemoFunnel({ goalId }: { goalId?: string }) {
  const { project } = useContext(ProjectCtx)!;
  const goals = useGoals(project.id);
  const id = goalId ? decodeURIComponent(goalId) : goals.data?.[0]?.id;
  if (id) return <GoalFunnelPage goalId={id} />;
  if (goals.isPending) return <Skeleton className="h-64" />;
  return <p className="text-[13px] text-muted">The visitors saw only the start page, so this demo has no funnel.</p>;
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

