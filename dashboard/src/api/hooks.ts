import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api, ApiError } from './client';
import { isDemo } from '../lib/demo';
import { useContext } from 'react';
import { ProjectCtx } from '../lib/project';
import type {
  Device, DeviceCreated, Kiosk, KioskConfig,
  AiProviderId, AiProviderInput, AiProviderTest, AiSearchInstall, AiTrafficReport, BreakdownRow, ClickRow, ErrorGroup, EventsResponse, GeoResponse, HttpErrorGroup, LogsResponse, Me, Member, MetricInfo,
  MetricSeriesResponse, PageRow, Project, ServiceRow, StatsResponse, Totals, TraceResponse, TraceSummary, VitalsResponse, FieldsResponse, FieldValuesResponse, FilterScope, SlackIntegration, SlackChannel, Destination, DestinationInput, DestinationLevel, Trigger, TriggerInput, TriggerTestResult, SlackSetup, SlackTemplate, SlackWorkspace,
  SavedView, SavedViewInput, Goal, GoalInput, GoalStep, GoalFunnel, FlowMode, FlowsResponse, TopologyResponse, TopologyGroupsResponse, TopologyGroupInput, TopologyHideInput, ConversionsResponse, ClickAlias, RetentionResponse,
  ReleasesResponse, Explanation, ExplainMetric, Filter, UploadKey, FrustrationRow, HeatmapResponse, ScrollmapResponse, HoursResponse,
  UptimeCheck, UptimeCheckInput, UptimeResults, UptimeRunResult, CostsResponse, TriggerPreview, ErrorSuppression, ErrorSuppressionInput, Budget, BudgetInput,
  RecordingsResponse, RecordingResponse, RecordingSettings, RecordingSettingsResponse, RecordingFilters, ProjectSite,
  Dashboard, DashboardInput, DashboardSummary, DashboardTile, MeasureNames, QueryResult, QuerySpec,
  FixRun, FixSettings, FixSettingsInput, GithubAppStatus, GithubManifestForm, GithubRepo, FixAgentAdmin, FixAgentConfigInput, FixTarget, FixTargetInfo, InstallFeatures, InstallSettings,
  SiteCrawl, SiteFinding, SiteFindingCategory, SiteFindingStatus, SiteReview, SiteReviewSettings, SiteReviewSettingsInput, SiteReviewSummary,
} from './contract';
import type { SqlExport, SqlExportRequest, SqlRequest, SqlResult, SqlSchema } from './contract';
import type { Survey, SurveyInput, SurveyResponse, SurveyResponsesPage, SurveyResults } from './contract';
import type { ExperimentResults, Flag, FlagAttribute, FlagEditorLink, FlagInput, FlagKind, FlagUsage } from './contract';
import type { DevTrafficSettings } from './contract';
import type { NavBadges } from './contract';
import type { LighthouseFormFactor, LighthouseOverview, LighthousePage, LighthousePageDetail, LighthouseSettings, LighthouseSettingsInput } from './contract';
import type { ErasureInput, ErasureRequest, ServerKey } from './contract';
import type { Dataset, DatasetDetail, DatasetInput, DatasetListItem, ImportKey, ImportRequest, ImportResult } from './contract';
import type { GoogleAppSettings, SearchQueryRow, SearchReferrers, SearchReport, SearchSetup, SearchSite } from './contract';
import type {
  AiAutofill, AiAutofillInput, AiCitationReport, AiCompetitorCrawl, AiCompetitorCrawls, AiCompetitorReport, AiCompetitorSuggestions, AiPrompt, AiPromptInput, AiResponse, AiSearchEstimate, AiSearchRun, AiSearchRunDetail, AiSearchSettings, AiSearchSettingsInput, AiVisibility,
  AiSuggestionBatch, AiSuggestionState, AiAnalysis, AiAnalysisEstimate, AiOpportunityStatus,
} from './contract';
import type { DemoState } from './contract';
import type { Summary, SummaryConfig, SummaryDeck, SummaryInput, SummaryReport, SummaryRun, SummaryRunSummary, SummarySources } from './contract';
import type { LlmCallsResponse, LlmGroupBy, LlmUsageResponse } from './contract';
import type { AdsAccount, AdsAppSettings, AdsChange, AdsPlan, AdsPlanStatus, AdsReport, AdsSettingsInput, AdsSetup } from './contract';
import { previousWindow, type TimeRange } from '../lib/time';
import { filtersParam, trafficParams, type FieldScope } from '../lib/filters';

const STALE = 20_000;
const base = (pid: string) => `/api/projects/${pid}`;
const rp = (r: Pick<TimeRange, 'from' | 'to'>) => ({ from: r.from, to: r.to });

export const keys = {
  me: ['me'] as const,
  members: (pid: string) => ['members', pid] as const,
  devices: ['devices'] as const,
};

export function useMe() {
  // a demo has no account behind it
  return useQuery({ queryKey: keys.me, queryFn: () => api<Me>('/api/me'), staleTime: 60_000, enabled: !isDemo() });
}

// which filter scope (URL param) applies to each endpoint
const SCOPE: Record<string, FilterScope | undefined> = {
  stats: 'events', hours: 'events', totals: 'events', clicks: 'events', frustration: 'events', heatmap: 'events', scrollmap: 'events', pages: 'events', errors: 'events', 'http-errors': 'events', breakdown: 'events', 'ai-traffic': 'events',
  vitals: 'events', geo: 'events', conversions: 'events', flows: 'events', topology: 'events', releases: 'events', explain: 'events', services: 'spans', traces: 'spans',
  llm: 'llm', 'llm-calls': 'llm',
};

function q<T>(pid: string, name: string, r: TimeRange, path: string, extra: Record<string, string | number | boolean | undefined> = {}, enabled = true) {
  const scope = SCOPE[name];
  const params = scope ? { ...extra, filters: filtersParam(scope), ...(scope === 'events' ? trafficParams() : {}) } : extra;
  return {
    queryKey: [name, pid, r.from, r.to, params] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api<T>(`${base(pid)}/${path}`, { params: { ...rp(r), ...params }, signal }),
    staleTime: STALE, placeholderData: keepPreviousData, enabled,
  };
}
// the comparison window comes from usePreviousTotals, which refreshes far less often
export const useStats = (pid: string, r: TimeRange) => useQuery(q<StatsResponse>(pid, 'stats', r, 'stats', { compare: 0 }));
/** Traffic per hour of the day in the viewer's time zone. */
export const useHours = (pid: string, r: TimeRange) =>
  useQuery(q<HoursResponse>(pid, 'hours', r, 'hours', { tz: Intl.DateTimeFormat().resolvedOptions().timeZone }));
export function usePreviousTotals(pid: string, r: TimeRange) {
  const w = previousWindow(r);
  return useQuery({ ...q<Totals>(pid, 'totals', { ...r, ...w }, 'totals'), queryKey: ['totals', pid, w.from, w.to, filtersParam('events'), trafficParams()] as const, staleTime: 10 * 60_000 });
}
export const useClicks = (pid: string, r: TimeRange) => useQuery(q<ClickRow[]>(pid, 'clicks', r, 'clicks', { limit: 100 }));
export const usePages = (pid: string, r: TimeRange, limit = 10) => useQuery(q<PageRow[]>(pid, 'pages', r, 'pages', { limit }));
export const useFrustration = (pid: string, r: TimeRange) => useQuery(q<FrustrationRow[]>(pid, 'frustration', r, 'frustration', { limit: 100 }));
export const useHeatmap = (pid: string, r: TimeRange, path: string, device: 'desktop' | 'mobile', enabled = true) =>
  useQuery(q<HeatmapResponse>(pid, 'heatmap', r, 'heatmap', { path, device }, !!path && enabled));
export const useScrollmap = (pid: string, r: TimeRange, path: string, device: 'desktop' | 'mobile', enabled = true) =>
  useQuery(q<ScrollmapResponse>(pid, 'scrollmap', r, 'scrollmap', { path, device }, !!path && enabled));
export const useErrors = (pid: string, r: TimeRange) => useQuery(q<ErrorGroup[]>(pid, 'errors', r, 'errors', { limit: 100 }));
export const useHttpErrors = (pid: string, r: TimeRange) => useQuery(q<HttpErrorGroup[]>(pid, 'http-errors', r, 'http-errors', { limit: 100 }));
export const useBreakdown = (pid: string, r: TimeRange, dim: string) => useQuery(q<BreakdownRow[]>(pid, 'breakdown', r, 'breakdown', { dim }));
/** Visits from AI assistants next to organic search and all traffic; conversions on `goalId` when given. */
export const useAiTraffic = (pid: string, r: TimeRange, goalId: string | undefined, enabled = true) =>
  useQuery(q<AiTrafficReport>(pid, 'ai-traffic', r, 'ai-traffic', { goalId }, enabled));
export const useVitals = (pid: string, r: TimeRange) => useQuery(q<VitalsResponse>(pid, 'vitals', r, 'vitals'));
export const useReleases = (pid: string, r: TimeRange) => useQuery(q<ReleasesResponse>(pid, 'releases', r, 'releases'));
/** What a metric's change in the range (vs the window before) comes from. */
export const useExplain = (pid: string, r: TimeRange, spec: { metric: ExplainMetric; where?: Filter[]; goalId?: string; label?: string } | null) =>
  useQuery({ ...q<Explanation>(pid, 'explain', r, 'explain', spec ? { metric: spec.metric, where: spec.where?.length ? JSON.stringify(spec.where) : undefined, goalId: spec.goalId, label: spec.label } : {}, !!spec), placeholderData: undefined, staleTime: 60_000 });
/** Deploys in the range (releases first seen in it), for chart markers. */
export const useReleaseMarkers = (pid: string, r: TimeRange) =>
  useQuery({ queryKey: ['release-markers', pid, r.from, r.to], queryFn: () => api<ReleasesResponse>(`${base(pid)}/releases`, { params: { ...rp(r), markers: 1 } }), staleTime: 60_000, select: (d) => d.markers });
export const useGeo = (pid: string, r: TimeRange) => useQuery(q<GeoResponse>(pid, 'geo', r, 'geo'));
export const useConversions = (pid: string, r: TimeRange) => useQuery(q<ConversionsResponse>(pid, 'conversions', r, 'conversions'));
/** The same-length window before `r`, without sparklines, refreshed far less often (like usePreviousTotals). */
export function usePreviousConversions(pid: string, r: TimeRange) {
  const w = previousWindow(r);
  return useQuery({ ...q<ConversionsResponse>(pid, 'conversions', { ...r, ...w }, 'conversions', { series: 0 }), staleTime: 10 * 60_000 });
}
/**
 * How sessions reach one goal. `steps` previews unsaved funnel steps (undefined = the goal's own). Keyed under
 * 'conversions' so goal edits refetch it too.
 */
export function useGoalFunnel(pid: string, goalId: string, r: TimeRange, steps?: GoalStep[]) {
  const o = q<GoalFunnel>(pid, 'conversions', r, `goals/${goalId}/funnel`, { steps: steps && JSON.stringify(steps) });
  return useQuery({ ...o, queryKey: [...o.queryKey, 'funnel', goalId] as const });
}
/** User flows: pages (and in clicks mode, clicks) one after another from the entry page (or `start`), with exits and errors per step. */
export const useFlows = (pid: string, r: TimeRange, start: string | null, steps: number, mode: FlowMode = 'pages') =>
  useQuery(q<FlowsResponse>(pid, 'flows', r, 'flows', { start: start ?? undefined, steps, mode: mode === 'clicks' ? mode : undefined }));
/** The system's architecture: visitors, sites, services and data stores, with the traffic between them per time bucket. */
export const useTopology = (pid: string, r: TimeRange) => useQuery(q<TopologyResponse>(pid, 'topology', r, 'topology'));
/** The kinds of dependency in the range and how each splits into nodes (with the attributes that could split it). */
export const useTopologyGroups = (pid: string, r: TimeRange, enabled: boolean) => useQuery({
  queryKey: ['topology-groups', pid, r.from, r.to] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => api<TopologyGroupsResponse>(`${base(pid)}/topology-groups`, { params: rp(r), signal }),
  staleTime: STALE, enabled,
});
/** Saves how one kind of dependency splits into nodes (attribute null: the default); the map redraws. */
export function useSetTopologyGroup(pid: string, r: TimeRange) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TopologyGroupInput) => api<TopologyGroupsResponse>(`${base(pid)}/topology-groups`, { method: 'PUT', body: input, params: rp(r) }),
    onSuccess: (d) => qc.setQueryData(['topology-groups', pid, r.from, r.to], d),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ['topology', pid] }), qc.invalidateQueries({ queryKey: ['topology-groups', pid] })]),
  });
}
/** Hides a node from the map until it's discovered again, or shows it again. It leaves the map at once; the map redraws. */
export function useHideTopologyNode(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TopologyHideInput) => api<{ ok: true }>(`${base(pid)}/topology-hidden`, { method: 'PUT', body: input }),
    onMutate: async (input) => {
      if (!input.hidden) return;
      await qc.cancelQueries({ queryKey: ['topology', pid] });
      qc.setQueriesData<TopologyResponse>({ queryKey: ['topology', pid] }, (d) => d && {
        ...d, nodes: d.nodes.filter((n) => n.id !== input.id), edges: d.edges.filter((e) => e.source !== input.id && e.target !== input.id),
      });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['topology', pid] }),
  });
}
export interface RetentionParams { from: string; to: string; period: string; start: string; return: string; split: string }
/** Retention cohorts. Not scoped to the page filters: visitor_days hold their own 400 days, so the page picks its own range. */
export const useRetention = (pid: string, p: RetentionParams) => useQuery({
  queryKey: ['retention', pid, p] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => api<RetentionResponse>(`${base(pid)}/retention`, { params: { ...p }, signal }),
  staleTime: 60_000, placeholderData: keepPreviousData,
});
/** LLM spend, calls and tokens over the range (and the window before), broken down by `groupBy`; the page's llm filters apply. */
export const useLlmUsage = (pid: string, r: TimeRange, groupBy: LlmGroupBy) => useQuery(q<LlmUsageResponse>(pid, 'llm', r, 'llm', { groupBy }));
export interface LlmCallsQuery { kind?: 'model' | 'tool' | 'run'; sort?: 'recent' | 'cost' | 'latency' | 'tokens'; errorsOnly?: boolean; limit?: number }
export const useLlmCalls = (pid: string, r: TimeRange, f: LlmCallsQuery) =>
  useQuery(q<LlmCallsResponse>(pid, 'llm-calls', r, 'llm/calls', { kind: f.kind, sort: f.sort, errorsOnly: f.errorsOnly ? 1 : undefined, limit: f.limit ?? 100 }));
