import type { Goal, GoogleAppSettings, SearchConnection, SearchDay, SearchPageRow, SearchQueryRow, SearchReferrers, SearchReport, SearchSetup, SearchSite, SearchTotals, SearchVisits } from '../api/contract';
import { SEARCH_HISTORY_DAYS } from '../api/contract';
import { rnd } from './rng';

/**
 * Google Search Console in mock mode. The demo project starts connected (?mock_search_empty: not connected; the
 * install has no Google app until an admin adds one). Numbers are made up but hang together: clicks follow
 * impressions and position, visits are a little below clicks, and a few pages stand out (one with errors, one
 * on page two of the results, one that ranks well but is rarely clicked).
 */
interface State { app: { clientId: string } | null; conns: Record<string, SearchConnection> }
const KEY = 'wgo.mock.search';
const DAY = 86400e3;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

export class SearchMockError extends Error { constructor(public status: number, m: string) { super(m); } }

function load(email: string): State {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as State | null;
    if (s) return s;
  } catch { /* fall through */ }
  const empty = new URLSearchParams(location.search).has('mock_search_empty');
  const now = Date.now();
  return {
    app: empty ? null : { clientId: '123456789012-mock.apps.googleusercontent.com' },
    conns: empty ? {} : {
      prj_demo: {
        auth: 'oauth', account: email, siteUrl: 'sc-domain:acme-storefront.example', connectedBy: email, connectedAt: new Date(now - 30 * DAY).toISOString(),
        searchThrough: iso(now - 2 * DAY), storedFrom: iso(now - (SEARCH_HISTORY_DAYS - 1) * DAY), lastSyncAt: new Date(now - 40 * 60e3).toISOString(), error: null,
      },
    },
  };
}
const save = (s: State) => localStorage.setItem(KEY, JSON.stringify(s));

const SITES: SearchSite[] = [
  { siteUrl: 'sc-domain:acme-storefront.example', permission: 'siteOwner', matches: true },
  { siteUrl: 'https://blog.acme-storefront.example/', permission: 'siteFullUser', matches: false },
  { siteUrl: 'https://old-shop.example/', permission: 'siteRestrictedUser', matches: false },
];

/** Landing pages: share of impressions, typical position, CTR multiplier, bounce and conversion rates, error share. */
const PAGES: Array<{ path: string; imp: number; pos: number; ctr: number; bounce: number; conv: number; err: number }> = [
  { path: '/', imp: 0.22, pos: 3.1, ctr: 1, bounce: 0.38, conv: 0.035, err: 0.01 },
  { path: '/products/aurora-lamp', imp: 0.17, pos: 5.4, ctr: 1.1, bounce: 0.45, conv: 0.06, err: 0.01 },
  { path: '/blog/launch-week', imp: 0.16, pos: 2.6, ctr: 0.35, bounce: 0.78, conv: 0.004, err: 0 }, // ranks well, rarely clicked
  { path: '/products/nimbus-chair', imp: 0.12, pos: 6.2, ctr: 1, bounce: 0.52, conv: 0.018, err: 0.21 }, // errors
  { path: '/pricing', imp: 0.1, pos: 4.4, ctr: 1.2, bounce: 0.33, conv: 0.09, err: 0.01 },
  { path: '/products', imp: 0.09, pos: 11.8, ctr: 1, bounce: 0.41, conv: 0.03, err: 0.01 }, // page two
  { path: '/docs/getting-started', imp: 0.08, pos: 7.5, ctr: 0.9, bounce: 0.57, conv: 0.012, err: 0.02 },
  { path: '/blog/choosing-a-desk-lamp', imp: 0.06, pos: 14.2, ctr: 1, bounce: 0.62, conv: 0.01, err: 0 },
];
const QUERIES: Array<{ q: string; page: number; share: number; pos: number }> = [
  { q: 'acme storefront', page: 0, share: 0.5, pos: 1.2 }, { q: 'acme lamps', page: 0, share: 0.2, pos: 2.4 },
  { q: 'aurora lamp', page: 1, share: 0.45, pos: 3.8 }, { q: 'aurora desk lamp review', page: 1, share: 0.25, pos: 6.1 }, { q: 'warm light desk lamp', page: 1, share: 0.2, pos: 8.9 },
  { q: 'launch week acme', page: 2, share: 0.3, pos: 1.9 }, { q: 'acme new products 2026', page: 2, share: 0.4, pos: 2.8 },
  { q: 'nimbus chair', page: 3, share: 0.5, pos: 4.6 }, { q: 'ergonomic chair under 300', page: 3, share: 0.3, pos: 9.4 },
  { q: 'acme pricing', page: 4, share: 0.45, pos: 1.4 }, { q: 'acme storefront cost', page: 4, share: 0.25, pos: 3.9 }, { q: 'acme free plan', page: 4, share: 0.2, pos: 5.5 },
  { q: 'designer lamps online', page: 5, share: 0.4, pos: 12.6 }, { q: 'modern furniture shop', page: 5, share: 0.35, pos: 10.9 },
  { q: 'acme getting started', page: 6, share: 0.5, pos: 2.2 }, { q: 'acme setup guide', page: 6, share: 0.3, pos: 6.8 },
  { q: 'how to choose a desk lamp', page: 7, share: 0.6, pos: 13.4 }, { q: 'desk lamp color temperature', page: 7, share: 0.3, pos: 16.1 },
];
/** Search Console's typical click-through rate by position. */
const ctrAt = (pos: number) => Math.max(0.004, 0.3 * Math.pow(pos, -1.05));

