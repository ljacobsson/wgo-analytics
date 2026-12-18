import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PlatformHandoff, PlatformWorkspace, PlatformWorkspacePatch, WorkspaceBilling, WorkspaceLimits } from '../contract';
import { execute, query } from './db';
import { HttpError } from './http';
import { getSecret, putSecret } from './installSettings';
import { defaultLimits, forgetLimits, parseLimits, setDefaultLimits, usageOf } from './limits';
import { isUuid } from './projects';
import { DEFAULT_RETENTION_DAYS } from './retention';
import { workspacesOn } from './tenancy';
import { requireWorkspace, workspaceRole } from './workspaceAccess';

/**
 * The platform API (Workspaces mode; handlers/platform.ts, IAM-authorized): what a service running the platform
 * around WGO needs, e.g. billing. It reads workspaces with their usage, sets their limits, what members see of their
 * billing, and pauses; and resolves the hand-off token of "Plan & billing" (billingLink) to who opened it. What a
 * plan costs, or that there are plans at all, is that service's business.
 */

function requireOn(): void {
  if (!workspacesOn()) throw new HttpError(404, 'Not found');
}

interface Row {
  id: string; name: string; created_at: Date; created_by: string; limits: WorkspaceLimits | null;
  usage: Parameters<typeof usageOf>[1]; paused_reason: string | null; billing: Partial<WorkspaceBilling> | null;
  terms_url: string | null; terms_accepted_at: Date | null;
}

const billingOf = (b: Partial<WorkspaceBilling> | null): WorkspaceBilling | null =>
  b ? { plan: b.plan ?? null, status: b.status ?? null, manageable: b.manageable !== false } : null;

async function toPlatform(rows: Row[]): Promise<PlatformWorkspace[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [defaults, members] = await Promise.all([
    defaultLimits(),
    query<{ workspace_id: string; email: string; role: string }>('SELECT workspace_id, email, role FROM workspace_members WHERE workspace_id::text = ANY($1::text[]) ORDER BY created_at', [ids]),
  ]);
  return Promise.all(rows.map(async (r) => {
    const mine = members.filter((m) => m.workspace_id === r.id);
    return {
      id: r.id, name: r.name, createdAt: r.created_at.toISOString(), createdBy: r.created_by,
      owners: mine.filter((m) => m.role === 'owner').map((m) => m.email), members: mine.length,
      limits: r.limits, effectiveLimits: r.limits ?? defaults, usage: await usageOf(r.id, r.usage),
      pausedReason: r.paused_reason, billing: billingOf(r.billing),
      terms: r.terms_url && r.terms_accepted_at ? { url: r.terms_url, acceptedAt: r.terms_accepted_at.toISOString() } : null,
    };
  }));
}

const COLS = 'id, name, created_at, created_by, limits, usage, paused_reason, billing, terms_url, terms_accepted_at';

export async function listPlatformWorkspaces(): Promise<PlatformWorkspace[]> {
  requireOn();
  return toPlatform(await query<Row>(`SELECT ${COLS} FROM workspaces ORDER BY created_at, id`));
}

export async function getPlatformWorkspace(wid: string): Promise<PlatformWorkspace> {
  requireOn();
  const [r] = isUuid(wid) ? await query<Row>(`SELECT ${COLS} FROM workspaces WHERE id = $1`, [wid]) : [];
  if (!r) throw new HttpError(404, 'Workspace not found');
  return (await toPlatform([r]))[0];
}

function parseBilling(v: unknown, cur: Partial<WorkspaceBilling> | null): Partial<WorkspaceBilling> | null {
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'billing must be an object or null');
  const o = v as Record<string, unknown>;
  const text = (k: 'plan' | 'status'): string | null => {
    if (!(k in o)) return cur?.[k] ?? null;
    if (o[k] === null) return null;
    if (typeof o[k] !== 'string' || (o[k] as string).length > 200) throw new HttpError(400, `billing.${k} must be text of at most 200 characters, or null`);
    return (o[k] as string).trim() || null;
  };
  if ('manageable' in o && typeof o.manageable !== 'boolean') throw new HttpError(400, 'billing.manageable must be true or false');
  return { plan: text('plan'), status: text('status'), manageable: 'manageable' in o ? (o.manageable as boolean) : cur?.manageable ?? true };
}

/**
 * PATCH /platform/workspaces/{wid}. New limits apply at once: a volume pause starts or ends with them, and its
 * projects' retention is brought within a lower retention limit.
 */
