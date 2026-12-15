import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  SITE_FINDING_CATEGORIES, type FixStep, type FixSummary, type PrState, type SiteCrawl, type SiteCrawlPage, type SiteFinding, type SiteFindingCategory,
  type SiteFindingOutcome, type SiteFindingRefs, type SiteFindingSeverity, type SiteFindingStatus, type SiteFindingsUpdate, type SiteReview, type SiteReviewSettings, type SiteReviewSettingsInput,
  type SiteReviewStatus, type SiteReviewSummary, type SiteSchedule,
} from '../contract';
import { collectionPaused } from './budgets';
import { execute, query } from './db';
import { recordMerge } from './deployments';
import { effectiveConfig, modelLabel } from './fixConfig';
import { HttpError } from './http';
import { fixAgentOn, siteReviewOn } from './installSettings';
import { getJobState, setJobState } from './jobState';
import type { CrawlSnapshot } from './siteReview/crawl';
import type { FindingDraft } from './siteReview/checks';
import { validGlobs } from './siteReview/glob';
import { location } from './store/files';
import { requireFeature } from './limits';

/**
 * Site reviews: per-project settings, crawls (cached for 3 hours), reviews and their findings. The work itself runs
 * in SiteReviewFunction (handlers/sitereview.ts → lib/siteReview/run.ts), started here by dispatch.
 *
 * A finding is matched across reviews by its key, so a weekly review doesn't report the same thing every week:
 * dismissed findings are never reported again, open ones are marked as seen again, and done/resolved ones that turn
 * up again are opened again.
 */

export const CRAWL_TTL_MS = 3 * 3600_000;
/** A crawl or review that hasn't finished after this long died with its Lambda (it stops itself after 14 minutes). */
const STALE_MS = 20 * 60_000;
export const MAX_FIX_FINDINGS = 20;

const DEFAULTS: SiteReviewSettingsInput = {
  schedule: 'off', weekday: 1, monthday: 1, hour: 6, tz: 'UTC', exclude: [], maxPages: 25,
  categories: [...SITE_FINDING_CATEGORIES], maxFindings: null, instructions: null,
};

// ---------------------------------------------------------------- settings

interface SettingsRow {
  project_id: string; schedule: SiteSchedule; weekday: number; monthday: number; hour: number; tz: string;
  exclude: string[] | null; max_pages: number; categories: SiteFindingCategory[] | null; max_findings: number | null; instructions: string | null;
  last_slot: Date | null; updated_by: string | null; updated_at: Date | null;
}

export async function settingsInput(pid: string): Promise<SiteReviewSettingsInput & { lastSlot: Date | null }> {
  const [r] = await query<SettingsRow>('SELECT * FROM site_review_settings WHERE project_id = $1', [pid]);
  if (!r) return { ...DEFAULTS, lastSlot: null };
  return {
    schedule: r.schedule, weekday: r.weekday, monthday: r.monthday, hour: r.hour, tz: r.tz, exclude: r.exclude ?? [],
    maxPages: r.max_pages, categories: r.categories?.length ? r.categories : [...SITE_FINDING_CATEGORIES], maxFindings: r.max_findings ?? null,
    instructions: r.instructions, lastSlot: r.last_slot,
  };
}

export async function siteOrigin(pid: string): Promise<string | null> {
  const [r] = await query<{ origin: string | null }>('SELECT origin FROM project_sites WHERE project_id = $1', [pid]);
  return r?.origin ?? null;
}

export async function getSettings(pid: string, now = Date.now()): Promise<SiteReviewSettings> {
  const [s, origin, enabled, cfg, fix, [meta]] = await Promise.all([
    settingsInput(pid), siteOrigin(pid), siteReviewOn(), effectiveConfig(pid), fixReady(pid),
    query<{ updated_by: string | null; updated_at: Date | null }>('SELECT updated_by, updated_at FROM site_review_settings WHERE project_id = $1', [pid]),
  ]);
  const { lastSlot: _ignored, ...input } = s;
  const next = nextSlot(input, now);
  return {
    ...input, origin, enabled, fixAgent: fix,
    model: { provider: cfg.provider, modelId: cfg.modelId, label: modelLabel(cfg.provider, cfg.modelId) },
    nextRunAt: enabled && origin && next ? new Date(next).toISOString() : null,
    updatedBy: meta?.updated_by ?? null, updatedAt: meta?.updated_at?.toISOString() ?? null,
  };
}

