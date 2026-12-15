import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { DemoOutcome, DemoStarted, DemoState, DemoStatus, GoalInput } from '../contract';
import { query } from './db';
import { applyEvents, emptyProgress, type DemoProgress } from './demo/progress';
import { runDetails, type RunDetails } from './demo/report';
import { publishedFor, tryUrl } from './demo/publish';
import { sharedFor } from './demo/share';
import { DEFAULT_VISITORS, type ProfileId } from './demo/profiles';
import { addressChecker } from './demo/proxy';
import { normalizeStartUrl } from './demo/simulate';
import { HttpError } from './http';
import { createGoal } from './goals';
import { createKiosk } from './kiosks';
import { createProject, removeProject } from './projects';
import { saveSettings } from './recordings';

export { isDemoProject, markFirstData } from './demoProjects';

/**
 * Instant Demo (docs/instant-demo.md): anyone can enter a public website and get WGO's dashboard filled by simulated
 * visitors browsing it, without an account. A demo is
 *
 * - a temporary project (`projects.expires_at`), owned by DEMO_OWNER, an address nobody can sign in as, with
 *   session recording on for every session;
 * - a kiosk token for it: the only credential, given to whoever started the demo. It reads that project and
 *   nothing else, and stops working when the project expires (lib/kiosks.ts);
 * - a run (`demo_runs`), queued for the simulator (handlers/demosim.ts). The simulator has no access to the
 *   database: it sends events through the public ingest like any browser, and reports progress to the demo API
 *   with a secret only the run's message carries (`recordProgress`).
 *
 * Everything a demo stores is synthetic (bot = 'synthetic', forced at ingest for demo projects), and the
 * maintenance job deletes expired demo projects and their data (`expireDemos`).
 *
 * Limits, all configurable (template parameters): runs per IP address per hour, per website per day, per day for the
 * install, runs waiting at once, and a monthly cost budget computed from each run's billed duration.
 */

export const DEMO_OWNER = 'instant-demo@wgo.invalid';
const STALE_MS = 10 * 60_000;
const VISITORS: ProfileId[] = DEFAULT_VISITORS;

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
export function demoConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    perIpPerHour: num(env.DEMO_RUNS_PER_IP_PER_HOUR, 3),
    perSitePerDay: num(env.DEMO_RUNS_PER_SITE_PER_DAY, 10),
    perDay: num(env.DEMO_RUNS_PER_DAY, 300),
    maxWaiting: num(env.DEMO_MAX_WAITING, 20),
    monthlyBudgetUsd: num(env.DEMO_MONTHLY_BUDGET_USD, 30),
    retentionHours: num(env.DEMO_RETENTION_HOURS, 24),
    queueUrl: env.DEMO_QUEUE_URL || null,
    salt: env.DEMO_SALT || 'wgo-instant-demo',
    signupUrl: env.DEMO_SIGNUP_URL || 'https://wgo-analytics.com/account/#/signup?next=/new',
    selfHostUrl: env.DEMO_SELFHOST_URL || 'https://wgo-analytics.com/docs/#deploy-it-yourself',
  };
}

/** The message the simulator gets (SQS, or in-process in development). */
export interface DemoJob { id: string; projectId: string; url: string; writeKey: string; secret: string; visitors: ProfileId[] }

/**
 * Who asked, for the per-IP limit: a keyed hash, never the address. IPv6 by its /64, the block one subscriber
 * usually has, so stepping through it doesn't reset the limit.
 */
export function ipKey(ip: string, salt: string): string {
  let k = ip.trim().toLowerCase();
  if (isIP(k) === 6) {
    const full = expandV6(k);
    k = full ? full.slice(0, 4).join(':') + '::/64' : k;
  }
  return createHash('sha256').update(`${salt}\n${k}`).digest('hex').slice(0, 32);
}
function expandV6(a: string): string[] | null {
  if (a.includes('.')) return null; // v4-mapped: keep as is
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [], t = tail !== undefined && tail ? tail.split(':') : [];
  const fill = a.includes('::') ? 8 - h.length - t.length : 0;
  const parts = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t];
  return parts.length === 8 ? parts.map((x) => x.padStart(4, '0')) : null;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** POST /demo/v1/runs: checks the URL and the limits, creates the demo and queues its run. */
