import { createHmac, randomBytes } from 'node:crypto';
import { execute, query } from './db';
import type { WireBatch } from './events';
import type { Geo } from './geo';

/**
 * Visits on cookieless pages (the SDK's `cookieless` mode, sdk/README.md). That SDK keeps its ids in memory, so
 * every full page load arrives as a new visitor and session. Here the page loads of one visit are joined again:
 *
 * - A browser is told apart by a fingerprint: an HMAC of what its batches carry anyway (user agent, language, screen
 *   size, time zone) and CloudFront's location of the visitor, keyed by a random salt per UTC day. Salts are deleted
 *   after two days, so no fingerprint can be worked out again after that. No IP address is used.
 * - A page load joins its fingerprint's visit when that visit was active in the last 30 minutes and the page load
 *   was reached by a link from one of the visit's pages: its referrer is on the same site and is a page the visit saw.
 *   Anything else (a bookmark, a search result, a new tab typed in) starts a new visit with a new visitor id.
 * - What was decided is kept per page-load session id, so its later batches, and SQS retries, get the same ids.
 *
 * Two people with the same browser, screen and settings in the same city, on the same pages within half an hour,
 * can still be taken for one: a heuristic, and an honest one only for sites that store nothing.
 */

/** a visit ends after 30 minutes without events, like the SDK's own sessions */
export const VISIT_MS = 30 * 60_000;
/** the pages of a visit a link can come from: the latest ones */
const MAX_PAGES = 50;
/** salts, page-load mappings and visits are deleted after this */
const KEEP_MS = 2 * 86_400_000;
const DAY = 86_400_000;

export interface Visit { fingerprint: string; anon_id: string; session_id: string; raw_anon: string | null; pages: string[]; last_seen: Date }
interface Mapping { anon: string; session: string; fingerprint: string }
/** a page load (its SDK session id) whose ids changed: recordings move with it */
export interface Moved { from: string; to: string; anon: string }

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Today's salt (made on first use) and yesterday's, if there is one: a visit can go on past midnight. */
const saltCache = new Map<string, string[]>();
async function saltsFor(now: number): Promise<string[]> {
  const today = dayOf(now);
  const hit = saltCache.get(today);
  if (hit) return hit;
  await execute('INSERT INTO cookieless_salts (day, salt, created_at) VALUES ($1, $2, $3) ON CONFLICT (day) DO NOTHING', [today, randomBytes(32).toString('hex'), new Date(now)]);
  const rows = await query<{ day: string; salt: string }>('SELECT day, salt FROM cookieless_salts WHERE day = ANY($1::text[])', [[today, dayOf(now - DAY)]]);
  const salts = rows.sort((a, b) => b.day.localeCompare(a.day)).map((r) => r.salt);
  saltCache.clear();
  saltCache.set(today, salts);
  return salts;
}

/** The browser's fingerprint under one salt. */
export function fingerprint(salt: string, pid: string, batch: WireBatch, userAgent: string | undefined, geo: Geo): string {
  const c = batch.ctx ?? {};
  const parts = [pid, c.ua ?? userAgent, c.lang, c.sw, c.sh, c.tz, geo.country, geo.region, geo.city, geo.lat, geo.lon];
  return createHmac('sha256', salt).update(parts.map((v) => (v == null ? '' : String(v))).join('\n')).digest('base64url').slice(0, 32);
}

const pathOf = (url: unknown): { host: string; path: string } | null => {
  try {
    const u = new URL(String(url));
    return { host: u.host, path: u.pathname };
  } catch {
    return null;
  }
};

/**
 * Whether a new page load, whose first event is `first`, continues the visit `v`: the visit is recent and the page
 * was reached by a link from one of its pages. Referrers never carry the fragment, so pages are compared by pathname.
 */
export function continues(v: Visit | null, first: WireBatch['e'][number] | undefined, now: number): boolean {
  if (!v || now - v.last_seen.getTime() > VISIT_MS || first?.t !== 'pageview') return false;
  const to = pathOf(first.url);
  const from = pathOf(first.ref);
  return !!to && !!from && from.host === to.host && v.pages.includes(from.path);
}

