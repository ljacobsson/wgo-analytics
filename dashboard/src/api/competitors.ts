import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { CompetitorDetail, CompetitorInput, CompetitorReport, CompetitorSuggestionBatch, CompetitorTopicInput, CompetitorWatchSettingsInput, CompetitorWatchState } from './contract';

// ---------- Competitor watch ----------
const base = (pid: string) => `/api/projects/${pid}/competitors`;
const stateKey = (pid: string) => ['competitors', pid] as const;
const running = (s: CompetitorWatchState | undefined) =>
  !!s && (s.latest?.status === 'running' || s.suggestions?.status === 'queued' || s.suggestions?.status === 'running'
    || s.comparison?.status === 'queued' || s.comparison?.status === 'running');

/** The watched competitors, the schedule, the latest report and the topics; polled while a check, suggestions or a comparison run. */
export const useCompetitorWatch = (pid: string) =>
  useQuery({
    queryKey: stateKey(pid),
    queryFn: ({ signal }) => api<CompetitorWatchState>(base(pid), { signal }),
    staleTime: 15_000,
    refetchInterval: (q) => (running(q.state.data) ? 4000 : false),
  });

export const useCompetitorReport = (pid: string, id: string | null, live: boolean) =>
  useQuery({
    queryKey: ['competitor-report', pid, id] as const,
    queryFn: ({ signal }) => api<CompetitorReport>(`${base(pid)}/reports/${id}`, { signal }),
    enabled: !!id, staleTime: 30_000,
    refetchInterval: (q) => (live || q.state.data?.status === 'running' ? 4000 : false),
  });

export const useCompetitorDetail = (pid: string, id: string | null) =>
  useQuery({
    queryKey: ['competitor-detail', pid, id] as const,
    queryFn: ({ signal }) => api<CompetitorDetail>(`${base(pid)}/${id}`, { signal }),
    enabled: !!id, staleTime: 30_000,
  });

/** A check's screenshot of one of its pages, as a data URL (it never changes). */
export const useCompetitorShot = (pid: string, checkId: string, path: string) =>
  useQuery({
    queryKey: ['competitor-shot', pid, checkId, path] as const,
    queryFn: ({ signal }) => api<{ image: string }>(`${base(pid)}/checks/${checkId}/shot`, { params: { path }, signal }).then((r) => r.image),
    staleTime: Infinity, gcTime: 30 * 60_000, retry: false,
  });

/** Changes that answer with the whole state: it replaces the cached one. */
function useStateMutation<T>(pid: string, fn: (b: T) => Promise<CompetitorWatchState>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (s) => { qc.setQueryData(stateKey(pid), s); void qc.invalidateQueries({ queryKey: ['competitor-detail', pid] }); },
  });
}
export const useAddCompetitor = (pid: string) =>
  useStateMutation(pid, (b: CompetitorInput) => api<CompetitorWatchState>(base(pid), { method: 'POST', body: b }));
export const useUpdateCompetitor = (pid: string) =>
  useStateMutation(pid, ({ id, ...b }: { id: string; name?: string; focus?: string | null; paths?: string[] }) => api<CompetitorWatchState>(`${base(pid)}/${id}`, { method: 'PATCH', body: b }));
export const useRemoveCompetitor = (pid: string) =>
  useStateMutation(pid, (id: string) => api<CompetitorWatchState>(`${base(pid)}/${id}`, { method: 'DELETE' }));
export const useSaveCompetitorSettings = (pid: string) =>
  useStateMutation(pid, (b: Partial<CompetitorWatchSettingsInput>) => api<CompetitorWatchState>(`${base(pid)}/settings`, { method: 'PATCH', body: b }));
/** The whole list of topics, in order; saving compares on them. */
export const useSaveCompetitorTopics = (pid: string) =>
  useStateMutation(pid, (topics: CompetitorTopicInput[]) => api<CompetitorWatchState>(`${base(pid)}/topics`, { method: 'PUT', body: { topics } }));
/** Compare on the topics now; suggest: also propose topics. */
export const useCompareCompetitors = (pid: string) =>
  useStateMutation(pid, (b: { suggest?: boolean }) => api<CompetitorWatchState>(`${base(pid)}/comparisons`, { method: 'POST', body: b }));
export const useDecideCompetitorSuggestion = (pid: string) =>
  useStateMutation(pid, ({ id, accept }: { id: string; accept: boolean }) => api<CompetitorWatchState>(`${base(pid)}/suggestions/${id}/${accept ? 'accept' : 'dismiss'}`, { method: 'POST' }));

/** Check every competitor now; the first report also starts the schedule in the browser's time zone. */
export function useCheckCompetitors(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<CompetitorReport>(`${base(pid)}/reports`, { method: 'POST', body: { tz: Intl.DateTimeFormat().resolvedOptions().timeZone } }),
    onSuccess: (r) => {
      qc.setQueryData<CompetitorWatchState>(stateKey(pid), (s) => (s ? { ...s, latest: r } : s));
      void qc.invalidateQueries({ queryKey: stateKey(pid) });
    },
  });
}

export function useSuggestCompetitors(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<CompetitorSuggestionBatch>(`${base(pid)}/suggestions`, { method: 'POST' }),
    onSuccess: (b) => {
      qc.setQueryData<CompetitorWatchState>(stateKey(pid), (s) => (s ? { ...s, suggestions: b } : s));
      void qc.invalidateQueries({ queryKey: stateKey(pid) });
    },
  });
}
