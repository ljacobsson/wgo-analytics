import { useEffect } from 'react';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { DevSession, DevSessionCreateInput, DevSessionDispatchInput, DevSessionDispatchResult, DevSessionList, DevSessionTimeline, DevSessionUpdateInput } from './contract';
import { SCRATCHPAD } from './contract';

// ---------- Agent workspace: development sessions ----------
const base = (pid: string) => `/api/projects/${pid}/dev-sessions`;
const root = (pid: string) => ['dev-sessions', pid] as const;

export interface DevSessionFilters { q?: string; status?: string; agent?: string; attention?: boolean; since?: string; all?: boolean }

/** Sessions, in pages; `all`: of every project and the Scratchpad. Assistants add to them from outside, so it looks again now and then. */
export const useDevSessions = (pid: string, f: DevSessionFilters) =>
  useInfiniteQuery({
    queryKey: [...root(pid), 'list', f] as const,
    queryFn: ({ pageParam, signal }) => api<DevSessionList>(f.all ? '/api/dev-sessions' : base(pid), {
      signal, params: { q: f.q, status: f.status, agent: f.agent, attention: f.attention, since: f.since, cursor: pageParam, limit: 30 },
    }),
    initialPageParam: null as string | null,
    getNextPageParam: (p) => p.next,
    placeholderData: keepPreviousData, staleTime: 5_000, refetchInterval: 30_000,
  });

export const useDevSession = (pid: string, id: string) =>
  useQuery({
    queryKey: [...root(pid), 'one', id] as const,
    queryFn: ({ signal }) => api<DevSession>(`${base(pid)}/${id}`, { signal }),
    staleTime: 2_000, retry: 1, refetchInterval: (q) => (q.state.data?.agentWorking ? 4_000 : 20_000),
  });

/** The timeline from its end; the next page is the one before. It loads again (every page open) when `seq`, the session's last entry, moves. */
export function useDevTimeline(pid: string, id: string, seq: number) {
  const q = useInfiniteQuery({
    queryKey: [...root(pid), 'timeline', id] as const,
    queryFn: ({ pageParam, signal }) => api<DevSessionTimeline>(`${base(pid)}/${id}/timeline`, { signal, params: { before: pageParam, limit: 40 } }),
    initialPageParam: null as number | null,
    getNextPageParam: (p) => p.before,
    staleTime: 60_000,
  });
  const have = q.data?.pages[0]?.lastSeq;
  const { refetch } = q;
  useEffect(() => { if (have !== undefined && have < seq) void refetch(); }, [have, seq, refetch]);
  return q;
}

export function useCreateDevSession(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: DevSessionCreateInput) => api<DevSession>(base(pid), { method: 'POST', body: b }),
    onSuccess: (s) => { qc.setQueryData([...root(pid), 'one', s.id], s); void qc.invalidateQueries({ queryKey: [...root(pid), 'list'] }); },
  });
}
export function useUpdateDevSession(pid: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: DevSessionUpdateInput) => api<DevSession>(`${base(pid)}/${id}`, { method: 'PATCH', body: b }),
    onSuccess: (s) => { qc.setQueryData([...root(pid), 'one', id], s); void qc.invalidateQueries({ queryKey: [...root(pid), 'list'] }); },
    // someone else changed it: show what it says now
    onError: () => void qc.invalidateQueries({ queryKey: [...root(pid), 'one', id] }),
  });
}
export function useDeleteDevSession(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${base(pid)}/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...root(pid), 'list'] }),
  });
}
/** From the Scratchpad to a project: the same session, under that project from then on. */
export function useMoveDevSession(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string) => api<DevSession>(`${base(SCRATCHPAD.id)}/${id}/move`, { method: 'POST', body: { projectId } }),
    onSuccess: (s) => {
      qc.setQueryData([...root(s.projectId), 'one', s.id], s);
      for (const pid of [SCRATCHPAD.id, s.projectId]) void qc.invalidateQueries({ queryKey: [...root(pid), 'list'] });
    },
  });
}
export function useDispatchDevSession(pid: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: DevSessionDispatchInput) => api<DevSessionDispatchResult>(`${base(pid)}/${id}/dispatch`, { method: 'POST', body: b }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: root(pid) }); void qc.invalidateQueries({ queryKey: ['fix-runs', pid] }); },
  });
}
