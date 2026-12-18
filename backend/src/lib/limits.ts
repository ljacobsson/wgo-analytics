import type { InstallFeatures, WorkspaceFeature, WorkspaceLimits, WorkspaceUsage } from '../contract';
import { WORKSPACE_FEATURES } from '../contract';
import { execute, query } from './db';
import { sendEmail } from './email';
import { HttpError } from './http';
import { getSetting, setSetting } from './installSettings';
import { getJobState, setJobState } from './jobState';
import { emitPlatformEvent } from './platformEvents';
import { DEFAULT_RETENTION_DAYS } from './retention';
import { signalsCountedUntil } from './rollups';
import { workspacesOn } from './tenancy';
import { workspaceOfProject } from './workspaceAccess';

/**
 * A workspace's limits (Workspaces mode): how many projects and seats it has, its monthly volume, the longest
 * retention and which features it may use. Its own limits (workspaces.limits, set through the platform API, e.g. by a
 * billing service from its plan) or, while it has none, the platform's defaults (install setting workspace_defaults).
 * A null limit is no limit. WGO enforces them; what they cost is for whoever sets them.
 *
 * The monthly volume is counted every 15 minutes from the hourly rollups (sweepUsage): owners get an email at 80%
 * and 100%, and at 100% collection pauses for every project in the workspace (budgets.ts collectionPaused) until the
 * month ends or the limit is raised.
 */

export const NO_LIMITS: WorkspaceLimits = { monthlySignals: null, projects: null, seats: null, retentionDays: null, features: {} };
const WARN_AT = [80, 100];
const SWEEP_MS = 15 * 60_000;
const TTL_MS = 60_000;

const FEATURE_LABELS: Record<WorkspaceFeature, string> = {
  fixAgent: 'The GitHub Agent', siteReview: 'Site reviews', aiSearch: 'AI search', googleAds: 'Google Ads', outreach: 'Outreach', recordings: 'Session recordings', mcp: 'AI assistants (MCP)',
};

// ---------------------------------------------------------------- what applies

/** Validates limits from the platform API; leaving a field out keeps it from `base`. */
export function parseLimits(v: unknown, base: WorkspaceLimits = NO_LIMITS): WorkspaceLimits {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new HttpError(400, 'limits must be an object');
  const o = v as Record<string, unknown>;
  const count = (k: 'monthlySignals' | 'projects' | 'seats' | 'retentionDays', max: number): number | null => {
    if (!(k in o)) return base[k];
    const n = o[k];
    if (n === null) return null;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > max) throw new HttpError(400, `limits.${k} must be a whole number from 0 to ${max}, or null for no limit`);
    return n;
  };
  const features = { ...base.features };
  if (o.features !== undefined) {
    if (typeof o.features !== 'object' || o.features === null) throw new HttpError(400, 'limits.features must be an object');
    for (const [k, b] of Object.entries(o.features as Record<string, unknown>)) {
      if (!WORKSPACE_FEATURES.includes(k as WorkspaceFeature)) throw new HttpError(400, `Unknown feature ${k.slice(0, 40)} (${WORKSPACE_FEATURES.join(', ')})`);
      if (typeof b !== 'boolean') throw new HttpError(400, `limits.features.${k} must be true or false`);
      features[k as WorkspaceFeature] = b;
    }
  }
  return {
    monthlySignals: count('monthlySignals', 1e15), projects: count('projects', 1e6), seats: count('seats', 1e6),
    retentionDays: count('retentionDays', 3650), features,
  };
}

export async function defaultLimits(): Promise<WorkspaceLimits> {
  return (await getSetting<WorkspaceLimits>('workspace_defaults')) ?? NO_LIMITS;
}

export async function setDefaultLimits(v: unknown, by: string): Promise<WorkspaceLimits> {
  const limits = parseLimits(v);
  await setSetting('workspace_defaults', limits, by);
  return limits;
}

interface LimitRow { limits: WorkspaceLimits | null; paused_reason: string | null }
const cache = new Map<string, { row: LimitRow | null; exp: number }>();

async function limitRow(wid: string): Promise<LimitRow | null> {
  const hit = cache.get(wid);
  if (hit && hit.exp > Date.now()) return hit.row;
  const [row] = await query<LimitRow>('SELECT limits, paused_reason FROM workspaces WHERE id = $1', [wid]);
  cache.set(wid, { row: row ?? null, exp: Date.now() + TTL_MS });
  if (cache.size > 2000) cache.delete(cache.keys().next().value!);
  return row ?? null;
}

export const forgetLimits = (wid?: string) => { if (wid) cache.delete(wid); else cache.clear(); };