export const useServices = (pid: string, r: TimeRange) => useQuery(q<ServiceRow[]>(pid, 'services', r, 'services'));
export const useMetrics = (pid: string, r: TimeRange) => useQuery(q<MetricInfo[]>(pid, 'metrics', r, 'metrics'));
export const useMetricSeries = (pid: string, r: TimeRange, name: string | null, service: string, agg: string, groupBy: string) =>
  useQuery(q<MetricSeriesResponse>(pid, 'metric-series', r, 'metrics/series', { name: name ?? '', service: service || undefined, agg, groupBy: groupBy || undefined }, !!name));
export const useTraces = (pid: string, r: TimeRange, f: { service?: string; minDurationMs?: number; errorsOnly?: boolean; q?: string }) =>
  useQuery(q<TraceSummary[]>(pid, 'traces', r, 'traces', { limit: 200, ...f }));
/** `at`: any time within the trace (its start, a log record's time), so the API looks in the right day first */
export const useTrace = (pid: string, traceId: string | null, at?: string | null) =>
  useQuery({ queryKey: ['trace', pid, traceId], queryFn: () => api<TraceResponse>(`${base(pid)}/traces/${traceId}`, { params: at ? { at } : {} }), enabled: !!traceId, staleTime: 5 * 60_000 });

export function useEvents(pid: string, r: TimeRange, base_: { type?: string; q?: string; sessionId?: string; fingerprint?: string }, enabled = true, limit = 100) {
  const f = { ...base_, filters: filtersParam('events'), ...trafficParams() };
  return useInfiniteQuery({
    queryKey: ['events', pid, r.from, r.to, f, limit],
    queryFn: ({ pageParam, signal }) => api<EventsResponse>(`${base(pid)}/events`, { params: { from: r.from, to: r.to, ...f, limit, before: pageParam }, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (l) => l.nextBefore ?? undefined,
    staleTime: STALE, placeholderData: keepPreviousData, enabled,
  });
}
export function useLogs(pid: string, r: TimeRange, base_: { severity?: number; service?: string; traceId?: string; q?: string }, live: boolean) {
  const f = { ...base_, filters: filtersParam('logs') };
  return useInfiniteQuery({
    queryKey: ['logs', pid, r.from, r.to, f],
    queryFn: ({ pageParam, signal }) => api<LogsResponse>(`${base(pid)}/logs`, { params: { from: r.from, to: r.to, ...f, limit: 200, before: pageParam }, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (l) => l.nextBefore ?? undefined,
    staleTime: STALE, placeholderData: keepPreviousData, refetchInterval: live ? 3000 : false,
  });
}

/** Warm the cache for a page when the user hovers its nav item. */
export function prefetchPage(qc: QueryClient, pid: string, page: string, r: TimeRange) {
  const pre = (name: string, path: string, params: Record<string, string | number> = {}) =>
    qc.prefetchQuery({ queryKey: [name, pid, r.from, r.to, params], queryFn: () => api(`${base(pid)}/${path}`, { params: { ...rp(r), ...params } }), staleTime: STALE });
  switch (page) {
    case 'overview': pre('stats', 'stats', { compare: 0 }); pre('pages', 'pages', { limit: 10 }); pre('clicks', 'clicks', { limit: 100 }); break;
    case 'clicks': pre('clicks', 'clicks', { limit: 100 }); break;
    case 'goals': pre('conversions', 'conversions'); break;
    case 'errors': pre('errors', 'errors', { limit: 100 }); break;
    case 'network': pre('http-errors', 'http-errors', { limit: 100 }); break;
    case 'traces': pre('services', 'services'); pre('traces', 'traces', { limit: 200 }); break;
    case 'metrics': pre('metrics', 'metrics'); break;
  }
}

// ---------- mutations with optimistic updates ----------
export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api<Project>('/api/projects', { method: 'POST', body: { name } }),
    onSuccess: (p) => qc.setQueryData<Me>(keys.me, (m) => (m ? { ...m, projects: [...m.projects, p] } : m)),
  });
}
export function useRenameProject(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api<Project>(`/api/projects/${pid}`, { method: 'PATCH', body: { name } }),
    onMutate: async (name) => {
      const prev = qc.getQueryData<Me>(keys.me);
      qc.setQueryData<Me>(keys.me, (m) => m && { ...m, projects: m.projects.map((p) => (p.id === pid ? { ...p, name } : p)) });
      return { prev };
    },
    onError: (_e, _v, c) => c?.prev && qc.setQueryData(keys.me, c.prev),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.me }),
  });
}
export function useSetRetention(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (retentionDays: number) => api<Project>(`/api/projects/${pid}`, { method: 'PATCH', body: { retentionDays } }),
    onSuccess: (p) => qc.setQueryData<Me>(keys.me, (m) => m && { ...m, projects: m.projects.map((x) => (x.id === pid ? p : x)) }),
  });
}
export function useSetDevTraffic(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (devTraffic: DevTrafficSettings) => api<Project>(`/api/projects/${pid}`, { method: 'PATCH', body: { devTraffic } }),
    onSuccess: (p) => qc.setQueryData<Me>(keys.me, (m) => m && { ...m, projects: m.projects.map((x) => (x.id === pid ? p : x)) }),
  });
}
export function useRotateKey(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<Project>(`/api/projects/${pid}/rotate-key`, { method: 'POST' }),
    onSuccess: (p) => qc.setQueryData<Me>(keys.me, (m) => m && { ...m, projects: m.projects.map((x) => (x.id === pid ? p : x)) }),
  });
}
export function useDeleteProject(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ ok: true }>(`/api/projects/${pid}`, { method: 'DELETE' }),
    // dropping it from the list sends the app to another project (or onboarding when it was the last one)
    onSuccess: () => qc.setQueryData<Me>(keys.me, (m) => m && { ...m, projects: m.projects.filter((x) => x.id !== pid) }),
  });
}
export const useUploadKey = (pid: string, enabled: boolean) => useQuery({ queryKey: ['upload-key', pid] as const, queryFn: () => api<UploadKey>(`/api/projects/${pid}/upload-key`), enabled, staleTime: Infinity });
export function useRotateUploadKey(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<UploadKey>(`/api/projects/${pid}/rotate-upload-key`, { method: 'POST' }),
    onSuccess: (k) => qc.setQueryData(['upload-key', pid], k),
  });
}
export const useServerKey = (pid: string, enabled: boolean) => useQuery({ queryKey: ['server-key', pid] as const, queryFn: () => api<ServerKey>(`/api/projects/${pid}/server-key`), enabled, staleTime: Infinity });
export function useRotateServerKey(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<ServerKey>(`/api/projects/${pid}/rotate-server-key`, { method: 'POST' }),
    onSuccess: (k) => qc.setQueryData(['server-key', pid], k),
  });
}
export const useImportKey = (pid: string, enabled: boolean) => useQuery({ queryKey: ['import-key', pid] as const, queryFn: () => api<ImportKey>(`/api/projects/${pid}/import-key`), enabled, staleTime: Infinity });
export function useRotateImportKey(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<ImportKey>(`/api/projects/${pid}/rotate-import-key`, { method: 'POST' }),
    onSuccess: (k) => qc.setQueryData(['import-key', pid], k),
  });
}

// ---- datasets (imported data): their tables are in the SQL editor's schema too, so changes refresh it
const datasetsKey = (pid: string) => ['datasets', pid] as const;
const refreshDatasets = (qc: QueryClient, pid: string) => Promise.all([
  qc.invalidateQueries({ queryKey: datasetsKey(pid) }), qc.invalidateQueries({ queryKey: ['dataset', pid] }), qc.invalidateQueries({ queryKey: ['sql-schema', pid] }),
]);
export const useDatasets = (pid: string) => useQuery({ queryKey: datasetsKey(pid), queryFn: ({ signal }) => api<DatasetListItem[]>(`/api/projects/${pid}/datasets`, { signal }) });
export const useDataset = (pid: string, id: string | null) => useQuery({
  queryKey: ['dataset', pid, id] as const, queryFn: ({ signal }) => api<DatasetDetail>(`/api/projects/${pid}/datasets/${id}`, { signal }), enabled: !!id,
});
export function useCreateDataset(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: DatasetInput) => api<Dataset>(`/api/projects/${pid}/datasets`, { method: 'POST', body: input }),
    onSuccess: () => refreshDatasets(qc, pid),
  });
}
export function useUpdateDataset(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<DatasetInput> }) => api<Dataset>(`/api/projects/${pid}/datasets/${id}`, { method: 'PATCH', body: input }),
    onSuccess: () => refreshDatasets(qc, pid),
  });
}
export function useDeleteDataset(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`/api/projects/${pid}/datasets/${id}`, { method: 'DELETE' }),
    onSuccess: () => refreshDatasets(qc, pid),
  });
}
export function useImportRecords(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ImportRequest | unknown[] }) => api<ImportResult>(`/api/projects/${pid}/datasets/${id}/records`, { method: 'POST', body }),
    onSuccess: () => refreshDatasets(qc, pid),
  });
}

/** GDPR requests; polled while one is pending (the maintenance job carries them out within about 15 minutes). */
export const useErasures = (pid: string, enabled: boolean) => useQuery({
  queryKey: ['erasures', pid] as const, queryFn: () => api<ErasureRequest[]>(`/api/projects/${pid}/erasures`), enabled,
  refetchInterval: (q) => (q.state.data?.some((r) => r.status === 'pending') ? 15_000 : false),
});
export function useCreateErasure(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ErasureInput) => api<ErasureRequest>(`/api/projects/${pid}/erasures`, { method: 'POST', body: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['erasures', pid] }),
  });
}
export const useMembers = (pid: string) => useQuery({ queryKey: keys.members(pid), queryFn: () => api<Member[]>(`${base(pid)}/members`), staleTime: 30_000 });
export function useInviteMember(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (email: string) => api<Member>(`${base(pid)}/members`, { method: 'POST', body: { email } }),
    onMutate: async (email) => {
      await qc.cancelQueries({ queryKey: keys.members(pid) });
      const prev = qc.getQueryData<Member[]>(keys.members(pid));
      qc.setQueryData<Member[]>(keys.members(pid), (m = []) => [...m, { email, role: 'member', createdAt: new Date().toISOString() }]);
      return { prev };
    },
    onError: (_e, _v, c) => qc.setQueryData(keys.members(pid), c?.prev),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.members(pid) }),
  });
}
export function useRemoveMember(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (email: string) => api<{ ok: true }>(`${base(pid)}/members/${encodeURIComponent(email)}`, { method: 'DELETE' }),
    onMutate: async (email) => {
      await qc.cancelQueries({ queryKey: keys.members(pid) });
      const prev = qc.getQueryData<Member[]>(keys.members(pid));
      qc.setQueryData<Member[]>(keys.members(pid), (m = []) => m.filter((x) => x.email !== email));
      return { prev };
    },
    onError: (_e, _v, c) => qc.setQueryData(keys.members(pid), c?.prev),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.members(pid) }),
  });
}

