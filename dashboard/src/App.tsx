import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { Project } from './api/contract';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from './auth/cognito';
import { AuthScreens } from './auth/AuthScreens';
import { useMe } from './api/hooks';
import { navigate, useRoute } from './lib/router';
import { ProjectCtx } from './lib/project';
import { Shell } from './shell/Shell';
import { Onboarding } from './pages/Onboarding';
import { LiveProvider } from './live/LiveProvider';
import { Skeleton, ErrorState, ToastProvider } from './ui/kit';
import { Overview } from './pages/Overview';
import { ProjectsPage } from './pages/Projects';
import { LivePage } from './pages/LivePage';
import { ClicksPage } from './pages/Clicks';
import { ErrorsPage } from './pages/Errors';
import { NetworkPage } from './pages/Network';
import { ReleasesPage } from './pages/Releases';
import { EventsPage } from './pages/Events';
import { RecordingsPage } from './pages/Recordings';
import { RecordingPlayerPage } from './pages/RecordingPlayer';
import { TriggersPage } from './pages/Triggers';
import { GoalsPage } from './pages/Goals';
import { SearchPage } from './pages/Search';
import { AiSearchPage } from './pages/AiSearch';
import { GoogleAdsPage } from './pages/GoogleAds';
import { OutreachPage } from './pages/Outreach';
import { CompetitorsPage } from './pages/Competitors';
import { CompanyContextPage } from './pages/CompanyContext';
import { RetentionPage } from './pages/Retention';
import { FlowsPage } from './pages/Flows';
import { SurveysPage } from './pages/Surveys';
import { DatasetsPage } from './pages/Datasets';
import { FlagsPage } from './pages/Flags';
import { ExperimentsPage } from './pages/Experiments';
import { SiteReviewPage } from './pages/SiteReview';
import { GoalFunnelPage } from './pages/GoalFunnel';
import { TracesPage } from './pages/Traces';
import { LlmPage } from './pages/Llm';
import { ArchitecturePage } from './pages/Architecture';
import { LogsPage } from './pages/Logs';
import { MetricsPage } from './pages/Metrics';
import { SettingsPage } from './pages/Settings';
import { WidgetPage } from './pages/Widget';
import { KiosksPage } from './pages/Kiosks';
import { UptimePage } from './pages/Uptime';
import { LighthousePage } from './pages/Lighthouse';
import { CostsPage } from './pages/Costs';
import { UsagePage } from './pages/Usage';
import { GithubAgentPage } from './pages/FixAgentAdmin';
import { PullRequestsPage } from './pages/PullRequests';
import { AgentActivityPage } from './pages/AgentActivity';
import { AgentWorkspacePage, ScratchpadAlone, ScratchpadPage } from './pages/AgentWorkspace';
import { McpPage } from './pages/Mcp';
import { GetStartedPage } from './pages/GetStarted';
import { OtelDocs } from './docs/OtelDocs';
import { LlmDocs } from './docs/LlmDocs';
import { Docs } from './docs/Docs';
import { DashboardsPage } from './dashboards/DashboardsPage';
import { DashboardPage } from './dashboards/DashboardPage';
import { SummariesRoute } from './pages/summaries/SummariesPage';
import { WelcomePage, WorkspacePage } from './pages/Workspace';
import { PlatformWorkspacesPage } from './pages/PlatformWorkspaces';
import { workspacesMode } from './api/workspaces';
import { ConnectPage } from './pages/Connect';

// the SQL editor brings CodeMirror: loaded only when the page is opened
const SqlPage = lazy(() => import('./pages/Sql'));