/** The limits that apply to workspace `wid` (null: a project without a workspace), filled in from the defaults. */
export async function limitsOf(wid: string | null): Promise<WorkspaceLimits> {
  const own = wid ? (await limitRow(wid))?.limits : null;
  return own ?? defaultLimits();
}

/** What a workspace's projects can use: on for the install, and allowed by its limits. */
export function featuresOf(limits: WorkspaceLimits, install: InstallFeatures): Record<WorkspaceFeature, boolean> {
  const allowed = (f: WorkspaceFeature) => limits.features[f] !== false;
  return {
    fixAgent: install.fixAgent && allowed('fixAgent'),
    siteReview: install.siteReview && allowed('siteReview'),
    aiSearch: install.aiSearch && allowed('aiSearch'),
    googleAds: install.googleAds && allowed('googleAds'),
    outreach: allowed('outreach'),
    recordings: allowed('recordings'),
    mcp: install.mcp && allowed('mcp'),
  };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

// ---------------------------------------------------------------- enforcement

/** Before a new project in `wid`: 402 when it has as many as it may. */
export async function checkProjectLimit(wid: string): Promise<void> {
  if (!workspacesOn()) return;
  const max = (await limitsOf(wid)).projects;
  if (max === null) return;
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM projects WHERE workspace_id = $1', [wid]);
  if (n >= max) throw new HttpError(402, `This workspace can have ${plural(max, 'project')}. An owner can change its plan for more`);
}

async function seatsUsed(wid: string): Promise<number> {
  const [{ n }] = await query<{ n: number }>(
    `SELECT (SELECT count(*) FROM workspace_members WHERE workspace_id = $1)
          + (SELECT count(*) FROM workspace_invites WHERE workspace_id = $1 AND expires_at > now()) AS n`, [wid]);
  return Number(n);
}

/** Before an invite: 402 when members and pending invites fill every seat. */
export async function checkSeatLimit(wid: string): Promise<void> {
  if (!workspacesOn()) return;
  const max = (await limitsOf(wid)).seats;
  if (max === null) return;
  if ((await seatsUsed(wid)) >= max) throw new HttpError(402, `This workspace has ${plural(max, 'seat')}, all taken by members and pending invites. An owner can change its plan for more`);
}

/** The longest retention project `pid` may keep, when its workspace's limits cap it. */
export async function retentionCap(pid: string): Promise<number | null> {
  if (!workspacesOn()) return null;
  return (await limitsOf(await workspaceOfProject(pid))).retentionDays;
}

/** Whether project `pid` may use feature `f` (always outside Workspaces mode; the install's switches are checked apart). */
export async function featureAllowed(pid: string, f: WorkspaceFeature): Promise<boolean> {
  if (!workspacesOn()) return true;
  return (await limitsOf(await workspaceOfProject(pid))).features[f] !== false;
}

export async function requireFeature(pid: string, f: WorkspaceFeature): Promise<void> {
  if (!(await featureAllowed(pid, f))) throw new HttpError(402, `${FEATURE_LABELS[f]} isn’t included in this workspace’s plan. An owner can change it`);
}

/** Why collection is paused for project `pid`'s workspace, or null (budgets.ts collectionPaused). */
export async function workspacePausedReason(pid: string): Promise<string | null> {
  if (!workspacesOn()) return null;
  const wid = await workspaceOfProject(pid);
  return wid ? (await limitRow(wid))?.paused_reason ?? null : null;
}

// ---------------------------------------------------------------- usage

interface StoredUsage { month: string; signals: number; warned: number[]; checkedAt: string; until?: string | null }

const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);

/** A workspace's usage as shown: this month's counted volume, and its projects and seats now. */
export async function usageOf(wid: string, stored: StoredUsage | null, now = Date.now()): Promise<WorkspaceUsage> {
  const month = monthOf(now);
  const [[{ n }], seats] = await Promise.all([
    query<{ n: number }>('SELECT count(*)::int AS n FROM projects WHERE workspace_id = $1', [wid]),
    seatsUsed(wid),
  ]);
  const current = stored?.month === month ? stored : null;
  return { month, signals: current?.signals ?? 0, projects: n, seats, checkedAt: current?.checkedAt ?? null, countedUntil: current?.until ?? null };
}

/** What each project took in since `since`, from the hourly rollups (like lib/costs.ts signalsByDay). */
async function signalsByProject(since: Date): Promise<Map<string, number>> {
  const rows = await query<{ project_id: string; n: string }>(
    `SELECT project_id, sum(n) AS n FROM (
       SELECT project_id, hour,
              COALESCE(max(CASE WHEN dim = 'signal' THEN events END), sum(CASE WHEN dim = 'type' THEN events END)) AS n
         FROM rollups WHERE (dim = 'type' OR (dim = 'signal' AND key = 'events')) AND hour >= $1 GROUP BY 1, 2
       UNION ALL
       SELECT project_id, hour, events AS n FROM rollups
        WHERE dim = 'signal' AND key IN ('recordings', 'spans', 'logs', 'metric_points') AND hour >= $1
     ) x GROUP BY 1`,
    [since],
  );
  return new Map(rows.map((r) => [r.project_id, Number(r.n)]));
}