// ---------- devices (Android widget) ----------
export const useDevices = () => useQuery({ queryKey: keys.devices, queryFn: () => api<Device[]>('/api/devices'), staleTime: 15_000 });
export function useCreateDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api<DeviceCreated>('/api/devices', { method: 'POST', body: { name } }),
    onSuccess: (r) => qc.setQueryData<Device[]>(keys.devices, (d = []) => [r.device, ...d]),
  });
}
export function useRevokeDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`/api/devices/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: keys.devices });
      const prev = qc.getQueryData<Device[]>(keys.devices);
      qc.setQueryData<Device[]>(keys.devices, (d = []) => d.filter((x) => x.id !== id));
      return { prev };
    },
    onError: (_e, _v, c) => qc.setQueryData(keys.devices, c?.prev),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.devices }),
  });
}

/** `metric` narrows the metrics scope to one OpenTelemetry metric's attributes. */
export const useFields = (pid: string, r: TimeRange, scope: FieldScope, enabled = true, metric?: string) =>
  useQuery({
    queryKey: ['fields', pid, scope, metric, r.from, r.to],
    queryFn: ({ signal }) => api<FieldsResponse>(`${base(pid)}/fields`, { params: { ...rp(r), scope, metric }, signal }),
    staleTime: 5 * 60_000, enabled,
  });
export const useFieldValues = (pid: string, r: TimeRange, scope: FieldScope, field: string, q: string, enabled = true, metric?: string) =>
  useQuery({
    queryKey: ['field-values', pid, scope, metric, field, q, r.from, r.to],
    queryFn: ({ signal }) => api<FieldValuesResponse>(`${base(pid)}/fields/values`, { params: { ...rp(r), scope, field, metric, q: q || undefined }, signal }),
    staleTime: 60_000, placeholderData: keepPreviousData, enabled: enabled && !!field,
  });

// ---------- saved views ----------
const viewsKey = (pid: string) => ['views', pid] as const;
export const useViews = (pid: string, enabled = true) =>
  useQuery({ queryKey: viewsKey(pid), queryFn: () => api<SavedView[]>(`${base(pid)}/views`), staleTime: 60_000, enabled });
export function useSaveView(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: Partial<SavedViewInput> }) =>
      id ? api<SavedView>(`${base(pid)}/views/${id}`, { method: 'PATCH', body: input }) : api<SavedView>(`${base(pid)}/views`, { method: 'POST', body: input }),
    onSettled: () => qc.invalidateQueries({ queryKey: viewsKey(pid) }),
  });
}
export function useDeleteView(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/views/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: viewsKey(pid) });
      qc.setQueryData<SavedView[]>(viewsKey(pid), (cur) => cur?.filter((v) => v.id !== id));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: viewsKey(pid) }),
  });
}

// ---------- click aliases ----------
const aliasesKey = (pid: string) => ['click-aliases', pid] as const;
/** selector → alias, for labelling clicks in event lists. */
export function useClickAliases(pid: string) {
  return useQuery({
    queryKey: aliasesKey(pid), queryFn: () => api<ClickAlias[]>(`${base(pid)}/click-aliases`), staleTime: 5 * 60_000,
    select: (list) => new Map(list.map((a) => [a.selector, a.alias])),
  });
}
/** Sets a selector's alias, or removes it when `alias` is blank. Click rows carry the alias, so they refetch too. */
export function useSetClickAlias(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ selector, alias }: { selector: string; alias: string }): Promise<unknown> =>
      alias.trim()
        ? api<ClickAlias>(`${base(pid)}/click-aliases`, { method: 'POST', body: { selector, alias } })
        : api<{ ok: true }>(`${base(pid)}/click-aliases`, { method: 'DELETE', params: { selector } }),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: aliasesKey(pid) }), qc.invalidateQueries({ queryKey: ['clicks', pid] })]),
  });
}

// ---------- conversion goals ----------
const goalsKey = (pid: string) => ['goals', pid] as const;
export const useGoals = (pid: string) =>
  useQuery({ queryKey: goalsKey(pid), queryFn: () => api<Goal[]>(`${base(pid)}/goals`), staleTime: 60_000 });
/** Goal changes also change every conversions answer, so those refetch too. */
const invalidateGoals = (qc: QueryClient, pid: string) =>
  Promise.all([qc.invalidateQueries({ queryKey: goalsKey(pid) }), qc.invalidateQueries({ queryKey: ['conversions', pid] })]);
export function useSaveGoal(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: Partial<GoalInput> }) =>
      id ? api<Goal>(`${base(pid)}/goals/${id}`, { method: 'PATCH', body: input }) : api<Goal>(`${base(pid)}/goals`, { method: 'POST', body: input }),
    onSettled: () => invalidateGoals(qc, pid),
  });
}
export function useDeleteGoal(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/goals/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: goalsKey(pid) });
      qc.setQueryData<Goal[]>(goalsKey(pid), (cur) => cur?.filter((g) => g.id !== id));
    },
    onSettled: () => invalidateGoals(qc, pid),
  });
}

// ---------- triggers ----------
const triggersKey = (pid: string) => ['triggers', pid] as const;
const integrationsKey = (pid: string) => ['integrations', pid] as const;

export const useTriggers = (pid: string) =>
  useQuery({ queryKey: triggersKey(pid), queryFn: () => api<Trigger[]>(`${base(pid)}/triggers`), staleTime: 15_000 });
export const useIntegrations = (pid: string) =>
  useQuery({ queryKey: integrationsKey(pid), queryFn: () => api<SlackIntegration[]>(`${base(pid)}/integrations`), staleTime: 60_000 });

export function useSaveTrigger(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: Partial<TriggerInput> }) =>
      id ? api<Trigger>(`${base(pid)}/triggers/${id}`, { method: 'PATCH', body: input }) : api<Trigger>(`${base(pid)}/triggers`, { method: 'POST', body: input }),
    onSettled: () => qc.invalidateQueries({ queryKey: triggersKey(pid) }),
  });
}
export function useDeleteTrigger(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/triggers/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: triggersKey(pid) });
      qc.setQueryData<Trigger[]>(triggersKey(pid), (cur) => cur?.filter((t) => t.id !== id));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: triggersKey(pid) }),
  });
}
const suppressionsKey = (pid: string) => ['error-suppressions', pid] as const;
export const useSuppressions = (pid: string, enabled = true) =>
  useQuery({ queryKey: suppressionsKey(pid), queryFn: () => api<ErrorSuppression[]>(`${base(pid)}/error-suppressions`), staleTime: 30_000, enabled });
export function useSaveSuppression(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ErrorSuppressionInput) => api<ErrorSuppression>(`${base(pid)}/error-suppressions`, { method: 'POST', body: input }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: suppressionsKey(pid) }); void qc.invalidateQueries({ queryKey: ['errors', pid] }); },
  });
}
export function useDeleteSuppression(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/error-suppressions/${id}`, { method: 'DELETE' }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: suppressionsKey(pid) }); void qc.invalidateQueries({ queryKey: ['errors', pid] }); },
  });
}
/** The current value of an unsaved threshold/anomaly trigger (debounced by the query key). */
export function useTriggerPreview(pid: string, input: Partial<TriggerInput> | null) {
  const key = input ? JSON.stringify(input) : '';
  return useQuery({
    queryKey: ['trigger-preview', pid, key], enabled: !!input, staleTime: 30_000, retry: false,
    queryFn: () => api<TriggerPreview>(`${base(pid)}/triggers/preview`, { method: 'POST', body: input! }),
  });
}
export function useTestTrigger(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    // slackTemplate: try a Slack message design before saving it
    mutationFn: (a: string | { id: string; slackTemplate?: SlackTemplate | null }) => {
      const { id, slackTemplate } = typeof a === 'string' ? { id: a, slackTemplate: undefined } : a;
      return api<TriggerTestResult>(`${base(pid)}/triggers/${id}/test`, { method: 'POST', ...(slackTemplate ? { body: { slackTemplate } } : {}) });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: triggersKey(pid) }),
  });
}
export function useDeleteIntegration(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/integrations/${id}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: integrationsKey(pid) }),
  });
}
/**
 * One click: fetch the signed "Add to Slack" URL and go there; Slack asks for a workspace and sends the user back to
 * Triggers. `account` connects the workspace for the user's own channels instead of the project's.
 */
export async function startSlackInstall(pid: string, level: DestinationLevel = 'project'): Promise<void> {
  const { url } = await api<{ url: string }>(`${base(pid)}/slack/install`, { params: { level } });
  window.location.assign(url);
}

// ---------- saved destinations (the project's and the user's own) ----------
const destinationsKey = (pid: string) => ['destinations', pid] as const;
/** The project's destinations, then the user's own: what a trigger here can pick. */
export const useDestinations = (pid: string) =>
  useQuery({ queryKey: destinationsKey(pid), queryFn: () => api<Destination[]>(`${base(pid)}/destinations`), staleTime: 60_000 });
const destinationPath = (pid: string, level: DestinationLevel, id?: string) =>
  `${level === 'account' ? '/api/destinations' : `${base(pid)}/destinations`}${id ? `/${id}` : ''}`;
/** Account destinations show up in every project, and project Slack channels in the old integrations list. */
const invalidateDestinations = (qc: ReturnType<typeof useQueryClient>, pid: string) => {
  void qc.invalidateQueries({ queryKey: ['destinations'] });
  void qc.invalidateQueries({ queryKey: ['slack-setup'] }); // workspaces count their channels
  void qc.invalidateQueries({ queryKey: integrationsKey(pid) });
  void qc.invalidateQueries({ queryKey: triggersKey(pid) });
};
export function useSaveDestination(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, level, input }: { id?: string; level: DestinationLevel; input: Partial<DestinationInput> }) =>
      api<Destination>(destinationPath(pid, level, id), { method: id ? 'PATCH' : 'POST', body: input }),
    onSettled: () => invalidateDestinations(qc, pid),
  });
}
export function useDeleteDestination(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, level }: { id: string; level: DestinationLevel }) => api<{ ok: true }>(destinationPath(pid, level, id), { method: 'DELETE' }),
    onSettled: () => invalidateDestinations(qc, pid),
  });
}
export const useTestDestination = (pid: string) =>
  useMutation({ mutationFn: ({ id, level }: { id: string; level: DestinationLevel }) => api<TriggerTestResult>(`${destinationPath(pid, level, id)}/test`, { method: 'POST' }) });

const slackKey = (pid: string) => ['slack-setup', pid] as const;
export const useSlackSetup = (pid: string) =>
  useQuery({ queryKey: slackKey(pid), queryFn: () => api<SlackSetup>(`${base(pid)}/slack`), staleTime: 60_000 });
/**
 * Connects a Slack workspace with a bot token: the project's, or your own (`account`). Resolves once the setup is
 * refetched, so the new workspace is in it.
 */
export function useConnectSlackToken(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { token: string; level: DestinationLevel }) => api<SlackWorkspace>(`${base(pid)}/slack/workspaces`, { method: 'POST', body: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['slack-setup'] }), // your own workspaces show in every project
  });
}
/** Channels WGO can post to in a connected workspace (public ones, and private ones its bot was invited to). */
export const useSlackChannels = (pid: string, workspaceId: string | null) =>
  useQuery({
    queryKey: ['slack-channels', pid, workspaceId], enabled: !!workspaceId, staleTime: 60_000, retry: false,
    queryFn: () => api<SlackChannel[]>(`${base(pid)}/slack/workspaces/${workspaceId}/channels`),
  });
