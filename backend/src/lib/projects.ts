import { randomBytes, randomUUID } from 'node:crypto';
import type { ImportKey, Member, Project, Role, ServerKey, UploadKey } from '../contract';
import { allowlistMessage, emailAllowed } from './allowlist';
import { devTrafficOf, forgetDevHosts, parseDevTraffic } from './devTraffic';
import { HttpError } from './http';
import { query } from './db';
import { putSecret } from './installSettings';
import { DEFAULT_RETENTION_DAYS, effectiveRetention, forgetRetention, maxRetentionDays } from './retention';
import { workspacesOn } from './tenancy';
import { requireWorkspace, workspacesWhere } from './workspaceAccess';
import { checkProjectLimit, limitsOf, retentionCap } from './limits';

const KEY_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export function generateWriteKey(): string {
  const bytes = randomBytes(24);
  let out = 'wk_';
  for (const b of bytes) out += KEY_ALPHABET[b % KEY_ALPHABET.length];
  return out;
}

export function generateUploadKey(): string {
  const bytes = randomBytes(32);
  let out = 'uk_';
  for (const b of bytes) out += KEY_ALPHABET[b % KEY_ALPHABET.length];
  return out;
}

/** The source map upload key (a CI secret) of a project, created on first read. Owners only. */
export async function getUploadKey(email: string, projectId: string): Promise<UploadKey> {
  await requireOwner(email, projectId);
  const rows = await query<{ upload_key: string | null }>('SELECT upload_key FROM projects WHERE id = $1', [projectId]);
  if (rows[0]?.upload_key) return { uploadKey: rows[0].upload_key };
  const key = generateUploadKey();
  // only fill it when still empty, so two first reads agree on one key
  await query('UPDATE projects SET upload_key = $2 WHERE id = $1 AND upload_key IS NULL', [projectId, key]);
  const again = await query<{ upload_key: string }>('SELECT upload_key FROM projects WHERE id = $1', [projectId]);
  return { uploadKey: again[0].upload_key };
}

export async function rotateUploadKey(email: string, projectId: string): Promise<UploadKey> {
  await requireOwner(email, projectId);
  const key = generateUploadKey();
  await query('UPDATE projects SET upload_key = $2 WHERE id = $1', [projectId, key]);
  uploadKeyCache.clear();
  return { uploadKey: key };
}

const uploadKeyCache = new Map<string, { projectId: string | null; exp: number }>();

export async function projectIdForUploadKey(key: string | undefined): Promise<string | null> {
  if (!key || !/^uk_[A-Za-z0-9]{20,80}$/.test(key)) return null;
  const hit = uploadKeyCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.projectId;
  const rows = await query<{ id: string }>('SELECT id FROM projects WHERE upload_key = $1 LIMIT 1', [key]);
  const projectId = rows[0]?.id ?? null;
  uploadKeyCache.set(key, { projectId, exp: Date.now() + (projectId ? 30_000 : 5_000) });
  if (uploadKeyCache.size > 500) uploadKeyCache.delete(uploadKeyCache.keys().next().value!);
  return projectId;
}

// ---- server key: the secret for a project's own backend (handlers/privacy.ts), owners only, like the upload key ----

export function generateServerKey(): string {
  const bytes = randomBytes(32);
  let out = 'sk_';
  for (const b of bytes) out += KEY_ALPHABET[b % KEY_ALPHABET.length];
  return out;
}

export async function getServerKey(email: string, projectId: string): Promise<ServerKey> {
  await requireOwner(email, projectId);
  const rows = await query<{ server_key: string | null }>('SELECT server_key FROM projects WHERE id = $1', [projectId]);
  if (rows[0]?.server_key) return { serverKey: rows[0].server_key };
  await query('UPDATE projects SET server_key = $2 WHERE id = $1 AND server_key IS NULL', [projectId, generateServerKey()]);
  const again = await query<{ server_key: string }>('SELECT server_key FROM projects WHERE id = $1', [projectId]);
  return { serverKey: again[0].server_key };
}

export async function rotateServerKey(email: string, projectId: string): Promise<ServerKey> {
  await requireOwner(email, projectId);
  const key = generateServerKey();
  await query('UPDATE projects SET server_key = $2 WHERE id = $1', [projectId, key]);
  serverKeyCache.clear();
  return { serverKey: key };
}

const serverKeyCache = new Map<string, { projectId: string | null; exp: number }>();