/** Whether the project can hand findings to the GitHub Agent: it's on for the install and the project, with a repository. */
export async function fixReady(pid: string): Promise<boolean> {
  if (!(await fixAgentOn())) return false;
  const [r] = await query<{ ok: boolean }>(
    `SELECT s.enabled AND s.installation_id IS NOT NULL AND EXISTS (SELECT 1 FROM fix_repos r WHERE r.project_id = s.project_id) AS ok
       FROM fix_settings s WHERE s.project_id = $1`, [pid]);
  return !!r?.ok;
}

const int = (v: unknown, min: number, max: number, name: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`);
  return n;
};

export function validTz(tz: unknown): string {
  if (typeof tz !== 'string' || !tz || tz.length > 64) throw new HttpError(400, 'tz must be an IANA time zone, e.g. Europe/Stockholm');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new HttpError(400, `Unknown time zone: ${tz}`);
  }
  return tz;
}

/** PATCH …/site-review/settings (owners): a partial SiteReviewSettingsInput. */
export async function saveSettings(pid: string, email: string, body: Partial<SiteReviewSettingsInput>): Promise<SiteReviewSettings> {
  const cur = await settingsInput(pid);
  const next: SiteReviewSettingsInput = { ...cur };
  if (body.schedule !== undefined) {
    if (!['off', 'daily', 'weekly', 'monthly'].includes(body.schedule)) throw new HttpError(400, 'schedule must be off, daily, weekly or monthly');
    next.schedule = body.schedule;
  }
  if (body.weekday !== undefined) next.weekday = int(body.weekday, 0, 6, 'weekday');
  if (body.monthday !== undefined) next.monthday = int(body.monthday, 1, 28, 'monthday');
  if (body.hour !== undefined) next.hour = int(body.hour, 0, 23, 'hour');
  if (body.tz !== undefined) next.tz = validTz(body.tz);
  if (body.maxPages !== undefined) next.maxPages = int(body.maxPages, 5, 100, 'maxPages');
  if (body.maxFindings !== undefined) next.maxFindings = body.maxFindings === null ? null : int(body.maxFindings, 1, 100, 'maxFindings');
  if (body.exclude !== undefined) {
    try {
      next.exclude = validGlobs(body.exclude);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }
  if (body.categories !== undefined) {
    if (!Array.isArray(body.categories) || !body.categories.length || body.categories.some((c) => !SITE_FINDING_CATEGORIES.includes(c))) {
      throw new HttpError(400, `categories must be one or more of ${SITE_FINDING_CATEGORIES.join(', ')}`);
    }
    next.categories = SITE_FINDING_CATEGORIES.filter((c) => body.categories!.includes(c));
  }
  if (body.instructions !== undefined) {
    if (body.instructions !== null && typeof body.instructions !== 'string') throw new HttpError(400, 'instructions must be text');
    const t = body.instructions?.trim() || null;
    if (t && t.length > 4000) throw new HttpError(400, 'instructions are at most 4000 characters');
    next.instructions = t;
  }
  // a changed schedule starts counting from now: the slot that just passed doesn't run
  const slot = next.schedule !== 'off' ? lastSlot(next, Date.now()) : null;
  const scheduleChanged = next.schedule !== cur.schedule || next.weekday !== cur.weekday || next.monthday !== cur.monthday || next.hour !== cur.hour || next.tz !== cur.tz;
  await execute(
    `INSERT INTO site_review_settings (project_id, schedule, weekday, monthday, hour, tz, exclude, max_pages, categories, instructions, last_slot, updated_by, max_findings, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10, $11, $12, $13, now())
     ON CONFLICT (project_id) DO UPDATE SET schedule = EXCLUDED.schedule, weekday = EXCLUDED.weekday, monthday = EXCLUDED.monthday,
       hour = EXCLUDED.hour, tz = EXCLUDED.tz, exclude = EXCLUDED.exclude, max_pages = EXCLUDED.max_pages, categories = EXCLUDED.categories,
       instructions = EXCLUDED.instructions, max_findings = EXCLUDED.max_findings, last_slot = ${scheduleChanged ? 'EXCLUDED.last_slot' : 'site_review_settings.last_slot'},
       updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [pid, next.schedule, next.weekday, next.monthday, next.hour, next.tz, JSON.stringify(next.exclude), next.maxPages, JSON.stringify(next.categories),
      next.instructions, slot ? new Date(slot) : null, email, next.maxFindings],
  );
  return getSettings(pid);
}

// ---------------------------------------------------------------- schedule

const HOUR = 3600_000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const formats = new Map<string, Intl.DateTimeFormat>();
function localParts(t: number, tz: string): { weekday: number; day: number; hour: number; minute: number } {
  let f = formats.get(tz);
  if (!f) formats.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })));
  const parts = f.formatToParts(new Date(t));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { weekday: WEEKDAYS.indexOf(get('weekday')), day: Number(get('day')), hour: Number(get('hour')), minute: Number(get('minute')) };
}

