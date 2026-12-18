import { randomUUID } from 'node:crypto';
import type { Workspace, WorkspaceBilling, WorkspaceInvite, WorkspaceLimits, WorkspaceMember, WorkspaceMembers, WorkspaceRole } from '../contract';
import { allowlistMessage, emailAllowed } from './allowlist';
import { query } from './db';
import { sendEmail } from './email';
import { HttpError } from './http';
import { features as installFeatures } from './install';
import { putSecret } from './installSettings';
import { checkSeatLimit, defaultLimits, featuresOf, usageOf } from './limits';
import { emitPlatformEvent } from './platformEvents';
import { isUuid, normalizeEmail, removeProject } from './projects';
import { workspacesOn } from './tenancy';
import { atLeast, forgetWorkspaceMcp, requireWorkspace, WORKSPACE_ROLES } from './workspaceAccess';

/**
 * Workspaces (Workspaces mode, lib/tenancy.ts): a team's projects and the people who see them. Owners manage
 * everything including billing and deleting it, admins manage projects, members and settings, members use the
 * projects. People join through an invite to their email address, accepted when they sign in with it.
 */

const INVITE_DAYS = 14;

function requireOn(): void {
  if (!workspacesOn()) throw new HttpError(404, 'Not found');
}

export function workspaceName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!name || name.length > 100) throw new HttpError(400, 'Workspace name must be 1-100 characters');
  return name;
}

const roleOf = (v: unknown): WorkspaceRole => {
  if (typeof v !== 'string' || !WORKSPACE_ROLES.includes(v as WorkspaceRole)) throw new HttpError(400, 'Role must be owner, admin or member');
  return v as WorkspaceRole;
};

// ---------------------------------------------------------------- workspaces

interface Row {
  id: string; name: string; role: WorkspaceRole; created_at: Date; paused_reason: string | null;
  limits: WorkspaceLimits | null; usage: Parameters<typeof usageOf>[1]; billing: Partial<WorkspaceBilling> | null;
  mcp_enabled: boolean | null;
}
const COLS = 'w.id, w.name, w.created_at, w.paused_reason, w.limits, w.usage, w.billing, w.mcp_enabled';

async function toWorkspaces(rows: Row[]): Promise<Workspace[]> {
  if (!rows.length) return [];
  const [install, defaults] = await Promise.all([installFeatures(), defaultLimits()]);
  return Promise.all(rows.map(async (r) => {
    const limits = r.limits ?? defaults;
    return {
      id: r.id, name: r.name, role: r.role, createdAt: r.created_at.toISOString(), pausedReason: r.paused_reason,
      limits, usage: await usageOf(r.id, r.usage), features: featuresOf(limits, install), mcpEnabled: r.mcp_enabled !== false,
      billing: r.billing ? { plan: r.billing.plan ?? null, status: r.billing.status ?? null, manageable: r.billing.manageable !== false && !!process.env.BILLING_URL } : null,
    };
  }));
}

export async function listWorkspaces(email: string): Promise<Workspace[]> {
  requireOn();
  const rows = await query<Row>(
    `SELECT ${COLS}, m.role FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.email = $1 ORDER BY w.created_at, w.id`,
    [email],
  );
  return toWorkspaces(rows);
}

export async function getWorkspace(email: string, wid: string): Promise<Workspace> {
  requireOn();
  const role = await requireWorkspace(email, wid);
  const [r] = await query<Omit<Row, 'role'>>(`SELECT ${COLS} FROM workspaces w WHERE w.id = $1`, [wid]);
  if (!r) throw new HttpError(404, 'Workspace not found');
  return (await toWorkspaces([{ ...r, role }]))[0];
}

/**
 * A new workspace with the caller as its owner. With TERMS_URL set (TermsUrl), the caller must agree to those terms
 * (`acceptTerms`); the workspace keeps which terms and when, so there is a record of it.
 */
export async function createWorkspace(email: string, name: string, acceptTerms = false): Promise<Workspace> {
  requireOn();
  const terms = process.env.TERMS_URL || null;
  if (terms && !acceptTerms) throw new HttpError(400, 'Agree to the terms of service to create a workspace');
  const id = randomUUID();
  // DSQL: separate statements; each runs in its own implicit transaction
  await query('INSERT INTO workspaces (id, name, created_by, terms_url, terms_accepted_at) VALUES ($1, $2, $3, $4, $5)',
    [id, name, email, terms, terms ? new Date() : null]);
  await query(`INSERT INTO workspace_members (workspace_id, email, role) VALUES ($1, $2, 'owner')`, [id, email]);
  await emitPlatformEvent({ type: 'Workspace Created', detail: { workspaceId: id, name, owner: email } });
  return getWorkspace(email, id);
}