export async function projectIdForServerKey(key: string | undefined): Promise<string | null> {
  if (!key || !/^sk_[A-Za-z0-9]{20,80}$/.test(key)) return null;
  const hit = serverKeyCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.projectId;
  const rows = await query<{ id: string }>('SELECT id FROM projects WHERE server_key = $1 LIMIT 1', [key]);
  const projectId = rows[0]?.id ?? null;
  serverKeyCache.set(key, { projectId, exp: Date.now() + (projectId ? 30_000 : 5_000) });
  if (serverKeyCache.size > 500) serverKeyCache.delete(serverKeyCache.keys().next().value!);
  return projectId;
}

// ---- import key: the secret of the systems that send records to datasets (handlers/imports.ts), owners only ----

export function generateImportKey(): string {
  const bytes = randomBytes(32);
  let out = 'ik_';
  for (const b of bytes) out += KEY_ALPHABET[b % KEY_ALPHABET.length];
  return out;
}

export async function getImportKey(email: string, projectId: string): Promise<ImportKey> {
  await requireOwner(email, projectId);
  const rows = await query<{ import_key: string | null }>('SELECT import_key FROM projects WHERE id = $1', [projectId]);
  if (rows[0]?.import_key) return { importKey: rows[0].import_key };
  await query('UPDATE projects SET import_key = $2 WHERE id = $1 AND import_key IS NULL', [projectId, generateImportKey()]);
  const again = await query<{ import_key: string }>('SELECT import_key FROM projects WHERE id = $1', [projectId]);
  return { importKey: again[0].import_key };
}

export async function rotateImportKey(email: string, projectId: string): Promise<ImportKey> {
  await requireOwner(email, projectId);
  const key = generateImportKey();
  await query('UPDATE projects SET import_key = $2 WHERE id = $1', [projectId, key]);
  importKeyCache.clear();
  return { importKey: key };
}

const importKeyCache = new Map<string, { projectId: string | null; exp: number }>();

export async function projectIdForImportKey(key: string | undefined): Promise<string | null> {
  if (!key || !/^ik_[A-Za-z0-9]{20,80}$/.test(key)) return null;
  const hit = importKeyCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.projectId;
  const rows = await query<{ id: string }>('SELECT id FROM projects WHERE import_key = $1 LIMIT 1', [key]);
  const projectId = rows[0]?.id ?? null;
  importKeyCache.set(key, { projectId, exp: Date.now() + (projectId ? 30_000 : 5_000) });
  if (importKeyCache.size > 500) importKeyCache.delete(importKeyCache.keys().next().value!);
  return projectId;
}

// ---- write key -> project id, cached per container (keys are looked up on every ingest call) ----
const keyCache = new Map<string, { projectId: string | null; exp: number }>();

export async function projectIdForWriteKey(key: string | undefined): Promise<string | null> {
  if (!key || !/^wk_[A-Za-z0-9]{10,64}$/.test(key)) return null;
  const hit = keyCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.projectId;
  const rows = await query<{ id: string }>('SELECT id FROM projects WHERE write_key = $1 LIMIT 1', [key]);
  const projectId = rows[0]?.id ?? null;
  // cache misses briefly so a freshly created project starts working quickly
  keyCache.set(key, { projectId, exp: Date.now() + (projectId ? 60_000 : 10_000) });
  if (keyCache.size > 1000) keyCache.delete(keyCache.keys().next().value!);
  return projectId;
}

// ---- membership ----
interface ProjectRow {
  id: string;
  name: string;
  write_key: string;
  role: Role;
  created_at: Date;
  retention_days: number | null;
  dev_traffic: unknown;
  workspace_id?: string | null; // selected in Workspaces mode only
}

const toProject = (r: ProjectRow): Project => ({
  id: r.id,
  name: r.name,
  writeKey: r.write_key,
  role: r.role,
  createdAt: r.created_at.toISOString(),
  retention: { days: effectiveRetention(r.retention_days), defaultDays: DEFAULT_RETENTION_DAYS, maxDays: maxRetentionDays() },
  devTraffic: devTrafficOf(r.dev_traffic),
  ...(r.workspace_id !== undefined ? { workspaceId: r.workspace_id } : {}),
});

/**
 * Workspaces mode: the projects the caller can open, through a project_members row (projects shared before the
 * install had workspaces) or through their workspace, where owners and admins are owners of every project. When
 * both apply, the higher role wins.
 */
async function workspaceProjectRows(email: string, projectId?: string): Promise<ProjectRow[]> {
  const cols = 'p.id, p.name, p.write_key, p.created_at, p.retention_days, p.dev_traffic, p.workspace_id';
  const one = projectId ? ' AND p.id = $2' : '';
  const rows = await query<ProjectRow>(
    `SELECT ${cols}, m.role FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.email = $1${one}
     UNION ALL
     SELECT ${cols}, CASE WHEN w.role = 'member' THEN 'member' ELSE 'owner' END AS role
       FROM workspace_members w JOIN projects p ON p.workspace_id = w.workspace_id WHERE w.email = $1${one}`,
    projectId ? [email, projectId] : [email],
  );
  const byId = new Map<string, ProjectRow>();
  for (const r of rows) {
    const seen = byId.get(r.id);
    if (!seen || (seen.role === 'member' && r.role === 'owner')) byId.set(r.id, r);
  }
  return [...byId.values()].sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id));
}