export interface StartOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  /** Whether host:port is a public address (default: resolves it, like the simulator's proxy). */
  checkHost?: (host: string, port: number) => Promise<boolean>;
  /** Hands the run to the simulator (default: SQS, or in-process without DEMO_QUEUE_URL). */
  dispatch?: (job: DemoJob) => Promise<void>;
}

export async function startDemo(rawUrl: unknown, ip: string, opts: StartOptions = {}): Promise<DemoStarted> {
  const now = opts.now ?? new Date();
  const cfg = demoConfig(opts.env ?? process.env);
  const start = typeof rawUrl === 'string' && rawUrl.length <= 2000 ? normalizeStartUrl(rawUrl) : null;
  if (!start) throw new HttpError(400, 'Enter the address of a public website, like https://example.com');
  // a website by its name: an address has no per-site limit worth the name, and no site a visitor would recognize
  if (isIP(start.hostname.replace(/^\[|\]$/g, ''))) throw new HttpError(400, 'Enter the name of a website, like https://example.com');
  const host = start.hostname.toLowerCase().replace(/^www\./, '');
  const port = Number(start.port || (start.protocol === 'https:' ? 443 : 80));

  const who = ipKey(ip, cfg.salt);
  const hourAgo = new Date(now.getTime() - 3600_000), dayAgo = new Date(now.getTime() - 86_400_000);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [c] = await query<{ ip: number; site: number; day: number; waiting: number; cost: number }>(
    `SELECT count(*) FILTER (WHERE ip_hash = $1 AND created_at >= $3)::int AS ip,
            count(*) FILTER (WHERE host = $2 AND created_at >= $4)::int AS site,
            count(*) FILTER (WHERE created_at >= $4)::int AS day,
            count(*) FILTER (WHERE status IN ('queued', 'running') AND created_at >= $5)::int AS waiting,
            COALESCE(sum(cost_usd) FILTER (WHERE created_at >= $6), 0)::float8 AS cost
       FROM demo_runs WHERE created_at >= $6 OR created_at >= $4`,
    [who, host, hourAgo, dayAgo, new Date(now.getTime() - STALE_MS), monthStart],
  );
  if (c.ip >= cfg.perIpPerHour) throw Object.assign(new HttpError(429, 'You have started several demos in the last hour. Try again later, or open one you already started.'), { retryAfter: 3600 });
  if (c.site >= cfg.perSitePerDay) throw Object.assign(new HttpError(429, `${host} had its share of simulated visitors today. Try again tomorrow.`), { retryAfter: 86_400 });
  if (c.day >= cfg.perDay || c.cost >= cfg.monthlyBudgetUsd) throw Object.assign(new HttpError(503, 'The demo is resting for today. Try again tomorrow.'), { retryAfter: 86_400 });
  if (c.waiting >= cfg.maxWaiting) throw Object.assign(new HttpError(503, 'Many demos are running right now. Try again in a minute.'), { retryAfter: 60 });
  // resolved only within the limits, so nobody gets unlimited lookups of names of their choosing
  if (!(await (opts.checkHost ?? addressChecker({}))(start.hostname, port))) throw new HttpError(400, `${start.hostname} isn't a public website we can reach`);

  const expiresAt = new Date(now.getTime() + cfg.retentionHours * 3600_000);
  const project = await createProject(DEMO_OWNER, `Instant demo: ${host}`.slice(0, 100));
  await query('UPDATE projects SET expires_at = $2 WHERE id = $1', [project.id, expiresAt]);
  await saveSettings(project.id, DEMO_OWNER, { enabled: true, samplePercent: 100, maxPerHour: 60, maxPerDay: 60, triggers: [], maskAllText: false });
  const kiosk = await createKiosk(project.id, DEMO_OWNER, { name: 'Instant demo' });
  const id = randomUUID();
  const secret = randomBytes(32).toString('base64url');
  await query(
    `INSERT INTO demo_runs (id, project_id, url, host, ip_hash, status, secret_hash, progress, created_at) VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8)`,
    [id, project.id, start.href, host, who, sha(secret), JSON.stringify(emptyProgress(VISITORS)), now],
  );
  const job: DemoJob = { id, projectId: project.id, url: start.href, writeKey: project.writeKey, secret, visitors: VISITORS };
  try {
    await (opts.dispatch ?? ((j: DemoJob) => dispatch(j, cfg.queueUrl)))(job);
  } catch (err) {
    console.error('demo: could not queue the run', err);
    await finishRun(id, 'failed', 'failed', 'The demo could not start.', null, null);
  }
  return { id, token: kiosk.token, expiresAt: expiresAt.toISOString(), dashboardPath: `#/demo/${kiosk.token}` };
}

