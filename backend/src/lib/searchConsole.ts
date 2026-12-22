import type { Filter, Project, SearchConnection, SearchDay, SearchPageRow, SearchQueryRow, SearchReport, SearchSetup, SearchSite, SearchTotals, SearchVisits } from '../contract';
import { SEARCH_HISTORY_DAYS } from '../contract';
import { isAdmin } from './admins';
import { parseRange } from './analytics';
import { buildInsert, execute, query } from './db';
import { filterSql, flaggedSql } from './filters';
import { findGoal, listGoals } from './goals';
import {
  accessToken, authorizeUrl, exchangeCode, forgetToken, googleApp, GoogleAuthError, listSites, parseServiceAccountKey, searchAnalytics,
  type Credential, type GscRow,
} from './google';
import { HttpError } from './http';
import { projectRetention } from './retention';
import { signState, verifyState } from './slack';
import { getSite } from './sites';
import { firstDay } from './store/maintain';
import { rawQuery } from './store/duck';
import { suppressedSql } from './suppressions';

/**
 * Google Search Console next to WGO's own data. A project connects with a Google account (OAuth, through the
 * install's Google app) or a service account key, and picks a property. The maintenance job then copies Search
 * Console's daily numbers (property totals, pages, query × page) into DSQL: the last days again on every sync, as
 * Search Console keeps revising them for 2–3 days, and history back to SEARCH_HISTORY_DAYS, newest first.
 *
 * The report lines those up with the sessions that landed from Google Search, from raw events: per day, and per
 * landing page over the days both have (visits, bounces, conversions on a goal, JavaScript errors). Search
 * Console counts days in Pacific Time, so WGO's side is counted over the same Pacific Time days.
 */

// ---------------------------------------------------------------- days (Pacific Time, as Search Console)

const PT = 'America/Los_Angeles';
const DAY_MS = 86_400_000;
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: PT, year: 'numeric', month: '2-digit', day: '2-digit' });
/** The Pacific Time day (YYYY-MM-DD) of an instant. */
export const ptDay = (ms: number) => dayFmt.format(ms);
/** When a Pacific Time day starts (its offset is 7 or 8 hours; midnight is never inside a DST change). */
export function ptMidnight(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  for (const off of [8, 7]) {
    const t = Date.UTC(y, m - 1, d, off);
    if (ptDay(t) === day && ptDay(t - 1) !== day) return t;
  }
  return Date.UTC(y, m - 1, d, 8);
}
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const maxDay = (a: string, b: string) => (a > b ? a : b);
const minDay = (a: string, b: string) => (a < b ? a : b);

