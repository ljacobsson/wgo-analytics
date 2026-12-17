import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { BufferChannel, OutreachBatch, OutreachBrief, OutreachImageRequest, OutreachPagesResponse, OutreachPerformance, OutreachPost, OutreachPostsState, OutreachSettingsInput, OutreachSetup } from './contract';

// ---------- Outreach (Buffer) ----------
const outBase = (pid: string) => `/api/projects/${pid}/outreach`;
const setupKey = (pid: string) => ['outreach-setup', pid] as const;
const channelsKey = (pid: string) => ['outreach-channels', pid] as const;

export const useOutreachSetup = (pid: string) =>
  useQuery({ queryKey: setupKey(pid), queryFn: ({ signal }) => api<OutreachSetup>(outBase(pid), { signal }), staleTime: 30_000 });

/**
 * The chosen Buffer organization's channels (the server keeps Buffer's list for an hour; refresh() asks Buffer again).
 * Before Buffer is connected: the chosen networks, as channels with id "network:<service>".
 */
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

/** Suggested posts and the latest batch; polled while a batch is being written or an image is being made. */
export const useOutreachPosts = (pid: string) =>
  useQuery({
    queryKey: postsKey(pid),
    queryFn: ({ signal }) => api<OutreachPostsState>(`${outBase(pid)}/posts`, { signal }),
    staleTime: 15_000,
    refetchInterval: (q) => {
      const d = q.state.data;
      return d && ((d.latest && ['queued', 'running'].includes(d.latest.status)) || d.posts.some((p) => p.imageStatus === 'rendering')) ? 3000 : false;
    },
  });

/** How sent posts did: the visits each post's link brought and the goals they reached (WGO's own data). */
export const useOutreachPerformance = (pid: string) =>
  useQuery({
    queryKey: ['outreach-performance', pid] as const,
    queryFn: ({ signal }) => api<OutreachPerformance>(`${outBase(pid)}/performance`, { signal }),
    staleTime: 60_000,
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
  usePostMutation(pid, ({ id, ...body }: { id: string; text?: string; alt?: string }) => api<OutreachPost>(`${outBase(pid)}/posts/${id}`, { method: 'PATCH', body }));
/** channelId: for a post written for a network before Buffer was connected, the chosen channel on it (when there's more than one). */
export const useSendPost = (pid: string) =>
  usePostMutation(pid, ({ id, channelId }: { id: string; channelId?: string }) => api<OutreachPost>(`${outBase(pid)}/posts/${id}/send`, { method: 'POST', body: channelId ? { channelId } : {} }));
export const useDismissPost = (pid: string) =>
  usePostMutation(pid, (id: string) => api<OutreachPost>(`${outBase(pid)}/posts/${id}/dismiss`, { method: 'POST' }));

// ---------- images ----------
/** A post's image as a data URL. Posts of one idea share an image, so it's cached by its storage key. */
export const useOutreachImage = (pid: string, postId: string, key: string | null) =>
  useQuery({
    queryKey: ['outreach-image', pid, key] as const,
    queryFn: ({ signal }) => api<{ image: string }>(`${outBase(pid)}/posts/${postId}/image`, { signal }).then((r) => r.image),
    enabled: !!key,
    staleTime: Infinity,
    gcTime: 10 * 60_000,
  });
/** A new card or screenshot, made in the background (imageStatus 'rendering' until it's done). */
export const useRequestImage = (pid: string) =>
  usePostMutation(pid, ({ id, ...body }: OutreachImageRequest & { id: string }) => api<OutreachPost>(`${outBase(pid)}/posts/${id}/image`, { method: 'POST', body }));
/** An image of your own: a data URL. */
export const useUploadImage = (pid: string) =>
  usePostMutation(pid, ({ id, ...body }: { id: string; data: string; alt?: string }) => api<OutreachPost>(`${outBase(pid)}/posts/${id}/image`, { method: 'PUT', body }));
export const useRemoveImage = (pid: string) =>
  usePostMutation(pid, (id: string) => api<OutreachPost>(`${outBase(pid)}/posts/${id}/image`, { method: 'DELETE' }));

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