let sqs: import('@aws-sdk/client-sqs').SQSClient | undefined;
async function dispatch(job: DemoJob, queueUrl: string | null): Promise<void> {
  if (!queueUrl) {
    // development: the simulator runs in this process, reporting progress directly
    const { runDemo } = await import('../handlers/demosim');
    void runDemo(job, (body) => recordProgress(job.id, job.secret, body)).catch((err) => console.error('demo run failed', err));
    return;
  }
  const { SQSClient, SendMessageCommand } = await import('@aws-sdk/client-sqs');
  sqs ??= new SQSClient({});
  await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(job) }));
}

/** What the simulator reports (POST /demo/v1/runs/{id}/progress). */
export type ProgressBody =
  | { kind: 'start'; durationMs?: number }
  | { kind: 'events'; events: unknown[] }
  | { kind: 'screenshot'; jpeg: string }
  | { kind: 'finish'; outcome: DemoOutcome; error?: string | null; costUsd?: number; result?: unknown };

const MAX_SCREENSHOT = 700_000; // base64; a 390x844 JPEG is usually 40-150 KB
const OUTCOMES = new Set<DemoOutcome>(['done', 'invalid-url', 'unreachable', 'robots', 'failed']);

interface RunRow {
  id: string; project_id: string; url: string | null; host: string; status: DemoStatus; outcome: DemoOutcome | null; secret_hash: string;
  progress: DemoProgress | null; error: string | null; created_at: Date; started_at: Date | null; first_data_at: Date | null; finished_at: Date | null;
}

/** The simulator's reports, checked against the run's secret. `start` claims a queued run once (a redelivered message gets 409). */
export async function recordProgress(id: string, secret: unknown, body: ProgressBody, now = new Date()): Promise<{ ok: true }> {
  if (!/^[0-9a-f-]{36}$/i.test(id) || typeof secret !== 'string' || secret.length > 200) throw new HttpError(404, 'Not found');
  const [row] = await query<RunRow>('SELECT id, project_id, url, host, status, secret_hash, progress FROM demo_runs WHERE id = $1', [id]);
  const given = Buffer.from(sha(secret)), stored = Buffer.from(row?.secret_hash ?? '');
  if (!row || given.length !== stored.length || !timingSafeEqual(given, stored)) throw new HttpError(404, 'Not found');
  if (body?.kind === 'start') {
    const d = Number(body.durationMs);
    const progress = { ...(row.progress ?? emptyProgress(VISITORS)), durationMs: Number.isFinite(d) && d > 0 && d <= 600_000 ? d : undefined };
    const claimed = await query(`UPDATE demo_runs SET status = 'running', started_at = $2, progress = $3 WHERE id = $1 AND status = 'queued' RETURNING id`,
      [id, now, JSON.stringify(progress)]);
    if (!claimed.length) throw new HttpError(409, 'This run has already started');
    return { ok: true };
  }
  if (row.status !== 'running') throw new HttpError(409, 'This run is not running');
  if (body?.kind === 'events' && Array.isArray(body.events)) {
    const next = applyEvents(row.progress ?? emptyProgress(VISITORS), body.events, now);
    await query('UPDATE demo_runs SET progress = $2 WHERE id = $1', [id, JSON.stringify(next)]);
    return { ok: true };
  }
  if (body?.kind === 'screenshot') {
    // a phone's view of the start page, for the shared replay's card: a JPEG, at most once per run
    const jpeg = body.jpeg;
    if (typeof jpeg !== 'string' || jpeg.length > MAX_SCREENSHOT || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(jpeg)) throw new HttpError(400, 'Not a JPEG screenshot');
    await query('UPDATE demo_runs SET screenshot = $2 WHERE id = $1 AND screenshot IS NULL', [id, jpeg]);
    return { ok: true };
  }
  if (body?.kind === 'finish') {
    const outcome = OUTCOMES.has(body.outcome) ? body.outcome : 'failed';
    const cost = typeof body.costUsd === 'number' && Number.isFinite(body.costUsd) && body.costUsd >= 0 && body.costUsd < 10 ? body.costUsd : null;
    // what the report needs of the run (each visitor's pages, broken links) goes with the progress, which is
    // deleted when the demo expires; the result keeps counts only
    const details = runDetails(body.result);
    await query('UPDATE demo_runs SET progress = $2 WHERE id = $1', [id, JSON.stringify({ ...(row.progress ?? emptyProgress(VISITORS)), details })]);
    await finishRun(id, outcome === 'done' ? 'done' : 'failed', outcome, typeof body.error === 'string' ? body.error.slice(0, 300) : null, cost, summary(body.result));
    // the funnel the demo shows: a goal on a page the visitors reached (only a definition: the numbers are the run's events)
    const goal = outcome === 'done' ? demoGoal(details, row.url ?? `https://${row.host}/`) : null;
    if (goal) await createGoal(row.project_id, DEMO_OWNER, goal).catch((e) => console.warn('demo: no goal', e));
    return { ok: true };
  }
  throw new HttpError(400, 'Unknown progress report');
}