function dayNumbers(t: number) {
  const dow = new Date(t).getUTCDay();
  const weekly = dow === 0 || dow === 6 ? 0.72 : 1;
  const trend = 1 + (t - Date.now()) / (400 * DAY);
  const impressions = Math.round(5200 * weekly * trend * (0.9 + 0.2 * rnd(Math.floor(t / DAY), 7)));
  return { impressions };
}

const tot = (clicks: number, impressions: number, posSum: number): SearchTotals => ({
  clicks, impressions, ctr: impressions ? clicks / impressions : null, position: impressions ? posSum / impressions : null,
});

/** The trends: a row's numbers the same number of days before, a steady 0.75-1.25 times today's per row and number. */
const was = (x: number, ...seed: number[]) => Math.round(x * (0.75 + 0.5 * rnd(...seed)));
const totalsBefore = (t: SearchTotals, seed: number): SearchTotals => {
  const imp = was(t.impressions, seed, 11), clicks = was(t.clicks, seed, 12);
  return tot(clicks, imp, (t.position ?? 0) * (0.88 + 0.28 * rnd(seed, 13)) * imp);
};
const visitsBefore = (v: SearchVisits, seed: number): SearchVisits => ({
  visits: was(v.visits, seed, 14), bounces: was(v.bounces, seed, 15), conversions: v.conversions == null ? null : was(v.conversions, seed, 16), errorSessions: was(v.errorSessions, seed, 17),
});
const NONE: SearchVisits = { visits: 0, bounces: 0, conversions: 0, errorSessions: 0 };
const NEW_PAGE = '/blog/launch-week'; // published during the range: nothing before