export async function renameWorkspace(email: string, wid: string, name: string): Promise<Workspace> {
  requireOn();
  await requireWorkspace(email, wid, 'admin');
  await query('UPDATE workspaces SET name = $2 WHERE id = $1', [wid, name]);
  return getWorkspace(email, wid);
}

/** The workspace's MCP switch (owners and admins): whether AI assistants its members approved may read its projects. */
export async function setWorkspaceMcp(email: string, wid: string, enabled: unknown): Promise<Workspace> {
  requireOn();
  await requireWorkspace(email, wid, 'admin');
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
  await query('UPDATE workspaces SET mcp_enabled = $2 WHERE id = $1', [wid, enabled]);
  forgetWorkspaceMcp(wid);
  return getWorkspace(email, wid);
}

/** Things kept per workspace, removed with it (after its projects). */
export const WORKSPACE_TABLES = ['workspace_invites', 'workspace_members'] as const;

/**
 * Deletes a workspace (owners only) and every project in it, like deleting each project: they're gone at once, their
 * data is removed by the maintenance job. Its AI keys and model settings go too.
 */
export async function deleteWorkspace(email: string, wid: string): Promise<void> {
  requireOn();
  await requireWorkspace(email, wid, 'owner');
  const [w] = await query<{ name: string }>('SELECT name FROM workspaces WHERE id = $1', [wid]);
  const projects = await query<{ id: string; write_key: string }>('SELECT id, write_key FROM projects WHERE workspace_id = $1', [wid]);
  for (const p of projects) await removeProject(p.id, p.write_key, email);
  await query('DELETE FROM fix_agent_config WHERE id = $1', [`ws:${wid}`]);
  await query('DELETE FROM ai_search_providers WHERE provider LIKE $1', [`${wid}/%`]); // its AI search ledgers (lib/aiSearch/install.ts)
  await putSecret(`ws/${wid}`, null, email).catch((err) => console.warn('deleteWorkspace: could not delete the AI keys', err));
  for (const table of WORKSPACE_TABLES) await query(`DELETE FROM ${table} WHERE workspace_id = $1`, [wid]);
  await query('DELETE FROM workspaces WHERE id = $1', [wid]);
  await emitPlatformEvent({ type: 'Workspace Deleted', detail: { workspaceId: wid, name: w?.name ?? '', by: email } });
}

// ---------------------------------------------------------------- members

interface MemberRow { email: string; role: WorkspaceRole; created_at: Date }
const toMember = (r: MemberRow): WorkspaceMember => ({ email: r.email, role: r.role, createdAt: r.created_at.toISOString() });

export async function listMembers(email: string, wid: string): Promise<WorkspaceMembers> {
  requireOn();
  await requireWorkspace(email, wid);
  const [members, invites] = await Promise.all([
    query<MemberRow>('SELECT email, role, created_at FROM workspace_members WHERE workspace_id = $1 ORDER BY created_at, email', [wid]),
    query<InviteRow>(
      `SELECT i.id, i.workspace_id, w.name AS workspace_name, i.email, i.role, i.invited_by, i.created_at, i.expires_at
         FROM workspace_invites i JOIN workspaces w ON w.id = i.workspace_id
        WHERE i.workspace_id = $1 AND i.expires_at > now() ORDER BY i.created_at`,
      [wid],
    ),
  ]);
  return { members: members.map(toMember), invites: invites.map(toInvite) };
}

async function owners(wid: string): Promise<string[]> {
  const rows = await query<{ email: string }>(`SELECT email FROM workspace_members WHERE workspace_id = $1 AND role = 'owner'`, [wid]);
  return rows.map((r) => r.email);
}

async function memberRole(wid: string, target: string): Promise<WorkspaceRole> {
  const [r] = await query<{ role: WorkspaceRole }>('SELECT role FROM workspace_members WHERE workspace_id = $1 AND email = $2', [wid, target]);
  if (!r) throw new HttpError(404, 'Not a member of this workspace');
  return r.role;
}