export async function listProjects(email: string): Promise<Project[]> {
  if (workspacesOn()) return (await workspaceProjectRows(email)).map(toProject);
  const rows = await query<ProjectRow>(
    `SELECT p.id, p.name, p.write_key, m.role, p.created_at, p.retention_days, p.dev_traffic
       FROM project_members m JOIN projects p ON p.id = m.project_id
      WHERE m.email = $1 ORDER BY p.created_at`,
    [email],
  );
  return rows.map(toProject);
}

export async function getProject(email: string, projectId: string): Promise<Project> {
  if (!isUuid(projectId)) throw new HttpError(404, 'Project not found');
  if (workspacesOn()) {
    const [r] = await workspaceProjectRows(email, projectId);
    if (!r) throw new HttpError(404, 'Project not found');
    return toProject(r);
  }
  const rows = await query<ProjectRow>(
    `SELECT p.id, p.name, p.write_key, m.role, p.created_at, p.retention_days, p.dev_traffic
       FROM project_members m JOIN projects p ON p.id = m.project_id
      WHERE m.email = $1 AND m.project_id = $2`,
    [email, projectId],
  );
  if (!rows[0]) throw new HttpError(404, 'Project not found');
  return toProject(rows[0]);
}

export async function requireOwner(email: string, projectId: string): Promise<Project> {
  const p = await getProject(email, projectId);
  if (p.role !== 'owner') throw new HttpError(403, 'Only project owners can do that');
  return p;
}

/**
 * A new project, owned by the caller. In Workspaces mode it goes into workspace `workspaceId` (the caller must be one
 * of its owners or admins; without one, the only workspace they administer) and gets no project_members row: access
 * comes from the workspace.
 */
export async function createProject(email: string, name: string, workspaceId?: string): Promise<Project> {
  const id = randomUUID();
  const writeKey = generateWriteKey();
  if (workspacesOn()) {
    let wid = workspaceId;
    if (!wid) {
      const mine = await workspacesWhere(email, 'admin');
      if (mine.length !== 1) throw new HttpError(400, mine.length ? 'Pick the workspace for the new project' : 'Create a workspace first');
      wid = mine[0];
    }
    await requireWorkspace(email, wid, 'admin');
    await checkProjectLimit(wid);
    // within the workspace's retention limit from the start
    const cap = (await limitsOf(wid)).retentionDays;
    await query('INSERT INTO projects (id, name, write_key, workspace_id, retention_days) VALUES ($1, $2, $3, $4, $5)',
      [id, name, writeKey, wid, cap !== null && cap < DEFAULT_RETENTION_DAYS ? cap : null]);
    return getProject(email, id);
  }
  // DSQL: separate statements; each runs in its own implicit transaction
  await query('INSERT INTO projects (id, name, write_key) VALUES ($1, $2, $3)', [id, name, writeKey]);
  await query(`INSERT INTO project_members (project_id, email, role) VALUES ($1, $2, 'owner')`, [id, email]);
  return getProject(email, id);
}

export async function renameProject(email: string, projectId: string, name: string): Promise<Project> {
  await requireOwner(email, projectId);
  await query('UPDATE projects SET name = $2 WHERE id = $1', [projectId, name]);
  return getProject(email, projectId);
}

export async function setRetention(email: string, projectId: string, days: unknown): Promise<Project> {
  await requireOwner(email, projectId);
  const cap = await retentionCap(projectId);
  const max = cap === null ? maxRetentionDays() : Math.min(cap, maxRetentionDays());
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > max) {
    throw new HttpError(400, `Retention must be a whole number of days between 1 and ${max}`);
  }
  await query('UPDATE projects SET retention_days = $2 WHERE id = $1', [projectId, days]);
  forgetRetention(projectId);
  return getProject(email, projectId);
}

/** Extra hosts whose events count as development traffic (owners only). */
export async function setDevTraffic(email: string, projectId: string, body: unknown): Promise<Project> {
  await requireOwner(email, projectId);
  const settings = parseDevTraffic(body);
  const stored = settings.hosts.length ? JSON.stringify(settings) : null;
  await query('UPDATE projects SET dev_traffic = $2::jsonb WHERE id = $1', [projectId, stored]);
  forgetDevHosts(projectId);
  return getProject(email, projectId);
}