function Authed({ email }: { email: string }) {
  const me = useMe();
  const route = useRoute();
  const [created, setCreated] = useState<Project | null>(null);
  const [seg0, pid, page = 'overview', sub] = route.segments;
  const projects = me.data?.projects ?? [];
  // the Scratchpad (#/scratchpad[/{session}]) belongs to no project: it keeps the menu of the last one opened
  const pad = seg0 === 'scratchpad';
  const lastPid = useRef<string>(undefined);
  if (seg0 === 'p' && pid) lastPid.current = pid;
  const project = pad ? projects.find((p) => p.id === lastPid.current) ?? projects[0] : projects.find((p) => p.id === pid);

  useEffect(() => {
    if (!me.data) return;
    if (seg0 === 'new' || created || !projects.length) return;
    if (seg0 === 'projects' || seg0 === 'w' || seg0 === 'welcome' || seg0 === 'connect' || pad) return;
    // with several projects, land on the overview of all of them; with one, go straight in
    if (seg0 !== 'p' || !project) navigate(projects.length > 1 ? '/projects' : `/p/${projects[0].id}/overview`, true);
  }, [me.data, seg0, pid, project]); // eslint-disable-line react-hooks/exhaustive-deps

  // an AI assistant's consent page (/mcp/authorize sends the browser here), before anything else the account needs
  if (seg0 === 'connect') return <ConnectPage query={route.params.toString()} email={email} />;
  if (me.isLoading) return <div className="bg-atmos h-full p-8"><Skeleton className="h-10 w-60" /><Skeleton className="mt-6 h-64" /></div>;
  if (me.isError) return <div className="bg-atmos h-full grid place-items-center"><ErrorState error={me.error} retry={() => me.refetch()} /></div>;
  if (pad && !project) return <ScratchpadAlone sub={pid} email={email} />;
  // Workspaces mode: a workspace's settings, and someone without one creates one or joins one they're invited to
  if (workspacesMode()) {
    if (seg0 === 'w' && pid) return <WorkspacePage wid={pid} tab={page === 'overview' ? undefined : page} email={email} />;
    if (seg0 === 'welcome' || (!me.data?.workspaces?.length && !projects.length)) return <WelcomePage email={email} />;
  }
  if (!projects.length || seg0 === 'new' || (created && !pad)) {
    return <Onboarding first={!projects.length} project={created} workspaceId={route.params.get('w')} setProject={setCreated} onBack={() => navigate(`/p/${projects[0].id}/overview`)}
      // a new signup's first project opens on Get started: what to set up next
      onDone={(p) => { setCreated(null); navigate(`/p/${p.id}/${projects.some((x) => x.id !== p.id) ? 'overview' : 'get-started'}`); }} />;
  }
  if (seg0 === 'projects') return <ProjectsPage projects={projects} email={email} />;
  if (!project) return null;

  const body = pad ? <ScratchpadPage sub={pid} home={project} projects={projects} email={email} /> : (() => {
    switch (page) {
      case 'dashboards': return sub ? <DashboardPage id={sub} /> : <DashboardsPage />;
      case 'summaries': return <SummariesRoute sub={sub ?? null} />;
      case 'live': return <LivePage />;
      case 'clicks': return <ClicksPage />;
      case 'errors': return <ErrorsPage />;
      case 'network': return <NetworkPage />;
      case 'releases': return <ReleasesPage />;
      case 'events': return <EventsPage />;
      case 'recordings': return sub ? <RecordingPlayerPage sessionId={decodeURIComponent(sub)} /> : <RecordingsPage />;
      case 'goals': return sub ? <GoalFunnelPage goalId={sub} /> : <GoalsPage />;
      case 'flows': return <FlowsPage />;
      case 'search': return <SearchPage />;
      case 'google-ads': return <GoogleAdsPage />;
      case 'ai-search': return <AiSearchPage />;
      case 'outreach': return <OutreachPage />;
      case 'competitors': return <CompetitorsPage />;
      case 'company-context': return <CompanyContextPage />;
      case 'retention': return <RetentionPage />;
      case 'surveys': return <SurveysPage sub={sub} />;
      case 'datasets': return <DatasetsPage />;
      case 'flags': return <FlagsPage sub={sub} />;
      case 'experiments': return <ExperimentsPage sub={sub} />;
      case 'triggers': return <TriggersPage />;
      case 'architecture': return <ArchitecturePage />;
      case 'traces': return <TracesPage traceId={sub ?? null} />;
      case 'llm': return <LlmPage />;
      case 'logs': return <LogsPage />;
      case 'metrics': return <MetricsPage />;
      case 'settings': return <SettingsPage />;
      case 'widget': return <WidgetPage />;
      case 'kiosks': return <KiosksPage />;
      case 'uptime': return <UptimePage />;
      case 'lighthouse': return <LighthousePage />;
      case 'sql': return <Suspense fallback={<Skeleton className="h-[70vh]" />}><SqlPage /></Suspense>;
      case 'costs': return <CostsPage />;
      case 'usage': return <UsagePage />;
      case 'workspaces': return <PlatformWorkspacesPage />;
      case 'fix-agent': return <GithubAgentPage />;
      case 'site-review': return <SiteReviewPage />;
      case 'pull-requests': return <PullRequestsPage />;
      case 'agent-workspace': return <AgentWorkspacePage sub={sub} />;
      case 'agent-activity': return <AgentActivityPage />;
      case 'mcp': return <McpPage />;
      case 'get-started': return <GetStartedPage />;
      default: return <Overview />;
    }
  })();
  return (
    <ProjectCtx.Provider value={{ project, projects, email }}>
      <LiveProvider pid={project.id}>
        <Shell page={pad ? 'agent-workspace' : page}><div key={project.id}>{body}</div></Shell>
      </LiveProvider>
    </ProjectCtx.Provider>
  );
}

export default function App() {
  const auth = useAuth();
  const qc = useQueryClient();
  const route = useRoute();
  useEffect(() => { if (!auth.signedIn) qc.clear(); }, [auth.signedIn, qc]);
  // Public docs render the same whether or not you're signed in.
  if (route.segments[0] === 'docs') return <ToastProvider>{route.segments[1] === 'opentelemetry' ? <OtelDocs /> : route.segments[1] === 'llm' ? <LlmDocs /> : <Docs />}</ToastProvider>;
  return <ToastProvider>{auth.signedIn ? <Authed email={auth.email ?? ''} /> : <AuthScreens />}</ToastProvider>;
}
