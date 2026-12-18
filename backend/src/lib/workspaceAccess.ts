import type { WorkspaceRole } from '../contract';
import { query } from './db';
import { HttpError } from './http';

/**
 * Who may do what in a workspace (Workspaces mode, lib/tenancy.ts). Kept apart from lib/workspaces.ts so that
 * lib/projects.ts can check access without importing the workspace code that itself deletes projects.
 */

export const WORKSPACE_ROLES: readonly WorkspaceRole[] = ['owner', 'admin', 'member'];
const RANK: Record<WorkspaceRole, number> = { member: 0, admin: 1, owner: 2 };

export const atLeast = (role: WorkspaceRole, min: WorkspaceRole): boolean => RANK[role] >= RANK[min];

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** The caller's role in workspace `wid`, or null when they aren't a member. */
export async function workspaceRole(email: string, wid: string): Promise<WorkspaceRole | null> {
  if (!isUuid(wid)) return null;
  const [r] = await query<{ role: WorkspaceRole }>('SELECT role FROM workspace_members WHERE workspace_id = $1 AND email = $2', [wid, email]);
  return r?.role ?? null;
}

/** The caller's role, when it is at least `min`; 404 for non-members (a workspace they can't see), 403 otherwise. */
export async function requireWorkspace(email: string, wid: string, min: WorkspaceRole = 'member'): Promise<WorkspaceRole> {
  const role = await workspaceRole(email, wid);
  if (!role) throw new HttpError(404, 'Workspace not found');
  if (!atLeast(role, min)) throw new HttpError(403, min === 'owner' ? 'Only workspace owners can do that' : 'Only workspace owners and admins can do that');
  return role;
}

/** The workspaces where the caller is at least `min`, oldest first. */
export async function workspacesWhere(email: string, min: WorkspaceRole): Promise<string[]> {
  const rows = await query<{ workspace_id: string; role: WorkspaceRole }>(
    'SELECT workspace_id, role FROM workspace_members WHERE email = $1 ORDER BY created_at, workspace_id', [email]);
  return rows.filter((r) => atLeast(r.role, min)).map((r) => r.workspace_id);
}

const ofProject = new Map<string, { wid: string | null; exp: number }>();

/** The workspace project `pid` belongs to (null: none), cached per container: projects don't move between workspaces. */
export async function workspaceOfProject(pid: string): Promise<string | null> {
  const hit = ofProject.get(pid);
  if (hit && hit.exp > Date.now()) return hit.wid;
  const [r] = isUuid(pid) ? await query<{ workspace_id: string | null }>('SELECT workspace_id FROM projects WHERE id = $1', [pid]) : [];
  const wid = r?.workspace_id ?? null;
  // a project without one gets it from the backfill (handlers/migrate.ts): look again soon
  ofProject.set(pid, { wid, exp: Date.now() + (wid ? 3_600_000 : 60_000) });
  if (ofProject.size > 2000) ofProject.delete(ofProject.keys().next().value!);
  return wid;
}

const mcpSwitch = new Map<string, { on: boolean; exp: number }>();

/** A workspace's own MCP switch (workspaces.mcp_enabled; null means on), cached for a minute per container. */
export async function workspaceMcpOn(wid: string): Promise<boolean> {
  const hit = mcpSwitch.get(wid);
  if (hit && hit.exp > Date.now()) return hit.on;
  const [r] = isUuid(wid) ? await query<{ mcp_enabled: boolean | null }>('SELECT mcp_enabled FROM workspaces WHERE id = $1', [wid]) : [];
  const on = !!r && r.mcp_enabled !== false;
  mcpSwitch.set(wid, { on, exp: Date.now() + 60_000 });
  if (mcpSwitch.size > 2000) mcpSwitch.delete(mcpSwitch.keys().next().value!);
  return on;
}

export const forgetWorkspaceMcp = (wid?: string) => { if (wid) mcpSwitch.delete(wid); else mcpSwitch.clear(); };