/** Adds a channel as a destination, at its workspace's level (the project's, or the user's own). */
export function useAddSlackChannel(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ workspaceId, channelId }: { workspaceId: string; channelId: string }) =>
      api<Destination>(`${base(pid)}/slack/workspaces/${workspaceId}/channels`, { method: 'POST', body: { channelId } }),
    onSettled: () => invalidateDestinations(qc, pid),
  });
}
export function useDisconnectSlackWorkspace(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (workspaceId: string) => api<SlackSetup>(`${base(pid)}/slack/workspaces/${workspaceId}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['slack-setup'] }), // your own workspaces show in every project
  });
}

// ---------- kiosks (wall displays) ----------
const kiosksKey = (pid: string) => ['kiosks', pid] as const;
/** Polled while the page is open, so a screen's online status stays current. */
export const useKiosks = (pid: string, poll = false) =>
  useQuery({ queryKey: kiosksKey(pid), queryFn: () => api<Kiosk[]>(`${base(pid)}/kiosks`), staleTime: 10_000, refetchInterval: poll ? 15_000 : false });
export function useCreateKiosk(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string; config?: Partial<KioskConfig> }) => api<Kiosk>(`${base(pid)}/kiosks`, { method: 'POST', body: input }),
    onSuccess: (k) => qc.setQueryData<Kiosk[]>(kiosksKey(pid), (l = []) => [...l, k]),
  });
}
export function useUpdateKiosk(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: { id: string; name?: string; config?: Partial<KioskConfig>; reload?: boolean }) =>
      api<Kiosk>(`${base(pid)}/kiosks/${id}`, { method: 'PATCH', body: input }),
    onSuccess: (k) => qc.setQueryData<Kiosk[]>(kiosksKey(pid), (l = []) => l.map((x) => (x.id === k.id ? k : x))),
  });
}
export function useRotateKiosk(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<Kiosk>(`${base(pid)}/kiosks/${id}/rotate`, { method: 'POST' }),
    onSuccess: (k) => qc.setQueryData<Kiosk[]>(kiosksKey(pid), (l = []) => l.map((x) => (x.id === k.id ? k : x))),
  });
}
export function useDeleteKiosk(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/kiosks/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: kiosksKey(pid) });
      qc.setQueryData<Kiosk[]>(kiosksKey(pid), (l) => l?.filter((x) => x.id !== id));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: kiosksKey(pid) }),
  });
}

// ---------- session recordings ----------
export function useRecordings(pid: string, r: TimeRange, f: RecordingFilters = {}) {
  return useInfiniteQuery({
    queryKey: ['recordings', pid, r.from, r.to, f],
    queryFn: ({ pageParam, signal }) => api<RecordingsResponse>(`${base(pid)}/recordings`, { params: { from: r.from, to: r.to, limit: 50, before: pageParam, ...f }, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (l) => l.nextBefore ?? undefined,
    staleTime: STALE, placeholderData: keepPreviousData,
  });
}
/** A whole recording: the API sends it in parts of a few MB, fetched one after another. */
export function useRecording(pid: string, sessionId: string, enabled = true) {
  return useQuery({ enabled, ...recordingQuery(pid, sessionId) });
}
/** The query of a whole recording, for useQueries (the replay's stage loads several). */
export function recordingQuery(pid: string, sessionId: string) {
  return {
    queryKey: ['recording', pid, sessionId] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const first = await api<RecordingResponse>(`${base(pid)}/recordings/${encodeURIComponent(sessionId)}`, { signal });
      let next = first.nextAfter;
      for (let i = 0; next && i < 40; i++) {
        const page = await api<RecordingResponse>(`${base(pid)}/recordings/${encodeURIComponent(sessionId)}`, { params: { after: next }, signal });
        first.chunks.push(...page.chunks);
        next = page.nextAfter;
      }
      return { ...first, nextAfter: next };
    },
    staleTime: 60_000, retry: (n: number, e: unknown) => (e as { status?: number }).status !== 404 && n < 2,
  };
}
export const useRecordingSettings = (pid: string) =>
  useQuery({ queryKey: ['recording-settings', pid], queryFn: () => api<RecordingSettingsResponse>(`${base(pid)}/recording-settings`), staleTime: 15_000, enabled: !isDemo() });
export function useSaveRecordingSettings(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (s: RecordingSettings) => api<RecordingSettingsResponse>(`${base(pid)}/recording-settings`, { method: 'PATCH', body: s }),
    onSuccess: (r) => qc.setQueryData(['recording-settings', pid], r),
  });
}

// ---------- uptime checks ----------
const uptimeKey = (pid: string) => ['uptime', pid] as const;

export const useUptime = (pid: string, r: TimeRange, enabled = true) =>
  useQuery({
    enabled,
    queryKey: [...uptimeKey(pid), r.from, r.to] as const,
    queryFn: ({ signal }) => api<UptimeCheck[]>(`${base(pid)}/uptime`, { params: rp(r), signal }),
    staleTime: 15_000, placeholderData: keepPreviousData, refetchInterval: 60_000,
  });
export const useUptimeResults = (pid: string, id: string | null, r: TimeRange) =>
  useQuery({
    queryKey: ['uptime-results', pid, id, r.from, r.to] as const,
    queryFn: ({ signal }) => api<UptimeResults>(`${base(pid)}/uptime/${id}/results`, { params: rp(r), signal }),
    enabled: !!id, staleTime: 15_000, placeholderData: keepPreviousData,
  });
export function useSaveUptime(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: Partial<UptimeCheckInput> }) =>
      id ? api<UptimeCheck>(`${base(pid)}/uptime/${id}`, { method: 'PATCH', body: input }) : api<UptimeCheck>(`${base(pid)}/uptime`, { method: 'POST', body: input }),
    onSettled: () => qc.invalidateQueries({ queryKey: uptimeKey(pid) }),
  });
}
export function useDeleteUptime(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/uptime/${id}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: uptimeKey(pid) }),
  });
}
export function useRunUptime(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<UptimeRunResult>(`${base(pid)}/uptime/${id}/run`, { method: 'POST' }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: uptimeKey(pid) }); void qc.invalidateQueries({ queryKey: ['uptime-results', pid] }); },
  });
}

// ---------- Lighthouse ----------
const lighthouseKey = (pid: string) => ['lighthouse', pid] as const;
const anyPending = (o: LighthouseOverview | undefined) => !!o?.pages.some((p) => p.pending);

/** The audited pages and settings; polls while audits are queued or running. */
export const useLighthouse = (pid: string, formFactor: LighthouseFormFactor) =>
  useQuery({
    queryKey: [...lighthouseKey(pid), formFactor] as const,
    queryFn: ({ signal }) => api<LighthouseOverview>(`${base(pid)}/lighthouse`, { params: { formFactor }, signal }),
    staleTime: 15_000, placeholderData: keepPreviousData,
    refetchInterval: (q) => (anyPending(q.state.data) ? 5_000 : 120_000),
  });
export const useLighthousePage = (pid: string, id: string | null, formFactor: LighthouseFormFactor, pending = false) =>
  useQuery({
    queryKey: ['lighthouse-page', pid, id, formFactor] as const,
    queryFn: ({ signal }) => api<LighthousePageDetail>(`${base(pid)}/lighthouse/pages/${id}`, { params: { formFactor }, signal }),
    enabled: !!id, staleTime: 15_000, placeholderData: keepPreviousData,
    refetchInterval: pending ? 5_000 : false,
  });
function useLighthouseInvalidate(pid: string) {
  const qc = useQueryClient();
  return () => { void qc.invalidateQueries({ queryKey: lighthouseKey(pid) }); void qc.invalidateQueries({ queryKey: ['lighthouse-page', pid] }); };
}
export function useSaveLighthouseSettings(pid: string) {
  const done = useLighthouseInvalidate(pid);
  return useMutation({
    mutationFn: (input: Partial<LighthouseSettingsInput>) => api<LighthouseSettings>(`${base(pid)}/lighthouse/settings`, { method: 'PATCH', body: input }),
    onSettled: done,
  });
}
export function usePinLighthousePage(pid: string) {
  const done = useLighthouseInvalidate(pid);
  return useMutation({
    mutationFn: (url: string) => api<LighthousePage>(`${base(pid)}/lighthouse/pages`, { method: 'POST', body: { url } }),
    onSettled: done,
  });
}
export function useUnpinLighthousePage(pid: string) {
  const done = useLighthouseInvalidate(pid);
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/lighthouse/pages/${id}`, { method: 'DELETE' }),
    onSettled: done,
  });
}
export function useRunLighthouse(pid: string) {
  const done = useLighthouseInvalidate(pid);
  return useMutation({
    mutationFn: (pageId?: string) => api<{ queued: number }>(`${base(pid)}/lighthouse/run`, { method: 'POST', body: pageId ? { pageId } : {} }),
    onSettled: done,
  });
}
/** Real-visitor Web Vitals of one page (p75), next to its lab numbers. */
export const usePageVitals = (pid: string, r: TimeRange, path: string | null) =>
  useQuery({
    queryKey: ['page-vitals', pid, r.from, r.to, path] as const,
    queryFn: ({ signal }) => api<VitalsResponse>(`${base(pid)}/vitals`, { params: { ...rp(r), filters: JSON.stringify([{ field: 'path', op: 'eq', value: path }]) }, signal }),
    enabled: !!path, staleTime: 60_000, placeholderData: keepPreviousData,
  });

// ---------- budgets ----------
const budgetsKey = ['budgets'] as const;
export const useBudgets = () => useQuery({ queryKey: budgetsKey, queryFn: () => api<Budget[]>('/api/costs/budgets'), staleTime: 30_000, retry: false });
export function useSaveBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: Partial<BudgetInput> }) =>
      id ? api<Budget>(`/api/costs/budgets/${id}`, { method: 'PATCH', body: input }) : api<Budget>('/api/costs/budgets', { method: 'POST', body: input }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: budgetsKey }); void qc.invalidateQueries({ queryKey: ['collection'] }); },
  });
}
export function useDeleteBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`/api/costs/budgets/${id}`, { method: 'DELETE' }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: budgetsKey }); void qc.invalidateQueries({ queryKey: ['collection'] }); },
  });
}
export function useResumeBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<Budget>(`/api/costs/budgets/${id}/resume`, { method: 'POST' }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: budgetsKey }); void qc.invalidateQueries({ queryKey: ['collection'] }); },
  });
}
/** Whether a cost budget stopped collecting this project's data. */
export const useCollection = (pid: string) =>
  useQuery({ queryKey: ['collection', pid] as const, queryFn: () => api<{ paused: boolean }>(`${base(pid)}/collection`), staleTime: 60_000, retry: false, enabled: !isDemo() });
/** The menu's indicators: what's new on each page since `seen` (lib/navSeen.ts), checked every minute. */
export const useNavBadges = (pid: string, seen: Record<string, string>) =>
  useQuery({
    queryKey: ['nav-badges', pid, seen] as const, queryFn: () => api<NavBadges>(`${base(pid)}/nav-badges`, { params: seen }),
    staleTime: 30_000, refetchInterval: 60_000, retry: false, enabled: !isDemo(),
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === pid ? prev : undefined), // keep the counts while a page is marked seen
  });

// ---------- the project's public website (All projects page) ----------
export const useSite = (pid: string) =>
  useQuery({ queryKey: ['site', pid] as const, queryFn: () => api<ProjectSite>(`${base(pid)}/site`), staleTime: 10 * 60_000, retry: false });

/** The homepage screenshot of `day`. A new one is taken at most once a day, so it's kept in localStorage per day. */
export function useSiteImage(pid: string, day: string | null) {
  return useQuery({
    queryKey: ['site-image', pid, day] as const,
    enabled: !!day,
    staleTime: Infinity,
    gcTime: 60 * 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const key = `wgo.site.${pid}`;
      try {
        const hit = JSON.parse(localStorage.getItem(key) ?? 'null') as { day: string; image: string } | null;
        if (hit?.day === day) return hit.image;
      } catch { /* fetch it */ }
      const { image } = await api<{ image: string }>(`${base(pid)}/site/image`, { params: { day: day! }, signal });
      try { localStorage.setItem(key, JSON.stringify({ day, image })); } catch { /* storage full: still shown */ }
      return image;
    },
  });
}

// ---------- what the install costs ----------
export const useCosts = (pid: string) =>
  useQuery({ queryKey: ['costs', pid] as const, queryFn: () => api<CostsResponse>('/api/costs', { params: { pid } }), staleTime: 5 * 60_000, retry: false });

// ---------- custom dashboards ----------
const dashboardsKey = (pid: string) => ['dashboards', pid] as const;
const dashboardKey = (pid: string, id: string) => ['dashboard', pid, id] as const;
export const useDashboards = (pid: string, enabled = true) =>
  useQuery({ queryKey: dashboardsKey(pid), queryFn: () => api<DashboardSummary[]>(`${base(pid)}/dashboards`), staleTime: 30_000, enabled });
/** A kiosk screen polls it, so a member's edits show up on the wall. */
export const useDashboard = (pid: string, id: string, poll?: number, enabled = true) =>
  useQuery({ queryKey: dashboardKey(pid, id), queryFn: () => api<Dashboard>(`${base(pid)}/dashboards/${id}`), staleTime: 30_000, refetchInterval: poll, enabled: enabled && !!id });
export function useCreateDashboard(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: DashboardInput) => api<Dashboard>(`${base(pid)}/dashboards`, { method: 'POST', body: input }),
    onSuccess: (d) => qc.setQueryData(dashboardKey(pid, d.id), d),
    onSettled: () => qc.invalidateQueries({ queryKey: dashboardsKey(pid) }),
  });
}
export function useUpdateDashboard(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<DashboardInput> }) => api<Dashboard>(`${base(pid)}/dashboards/${id}`, { method: 'PATCH', body: input }),
    onSuccess: (d) => qc.setQueryData(dashboardKey(pid, d.id), d),
    onSettled: () => qc.invalidateQueries({ queryKey: dashboardsKey(pid) }),
  });
}
export function useDuplicateDashboard(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<Dashboard>(`${base(pid)}/dashboards/${id}/duplicate`, { method: 'POST' }),
    onSuccess: (d) => qc.setQueryData(dashboardKey(pid, d.id), d),
    onSettled: () => qc.invalidateQueries({ queryKey: dashboardsKey(pid) }),
  });
}
export function useDeleteDashboard(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/dashboards/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: dashboardsKey(pid) });
      qc.setQueryData<DashboardSummary[]>(dashboardsKey(pid), (cur) => cur?.filter((d) => d.id !== id));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: dashboardsKey(pid) }),
  });
}
/** Add one tile below the others ("Add to dashboard"). */
export function useAddTile(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tile }: { id: string; tile: Partial<DashboardTile> }) => api<Dashboard>(`${base(pid)}/dashboards/${id}/tiles`, { method: 'POST', body: tile }),
    onSuccess: (d) => qc.setQueryData(dashboardKey(pid, d.id), d),
    onSettled: () => qc.invalidateQueries({ queryKey: dashboardsKey(pid) }),
  });
}
// ---------- executive summaries ----------
const summariesKey = (pid: string) => ['summaries', pid] as const;
const summaryKey = (pid: string, id: string) => ['summary', pid, id] as const;
const summaryRunsKey = (pid: string, id: string) => ['summary-runs', pid, id] as const;
export const useSummaries = (pid: string) =>
  useQuery({
    queryKey: summariesKey(pid), queryFn: () => api<Summary[]>(`${base(pid)}/summaries`), staleTime: 30_000,
    refetchInterval: (q) => (q.state.data?.some((s) => s.lastRun?.status === 'running') ? 3_000 : false),
  });
export const useSummary = (pid: string, id: string | null) =>
  useQuery({ queryKey: summaryKey(pid, id ?? ''), queryFn: () => api<Summary>(`${base(pid)}/summaries/${id}`), staleTime: 30_000, enabled: !!id });
/** Which sections have data to show (the wizard greys out the others). */
export const useSummarySources = (pid: string) =>
  useQuery({ queryKey: ['summary-sources', pid] as const, queryFn: () => api<SummarySources>(`${base(pid)}/summaries/sources`), staleTime: 5 * 60_000 });
/** The report of an unsaved configuration, computed now (the wizard's last step). */
export const useSummaryPreview = (pid: string, config: SummaryConfig | null) =>
  useQuery({
    queryKey: ['summary-preview', pid, config] as const,
    queryFn: ({ signal }) => api<SummaryReport>(`${base(pid)}/summaries/preview`, { method: 'POST', body: { config }, signal }),
    enabled: !!config, staleTime: 5 * 60_000, retry: false,
  });
export function useSaveSummary(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: SummaryInput }) =>
      api<Summary>(id ? `${base(pid)}/summaries/${id}` : `${base(pid)}/summaries`, { method: id ? 'PATCH' : 'POST', body: input }),
    onSuccess: (s) => qc.setQueryData(summaryKey(pid, s.id), s),
    onSettled: () => qc.invalidateQueries({ queryKey: summariesKey(pid) }),
  });
}
export function useDeleteSummary(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/summaries/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: summariesKey(pid) });
      qc.setQueryData<Summary[]>(summariesKey(pid), (cur) => cur?.filter((s) => s.id !== id));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: summariesKey(pid) }),
  });
}
/** A summary's runs, newest first; polled while one is running. */
export const useSummaryRuns = (pid: string, id: string) =>
  useQuery({
    queryKey: summaryRunsKey(pid, id), queryFn: () => api<SummaryRunSummary[]>(`${base(pid)}/summaries/${id}/runs`), staleTime: 30_000,
    refetchInterval: (q) => (q.state.data?.some((r) => r.status === 'running') ? 3_000 : false),
  });
