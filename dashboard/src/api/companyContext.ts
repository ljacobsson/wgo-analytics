import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { CompanyContextFileContent, CompanyContextState, CompanyContextWriteInput, CompanyContextWriteMode, CompanyContextWriteResult } from './contract';

// ---------- Company context (a GitHub repository of Markdown files) ----------
const base = (pid: string) => `/api/projects/${pid}/company-context`;
const stateKey = (pid: string) => ['company-context', pid] as const;

export const useCompanyContext = (pid: string) =>
  useQuery({ queryKey: stateKey(pid), queryFn: ({ signal }) => api<CompanyContextState>(base(pid), { signal }), staleTime: 30_000 });

/** Read the repository again now. */
export function useRefreshCompanyContext(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<CompanyContextState>(base(pid), { params: { refresh: '1' } }),
    onSuccess: (s) => qc.setQueryData(stateKey(pid), s),
  });
}

export function useSaveCompanyContextSource(pid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { repo: string | null; branch?: string | null; rootPath?: string | null; writeMode?: CompanyContextWriteMode }) =>
      api<CompanyContextState>(base(pid), { method: 'PATCH', body: b }),
    onSuccess: (s) => qc.setQueryData(stateKey(pid), s),
  });
}

export const useCompanyContextFile = (pid: string, rel: string | null) =>
  useQuery({
    queryKey: ['company-context-file', pid, rel] as const,
    queryFn: ({ signal }) => api<CompanyContextFileContent>(`${base(pid)}/file`, { params: { path: rel }, signal }),
    enabled: !!rel, staleTime: 10_000, retry: false,
  });

function useWrite<T>(pid: string, fn: (b: T) => Promise<CompanyContextWriteResult>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (r) => { qc.setQueryData(stateKey(pid), r.state); void qc.invalidateQueries({ queryKey: ['company-context-file', pid] }); },
  });
}
export const useWriteCompanyContextFile = (pid: string) =>
  useWrite(pid, (b: CompanyContextWriteInput) => api<CompanyContextWriteResult>(`${base(pid)}/file`, { method: 'PUT', body: b }));
export const useAddCompanyContextStarter = (pid: string) =>
  useWrite(pid, (_: void) => api<CompanyContextWriteResult>(`${base(pid)}/starter`, { method: 'POST' }));
