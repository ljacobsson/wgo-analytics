/**
 * AI assistant traffic end to end: the ai_source breakdown from raw events and from hourly rollups, the one-time
 * recount of hours rolled up before the dim existed, and the AI segment of a goal's conversion drivers.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSources.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_sources_test';

d('AI assistant traffic (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { writeRows } = await import('../src/lib/store/write');
  const { normalizeBatch } = await import('../src/lib/events');
  const { createProject } = await import('../src/lib/projects');
  const { setJobState } = await import('../src/lib/jobState');
  const { rollupHour, floorHour, runRerolls, HOUR } = await import('../src/lib/rollups');
  const A = await import('../src/lib/analytics');
  const G = await import('../src/lib/goals');
  const { goalFunnel } = await import('../src/lib/funnel');

  const now = Date.now();
  const aiHour = floorHour(now - 3 * HOUR); // complete hours, so long ranges read them from the rollups
  const plainHour = floorHour(now - 4 * HOUR);
  let pid = '';
  const short = () => ({ from: new Date(now - 5 * HOUR).toISOString(), to: new Date(now + 60_000).toISOString() });
  const long = () => ({ from: new Date(now - 5 * 86_400_000).toISOString(), to: new Date(now + 60_000).toISOString() });
  const rolledKeys = async (hour: number) =>
    (await query<{ key: string; sessions: number }>(`SELECT key, sessions FROM rollups WHERE project_id = $1 AND dim = 'ai_source' AND hour = $2 ORDER BY key`, [pid, new Date(hour)]))
      .map((r) => `${r.key}:${r.sessions}`);

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await createProject('owner@test.dev', 'Pingis')).id;

    const ua = 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36';
    const visit = (a: string, s: string, at: number, landing: object, clicked = false) => normalizeBatch(pid, {
      k: 'k', a, sentAt: now, ctx: { ua },
      e: [
        { id: randomUUID(), t: 'pageview', ts: at, s, url: 'https://pingis.net/ranking', path: '/ranking', ...landing },
        ...(clicked ? [{ id: randomUUID(), t: 'click', ts: at + 5000, s, url: 'https://pingis.net/ranking', path: '/ranking', d: { sel: 'a.signup', name: 'signup' } }] : []),
        // an in-app pageview carrying a utm_source doesn't make a visit an AI visit
        { id: randomUUID(), t: 'pageview', ts: at + 10_000, s, url: 'https://pingis.net/players?utm_source=chatgpt.com', path: '/players', ref: 'https://pingis.net/ranking' },
      ],
    } as never, now);
    await writeRows('events', [
      ...visit('v1', 's1', aiHour + 60_000, { ref: 'https://chatgpt.com/' }, true),
      ...visit('v2', 's2', aiHour + 120_000, { url: 'https://pingis.net/ranking?utm_source=chatgpt.com' }),
      ...visit('v3', 's3', aiHour + 180_000, { ref: 'https://www.perplexity.ai/search/x' }, true),
      ...visit('v4', 's4', aiHour + 240_000, { ref: 'https://www.google.com/' }, true),
      ...visit('v5', 's5', aiHour + 300_000, {}),
      ...visit('v6', 's6', plainHour + 60_000, { ref: 'https://www.google.com/' }),
    ]);
  });
  afterAll(async () => {
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  it('breaks visits down by the AI assistant they came from, from raw events', async () => {
    expect(await A.breakdown(pid, { ...short(), dim: 'ai_source' })).toEqual([{ key: 'chatgpt', count: 2 }, { key: 'perplexity', count: 1 }]);
    const fromAi = await A.breakdown(pid, { ...short(), dim: 'ai_source', filters: JSON.stringify([{ field: 'aiSource', op: 'eq', value: 'chatgpt' }]) });
    expect(fromAi).toEqual([{ key: 'chatgpt', count: 2 }]);
  });

  it('rolls the AI source up per hour and reads long ranges from the rollups', async () => {
    await rollupHour(pid, aiHour);
    await rollupHour(pid, plainHour);
    await setJobState('rollup', new Date(aiHour + HOUR));
    expect(await rolledKeys(aiHour)).toEqual(['chatgpt:2', 'perplexity:1']);
    expect(await rolledKeys(plainHour)).toEqual([]); // no key for visits that didn't come from an AI assistant
    expect(await A.breakdown(pid, { ...long(), dim: 'ai_source' })).toEqual([{ key: 'chatgpt', count: 2 }, { key: 'perplexity', count: 1 }]);
  });

  it('recounts once the hours in raw retention that were rolled up before the dim, and only those with AI visits', async () => {
    // rolled up by an older version: no ai_source rows
    await query(`DELETE FROM rollups WHERE project_id = $1 AND dim = 'ai_source'`, [pid]);
    expect(await A.breakdown(pid, { ...long(), dim: 'ai_source' })).toEqual([]);
    expect(await runRerolls(Date.now() + 60_000, aiHour + HOUR)).toMatchObject({ projects: 1, hours: 1 });
    expect(await rolledKeys(aiHour)).toEqual(['chatgpt:2', 'perplexity:1']);
    expect(await query(`SELECT 1 FROM job_state WHERE name LIKE 'reroll-ai:%'`)).toHaveLength(0);
    expect(await runRerolls(Date.now() + 60_000, aiHour + HOUR)).toMatchObject({ projects: 0, hours: 0 }); // only once
  });

  it('splits a goal\'s conversions by AI assistant', async () => {
    const goal = await G.createGoal(pid, 'owner@test.dev', { name: 'Signup click', filters: [{ field: 'trackName', op: 'eq', value: 'signup' }] });
    const f = await goalFunnel(pid, goal.id, short());
    const ai = Object.fromEntries(f.dims.ai.map((r) => [r.key, [r.sessions, r.converted]]));
    expect(ai).toEqual({ chatgpt: [2, 1], perplexity: [1, 1], '(none)': [3, 1] });
  });
});