function report(conn: SearchConnection, from: number, to: number, goal: Goal | null): SearchReport {
  const now = Date.now();
  const fromDay = iso(from), toDay = iso(to - 1);
  const searchThrough = conn.searchThrough && conn.searchThrough < toDay ? conn.searchThrough : toDay;
  const visitsFrom = iso(now - 89 * DAY);
  const compareFrom = fromDay > visitsFrom ? fromDay : visitsFrom;
  const series: SearchDay[] = [];
  const pageAgg = PAGES.map(() => ({ clicks: 0, impressions: 0, pos: 0, visits: 0 }));
  for (let t = Date.parse(`${fromDay}T12:00:00Z`); iso(t) <= toDay; t += DAY) {
    const day = iso(t);
    const has = day <= searchThrough;
    const { impressions } = dayNumbers(t);
    let clicks = 0, posSum = 0;
    PAGES.forEach((p, i) => {
      const imp = Math.round(impressions * p.imp);
      const pos = p.pos * (0.92 + 0.16 * rnd(Math.floor(t / DAY), i));
      const c = Math.round(imp * ctrAt(pos) * p.ctr);
      clicks += c; posSum += pos * imp;
      if (has && day >= compareFrom) {
        const a = pageAgg[i];
        a.clicks += c; a.impressions += imp; a.pos += pos * imp; a.visits += Math.round(c * (0.84 + 0.08 * rnd(Math.floor(t / DAY), i, 3)));
      }
    });
    const visits = day >= visitsFrom ? Math.round(clicks * (0.86 + 0.06 * rnd(Math.floor(t / DAY), 9))) : null;
    series.push({ day, ...(has ? tot(clicks, impressions, posSum) : tot(0, 0, 0)), hasSearch: has, visits });
  }
  // the days before the compared ones: Search Console has them (186 days back), raw events only within 89 days
  const m = Math.round((Date.parse(searchThrough) - Date.parse(compareFrom)) / DAY) + 1;
  const visitsBack = iso(Date.parse(compareFrom) - m * DAY) >= visitsFrom;
  const withBefore = (r: Omit<SearchPageRow, 'previous' | 'previousVisits'>, i: number): SearchPageRow => {
    const fresh = r.path === NEW_PAGE;
    return {
      ...r, previous: fresh ? tot(0, 0, 0) : totalsBefore(r, i),
      previousVisits: !visitsBack ? null : fresh ? { ...NONE, conversions: goal ? 0 : null } : visitsBefore(r, i),
    };
  };
  const pages: SearchPageRow[] = PAGES.map((p, i) => {
    const a = pageAgg[i];
    return withBefore({
      path: p.path, ...tot(a.clicks, a.impressions, a.pos), visits: a.visits, bounces: Math.round(a.visits * p.bounce),
      conversions: goal ? Math.round(a.visits * p.conv) : null, errorSessions: Math.round(a.visits * p.err),
    }, i);
  }).concat([withBefore({ path: '/cart', ...tot(0, 0, 0), visits: 14, bounces: 6, conversions: goal ? 2 : null, errorSessions: 0 }, 99)])
    .sort((a, b) => b.clicks - a.clicks);
  const rate = new Map(pages.map((p) => [p.path, p.visits && p.conversions != null ? p.conversions / p.visits : 0]));
  const queries: SearchQueryRow[] = QUERIES.map((q) => {
    const page = pages.find((p) => p.path === PAGES[q.page].path)!;
    const imp = Math.round(page.impressions * q.share * 1.15);
    const clicks = Math.round(imp * ctrAt(q.pos) * PAGES[q.page].ctr);
    const est = goal ? clicks * (rate.get(page.path) ?? 0) : null;
    const before = page.path === NEW_PAGE ? tot(0, 0, 0) : totalsBefore(tot(clicks, imp, q.pos * imp), 40 + q.q.length);
    return {
      query: q.q, ...tot(clicks, imp, q.pos * imp), path: page.path, paths: 1 + Math.floor(rnd(q.page, q.q.length) * 2), estConversions: est,
      previous: { ...before, estConversions: est == null || !visitsBack ? null : clicks ? (est * before.clicks) / clicks * (0.8 + 0.4 * rnd(q.q.length, 18)) : 0 },
    };
  }).sort((a, b) => b.clicks - a.clicks);
  const compared = series.filter((d) => d.hasSearch && d.day >= compareFrom);
  const sum = (k: 'clicks' | 'impressions') => compared.reduce((s, d) => s + d[k], 0);
  const n = series.length;
  const prevImp = series.reduce((s, d) => s + d.impressions, 0) * 0.93;
  const pv = pages.map((p) => p.previousVisits);
  return {
    from: fromDay, to: toDay, searchThrough, visitsFrom, compareFrom, compareTo: searchThrough,
    totals: {
      ...tot(sum('clicks'), sum('impressions'), compared.reduce((s, d) => s + (d.position ?? 0) * d.impressions, 0)),
      visits: pages.reduce((s, p) => s + p.visits, 0), bounces: pages.reduce((s, p) => s + p.bounces, 0),
      conversions: goal ? pages.reduce((s, p) => s + (p.conversions ?? 0), 0) : null, errorSessions: pages.reduce((s, p) => s + p.errorSessions, 0),
    },
    previous: n ? tot(Math.round(series.reduce((s, d) => s + d.clicks, 0) * 0.88), Math.round(prevImp), prevImp * 6.4) : null,
    previousVisits: visitsBack ? {
      visits: pv.reduce((s, v) => s + (v?.visits ?? 0), 0), bounces: pv.reduce((s, v) => s + (v?.bounces ?? 0), 0),
      conversions: goal ? pv.reduce((s, v) => s + (v?.conversions ?? 0), 0) : null, errorSessions: pv.reduce((s, v) => s + (v?.errorSessions ?? 0), 0),
    } : null,
    goal: goal ? { id: goal.id, name: goal.name } : null,
    series, pages, queries,
  };
}

/**
 * Sites that link here: visits per day, bounce and conversion rates, the linking pages (when the site's browser sent
 * them; reddit.com, pinterest.com and facebook.com send only the site) and the pages visitors land on.
 */
