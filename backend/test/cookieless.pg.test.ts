/**
 * Cookieless visits against real SQL. Uses its own schema so it can run alongside the other *.pg tests.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/cookieless.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WireBatch } from '../src/lib/events';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'cookieless_test';

d('cookieless visits (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { normalizeBatch } = await import('../src/lib/events');
  const C = await import('../src/lib/cookieless');
  const R = await import('../src/lib/recordings');

  const pid = randomUUID();
  const T0 = Date.now();
  const ctx = { sdk: 'wgo-js/0.1.0', ua: 'Mozilla/5.0 Chrome/131', lang: 'en-GB', sw: 1920, sh: 1080, tz: 'Europe/Stockholm', ck: true };
  const geo = { country: 'SE', region: null, city: 'Lidingö', lat: 59.4, lon: 18.1 };

  /** one page load: a pageview (and whatever else) under fresh ids, like a cookieless SDK sends it */
  const pageLoad = (path: string, ref?: string, extra: Partial<WireBatch> = {}) => {
    const a = randomUUID(), s = randomUUID();
    const batch: WireBatch = {
      k: 'wk', a, sentAt: T0, ctx, ...extra,
      e: [{ id: randomUUID(), t: 'pageview', ts: T0, s, url: `https://shop.test${path}`, path, ref: ref && `https://shop.test${ref}` }],
    };
    return { a, s, batch };
  };
  const ids = (b: WireBatch) => normalizeBatch(pid, b, T0).map((r) => [r.anon_id, r.session_id]);

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
  });
  afterAll(async () => {
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  it('joins page loads reached by links into one visit, and starts a new one for anything else', async () => {
    const home = pageLoad('/');
    expect(await C.joinVisits(pid, home.batch, T0, undefined, geo)).toEqual([]);
    expect(ids(home.batch)).toEqual([[home.a, home.s]]);

    const compare = pageLoad('/compare/', '/');
    expect(await C.joinVisits(pid, compare.batch, T0 + 5_000, undefined, geo)).toEqual([{ from: compare.s, to: home.s, anon: home.a }]);
    expect(ids(compare.batch)).toEqual([[home.a, home.s]]);

    // back to the start, by a link from the second page
    const back = pageLoad('/', '/compare/');
    await C.joinVisits(pid, back.batch, T0 + 10_000, undefined, geo);
    expect(ids(back.batch)).toEqual([[home.a, home.s]]);

    // a later batch of a joined page load (a click) and its SQS retry get the same ids
    const click: WireBatch = { k: 'wk', a: compare.a, sentAt: T0, ctx, e: [{ id: randomUUID(), t: 'click', ts: T0, s: compare.s, url: 'https://shop.test/compare/', path: '/compare/', d: { sel: 'a' } }] };
    await C.joinVisits(pid, structuredClone(click), T0 + 12_000, undefined, geo);
    const retry = structuredClone(click);
    await C.joinVisits(pid, retry, T0 + 13_000, undefined, geo);
    expect(ids(retry)).toEqual([[home.a, home.s]]);

    // from a search result: a new visit
    const search = pageLoad('/compare/', undefined, {});
    search.batch.e[0].ref = 'https://www.google.com/';
    await C.joinVisits(pid, search.batch, T0 + 20_000, undefined, geo);
    expect(ids(search.batch)).toEqual([[search.a, search.s]]);
  });

  it('keeps other browsers, other projects and old visits apart', async () => {
    const home = pageLoad('/');
    await C.joinVisits(pid, home.batch, T0 + 100_000, undefined, geo);

    const otherCity = pageLoad('/compare/', '/');
    await C.joinVisits(pid, otherCity.batch, T0 + 101_000, undefined, { ...geo, city: 'Göteborg' });
    expect(ids(otherCity.batch)).toEqual([[otherCity.a, otherCity.s]]);

    const otherProject = pageLoad('/compare/', '/');
    await C.joinVisits(randomUUID(), otherProject.batch, T0 + 102_000, undefined, geo);
    expect(otherProject.batch.e[0].s).toBe(otherProject.s);

    const late = pageLoad('/compare/', '/');
    await C.joinVisits(pid, late.batch, T0 + 100_000 + C.VISIT_MS + 1_000, undefined, geo);
    expect(ids(late.batch)).toEqual([[late.a, late.s]]);
  });

  it('leaves batches of SDKs that store their ids alone', async () => {
    const home = pageLoad('/', undefined, { ctx: { ...ctx, ck: undefined } });
    await C.joinVisits(pid, home.batch, T0 + 200_000, undefined, geo);
    const next = pageLoad('/compare/', '/', { ctx: { ...ctx, ck: undefined } });
    expect(await C.joinVisits(pid, next.batch, T0 + 201_000, undefined, geo)).toEqual([]);
    expect(ids(next.batch)).toEqual([[next.a, next.s]]);
  });

  it('moves the recording slot of a joined page load to its visit', async () => {
    await query(`INSERT INTO recording_settings (project_id, enabled, sample_percent, triggers, mask_text, updated_by, updated_at)
                 VALUES ($1, true, 100, '[]'::jsonb, false, 't', now()) ON CONFLICT DO NOTHING`, [pid]);
    const t = T0 + 300_000;
    const home = pageLoad('/');
    await C.joinVisits(pid, home.batch, t, undefined, geo);
    const second = pageLoad('/compare/', '/');
    // the slot the page load got from POST /replay/start, under its own session id
    await query(`INSERT INTO recordings (project_id, session_id, started_at, anon_id, reason, active) VALUES ($1, $2, $3, $4, 'sample', true)`, [pid, second.s, new Date(t), second.a]);
    second.batch.e.push({ id: randomUUID(), t: 'replay' as never, ts: t, s: second.s, url: 'https://shop.test/compare/', path: '/compare/', d: { p: 'pg', q: 0, dur: 100, r: [[2, 1]] } });

    const moved = await C.joinVisits(pid, second.batch, t + 1_000, undefined, geo);
    await R.moveRecordings(pid, moved, second.batch);
    const recs = await query<{ session_id: string; anon_id: string; active: boolean }>('SELECT session_id, anon_id, active FROM recordings WHERE project_id = $1', [pid]);
    expect(recs).toEqual([{ session_id: home.s, anon_id: home.a, active: true }]);
    expect((await R.replayRows(pid, second.batch, t + 1_000)).map((r) => [r.session_id, r.anon_id])).toEqual([[home.s, home.a]]);
  });

  it('gives a survey response from a joined page load its visit\'s ids', async () => {
    const home = pageLoad('/');
    await C.joinVisits(pid, home.batch, T0 + 400_000, undefined, geo);
    const next = pageLoad('/compare/', '/');
    await C.joinVisits(pid, next.batch, T0 + 401_000, undefined, geo);
    expect(await C.visitIds(pid, next.s)).toEqual({ anon: home.a, session: home.s });
    expect(await C.visitIds(pid, randomUUID())).toBeNull();
  });

  it('deletes salts, mappings and visits after two days', async () => {
    const later = T0 + 3 * 86_400_000;
    const r = await C.cleanupCookieless(Date.now() + 60_000, later, 2);
    expect(r.done).toBe(true);
    expect(r.deleted).toBeGreaterThan(5);
    for (const t of ['cookieless_sessions', 'cookieless_visitors', 'cookieless_salts']) {
      expect((await query(`SELECT 1 FROM ${t}`)).length).toBe(0);
    }
  });
});