const fmt = (n: number) => n.toLocaleString('en-US');

/**
 * Every 15 minutes (MonitorFunction): counts each workspace's volume this month, warns its owners at 80% and 100% of
 * its limit, pauses collection at 100% (and resumes it when a new month starts or the limit is raised), and keeps its
 * projects' retention within its limit. Workspaces mode only.
 */
export async function sweepUsage(now = Date.now(), force = false): Promise<{ workspaces: number; paused: number }> {
  if (!workspacesOn()) return { workspaces: 0, paused: 0 };
  const last = await getJobState('workspace_usage');
  if (!force && last && now - last.getTime() < SWEEP_MS) return { workspaces: 0, paused: 0 };
  await setJobState('workspace_usage', new Date(now));

  const month = monthOf(now);
  const [totals, workspaces, projects, defaults, counted] = await Promise.all([
    signalsByProject(new Date(`${month}-01T00:00:00Z`)),
    query<{ id: string; name: string; limits: WorkspaceLimits | null; usage: StoredUsage | null; paused_reason: string | null }>(
      'SELECT id, name, limits, usage, paused_reason FROM workspaces'),
    query<{ id: string; workspace_id: string }>('SELECT id, workspace_id FROM projects WHERE workspace_id IS NOT NULL'),
    defaultLimits(),
    signalsCountedUntil(),
  ]);
  // a new month's first hour isn't counted yet: nothing of this month is
  const until = counted && monthOf(counted.getTime() - 1) === month ? counted.toISOString() : null;
  const signals = new Map<string, number>();
  for (const p of projects) signals.set(p.workspace_id, (signals.get(p.workspace_id) ?? 0) + (totals.get(p.id) ?? 0));

  let paused = 0;
  for (const w of workspaces) {
    const limits = w.limits ?? defaults;
    const n = signals.get(w.id) ?? 0;
    const warned = w.usage?.month === month ? [...(w.usage.warned ?? [])] : [];
    const limit = limits.monthlySignals;
    const over = limit !== null && n >= limit;
    // only the volume pause is this job's: one the platform set (pausedReason in the platform API) stays
    const reason = over ? 'limit' : w.paused_reason === 'limit' ? null : w.paused_reason;
    for (const pct of WARN_AT) {
      if (limit === null || limit <= 0 || n < (limit * pct) / 100 || warned.includes(pct)) continue;
      warned.push(pct);
      await warn(w.id, w.name, n, limit, pct, month);
    }
    const usage: StoredUsage = { month, signals: n, warned, checkedAt: new Date(now).toISOString(), until };
    await execute('UPDATE workspaces SET usage = $2::jsonb, paused_reason = $3 WHERE id = $1', [w.id, JSON.stringify(usage), reason]);
    if (reason !== w.paused_reason) forgetLimits(w.id);
    if (reason) paused++;
    if (limits.retentionDays !== null) {
      await execute(
        'UPDATE projects SET retention_days = $2 WHERE workspace_id = $1 AND COALESCE(retention_days, $3) > $2',
        [w.id, limits.retentionDays, DEFAULT_RETENTION_DAYS]);
    }
  }
  return { workspaces: workspaces.length, paused };
}

async function warn(wid: string, name: string, n: number, limit: number, pct: number, month: string): Promise<void> {
  await emitPlatformEvent({ type: 'Workspace Usage', detail: { workspaceId: wid, month, signals: n, limit, percent: pct } });
  const owners = await query<{ email: string }>(`SELECT email FROM workspace_members WHERE workspace_id = $1 AND role = 'owner'`, [wid]);
  const next = new Date(`${month}-01T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  await sendEmail({
    to: owners.map((o) => o.email),
    subject: pct >= 100 ? `${name}: WGO stopped collecting data for this month` : `${name} has used ${pct}% of this month’s volume on WGO`,
    text: [
      `The workspace "${name}" has taken in ${fmt(n)} ingestion items (events, recordings, spans, logs and metric points) this month, of the ${fmt(limit)} it can.`,
      '',
      pct >= 100
        ? `Collection is paused for all of its projects until ${next.toISOString().slice(0, 10)}, or until its limit is raised. Its dashboards keep what was collected.`
        : 'At 100% collection pauses for all of its projects until the month ends.',
      '',
      'An owner can change the workspace’s plan in WGO: Workspace settings → Usage.',
    ].join('\n'),
  });
}