const REFERRERS: Array<{ host: string; perDay: number; bounce: number; conv: number; links: string[]; landings: string[]; since?: number }> = [
  { host: 'reddit.com', perDay: 9.5, bounce: 0.58, conv: 0.012, links: [], landings: ['/products/aurora-lamp', '/blog/choosing-a-desk-lamp', '/'] },
  { host: 'homeofficeweekly.example', perDay: 6.2, bounce: 0.34, conv: 0.051, links: ['https://homeofficeweekly.example/best-desk-lamps-2026', 'https://homeofficeweekly.example/reviews/aurora-lamp'], landings: ['/products/aurora-lamp', '/pricing'] },
  { host: 'pinterest.com', perDay: 4.1, bounce: 0.71, conv: 0.008, links: [], landings: ['/products/nimbus-chair', '/products/aurora-lamp'] },
  { host: 'github.com', perDay: 2.6, bounce: 0.29, conv: 0.004, links: ['https://github.com/acme/storefront-sdk', 'https://github.com/acme/storefront-sdk/blob/main/README.md'], landings: ['/docs/getting-started', '/'] },
  { host: 'l.facebook.com', perDay: 2.2, bounce: 0.66, conv: 0.015, links: [], landings: ['/blog/launch-week', '/'] },
  { host: 'news.ycombinator.com', perDay: 1.7, bounce: 0.49, conv: 0.003, links: ['https://news.ycombinator.com/item'], landings: ['/blog/launch-week'], since: 6 },
  { host: 'designdesk.example', perDay: 0.9, bounce: 0.4, conv: 0.03, links: ['https://designdesk.example/guides/lighting-a-small-office'], landings: ['/blog/choosing-a-desk-lamp', '/products'] },
  { host: 'com.slack', perDay: 0.6, bounce: 0.3, conv: 0.02, links: [], landings: ['/docs/getting-started'] },
];

function referrers(from: number, to: number, goal: Goal | null): SearchReferrers {
  const now = Date.now();
  const start = Math.max(from, now - 89 * DAY);
  const prevFrom = start - (to - start);
  const hasPrev = prevFrom >= now - 89 * DAY;
  const sites = REFERRERS.map((r, i) => {
    const first = r.since ? Math.max(start, now - r.since * DAY) : start;
    const days = Math.max(0, (to - first) / DAY);
    const visits = Math.round(days * r.perDay * (0.9 + 0.2 * rnd(i, 4)));
    const split = (paths: string[]) => {
      const w = paths.map((_, j) => 1 / (j + 1.4)), sum = w.reduce((a, x) => a + x, 0);
      return paths.map((_, j) => Math.max(1, Math.round((visits * w[j]) / sum)));
    };
    const lv = split(r.landings), kv = split(r.links).map((v) => Math.round(v * 0.8));
    return {
      host: r.host, visits, bounces: Math.round(visits * r.bounce), conversions: goal ? Math.round(visits * r.conv) : null,
      links: r.links.map((url, j) => ({ url, visits: kv[j] })), landings: r.landings.map((path, j) => ({ path, visits: lv[j] })),
      firstSeen: new Date(first + rnd(i, 5) * 6 * 3600e3).toISOString(), lastSeen: new Date(to - (1 + rnd(i, 6) * 30) * 3600e3).toISOString(),
      // a site that started linking during the range had no visits before
      previous: !hasPrev ? null : r.since && now - r.since * DAY > start ? { visits: 0, bounces: 0, conversions: goal ? 0 : null }
        : { visits: was(visits, i, 21), bounces: was(Math.round(visits * r.bounce), i, 22), conversions: goal ? was(Math.round(visits * r.conv), i, 23) : null },
    };
  }).filter((s) => s.visits > 0).sort((a, b) => b.visits - a.visits);
  return {
    from: new Date(start).toISOString(), to: new Date(to).toISOString(), rawFrom: start > from ? new Date(start).toISOString() : null,
    previousFrom: hasPrev ? new Date(prevFrom).toISOString() : null,
    goal: goal ? { id: goal.id, name: goal.name } : null, sites, otherSites: sites.length ? 23 : 0,
  };
}

