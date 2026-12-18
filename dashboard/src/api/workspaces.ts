import { useContext } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import { getConfig } from './config';
import { keys, useMe } from './hooks';
import { ProjectCtx } from '../lib/project';
import type {
  AiProviderId, FixEffort, Me, PlatformWorkspace, PlatformWorkspacePatch, Project, Workspace, WorkspaceAi, WorkspaceFeature, WorkspaceInvite,
  WorkspaceLimits, WorkspaceMember, WorkspaceMembers, WorkspaceRole,
} from './contract';

// ---------- Workspaces mode (RuntimeConfig.workspaces, docs/workspaces.md) ----------

/** True when the install runs in Workspaces mode. */
export const workspacesMode = () => {
  try { return !!getConfig().workspaces; } catch { return false; }
};

/** The caller's workspaces, from /api/me (empty outside Workspaces mode). */
export const useWorkspaces = (): Workspace[] => useMe().data?.workspaces ?? [];

/** The workspace of the open project (null outside Workspaces mode or outside a project). */
export function useProjectWorkspace(): Workspace | null {
  const ctx = useContext(ProjectCtx);
  const list = useWorkspaces();
  const wid = ctx?.project?.workspaceId;
  return (wid && list.find((w) => w.id === wid)) || null;
}

/** Whether the open project's workspace may use a feature (always true outside Workspaces mode). */
export function useWorkspaceAllows(f: WorkspaceFeature): boolean {
  const w = useProjectWorkspace();
  return !w || w.features[f] !== false;
}

const wsBase = (wid: string) => `/api/workspaces/${wid}`;
const membersKey = (wid: string) => ['workspace-members', wid] as const;
const aiKey = (wid: string) => ['workspace-ai', wid] as const;

/** Replaces one workspace in /api/me. */
const putWorkspace = (m: Me | undefined, w: Workspace): Me | undefined =>
  m && { ...m, workspaces: (m.workspaces ?? []).some((x) => x.id === w.id) ? m.workspaces!.map((x) => (x.id === w.id ? w : x)) : [...(m.workspaces ?? []), w] };

export function useCreateWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, acceptTerms }: { name: string; acceptTerms?: boolean }) => api<Workspace>('/api/workspaces', { method: 'POST', body: { name, acceptTerms } }),
    onSuccess: (w) => qc.setQueryData<Me>(keys.me, (m) => putWorkspace(m, w)),
  });
}
export function useRenameWorkspace(wid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api<Workspace>(wsBase(wid), { method: 'PATCH', body: { name } }),
    onSuccess: (w) => qc.setQueryData<Me>(keys.me, (m) => putWorkspace(m, w)),
  });
}
export function useDeleteWorkspace(wid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ ok: true }>(wsBase(wid), { method: 'DELETE' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: keys.me }); },
  });
}

export const useWorkspaceMembers = (wid: string) =>
  useQuery({ queryKey: membersKey(wid), queryFn: () => api<WorkspaceMembers>(`${wsBase(wid)}/members`), staleTime: 30_000 });
function useMembersMutation<T, R>(wid: string, fn: (b: T) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    // seats count members and invites; leaving a workspace drops its projects
    onSettled: () => { void qc.invalidateQueries({ queryKey: membersKey(wid) }); void qc.invalidateQueries({ queryKey: keys.me }); },
  });
}
export const useInviteToWorkspace = (wid: string) =>
  useMembersMutation(wid, (b: { email: string; role: WorkspaceRole }) => api<WorkspaceInvite>(`${wsBase(wid)}/invites`, { method: 'POST', body: b }));
export const useRevokeInvite = (wid: string) =>
  useMembersMutation(wid, (id: string) => api<{ ok: true }>(`${wsBase(wid)}/invites/${id}`, { method: 'DELETE' }));
export const useSetMemberRole = (wid: string) =>
  useMembersMutation(wid, (b: { email: string; role: WorkspaceRole }) => api<WorkspaceMember>(`${wsBase(wid)}/members/${encodeURIComponent(b.email)}`, { method: 'PATCH', body: { role: b.role } }));
