import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { BufferChannel, OutreachBatch, OutreachBrief, OutreachPagesResponse, OutreachPost, OutreachPostsState, OutreachSettingsInput, OutreachSetup } from './contract';

// ---------- Outreach (Buffer) ----------
const outBase = (pid: string) => `/api/projects/${pid}/outreach`;
const setupKey = (pid: string) => ['outreach-setup', pid] as const;
const channelsKey = (pid: string) => ['outreach-channels', pid] as const;

export const useOutreachSetup = (pid: string) =>
  useQuery({ queryKey: setupKey(pid), queryFn: ({ signal }) => api<OutreachSetup>(outBase(pid), { signal }), staleTime: 30_000 });

/** The chosen Buffer organization's channels (the server caches them for a minute; refresh() asks Buffer again). */
export function useBufferChannels(pid: string, enabled: boolean) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: channelsKey(pid), queryFn: ({ signal }) => api<BufferChannel[]>(`${outBase(pid)}/channels`, { signal }),
    enabled, staleTime: 60_000, retry: false,
  });
  const refresh = useMutation({
    mutationFn: () => api<BufferChannel[]>(`${outBase(pid)}/channels`, { params: { refresh: '1' } }),
    onSuccess: (rows) => { qc.setQueryData(channelsKey(pid), rows); void qc.invalidateQueries({ queryKey: setupKey(pid) }); },
    onError: () => { void qc.invalidateQueries({ queryKey: setupKey(pid) }); },
  });
  return { ...q, refresh };
}

/** Changes to the connection or settings: the setup is replaced and the channels fetched again. */
function useOutreachMutation<T>(pid: string, fn: (b: T) => Promise<OutreachSetup>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => { qc.setQueryData(setupKey(pid), d); void qc.invalidateQueries({ queryKey: channelsKey(pid) }); void qc.invalidateQueries({ queryKey: ['outreach-posts', pid] }); },
  });
}
export const useConnectBuffer = (pid: string) =>
  useOutreachMutation(pid, (b: { apiKey: string }) => api<OutreachSetup>(`${outBase(pid)}/buffer`, { method: 'PUT', body: b }));
export const useDisconnectBuffer = (pid: string) =>
  useOutreachMutation(pid, (_: void) => api<OutreachSetup>(`${outBase(pid)}/buffer`, { method: 'DELETE' }));
export const useSaveOutreachSettings = (pid: string) =>
  useOutreachMutation(pid, (b: OutreachSettingsInput) => api<OutreachSetup>(outBase(pid), { method: 'PATCH', body: b }));

// ---------- suggested posts ----------
const postsKey = (pid: string) => ['outreach-posts', pid] as const;

/** Suggested posts and the latest batch; polled while a batch is being written. */
export const useOutreachPosts = (pid: string) =>
  useQuery({
    queryKey: postsKey(pid),
    queryFn: ({ signal }) => api<OutreachPostsState>(`${outBase(pid)}/posts`, { signal }),
    staleTime: 15_000,
    refetchInterval: (q) => (q.state.data?.latest && ['queued', 'running'].includes(q.state.data.latest.status) ? 3000 : false),
  });

export function useSuggestPosts(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<OutreachBatch>(`${outBase(pid)}/posts/suggest`, { method: 'POST' }),
    onSuccess: (b) => {
      qc.setQueryData<OutreachPostsState>(postsKey(pid), (s) => (s ? { ...s, latest: b } : s));
      void qc.invalidateQueries({ queryKey: postsKey(pid) });
    },
  });
}

/** Edits, sends and dismissals: the post is replaced in the list. */
function usePostMutation<T>(pid: string, fn: (b: T) => Promise<OutreachPost>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (p) => qc.setQueryData<OutreachPostsState>(postsKey(pid), (s) => (s ? { ...s, posts: s.posts.map((x) => (x.id === p.id ? p : x)) } : s)),
    onError: () => { void qc.invalidateQueries({ queryKey: postsKey(pid) }); },
  });
}
export const useEditPost = (pid: string) =>
  usePostMutation(pid, (b: { id: string; text: string }) => api<OutreachPost>(`${outBase(pid)}/posts/${b.id}`, { method: 'PATCH', body: { text: b.text } }));
export const useSendPost = (pid: string) =>
  usePostMutation(pid, (id: string) => api<OutreachPost>(`${outBase(pid)}/posts/${id}/send`, { method: 'POST' }));
export const useDismissPost = (pid: string) =>
  usePostMutation(pid, (id: string) => api<OutreachPost>(`${outBase(pid)}/posts/${id}/dismiss`, { method: 'POST' }));

// ---------- the post builder ----------
export const useOutreachPages = (pid: string) =>
  useQuery({ queryKey: ['outreach-pages', pid] as const, queryFn: ({ signal }) => api<OutreachPagesResponse>(`${outBase(pid)}/pages`, { signal }), staleTime: 5 * 60_000 });

/** One angles or compose batch, polled until it's done. */
export const useOutreachBatch = (pid: string, id: string | null) =>
  useQuery({
    queryKey: ['outreach-batch', pid, id] as const,
    queryFn: ({ signal }) => api<OutreachBatch>(`${outBase(pid)}/batches/${id}`, { signal }),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && (q.state.data.status === 'queued' || q.state.data.status === 'running') ? 2000 : false),
  });

export function useStartBuilder(pid: string, kind: 'angles' | 'compose') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: Omit<OutreachBrief, 'channelIds'> & { channelIds?: string[] }) => api<OutreachBatch>(`${outBase(pid)}/${kind}`, { method: 'POST', body: b }),
    onSuccess: (b) => {
      qc.setQueryData(['outreach-batch', pid, b.id], b);
      if (kind === 'compose') void qc.invalidateQueries({ queryKey: postsKey(pid) });
    },
  });
}