export const useSummaryRun = (pid: string, id: string, runId: string | null) =>
  useQuery({
    queryKey: ['summary-run', pid, id, runId] as const, queryFn: () => api<SummaryRun>(`${base(pid)}/summaries/${id}/runs/${runId}`),
    enabled: !!runId, staleTime: Infinity,
    refetchInterval: (q) => (q.state.data?.status === 'running' ? 3_000 : false),
  });
export function useStartSummaryRun(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<SummaryRun>(`${base(pid)}/summaries/${id}/runs`, { method: 'POST' }),
    onSettled: (_r, _e, id) => Promise.all([qc.invalidateQueries({ queryKey: summaryRunsKey(pid, id) }), qc.invalidateQueries({ queryKey: summariesKey(pid) })]),
  });
}
/** Downloads a run's PowerPoint: a short-lived link, or (local development) the file itself. */
const DECK_TYPES: Record<string, string> = {
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  html: 'text/html', // mock mode: the slides as a page that opens the print dialog (no Chromium in the browser)
};

/** Downloads a run's slides, as a PowerPoint or a PDF. */
export async function downloadSummaryDeck(pid: string, id: string, runId: string, format: 'pptx' | 'pdf' = 'pptx'): Promise<void> {
  const d = await api<SummaryDeck>(`${base(pid)}/summaries/${id}/runs/${runId}/${format}`, { method: 'POST' });
  const a = document.createElement('a');
  a.download = d.filename;
  let objectUrl: string | null = null;
  if (d.content) {
    const bin = atob(d.content), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    a.href = objectUrl = URL.createObjectURL(new Blob([bytes], { type: DECK_TYPES[d.filename.split('.').pop() ?? ''] ?? 'application/octet-stream' }));
    if (d.filename.endsWith('.html') && window.open(objectUrl, '_blank')) {
      setTimeout(() => URL.revokeObjectURL(objectUrl!), 60_000);
      return;
    }
  } else if (d.url) a.href = d.url;
  else throw new Error(format === 'pdf' ? 'The PDF couldn’t be made' : 'The PowerPoint couldn’t be made');
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl!), 10_000);
}

/** Names for the measure picker: tracked clicks, custom events and OpenTelemetry metrics seen in the last 7 days. */
export const useMeasureNames = (pid: string) =>
  useQuery({ queryKey: ['measures', pid], queryFn: () => api<MeasureNames>(`${base(pid)}/measures`), staleTime: 5 * 60_000 });
/** One generic query (a dashboard tile). `filters` are the dashboard-wide events filters. */
export const useQueryResult = (pid: string, r: Pick<TimeRange, 'from' | 'to'>, spec: QuerySpec | null, filters: string | undefined, traffic: { bots?: string; dev?: string } | undefined, enabled = true) =>
  useQuery({
    queryKey: ['query', pid, r.from, r.to, spec, filters, traffic],
    queryFn: ({ signal }) => api<QueryResult>(`${base(pid)}/query`, { params: { ...rp(r), q: JSON.stringify(spec), filters, ...traffic }, signal }),
    staleTime: STALE, placeholderData: keepPreviousData, enabled: enabled && !!spec,
  });

// ---------- GitHub Agent (only shown when an admin turned it on: Me.features.fixAgent) ----------
export const useGithubApp = (enabled = true) =>
  useQuery({ queryKey: ['github-app'] as const, queryFn: () => api<GithubAppStatus>('/api/github'), enabled, staleTime: 60_000 });
export const githubManifest = (pid: string, org?: string) => api<GithubManifestForm>('/api/github/manifest', { params: { pid, org } });
export const githubInstallUrl = (pid: string) => api<{ url: string }>(`${base(pid)}/fix-settings/install-url`).then((r) => r.url);
export const useFixSettings = (pid: string, enabled = true) =>
  useQuery({ queryKey: ['fix-settings', pid] as const, queryFn: () => api<FixSettings>(`${base(pid)}/fix-settings`), enabled, staleTime: 30_000 });
export const useGithubRepos = (pid: string, enabled: boolean) =>
  useQuery({ queryKey: ['github-repos', pid] as const, queryFn: () => api<GithubRepo[]>(`${base(pid)}/fix-settings/repos`), enabled, staleTime: 60_000, retry: false });
export function useSaveFixSettings(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Partial<FixSettingsInput>) => api<FixSettings>(`${base(pid)}/fix-settings`, { method: 'PATCH', body: input }),
    onSuccess: (s) => qc.setQueryData(['fix-settings', pid], s),
  });
}
const LIVE_RUN = (runs: FixRun[] | undefined) => !!runs?.some((r) => r.status === 'queued' || r.status === 'running');
/** Every 3 s while a run is going, every minute while its pull request is open (to see it merged), else not at all. */
const runsPoll = (runs: FixRun[] | undefined) => (LIVE_RUN(runs) ? 3_000 : runs?.some((r) => r.prState === 'open') ? 60_000 : false);
/** A project's runs (or one error group's), polled while one is going or its pull request is open. */
export const useFixRuns = (pid: string, fingerprint: string | undefined, enabled = true) =>
  useQuery({
    queryKey: ['fix-runs', pid, fingerprint ?? null] as const,
    queryFn: () => api<FixRun[]>(`${base(pid)}/fixes`, { params: { fingerprint, limit: fingerprint ? 10 : 20 } }),
    enabled, staleTime: 5_000,
    refetchInterval: (q) => runsPoll(q.state.data),
  });
/**
 * Every run started in the time range, newest first (the Agent activity page), polled like useFixRuns. A preset range
 * runs up to now (its snapped `to` lags by minutes, which would hide runs just started); a custom one ends at `to`.
 */
export const useAgentActivity = (pid: string, r: TimeRange, enabled = true) =>
  useQuery({
    queryKey: ['fix-runs', pid, 'activity', r.from, r.preset === 'custom' ? r.to : null] as const,
    queryFn: () => api<FixRun[]>(`${base(pid)}/fixes`, { params: { from: r.from, ...(r.preset === 'custom' ? { to: r.to } : {}), limit: 500 } }),
    enabled, staleTime: 5_000, placeholderData: keepPreviousData,
    refetchInterval: (q) => runsPoll(q.state.data),
  });
/** The pull requests the GitHub Agent opened in a project, newest first (Pull requests page and its menu count). */
export const usePullRequests = (pid: string, enabled = true) =>
  useQuery({
    queryKey: ['fix-runs', pid, 'prs'] as const,
    queryFn: () => api<FixRun[]>(`${base(pid)}/fixes`, { params: { pr: 1, limit: 100 } }),
    enabled, staleTime: 30_000, refetchInterval: 60_000, refetchOnMount: 'always',
  });
export function useStartFix(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: Record<string, unknown>) => api<FixRun>(`${base(pid)}/fixes`, { method: 'POST', body: b }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['fix-runs', pid] }); void qc.invalidateQueries({ queryKey: ['errors', pid] }); void qc.invalidateQueries({ queryKey: ['fix-settings', pid] }); void qc.invalidateQueries({ queryKey: ['site-findings', pid] }); void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'competitor-crawls'] }); },
  });
}
export function useCancelFix(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<FixRun>(`${base(pid)}/fixes/${id}/cancel`, { method: 'POST' }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['fix-runs', pid] }); void qc.invalidateQueries({ queryKey: ['errors', pid] }); },
  });
}

/** The GitHub Agent's model for every project (admins). */
export const useFixAgentAdmin = (enabled = true) =>
  useQuery({ queryKey: ['fix-agent-admin'] as const, queryFn: () => api<FixAgentAdmin>('/api/fix-agent'), enabled, staleTime: 30_000, retry: false });
export function useSaveFixAgentAdmin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Partial<FixAgentConfigInput>) => api<FixAgentAdmin>('/api/fix-agent', { method: 'PATCH', body: input }),
    onSuccess: (d) => { qc.setQueryData(['fix-agent-admin'], d); void qc.invalidateQueries({ queryKey: ['fix-settings'] }); void qc.invalidateQueries({ queryKey: keys.me }); },
  });
}
/** The backend error a span or log stands for and its runs, polled like useFixRuns. */
export const useFixTarget = (pid: string, t: Extract<FixTarget, { kind: 'span' | 'log' }>, enabled: boolean) =>
  useQuery({
    queryKey: ['fix-runs', pid, 'for', t] as const,
    queryFn: () => api<FixTargetInfo>(`${base(pid)}/fixes/for`, { params: { ...t } }),
    enabled, staleTime: 5_000, retry: false,
    refetchInterval: (q) => runsPoll(q.state.data?.runs),
  });

// ---------- install-wide switches (admins turn them on in the dashboard) ----------
const NO_FEATURES: InstallFeatures = { fixAgent: false, mcp: false, slackApp: false, siteReview: false, googleAds: false, aiSearch: false };
/**
 * What admins turned on for the whole install. In Workspaces mode, inside a project: also what its workspace's limits
 * allow (Workspace.features).
 */
export function useFeatures(): InstallFeatures {
  const me = useMe().data;
  const wid = useContext(ProjectCtx)?.project?.workspaceId;
  const f = me?.features ?? NO_FEATURES;
  const w = wid ? me?.workspaces?.find((x) => x.id === wid) : undefined;
  if (!w) return f;
  return { ...f, fixAgent: f.fixAgent && w.features.fixAgent, siteReview: f.siteReview && w.features.siteReview, googleAds: f.googleAds && w.features.googleAds, aiSearch: f.aiSearch && w.features.aiSearch };
}
export const useInstall = (enabled = true) =>
  useQuery({ queryKey: ['install'] as const, queryFn: () => api<InstallSettings>('/api/install'), enabled, staleTime: 30_000, retry: false });
function useInstallMutation<T>(fn: (b: T) => Promise<InstallSettings>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => { qc.setQueryData(['install'], d); void qc.invalidateQueries({ queryKey: keys.me }); void qc.invalidateQueries({ queryKey: ['slack-setup'] }); },
  });
}
export const useSetMcp = () => useInstallMutation((enabled: boolean) => api<InstallSettings>('/api/install/mcp', { method: 'PATCH', body: { enabled } }));
export const useSetSlackApp = () => useInstallMutation((b: { clientId: string; clientSecret?: string }) => api<InstallSettings>('/api/install/slack', { method: 'PUT', body: b }));
export const useDeleteSlackApp = () => useInstallMutation((_: void) => api<InstallSettings>('/api/install/slack', { method: 'DELETE' }));

// ---------- AI search (admins: the switch, provider keys and budgets) ----------
const AI_INSTALL = '/api/install/ai-search';
/** The install's AI search providers (admins), or a workspace's (`wid`, Workspaces mode: its owners and admins). */
const aiInstall = (wid?: string) => (wid ? `/api/workspaces/${wid}/ai-search` : AI_INSTALL);
const aiInstallKey = (wid?: string) => (wid ? ['ai-search-install', wid] as const : ['ai-search-install'] as const);
export const useAiSearchInstall = (enabled = true, wid?: string) =>
  useQuery({ queryKey: aiInstallKey(wid), queryFn: () => api<AiSearchInstall>(aiInstall(wid)), enabled, staleTime: 30_000, retry: false });
function useAiInstallMutation<T>(fn: (b: T) => Promise<AiSearchInstall>, wid?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => {
      qc.setQueryData(aiInstallKey(wid), d); void qc.invalidateQueries({ queryKey: keys.me });
      if (wid) void qc.invalidateQueries({ queryKey: ['workspace-ai', wid] });
    },
  });
}
export const useSetAiSearch = () => useAiInstallMutation((enabled: boolean) => api<AiSearchInstall>(AI_INSTALL, { method: 'PATCH', body: { enabled } }));
export const useSaveAiProvider = (wid?: string) =>
  useAiInstallMutation(({ provider, input }: { provider: AiProviderId; input: AiProviderInput }) => api<AiSearchInstall>(`${aiInstall(wid)}/providers/${provider}`, { method: 'PUT', body: input }), wid);
export const useDeleteAiProvider = (wid?: string) => useAiInstallMutation((provider: AiProviderId) => api<AiSearchInstall>(`${aiInstall(wid)}/providers/${provider}`, { method: 'DELETE' }), wid);
export const useTestAiProvider = (wid?: string) =>
  useMutation({
    mutationFn: ({ provider, ...body }: { provider: AiProviderId; apiKey?: string; useGithubAgentKey?: boolean }) =>
      api<AiProviderTest>(`${aiInstall(wid)}/providers/${provider}/test`, { method: 'POST', body }),
  });

// ---------- AI search (a project's settings, questions, runs and what the answers say) ----------
const aiBase = (pid: string) => `${base(pid)}/ai-search`;
const AI_LIVE = (s: AiSearchRun['status'] | undefined) => s === 'queued' || s === 'running';
/** Filters of the answer reports (AiVisibility, AiResponse[]): all optional. */
export interface AiReportFilters { provider?: string; model?: string; topic?: string; language?: string; market?: string; promptId?: string }
/**
 * The window of an answer report. A "last …" range is sent without its end, so the server reads up to now: its `to`
 * is rounded down (resolveRange), and a run's answers come in after it.
 */