const addPages = (pages: string[], batch: WireBatch, raw: string): string[] => {
  const seen = batch.e.filter((e) => e?.s === raw && e.t === 'pageview').map((e) => pathOf(e.url)?.path).filter((p): p is string => !!p);
  if (!seen.length) return pages;
  const out = [...pages.filter((p) => !seen.includes(p)), ...new Set(seen)];
  return out.slice(-MAX_PAGES);
};

const mappings = new Map<string, Mapping>();
const mapKey = (pid: string, raw: string) => `${pid}|${raw}`;
const keep = (pid: string, raw: string, m: Mapping) => {
  mappings.set(mapKey(pid, raw), m);
  if (mappings.size > 20_000) mappings.delete(mappings.keys().next().value!);
};

const toVisit = (r: Omit<Visit, 'pages'> & { pages: string[] | string | null }): Visit => ({
  ...r,
  pages: typeof r.pages === 'string' ? JSON.parse(r.pages) : r.pages ?? [],
  last_seen: r.last_seen instanceof Date ? r.last_seen : new Date(r.last_seen),
});

async function visitOf(pid: string, fps: string[]): Promise<Visit | null> {
  const rows = await query<Visit>(
    'SELECT fingerprint, anon_id, session_id, raw_anon, pages, last_seen FROM cookieless_visitors WHERE project_id = $1 AND fingerprint = ANY($2::text[])',
    [pid, fps],
  );
  return rows.map(toVisit).sort((a, b) => b.last_seen.getTime() - a.last_seen.getTime())[0] ?? null;
}

async function saveVisit(pid: string, v: Visit): Promise<void> {
  await execute(
    `INSERT INTO cookieless_visitors (project_id, fingerprint, anon_id, session_id, raw_anon, pages, last_seen) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     ON CONFLICT (project_id, fingerprint) DO UPDATE SET anon_id = EXCLUDED.anon_id, session_id = EXCLUDED.session_id, raw_anon = EXCLUDED.raw_anon,
       pages = EXCLUDED.pages, last_seen = GREATEST(cookieless_visitors.last_seen, EXCLUDED.last_seen)`,
    [pid, v.fingerprint, v.anon_id, v.session_id, v.raw_anon, JSON.stringify(v.pages), v.last_seen],
  );
}

/** A page load's mapping, from this container's cache or the table. */
async function mappingOf(pid: string, raw: string): Promise<Mapping | null> {
  const hit = mappings.get(mapKey(pid, raw));
  if (hit) return hit;
  const [r] = await query<{ anon_id: string; session_id: string; fingerprint: string }>(
    'SELECT anon_id, session_id, fingerprint FROM cookieless_sessions WHERE project_id = $1 AND raw_session = $2', [pid, raw]);
  if (!r) return null;
  const m = { anon: r.anon_id, session: r.session_id, fingerprint: r.fingerprint };
  keep(pid, raw, m);
  return m;
}

/** A new page load: joins its fingerprint's visit or starts one. A concurrent decision for the same page load wins. */
async function decide(pid: string, batch: WireBatch, raw: string, fps: string[], now: number): Promise<Mapping> {
  const rawAnon = typeof batch.a === 'string' ? batch.a.slice(0, 64) : raw;
  const v = await visitOf(pid, fps);
  const joined = continues(v, batch.e.find((e) => e?.s === raw), now);
  // the same page load after 30 idle minutes: the SDK started a new session, the visitor is the same
  const anon = v && (joined || v.raw_anon === rawAnon) ? v.anon_id : rawAnon;
  const m: Mapping = joined ? { anon, session: v!.session_id, fingerprint: v!.fingerprint } : { anon, session: raw, fingerprint: fps[0] };
  const inserted = await execute(
    `INSERT INTO cookieless_sessions (project_id, raw_session, anon_id, session_id, fingerprint, created_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, raw_session) DO NOTHING`,
    [pid, raw, m.anon, m.session, m.fingerprint, new Date(now)],
  );
  if (!inserted) return (await mappingOf(pid, raw))!;
  await saveVisit(pid, {
    fingerprint: m.fingerprint, anon_id: m.anon, session_id: m.session, raw_anon: rawAnon,
    pages: addPages(joined ? v!.pages : [], batch, raw), last_seen: new Date(now),
  });
  keep(pid, raw, m);
  return m;
}

