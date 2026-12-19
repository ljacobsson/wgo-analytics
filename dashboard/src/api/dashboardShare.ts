import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { DashboardShare, SharedDashboard, SharedTileData } from './contract';

// ---------- a dashboard's public link (members) ----------
const shareKey = (pid: string, id: string) => ['dashboard-share', pid, id] as const;
const sharePath = (pid: string, id: string) => `/api/projects/${pid}/dashboards/${id}/share`;

export const useDashboardShare = (pid: string, id: string, enabled = true) =>
  useQuery({ queryKey: shareKey(pid, id), queryFn: () => api<DashboardShare | null>(sharePath(pid, id)), enabled });

/** Turns the link on, or replaces it (the old link stops working). */
export function useCreateDashboardShare(pid: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<DashboardShare>(sharePath(pid, id), { method: 'POST' }),
    onSuccess: (s) => qc.setQueryData(shareKey(pid, id), s),
  });
}

export function useDeleteDashboardShare(pid: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ ok: true }>(sharePath(pid, id), { method: 'DELETE' }),
    onSuccess: () => qc.setQueryData(shareKey(pid, id), null),
  });
}

// ---------- the public page (#/share/<token>) ----------
const REFRESH_MS = 60_000;

export const useSharedDashboard = () =>
  useQuery({ queryKey: ['shared-dashboard'] as const, queryFn: () => api<SharedDashboard>('/share/v1/dashboard'), refetchInterval: REFRESH_MS, retry: 1 });

/** `version`: the dashboard's updatedAt, so an edited dashboard re-reads its tiles. */
export const useSharedTile = (tileId: string, version: string, enabled: boolean) =>
  useQuery({
    queryKey: ['shared-tile', tileId, version] as const,
    queryFn: () => api<SharedTileData>(`/share/v1/tiles/${encodeURIComponent(tileId)}`),
    refetchInterval: REFRESH_MS, enabled, retry: 1,
  });