/** Pages a site's visitors come for: where a funnel usually ends. */
const KEY_PAGE = /pric|plan|product|feature|solution|contact|demo|sign-?up|register|book|shop|cart|buy|order|download|start/i;

/**
 * The goal a demo's funnel is built on: from the start page, through a click, to the page most of the visitors
 * reached (one a site's visitors usually come for, when they reached one). Null when they saw no other page.
 */
export function demoGoal(details: RunDetails, startUrl: string): GoalInput | null {
  let start = '/';
  try { start = new URL(startUrl).pathname || '/'; } catch { /* the site's root */ }
  const reached = new Map<string, number>();
  for (const list of Object.values(details.paths)) {
    // masked paths ("/order/…") don't match a real one
    for (const p of new Set(list)) if (p !== start && !p.includes('…')) reached.set(p, (reached.get(p) ?? 0) + 1);
  }
  const key = (p: string) => (KEY_PAGE.test(p) ? 1 : 0);
  const [target] = [...reached].sort((a, b) => key(b[0]) - key(a[0]) || b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [];
  if (!target) return null;
  const page = (path: string) => [{ field: 'type', op: 'eq' as const, value: 'pageview' }, { field: 'path', op: 'eq' as const, value: path }];
  return {
    name: `Reached ${target}`.slice(0, 120),
    filters: page(target),
    steps: [
      { name: `Landed on ${start}`.slice(0, 80), filters: page(start) },
      { name: 'Clicked something', filters: [{ field: 'type', op: 'eq', value: 'click' }] },
    ],
  };
}

/** What's kept of a run's result: counts only (no paths of the site, which outlive the demo in demo_runs). */
function summary(r: unknown): object | null {
  const o = r as { visitors?: Array<Record<string, unknown>>; network?: { bytes?: unknown }; durationMs?: unknown } | null;
  if (!o || typeof o !== 'object') return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    durationMs: n(o.durationMs),
    bytes: n(o.network?.bytes),
    visitors: (Array.isArray(o.visitors) ? o.visitors : []).slice(0, 50).map((v) => ({
      id: String(v.visitor ?? '').slice(0, 20), pages: n((v.pages as unknown[])?.length), interactions: n(v.interactions), reason: String(v.reason ?? '').slice(0, 20),
      delivered: n((v.delivered as { ok?: unknown })?.ok), failed: n((v.delivered as { failed?: unknown })?.failed),
    })),
  };
}

async function finishRun(id: string, status: DemoStatus, outcome: DemoOutcome, error: string | null, cost: number | null, result: object | null) {
  await query(
    `UPDATE demo_runs SET status = $2, outcome = $3, error = $4, cost_usd = $5, result = $6, finished_at = now() WHERE id = $1 AND status IN ('queued', 'running')`,
    [id, status, outcome, error, cost, result ? JSON.stringify(result) : null],
  );
}