/** A later batch of a known page load: keeps its visit going and adds the pages it navigated to (SPA). */
async function touch(pid: string, batch: WireBatch, raw: string, m: Mapping, now: number): Promise<void> {
  if (batch.e.some((e) => e?.s === raw && e.t === 'pageview')) {
    const v = await visitOf(pid, [m.fingerprint]);
    if (v && v.session_id === m.session) await saveVisit(pid, { ...v, pages: addPages(v.pages, batch, raw), last_seen: new Date(now) });
    return;
  }
  await execute('UPDATE cookieless_visitors SET last_seen = $4 WHERE project_id = $1 AND fingerprint = $2 AND session_id = $3 AND last_seen < $4',
    [pid, m.fingerprint, m.session, new Date(now)]);
}

/**
 * Gives the events of a cookieless SDK batch the visitor and session ids of their visit (in place), so the rest of
 * ingest (events, recordings, identities, triggers) sees one visit across page loads. Other batches are left alone.
 * Returns the page loads whose session id changed.
 */
export async function joinVisits(pid: string, batch: WireBatch, receivedAt: number, userAgent: string | undefined, geo: Geo): Promise<Moved[]> {
  if (batch?.ctx?.ck !== true || !Array.isArray(batch.e)) return [];
  const raws = [...new Set(batch.e.map((e) => e?.s).filter((s): s is string => typeof s === 'string' && !!s))].map((s) => s.slice(0, 64));
  if (!raws.length) return [];
  const salts = await saltsFor(receivedAt);
  const fps = salts.map((s) => fingerprint(s, pid, batch, userAgent, geo));
  const out = new Map<string, Mapping>();
  for (const raw of raws) {
    const known = await mappingOf(pid, raw);
    if (known) await touch(pid, batch, raw, known, receivedAt);
    out.set(raw, known ?? (await decide(pid, batch, raw, fps, receivedAt)));
  }
  for (const e of batch.e) {
    const m = typeof e?.s === 'string' ? out.get(e.s.slice(0, 64)) : undefined;
    if (m) e.s = m.session;
  }
  batch.a = out.get(raws[raws.length - 1])!.anon;
  return [...out].filter(([raw, m]) => raw !== m.session).map(([from, m]) => ({ from, to: m.session, anon: m.anon }));
}

/** The visit ids of a cookieless page load (e.g. for a survey response it sent), or null when it has none. */
export async function visitIds(pid: string, rawSession: string | null): Promise<{ anon: string; session: string } | null> {
  if (!rawSession) return null;
  const m = await mappingOf(pid, rawSession);
  return m && { anon: m.anon, session: m.session };
}

/** Deletes old salts, page-load mappings and visits (maintenance), `limit` rows at a time, until done or `deadline`. */
export async function cleanupCookieless(deadline: number, now = Date.now(), limit = 500): Promise<{ done: boolean; deleted: number }> {
  const before = new Date(now - KEEP_MS);
  let deleted = await execute('DELETE FROM cookieless_salts WHERE day < $1', [dayOf(now - KEEP_MS)]);
  for (const [table, key, col] of [['cookieless_sessions', 'raw_session', 'created_at'], ['cookieless_visitors', 'fingerprint', 'last_seen']] as const) {
    for (;;) {
      if (Date.now() > deadline) return { done: false, deleted };
      const n = await execute(`DELETE FROM ${table} WHERE (project_id, ${key}) IN (SELECT project_id, ${key} FROM ${table} WHERE ${col} < $1 LIMIT ${limit})`, [before]);
      deleted += n;
      if (n < limit) break;
    }
  }
  return { done: true, deleted };
}