/** A Search Console page URL as the path WGO stores for pageviews (no query string or #:~:text= fragment). */
export function pagePath(url: string): string | null {
  try {
    return (new URL(url).pathname || '/').slice(0, 300);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- connection

interface ConnRow {
  project_id: string;
  auth: 'oauth' | 'service_account';
  account: string;
  credential: string;
  site_url: string | null;
  connected_by: string;
  connected_at: Date;
  synced_through: string | null;
  stored_from: string | null;
  last_sync_at: Date | null;
  error: string | null;
}

const SELECT = `SELECT project_id, auth, account, credential, site_url, connected_by, connected_at, synced_through::text AS synced_through,
                       stored_from::text AS stored_from, last_sync_at, error FROM search_console`;

async function getConn(pid: string): Promise<ConnRow | null> {
  const [r] = await query<ConnRow>(`${SELECT} WHERE project_id = $1`, [pid]);
  return r ?? null;
}

const credentialOf = (c: ConnRow): Credential =>
  c.auth === 'oauth' ? { auth: 'oauth', refreshToken: c.credential } : { auth: 'service_account', key: parseServiceAccountKey(c.credential) };

async function connection(c: ConnRow | null): Promise<SearchConnection | null> {
  if (!c) return null;
  const [d] = await query<{ last: string | null }>('SELECT max(day)::text AS last FROM search_days WHERE project_id = $1', [c.project_id]);
  return {
    auth: c.auth, account: c.account, siteUrl: c.site_url, connectedBy: c.connected_by, connectedAt: c.connected_at.toISOString(),
    searchThrough: d?.last ?? null, storedFrom: c.stored_from, lastSyncAt: c.last_sync_at?.toISOString() ?? null, error: c.error,
  };
}

/** GET /search: whether and how the project is connected. */
export async function setup(project: Project, email: string): Promise<SearchSetup> {
  const [conn, app, admin] = await Promise.all([getConn(project.id), googleApp(), isAdmin(email)]);
  return { googleApp: !!app, canManage: project.role === 'owner', admin, connection: await connection(conn) };
}

const PURGE = 'search-purge:';
const markPurge = (pid: string) => query('INSERT INTO job_state (name, at) VALUES ($1, now()) ON CONFLICT (name) DO UPDATE SET at = EXCLUDED.at', [PURGE + pid]);

/** Save a new credential for the project. Connecting again (e.g. after access was revoked) keeps the property. */
async function saveConnection(pid: string, email: string, auth: ConnRow['auth'], account: string, credential: string): Promise<void> {
  forgetToken(pid);
  const cur = await getConn(pid);
  if (cur) {
    await query('UPDATE search_console SET auth = $2, account = $3, credential = $4, connected_by = $5, connected_at = now(), error = NULL, last_sync_at = NULL WHERE project_id = $1',
      [pid, auth, account, credential, email]);
  } else {
    await query('INSERT INTO search_console (project_id, auth, account, credential, connected_by) VALUES ($1, $2, $3, $4, $5)', [pid, auth, account, credential, email]);
  }
}

/** POST /search/service-account {key}: connect with a service account's JSON key (checked against Google). */
export async function connectServiceAccount(project: Project, email: string, raw: unknown): Promise<SearchSetup> {
  const key = parseServiceAccountKey(raw);
  await accessToken({ auth: 'service_account', key }, `check:${project.id}`); // throws when Google doesn't accept it
  await saveConnection(project.id, email, 'service_account', key.client_email, JSON.stringify({ type: 'service_account', ...key }));
  return setup(project, email);
}

/** GET /search/install-url: "Sign in with Google", with the install's Google app. */
export async function installUrl(pid: string, email: string, apiDomain: string, returnTo: string | null): Promise<string> {
  const app = await googleApp();
  if (!app) throw new HttpError(409, 'This WGO has no Google app yet: an admin can add one, or connect with a service account');
  return authorizeUrl(app, apiDomain, signState(app.clientSecret, pid, email, returnTo));
}

/** The OAuth callback (handlers/google.ts): verify the state, keep the refresh token. */
export async function completeOAuth(code: string, state: string, apiDomain: string): Promise<void> {
  const app = await googleApp();
  if (!app) throw new HttpError(400, 'Bad state');
  const { pid, email } = verifyState(app.clientSecret, state);
  const { refreshToken, email: account } = await exchangeCode(app, code, apiDomain);
  await saveConnection(pid, email, 'oauth', account, refreshToken);
}

/** Verify an OAuth callback's state before anything else (so a bad link never reaches Google). */
export async function callbackState(state: string): Promise<{ pid: string; returnTo: string | null }> {
  const app = await googleApp();
  if (!app) throw new HttpError(400, 'Bad state');
  const s = verifyState(app.clientSecret, state);
  return { pid: s.pid, returnTo: s.returnTo };
}

async function connected(pid: string): Promise<ConnRow> {
  const c = await getConn(pid);
  if (!c) throw new HttpError(409, 'Search Console isn’t connected');
  return c;
}

/** The project's website origin, as host without www (to point out the property that matches it). */
async function siteHost(pid: string): Promise<string | null> {
  const origin = (await getSite(pid)).origin;
  try {
    return origin ? new URL(origin).hostname.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

const propertyHost = (siteUrl: string) => {
  if (siteUrl.startsWith('sc-domain:')) return siteUrl.slice('sc-domain:'.length);
  try {
    return new URL(siteUrl).hostname.replace(/^www\./, '');
  } catch {
    return siteUrl;
  }
};

/** GET /search/sites: the properties the connected account can read, the project's own site first. */
export async function sites(pid: string): Promise<SearchSite[]> {
  const c = await connected(pid);
  const [list, host] = await Promise.all([accessToken(credentialOf(c), pid).then(listSites), siteHost(pid)]);
  const out = list.map((s) => {
    const h = propertyHost(s.siteUrl);
    return { siteUrl: s.siteUrl, permission: s.permissionLevel, matches: !!host && (host === h || host.endsWith(`.${h}`) && s.siteUrl.startsWith('sc-domain:')) };
  });
  return out.sort((a, b) => Number(b.matches) - Number(a.matches) || a.siteUrl.localeCompare(b.siteUrl));
}

/** PATCH /search {siteUrl}: pick the property. A different one replaces the data stored so far. Then fetches the last days. */
export async function pickSite(project: Project, email: string, body: { siteUrl?: unknown }): Promise<SearchSetup> {
  const c = await connected(project.id);
  const siteUrl = typeof body.siteUrl === 'string' ? body.siteUrl.trim() : '';
  const list = await listSites(await accessToken(credentialOf(c), project.id));
  if (!list.some((s) => s.siteUrl === siteUrl)) throw new HttpError(400, `${c.account} can’t read that property in Search Console`);
  if (siteUrl !== c.site_url) {
    if (c.site_url) await markPurge(project.id);
    await query('UPDATE search_console SET site_url = $2, synced_through = NULL, stored_from = NULL, last_sync_at = NULL, error = NULL WHERE project_id = $1', [project.id, siteUrl]);
  }
  await syncProject(project.id, Date.now() + 20_000, { force: true, recentOnly: true });
  return setup(project, email);
}

/** POST /search/sync: fetch the latest days now (the maintenance job also does, every few hours). */
export async function syncNow(project: Project, email: string): Promise<SearchSetup> {
  const c = await connected(project.id);
  if (!c.site_url) throw new HttpError(409, 'Pick a Search Console property first');
  await syncProject(project.id, Date.now() + 20_000, { force: true, recentOnly: true });
  return setup(project, email);
}

/** DELETE /search: disconnect. The stored numbers are deleted by the maintenance job. */
export async function disconnect(pid: string): Promise<void> {
  await query('DELETE FROM search_console WHERE project_id = $1', [pid]);
  await markPurge(pid);
  forgetToken(pid);
}

// ---------------------------------------------------------------- sync

/** Days fetched again on every sync: Search Console revises the last 2–3 days. */
const RECENT_DAYS = 5;
const SYNC_EVERY_MS = 3 * 3600_000;
/** Rows kept per day (Search Console sorts by clicks, so these are the top ones). */
const PAGE_ROWS = 5000;
const QUERY_ROWS = 5000;
/** Stored days older than this are deleted (like hourly rollups). */
const KEEP_DAYS = 400;
const BATCH = 500;

interface Agg { clicks: number; impressions: number; pos: number }
const add = (m: Map<string, Agg>, key: string, r: GscRow) => {
  const a = m.get(key) ?? { clicks: 0, impressions: 0, pos: 0 };
  a.clicks += r.clicks;
  a.impressions += r.impressions;
  a.pos += r.position * r.impressions;
  m.set(key, a);
};
const avgPos = (a: Agg) => (a.impressions ? a.pos / a.impressions : null);

/** One day from Search Console: property total, pages and query × page (URLs folded into paths). */
async function fetchDay(token: string, siteUrl: string, day: string) {
  const q = (dimensions: string[], rowLimit: number) => searchAnalytics(token, siteUrl, { startDate: day, endDate: day, dimensions, rowLimit });
  const [total, pageRows, queryRows] = await Promise.all([q(['date'], 1), q(['page'], PAGE_ROWS), q(['query', 'page'], QUERY_ROWS)]);
  const pages = new Map<string, Agg>();
  for (const r of pageRows) {
    const path = pagePath(r.keys?.[0] ?? '');
    if (path) add(pages, path, r);
  }
  const queries = new Map<string, Agg>();
  for (const r of queryRows) {
    const path = pagePath(r.keys?.[1] ?? '');
    const text = (r.keys?.[0] ?? '').slice(0, 200);
    if (path && text) add(queries, `${text}\u0000${path}`, r);
  }
  return { total: total[0] ?? null, pages, queries };
}

/** Delete the rows `where` selects, BATCH at a time (DSQL caps a transaction at 3,000 rows); false when out of time. */
async function deleteBatched(table: string, keys: string, where: string, params: unknown[], deadline: number): Promise<boolean> {
  for (;;) {
    if (Date.now() > deadline) return false;
    const n = await execute(`DELETE FROM ${table} WHERE ${where} AND (${keys}) IN (SELECT ${keys} FROM ${table} WHERE ${where} LIMIT ${BATCH})`, params);
    if (n < BATCH) return true;
  }
}

const TABLES: Array<[table: string, keys: string]> = [['search_queries', 'day, query, path'], ['search_pages', 'day, path'], ['search_days', 'day']];

/** Replace one day's rows: upsert what Search Console has now, then drop rows it no longer has. */
async function storeDay(pid: string, day: string, d: Awaited<ReturnType<typeof fetchDay>>): Promise<void> {
  const at = new Date();
  const upsert = async (table: string, cols: string[], conflict: string, rows: unknown[][]) => {
    for (let i = 0; i < rows.length; i += BATCH) {
      const { sql, params } = buildInsert(table, ['project_id', 'day', ...cols, 'clicks', 'impressions', 'position', 'synced_at'], rows.slice(i, i + BATCH), {},
        `ON CONFLICT (${conflict}) DO UPDATE SET clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions, position = EXCLUDED.position, synced_at = EXCLUDED.synced_at`);
      await query(sql, params);
    }
  };
  if (d.total) await upsert('search_days', [], 'project_id, day', [[pid, day, d.total.clicks, d.total.impressions, d.total.position, at]]);
  await upsert('search_pages', ['path'], 'project_id, day, path', [...d.pages].map(([path, a]) => [pid, day, path, a.clicks, a.impressions, avgPos(a), at]));
  await upsert('search_queries', ['query', 'path'], 'project_id, day, query, path', [...d.queries].map(([k, a]) => {
    const [text, path] = k.split('\u0000');
    return [pid, day, text, path, a.clicks, a.impressions, avgPos(a), at];
  }));
  for (const [table, keys] of TABLES) await deleteBatched(table, keys, 'project_id = $1 AND day = $2 AND synced_at < $3', [pid, day, at], Infinity);
}

/** Delete a project's stored numbers (disconnected, or another property picked); false when out of time. */
async function purge(pid: string, deadline: number): Promise<boolean> {
  for (const [table, keys] of TABLES) if (!(await deleteBatched(table, keys, 'project_id = $1', [pid], deadline))) return false;
  await execute('DELETE FROM job_state WHERE name = $1', [PURGE + pid]);
  return true;
}

const purgePending = async (pid: string) => (await query('SELECT 1 FROM job_state WHERE name = $1', [PURGE + pid])).length > 0;

/**
 * Sync one project until `deadline`: the recent days (when due, or `force`), then history, newest first (unless
 * `recentOnly`). Resumes
 * where it stopped. Failures are kept on the connection (shown on the Search page) and wait for the next refresh.
 */
export async function syncProject(pid: string, deadline: number, opts: { force?: boolean; recentOnly?: boolean; now?: number } = {}): Promise<{ days: number; done: boolean }> {
  const now = opts.now ?? Date.now();
  const c = await getConn(pid);
  if (!c?.site_url) return { days: 0, done: true };
  if (await purgePending(pid) && !(await purge(pid, deadline))) return { days: 0, done: false };
  const today = ptDay(now);
  const oldest = addDays(today, -(SEARCH_HISTORY_DAYS - 1));
  let days = 0;
  try {
    const token = await accessToken(credentialOf(c), pid);
    const recentDue = opts.force || !c.last_sync_at || now - c.last_sync_at.getTime() >= SYNC_EVERY_MS;
    let storedFrom = c.stored_from;
    if (recentDue) {
      // from 3 days before the last refresh (a gap after an outage gets filled), or the last RECENT_DAYS
      let start = addDays(today, -(RECENT_DAYS - 1));
      if (c.synced_through) start = minDay(start, addDays(c.synced_through, -3));
      start = maxDay(start, oldest);
      for (let day = start; day <= today; day = addDays(day, 1)) {
        if (Date.now() > deadline) return { days, done: false };
        await storeDay(pid, day, await fetchDay(token, c.site_url, day));
        days++;
        await query('UPDATE search_console SET synced_through = GREATEST(COALESCE(synced_through, $2::date), $2::date) WHERE project_id = $1', [pid, day]);
      }
      storedFrom = storedFrom ? minDay(storedFrom, start) : start;
      await query('UPDATE search_console SET last_sync_at = $2, error = NULL, stored_from = $3 WHERE project_id = $1', [pid, new Date(now), storedFrom]);
    }
    // history, newest first (not from the API: the maintenance job has the time)
    while (!opts.recentOnly && storedFrom && storedFrom > oldest) {
      if (Date.now() > deadline) return { days, done: false };
      const day = addDays(storedFrom, -1);
      await storeDay(pid, day, await fetchDay(token, c.site_url, day));
      days++;
      storedFrom = day;
      await query('UPDATE search_console SET stored_from = $2 WHERE project_id = $1', [pid, day]);
    }
    // older than KEEP_DAYS: deleted
    const cutoff = addDays(today, -KEEP_DAYS);
    for (const [table, keys] of TABLES) await deleteBatched(table, keys, 'project_id = $1 AND day < $2', [pid, cutoff], deadline);
    return { days, done: true };
  } catch (err) {
    const message = err instanceof HttpError ? err.message : 'Fetching from Search Console failed';
    if (!(err instanceof HttpError)) console.error('search console sync failed', pid, err);
    // a revoked or refused credential waits for the next refresh; other failures are tried again on the next run
    await query('UPDATE search_console SET error = $2, last_sync_at = CASE WHEN $3 THEN now() ELSE last_sync_at END WHERE project_id = $1',
      [pid, message.slice(0, 500), err instanceof GoogleAuthError]);
    return { days, done: true };
  }
}

/** Maintenance step: purge disconnected projects' numbers, then sync every connected project that's due. */
export async function runSearchSync(deadline: number, now = Date.now()): Promise<{ projects: number; days: number; done: boolean }> {
  const marks = await query<{ name: string }>(`SELECT name FROM job_state WHERE name LIKE '${PURGE}%'`);
  const conns = await query<ConnRow>(`${SELECT} WHERE site_url IS NOT NULL`);
  const linked = new Set(conns.map((c) => c.project_id));
  for (const m of marks) {
    const pid = m.name.slice(PURGE.length);
    if (!linked.has(pid) && !(await purge(pid, deadline))) return { projects: 0, days: 0, done: false };
  }
  const oldest = addDays(ptDay(now), -(SEARCH_HISTORY_DAYS - 1));
  let projects = 0, days = 0;
  for (const c of conns) {
    if (Date.now() > deadline) return { projects, days, done: false };
    const recentDue = !c.last_sync_at || now - c.last_sync_at.getTime() >= SYNC_EVERY_MS;
    const historyDue = !c.error && !!c.stored_from && c.stored_from > oldest;
    if (!recentDue && !historyDue) continue;
    const r = await syncProject(c.project_id, deadline, { now });
    projects++;
    days += r.days;
  }
  return { projects, days, done: true };
}

// ---------------------------------------------------------------- report

type Params = Record<string, string | undefined>;

/** utm_medium values of paid traffic (ad clicks), lower case, as a SQL list. */
export const PAID_MEDIUMS_SQL = `('cpc', 'ppc', 'paid', 'paidsearch', 'paid_search', 'paid-search', 'cpm', 'display')`;
/** Organic Google Search: a google.* referrer on the landing pageview, and no paid campaign medium (ad clicks). */
export const GOOGLE_SQL = `regexp_matches(source, '(^|\\.)google\\.[a-z.]+$') AND (medium IS NULL OR lower(medium) NOT IN ${PAID_MEDIUMS_SQL})`;

interface Window { fromDay: string; toDay: string; searchThrough: string | null; visitsFrom: string | null; compareFrom: string | null; compareTo: string | null }

async function windowFor(pid: string, p: Params, now = Date.now()): Promise<Window> {
  const r = parseRange(p);
  const fromDay = ptDay(r.from.getTime());
  const toDay = ptDay(r.to.getTime() - 1);
  const [[s], retention, first] = await Promise.all([
    query<{ last: string | null }>('SELECT max(day)::text AS last FROM search_days WHERE project_id = $1 AND day >= $2 AND day <= $3', [pid, fromDay, toDay]),
    projectRetention(pid),
    firstDay('events', pid),
  ]);
  // the first whole Pacific Time day of stored raw events
  const rawStart = Math.max(now - retention * DAY_MS, first ? Date.parse(`${first}T00:00:00Z`) : now);
  let visitsFrom: string | null = ptDay(rawStart);
  if (ptMidnight(visitsFrom) < rawStart) visitsFrom = addDays(visitsFrom, 1);
  if (visitsFrom > toDay) visitsFrom = null;
  const searchThrough = s?.last ?? null;
  const compareFrom = visitsFrom ? maxDay(fromDay, visitsFrom) : null;
  const compareTo = searchThrough;
  const both = compareFrom && compareTo && compareFrom <= compareTo;
  return { fromDay, toDay, searchThrough, visitsFrom, compareFrom: both ? compareFrom : null, compareTo: both ? compareTo : null };
}

const totals = (clicks: number, impressions: number, pos: number | null): SearchTotals => ({
  clicks, impressions, ctr: impressions ? clicks / impressions : null, position: impressions && pos != null ? pos / impressions : null,
});

interface Landing { kind: 'hour' | 'page' | 'prev'; key: string | null; h: number | null; sessions: number; bounces: number; conv: number; err: number }

/**
 * Sessions that landed from Google Search, from raw events: per hour over [start, end) (folded into Pacific Time
 * days by the caller), and per landing page over the sessions that started in [cmpStart, cmpEnd) ('page') and in
 * [prevStart, prevEnd) ('prev', the window before, for the trend). One scan covers all of them.
 */
async function landings(pid: string, start: number, end: number, cmp: [number, number] | null, prev: [number, number] | null, goal: { filters: Filter[] } | null) {
  const scan = Math.min(start, prev?.[0] ?? start);
  const params: unknown[] = [pid, new Date(scan), new Date(end), new Date(cmp?.[0] ?? 0), new Date(cmp?.[1] ?? 0), new Date(prev?.[0] ?? 0), new Date(prev?.[1] ?? 0), new Date(start)];
  const hit = goal ? `COALESCE((${filterSql(goal.filters, 'events', params).slice(' AND '.length)}), false)` : 'false';
  const S = await suppressedSql(pid, params);
  const F = flaggedSql({});
  const perPage = `count(*)::int, count(*) FILTER (WHERE pv <= 1 AND clicks = 0)::int, count(*) FILTER (WHERE conv)::int, count(*) FILTER (WHERE err)::int`;
  const rows = await rawQuery<Landing>(pid, { from: new Date(scan), to: new Date(end) },
    `WITH ev AS (
       SELECT session_id, ts, type, path, utm_medium,
              -- external referrer host of a pageview ('' = direct or the site's own pages)
              CASE WHEN type = 'pageview' THEN
                CASE WHEN referrer IS NULL OR split_part(referrer, '/', 3) = split_part(url, '/', 3) THEN '' ELSE split_part(referrer, '/', 3) END
              END AS ref,
              ${hit} AS hit
         FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND session_id IS NOT NULL${F}${S}),
     s AS (
       SELECT session_id, min(ts) AS first,
              (array_agg(path ORDER BY ts) FILTER (WHERE type = 'pageview' AND path IS NOT NULL))[1] AS entry,
              (array_agg(ref ORDER BY ts) FILTER (WHERE ref IS NOT NULL))[1] AS source,
              (array_agg(utm_medium ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS medium,
              count(*) FILTER (WHERE type = 'pageview') AS pv,
              count(*) FILTER (WHERE type = 'click') AS clicks,
              bool_or(hit) AS conv,
              bool_or(type = 'error') AS err
         FROM ev GROUP BY session_id),
     g AS (SELECT * FROM s WHERE source IS NOT NULL AND entry IS NOT NULL AND ${GOOGLE_SQL})
     SELECT 'hour' AS kind, NULL AS key, (floor(extract(epoch from first) / 3600))::BIGINT AS h, count(*)::int AS sessions, 0 AS bounces, 0 AS conv, 0 AS err
       FROM g WHERE first >= $8 GROUP BY 3
     UNION ALL
     (SELECT 'page', entry, NULL, ${perPage} FROM g WHERE first >= $4 AND first < $5 GROUP BY entry ORDER BY 4 DESC LIMIT 1000)
     UNION ALL
     (SELECT 'prev', entry, NULL, ${perPage} FROM g WHERE first >= $6 AND first < $7 GROUP BY entry ORDER BY 4 DESC LIMIT 1000)`,
    params,
  );
  return rows.map((r) => ({ ...r, h: r.h == null ? null : Number(r.h), sessions: Number(r.sessions), bounces: Number(r.bounces), conv: Number(r.conv), err: Number(r.err) }));
}

export async function goalFor(pid: string, p: Params): Promise<{ id: string; name: string; filters: Filter[] } | null> {
  if (p.goal === 'none') return null;
  if (p.goal) return findGoal(pid, p.goal);
  return (await listGoals(pid))[0] ?? null;
}

interface SumRow { key: string; clicks: string; impressions: string; pos: string | null }

/** GET /search/report */
export async function report(pid: string, p: Params): Promise<SearchReport> {
  const now = Date.now();
  const w = await windowFor(pid, p, now);
  const goal = await goalFor(pid, p);
  const n = daysBetween(w.fromDay, w.toDay) + 1;
  // pages over the days both sides have; without any, the whole range (and no visits)
  const [pFrom, pTo] = w.compareFrom && w.compareTo ? [w.compareFrom, w.compareTo] : [w.fromDay, w.toDay];
  const start = ptMidnight(w.fromDay), end = Math.min(ptMidnight(addDays(w.toDay, 1)), now);
  const cmp: [number, number] | null = w.compareFrom && w.compareTo ? [ptMidnight(w.compareFrom), Math.min(ptMidnight(addDays(w.compareTo, 1)), now)] : null;
  // the trend: the same number of days just before the pages' (and the queries') days
  const m = daysBetween(pFrom, pTo) + 1;
  const [ppFrom, ppTo] = [addDays(pFrom, -m), addDays(pFrom, -1)];
  const [pqFrom, pqTo] = [addDays(w.fromDay, -n), addDays(w.fromDay, -1)];
  // visits before: only when raw events cover all of those days
  const prevCmp: [number, number] | null = cmp && w.visitsFrom && w.visitsFrom <= ppFrom ? [ptMidnight(ppFrom), ptMidnight(pFrom)] : null;

  const [days, pageRows, queryRows, [prev], land, prevPageRows, [prevPageDays]] = await Promise.all([
    query<{ day: string; clicks: number; impressions: number; position: number | null }>(
      'SELECT day::text AS day, clicks, impressions, position FROM search_days WHERE project_id = $1 AND day >= $2 AND day <= $3', [pid, w.fromDay, w.toDay]),
    query<SumRow>(
      `SELECT path AS key, sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_pages
        WHERE project_id = $1 AND day >= $2 AND day <= $3 GROUP BY path ORDER BY 2 DESC, 3 DESC LIMIT 500`, [pid, pFrom, pTo]),
    query<SumRow>(
      `SELECT query AS key, sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_queries
        WHERE project_id = $1 AND day >= $2 AND day <= $3 GROUP BY query ORDER BY 2 DESC, 3 DESC LIMIT 200`, [pid, w.fromDay, w.toDay]),
    query<{ clicks: string | null; impressions: string | null; pos: string | null; n: string }>(
      `SELECT sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos, count(*) AS n FROM search_days
        WHERE project_id = $1 AND day >= $2 AND day <= $3`, [pid, pqFrom, pqTo]),
    w.visitsFrom ? landings(pid, Math.max(start, ptMidnight(w.visitsFrom)), end, cmp, prevCmp, goal) : Promise.resolve([]),
    query<SumRow>(
      `SELECT path AS key, sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_pages
        WHERE project_id = $1 AND day >= $2 AND day <= $3 GROUP BY path`, [pid, ppFrom, ppTo]),
    query<{ n: string }>('SELECT count(*) AS n FROM search_days WHERE project_id = $1 AND day >= $2 AND day <= $3', [pid, ppFrom, ppTo]),
  ]);

  // series: every day of the range
  const byDay = new Map(days.map((d) => [d.day, d]));
  const visits = new Map<string, number>();
  for (const l of land) if (l.kind === 'hour' && l.h != null) {
    const day = ptDay(l.h * 3600_000);
    visits.set(day, (visits.get(day) ?? 0) + l.sessions);
  }
  const series: SearchDay[] = [];
  for (let day = w.fromDay; day <= w.toDay; day = addDays(day, 1)) {
    const d = byDay.get(day);
    const t = totals(d?.clicks ?? 0, d?.impressions ?? 0, d && d.position != null ? d.position * d.impressions : null);
    const counted = !!w.visitsFrom && day >= w.visitsFrom && ptMidnight(day) < now;
    series.push({ day, ...t, hasSearch: !!d, visits: counted ? visits.get(day) ?? 0 : null });
  }

  // landing pages: Search Console's, plus pages Google sent visits to that it has no clicks for
  const visitsOf = (l: Landing | undefined): SearchVisits => ({ visits: l?.sessions ?? 0, bounces: l?.bounces ?? 0, conversions: goal ? l?.conv ?? 0 : null, errorSessions: l?.err ?? 0 });
  const sumTotals = (r: SumRow | undefined) => totals(Number(r?.clicks ?? 0), Number(r?.impressions ?? 0), r?.pos == null ? null : Number(r.pos));
  const landing = new Map(land.filter((l) => l.kind === 'page').map((l) => [l.key!, l]));
  const prevLanding = new Map(land.filter((l) => l.kind === 'prev').map((l) => [l.key!, l]));
  const prevPages = new Map(prevPageRows.map((r) => [r.key, r]));
  const hasPrevPages = Number(prevPageDays?.n ?? 0) > 0;
  const pageRow = (path: string, r: SumRow | undefined, l: Landing | undefined): SearchPageRow => ({
    path, ...sumTotals(r), ...visitsOf(l),
    previous: hasPrevPages ? sumTotals(prevPages.get(path)) : null,
    previousVisits: prevCmp ? visitsOf(prevLanding.get(path)) : null,
  });
  const pages: SearchPageRow[] = pageRows.map((r) => {
    const l = landing.get(r.key);
    landing.delete(r.key);
    return pageRow(r.key, r, l);
  });
  for (const l of [...landing.values()].sort((a, b) => b.sessions - a.sessions).slice(0, 100)) pages.push(pageRow(l.key!, undefined, l));

  // compared totals: Search Console's over the compared days, sessions over the same days
  const cmpDays = w.compareFrom && w.compareTo ? days.filter((d) => d.day >= w.compareFrom! && d.day <= w.compareTo!) : [];
  const cmpTotals = totals(
    cmpDays.reduce((a, d) => a + d.clicks, 0), cmpDays.reduce((a, d) => a + d.impressions, 0),
    cmpDays.reduce((a, d) => a + (d.position ?? 0) * d.impressions, 0));
  const lsum = (kind: Landing['kind'], k: 'sessions' | 'bounces' | 'conv' | 'err') => land.filter((l) => l.kind === kind).reduce((a, l) => a + l[k], 0);
  const visitTotals = (kind: Landing['kind']): SearchVisits => ({ visits: lsum(kind, 'sessions'), bounces: lsum(kind, 'bounces'), conversions: goal ? lsum(kind, 'conv') : null, errorSessions: lsum(kind, 'err') });

  const ratesOf = (rows: Array<{ path: string; v: SearchVisits | null }>) =>
    new Map(rows.filter((x) => x.v && x.v.visits > 0 && x.v.conversions != null).map((x) => [x.path, x.v!.conversions! / x.v!.visits]));
  const rates = ratesOf(pages.map((pg) => ({ path: pg.path, v: pg })));
  const prevRates = goal && prevCmp ? ratesOf([...prevLanding.keys()].map((path) => ({ path, v: visitsOf(prevLanding.get(path)) }))) : null;
  const hasPrevQueries = Number(prev?.n ?? 0) > 0;
  const [queries, prevQueries] = await Promise.all([
    queryRowsWithPages(pid, queryRows, w.fromDay, w.toDay, goal ? rates : null),
    hasPrevQueries && queryRows.length ? previousQueries(pid, queryRows.map((r) => r.key), pqFrom, pqTo, prevRates) : Promise.resolve(new Map<string, SearchQueryRow>()),
  ]);
  for (const q of queries) q.previous = hasPrevQueries ? previousOf(prevQueries.get(q.query)) : null;

  return {
    from: w.fromDay, to: w.toDay, searchThrough: w.searchThrough, visitsFrom: w.visitsFrom, compareFrom: w.compareFrom, compareTo: w.compareTo,
    totals: { ...cmpTotals, ...visitTotals('page') },
    previous: hasPrevQueries ? totals(Number(prev.clicks ?? 0), Number(prev.impressions ?? 0), prev.pos == null ? null : Number(prev.pos)) : null,
    previousVisits: prevCmp ? visitTotals('prev') : null,
    goal: goal ? { id: goal.id, name: goal.name } : null,
    series, pages, queries,
  };
}

/** Each query's top page, how many pages it reaches and its estimated conversions (clicks per page × the page's rate). */
async function queryRowsWithPages(pid: string, rows: SumRow[], fromDay: string, toDay: string, rates: Map<string, number> | null): Promise<SearchQueryRow[]> {
  if (!rows.length) return [];
  const split = await query<{ query: string; path: string; clicks: string }>(
    `SELECT query, path, sum(clicks) AS clicks FROM search_queries
      WHERE project_id = $1 AND day >= $2 AND day <= $3 AND query = ANY($4::text[]) GROUP BY query, path`,
    [pid, fromDay, toDay, rows.map((r) => r.key)],
  );
  const by = new Map<string, Array<{ path: string; clicks: number }>>();
  for (const s of split) {
    const list = by.get(s.query) ?? [];
    list.push({ path: s.path, clicks: Number(s.clicks) });
    by.set(s.query, list);
  }
  return rows.map((r) => {
    const list = (by.get(r.key) ?? []).sort((a, b) => b.clicks - a.clicks);
    const est = rates ? list.reduce((a, x) => a + x.clicks * (rates.get(x.path) ?? 0), 0) : null;
    return {
      query: r.key, ...totals(Number(r.clicks), Number(r.impressions), r.pos == null ? null : Number(r.pos)),
      path: list[0]?.clicks ? list[0].path : list[0]?.path ?? null, paths: list.filter((x) => x.clicks > 0).length,
      estConversions: est, previous: null,
    };
  });
}

/** Search Console's numbers for these queries over [fromDay, toDay], with conversions estimated from `rates` (null: none). */
async function previousQueries(pid: string, keys: string[], fromDay: string, toDay: string, rates: Map<string, number> | null): Promise<Map<string, SearchQueryRow>> {
  const rows = await query<SumRow>(
    `SELECT query AS key, sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_queries
      WHERE project_id = $1 AND day >= $2 AND day <= $3 AND query = ANY($4::text[]) GROUP BY query`, [pid, fromDay, toDay, keys]);
  return new Map((await queryRowsWithPages(pid, rows, fromDay, toDay, rates)).map((q) => [q.query, q]));
}

/** A query's numbers before, for its trend: all zero when it didn't show up then. */
const previousOf = (q: SearchQueryRow | undefined): SearchQueryRow['previous'] =>
  q ? { clicks: q.clicks, impressions: q.impressions, ctr: q.ctr, position: q.position, estConversions: q.estConversions } : { ...totals(0, 0, null), estConversions: null };

/** GET /search/queries?path: the queries that bring visitors to one page, over the same days as the report's pages. */
export async function pageQueries(pid: string, p: Params): Promise<SearchQueryRow[]> {
  const path = p.path ?? '';
  if (!path) throw new HttpError(400, 'path is required');
  const w = await windowFor(pid, p);
  const [from, to] = w.compareFrom && w.compareTo ? [w.compareFrom, w.compareTo] : [w.fromDay, w.toDay];
  const m = daysBetween(from, to) + 1;
  const [pFrom, pTo] = [addDays(from, -m), addDays(from, -1)];
  const sql = `SELECT query AS key, sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_queries
      WHERE project_id = $1 AND path = $2 AND day >= $3 AND day <= $4 GROUP BY query`;
  const [rows, before, [days]] = await Promise.all([
    query<SumRow>(`${sql} ORDER BY 2 DESC, 3 DESC LIMIT 200`, [pid, path, from, to]),
    query<SumRow>(sql, [pid, path, pFrom, pTo]),
    query<{ n: string }>('SELECT count(*) AS n FROM search_days WHERE project_id = $1 AND day >= $2 AND day <= $3', [pid, pFrom, pTo]),
  ]);
  const sum = (r: SumRow) => totals(Number(r.clicks), Number(r.impressions), r.pos == null ? null : Number(r.pos));
  const prev = new Map(before.map((r) => [r.key, sum(r)]));
  const hasPrev = Number(days?.n ?? 0) > 0;
  return rows.map((r) => ({
    query: r.key, ...sum(r), path, paths: 1, estConversions: null,
    previous: hasPrev ? { ...(prev.get(r.key) ?? totals(0, 0, null)), estConversions: null } : null,
  }));
}
