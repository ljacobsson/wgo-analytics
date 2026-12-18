import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import { keys } from './hooks';
import type { McpAuthorizeInfo, McpConsentRequest, McpGrant, Me, Workspace } from './contract';

// ---------- AI assistants (MCP): the consent page and Connected apps (lib/mcpGrants.ts) ----------

/** What the consent page shows for the OAuth query /mcp/authorize sent the browser here with. */
export const useMcpAuthorize = (query: string) =>
  useQuery({ queryKey: ['mcp-authorize', query] as const, queryFn: () => api<McpAuthorizeInfo>(`/api/mcp/authorize?${query}`), retry: false, staleTime: Infinity });

/** Approve (or not): the answer says where the browser goes next. */
export const useMcpConsent = () =>
  useMutation({ mutationFn: (b: McpConsentRequest) => api<{ redirect: string }>('/api/mcp/consent', { method: 'POST', body: b }) });

const grantsKey = (wid?: string) => (wid ? ['mcp-grants', wid] as const : ['mcp-grants'] as const);

/** Your approvals, or (owners and admins) everyone's for workspace `wid`. */
export const useMcpGrants = (wid?: string, enabled = true) =>
  useQuery({ queryKey: grantsKey(wid), queryFn: () => api<McpGrant[]>('/api/mcp/grants', { params: { workspace: wid } }), enabled, staleTime: 30_000 });

export function useRevokeMcpGrant() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ clientId, workspace, email }: { clientId: string; workspace?: string; email?: string }) =>
      api<{ ok: true }>(`/api/mcp/grants/${encodeURIComponent(clientId)}`, { method: 'DELETE', params: { workspace, email } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['mcp-grants'] }),
  });
}

/** A workspace's MCP switch (owners and admins). */
export function useSetWorkspaceMcp(wid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => api<Workspace>(`/api/workspaces/${wid}/mcp`, { method: 'PATCH', body: { enabled } }),
    onSuccess: (w) => qc.setQueryData<Me>(keys.me, (m) => m && { ...m, workspaces: (m.workspaces ?? []).map((x) => (x.id === w.id ? w : x)) }),
  });
}
