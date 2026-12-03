import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  LIGHTHOUSE_FORM_FACTORS, type LighthouseAudit, type LighthouseFormFactor, type LighthouseMetrics, type LighthouseOverview, type LighthousePage,
  type LighthousePageDetail, type LighthouseReport, type LighthouseResult, type LighthouseRun, type LighthouseSchedule, type LighthouseScores,
  type LighthouseSettings, type LighthouseSettingsInput,
} from '../contract';
import { query } from './db';
import { HttpError } from './http';
import { NO_METRICS, NO_SCORES, type AuditOutcome, type Auditor } from './lighthouse/audit';
import { fixReady } from './siteReviews';
import { compileGlobs, excluded, validGlobs } from './siteReview/glob';
import { topPaths } from './siteReview/traffic';
import { rawQuery } from './store/duck';
import { writeRows } from './store/write';
import { assertPublicHttpUrl } from './triggers';

/**
 * Lighthouse audits of a project's pages (contract.ts "Lighthouse"). The pages are its most viewed ones on its public
 * site, picked from traffic by refreshTargets (the maintenance job and the API, which have DuckDB), plus the URLs an
 * owner pins. LighthouseFunction (handlers/lighthouse.ts) audits the due ones every 15 minutes: one row per page and
 * device in the `lighthouse` raw table, and the latest report per page and device in lighthouse_reports.
 */

export const MAX_PINNED = 10;
const MAX_TOP = 20;
const DAY = 86_400_000;
const INTERVAL_MS: Record<LighthouseSchedule, number> = { daily: DAY, weekly: 7 * DAY };
/** A run 15 minutes early still counts, so a page doesn't slip one schedule tick later every day. */
const EARLY_MS = 15 * 60_000;
/** Run now doesn't queue a page audited this recently (or one that is queued or being audited). */
const COOLDOWN_MS = 5 * 60_000;
/** A page started this long ago without finishing died with its Lambda (which stops after 15 minutes). */
const STALE_MS = 20 * 60_000;
const TARGETS_EVERY_MS = DAY;
const TREND_DAYS = 30;
/** Paths that aren't pages: files with an extension other than an HTML-ish one. */
const NOT_A_PAGE = /\.(?!html?$|php$|aspx?$|jsp$)[a-z0-9]{1,5}$/i;

const DEFAULTS: LighthouseSettingsInput = { enabled: false, topPages: 5, schedule: 'daily', formFactors: ['mobile'], exclude: [] };

// ---------------------------------------------------------------- settings

interface SettingsRow {
  project_id: string; enabled: boolean; top_pages: number; schedule: LighthouseSchedule; form_factors: LighthouseFormFactor[] | null;
  exclude: string[] | null; targets_at: Date | null; updated_by: string | null; updated_at: Date | null;
}

async function settingsRow(pid: string): Promise<SettingsRow | null> {
  const [r] = await query<SettingsRow>('SELECT * FROM lighthouse_settings WHERE project_id = $1', [pid]);
  return r ?? null;
}

function inputOf(r: SettingsRow | null): LighthouseSettingsInput {
  if (!r) return { ...DEFAULTS };
  return {
    enabled: r.enabled, topPages: r.top_pages, schedule: r.schedule,
    formFactors: r.form_factors?.length ? LIGHTHOUSE_FORM_FACTORS.filter((f) => r.form_factors!.includes(f)) : [...DEFAULTS.formFactors],
    exclude: r.exclude ?? [],
  };
}

async function siteOrigin(pid: string): Promise<string | null> {
  const [r] = await query<{ origin: string | null }>('SELECT origin FROM project_sites WHERE project_id = $1', [pid]);
  return r?.origin ?? null;
}

export async function getSettings(pid: string): Promise<LighthouseSettings> {
  const [r, origin, fixAgent] = await Promise.all([settingsRow(pid), siteOrigin(pid), fixReady(pid)]);
  return { ...inputOf(r), origin, maxPinned: MAX_PINNED, fixAgent, updatedBy: r?.updated_by ?? null, updatedAt: r?.updated_at?.toISOString() ?? null };
}