type Schedule = Pick<SiteReviewSettingsInput, 'schedule' | 'weekday' | 'monthday' | 'hour' | 'tz'>;
const STEP = 15 * 60_000;

function isSlot(s: Schedule, t: number): boolean {
  const p = localParts(t, s.tz);
  if (p.hour !== s.hour || p.minute !== 0) return false;
  return s.schedule === 'daily' ? true : s.schedule === 'weekly' ? p.weekday === s.weekday : s.schedule === 'monthly' ? p.day === s.monthday : false;
}

/** The next scheduled time after `now`: the whole local hour, searched a quarter hour at a time (time zones with odd offsets). */
export function nextSlot(s: Schedule, now: number): number | null {
  if (s.schedule === 'off') return null;
  for (let t = Math.floor(now / STEP) * STEP + STEP; t < now + 32 * 24 * HOUR; t += STEP) if (isSlot(s, t)) return t;
  return null;
}

/** The latest scheduled time at or before `now`, looking back at most `back`. */
export function lastSlot(s: Schedule, now: number, back = 32 * 24 * HOUR): number | null {
  if (s.schedule === 'off') return null;
  for (let t = Math.floor(now / STEP) * STEP; t > now - back; t -= STEP) if (isSlot(s, t)) return t;
  return null;
}

// ---------------------------------------------------------------- dispatch

let lambda: LambdaClient | undefined;

/** Hand a crawl or review to SiteReviewFunction (async; locally, without the function, it runs in this process). */
async function dispatch(mode: 'crawl' | 'review', projectId: string, id: string): Promise<void> {
  const fn = process.env.SITE_REVIEW_FUNCTION;
  if (!fn) {
    const run = await import('./siteReview/run');
    void (mode === 'crawl' ? run.runCrawl(projectId, id) : run.runReview(projectId, id)).catch((err) => console.error(`site ${mode} failed`, err));
    return;
  }
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ mode, projectId, id })) }));
}

async function requireOn(pid: string): Promise<string> {
  if (!(await siteReviewOn())) throw new HttpError(409, 'Site reviews are off for this WGO: an admin turns them on on the GitHub Agent page');
  const origin = await siteOrigin(pid);
  if (!origin) throw new HttpError(409, 'WGO hasn’t found a public website for this project yet: it picks the public address with the most pageviews, once a day');
  if (await collectionPaused(pid)) throw new HttpError(409, 'A cost budget stopped this project, so site reviews don’t run either');
  return origin;
}

// ---------------------------------------------------------------- crawls

interface CrawlRow {
  project_id: string; id: string; status: SiteCrawl['status']; origin: string; pages: SiteCrawlPage[] | null; data_key: string | null;
  error: string | null; requested_by: string | null; created_at: Date; finished_at: Date | null;
}

export const crawlKey = (pid: string, id: string) => `site-crawls/project_id=${pid}/${id}/crawl.json.gz`;
export const shotKey = (pid: string, crawlId: string, path: string, device: string) =>
  `site-crawls/project_id=${pid}/${crawlId}/${createHash('sha1').update(path).digest('hex').slice(0, 16)}-${device}.jpg`;

function toCrawl(r: CrawlRow, now = Date.now()): SiteCrawl {
  const stale = (r.status === 'queued' || r.status === 'running') && now - r.created_at.getTime() > STALE_MS;
  return {
    id: r.id, status: stale ? 'failed' : r.status, origin: r.origin, pages: r.pages ?? [], error: stale ? 'The crawl stopped before it finished' : r.error,
    createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
    expiresAt: new Date(r.created_at.getTime() + CRAWL_TTL_MS).toISOString(),
  };
}

/**
 * The newest setup crawl of the site still cached (under 3 hours old, of the current origin, not failed). Crawls a
 * review makes (requested_by NULL) leave excluded pages out, so they're never what setup shows.
 */
export async function cachedCrawl(pid: string, origin: string | null, now = Date.now()): Promise<CrawlRow | null> {
  if (!origin) return null;
  const [r] = await query<CrawlRow>(
    `SELECT * FROM site_crawls WHERE project_id = $1 AND origin = $2 AND created_at > $3 AND status <> 'failed' AND requested_by IS NOT NULL
      ORDER BY created_at DESC LIMIT 1`,
    [pid, origin, new Date(now - CRAWL_TTL_MS)]);
  if (!r) return null;
  return toCrawl(r, now).status === 'failed' ? null : r;
}