/** /api/projects/{pid}/search[/…] */
export function searchApi(method: string, pid: string, what: string | undefined, url: URL, body: unknown, email: string, owner: boolean, admin: boolean, goals: Goal[]): unknown {
  const s = load(email);
  const setup = (): SearchSetup => ({ googleApp: !!s.app, canManage: owner, admin, connection: s.conns[pid] ?? null });
  const conn = s.conns[pid];
  const needOwner = () => { if (!owner) throw new SearchMockError(403, 'Only project owners can do that'); };
  if (!what && method === 'GET') return setup();
  if (what === 'report') {
    if (!conn?.siteUrl) throw new SearchMockError(409, 'Search Console isn’t connected');
    const now = Date.now();
    const from = Date.parse(url.searchParams.get('from') ?? '') || now - 28 * DAY, to = Date.parse(url.searchParams.get('to') ?? '') || now;
    const g = url.searchParams.get('goal');
    const goal = g === 'none' ? null : goals.find((x) => x.id === g) ?? goals[0] ?? null;
    return report(conn, from, to, goal);
  }
  if (what === 'referrers') {
    const now = Date.now();
    const from = Date.parse(url.searchParams.get('from') ?? '') || now - 28 * DAY, to = Date.parse(url.searchParams.get('to') ?? '') || now;
    const g = url.searchParams.get('goal');
    return referrers(from, to, g === 'none' ? null : goals.find((x) => x.id === g) ?? goals[0] ?? null);
  }
  if (what === 'queries') {
    const now = Date.now();
    const r = report(conn!, Date.parse(url.searchParams.get('from') ?? '') || now - 28 * DAY, Date.parse(url.searchParams.get('to') ?? '') || now, null);
    const path = url.searchParams.get('path');
    return r.queries.filter((q) => q.path === path).map((q) => ({ ...q, paths: 1 }));
  }
  if (what === 'sync' && method === 'POST') {
    if (!conn) throw new SearchMockError(409, 'Search Console isn’t connected');
    conn.lastSyncAt = new Date().toISOString(); conn.error = null; save(s); return setup();
  }
  needOwner();
  if (what === 'sites') return SITES;
  if (what === 'install-url') {
    if (!s.app) throw new SearchMockError(409, 'This WGO has no Google app yet');
    // pretend Google said yes: back on the Search page, connected
    s.conns[pid] = { auth: 'oauth', account: email, siteUrl: null, connectedBy: email, connectedAt: new Date().toISOString(), searchThrough: null, storedFrom: null, lastSyncAt: null, error: null };
    save(s);
    return { url: `${location.pathname}${location.search}#/p/${pid}/search?google=connected` };
  }
  if (what === 'service-account' && method === 'POST') {
    let key: { type?: string; client_email?: string; private_key?: string };
    try { key = JSON.parse(String((body as { key?: string })?.key ?? '')); } catch { throw new SearchMockError(400, 'That isn’t JSON. Paste the whole key file you downloaded for the service account'); }
    if (key.type !== 'service_account' || !key.client_email || !key.private_key) throw new SearchMockError(400, 'That isn’t a service account key. In Google Cloud, open the service account, then Keys → Add key → JSON');
    s.conns[pid] = { auth: 'service_account', account: key.client_email, siteUrl: conn?.siteUrl ?? null, connectedBy: email, connectedAt: new Date().toISOString(), searchThrough: conn?.searchThrough ?? null, storedFrom: conn?.storedFrom ?? null, lastSyncAt: null, error: null };
    save(s); return setup();
  }
  if (!what && method === 'PATCH') {
    const siteUrl = String((body as { siteUrl?: string })?.siteUrl ?? '');
    if (!conn) throw new SearchMockError(409, 'Search Console isn’t connected');
    if (!SITES.some((x) => x.siteUrl === siteUrl)) throw new SearchMockError(400, `${conn.account} can’t read that property in Search Console`);
    const now = Date.now();
    Object.assign(conn, { siteUrl, searchThrough: iso(now - 2 * DAY), storedFrom: iso(now - 4 * DAY), lastSyncAt: new Date().toISOString(), error: null });
    save(s); return setup();
  }
  if (!what && method === 'DELETE') { delete s.conns[pid]; save(s); return { ok: true }; }
  throw new SearchMockError(405, 'Method not allowed');
}

/** /api/install/google (admins) */
export function googleAppApi(method: string, body: unknown, admin: boolean): GoogleAppSettings {
  if (!admin) throw new SearchMockError(403, 'Only admins can do that');
  const s = load('demo@wgo.dev');
  if (method === 'PATCH') {
    const b = (body ?? {}) as { clientId?: string; clientSecret?: string };
    const clientId = (b.clientId ?? '').trim();
    if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new SearchMockError(400, 'That doesn’t look like a Google OAuth client ID (it ends in .apps.googleusercontent.com)');
    if (!s.app && !(b.clientSecret ?? '').trim()) throw new SearchMockError(400, 'Paste the OAuth client’s secret too');
    s.app = { clientId }; save(s);
  }
  if (method === 'DELETE') { s.app = null; save(s); }
  return { clientId: s.app?.clientId ?? null, secretSet: !!s.app, redirectUrl: 'https://api.wgo.example/google/callback' };
}