/** The homepage's getting-started section, next to the try page (DEMO_INFO_URL): where a replay's viewer goes next. */
function getStartedUrl(): string {
  try { return new URL('/#install', tryUrl()).href; } catch { return 'https://wgo-analytics.com/#install'; }
}

/** GET /kiosk/v1/demo: the demo of the token's project. */
export async function demoState(projectId: string, now = new Date(), env: NodeJS.ProcessEnv = process.env, viewer: 'owner' | 'replay' = 'owner'): Promise<DemoState> {
  const cfg = demoConfig(env);
  const [row] = await query<RunRow & { name: string; expires_at: Date }>(
    `SELECT r.id, r.project_id, r.url, r.host, r.status, r.outcome, r.progress, r.error, r.created_at, r.started_at, r.first_data_at, r.finished_at,
            p.name, p.expires_at
       FROM demo_runs r JOIN projects p ON p.id = r.project_id WHERE r.project_id = $1 ORDER BY r.created_at DESC LIMIT 1`,
    [projectId],
  );
  if (!row) throw new HttpError(404, 'This project is not a demo');
  // a run that never reported back (the function died) ends as failed, like a stale site review
  const stale = (row.status === 'queued' || row.status === 'running') && now.getTime() - row.created_at.getTime() > STALE_MS;
  const status: DemoStatus = stale ? 'failed' : row.status;
  let queuePosition: number | null = null;
  if (status === 'queued') {
    const [q] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM demo_runs WHERE status = 'queued' AND created_at < $1 AND created_at >= $2`,
      [row.created_at, new Date(now.getTime() - STALE_MS)]);
    queuePosition = q?.n ?? 0;
  }
  const p = row.progress ?? emptyProgress(VISITORS);
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    id: row.id, project: { id: row.project_id, name: row.name }, host: row.host, startUrl: row.url ?? `https://${row.host}/`,
    status, outcome: stale ? 'failed' : row.outcome, error: stale ? 'The simulation stopped unexpectedly.' : row.error, queuePosition,
    createdAt: row.created_at.toISOString(), startedAt: iso(row.started_at), firstDataAt: iso(row.first_data_at), finishedAt: iso(row.finished_at),
    endsAt: status === 'running' && row.started_at && p.durationMs ? new Date(row.started_at.getTime() + p.durationMs).toISOString() : null,
    expiresAt: row.expires_at.toISOString(),
    visitors: p.visitors, feed: p.feed, pages: p.pages, interactions: p.interactions,
    links: { realTracking: cfg.signupUrl, selfHost: cfg.selfHostUrl, getStarted: getStartedUrl() },
    published: await publishedFor(projectId, now),
    replay: viewer === 'replay',
    shared: viewer === 'owner' ? await sharedFor(projectId, env) : null,
  };
}

/**
 * Maintenance: deletes expired demo projects (their data goes with the normal purge of deleted projects), forgets
 * which website a finished demo was about once its project is gone, and drops runs older than 35 days.
 */
export async function expireDemos(deadline: number, now = new Date()): Promise<{ expired: number }> {
  let expired = 0;
  while (Date.now() < deadline) {
    const rows = await query<{ id: string; write_key: string }>('SELECT id, write_key FROM projects WHERE expires_at IS NOT NULL AND expires_at < $1 LIMIT 25', [now]);
    if (!rows.length) break;
    for (const r of rows) {
      await removeProject(r.id, r.write_key, DEMO_OWNER);
      await query('DELETE FROM demo_shares WHERE project_id = $1', [r.id]);
      await query('UPDATE demo_runs SET url = NULL, progress = NULL, screenshot = NULL WHERE project_id = $1', [r.id]);
      expired++;
    }
  }
  await query('DELETE FROM demo_runs WHERE created_at < $1', [new Date(now.getTime() - 35 * 86_400_000)]);
  // published reports outlive their demo, until they expire too
  await query('DELETE FROM demo_reports WHERE expires_at < $1', [now]);
  return { expired };
}