export const useRemoveWorkspaceMember = (wid: string) =>
  useMembersMutation(wid, (email: string) => api<{ ok: true }>(`${wsBase(wid)}/members/${encodeURIComponent(email)}`, { method: 'DELETE' }));

/** The caller's own invites: accept or decline. */
export function useAnswerInvite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, accept }: { id: string; accept: boolean }): Promise<Workspace | { ok: true }> =>
      accept ? api<Workspace>(`/api/invites/${id}/accept`, { method: 'POST' }) : api<{ ok: true }>(`/api/invites/${id}`, { method: 'DELETE' }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: keys.me }); },
  });
}

/** "Plan & billing": the billing page's URL with a short-lived hand-off token (owners). */
export const useBillingLink = (wid: string) =>
  useMutation({ mutationFn: () => api<{ url: string }>(`${wsBase(wid)}/billing-link`, { method: 'POST' }) });

// the workspace's own AI: its keys and the Claude model AI features use
export const useWorkspaceAi = (wid: string, enabled = true) =>
  useQuery({ queryKey: aiKey(wid), queryFn: () => api<WorkspaceAi>(`${wsBase(wid)}/ai`), enabled, staleTime: 30_000, retry: false });
function useAiMutation<T>(wid: string, fn: (b: T) => Promise<WorkspaceAi>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => { qc.setQueryData(aiKey(wid), d); void qc.invalidateQueries({ queryKey: ['ai-search-install', wid] }); },
  });
}
export const useSaveWorkspaceKey = (wid: string) =>
  useAiMutation(wid, ({ provider, apiKey }: { provider: AiProviderId; apiKey: string }) => api<WorkspaceAi>(`${wsBase(wid)}/ai/keys/${provider}`, { method: 'PUT', body: { apiKey } }));
export const useDeleteWorkspaceKey = (wid: string) =>
  useAiMutation(wid, (provider: AiProviderId) => api<WorkspaceAi>(`${wsBase(wid)}/ai/keys/${provider}`, { method: 'DELETE' }));
export const useSaveWorkspaceModel = (wid: string) =>
  useAiMutation(wid, (b: { modelId?: string; effort?: FixEffort }) => api<WorkspaceAi>(`${wsBase(wid)}/ai/model`, { method: 'PATCH', body: b }));

/** A new project in a workspace (Onboarding). */
export function useCreateProjectIn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, workspaceId }: { name: string; workspaceId?: string }) => api<Project>('/api/projects', { method: 'POST', body: { name, workspaceId } }),
    onSuccess: (p) => {
      qc.setQueryData<Me>(keys.me, (m) => (m ? { ...m, projects: [...m.projects, p] } : m));
      void qc.invalidateQueries({ queryKey: keys.me }); // the workspace's usage
    },
  });
}

// ---------- the platform's admins (Me.admin in Workspaces mode): every workspace, its limits, the defaults ----------
const PLATFORM = '/api/install/workspaces';
export const usePlatformWorkspaces = (enabled = true) =>
  useQuery({ queryKey: ['platform-workspaces'] as const, queryFn: () => api<PlatformWorkspace[]>(PLATFORM), enabled, staleTime: 30_000 });
export function usePatchPlatformWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ wid, patch }: { wid: string; patch: PlatformWorkspacePatch }) => api<PlatformWorkspace>(`${PLATFORM}/${wid}`, { method: 'PATCH', body: patch }),
    onSuccess: (w) => {
      qc.setQueryData<PlatformWorkspace[]>(['platform-workspaces'], (l) => l?.map((x) => (x.id === w.id ? w : x)));
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}
export const useWorkspaceDefaults = (enabled = true) =>
  useQuery({ queryKey: ['workspace-defaults'] as const, queryFn: () => api<WorkspaceLimits>('/api/install/workspace-defaults'), enabled, staleTime: 30_000 });
export function useSaveWorkspaceDefaults() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (l: WorkspaceLimits) => api<WorkspaceLimits>('/api/install/workspace-defaults', { method: 'PUT', body: l }),
    onSuccess: (l) => { qc.setQueryData(['workspace-defaults'], l); void qc.invalidateQueries({ queryKey: ['platform-workspaces'] }); },
  });
}