export async function patchPlatformWorkspace(wid: string, body: PlatformWorkspacePatch, by: string): Promise<PlatformWorkspace> {
  requireOn();
  const cur = await getPlatformWorkspace(wid);
  const [raw] = await query<{ billing: Partial<WorkspaceBilling> | null }>('SELECT billing FROM workspaces WHERE id = $1', [wid]);
  const limits = body.limits === undefined ? cur.limits : body.limits === null ? null : parseLimits(body.limits, cur.limits ?? cur.effectiveLimits);
  const billing = body.billing === undefined ? raw.billing : parseBilling(body.billing, raw.billing);
  let paused = cur.pausedReason;
  if (body.pausedReason !== undefined) {
    if (body.pausedReason !== null && (typeof body.pausedReason !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(body.pausedReason))) {
      throw new HttpError(400, 'pausedReason must be a short lower-case word (e.g. billing), or null');
    }
    paused = body.pausedReason;
  }
  // the volume pause follows the (new) limit against what was counted
  const effective = limits ?? (await defaultLimits());
  const over = effective.monthlySignals !== null && cur.usage.signals >= effective.monthlySignals;
  if (paused === 'limit' && !over) paused = null;
  else if (paused === null && over) paused = 'limit';

  await execute('UPDATE workspaces SET limits = $2::jsonb, billing = $3::jsonb, paused_reason = $4 WHERE id = $1',
    [wid, limits ? JSON.stringify(limits) : null, billing ? JSON.stringify(billing) : null, paused]);
  if (effective.retentionDays !== null) {
    await execute('UPDATE projects SET retention_days = $2 WHERE workspace_id = $1 AND COALESCE(retention_days, $3) > $2',
      [wid, effective.retentionDays, DEFAULT_RETENTION_DAYS]);
  }
  forgetLimits(wid);
  console.log(JSON.stringify({ msg: 'platform: workspace updated', workspace: wid, by, limits: body.limits !== undefined, billing: body.billing !== undefined, pausedReason: paused }));
  return getPlatformWorkspace(wid);
}

export async function getDefaults(): Promise<WorkspaceLimits> {
  requireOn();
  return defaultLimits();
}

export async function putDefaults(body: unknown, by: string): Promise<WorkspaceLimits> {
  requireOn();
  return setDefaultLimits(body, by);
}

// ---------------------------------------------------------------- the hand-off to a billing page

const HANDOFF_SECRET = 'handoff-key';
const HANDOFF_MS = 10 * 60_000;

async function handoffKey(create: boolean): Promise<string | null> {
  const key = await getSecret(HANDOFF_SECRET);
  if (key || !create) return key;
  const fresh = randomBytes(32).toString('base64url');
  await putSecret(HANDOFF_SECRET, fresh, 'wgo', 'WGO: signs the billing page hand-off tokens');
  return fresh;
}

const mac = (key: string, data: string) => createHmac('sha256', key).update(data).digest('base64url');

/** POST /api/workspaces/{wid}/billing-link (owners): the billing page with a token saying who opened it, for 10 minutes. */
export async function billingLink(email: string, wid: string, now = Date.now()): Promise<{ url: string }> {
  requireOn();
  const base = process.env.BILLING_URL;
  if (!base) throw new HttpError(404, 'This WGO has no billing page');
  await requireWorkspace(email, wid, 'owner');
  const key = (await handoffKey(true))!;
  const data = Buffer.from(JSON.stringify({ w: wid, e: email, x: now + HANDOFF_MS })).toString('base64url');
  const u = new URL(base);
  u.searchParams.set('t', `${data}.${mac(key, data)}`);
  return { url: u.toString() };
}

/** GET /platform/handoff/{token}: who opened the billing page, for which workspace, with their role now. */
export async function resolveHandoff(token: string, now = Date.now()): Promise<PlatformHandoff> {
  requireOn();
  const [data, sig] = token.split('.');
  const key = await handoffKey(false);
  if (!data || !sig || !key) throw new HttpError(400, 'Bad token');
  const expected = Buffer.from(mac(key, data)), given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new HttpError(400, 'Bad token');
  const { w, e, x } = JSON.parse(Buffer.from(data, 'base64url').toString()) as { w: string; e: string; x: number };
  if (now > x) throw new HttpError(410, 'The link expired: open Plan & billing in WGO again');
  const role = await workspaceRole(e, w);
  if (!role) throw new HttpError(403, 'No longer a member of the workspace');
  const [ws] = await query<{ name: string }>('SELECT name FROM workspaces WHERE id = $1', [w]);
  return { workspaceId: w, workspaceName: ws?.name ?? '', email: e, role };
}