type AiWindow = Pick<TimeRange, 'from' | 'to'> & { preset?: TimeRange['preset'] };
const aiParams = (r: AiWindow, f: AiReportFilters) =>
  Object.fromEntries(Object.entries({ from: r.from, ...(r.preset && r.preset !== 'custom' ? {} : { to: r.to }), ...f })
    .filter(([, v]) => v != null && v !== '')) as Record<string, string>;

export const useAiSearchSettings = (pid: string, enabled = true) =>
  useQuery({ queryKey: ['ai-search', pid, 'settings'] as const, queryFn: () => api<AiSearchSettings>(`${aiBase(pid)}/settings`), enabled, staleTime: 30_000 });
export function useSaveAiSearchSettings(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Partial<AiSearchSettingsInput>) => api<AiSearchSettings>(`${aiBase(pid)}/settings`, { method: 'PATCH', body: input }),
    onSuccess: (d) => { qc.setQueryData(['ai-search', pid, 'settings'], d); void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'estimate'] }); },
  });
}

export const useAiPrompts = (pid: string, enabled = true) =>
  useQuery({ queryKey: ['ai-search', pid, 'prompts'] as const, queryFn: () => api<AiPrompt[]>(`${aiBase(pid)}/prompts`), enabled, staleTime: 30_000 });
function useAiPromptMutation<T>(pid: string, fn: (b: T) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'prompts'] }); void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'estimate'] }); },
  });
}
export const useCreateAiPrompt = (pid: string) =>
  useAiPromptMutation(pid, (input: AiPromptInput) => api<AiPrompt>(`${aiBase(pid)}/prompts`, { method: 'POST', body: input }));
export const useUpdateAiPrompt = (pid: string) =>
  useAiPromptMutation(pid, ({ id, input }: { id: string; input: Partial<AiPromptInput> }) => api<AiPrompt>(`${aiBase(pid)}/prompts/${id}`, { method: 'PATCH', body: input }));
export const useDeleteAiPrompt = (pid: string) =>
  useAiPromptMutation(pid, (id: string) => api<{ ok: true }>(`${aiBase(pid)}/prompts/${id}`, { method: 'DELETE' }));

/** Recent runs, polled while one is going; when one finishes, the answers and reports are fetched again. */
export function useAiRuns(pid: string, enabled = true) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['ai-search', pid, 'runs'] as const,
    queryFn: async () => {
      const prev = qc.getQueryData<AiSearchRun[]>(['ai-search', pid, 'runs']);
      const runs = await api<AiSearchRun[]>(`${aiBase(pid)}/runs`, { params: { limit: 20 } });
      const done = (r: AiSearchRun) => !AI_LIVE(r.status);
      const counts = (l: AiSearchRun[] | undefined) => (l ?? []).map((r) => `${r.id}:${r.counts.done + r.counts.failed}`).join();
      if (prev && (counts(prev) !== counts(runs) || prev.filter(done).length !== runs.filter(done).length)) {
        for (const k of ['responses', 'visibility', 'competitors', 'competitor-suggestions', 'settings']) void qc.invalidateQueries({ queryKey: ['ai-search', pid, k] });
      }
      return runs;
    },
    enabled, staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.some((r) => AI_LIVE(r.status)) ? 3_000 : false),
  });
}
export const useAiRun = (pid: string, id: string | null) =>
  useQuery({
    queryKey: ['ai-search', pid, 'run', id] as const, queryFn: () => api<AiSearchRunDetail>(`${aiBase(pid)}/runs/${id}`), enabled: !!id, staleTime: 5_000,
    refetchInterval: (q) => (AI_LIVE(q.state.data?.status) ? 3_000 : false),
  });
/** Suggested questions: the latest batch (polled while it's being made), and with `inputs` what a new one would read. */
export const useAiSuggestions = (pid: string, inputs = false, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'suggestions', inputs] as const,
    queryFn: () => api<AiSuggestionState>(`${aiBase(pid)}/suggestions`, { params: inputs ? { inputs: '1' } : {} }),
    enabled, staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.latest && ['queued', 'running'].includes(q.state.data.latest.status) ? 2_500 : false),
  });
function useAiSuggestionMutation<V, R>(pid: string, fn: (v: V) => Promise<R>, prompts = false) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'suggestions'] });
      // the cost counts towards the project's cap (Setup); an accepted one is a question
      void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'settings'] });
      if (prompts) void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'prompts'] });
    },
  });
}
export const useStartAiSuggestions = (pid: string) =>
  useAiSuggestionMutation(pid, (count: number) => api<AiSuggestionBatch>(`${aiBase(pid)}/suggestions`, { method: 'POST', body: { count } }));
export const useAcceptAiSuggestion = (pid: string) =>
  useAiSuggestionMutation(pid, ({ batchId, suggestionId, edit }: { batchId: string; suggestionId: string; edit?: Partial<AiPromptInput> }) =>
    api<AiPrompt>(`${aiBase(pid)}/suggestions/${batchId}/accept`, { method: 'POST', body: { suggestionId, ...edit } }), true);
export const useRejectAiSuggestion = (pid: string) =>
  useAiSuggestionMutation(pid, ({ batchId, suggestionId }: { batchId: string; suggestionId: string }) =>
    api<AiSuggestionBatch>(`${aiBase(pid)}/suggestions/${batchId}/reject`, { method: 'POST', body: { suggestionId } }));

/** Analyses of the answers, polled while one is going; as one moves on, the reports are fetched again. */
export function useAiAnalyses(pid: string, enabled = true) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['ai-search', pid, 'analyses'] as const,
    queryFn: async () => {
      const prev = qc.getQueryData<AiAnalysis[]>(['ai-search', pid, 'analyses']);
      const list = await api<AiAnalysis[]>(`${aiBase(pid)}/analyses`);
      const key = (l: AiAnalysis[] | undefined) => (l ?? []).map((a) => `${a.id}:${a.status}:${a.counts.done}`).join();
      if (prev && key(prev) !== key(list)) {
        for (const k of ['responses', 'visibility', 'competitors', 'citations', 'settings']) void qc.invalidateQueries({ queryKey: ['ai-search', pid, k] });
      }
      return list;
    },
    enabled, staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.some((a) => AI_LIVE(a.status as AiSearchRun['status'])) ? 3_000 : false),
  });
}
export const useAiAnalysisEstimate = (pid: string, p: { from: string; to: string; classify: boolean }, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'analysis-estimate', p.from, p.to, p.classify] as const,
    queryFn: () => api<AiAnalysisEstimate>(`${aiBase(pid)}/analyses/estimate`, { params: { from: p.from, to: p.to, ...(p.classify ? { classify: '1' } : {}) } }),
    enabled, staleTime: 30_000, placeholderData: keepPreviousData,
  });
export function useStartAiAnalysis(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { from: string; to: string; classify: boolean }) => api<AiAnalysis>(`${aiBase(pid)}/analyses`, { method: 'POST', body }),
    onSuccess: (a) => {
      qc.setQueryData<AiAnalysis[]>(['ai-search', pid, 'analyses'], (l) => [a, ...(l ?? []).filter((x) => x.id !== a.id)]);
      void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'analyses'] });
    },
  });
}

export const useAiEstimate = (pid: string, promptIds: string[] | null, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'estimate', promptIds?.join(',') ?? 'all'] as const,
    queryFn: () => api<AiSearchEstimate>(`${aiBase(pid)}/runs/estimate`, { params: promptIds ? { promptIds: promptIds.join(',') } : {} }),
    enabled, staleTime: 30_000,
  });
export function useStartAiRun(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (promptIds: string[] | null) => api<AiSearchRun>(`${aiBase(pid)}/runs`, { method: 'POST', body: promptIds ? { promptIds } : {} }),
    onSuccess: (r) => {
      qc.setQueryData<AiSearchRun[]>(['ai-search', pid, 'runs'], (l) => [r, ...(l ?? []).filter((x) => x.id !== r.id)]);
      void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'runs'] });
    },
  });
}
export function useCancelAiRun(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<AiSearchRun>(`${aiBase(pid)}/runs/${id}/cancel`, { method: 'POST' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'runs'] }); void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'run'] }); },
  });
}

/** Answers, newest first, a page at a time. */
export const useAiResponses = (pid: string, range: AiWindow, f: AiReportFilters, enabled = true) =>
  useInfiniteQuery({
    queryKey: ['ai-search', pid, 'responses', range.from, range.to, f] as const,
    queryFn: ({ pageParam }) => api<AiResponse[]>(`${aiBase(pid)}/responses`, { params: { ...aiParams(range, f), limit: 20, ...(pageParam ? { before: pageParam } : {}) } }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.length === 20 ? last[last.length - 1].at : null),
    enabled, staleTime: STALE,
  });
/** Particular answers (an AI search finding's refs), whenever they are. */
export const useAiResponsesByIds = (pid: string, ids: string[], enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'responses-by-id', [...ids].sort().join(',')] as const,
    queryFn: () => api<AiResponse[]>(`${aiBase(pid)}/responses`, { params: { ids: ids.slice(0, 20).join(','), limit: 20 } }),
    enabled: enabled && ids.length > 0, staleTime: 5 * 60_000,
  });

/** When the opportunity checks last ran; polls while they run, then refreshes the findings. */
export function useAiOpportunityStatus(pid: string, enabled = true) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['ai-search', pid, 'opportunities'] as const,
    queryFn: async () => {
      const prev = qc.getQueryData<AiOpportunityStatus>(['ai-search', pid, 'opportunities']);
      const next = await api<AiOpportunityStatus>(`${aiBase(pid)}/opportunities/status`);
      if (prev && next.checkedAt !== prev.checkedAt) void qc.invalidateQueries({ queryKey: ['site-findings', pid] });
      return next;
    },
    enabled, staleTime: 10_000,
    refetchInterval: (q) => (q.state.data && aiOpportunitiesChecking(q.state.data) ? 3_000 : false),
  });
}
/** Whether a check started after the last one finished, within the 15 minutes one gets. */
export const aiOpportunitiesChecking = (s: AiOpportunityStatus, now = Date.now()) =>
  !!s.startedAt && (!s.checkedAt || s.checkedAt < s.startedAt) && now - Date.parse(s.startedAt) < 15 * 60_000;
export function useCheckAiOpportunities(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<AiOpportunityStatus>(`${aiBase(pid)}/opportunities/check`, { method: 'POST' }),
    onSuccess: (st) => qc.setQueryData(['ai-search', pid, 'opportunities'], st),
  });
}
export const useAiVisibility = (pid: string, range: AiWindow, f: AiReportFilters = {}, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'visibility', range.from, range.to, f] as const,
    queryFn: ({ signal }) => api<AiVisibility>(`${aiBase(pid)}/visibility`, { params: aiParams(range, f), signal }),
    enabled, staleTime: STALE, placeholderData: keepPreviousData,
  });
export const useAiCompetitors = (pid: string, range: AiWindow, f: AiReportFilters = {}, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'competitors', range.from, range.to, f] as const,
    queryFn: ({ signal }) => api<AiCompetitorReport>(`${aiBase(pid)}/competitors`, { params: aiParams(range, f), signal }),
    enabled, staleTime: STALE, placeholderData: keepPreviousData,
  });
/** Businesses the latest run's answers name that aren't competitors yet; polled while a finished run waits for its scan. */
export const useAiCompetitorSuggestions = (pid: string, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'competitor-suggestions'] as const,
    queryFn: () => api<AiCompetitorSuggestions>(`${aiBase(pid)}/competitor-suggestions`),
    enabled, staleTime: 30_000,
    refetchInterval: (q) => (q.state.data?.scanning ? 10_000 : false),
  });
function useAiCompetitorSuggestionMutation<R>(pid: string, action: 'accept' | 'dismiss') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<R>(`${aiBase(pid)}/competitor-suggestions/${id}/${action}`, { method: 'POST' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'competitor-suggestions'] });
      // an accepted one is a competitor in Setup, compared from the next run on
      if (action === 'accept') for (const k of ['settings', 'competitors']) void qc.invalidateQueries({ queryKey: ['ai-search', pid, k] });
    },
  });
}
export const useAcceptAiCompetitorSuggestion = (pid: string) => useAiCompetitorSuggestionMutation<AiSearchSettings>(pid, 'accept');
export const useDismissAiCompetitorSuggestion = (pid: string) => useAiCompetitorSuggestionMutation<AiCompetitorSuggestions>(pid, 'dismiss');
/** The latest Setup fill (brand and competitors from a provider's web search); polled while it runs. */
export const useAiAutofill = (pid: string, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'autofill'] as const,
    queryFn: () => api<AiAutofill | null>(`${aiBase(pid)}/autofill`),
    enabled, staleTime: 30_000,
    refetchInterval: (q) => (q.state.data && (q.state.data.status === 'queued' || q.state.data.status === 'running') ? 2500 : false),
  });
export const useStartAiAutofill = (pid: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AiAutofillInput) => api<AiAutofill>(`${aiBase(pid)}/autofill`, { method: 'POST', body: input }),
    onSuccess: (r) => {
      qc.setQueryData(['ai-search', pid, 'autofill'], r);
      void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'settings'] }); // this month's spend
    },
  });
};
/** The latest crawl of each competitor (why answers cite it); polled while one is going. */
export const useAiCompetitorCrawls = (pid: string, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'competitor-crawls'] as const,
    queryFn: () => api<AiCompetitorCrawls>(`${aiBase(pid)}/competitor-crawls`),
    enabled, staleTime: 30_000,
    // while a crawl runs, and while the GitHub Agent works on one of their reasons
    refetchInterval: (q) => (q.state.data?.crawls.some((c) => c.status === 'queued' || c.status === 'running') ? 5_000
      : q.state.data?.crawls.some((c) => c.reasons?.some((r) => r.finding?.fix?.status === 'queued' || r.finding?.fix?.status === 'running')) ? 10_000 : false),
  });