/** GET …/site-review/crawl */
export async function getCrawl(pid: string): Promise<SiteCrawl | null> {
  const origin = await siteOrigin(pid);
  if (!origin) return null;
  const [r] = await query<CrawlRow>(
    `SELECT * FROM site_crawls WHERE project_id = $1 AND origin = $2 AND created_at > $3 AND requested_by IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
    [pid, origin, new Date(Date.now() - CRAWL_TTL_MS)]);
  return r ? toCrawl(r) : null;
}

/** POST …/site-review/crawl {force?}: the cached crawl, or a new one. */
export async function startCrawl(pid: string, by: string, body: { force?: unknown } = {}): Promise<SiteCrawl> {
  const origin = await requireOn(pid);
  const cached = await cachedCrawl(pid, origin);
  if (cached && (body.force !== true || cached.status === 'queued' || cached.status === 'running')) return toCrawl(cached);
  const id = await newCrawl(pid, origin, by);
  try {
    await dispatch('crawl', pid, id);
  } catch (err) {
    console.error('starting a site crawl failed', err);
    await execute(`UPDATE site_crawls SET status = 'failed', error = 'Couldn’t start the crawl', finished_at = now() WHERE project_id = $1 AND id = $2`, [pid, id]);
    throw new HttpError(502, 'Couldn’t start the crawl. Try again');
  }
  const [r] = await query<CrawlRow>('SELECT * FROM site_crawls WHERE project_id = $1 AND id = $2', [pid, id]);
  return toCrawl(r);
}

export async function newCrawl(pid: string, origin: string, by: string | null, status: 'queued' | 'running' = 'queued'): Promise<string> {
  const id = randomUUID();
  await execute(`INSERT INTO site_crawls (project_id, id, status, origin, pages, requested_by) VALUES ($1, $2, $3, $4, '[]'::jsonb, $5)`, [pid, id, status, origin, by]);
  return id;
}

/**
 * The setup crawl a review may reuse: cached, finished, and no review finished since it was made. Later reviews
 * render the site again, so they see what changed (someone fixing findings and reviewing again).
 */
export async function reusableCrawl(pid: string, origin: string, reviewId: string): Promise<CrawlRow | null> {
  const c = await cachedCrawl(pid, origin);
  if (!c || c.status !== 'done' || !c.data_key) return null;
  const [later] = await query('SELECT 1 FROM site_reviews WHERE project_id = $1 AND id <> $2 AND status = $3 AND created_at > $4 LIMIT 1', [pid, reviewId, 'done', c.created_at]);
  return later ? null : c;
}

export async function crawlRow(pid: string, id: string): Promise<CrawlRow | null> {
  return (await query<CrawlRow>('SELECT * FROM site_crawls WHERE project_id = $1 AND id = $2', [pid, id]))[0] ?? null;
}

export async function saveSnapshot(pid: string, id: string, snap: CrawlSnapshot): Promise<string> {
  const key = crawlKey(pid, id);
  await location().put(key, gzipSync(Buffer.from(JSON.stringify(snap))));
  return key;
}

/** Keeps the newest few crawls of a project (and their screenshots); older ones are only history. */
const KEEP_CRAWLS = 4;
export async function pruneCrawls(pid: string): Promise<void> {
  const old = await query<{ id: string }>(
    `SELECT id FROM site_crawls WHERE project_id = $1 AND status IN ('done', 'failed') ORDER BY created_at DESC OFFSET $2`, [pid, KEEP_CRAWLS]);
  for (const { id } of old) {
    const files = await location().list(`site-crawls/project_id=${pid}/${id}/`);
    if (files.length) await location().remove(files.map((f) => f.key));
    await execute('DELETE FROM site_crawls WHERE project_id = $1 AND id = $2', [pid, id]);
  }
}

export async function loadSnapshot(key: string): Promise<CrawlSnapshot | null> {
  const bytes = await location().get(key);
  return bytes ? (JSON.parse(gunzipSync(bytes).toString('utf8')) as CrawlSnapshot) : null;
}

// ---------------------------------------------------------------- reviews

export interface ReviewRow {
  project_id: string; id: string; trigger: SiteReview['trigger']; requested_by: string | null; status: SiteReviewStatus; origin: string;
  crawl_id: string | null; model_id: string; summary: string | null; counts: { pages?: number; found?: number; stillOpen?: number; resolved?: number } | null;
  steps: FixStep[] | null; input_tokens: string | number; output_tokens: string | number; cost_usd: number | null; error: string | null;
  created_at: Date; started_at: Date | null; finished_at: Date | null;
}

const LIVE: SiteReviewStatus[] = ['queued', 'running'];

function summaryOf(r: ReviewRow, now = Date.now()): SiteReviewSummary {
  const stale = LIVE.includes(r.status) && now - r.created_at.getTime() > STALE_MS;
  const c = r.counts ?? {};
  return {
    id: r.id, status: stale ? 'failed' : r.status, trigger: r.trigger, requestedBy: r.requested_by, origin: r.origin,
    pages: c.pages ?? 0, found: c.found ?? 0, stillOpen: c.stillOpen ?? 0, resolved: c.resolved ?? 0, costUsd: r.cost_usd,
    createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
  };
}

function toReview(r: ReviewRow): SiteReview {
  const s = summaryOf(r);
  return {
    ...s, summary: r.summary, steps: r.steps ?? [], error: s.status === 'failed' && !r.error ? 'The review stopped before it finished' : r.error,
    modelId: r.model_id, inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), startedAt: r.started_at?.toISOString() ?? null,
  };
}

export async function reviewRow(pid: string, id: string): Promise<ReviewRow> {
  const [r] = await query<ReviewRow>('SELECT * FROM site_reviews WHERE project_id = $1 AND id = $2', [pid, id]);
  if (!r) throw new HttpError(404, 'Review not found');
  return r;
}

export async function listReviews(pid: string, q: { limit?: string } = {}): Promise<SiteReviewSummary[]> {
  const limit = Math.min(Math.max(Number(q.limit) || 20, 1), 100);
  const rows = await query<ReviewRow>('SELECT * FROM site_reviews WHERE project_id = $1 ORDER BY created_at DESC LIMIT $2', [pid, limit]);
  return rows.map((r) => summaryOf(r));
}

export const getReview = async (pid: string, id: string): Promise<SiteReview> => toReview(await reviewRow(pid, id));

export async function cancelReview(pid: string, id: string): Promise<SiteReview> {
  await execute(`UPDATE site_reviews SET status = 'cancelled', finished_at = now() WHERE project_id = $1 AND id = $2 AND status IN ('queued', 'running')`, [pid, id]);
  return getReview(pid, id);
}

/** POST …/site-review/reviews (any member), MCP start_site_review, and the schedule. */
export async function startReview(pid: string, by: string | null, trigger: SiteReview['trigger'] = 'manual'): Promise<SiteReview> {
  const origin = await requireOn(pid);
  await requireFeature(pid, 'siteReview');
  const live = await query<ReviewRow>(`SELECT * FROM site_reviews WHERE project_id = $1 AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 3`, [pid]);
  for (const r of live) {
    if (summaryOf(r).status === 'failed') await execute(`UPDATE site_reviews SET status = 'failed', error = 'The review stopped before it finished', finished_at = now() WHERE project_id = $1 AND id = $2 AND status IN ('queued', 'running')`, [pid, r.id]);
    else throw new HttpError(409, 'A review of this site is already running');
  }
  const id = randomUUID();
  await execute(
    `INSERT INTO site_reviews (project_id, id, trigger, requested_by, status, origin, model_id, steps) VALUES ($1, $2, $3, $4, 'queued', $5, $6, '[]'::jsonb)`,
    [pid, id, trigger, by, origin, (await effectiveConfig(pid)).modelId],
  );
  try {
    await dispatch('review', pid, id);
  } catch (err) {
    console.error('starting a site review failed', err);
    await execute(`UPDATE site_reviews SET status = 'failed', error = 'Couldn’t start the review', finished_at = now() WHERE project_id = $1 AND id = $2`, [pid, id]);
    throw new HttpError(502, 'Couldn’t start the review. Try again');
  }
  return getReview(pid, id);
}

// ---------------------------------------------------------------- findings

interface FindingRow {
  project_id: string; id: string; key: string; review_id: string; last_review_id: string; category: SiteFindingCategory; severity: SiteFindingSeverity;
  path: string; title: string; evidence: string; suggestion: string; before_text: string | null; after_text: string | null; impact: number;
  source: SiteFinding['source']; refs: SiteFindingRefs | null; outcome: SiteFindingOutcome | null; status: SiteFindingStatus; status_by: string | null; status_note: string | null; status_at: Date | null;
  fix_run_id: string | null; created_at: Date; last_seen_at: Date;
  // joined from fix_runs
  fix_status?: FixSummary['status'] | null; pr_url?: string | null; pr_number?: number | null; pr_state?: PrState | null;
}

const SEVERITY_RANK: Record<SiteFindingSeverity, number> = { high: 0, medium: 1, low: 2 };

function toFinding(r: FindingRow, origin: string | null): SiteFinding {
  return {
    id: r.id, category: r.category, severity: r.severity, path: r.path, url: origin ? origin.replace(/\/$/, '') + r.path : r.path,
    title: r.title, evidence: r.evidence, suggestion: r.suggestion, before: r.before_text, after: r.after_text, impact: r.impact, source: r.source,
    refs: r.refs ?? null, outcome: r.outcome ?? null, status: r.status, statusBy: r.status_by, statusNote: r.status_note, statusAt: r.status_at?.toISOString() ?? null,
    reviewId: r.review_id, lastReviewId: r.last_review_id,
    fix: r.fix_run_id && r.fix_status ? { runId: r.fix_run_id, status: r.fix_status, prUrl: r.pr_url ?? null, prNumber: r.pr_number ?? null, prState: r.pr_state ?? null } : null,
    createdAt: r.created_at.toISOString(), lastSeenAt: r.last_seen_at.toISOString(),
  };
}

const STATUSES: SiteFindingStatus[] = ['open', 'dismissed', 'done', 'resolved'];

/** GET …/site-review/findings?status&category&reviewId&ids: severity first, then the most viewed pages. */
export async function listFindings(pid: string, q: { status?: string; category?: string; reviewId?: string; ids?: string | string[] }): Promise<SiteFinding[]> {
  const params: unknown[] = [pid];
  const where = ['f.project_id = $1'];
  const ids = Array.isArray(q.ids) ? q.ids : q.ids ? q.ids.split(',') : [];
  if (ids.length) {
    if (ids.length > 100 || ids.some((i) => !UUID.test(i))) throw new HttpError(400, 'ids must be up to 100 finding ids');
    where.push(`f.id = ANY($${params.push(ids)}::uuid[])`);
  } else if (q.status !== 'all') {
    const st = (q.status ?? 'open').split(',').filter(Boolean);
    if (st.some((s) => !STATUSES.includes(s as SiteFindingStatus))) throw new HttpError(400, `status must be ${STATUSES.join(', ')} or all`);
    where.push(`f.status = ANY($${params.push(st)}::text[])`);
  }
  if (q.category) {
    const cats = q.category.split(',').filter(Boolean);
    if (cats.some((c) => !SITE_FINDING_CATEGORIES.includes(c as SiteFindingCategory))) throw new HttpError(400, `category must be one of ${SITE_FINDING_CATEGORIES.join(', ')}`);
    where.push(`f.category = ANY($${params.push(cats)}::text[])`);
  }
  if (q.reviewId) {
    if (!UUID.test(q.reviewId)) throw new HttpError(400, 'reviewId must be a review id');
    where.push(`(f.review_id = $${params.push(q.reviewId)} OR f.last_review_id = $${params.length})`);
  }
  const [rows, origin] = await Promise.all([
    query<FindingRow>(
      `SELECT f.*, r.status AS fix_status, r.pr_url, r.pr_number, r.pr_state FROM site_findings f
         LEFT JOIN fix_runs r ON r.project_id = f.project_id AND r.id = f.fix_run_id
        WHERE ${where.join(' AND ')} ORDER BY f.last_seen_at DESC LIMIT 1000`, params),
    siteOrigin(pid),
  ]);
  return rows.map((r) => toFinding(r, origin)).sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.impact - a.impact);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PATCH …/site-review/findings and MCP update_site_findings: people mark findings done, dismissed or open again. */
export async function updateFindings(pid: string, email: string, body: Partial<SiteFindingsUpdate>): Promise<SiteFinding[]> {
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids)] : [];
  if (!ids.length || ids.length > 100 || ids.some((i) => typeof i !== 'string' || !UUID.test(i))) throw new HttpError(400, 'ids must be 1-100 finding ids');
  if (!body.status || !['open', 'dismissed', 'done'].includes(body.status)) throw new HttpError(400, 'status must be open, dismissed or done');
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 500)) throw new HttpError(400, 'note must be text of at most 500 characters');
  const n = await execute(
    `UPDATE site_findings SET status = $3, status_by = $4, status_note = $5, status_at = now() WHERE project_id = $1 AND id = ANY($2::uuid[])`,
    [pid, ids, body.status, email, body.note?.trim() || null]);
  if (!n) throw new HttpError(404, 'No findings with those ids');
  return listFindings(pid, { ids });
}

/** The counts a review reports. */
export interface Tally { found: number; stillOpen: number; resolved: number }

/** recordFinding's answer when the finding would be new but the review may not add any more (maxFindings). */
export const OVER_LIMIT = 'over-limit';

/**
 * Store one finding from a review. Matched by key (checks) or by `previousId` (the agent naming an earlier finding):
 * dismissed → dropped; open → seen again; done/resolved → open again (it's back). Returns the finding's id, null
 * when it was dropped, or OVER_LIMIT when it would count as new (a new one, or one that's back) but `canAdd` is false.
 */
export async function recordFinding(pid: string, reviewId: string, d: FindingDraft, impact: number, tally: Tally, previousId?: string | null, canAdd = true): Promise<string | null> {
  let prev: FindingRow | undefined;
  if (previousId && UUID.test(previousId)) [prev] = await query<FindingRow>('SELECT * FROM site_findings WHERE project_id = $1 AND id = $2', [pid, previousId]);
  else if (d.source !== 'agent') [prev] = await query<FindingRow>('SELECT * FROM site_findings WHERE project_id = $1 AND key = $2 ORDER BY created_at DESC LIMIT 1', [pid, d.key]);
  else {
    // the agent didn't name an earlier finding: the same page, category and exact text (or title) is the same one
    [prev] = await query<FindingRow>(
      `SELECT * FROM site_findings WHERE project_id = $1 AND source = 'agent' AND path = $2 AND category = $3
          AND (($4::text IS NOT NULL AND before_text = $4) OR lower(title) = lower($5))
        ORDER BY created_at DESC LIMIT 1`,
      [pid, d.path, d.category, d.before, d.title]);
  }
  if (prev?.status === 'dismissed') return null;
  if (prev) {
    if (prev.last_review_id === reviewId) return prev.id; // the agent named it twice
    const reopen = prev.status === 'done' || prev.status === 'resolved';
    if (reopen && !canAdd) return OVER_LIMIT;
    const again = d.source === 'ai_search' ? 'Found again by a later AI search check' : 'Found again by a later review';
    await execute(
      `UPDATE site_findings SET last_review_id = $3, last_seen_at = now(), severity = $4, title = $5, evidence = $6, suggestion = $7,
         before_text = $8, after_text = $9, impact = $10, refs = $11${reopen ? `, status = 'open', status_by = NULL, status_note = $12, status_at = now()` : ''}
        WHERE project_id = $1 AND id = $2`,
      [pid, prev.id, reviewId, d.severity, d.title, d.evidence, d.suggestion, d.before, d.after, impact, d.refs ? JSON.stringify(d.refs) : null, ...(reopen ? [again] : [])]);
    if (reopen) tally.found++;
    else tally.stillOpen++;
    return prev.id;
  }
  if (!canAdd) return OVER_LIMIT;
  const id = randomUUID();
  await execute(
    `INSERT INTO site_findings (project_id, id, key, review_id, last_review_id, category, severity, path, title, evidence, suggestion, before_text, after_text, impact, source, status, refs)
     VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'open', $15)`,
    [pid, id, d.source === 'agent' ? `agent:${id}` : d.key, reviewId, d.category, d.severity, d.path, d.title, d.evidence, d.suggestion, d.before, d.after, impact, d.source,
      d.refs ? JSON.stringify(d.refs) : null]);
  tally.found++;
  return id;
}

/**
 * After the checks ran: earlier open check findings on pages this review looked at, in categories it checked, that
 * weren't found again are fixed.
 */
export async function resolveMissingChecks(pid: string, reviewId: string, paths: string[], categories: SiteFindingCategory[], tally: Tally, lighthousePaths: string[] = []): Promise<void> {
  if (!paths.length || !categories.length) return;
  // Lighthouse findings (siteReview/lighthouse.ts) only where this review had a recent Lighthouse report to check
  const n = await execute(
    `UPDATE site_findings SET status = 'resolved', status_by = NULL, status_note = 'Not found by a later review', status_at = now()
      WHERE project_id = $1 AND status = 'open' AND source = 'check' AND last_review_id <> $2 AND path = ANY($3::text[]) AND category = ANY($4::text[])
        AND (key NOT LIKE 'lh:%' OR path = ANY($5::text[]))`,
    [pid, reviewId, paths, categories, lighthousePaths]);
  tally.resolved += n;
}

/** The agent says an earlier finding is fixed. */
export async function resolveFinding(pid: string, reviewId: string, id: string, reason: string, tally: Tally): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const n = await execute(
    `UPDATE site_findings SET status = 'resolved', status_by = NULL, status_note = $4, status_at = now(), last_review_id = $3
      WHERE project_id = $1 AND id = $2 AND status = 'open'`,
    [pid, id, reviewId, reason.slice(0, 500)]);
  tally.resolved += n;
  return n > 0;
}

/** Earlier findings the agent should know about: open and dismissed, newest first. */
export async function previousFindings(pid: string, limit = 150): Promise<Array<Pick<FindingRow, 'id' | 'category' | 'severity' | 'path' | 'title' | 'status' | 'source' | 'before_text'>>> {
  return query(
    `SELECT id, category, severity, path, title, status, source, before_text FROM site_findings
      WHERE project_id = $1 AND status IN ('open', 'dismissed') ORDER BY last_seen_at DESC LIMIT $2`, [pid, limit]);
}

// ---------------------------------------------------------------- the GitHub Agent

/** Findings a GitHub Agent run will fix (1-20, open, not already being fixed), for lib/fixes.ts startRun. */
export async function findingsForFix(pid: string, ids: unknown): Promise<SiteFinding[]> {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_FIX_FINDINGS || ids.some((i) => typeof i !== 'string' || !UUID.test(i))) {
    throw new HttpError(400, `findingIds must be 1-${MAX_FIX_FINDINGS} site review finding ids`);
  }
  const found = await listFindings(pid, { ids: ids as string[] });
  if (found.length !== new Set(ids).size) throw new HttpError(404, 'Some of those findings don’t exist');
  const closed = found.filter((f) => f.status !== 'open');
  if (closed.length) throw new HttpError(409, `${closed.length === 1 ? 'A finding is' : `${closed.length} findings are`} no longer open`);
  const busy = found.filter((f) => f.fix && (f.fix.status === 'queued' || f.fix.status === 'running' || f.fix.prState === 'open'));
  if (busy.length) throw new HttpError(409, `The GitHub Agent is already working on ${busy.length === 1 ? 'one of these findings' : `${busy.length} of these findings`}`);
  return found;
}

export const fixFingerprint = (ids: string[]) => `site:${createHash('sha1').update([...ids].sort().join(',')).digest('hex').slice(0, 20)}`;

export async function linkFixRun(pid: string, ids: string[], runId: string): Promise<void> {
  await execute('UPDATE site_findings SET fix_run_id = $3 WHERE project_id = $1 AND id = ANY($2::uuid[])', [pid, ids, runId]);
}

/** A site run's pull request was merged: its findings are done. */
export async function fixMerged(pid: string, runId: string, mergedAt: Date, now = Date.now()): Promise<void> {
  await execute(
    `UPDATE site_findings SET status = 'done', status_by = NULL, status_note = 'Its pull request was merged', status_at = now()
      WHERE project_id = $1 AND fix_run_id = $2 AND status = 'open'`, [pid, runId]);
  await recordMerge(pid, runId, mergedAt, now);
}

// ---------------------------------------------------------------- schedule sweep

const SWEEP_JOB = 'site_review_sweep';
const SWEEP_EVERY_MS = 15 * 60_000;
/** A slot that was missed by more than this (the install was down) isn't caught up. */
const SLOT_GRACE_MS = 6 * HOUR;

/** From the monitor (every minute, acting every 15): start the scheduled reviews that are due. */
export async function sweep(now = Date.now()): Promise<{ started: number }> {
  if (!(await siteReviewOn())) return { started: 0 };
  const last = await getJobState(SWEEP_JOB);
  if (last && now - last.getTime() < SWEEP_EVERY_MS - 5000) return { started: 0 };
  await setJobState(SWEEP_JOB, new Date(now));
  const rows = await query<SettingsRow>(`SELECT s.* FROM site_review_settings s JOIN projects p ON p.id = s.project_id WHERE s.schedule <> 'off'`);
  let started = 0;
  for (const r of rows) {
    const s = { schedule: r.schedule, weekday: r.weekday, monthday: r.monthday, hour: r.hour, tz: r.tz };
    const slot = lastSlot(s, now, SLOT_GRACE_MS);
    if (!slot || (r.last_slot && r.last_slot.getTime() >= slot)) continue;
    await execute('UPDATE site_review_settings SET last_slot = $2 WHERE project_id = $1', [r.project_id, new Date(slot)]);
    try {
      await startReview(r.project_id, null, 'scheduled');
      started++;
    } catch (err) {
      if (!(err instanceof HttpError) || err.status >= 500) console.warn(JSON.stringify({ msg: 'scheduled site review failed', project: r.project_id, error: String(err) }));
    }
  }
  return { started };
}

// ---------------------------------------------------------------- deleted projects

export async function purgeSiteReviews(pid: string): Promise<void> {
  for (;;) {
    const files = await location().list(`site-crawls/project_id=${pid}/`);
    if (!files.length) break;
    await location().remove(files.map((f) => f.key));
    if (files.length < 1000) break;
  }
  for (const t of ['site_findings', 'site_reviews', 'site_crawls', 'site_review_settings']) await execute(`DELETE FROM ${t} WHERE project_id = $1`, [pid]);
}