/** Changes a member's role (owners only); the last owner can't stop being one. */
export async function setMemberRole(email: string, wid: string, target: string, role: unknown): Promise<WorkspaceMember> {
  requireOn();
  await requireWorkspace(email, wid, 'owner');
  const who = normalizeEmail(target);
  const next = roleOf(role);
  const current = await memberRole(wid, who);
  if (current === 'owner' && next !== 'owner' && (await owners(wid)).length === 1) throw new HttpError(400, 'A workspace needs at least one owner');
  const [r] = await query<MemberRow>(
    'UPDATE workspace_members SET role = $3 WHERE workspace_id = $1 AND email = $2 RETURNING email, role, created_at', [wid, who, next]);
  return toMember(r);
}

/** Removes someone (owners and admins; admins can't remove owners), or the caller leaves. Never the last owner. */
export async function removeMember(email: string, wid: string, target: string): Promise<void> {
  requireOn();
  const who = normalizeEmail(target);
  const mine = await requireWorkspace(email, wid);
  if (who !== email) {
    if (!atLeast(mine, 'admin')) throw new HttpError(403, 'Only workspace owners and admins can do that');
    if ((await memberRole(wid, who)) === 'owner' && mine !== 'owner') throw new HttpError(403, 'Only owners can remove an owner');
  }
  const all = await owners(wid);
  if (all.length === 1 && all[0] === who) throw new HttpError(400, 'A workspace needs at least one owner. Make someone else owner first, or delete the workspace');
  await query('DELETE FROM workspace_members WHERE workspace_id = $1 AND email = $2', [wid, who]);
}

// ---------------------------------------------------------------- invites

interface InviteRow {
  id: string; workspace_id: string; workspace_name: string; email: string; role: WorkspaceRole; invited_by: string;
  created_at: Date; expires_at: Date;
}

const toInvite = (r: InviteRow): WorkspaceInvite => ({
  id: r.id, workspaceId: r.workspace_id, workspaceName: r.workspace_name, email: r.email, role: r.role,
  invitedBy: r.invited_by, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(),
});

/**
 * Invites `invitee` (owners and admins; only owners invite owners). Inviting the same address again renews the
 * invite and sends it again. `dashboard` is where the email's link points (the dashboard the inviter uses).
 */