/** Crawl one competitor's cited pages over a window (owners). */
export function useStartAiCompetitorCrawl(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { competitorId: string; from: string; to: string }) => api<AiCompetitorCrawl>(`${aiBase(pid)}/competitor-crawls`, { method: 'POST', body }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['ai-search', pid, 'competitor-crawls'] }),
  });
}
export const useAiCitations = (pid: string, range: AiWindow, f: AiReportFilters = {}, enabled = true) =>
  useQuery({
    queryKey: ['ai-search', pid, 'citations', range.from, range.to, f] as const,
    queryFn: ({ signal }) => api<AiCitationReport>(`${aiBase(pid)}/citations`, { params: aiParams(range, f), signal }),
    enabled, staleTime: STALE, placeholderData: keepPreviousData,
  });

// ---------- SQL editor ----------
export const useSqlSchema = (pid: string) =>
  useQuery({ queryKey: ['sql-schema', pid], queryFn: ({ signal }) => api<SqlSchema>(`${base(pid)}/sql/schema`, { signal }), staleTime: Infinity });
export const runSql = (pid: string, req: SqlRequest, signal?: AbortSignal) => api<SqlResult>(`${base(pid)}/sql`, { method: 'POST', body: req, signal });
export const exportSql = (pid: string, req: SqlExportRequest, signal?: AbortSignal) => api<SqlExport>(`${base(pid)}/sql/export`, { method: 'POST', body: req, signal });
/**
 * Data of a SQL tile. Members run its query (so an edit shows before it's saved); a kiosk asks for the saved tile's
 * data by id (`saved`), as kiosks can't run SQL of their own.
 */
export const useSqlTile = (pid: string, r: Pick<TimeRange, 'from' | 'to'>, query: string | null, saved: { dashboardId: string; tileId: string } | null) =>
  useQuery({
    queryKey: ['sql-tile', pid, r.from, r.to, query, saved?.dashboardId, saved?.tileId],
    queryFn: ({ signal }) => saved
      ? api<SqlResult>(`${base(pid)}/dashboards/${saved.dashboardId}/tiles/${saved.tileId}/data`, { params: rp(r), signal })
      : runSql(pid, { sql: query!, from: r.from, to: r.to, limit: 5000 }, signal),
    staleTime: STALE, placeholderData: keepPreviousData, enabled: !!query, retry: false,
  });

// ---------- surveys ----------
const surveysKey = (pid: string) => ['surveys', pid] as const;
export const useSurveys = (pid: string) =>
  useQuery({ queryKey: surveysKey(pid), queryFn: () => api<Survey[]>(`${base(pid)}/surveys`), staleTime: 30_000 });
export const useSurvey = (pid: string, id: string | null) =>
  useQuery({ queryKey: [...surveysKey(pid), id] as const, queryFn: () => api<Survey>(`${base(pid)}/surveys/${id}`), staleTime: 30_000, enabled: !!id });
export const useSurveyResults = (pid: string, id: string, r: TimeRange) =>
  useQuery({
    queryKey: ['survey-results', pid, id, r.from, r.to] as const,
    queryFn: ({ signal }) => api<SurveyResults>(`${base(pid)}/surveys/${id}/results`, { params: rp(r), signal }),
    staleTime: STALE, placeholderData: keepPreviousData,
  });
export const useSurveyResponses = (pid: string, id: string, r: TimeRange) =>
  useInfiniteQuery({
    queryKey: ['survey-responses', pid, id, r.from, r.to] as const,
    queryFn: ({ pageParam, signal }) => api<SurveyResponsesPage>(`${base(pid)}/surveys/${id}/responses`, { params: { ...rp(r), before: pageParam || undefined, limit: 50 }, signal }),
    initialPageParam: '',
    getNextPageParam: (last) => last.next ?? undefined,
    staleTime: STALE,
  });
/** Every response in the range (for the CSV export), page by page. */
export async function fetchAllSurveyResponses(pid: string, id: string, r: Pick<TimeRange, 'from' | 'to'>, max = 50_000): Promise<SurveyResponse[]> {
  const out: SurveyResponse[] = [];
  let before: string | null = '';
  while (before !== null && out.length < max) {
    const page: SurveyResponsesPage = await api<SurveyResponsesPage>(`${base(pid)}/surveys/${id}/responses`, { params: { ...rp(r), before: before || undefined, limit: 1000 } });
    out.push(...page.responses);
    before = page.next;
  }
  return out;
}
const invalidateSurveys = (qc: QueryClient, pid: string) =>
  Promise.all([qc.invalidateQueries({ queryKey: surveysKey(pid) }), qc.invalidateQueries({ queryKey: ['survey-results', pid] })]);
export function useSaveSurvey(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: Partial<SurveyInput> }) =>
      id ? api<Survey>(`${base(pid)}/surveys/${id}`, { method: 'PATCH', body: input }) : api<Survey>(`${base(pid)}/surveys`, { method: 'POST', body: input }),
    onSuccess: (s) => qc.setQueryData([...surveysKey(pid), s.id], s),
    onSettled: () => invalidateSurveys(qc, pid),
  });
}
export function useDeleteSurvey(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/surveys/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: surveysKey(pid) });
      qc.setQueryData<Survey[]>(surveysKey(pid), (cur) => cur?.filter((s) => s.id !== id));
    },
    onSettled: () => invalidateSurveys(qc, pid),
  });
}

// ---------- feature flags and experiments ----------
const flagsKey = (pid: string) => ['flags', pid] as const;
export const useFlags = (pid: string, kind: FlagKind) =>
  useQuery({ queryKey: [...flagsKey(pid), 'list', kind] as const, queryFn: () => api<Flag[]>(`${base(pid)}/flags`, { params: { kind } }), staleTime: 30_000 });
export const useFlag = (pid: string, id: string | null) =>
  useQuery({ queryKey: [...flagsKey(pid), id] as const, queryFn: () => api<Flag>(`${base(pid)}/flags/${id}`), staleTime: 30_000, enabled: !!id,
    // the visual editor saves in another tab (POST /editor/flag): coming back shows what it saved
    refetchOnWindowFocus: 'always' });
export const useFlagUsage = (pid: string, id: string, r: TimeRange) =>
  useQuery({
    queryKey: ['flag-usage', pid, id, r.from, r.to] as const,
    queryFn: ({ signal }) => api<FlagUsage>(`${base(pid)}/flags/${id}/usage`, { params: rp(r), signal }),
    staleTime: STALE, placeholderData: keepPreviousData,
  });
/** Results cover the whole experiment (from its start), not the page's time range. */
export const useExperimentResults = (pid: string, id: string, mde: number, enabled = true) =>
  useQuery({
    queryKey: ['experiment-results', pid, id, mde] as const,
    queryFn: ({ signal }) => api<ExperimentResults>(`${base(pid)}/flags/${id}/results`, { params: { mde }, signal }),
    staleTime: 60_000, placeholderData: keepPreviousData, enabled,
  });
export const useFlagAttributes = (pid: string) =>
  useQuery({ queryKey: ['flag-attributes', pid] as const, queryFn: () => api<FlagAttribute[]>(`${base(pid)}/flag-attributes`), staleTime: 60_000 });
const invalidateFlags = (qc: QueryClient, pid: string) =>
  Promise.all([qc.invalidateQueries({ queryKey: flagsKey(pid) }), qc.invalidateQueries({ queryKey: ['experiment-results', pid] })]);
