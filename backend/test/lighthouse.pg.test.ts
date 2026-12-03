/**
 * Lighthouse settings, page selection, runs and results against PostgreSQL, with pageviews and runs in Parquet and a
 * fake auditor (the browser is never started).
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55439/postgres npx vitest run test/lighthouse.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LighthouseFormFactor } from '../src/contract';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'lighthouse_test';

d('Lighthouse (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.STACK_NAME = 'wgo-test';
  delete process.env.LIGHTHOUSE_FUNCTION;

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { writeRows } = await import('../src/lib/store/write');
  const { normalizeBatch } = await import('../src/lib/events');
  const { rawQuery } = await import('../src/lib/store/duck');
  const LH = await import('../src/lib/lighthouse');
  const QRY = await import('../src/lib/query');
  const { NO_METRICS, NO_SCORES } = await import('../src/lib/lighthouse/audit');

  const pid = randomUUID();
  const OWNER = 'owner@shop.test';
  const now = Date.now();
  const win = { from: new Date(now - 86400e3), to: new Date(now + 86400e3) };

  /** A fake auditor: /contact sends signed-out visitors to /login; desktop is faster than mobile. */
  const calls: Array<[string, LighthouseFormFactor]> = [];
  const auditor = async () => ({
    audit: async (u: string, ff: LighthouseFormFactor) => {
      calls.push([u, ff]);
      const path = new URL(u).pathname;
      const perf = ff === 'desktop' ? 95 : path === '/pricing' ? 42 : 70;
      return {
        finalUrl: path === '/contact' ? 'https://shop.test/login?next=/contact' : u,
        scores: { performance: perf, accessibility: 88, bestPractices: 100, seo: 91 },
        metrics: { lcp: 3100, fcp: 1200, cls: 0.02, tbt: 250, si: 2900, ttfb: 300 },
        audits: [{ id: 'unused-javascript', category: 'performance' as const, title: 'Reduce unused JavaScript', description: 'x', score: 0.5, displayValue: '120 KiB',
          weight: 0, savingsMs: 300, savingsBytes: 123_000, items: [] }],
        error: null,
      };
    },
    close: async () => undefined,
  });

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    await query('INSERT INTO projects (id, name, write_key) VALUES ($1, $2, $3)', [pid, 'Shop', 'wk_lighthousetest001']);
    await query('INSERT INTO project_sites (project_id, origin) VALUES ($1, $2)', [pid, 'https://shop.test']);
    // traffic: /admin/users is the most viewed page but excluded, /logo.png isn't a page
    const views = (path: string, n: number) => normalizeBatch(pid, {
      k: 'k', a: 'anon-' + path, sentAt: now, ctx: { ua: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36', tz: 'UTC', lang: 'en' },
      e: Array.from({ length: n }, (_, i) => ({ id: randomUUID(), t: 'pageview', ts: now - 3600_000 + i, s: `s-${path}-${i}`, url: `https://shop.test${path}`, path })),
    } as never, now);
    await writeRows('events', [...views('/admin/users', 10), ...views('/logo.png', 8), ...views('/pricing', 5), ...views('/', 3), ...views('/contact', 2), ...views('/about', 1)]);
  });

  afterAll(async () => {
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  const paths = async () => (await LH.overview(pid, 'mobile')).pages.map((p) => `${p.source}:${p.path}`);

  it('is off until an owner turns it on', async () => {
    expect(await LH.getSettings(pid)).toMatchObject({ enabled: false, topPages: 5, schedule: 'daily', formFactors: ['mobile'], origin: 'https://shop.test', maxPinned: 10 });
    expect((await LH.overview(pid, 'mobile')).pages).toEqual([]);
    await expect(LH.requestRun(pid, {})).rejects.toThrow('off');
  });

  it('picks the most viewed pages, leaving out excluded paths and files', async () => {
    const s = await LH.saveSettings(pid, OWNER, { enabled: true, topPages: 2, exclude: ['/admin/**'], formFactors: ['mobile', 'desktop'] });
    expect(s).toMatchObject({ enabled: true, topPages: 2, updatedBy: OWNER });
    expect(await paths()).toEqual(['top:/pricing', 'top:/']);
    const [pricing] = (await LH.overview(pid, 'mobile')).pages;
    expect(pricing).toMatchObject({ url: 'https://shop.test/pricing', views: 5, pending: false, results: [] });
  });

  it('pins URLs (public, unique, at most 10); a pin replaces the same top page', async () => {
    await expect(LH.addPin(pid, OWNER, { url: 'http://localhost:3000/' })).rejects.toThrow();
    const pin = await LH.addPin(pid, OWNER, { url: 'https://shop.test/#top' });
    expect(pin).toMatchObject({ url: 'https://shop.test/', path: '/', source: 'pinned', pending: true });
    await expect(LH.addPin(pid, OWNER, { url: 'https://shop.test/' })).rejects.toThrow('already pinned');
    expect(await paths()).toEqual(['pinned:/', 'top:/pricing']);
    await LH.refreshTargets(pid);
    expect(await paths()).toEqual(['pinned:/', 'top:/pricing', 'top:/contact']);
    await expect(LH.deletePin(pid, (await LH.overview(pid, 'mobile')).pages[1].id)).rejects.toThrow('exclude pattern');
  });

  it('audits due pages on each device, asked-for ones first; a top page that redirects is skipped from then on', async () => {
    expect((await LH.duePages(now)).map((p) => p.path)).toEqual(['/', '/pricing', '/contact']);
    const r = await LH.runDue(Date.now() + 60_000, auditor, now);
    expect(r).toEqual({ audited: 3, failed: 0 });
    // /contact stops after its first device: it ended up on /login
    expect(calls).toEqual([
      ['https://shop.test/', 'mobile'], ['https://shop.test/', 'desktop'], ['https://shop.test/pricing', 'mobile'], ['https://shop.test/pricing', 'desktop'],
      ['https://shop.test/contact', 'mobile'],
    ]);
    const o = await LH.overview(pid, 'mobile');
    const contact = o.pages.find((p) => p.path === '/contact')!;
    expect(contact).toMatchObject({ redirectTo: 'https://shop.test/login?next=/contact', results: [], pending: false });
    const pricing = o.pages.find((p) => p.path === '/pricing')!;
    expect(pricing.results.map((x) => [x.formFactor, x.scores.performance])).toEqual([['mobile', 42], ['desktop', 95]]);
    expect(pricing.trend).toHaveLength(30);
    expect(pricing.trend[29]).toBe(42);
    expect((await LH.overview(pid, 'desktop')).pages.find((p) => p.path === '/pricing')!.trend[29]).toBe(95);
    expect(o.nextRunAt).not.toBeNull();
    // nothing due until tomorrow
    expect(await LH.duePages(now + 3600e3)).toEqual([]);
    expect((await LH.duePages(now + 86400e3)).map((p) => p.path).sort()).toEqual(['/', '/pricing']);
    // picked again: /contact stays out, the next page takes its place
    await LH.refreshTargets(pid);
    expect(await paths()).toEqual(['pinned:/', 'top:/pricing', 'top:/about', 'top:/contact']);
  });

  it('keeps every run in the raw table, the latest report per device, and the history per page', async () => {
    const rows = await rawQuery<{ n: number }>(pid, win, 'SELECT count(*)::int AS n FROM lighthouse');
    expect(rows[0].n).toBe(4);
    const pricing = (await LH.overview(pid, 'mobile')).pages.find((p) => p.path === '/pricing')!;
    const detail = await LH.pageDetail(pid, pricing.id, { formFactor: 'mobile' });
    expect(detail.report).toMatchObject({ formFactor: 'mobile', scores: { performance: 42 }, audits: [{ id: 'unused-javascript', savingsBytes: 123_000 }] });
    expect(detail.history).toHaveLength(1);
    expect(detail.history[0]).toMatchObject({ scores: { performance: 42, accessibility: 88, bestPractices: 100, seo: 91 }, metrics: { lcp: 3100, cls: 0.02 }, error: null });
    await expect(LH.pageDetail(pid, pricing.id, { formFactor: 'tablet' })).rejects.toThrow('mobile or desktop');
    const latest = await LH.latestReports(pid, 'mobile');
    expect(latest.map((x) => x.path).sort()).toEqual(['/', '/pricing']);
  });

  it('serves the runs to query_measures', async () => {
    const q = JSON.stringify({ shape: 'top', groupBy: 'path', measures: [{ source: 'lighthouse', agg: 'avg', filters: [{ field: 'formFactor', op: 'eq', value: 'mobile' }] }] });
    const res = await QRY.query(pid, { q, from: win.from.toISOString(), to: win.to.toISOString() });
    expect(res.measures[0].groups).toEqual([{ key: '/', value: 70 }, { key: '/pricing', value: 42 }]);
    const lcp = await QRY.query(pid, { q: JSON.stringify({ shape: 'total', measures: [{ source: 'lighthouse', agg: 'p75', field: 'lcp' }] }), from: win.from.toISOString(), to: win.to.toISOString() });
    expect(lcp.measures[0].total).toBe(3100);
  });

  it('queues Run now once per page within the cooldown, never redirected pages', async () => {
    expect(await LH.requestRun(pid, {}, now + 60_000)).toEqual({ queued: 1 }); // /about only: the rest ran a minute ago
    expect(await LH.requestRun(pid, {}, now + 120_000)).toEqual({ queued: 0 });
    expect(await LH.requestRun(pid, {}, now + 10 * 60_000)).toEqual({ queued: 2 });
    const o = await LH.overview(pid, 'mobile', now + 10 * 60_000);
    expect(o.pages.filter((p) => p.pending).map((p) => p.path).sort()).toEqual(['/', '/about', '/pricing']);
    await expect(LH.requestRun(pid, { pageId: randomUUID() })).rejects.toThrow('not found');
  });

  it('records a run that died with its Lambda as failed instead of trying it again', async () => {
    const [about] = await query<{ id: string }>("SELECT id FROM lighthouse_pages WHERE project_id = $1 AND path = '/about'", [pid]);
    await query('UPDATE lighthouse_pages SET started_at = $3, requested_at = NULL WHERE project_id = $1 AND id = $2', [pid, about.id, new Date(now - 30 * 60_000)]);
    calls.length = 0;
    await LH.runDue(Date.now() - 1, auditor, now); // past the deadline: only the bookkeeping
    expect(calls).toEqual([]);
    const detail = await LH.pageDetail(pid, about.id, { formFactor: 'desktop' });
    expect(detail.report).toMatchObject({ scores: NO_SCORES, metrics: NO_METRICS });
    expect(detail.report!.error).toContain('didn’t finish');
    expect(detail.page.pending).toBe(false);
  });

  it('removes pinned pages with their reports, and everything when the project is deleted', async () => {
    const pin = (await LH.overview(pid, 'mobile')).pages.find((p) => p.source === 'pinned')!;
    await LH.deletePin(pid, pin.id);
    expect(await query('SELECT 1 FROM lighthouse_reports WHERE project_id = $1 AND page_id = $2', [pid, pin.id])).toEqual([]);
    const { PROJECT_CONFIG_TABLES } = await import('../src/lib/projects');
    expect(PROJECT_CONFIG_TABLES).toEqual(expect.arrayContaining(['lighthouse_settings', 'lighthouse_pages', 'lighthouse_reports']));
  });

  it('turning it off stops the audits and keeps the pages', async () => {
    await LH.saveSettings(pid, OWNER, { enabled: false });
    expect(await LH.duePages(now + 7 * 86400e3)).toEqual([]);
    expect((await LH.overview(pid, 'mobile')).pages.length).toBeGreaterThan(0);
    expect((await LH.overview(pid, 'mobile')).nextRunAt).toBeNull();
  });
});
