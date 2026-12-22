/**
 * Google Search Console: syncing (against a stand-in for Google's API) and the report that lines Search Console up
 * with the sessions Google Search sent, against real SQL. Uses its own schema so it can run alongside the other *.pg tests.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/searchConsole.pg.test.ts
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Filter } from '../src/contract';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'search_console_test';

d('Google Search Console (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { writeRows } = await import('../src/lib/store/write');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { normalizeBatch } = await import('../src/lib/events');
  const P = await import('../src/lib/projects');
  const G = await import('../src/lib/goals');
  const GSC = await import('../src/lib/searchConsole');
  const { SEARCH_HISTORY_DAYS } = await import('../src/contract');

  const owner = 'owner@test.dev';
  const now = Date.now();
  const today = GSC.ptDay(now);
  const range = { from: new Date(now - 3 * 86400_000).toISOString(), to: new Date(now + 60_000).toISOString() };
  const chrome = 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36';
  const googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  const checkout: Filter[] = [{ field: 'type', op: 'eq', value: 'custom' }, { field: 'name', op: 'eq', value: 'checkout' }];
  let pid = '';

  // ---- a stand-in for Google: tokens, the property list and search analytics for any day
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { type: 'service_account', client_email: 'wgo@proj.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const requests: Array<{ dimensions: string[]; startDate: string }> = [];
  let revoked = false;
  let pricingClicks = 6;
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const u = String(input);
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u === 'https://oauth2.googleapis.com/token') return revoked ? reply({ error: 'invalid_grant' }, 400) : reply({ access_token: 'tok', expires_in: 3600 });
    if (u.endsWith('/webmasters/v3/sites')) return reply({ siteEntry: [{ siteUrl: 'https://shop.test/', permissionLevel: 'siteOwner' }, { siteUrl: 'sc-domain:other.test', permissionLevel: 'siteFullUser' }, { siteUrl: 'https://x.test/', permissionLevel: 'siteUnverifiedUser' }] });
    const m = /\/sites\/([^/]+)\/searchAnalytics\/query$/.exec(u);
    if (m) {
      const body = JSON.parse(String(init?.body)) as { dimensions: string[]; startDate: string; endDate: string; dataState: string };
      requests.push({ dimensions: body.dimensions, startDate: body.startDate });
      expect(body.startDate).toBe(body.endDate);
      expect(body.dataState).toBe('all');
      const site = decodeURIComponent(m[1]);
      const host = site === 'https://shop.test/' ? 'https://shop.test' : 'https://other.test';
      const dim = body.dimensions.join(',');
      if (dim === 'date') return reply({ rows: [{ keys: [body.startDate], clicks: pricingClicks + 4, impressions: 200, ctr: 0.05, position: 4 }] });
      if (dim === 'page') return reply({ rows: [
        // the same page twice (query string, text fragment): folded into one path
        { keys: [`${host}/pricing?utm=x`], clicks: pricingClicks - 2, impressions: 60, ctr: 0, position: 3 },
        { keys: [`${host}/pricing#:~:text=Free`], clicks: 2, impressions: 40, ctr: 0, position: 8 },
        { keys: [`${host}/blog`], clicks: 4, impressions: 100, ctr: 0.04, position: 6 },
      ] });
      if (dim === 'query,page') return reply({ rows: [
        { keys: ['shop pricing', `${host}/pricing`], clicks: 4, impressions: 50, ctr: 0, position: 2 },
        { keys: ['shop pricing', `${host}/blog`], clicks: 2, impressions: 50, ctr: 0, position: 9 },
        { keys: ['how to shop', `${host}/blog`], clicks: 1, impressions: 30, ctr: 0, position: 7 },
      ] });
    }
    throw new Error(`unexpected fetch ${u}`);
  });

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    vi.stubGlobal('fetch', fetchMock);
    pid = (await P.createProject(owner, 'Shop')).id;
    await G.createGoal(pid, owner, { name: 'Checkout', filters: checkout });

    let n = 0;
    const ev = (s: string, t: string, path: string, extra: object = {}, at = now - 600_000) =>
      ({ id: randomUUID(), t, ts: at + (n++) * 1000, s, url: `https://shop.test${path}`, path, d: {}, ...extra });
    const batch = (a: string, ua: string, e: unknown[]) => normalizeBatch(pid, { k: 'k', a, sentAt: now, ctx: { ua }, e } as never, now);
    const google = { ref: 'https://www.google.com/' };
    await writeRows('events', [
      // an old visit, so raw events reach back before the range
      ...batch('anon-0', chrome, [ev('old', 'pageview', '/', {}, now - 5 * 86400_000)]),
      // from Google Search, landing on /pricing: one converts, one bounces, one hits an error, one clicks around
      ...batch('anon-1', chrome, [ev('g1', 'pageview', '/pricing', google), ev('g1', 'pageview', '/checkout'), ev('g1', 'custom', '/checkout', { d: { name: 'checkout' } })]),
      ...batch('anon-2', chrome, [ev('g2', 'pageview', '/pricing', google)]),
      ...batch('anon-3', chrome, [ev('g3', 'pageview', '/pricing', { ref: 'https://www.google.de/' }), ev('g3', 'error', '/pricing', { d: { msg: 'boom' } })]),
      ...batch('anon-4', chrome, [ev('g4', 'pageview', '/pricing', google), ev('g4', 'click', '/pricing', { d: { sel: 'a.more', tag: 'a' } })]),
      // from Google Search to a page Search Console has no clicks for
      ...batch('anon-5', chrome, [ev('g5', 'pageview', '/about', google)]),
      // not organic Google: an ad click, a direct visit, another search engine, a crawler
      ...batch('anon-6', chrome, [ev('ad', 'pageview', '/pricing', { ...google, url: 'https://shop.test/pricing?gclid=abc' })]),
      ...batch('anon-7', chrome, [ev('direct', 'pageview', '/pricing')]),
      ...batch('anon-8', chrome, [ev('bing', 'pageview', '/pricing', { ref: 'https://www.bing.com/' })]),
      ...batch('anon-9', googlebot, [ev('bot', 'pageview', '/pricing', google)]),
      // from other sites: a blog page that converts (www. and the query string dropped), the same blog sending only its name
      ...batch('anon-10', chrome, [ev('blog1', 'pageview', '/pricing', { ref: 'https://www.homeoffice.test/best-lamps?ref=x#top' }), ev('blog1', 'pageview', '/checkout'), ev('blog1', 'custom', '/checkout', { d: { name: 'checkout' } })]),
      ...batch('anon-11', chrome, [ev('blog2', 'pageview', '/', { ref: 'https://homeoffice.test/' })]),
      // not linking sites: an AI assistant, the site's own www. host, a paid campaign, a crawler
      ...batch('anon-12', chrome, [ev('ai', 'pageview', '/', { ref: 'https://chatgpt.com/' })]),
      ...batch('anon-13', chrome, [ev('www', 'pageview', '/', { ref: 'https://www.shop.test/blog' })]),
      ...batch('anon-14', chrome, [ev('paid', 'pageview', '/pricing', { ref: 'https://news.test/', url: 'https://shop.test/pricing?utm_source=news&utm_medium=cpc' })]),
      ...batch('anon-15', googlebot, [ev('bot2', 'pageview', '/', { ref: 'https://homeoffice.test/' })]),
      // four days ago, before the range: what the trends compare with
      ...batch('anon-16', chrome, [ev('g-before', 'pageview', '/pricing', google, now - 4 * 86400_000)]),
      ...batch('anon-17', chrome, [ev('blog-before', 'pageview', '/pricing', { ref: 'https://homeoffice.test/' }, now - 4 * 86400_000)]),
    ]);
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await closeDb();
  });

  const project = () => P.getProject(owner, pid);

  it('connects with a service account key and lists the properties it can read', async () => {
    expect((await GSC.setup(await project(), owner)).connection).toBeNull();
    await expect(GSC.connectServiceAccount(await project(), owner, '{"type":"authorized_user"}')).rejects.toMatchObject({ status: 400 });
    const s = await GSC.connectServiceAccount(await project(), owner, JSON.stringify(key));
    expect(s.connection).toMatchObject({ auth: 'service_account', account: key.client_email, siteUrl: null, error: null });
    expect(s.canManage).toBe(true);
    // the key never comes back
    expect(JSON.stringify(s)).not.toContain('PRIVATE KEY');
    expect((await GSC.sites(pid)).map((x) => x.siteUrl)).toEqual(['https://shop.test/', 'sc-domain:other.test']);
    await expect(GSC.pickSite(await project(), owner, { siteUrl: 'https://x.test/' })).rejects.toMatchObject({ status: 400 });
  });

  it('picks a property and fetches the last days at once', async () => {
    const s = await GSC.pickSite(await project(), owner, { siteUrl: 'https://shop.test/' });
    expect(s.connection).toMatchObject({ siteUrl: 'https://shop.test/', searchThrough: today, error: null });
    const days = await query<{ day: string }>('SELECT day::text AS day FROM search_days WHERE project_id = $1 ORDER BY day', [pid]);
    expect(days.map((x) => x.day)).toEqual([4, 3, 2, 1, 0].map((n) => GSC.addDays(today, -n)));
    const pages = await query<{ path: string; clicks: number; position: number }>('SELECT path, clicks, position FROM search_pages WHERE project_id = $1 AND day = $2 ORDER BY path', [pid, today]);
    // /pricing?… and /pricing#:~:text… are one page; position weighted by impressions: (3×60 + 8×40) / 100
    expect(pages).toEqual([{ path: '/blog', clicks: 4, position: 6 }, { path: '/pricing', clicks: 6, position: 5 }]);
  });

  it('lines Search Console up with the sessions Google Search sent', async () => {
    const r = await GSC.report(pid, range);
    expect(r).toMatchObject({ to: today, searchThrough: today, goal: { name: 'Checkout' } });
    expect(r.compareTo).toBe(today);
    const pricing = r.pages.find((x) => x.path === '/pricing')!;
    // g1-g4 landed from Google Search (google.com or google.de); not the ad click, direct, Bing or the crawler.
    // Bounces: one page and no clicks (g2, and g3, which only hit an error)
    expect(pricing).toMatchObject({ visits: 4, bounces: 2, conversions: 1, errorSessions: 1 });
    expect(pricing.clicks).toBe(6 * r.series.filter((x) => x.hasSearch && x.day >= r.compareFrom!).length);
    // a page Google sent visitors to without clicks in Search Console
    expect(r.pages.find((x) => x.path === '/about')).toMatchObject({ clicks: 0, visits: 1 });
    expect(r.totals).toMatchObject({ visits: 5, bounces: 3, conversions: 1, errorSessions: 1 });
    expect(r.series.find((x) => x.day === today)).toMatchObject({ clicks: 10, impressions: 200, visits: 5, hasSearch: true });

    // queries: the page they land on most, and conversions estimated from that page's rate (1 of 4 on /pricing, 0 on /blog)
    const q = r.queries.find((x) => x.query === 'shop pricing')!;
    expect(q).toMatchObject({ path: '/pricing', paths: 2 });
    expect(q.estConversions).toBeCloseTo(q.clicks * (4 / 6) * 0.25);
    expect(r.queries.map((x) => x.query)).toEqual(['shop pricing', 'how to shop']);

    const none = await GSC.report(pid, { ...range, goal: 'none' });
    expect(none.goal).toBeNull();
    expect(none.pages[0].conversions).toBeNull();
    expect(none.queries[0].estConversions).toBeNull();

    const onPage = await GSC.pageQueries(pid, { ...range, path: '/blog' });
    expect(onPage.map((x) => x.query)).toEqual(['shop pricing', 'how to shop']);

    // trends: the 4 days before have one Search Console day (today - 4), but raw events don't cover all of them
    expect(r.previousVisits).toBeNull();
    expect(pricing.previousVisits).toBeNull();
    expect(pricing.previous).toMatchObject({ clicks: 6, impressions: 100 });
    expect(q.previous).toMatchObject({ clicks: 6, estConversions: null }); // no rates from those days
    expect(onPage[0].previous).toMatchObject({ clicks: 2, estConversions: null });
  });

  it('compares each page and query with the same number of days before', async () => {
    // one day (today - 3), against the day before, which raw events cover
    const day = { from: new Date(GSC.ptMidnight(GSC.addDays(today, -3))).toISOString(), to: new Date(GSC.ptMidnight(GSC.addDays(today, -2))).toISOString() };
    const r = await GSC.report(pid, day);
    expect(r).toMatchObject({ from: GSC.addDays(today, -3), to: GSC.addDays(today, -3), compareFrom: GSC.addDays(today, -3) });
    expect(r.totals).toMatchObject({ visits: 0 });
    // g-before landed on /pricing and left
    expect(r.previousVisits).toEqual({ visits: 1, bounces: 1, conversions: 0, errorSessions: 0 });
    const pricing = r.pages.find((x) => x.path === '/pricing')!;
    expect(pricing.previousVisits).toEqual({ visits: 1, bounces: 1, conversions: 0, errorSessions: 0 });
    expect(pricing.previous).toMatchObject({ clicks: pricing.clicks, impressions: pricing.impressions, position: pricing.position });
    expect(r.pages.find((x) => x.path === '/blog')!.previousVisits).toEqual({ visits: 0, bounces: 0, conversions: 0, errorSessions: 0 });
    // the queries: Search Console's numbers the day before, and conversions estimated from that day's rates (none)
    const q = r.queries.find((x) => x.query === 'shop pricing')!;
    expect(q.previous).toMatchObject({ clicks: q.clicks, impressions: q.impressions, estConversions: 0 });

    // before Search Console's first day: nothing to compare with
    const first = { from: new Date(GSC.ptMidnight(GSC.addDays(today, -4))).toISOString(), to: new Date(GSC.ptMidnight(GSC.addDays(today, -3))).toISOString() };
    const early = await GSC.report(pid, first);
    expect(early.previous).toBeNull();
    expect(early.pages.find((x) => x.path === '/pricing')!.previous).toBeNull();
    expect(early.queries[0].previous).toBeNull();
  });

  it('lists the sites visitors followed a link from', async () => {
    const { referrers } = await import('../src/lib/referringSites');
    const r = await referrers(pid, range);
    expect(r.goal).toMatchObject({ name: 'Checkout' });
    // Google, Bing, chatgpt.com, www.shop.test, the paid campaign and the crawlers are left out
    expect(r.sites.map((x) => x.host)).toEqual(['homeoffice.test']);
    expect(r.sites[0]).toMatchObject({
      visits: 2, bounces: 1, conversions: 1,
      links: [{ url: 'https://www.homeoffice.test/best-lamps', visits: 1 }],
      landings: [{ path: '/', visits: 1 }, { path: '/pricing', visits: 1 }],
    });
    expect(Date.parse(r.sites[0].firstSeen)).toBeLessThanOrEqual(Date.parse(r.sites[0].lastSeen));
    expect(r.otherSites).toBe(0);
    expect((await referrers(pid, { ...range, goal: 'none' })).sites[0].conversions).toBeNull();
    // the 3 days before reach back past the raw events: no trend
    expect(r.previousFrom).toBeNull();
    expect(r.sites[0].previous).toBeNull();
    // the last 2 days, against the 2 before: blog-before
    const two = await referrers(pid, { from: new Date(now - 2 * 86400_000).toISOString(), to: range.to });
    expect(two.previousFrom).not.toBeNull();
    expect(two.sites[0]).toMatchObject({ host: 'homeoffice.test', visits: 2, previous: { visits: 1, bounces: 1, conversions: 0 } });
  });

  it('replaces revised days and fetches history newest first', async () => {
    pricingClicks = 9;
    requests.length = 0;
    await GSC.syncProject(pid, Date.now() + 60_000, { force: true });
    const [t] = await query<{ clicks: number }>('SELECT clicks FROM search_pages WHERE project_id = $1 AND day = $2 AND path = $3', [pid, today, '/pricing']);
    expect(t.clicks).toBe(9);
    // history: the day before the oldest stored first
    expect(requests.at(-1)!.startDate < GSC.addDays(today, -4)).toBe(true);
    const [c] = await query<{ stored_from: string }>('SELECT stored_from::text AS stored_from FROM search_console WHERE project_id = $1', [pid]);
    expect(c.stored_from).toBe(GSC.addDays(today, -(SEARCH_HISTORY_DAYS - 1)));
    // nothing due: the maintenance step leaves it alone
    requests.length = 0;
    expect(await GSC.runSearchSync(Date.now() + 60_000)).toMatchObject({ projects: 0 });
    expect(requests).toHaveLength(0);
  }, 60_000);

  it('keeps a revoked credential’s error and waits for the next refresh', async () => {
    revoked = true;
    const { forgetToken } = await import('../src/lib/google');
    forgetToken(pid);
    const s = await GSC.syncNow(await project(), owner);
    expect(s.connection?.error).toMatch(/Google doesn’t accept the service account key/);
    revoked = false;
    expect(await GSC.runSearchSync(Date.now() + 60_000)).toMatchObject({ projects: 0 });
    // connecting again clears it
    const again = await GSC.connectServiceAccount(await project(), owner, JSON.stringify(key));
    expect(again.connection).toMatchObject({ siteUrl: 'https://shop.test/', error: null });
  });

  it('deletes the stored numbers when another property is picked, and on disconnect', async () => {
    await GSC.pickSite(await project(), owner, { siteUrl: 'sc-domain:other.test' });
    const [n] = await query<{ n: string }>('SELECT count(*) AS n FROM search_days WHERE project_id = $1', [pid]);
    expect(Number(n.n)).toBe(5); // only the new property's last days
    await GSC.disconnect(pid);
    expect((await GSC.setup(await project(), owner)).connection).toBeNull();
    await GSC.runSearchSync(Date.now() + 60_000);
    for (const t of ['search_days', 'search_pages', 'search_queries']) {
      const [c] = await query<{ n: string }>(`SELECT count(*) AS n FROM ${t} WHERE project_id = $1`, [pid]);
      expect(Number(c.n)).toBe(0);
    }
    expect(await query(`SELECT 1 FROM job_state WHERE name LIKE 'search-purge:%'`)).toHaveLength(0);
  });
});