export function useSaveFlag(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: Partial<FlagInput> }) =>
      id ? api<Flag>(`${base(pid)}/flags/${id}`, { method: 'PATCH', body: input }) : api<Flag>(`${base(pid)}/flags`, { method: 'POST', body: input }),
    onSuccess: (f) => qc.setQueryData([...flagsKey(pid), f.id], f),
    onSettled: () => invalidateFlags(qc, pid),
  });
}
export function useDeleteFlag(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/flags/${id}`, { method: 'DELETE' }),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: flagsKey(pid) });
      for (const kind of ['flag', 'experiment'] as const) qc.setQueryData<Flag[]>([...flagsKey(pid), 'list', kind], (cur) => cur?.filter((f) => f.id !== id));
    },
    onSettled: () => invalidateFlags(qc, pid),
  });
}
export const useFlagEditorLink = (pid: string) =>
  useMutation({ mutationFn: ({ id, url }: { id: string; url?: string }) => api<FlagEditorLink>(`${base(pid)}/flags/${id}/editor`, { method: 'POST', body: url ? { url } : {} }) });
export function useShipExperiment(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, variant }: { id: string; variant: string }) => api<Flag>(`${base(pid)}/flags/${id}/ship`, { method: 'POST', body: { variant } }),
    onSuccess: (f) => qc.setQueryData([...flagsKey(pid), f.id], f),
    onSettled: () => invalidateFlags(qc, pid),
  });
}

// ---------- site review ----------
const srBase = (pid: string) => `${base(pid)}/site-review`;
const LIVE_STATUS = (s: string | undefined) => s === 'queued' || s === 'running';
export const useSiteReviewSettings = (pid: string, enabled = true) =>
  useQuery({ queryKey: ['site-review-settings', pid] as const, queryFn: () => api<SiteReviewSettings>(`${srBase(pid)}/settings`), enabled, staleTime: 30_000 });
export function useSaveSiteReviewSettings(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Partial<SiteReviewSettingsInput>) => api<SiteReviewSettings>(`${srBase(pid)}/settings`, { method: 'PATCH', body: input }),
    onSuccess: (s) => qc.setQueryData(['site-review-settings', pid], s),
  });
}
/** The latest crawl while it's cached (null: none), polled every 3 s while it's going. */
export const useSiteCrawl = (pid: string, enabled = true) =>
  useQuery({
    queryKey: ['site-crawl', pid] as const, queryFn: () => api<SiteCrawl | null>(`${srBase(pid)}/crawl`), enabled, staleTime: 10_000,
    refetchInterval: (q) => (LIVE_STATUS(q.state.data?.status) ? 3_000 : false),
  });
export function useStartCrawl(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (force?: boolean) => api<SiteCrawl>(`${srBase(pid)}/crawl`, { method: 'POST', body: force ? { force: true } : {} }),
    onSuccess: (c) => qc.setQueryData(['site-crawl', pid], c),
  });
}
/** Recent reviews, newest first, polled while one is going. */
export const useSiteReviews = (pid: string, enabled = true) =>
  useQuery({
    queryKey: ['site-reviews', pid] as const, queryFn: () => api<SiteReviewSummary[]>(`${srBase(pid)}/reviews`, { params: { limit: 30 } }), enabled, staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.some((r) => LIVE_STATUS(r.status)) ? 3_000 : false),
  });
/** One review with its steps, polled while it's going. */
export const useSiteReview = (pid: string, id: string | null, enabled = true) =>
  useQuery({
    queryKey: ['site-review', pid, id] as const, queryFn: () => api<SiteReview>(`${srBase(pid)}/reviews/${id}`), enabled: enabled && !!id, staleTime: 5_000,
    refetchInterval: (q) => (LIVE_STATUS(q.state.data?.status) ? 3_000 : false),
  });
export interface SiteFindingsParams { status?: SiteFindingStatus | 'all'; categories?: SiteFindingCategory[]; reviewId?: string }
export const useSiteFindings = (pid: string, p: SiteFindingsParams, enabled = true) =>
  useQuery({
    queryKey: ['site-findings', pid, p.status ?? 'open', [...(p.categories ?? [])].sort().join(','), p.reviewId ?? null] as const,
    queryFn: () => api<SiteFinding[]>(`${srBase(pid)}/findings`, { params: { status: p.status ?? 'open', category: p.categories?.length ? p.categories.join(',') : undefined, reviewId: p.reviewId } }),
    enabled, staleTime: 10_000, placeholderData: keepPreviousData,
    refetchInterval: (q) => (q.state.data?.some((f) => LIVE_STATUS(f.fix?.status)) ? 5_000 : false),
  });
const invalidateSiteReview = (qc: QueryClient, pid: string) =>
  Promise.all(['site-reviews', 'site-review', 'site-findings'].map((k) => qc.invalidateQueries({ queryKey: [k, pid] })));
/** A review the API just returned, put in the list and its own query at once: the page shows it without waiting. */
function putReview(qc: QueryClient, pid: string, r: SiteReview) {
  qc.setQueryData<SiteReviewSummary[]>(['site-reviews', pid], (old) => [r, ...(old ?? []).filter((x) => x.id !== r.id)]);
  qc.setQueryData(['site-review', pid, r.id], r);
}
export function useStartReview(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<SiteReview>(`${srBase(pid)}/reviews`, { method: 'POST', body: {} }),
    onSuccess: (r) => putReview(qc, pid, r),
    onSettled: () => invalidateSiteReview(qc, pid),
  });
}
export function useCancelReview(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<SiteReview>(`${srBase(pid)}/reviews/${id}/cancel`, { method: 'POST' }),
    onSuccess: (r) => putReview(qc, pid, r),
    onSettled: () => invalidateSiteReview(qc, pid),
  });
}
export function useUpdateFindings(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { ids: string[]; status: 'open' | 'dismissed' | 'done'; note?: string }) => api<SiteFinding[]>(`${srBase(pid)}/findings`, { method: 'PATCH', body: b }),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ['site-findings', pid] }), qc.invalidateQueries({ queryKey: ['site-reviews', pid] })]),
  });
}

// ---------- Google Search Console ----------
const searchKey = (pid: string) => ['search-setup', pid] as const;
export const useSearchSetup = (pid: string) =>
  useQuery({ queryKey: searchKey(pid), queryFn: ({ signal }) => api<SearchSetup>(`${base(pid)}/search`, { signal }), staleTime: 30_000 });
/** Search Console next to the visits Google sent (`goal`: a goal id, 'none', or undefined for the first goal). */
export const useSearchReport = (pid: string, r: Pick<TimeRange, 'from' | 'to'>, goal: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['search-report', pid, r.from, r.to, goal] as const,
    queryFn: ({ signal }) => api<SearchReport>(`${base(pid)}/search/report`, { params: { ...rp(r), goal }, signal }),
    staleTime: 60_000, placeholderData: keepPreviousData, enabled,
  });
export const useSearchPageQueries = (pid: string, r: Pick<TimeRange, 'from' | 'to'>, path: string | null) =>
  useQuery({
    queryKey: ['search-report', pid, r.from, r.to, 'queries', path] as const,
    queryFn: ({ signal }) => api<SearchQueryRow[]>(`${base(pid)}/search/queries`, { params: { ...rp(r), path: path ?? '' }, signal }),
    staleTime: 60_000, enabled: !!path,
  });
/** The sites visitors followed a link from (search engines, AI assistants and ads left out). */
export const useSearchReferrers = (pid: string, r: Pick<TimeRange, 'from' | 'to'>, goal: string | undefined) =>
  useQuery({
    queryKey: ['search-report', pid, r.from, r.to, 'referrers', goal] as const,
    queryFn: ({ signal }) => api<SearchReferrers>(`${base(pid)}/search/referrers`, { params: { ...rp(r), goal }, signal }),
    staleTime: 60_000, placeholderData: keepPreviousData,
  });
export const useSearchSites = (pid: string, enabled: boolean) =>
  useQuery({ queryKey: ['search-sites', pid] as const, queryFn: ({ signal }) => api<SearchSite[]>(`${base(pid)}/search/sites`, { signal }), staleTime: 60_000, enabled, retry: false });
/** Changes to the connection: the setup is replaced, and the report and property list fetched again. */
function useSearchMutation<T>(pid: string, fn: (b: T) => Promise<SearchSetup | { ok: true }>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => {
      if ('connection' in d) qc.setQueryData(searchKey(pid), d);
      else void qc.invalidateQueries({ queryKey: searchKey(pid) });
      void qc.invalidateQueries({ queryKey: ['search-report', pid] });
      void qc.invalidateQueries({ queryKey: ['search-sites', pid] });
    },
  });
}
export const useConnectServiceAccount = (pid: string) =>
  useSearchMutation(pid, (key: string) => api<SearchSetup>(`${base(pid)}/search/service-account`, { method: 'POST', body: { key } }));
export const usePickSearchSite = (pid: string) =>
  useSearchMutation(pid, (siteUrl: string) => api<SearchSetup>(`${base(pid)}/search`, { method: 'PATCH', body: { siteUrl } }));
export const useSyncSearch = (pid: string) => useSearchMutation(pid, (_: void) => api<SearchSetup>(`${base(pid)}/search/sync`, { method: 'POST' }));
export const useDisconnectSearch = (pid: string) => useSearchMutation(pid, (_: void) => api<{ ok: true }>(`${base(pid)}/search`, { method: 'DELETE' }));
export const searchInstallUrl = (pid: string) => api<{ url: string }>(`${base(pid)}/search/install-url`);
/** The install's Google OAuth client (admins). */
export const useGoogleApp = (enabled: boolean) =>
  useQuery({ queryKey: ['google-app'] as const, queryFn: () => api<GoogleAppSettings>('/api/install/google'), enabled, staleTime: 30_000, retry: false });
function useGoogleAppMutation<T>(fn: (b: T) => Promise<GoogleAppSettings>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => { qc.setQueryData(['google-app'], d); void qc.invalidateQueries({ queryKey: ['search-setup'] }); },
  });
}
export const useSaveGoogleApp = () => useGoogleAppMutation((b: { clientId: string; clientSecret?: string }) => api<GoogleAppSettings>('/api/install/google', { method: 'PATCH', body: b }));
export const useDeleteGoogleApp = () => useGoogleAppMutation((_: void) => api<GoogleAppSettings>('/api/install/google', { method: 'DELETE' }));

// ---------- Google Ads ----------
const adsBase = (pid: string) => `${base(pid)}/google-ads`;
const adsKey = (pid: string) => ['ads-setup', pid] as const;
export const useAdsSetup = (pid: string, enabled = true) =>
  useQuery({ queryKey: adsKey(pid), queryFn: ({ signal }) => api<AdsSetup>(adsBase(pid), { signal }), enabled, staleTime: 30_000 });
export const adsInstallUrl = (pid: string) => api<{ url: string }>(`${adsBase(pid)}/install-url`);
export const useAdsAccounts = (pid: string, enabled: boolean) =>
  useQuery({ queryKey: ['ads-accounts', pid] as const, queryFn: ({ signal }) => api<AdsAccount[]>(`${adsBase(pid)}/accounts`, { signal }), staleTime: 60_000, enabled, retry: false });
/** The campaigns next to the goals their visitors reached, over the range (Google Ads' numbers are cached for 10 minutes). */
export const useAdsReport = (pid: string, r: Pick<TimeRange, 'from' | 'to'>, enabled: boolean) =>
  useQuery({
    queryKey: ['ads-report', pid, r.from, r.to] as const,
    queryFn: ({ signal }) => api<AdsReport>(`${adsBase(pid)}/report`, { params: rp(r), signal }),
    staleTime: 60_000, placeholderData: keepPreviousData, enabled,
  });
/** Changes to the connection or settings: the setup is replaced, the report and account list fetched again. */
function useAdsMutation<T>(pid: string, fn: (b: T) => Promise<AdsSetup | { ok: true }>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => {
      if ('connection' in d) qc.setQueryData(adsKey(pid), d);
      else void qc.invalidateQueries({ queryKey: adsKey(pid) });
      void qc.invalidateQueries({ queryKey: ['ads-report', pid] });
      void qc.invalidateQueries({ queryKey: ['ads-accounts', pid] });
    },
  });
}
export const usePickAdsAccount = (pid: string) =>
  useAdsMutation(pid, (b: { customerId: string; loginCustomerId: string | null }) => api<AdsSetup>(adsBase(pid), { method: 'PATCH', body: b }));
export const useSaveAdsSettings = (pid: string) =>
  useAdsMutation(pid, (b: AdsSettingsInput) => api<AdsSetup>(`${adsBase(pid)}/settings`, { method: 'PATCH', body: b }));
export const useAddAdsTagging = (pid: string) => useAdsMutation(pid, (_: void) => api<AdsSetup>(`${adsBase(pid)}/tagging`, { method: 'POST' }));
export const useDisconnectAds = (pid: string) => useAdsMutation(pid, (_: void) => api<{ ok: true }>(adsBase(pid), { method: 'DELETE' }));

const adsLive = (s: AdsPlanStatus) => s === 'queued' || s === 'running';
export const useAdsPlans = (pid: string, enabled = true) =>
  useQuery({
    queryKey: ['ads-plans', pid] as const, queryFn: ({ signal }) => api<AdsPlan[]>(`${adsBase(pid)}/plans`, { signal }), enabled, staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.some((p) => adsLive(p.status)) ? 3000 : false),
  });
export const useAdsPlan = (pid: string, id: string | null, enabled = true) =>
  useQuery({
    queryKey: ['ads-plan', pid, id] as const, queryFn: ({ signal }) => api<AdsPlan>(`${adsBase(pid)}/plans/${id}`, { signal }), enabled: enabled && !!id, staleTime: 5_000,
    refetchInterval: (q) => (q.state.data && adsLive(q.state.data.status) ? 3000 : false),
  });
function putAdsPlan(qc: QueryClient, pid: string, p: AdsPlan) {
  qc.setQueryData<AdsPlan[]>(['ads-plans', pid], (old) => (old?.some((x) => x.id === p.id) ? old.map((x) => (x.id === p.id ? p : x)) : [p, ...(old ?? [])]));
  qc.setQueryData(['ads-plan', pid, p.id], p);
}
export function useStartAdsPlan(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<AdsPlan>(`${adsBase(pid)}/plans`, { method: 'POST', body: {} }),
    onSuccess: (p) => putAdsPlan(qc, pid, p),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ads-plans', pid] }),
  });
}
export function useCancelAdsPlan(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<AdsPlan>(`${adsBase(pid)}/plans/${id}/cancel`, { method: 'POST' }),
    onSuccess: (p) => putAdsPlan(qc, pid, p),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ads-plans', pid] }),
  });
}
/** A changed change replaces itself in its plan, in the list and in the plan's own cache. */
function putAdsChange(qc: QueryClient, pid: string, c: AdsChange) {
  const swap = (p: AdsPlan): AdsPlan => (p.id === c.planId ? { ...p, changes: p.changes.map((x) => (x.id === c.id ? c : x)) } : p);
  qc.setQueryData<AdsPlan[]>(['ads-plans', pid], (old) => old?.map(swap));
  qc.setQueryData<AdsPlan>(['ads-plan', pid, c.planId], (old) => (old ? swap(old) : old));
}
function useAdsChangeAction(pid: string, action: 'apply' | 'undo' | 'dismiss') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<AdsChange>(`${adsBase(pid)}/changes/${id}/${action}`, { method: 'POST' }),
    onSuccess: (c) => {
      putAdsChange(qc, pid, c);
      if (action !== 'dismiss') void qc.invalidateQueries({ queryKey: ['ads-report', pid] });
    },
    onError: () => { void qc.invalidateQueries({ queryKey: ['ads-plans', pid] }); void qc.invalidateQueries({ queryKey: ['ads-plan', pid] }); },
  });
}
export const useApplyAdsChange = (pid: string) => useAdsChangeAction(pid, 'apply');
export const useUndoAdsChange = (pid: string) => useAdsChangeAction(pid, 'undo');
export const useDismissAdsChange = (pid: string) => useAdsChangeAction(pid, 'dismiss');
/** The install's Google Ads developer token (admins). */
export const useAdsApp = (enabled: boolean) =>
  useQuery({ queryKey: ['ads-app'] as const, queryFn: () => api<AdsAppSettings>('/api/install/google-ads'), enabled, staleTime: 30_000, retry: false });
function useAdsAppMutation<T>(fn: (b: T) => Promise<AdsAppSettings>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => { qc.setQueryData(['ads-app'], d); void qc.invalidateQueries({ queryKey: ['ads-setup'] }); void qc.invalidateQueries({ queryKey: ['me'] }); },
  });
}
export const useSaveAdsApp = () => useAdsAppMutation((b: { developerToken: string }) => api<AdsAppSettings>('/api/install/google-ads', { method: 'PUT', body: b }));
export const useDeleteAdsApp = () => useAdsAppMutation((_: void) => api<AdsAppSettings>('/api/install/google-ads', { method: 'DELETE' }));

/**
 * The demo run's progress (GET /kiosk/v1/demo): every 2 seconds while the visitors are queued or browsing, then once a
 * minute, which is also how an expired demo is noticed (401, so no retries).
 */
export const useDemoState = () =>
  useQuery({
    queryKey: ['demo-state'] as const,
    queryFn: ({ signal }) => api<DemoState>('/kiosk/v1/demo', { signal }),
    staleTime: 0, refetchIntervalInBackground: true,
    refetchInterval: (q) => (q.state.data?.status === 'queued' || q.state.data?.status === 'running' ? 2000 : 60_000),
    retry: (n, e) => !(e instanceof ApiError && e.status === 401) && n < 2,
  });

/**
 * The demo's Website Experience Report (GET /kiosk/v1/demo/report): rebuilt from the stored data on every request,
 * so it refreshes every 10 seconds until it's ready (a little after the visitors are done).
 */
export const useDemoReport = () =>
  useQuery({
    queryKey: ['demo-report'] as const,
    queryFn: ({ signal }) => api<import('./contract').DemoReport>('/kiosk/v1/demo/report', { signal }),
    refetchInterval: (q) => (q.state.data?.ready ? false : 10_000),
  });

/** Publishes (POST) or unpublishes (DELETE) the demo's report. */
export function usePublishDemoReport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (publish: boolean) => api<import('./contract').DemoPublished | { ok: true }>('/demo/v1/report', { method: publish ? 'POST' : 'DELETE' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['demo-report'] }); void qc.invalidateQueries({ queryKey: ['demo-state'] }); },
  });
}

/** Shares (POST) the demo as a replay link, or stops sharing it (DELETE). */
export function useShareDemo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (share: boolean) => api<import('./contract').DemoShared | { ok: true }>('/demo/v1/share', { method: share ? 'POST' : 'DELETE' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['demo-state'] }); },
  });
}

/** Every event of a shared demo's run, oldest first, for the replay's live feed (LiveStore.replay). */
export function useReplayEvents(pid: string, r: import('../lib/time').TimeRange, enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: ['replay-events', pid, r.from, r.to],
    queryFn: async ({ signal }) => {
      const out: import('./contract').LiveEvent[] = [];
      let before: string | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await api<EventsResponse>(`${base(pid)}/events`, { params: { from: r.from, to: r.to, limit: 500, before }, signal });
        out.push(...page.events.map((e) => ({ ...e, matches: [] })));
        if (!page.nextBefore) break;
        before = page.nextBefore;
      }
      return out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    },
    staleTime: Infinity,
  });
}