export async function invite(email: string, wid: string, body: { email?: unknown; role?: unknown }, dashboard: string | null): Promise<WorkspaceInvite> {
  requireOn();
  const mine = await requireWorkspace(email, wid, 'admin');
  const who = normalizeEmail(String(body.email ?? ''));
  const role = body.role === undefined ? 'member' : roleOf(body.role);
  if (role === 'owner' && mine !== 'owner') throw new HttpError(403, 'Only owners can invite an owner');
  if (!emailAllowed(who)) throw new HttpError(400, allowlistMessage());
  const [already] = await query('SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND email = $2', [wid, who]);
  if (already) throw new HttpError(409, `${who} is already a member`);
  const expires = new Date(Date.now() + INVITE_DAYS * 86_400_000);
  const [existing] = await query<{ id: string }>('SELECT id FROM workspace_invites WHERE workspace_id = $1 AND email = $2', [wid, who]);
  if (!existing) await checkSeatLimit(wid); // renewing an invite takes no new seat
  const id = existing?.id ?? randomUUID();
  if (existing) {
    await query('UPDATE workspace_invites SET role = $2, invited_by = $3, expires_at = $4 WHERE id = $1', [id, role, email, expires]);
  } else {
    await query('INSERT INTO workspace_invites (id, workspace_id, email, role, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, wid, who, role, email, expires]);
  }
  const inv = await inviteRow(id);
  const emailed = await sendEmail({
    to: who,
    subject: `${email} invited you to ${inv.workspace_name} on WGO`,
    text: [
      `${email} invited you to the workspace "${inv.workspace_name}" on WGO, as ${role === 'member' ? 'a member' : `an ${role}`}.`,
      '',
      dashboard
        ? `Sign in, or create an account, with ${who} at ${dashboard}/ to join.`
        : `Sign in, or create an account, with ${who} on WGO to join.`,
      '',
      `The invite expires on ${expires.toISOString().slice(0, 10)}. If you didn't expect it, you can ignore this email.`,
    ].join('\n'),
  });
  return { ...toInvite(inv), emailed };
}

async function inviteRow(id: string): Promise<InviteRow> {
  const [r] = await query<InviteRow>(
    `SELECT i.id, i.workspace_id, w.name AS workspace_name, i.email, i.role, i.invited_by, i.created_at, i.expires_at
       FROM workspace_invites i JOIN workspaces w ON w.id = i.workspace_id WHERE i.id = $1`,
    [id],
  );
  if (!r) throw new HttpError(404, 'Invite not found');
  return r;
}

export async function revokeInvite(email: string, wid: string, id: string): Promise<void> {
  requireOn();
  await requireWorkspace(email, wid, 'admin');
  if (!isUuid(id)) throw new HttpError(404, 'Invite not found');
  await query('DELETE FROM workspace_invites WHERE id = $1 AND workspace_id = $2', [id, wid]);
}

/** The invites waiting for the caller's email. */
export async function pendingInvites(email: string): Promise<WorkspaceInvite[]> {
  requireOn();
  const rows = await query<InviteRow>(
    `SELECT i.id, i.workspace_id, w.name AS workspace_name, i.email, i.role, i.invited_by, i.created_at, i.expires_at
       FROM workspace_invites i JOIN workspaces w ON w.id = i.workspace_id
      WHERE i.email = $1 AND i.expires_at > now() ORDER BY i.created_at`,
    [email],
  );
  return rows.map(toInvite);
}

async function ownInvite(email: string, id: string): Promise<InviteRow> {
  if (!isUuid(id)) throw new HttpError(404, 'Invite not found');
  const inv = await inviteRow(id).catch(() => null);
  // someone else's invite looks like no invite at all
  if (!inv || inv.email !== email) throw new HttpError(404, 'Invite not found');
  if (inv.expires_at.getTime() <= Date.now()) throw new HttpError(410, 'This invite has expired. Ask for a new one');
  return inv;
}

/** Joins the workspace of an invite to the caller's own email. */
export async function acceptInvite(email: string, id: string): Promise<Workspace> {
  requireOn();
  const inv = await ownInvite(email, id);
  await query(
    `INSERT INTO workspace_members (workspace_id, email, role) VALUES ($1, $2, $3) ON CONFLICT (workspace_id, email) DO NOTHING`,
    [inv.workspace_id, email, inv.role],
  );
  await query('DELETE FROM workspace_invites WHERE id = $1', [id]);
  return getWorkspace(email, inv.workspace_id);
}

export async function declineInvite(email: string, id: string): Promise<void> {
  requireOn();
  await ownInvite(email, id);
  await query('DELETE FROM workspace_invites WHERE id = $1 AND email = $2', [id, email]);
}

// ---------------------------------------------------------------- moving an install to workspaces

/**
 * Turning Workspaces mode on for an install with projects (handlers/migrate.ts): each project without a workspace
 * goes into a workspace of its oldest owner, made for them when they have none. Its other members keep exactly the
 * access they had through their project_members rows. Idempotent; returns how many projects moved.
 */
export async function backfillWorkspaces(): Promise<number> {
  if (!workspacesOn()) return 0;
  const loose = await query<{ id: string }>('SELECT id FROM projects WHERE workspace_id IS NULL ORDER BY created_at, id');
  let moved = 0;
  for (const { id } of loose) {
    const [owner] = await query<{ email: string }>(
      `SELECT email FROM project_members WHERE project_id = $1 AND role = 'owner' ORDER BY created_at, email LIMIT 1`, [id]);
    if (!owner) continue; // nobody to give it to (e.g. an Instant Demo project); it stays reachable through its rows
    const [ws] = await query<{ workspace_id: string }>(
      `SELECT workspace_id FROM workspace_members WHERE email = $1 AND role = 'owner' ORDER BY created_at, workspace_id LIMIT 1`, [owner.email]);
    let wid = ws?.workspace_id;
    if (!wid) {
      wid = randomUUID();
      const name = `${owner.email.split('@')[0]}'s workspace`.slice(0, 100);
      await query('INSERT INTO workspaces (id, name, created_by) VALUES ($1, $2, $3)', [wid, name, owner.email]);
      await query(`INSERT INTO workspace_members (workspace_id, email, role) VALUES ($1, $2, 'owner')`, [wid, owner.email]);
      await emitPlatformEvent({ type: 'Workspace Created', detail: { workspaceId: wid, name, owner: owner.email } });
    }
    await query('UPDATE projects SET workspace_id = $2 WHERE id = $1 AND workspace_id IS NULL', [id, wid]);
    moved++;
  }
  return moved;
}
