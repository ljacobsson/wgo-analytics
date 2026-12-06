/**
 * The AI traffic report (GET /ai-traffic) over fixture visits with known numbers.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiTraffic.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_traffic_test';

d('AI traffic report (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { writeRows } = await import('../src/lib/store/write');
  const { normalizeBatch } = await import('../src/lib/events');
  const { createProject } = await import('../src/lib/projects');
  const G = await import('../src/lib/goals');
  const { aiTraffic, AI_TRAFFIC_LIMITATIONS } = await import('../src/lib/aiTraffic');
  const { READ_ROUTES } = await import('../src/lib/readRoutes');

  const HOUR = 3_600_000;
  const now = Date.now();
  const T = now - 2 * HOUR;
  let pid = '', other = '', goalId = '';
  const short = () => ({ from: new Date(now - 5 * HOUR).toISOString(), to: new Date(now + 60_000).toISOString() });

  type E = { t: string; at: number; path: string; url?: string; ref?: string; d?: object };
  const pv = (at: number, path: string, more: Partial<E> = {}): E => ({ t: 'pageview', at, path, ...more });
  const click = (at: number, path: string): E => ({ t: 'click', at, path, d: { sel: 'a.signup', name: 'signup' } });
  const visit = (project: string, a: string, s: string, events: E[]) => normalizeBatch(project, {
    k: 'k', a, sentAt: now, ctx: { ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36' },
    e: events.map(({ t, at, path, url: u, ref, d: data }) => ({
      id: randomUUID(), t, ts: at, s, path, url: u ?? `https://pingis.net${path}`, ...(ref ? { ref } : {}), ...(data ? { d: data } : {}),
    })),
  } as never, now);

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await createProject('owner@test.dev', 'Pingis')).id;
    other = (await createProject('owner@test.dev', 'Other')).id;
    goalId = (await G.createGoal(pid, 'owner@test.dev', { name: 'Signup click', filters: [{ field: 'trackName', op: 'eq', value: 'signup' }] })).id;
    const own = 'https://pingis.net/ranking';
    await writeRows('events', [
      // ChatGPT by referrer: 2 pageviews and a converting click over 10 s
      ...visit(pid, 'v1', 's1', [pv(T, '/ranking', { ref: 'https://chatgpt.com/' }), click(T + 5000, '/ranking'), pv(T + 10_000, '/players', { ref: own })]),
      // ChatGPT by utm_source: a bounce
      ...visit(pid, 'v2', 's2', [pv(T + 60_000, '/ranking', { url: 'https://pingis.net/ranking?utm_source=chatgpt.com' })]),
      // Perplexity, the same visitor as s1, 2 pageviews over 30 s
      ...visit(pid, 'v1', 's3', [pv(T + 120_000, '/blog', { ref: 'https://www.perplexity.ai/search/x' }), pv(T + 150_000, '/ranking', { ref: 'https://pingis.net/blog' })]),
      // organic Google: a click (converting), so not a bounce
      ...visit(pid, 'v3', 's4', [pv(T + 180_000, '/ranking', { ref: 'https://www.google.com/' }), click(T + 190_000, '/ranking')]),
      // organic Bing: a bounce
      ...visit(pid, 'v4', 's5', [pv(T + 200_000, '/', { ref: 'https://www.bing.com/' })]),
      // a Google ad click: not organic
      ...visit(pid, 'v5', 's6', [pv(T + 210_000, '/', { ref: 'https://www.google.com/', url: 'https://pingis.net/?utm_source=google&utm_medium=cpc' })]),
      // direct
      ...visit(pid, 'v6', 's7', [pv(T + 220_000, '/')]),
      // from Google with ChatGPT's utm_source: an AI visit, not organic search too
      ...visit(pid, 'v7', 's8', [pv(T + 230_000, '/', { ref: 'https://www.google.com/', url: 'https://pingis.net/?utm_source=chatgpt.com' })]),
      // another project's AI visit
      ...visit(other, 'x1', 'x1', [pv(T, '/', { ref: 'https://claude.ai/' })]),
    ]);
  });
  afterAll(async () => {
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  it('counts sessions, engagement, bounces and conversions per AI source, for all AI, organic search and all traffic', async () => {
    const r = await aiTraffic(pid, { ...short(), goalId });
    expect(r.goal).toEqual({ id: goalId, name: 'Signup click' });
    expect(r.rawFrom).toBeNull();
    expect(r.sources).toEqual([
      { key: 'chatgpt', label: 'ChatGPT', sessions: 3, visitors: 3, pageviewsPerSession: 4 / 3, avgDurationMs: 10_000 / 3, bounces: 2, bounceRate: 2 / 3, conversions: 1, conversionRate: 1 / 3 },
      { key: 'perplexity', label: 'Perplexity', sessions: 1, visitors: 1, pageviewsPerSession: 2, avgDurationMs: 30_000, bounces: 0, bounceRate: 0, conversions: 0, conversionRate: 0 },
    ]);
    expect(r.ai).toEqual({ key: 'ai', label: 'All AI assistants', sessions: 4, visitors: 3, pageviewsPerSession: 1.5, avgDurationMs: 10_000, bounces: 2, bounceRate: 0.5, conversions: 1, conversionRate: 0.25 });
    expect(r.organic).toEqual({ key: 'organic', label: 'Organic search', sessions: 2, visitors: 2, pageviewsPerSession: 1, avgDurationMs: 5000, bounces: 1, bounceRate: 0.5, conversions: 1, conversionRate: 0.5 });
    expect(r.all).toEqual({ key: 'all', label: 'All traffic', sessions: 8, visitors: 7, pageviewsPerSession: 10 / 8, avgDurationMs: 50_000 / 8, bounces: 5, bounceRate: 5 / 8, conversions: 2, conversionRate: 2 / 8 });
    expect(r.landingPages).toEqual([
      { path: '/ranking', sessions: 2, bounces: 1, conversions: 1, source: 'chatgpt' },
      { path: '/', sessions: 1, bounces: 1, conversions: 0, source: 'chatgpt' },
      { path: '/blog', sessions: 1, bounces: 0, conversions: 0, source: 'perplexity' },
    ]);
    expect(r.limitations).toEqual(AI_TRAFFIC_LIMITATIONS);
  });

  it('has a series of AI sessions per source over every bucket of the range', async () => {
    const r = await aiTraffic(pid, short());
    expect(r.series.length).toBeGreaterThan(50);
    const total: Record<string, number> = {};
    for (const s of r.series) for (const [k, n] of Object.entries(s.sessions)) total[k] = (total[k] ?? 0) + (n ?? 0);
    expect(total).toEqual({ chatgpt: 3, perplexity: 1 });
    const steps = r.series.slice(1).map((s, i) => Date.parse(s.t) - Date.parse(r.series[i].t));
    expect(new Set(steps)).toEqual(new Set([r.bucketSeconds * 1000]));
  });

  it('has no conversions without a goal, and narrows to the filters', async () => {
    const r = await aiTraffic(pid, short());
    expect(r.goal).toBeNull();
    expect(r.ai.conversions).toBeNull();
    expect(r.ai.conversionRate).toBeNull();
    expect(r.landingPages[0].conversions).toBeNull();
    const fromPerplexity = await aiTraffic(pid, { ...short(), filters: JSON.stringify([{ field: 'aiSource', op: 'eq', value: 'perplexity' }]) });
    expect(fromPerplexity.sources.map((s) => [s.key, s.sessions])).toEqual([['perplexity', 1]]);
    expect(fromPerplexity.all.sessions).toBe(1);
  });

  it('says where raw events start when the range starts earlier', async () => {
    const r = await aiTraffic(pid, { from: new Date(now - 60 * 86_400_000).toISOString(), to: new Date(now + 60_000).toISOString() });
    expect(r.rawFrom).not.toBeNull();
    expect(Date.parse(r.rawFrom!)).toBeGreaterThan(now - 15 * 86_400_000);
    expect(Date.parse(r.series[0].t)).toBeGreaterThanOrEqual(Date.parse(r.rawFrom!) - r.bucketSeconds * 1000);
    expect(r.ai.sessions).toBe(4);
    expect(r.limitations).toHaveLength(AI_TRAFFIC_LIMITATIONS.length + 1);
  });

  it('keeps projects apart, and is a read route (dashboard and kiosks)', async () => {
    const r = await aiTraffic(other, short());
    expect(r.sources.map((s) => [s.key, s.sessions])).toEqual([['claude', 1]]);
    expect(r.all.sessions).toBe(1);
    expect(await READ_ROUTES['ai-traffic'](pid, short(), [])).toMatchObject({ ai: { sessions: 4 } });
  });

  it('rejects another project\'s goal', async () => {
    await expect(aiTraffic(other, { ...short(), goalId })).rejects.toThrow(/Goal not found/);
  });
});