export async function rotateKey(email: string, projectId: string): Promise<Project> {
  const p = await requireOwner(email, projectId);
  await query('UPDATE projects SET write_key = $2 WHERE id = $1', [projectId, generateWriteKey()]);
  keyCache.delete(p.writeKey);
  return getProject(email, projectId);
}

/**
 * Settings and links of a project. Cleared as soon as the project is deleted, so its kiosks, triggers and Slack
 * channels stop working right away. All are small (a handful of rows per project).
 */
export const PROJECT_CONFIG_TABLES = [
  'project_members', 'kiosks', 'triggers', 'integrations', 'saved_views', 'goals', 'click_aliases', 'topology_groups', 'topology_hidden', 'recording_settings',
  'error_suppressions', 'budgets', 'destinations', 'slack_workspaces', 'dashboards', 'dashboard_shares', 'fix_settings', 'fix_repos', 'surveys',
  'search_console', 'lighthouse_settings', 'lighthouse_pages', 'lighthouse_reports', 'ai_search_settings', 'ai_search_prompts',
  'buffer_connections', 'outreach_settings', 'outreach_batches', 'outreach_posts', 'company_context', 'summaries', 'datasets',
] as const;

/**
 * Delete a project (owners only). The project disappears for everyone and its write key stops working at once;
 * its raw data, rollups and other bulk rows are removed by the maintenance job (lib/purge.ts), which finds it
 * through the deleted_projects row. That row is written first, so a failure halfway still gets cleaned up.
 */
export async function deleteProject(email: string, projectId: string): Promise<void> {
  const p = await requireOwner(email, projectId);
  await removeProject(projectId, p.writeKey, email);
}

/**
 * Deletes a project without an owner's say: what deleteProject does once the owner check passed, and what the
 * maintenance job does to an Instant Demo project that expired (lib/demos.ts). `by` is recorded with the Buffer key.
 */
export async function removeProject(projectId: string, writeKey: string, by: string): Promise<void> {
  await query('INSERT INTO deleted_projects (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [projectId]);
  await query('DELETE FROM projects WHERE id = $1', [projectId]);
  const [buffer] = await query('SELECT 1 FROM buffer_connections WHERE project_id = $1', [projectId]);
  for (const table of PROJECT_CONFIG_TABLES) await query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId]);
  // the project's Buffer API key (lib/outreach.ts); the project is already gone, so a failure here only leaves the secret
  if (buffer) await putSecret(`buffer/${projectId}`, null, by).catch((err) => console.warn('deleteProject: could not delete the Buffer key', err));
  keyCache.delete(writeKey);
  forgetRetention(projectId);
}

export async function listMembers(email: string, projectId: string): Promise<Member[]> {
  await getProject(email, projectId);
  const rows = await query<{ email: string; role: Role; created_at: Date }>(
    'SELECT email, role, created_at FROM project_members WHERE project_id = $1 ORDER BY created_at',
    [projectId],
  );
  return rows.map((r) => ({ email: r.email, role: r.role, createdAt: r.created_at.toISOString() }));
}

export async function addMember(email: string, projectId: string, invitee: string): Promise<Member> {
  await requireOwner(email, projectId);
  if (workspacesOn()) throw new HttpError(400, 'Invite people to the workspace instead: they then see all of its projects');
  const normalized = normalizeEmail(invitee);
  if (!emailAllowed(normalized)) throw new HttpError(400, allowlistMessage());
  const rows = await query<{ email: string; role: Role; created_at: Date }>(
    `INSERT INTO project_members (project_id, email, role) VALUES ($1, $2, 'member')
     ON CONFLICT (project_id, email) DO UPDATE SET email = EXCLUDED.email
     RETURNING email, role, created_at`,
    [projectId, normalized],
  );
  const r = rows[0];
  return { email: r.email, role: r.role, createdAt: r.created_at.toISOString() };
}

export async function removeMember(email: string, projectId: string, target: string): Promise<void> {
  await requireOwner(email, projectId);
  const normalized = normalizeEmail(target);
  const owners = await query<{ email: string }>(
    `SELECT email FROM project_members WHERE project_id = $1 AND role = 'owner'`,
    [projectId],
  );
  // in Workspaces mode the workspace's owners own the project anyway, so its old project_members rows can all go
  if (!workspacesOn() && owners.length === 1 && owners[0].email === normalized) throw new HttpError(400, 'Cannot remove the last owner');
  await query('DELETE FROM project_members WHERE project_id = $1 AND email = $2', [projectId, normalized]);
}

export function normalizeEmail(email: string): string {
  const e = String(email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 254) throw new HttpError(400, 'Invalid email');
  return e;
}

export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