/** Validate a partial input laid over the current settings. Throws 400 with a readable message. */
export function validateSettings(body: Partial<LighthouseSettingsInput>, cur: LighthouseSettingsInput): LighthouseSettingsInput {
  const next = { ...cur };
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
    next.enabled = body.enabled;
  }
  if (body.topPages !== undefined) {
    const n = Number(body.topPages);
    if (!Number.isInteger(n) || n < 0 || n > MAX_TOP) throw new HttpError(400, `topPages must be a whole number from 0 to ${MAX_TOP}`);
    next.topPages = n;
  }
  if (body.schedule !== undefined) {
    if (!Object.hasOwn(INTERVAL_MS, body.schedule)) throw new HttpError(400, 'schedule must be daily or weekly');
    next.schedule = body.schedule;
  }
  if (body.formFactors !== undefined) {
    if (!Array.isArray(body.formFactors) || !body.formFactors.length || body.formFactors.some((f) => !LIGHTHOUSE_FORM_FACTORS.includes(f))) {
      throw new HttpError(400, 'formFactors must be mobile, desktop or both');
    }
    next.formFactors = LIGHTHOUSE_FORM_FACTORS.filter((f) => body.formFactors!.includes(f));
  }
  if (body.exclude !== undefined) {
    try {
      next.exclude = validGlobs(body.exclude);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }
  return next;
}

/** PATCH …/lighthouse/settings (owners). Picks the top pages again right away when they could have changed. */
export async function saveSettings(pid: string, email: string, body: Partial<LighthouseSettingsInput>): Promise<LighthouseSettings> {
  const row = await settingsRow(pid);
  const cur = inputOf(row);
  const next = validateSettings(body ?? {}, cur);
  const retarget = next.enabled && (!cur.enabled || next.topPages !== cur.topPages || JSON.stringify(next.exclude) !== JSON.stringify(cur.exclude));
  await query(
    `INSERT INTO lighthouse_settings (project_id, enabled, top_pages, schedule, form_factors, exclude, targets_at, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, now())
     ON CONFLICT (project_id) DO UPDATE SET enabled = EXCLUDED.enabled, top_pages = EXCLUDED.top_pages, schedule = EXCLUDED.schedule,
       form_factors = EXCLUDED.form_factors, exclude = EXCLUDED.exclude, targets_at = EXCLUDED.targets_at,
       updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [pid, next.enabled, next.topPages, next.schedule, JSON.stringify(next.formFactors), JSON.stringify(next.exclude), retarget ? null : row?.targets_at ?? null, email],
  );
  if (retarget) {
    // the maintenance job picks them within 15 minutes if this fails
    await refreshTargets(pid).catch((err) => console.warn('lighthouse targets failed', pid, err));
    if (!cur.enabled) await dispatch();
  }
  return getSettings(pid);
}

// ---------------------------------------------------------------- pages

interface PageRow {
  project_id: string; id: string; url: string; path: string; source: 'top' | 'pinned'; views: number | null; redirect_to: string | null;
  requested_at: Date | null; started_at: Date | null; last_run_at: Date | null; created_by: string | null; created_at: Date;
}

/** A path without its trailing slash ('/' stays). */
const norm = (path: string) => path.replace(/\/+$/, '') || '/';
const pathOf = (url: string) => norm(new URL(url).pathname);

/**
 * Picks the project's top pages again (needs DuckDB: the API and the maintenance job): the `topPages` most viewed
 * paths of the last 14 days on its public origin, leaving out excluded paths, files, pinned URLs and pages that
 * redirected before. Pages that drop out are removed; their history stays in the raw table.
 */
export async function refreshTargets(pid: string, now = Date.now()): Promise<void> {
  const s = inputOf(await settingsRow(pid));
  if (!s.enabled) return;
  const origin = await siteOrigin(pid);
  const rows = await query<PageRow>('SELECT * FROM lighthouse_pages WHERE project_id = $1', [pid]);
  const chosen: Array<{ path: string; views: number }> = [];
  if (origin && s.topPages > 0) {
    const globs = compileGlobs(s.exclude);
    const pinned = new Set(rows.filter((r) => r.source === 'pinned').map((r) => r.url));
    const redirected = new Set(rows.filter((r) => r.redirect_to).map((r) => r.path));
    for (const [path, views] of await topPaths(pid, now, 100)) {
      if (chosen.length >= s.topPages) break;
      if (!path.startsWith('/') || NOT_A_PAGE.test(path) || excluded(path, globs) || redirected.has(path) || pinned.has(new URL(path, origin).href)) continue;
      chosen.push({ path, views });
    }
  }
  const byPath = new Map(rows.filter((r) => r.source === 'top').map((r) => [r.path, r]));
  for (const c of chosen) {
    const url = new URL(c.path, origin!).href;
    const cur = byPath.get(c.path);
    if (cur) {
      await query('UPDATE lighthouse_pages SET views = $3, url = $4 WHERE project_id = $1 AND id = $2', [pid, cur.id, c.views, url]);
    } else {
      await query(
        'INSERT INTO lighthouse_pages (project_id, id, url, path, source, views) VALUES ($1, $2, $3, $4, $5, $6)',
        [pid, randomUUID(), url, c.path, 'top', c.views],
      );
    }
  }
  const keep = new Set(chosen.map((c) => c.path));
  // a skipped (redirecting) page is remembered for 30 days, then tried again
  const gone = rows.filter((r) => r.source === 'top' && !keep.has(r.path) && (!r.redirect_to || r.created_at.getTime() < now - 30 * DAY));
  for (const r of gone) await removePage(pid, r.id);
  await query('UPDATE lighthouse_settings SET targets_at = $2 WHERE project_id = $1', [pid, new Date(now)]);
}

/** The maintenance job: picks the top pages again once a day per enabled project. */
export async function refreshDueTargets(deadline: number, now = Date.now()): Promise<number> {
  const due = await query<{ project_id: string }>(
    'SELECT project_id FROM lighthouse_settings WHERE enabled AND (targets_at IS NULL OR targets_at < $1) ORDER BY targets_at NULLS FIRST LIMIT 50',
    [new Date(now - TARGETS_EVERY_MS)],
  );
  let n = 0;
  for (const { project_id } of due) {
    if (Date.now() > deadline) break;
    try {
      await refreshTargets(project_id, now);
      n++;
    } catch (err) {
      console.warn('lighthouse targets failed', project_id, err);
    }
  }
  return n;
}

async function removePage(pid: string, id: string): Promise<void> {
  await query('DELETE FROM lighthouse_reports WHERE project_id = $1 AND page_id = $2', [pid, id]);
  await query('DELETE FROM lighthouse_pages WHERE project_id = $1 AND id = $2', [pid, id]);
}

async function pageRow(pid: string, id: string): Promise<PageRow> {
  const [r] = await query<PageRow>('SELECT * FROM lighthouse_pages WHERE project_id = $1 AND id = $2', [pid, id]);
  if (!r) throw new HttpError(404, 'Page not found');
  return r;
}

/** POST …/lighthouse/pages (owners): pins a URL. It's audited within minutes. */
export async function addPin(pid: string, email: string, body: { url?: unknown }): Promise<LighthousePage> {
  const raw = typeof body?.url === 'string' ? body.url.trim() : '';
  const u = assertPublicHttpUrl(raw, 'URL');
  if (raw.length > 2000) throw new HttpError(400, 'URL is too long');
  u.hash = '';
  const url = u.href;
  const rows = await query<PageRow>('SELECT * FROM lighthouse_pages WHERE project_id = $1', [pid]);
  if (rows.some((r) => r.source === 'pinned' && r.url === url)) throw new HttpError(409, 'That URL is already pinned');
  if (rows.filter((r) => r.source === 'pinned').length >= MAX_PINNED) throw new HttpError(400, `A project can pin at most ${MAX_PINNED} URLs`);
  const id = randomUUID();
  const now = new Date();
  await query(
    'INSERT INTO lighthouse_pages (project_id, id, url, path, source, requested_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [pid, id, url, pathOf(url), 'pinned', now, email],
  );
  // the same page as a top page: the pin replaces it
  for (const r of rows) if (r.source === 'top' && r.url === url) await removePage(pid, r.id);
  if (inputOf(await settingsRow(pid)).enabled) await dispatch();
  return toPage(await pageRow(pid, id), [], []);
}

/** DELETE …/lighthouse/pages/{id} (owners): pinned pages only; top pages are left out with an exclude pattern. */
export async function deletePin(pid: string, id: string): Promise<void> {
  const r = await pageRow(pid, id);
  if (r.source !== 'pinned') throw new HttpError(400, 'Top pages follow traffic: leave one out with an exclude pattern instead');
  await removePage(pid, id);
}

let lambda: LambdaClient | undefined;

/** Start LighthouseFunction now (async). Without it (local development) the next scheduled run picks the pages up. */
async function dispatch(): Promise<void> {
  const fn = process.env.LIGHTHOUSE_FUNCTION;
  if (!fn) return;
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from('{}') }))
    .catch((err) => console.warn('lighthouse dispatch failed', err));
}

/** POST …/lighthouse/run (members): audit one page, or all, as soon as possible. */
export async function requestRun(pid: string, body: { pageId?: unknown }, now = Date.now()): Promise<{ queued: number }> {
  if (!inputOf(await settingsRow(pid)).enabled) throw new HttpError(409, 'Lighthouse is off for this project');
  const pageId = body?.pageId;
  if (pageId !== undefined && typeof pageId !== 'string') throw new HttpError(400, 'pageId must be a page id');
  const rows = pageId ? [await pageRow(pid, pageId)] : await query<PageRow>('SELECT * FROM lighthouse_pages WHERE project_id = $1', [pid]);
  const recent = (d: Date | null) => !!d && d.getTime() > now - COOLDOWN_MS;
  const queue = rows.filter((r) => !r.redirect_to && !requested(r) && !running(r, now) && !recent(r.last_run_at));
  for (const r of queue) await query('UPDATE lighthouse_pages SET requested_at = $3 WHERE project_id = $1 AND id = $2', [pid, r.id, new Date(now)]);
  if (queue.length) await dispatch();
  return { queued: queue.length };
}

// ---------------------------------------------------------------- running

const running = (r: PageRow, now: number) => !!r.started_at && (!r.last_run_at || r.started_at > r.last_run_at) && r.started_at.getTime() > now - STALE_MS;
const requested = (r: PageRow) => !!r.requested_at && (!r.last_run_at || r.requested_at > r.last_run_at);

interface DueRow extends PageRow { schedule: LighthouseSchedule; form_factors: LighthouseFormFactor[] | null }

/** The pages to audit now: asked-for ones first, then the longest ago audited, then the most viewed. */
export async function duePages(now = Date.now()): Promise<DueRow[]> {
  const rows = await query<DueRow>(
    `SELECT p.*, s.schedule, s.form_factors FROM lighthouse_pages p JOIN lighthouse_settings s ON s.project_id = p.project_id
      WHERE s.enabled AND p.redirect_to IS NULL`,
  );
  const due = rows.filter((r) => !running(r, now) && (requested(r) || !r.last_run_at || r.last_run_at.getTime() + INTERVAL_MS[r.schedule] - EARLY_MS <= now));
  const at = (r: DueRow) => (requested(r) ? 0 : 1);
  return due.sort((a, b) => at(a) - at(b) || (a.requested_at?.getTime() ?? 0) - (b.requested_at?.getTime() ?? 0)
    || (a.last_run_at?.getTime() ?? 0) - (b.last_run_at?.getTime() ?? 0) || (b.views ?? 0) - (a.views ?? 0));
}

const DIED: AuditOutcome = { finalUrl: null, scores: NO_SCORES, metrics: NO_METRICS, audits: [], error: 'The audit didn’t finish (the page may have crashed the browser)' };

async function record(p: PageRow, formFactor: LighthouseFormFactor, o: AuditOutcome, at: Date): Promise<void> {
  await writeRows('lighthouse', [{
    project_id: p.project_id, ts: at, id: randomUUID(), page_id: p.id, url: p.url, path: p.path, form_factor: formFactor,
    performance: o.scores.performance, accessibility: o.scores.accessibility, best_practices: o.scores.bestPractices, seo: o.scores.seo,
    lcp: o.metrics.lcp, fcp: o.metrics.fcp, cls: o.metrics.cls, tbt: o.metrics.tbt, si: o.metrics.si, ttfb: o.metrics.ttfb, error: o.error,
  }]);
  await query(
    `INSERT INTO lighthouse_reports (project_id, page_id, form_factor, ran_at, final_url, scores, metrics, audits, error)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9)
     ON CONFLICT (project_id, page_id, form_factor) DO UPDATE SET ran_at = EXCLUDED.ran_at, final_url = EXCLUDED.final_url,
       scores = EXCLUDED.scores, metrics = EXCLUDED.metrics, audits = EXCLUDED.audits, error = EXCLUDED.error`,
    [p.project_id, p.id, formFactor, at, o.finalUrl, JSON.stringify(o.scores), JSON.stringify(o.metrics), JSON.stringify(o.audits), o.error],
  );
}

/** A top page that ended up on another path (a sign-in page, say) isn't the page we meant to audit. */
export function redirectedAway(p: { path: string }, finalUrl: string | null): string | null {
  if (!finalUrl) return null;
  try {
    return pathOf(finalUrl) === norm(p.path) ? null : finalUrl;
  } catch {
    return null;
  }
}

/** Audits one page on each of its project's devices. */
export async function auditPage(p: DueRow, audit: Auditor, now = new Date()): Promise<void> {
  await query('UPDATE lighthouse_pages SET started_at = $3 WHERE project_id = $1 AND id = $2', [p.project_id, p.id, now]);
  const formFactors = p.form_factors?.length ? p.form_factors : DEFAULTS.formFactors;
  for (const ff of formFactors) {
    const o = await audit(p.url, ff);
    const away = p.source === 'top' && !o.error ? redirectedAway(p, o.finalUrl) : null;
    if (away) {
      await query('UPDATE lighthouse_pages SET redirect_to = $3, last_run_at = $4 WHERE project_id = $1 AND id = $2', [p.project_id, p.id, away, new Date()]);
      await query('DELETE FROM lighthouse_reports WHERE project_id = $1 AND page_id = $2', [p.project_id, p.id]);
      return;
    }
    await record(p, ff, o, new Date());
  }
  await query('UPDATE lighthouse_pages SET last_run_at = $3 WHERE project_id = $1 AND id = $2', [p.project_id, p.id, new Date()]);
}

/**
 * LighthouseFunction: audits the due pages one at a time until `deadline`. The browser starts only when something is
 * due. A page whose earlier run died with its Lambda is recorded as failed rather than tried again.
 */
export async function runDue(deadline: number, open: () => Promise<{ audit: Auditor; close: () => Promise<void> }>, now = Date.now()): Promise<{ audited: number; failed: number }> {
  const died = await query<DueRow>(
    `SELECT p.*, s.schedule, s.form_factors FROM lighthouse_pages p JOIN lighthouse_settings s ON s.project_id = p.project_id
      WHERE p.started_at IS NOT NULL AND (p.last_run_at IS NULL OR p.started_at > p.last_run_at) AND p.started_at < $1`,
    [new Date(now - STALE_MS)],
  );
  for (const p of died) {
    for (const ff of p.form_factors?.length ? p.form_factors : DEFAULTS.formFactors) await record(p, ff, DIED, new Date(now));
    await query('UPDATE lighthouse_pages SET last_run_at = $3 WHERE project_id = $1 AND id = $2', [p.project_id, p.id, new Date(now)]);
  }
  const due = await duePages(now);
  let browser: { audit: Auditor; close: () => Promise<void> } | null = null;
  let audited = 0, failed = 0;
  try {
    for (const p of due) {
      if (Date.now() > deadline) break;
      browser ??= await open();
      try {
        await auditPage(p, browser.audit);
        audited++;
      } catch (err) {
        failed++;
        console.warn('lighthouse audit failed to run', p.project_id, p.id, err);
      }
    }
  } finally {
    await browser?.close();
  }
  return { audited, failed };
}

// ---------------------------------------------------------------- reading

interface ReportRow {
  page_id: string; form_factor: LighthouseFormFactor; ran_at: Date; final_url: string | null; scores: LighthouseScores; metrics: LighthouseMetrics;
  audits: LighthouseAudit[]; error: string | null;
}

const resultOf = (r: ReportRow): LighthouseResult => ({
  formFactor: r.form_factor, ranAt: r.ran_at.toISOString(), finalUrl: r.final_url, scores: r.scores, metrics: r.metrics, error: r.error,
});

function toPage(r: PageRow, reports: ReportRow[], trend: Array<number | null>, now = Date.now()): LighthousePage {
  return {
    id: r.id, url: r.url, path: r.path, source: r.source, views: r.views, redirectTo: r.redirect_to,
    requestedAt: r.requested_at?.toISOString() ?? null, lastRunAt: r.last_run_at?.toISOString() ?? null,
    pending: !r.redirect_to && (requested(r) || running(r, now)),
    results: reports.filter((x) => x.page_id === r.id).sort((a, b) => LIGHTHOUSE_FORM_FACTORS.indexOf(a.form_factor) - LIGHTHOUSE_FORM_FACTORS.indexOf(b.form_factor)).map(resultOf),
    trend,
  };
}

/** Pinned pages first, then top pages by views; skipped (redirecting) pages last. */
const sortPages = (a: PageRow, b: PageRow) =>
  Number(!!a.redirect_to) - Number(!!b.redirect_to) || (a.source === b.source ? 0 : a.source === 'pinned' ? -1 : 1)
  || (b.views ?? 0) - (a.views ?? 0) || a.created_at.getTime() - b.created_at.getTime();

export function parseFormFactor(v: string | undefined): LighthouseFormFactor {
  if (v === undefined || v === '') return 'mobile';
  if (!LIGHTHOUSE_FORM_FACTORS.includes(v as LighthouseFormFactor)) throw new HttpError(400, 'formFactor must be mobile or desktop');
  return v as LighthouseFormFactor;
}

/** Performance per day for the last TREND_DAYS days, per page. */
async function trends(pid: string, formFactor: LighthouseFormFactor, now: number): Promise<Map<string, Array<number | null>>> {
  const start = Math.floor(now / DAY) * DAY - (TREND_DAYS - 1) * DAY;
  const rows = await rawQuery<{ page_id: string; d: number; v: number | null }>(pid, { from: new Date(start), to: new Date(now + 1) },
    `SELECT page_id, floor(epoch(ts) / 86400)::float8 AS d, avg(performance)::float8 AS v
       FROM lighthouse WHERE ts >= $1 AND ts < $2 AND form_factor = $3 AND performance IS NOT NULL GROUP BY 1, 2`,
    [new Date(start), new Date(now + 1), formFactor],
  ).catch((err) => {
    console.warn('lighthouse trend failed', err);
    return [];
  });
  const out = new Map<string, Array<number | null>>();
  for (const r of rows) {
    const i = Math.round(r.d - start / DAY);
    if (i < 0 || i >= TREND_DAYS) continue;
    if (!out.has(r.page_id)) out.set(r.page_id, Array.from({ length: TREND_DAYS }, () => null));
    out.get(r.page_id)![i] = r.v === null ? null : Math.round(r.v);
  }
  return out;
}

/** GET …/lighthouse */
export async function overview(pid: string, formFactor: LighthouseFormFactor, now = Date.now()): Promise<LighthouseOverview> {
  const [settings, pages, reports] = await Promise.all([
    getSettings(pid),
    query<PageRow>('SELECT * FROM lighthouse_pages WHERE project_id = $1', [pid]),
    query<ReportRow>('SELECT page_id, form_factor, ran_at, final_url, scores, metrics, \'[]\'::jsonb AS audits, error FROM lighthouse_reports WHERE project_id = $1', [pid]),
  ]);
  const trend = pages.length ? await trends(pid, formFactor, now) : new Map<string, Array<number | null>>();
  const empty = () => Array.from({ length: TREND_DAYS }, () => null);
  let next: number | null = null;
  if (settings.enabled) {
    for (const p of pages) {
      if (p.redirect_to) continue;
      const at = requested(p) || !p.last_run_at ? now : p.last_run_at.getTime() + INTERVAL_MS[settings.schedule];
      next = next === null ? at : Math.min(next, at);
    }
  }
  return {
    settings,
    pages: pages.sort(sortPages).map((p) => toPage(p, reports, trend.get(p.id) ?? empty(), now)),
    nextRunAt: next === null ? null : new Date(Math.max(next, now)).toISOString(),
  };
}

/** GET …/lighthouse/pages/{id}: the latest report on one device and the run history (default the last 90 days). */
export async function pageDetail(pid: string, id: string, q: Record<string, string | undefined>, now = Date.now()): Promise<LighthousePageDetail> {
  const formFactor = parseFormFactor(q.formFactor);
  const to = q.to ? new Date(q.to) : new Date(now);
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 90 * DAY);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime()) || from >= to) throw new HttpError(400, 'Invalid from/to');
  if (to.getTime() - from.getTime() > 400 * DAY) throw new HttpError(400, 'Range too large (max 400 days)');
  const p = await pageRow(pid, id);
  const reports = await query<ReportRow>('SELECT * FROM lighthouse_reports WHERE project_id = $1 AND page_id = $2', [pid, id]);
  const runs = await rawQuery<Record<string, number | string | Date | null>>(pid, { from, to },
    `SELECT ts, performance, accessibility, best_practices, seo, lcp, fcp, cls, tbt, si, ttfb, error
       FROM lighthouse WHERE ts >= $1 AND ts < $2 AND page_id = $3 AND form_factor = $4 ORDER BY ts LIMIT 2000`,
    [from, to, id, formFactor],
  );
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  const history: LighthouseRun[] = runs.map((r) => ({
    t: new Date(r.ts as string | Date).toISOString(),
    scores: { performance: num(r.performance), accessibility: num(r.accessibility), bestPractices: num(r.best_practices), seo: num(r.seo) },
    metrics: { lcp: num(r.lcp), fcp: num(r.fcp), cls: num(r.cls), tbt: num(r.tbt), si: num(r.si), ttfb: num(r.ttfb) },
    error: typeof r.error === 'string' ? r.error : null,
  }));
  const trend = (await trends(pid, formFactor, now)).get(id) ?? Array.from({ length: TREND_DAYS }, () => null);
  const latest = reports.find((r) => r.form_factor === formFactor);
  const report: LighthouseReport | null = latest ? { ...resultOf(latest), audits: latest.audits } : null;
  return { page: toPage(p, reports, trend, now), report, history };
}

/** The latest report of each page on one device, for the site review and MCP. */
export async function latestReports(pid: string, formFactor?: LighthouseFormFactor): Promise<Array<LighthouseReport & { pageId: string; url: string; path: string; source: 'top' | 'pinned' }>> {
  const pages = await query<PageRow>('SELECT * FROM lighthouse_pages WHERE project_id = $1', [pid]);
  if (!pages.length) return [];
  const reports = await query<ReportRow>('SELECT * FROM lighthouse_reports WHERE project_id = $1', [pid]);
  const byId = new Map(pages.map((p) => [p.id, p]));
  return reports
    .filter((r) => byId.has(r.page_id) && (!formFactor || r.form_factor === formFactor))
    .map((r) => {
      const p = byId.get(r.page_id)!;
      return { ...resultOf(r), audits: r.audits, pageId: p.id, url: p.url, path: p.path, source: p.source };
    });
}

export async function lighthouseOn(pid: string): Promise<boolean> {
  return inputOf(await settingsRow(pid)).enabled;
}

/** The GitHub Agent takes at most this many audits in one run (as site review findings). */
export const MAX_FIX_AUDITS = 20;

/**
 * The page's current failing audits with these ids, for a GitHub Agent run (FixTarget kind 'lighthouse'). The run
 * keeps them, as the next audit of the page replaces its report.
 */
export async function auditsForFix(pid: string, pageId: string, formFactor: LighthouseFormFactor, ids: string[]): Promise<{ url: string; path: string; audits: LighthouseAudit[] }> {
  if (!ids.length || ids.length > MAX_FIX_AUDITS) throw new HttpError(400, `Pick 1 to ${MAX_FIX_AUDITS} audits`);
  const [p] = await query<PageRow>('SELECT * FROM lighthouse_pages WHERE project_id = $1 AND id = $2', [pid, pageId]);
  if (!p) throw new HttpError(404, 'That page isn’t audited any more');
  const [r] = await query<ReportRow>('SELECT * FROM lighthouse_reports WHERE project_id = $1 AND page_id = $2 AND form_factor = $3', [pid, pageId, formFactor]);
  const wanted = new Set(ids);
  const audits = (r?.audits ?? []).filter((a) => wanted.has(a.id));
  if (audits.length < wanted.size) throw new HttpError(409, 'Some of those audits passed in the latest run: reload the page');
  return { url: p.url, path: p.path, audits };
}
