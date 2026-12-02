/**
 * GDPR requests against PostgreSQL (own schema) and Parquet in a temp directory: delete and de-identify one person,
 * leaving other people's rows alone (a shared browser, a shared session), late files, resuming, stalling, the request
 * rules and the server-key API.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/erasures.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'erasures_test';

d('GDPR requests (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const P = await import('../src/lib/projects');
  const ER = await import('../src/lib/erasures');
  const { writeRows } = await import('../src/lib/store/write');
  const { location } = await import('../src/lib/store/files');
  const { duckQuery, rawRelation, identityPairs } = await import('../src/lib/store/duck');
  const { forgetIdentities } = await import('../src/lib/identities');
  const { projectPrefix, dayPrefix, dayOf } = await import('../src/lib/store/tables');
  const privacy = (await import('../src/handlers/privacy')).handler;
  type EventRow = import('../src/lib/events').EventRow;
  type RawTable = import('../src/lib/store/tables').RawTable;

  const OWNER = 'owner@example.com';
  const U = 'alice@x.com';
  const V = 'bob@x.com';
  const DAY = 86_400_000;
  const now = Date.now();
  const d1 = new Date(now - 2 * DAY);
  const d2 = new Date(now - DAY);

  const event = (pid: string, ts: Date, o: Partial<EventRow>): EventRow => ({
    project_id: pid, id: randomUUID(), ts, type: 'pageview', session_id: null, anon_id: null, user_id: null, url: 'https://x.test/', path: '/',
    title: null, referrer: null, selector: null, element_text: null, element_tag: null, track_name: null, error_message: null,
    error_stack: null, error_source: null, fingerprint: null, http_method: null, http_url: null, http_route: null, http_status: null,
    duration_ms: null, name: null, props: {}, browser: 'Chrome', os: 'macOS', device: 'desktop', country: 'SE', region: 'Stockholm', city: 'Stockholm',
    lat: 59.3, lon: 18.1, bot: null, utm_source: null, utm_medium: null, utm_campaign: null, utm_term: null, utm_content: null, ...o,
  });
  const replay = (pid: string, ts: Date, session_id: string, anon_id: string) =>
    ({ project_id: pid, ts, id: randomUUID(), session_id, anon_id, page_id: 'p', seq: 0, dur: 1000, url: 'https://x.test/', data: '[]' });
  const visitorDay = (pid: string, day: Date, person: string, anon_id: string | null, user_id: string | null) =>
    ({ project_id: pid, day: new Date(Math.floor(day.getTime() / DAY) * DAY), person, anon_id, user_id, sessions: 1, events: 2, device: 'desktop', country: 'SE', source: '(direct)', goals: [] });

  /**
   * alice (U): anonymous on a-alice, then identified; also once on bob's old browser a-shared, and at the start of
   * s-mixed, where bob logs in after her (a-bob2). bob (V): a-bob, a-shared (his first), a-bob2. w: never identified.
   */
  async function seed(pid: string) {
    await writeRows('events', [
      event(pid, d1, { session_id: 's-alice-1', anon_id: 'a-alice' }),
      event(pid, d1, { session_id: 's-alice-1', anon_id: 'a-alice', type: 'click' }),
      event(pid, d1, { session_id: 's-alice-1', anon_id: 'a-alice', user_id: U, type: 'identify', props: { traits: { email: U } } }),
      event(pid, d2, { session_id: 's-alice-2', anon_id: 'a-alice', user_id: U }),
      event(pid, d2, { session_id: 's-alice-3', anon_id: 'a-shared', user_id: U }),
      event(pid, d2, { session_id: 's-mixed', anon_id: 'a-alice', user_id: U }),
      event(pid, d2, { session_id: 's-mixed', anon_id: 'a-bob2' }),
      event(pid, d2, { session_id: 's-mixed', anon_id: 'a-bob2', user_id: V }),
      event(pid, d1, { session_id: 's-bob', anon_id: 'a-bob', user_id: V }),
      event(pid, d1, { session_id: 's-bob-old', anon_id: 'a-shared' }),
      event(pid, d1, { session_id: 's-w', anon_id: 'a-w' }),
    ]);
    await writeRows('replays', [replay(pid, d1, 's-alice-1', 'a-alice'), replay(pid, d2, 's-mixed', 'a-alice'), replay(pid, d1, 's-bob', 'a-bob')]);
    await writeRows('visitor_days', [visitorDay(pid, d1, U, 'a-alice', U), visitorDay(pid, d1, V, 'a-bob', V), visitorDay(pid, d1, 'a-w', 'a-w', null)]);
    for (const [a, u] of [['a-alice', U], ['a-bob', V], ['a-shared', V], ['a-bob2', V]]) {
      await query('INSERT INTO identities (project_id, anon_id, user_id) VALUES ($1, $2, $3)', [pid, a, u]);
    }
    for (const s of ['s-alice-1', 's-mixed', 's-bob']) {
      await query(`INSERT INTO recordings (project_id, session_id, started_at, reason) VALUES ($1, $2, now(), 'sampled')`, [pid, s]);
    }
    const survey = randomUUID();
    for (const [anon, user, session] of [['a-alice', U, 's-alice-2'], ['a-alice', null, 's-alice-1'], ['a-bob', V, 's-bob']]) {
      await query(`INSERT INTO survey_responses (project_id, survey_id, id, created_at, anon_id, user_id, session_id, answers) VALUES ($1, $2, $3, now(), $4, $5, $6, '{}')`,
        [pid, survey, randomUUID(), anon, user, session]);
    }
  }

  const rows = async (pid: string, table: RawTable) =>
    duckQuery<Record<string, unknown>>(`SELECT * FROM (${rawRelation(table, await location().list(projectPrefix(table, pid)))}) ORDER BY ts NULLS LAST`.replace('ORDER BY ts NULLS LAST', table === 'visitor_days' ? 'ORDER BY person' : 'ORDER BY ts, session_id'));
  const has = (list: Array<Record<string, unknown>>, v: string) => list.filter((r) => Object.values(r).includes(v));
  const pg = async (table: string, pid: string) => query(`SELECT * FROM ${table} WHERE project_id = $1`, [pid]);
  const request = async (pid: string, id: string) => (await query('SELECT * FROM erasure_requests WHERE project_id = $1 AND id = $2', [pid, id]))[0];
  const project = async (name: string) => (await P.createProject(OWNER, name)).id;
  const run = () => ER.runErasures(Date.now() + 60_000);

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    forgetIdentities();
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await closeDb(); });

  it('deletes only the person\'s own rows', async () => {
    const pid = await project('Delete');
    await seed(pid);
    expect(await identityPairs(pid)).toContainEqual({ anon_id: 'a-alice', user_id: U }); // warm the container's copy
    const before = await rows(pid, 'events');

    const req = await ER.createErasure(pid, { userId: U, mode: 'delete' }, OWNER);
    expect(req).toMatchObject({ status: 'pending', mode: 'delete', userId: U, requestedBy: OWNER });
    expect(await run()).toEqual({ done: true, completed: 1, failed: 0 });

    const events = await rows(pid, 'events');
    expect(has(events, U)).toEqual([]);
    expect(has(events, 'a-alice')).toEqual([]);
    // 6 of alice's: 3 on s-alice-1, s-alice-2, her row on bob's browser, her row in s-mixed
    expect(events).toHaveLength(before.length - 6);
    // bob's rows stay: his browser a-shared (alice was there once), and his part of the shared session
    expect(events.filter((e) => e.session_id === 's-mixed').map((e) => `${e.anon_id}|${e.user_id}`).sort()).toEqual(['a-bob2|bob@x.com', 'a-bob2|null']);
    expect(events.filter((e) => e.anon_id === 'a-shared').map((e) => [e.session_id, e.user_id])).toEqual([['s-bob-old', null]]);
    expect(events.filter((e) => e.anon_id === 'a-w')).toHaveLength(1);

    expect((await rows(pid, 'visitor_days')).map((r) => r.person)).toEqual(['a-w', V]);
    // the shared session's recording shows alice too: gone in both tables
    expect((await rows(pid, 'replays')).map((r) => r.session_id)).toEqual(['s-bob']);
    expect((await pg('recordings', pid)).map((r) => r.session_id)).toEqual(['s-bob']);
    expect((await pg('survey_responses', pid)).map((r) => r.user_id)).toEqual([V]);
    expect((await pg('identities', pid)).map((r) => r.anon_id).sort()).toEqual(['a-bob', 'a-bob2', 'a-shared']);

    const done = await request(pid, req.id);
    expect(done).toMatchObject({ status: 'done', user_id: null, anon_id: null, secret: null, anon_ids: null, session_ids: null, shared_session_ids: null, progress: null });
    expect(done.subject_hash).toBe(req.subjectHash);
    expect(done.counts).toMatchObject({ events: 6, visitorDays: 1, replayChunks: 2, recordings: 2, surveyResponses: 2, identities: 1 });
    const listed = (await ER.listErasures(pid))[0];
    expect(listed).toMatchObject({ status: 'done', userId: null, anonId: null });
    expect(JSON.stringify(listed)).not.toContain(U);

    // a warm query container drops the pair at its next refresh
    const real = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 31_000);
    expect((await identityPairs(pid)).map((x) => x.user_id)).not.toContain(U);
  });

  it('de-identifies: same counts, no ids, location or traits, other people untouched', async () => {
    const pid = await project('Deidentify');
    await seed(pid);
    const stats = async () => (await duckQuery<{ events: number; sessions: number; people: number }>(
      `SELECT count(*)::INT AS events, count(DISTINCT session_id)::INT AS sessions, count(DISTINCT coalesce(user_id, anon_id))::INT AS people
       FROM (${rawRelation('events', await location().list(projectPrefix('events', pid)))})`))[0];
    const before = await stats();

    const req = await ER.createErasure(pid, { userId: U, mode: 'deidentify' }, OWNER);
    await run();
    expect(await request(pid, req.id)).toMatchObject({ status: 'done', secret: null });

    const events = await rows(pid, 'events');
    for (const v of [U, 'a-alice', 's-alice-1', 's-alice-2', 's-alice-3']) expect(has(events, v)).toEqual([]);
    // alice's part of the shared session gets its own pseudonymous session: one more session, nothing else changes
    expect(await stats()).toEqual({ ...before, sessions: before.sessions + 1 });

    const hers = events.filter((e) => String(e.user_id ?? e.anon_id).startsWith('anon_'));
    expect(hers).toHaveLength(6);
    for (const e of hers) expect([e.city, e.region, e.lat, e.lon]).toEqual([null, null, null, null]);
    expect(hers.find((e) => e.type === 'identify')!.props).toBeNull();
    // one pseudonym for alice across days and browsers
    expect(new Set(hers.filter((e) => e.user_id).map((e) => e.user_id)).size).toBe(1);
    const pu = hers.find((e) => e.user_id)!.user_id as string;
    expect(pu).toMatch(/^anon_[0-9a-f]{24}$/);
    // bob untouched, with his location
    expect(events.filter((e) => e.user_id === V)).toHaveLength(2);
    expect(events.filter((e) => e.anon_id === 'a-shared' && e.user_id === null)[0]).toMatchObject({ session_id: 's-bob-old', city: 'Stockholm' });

    const days = await rows(pid, 'visitor_days');
    expect(has(days, U)).toEqual([]);
    expect(days.find((r) => r.person === pu)).toMatchObject({ user_id: pu, sessions: 1 });
    expect((await rows(pid, 'replays')).map((r) => r.session_id)).toEqual(['s-bob']);
    expect((await pg('survey_responses', pid)).map((r) => r.user_id)).toEqual([V]);

    // her browser still resolves to her pseudonym, so she stays one person in raw queries
    const pairs = await pg('identities', pid);
    expect(pairs.filter((x) => x.user_id === pu)).toHaveLength(1);
    const pa = pairs.find((x) => x.user_id === pu)!.anon_id;
    expect(events.filter((e) => e.anon_id === pa && e.user_id === null)).toHaveLength(2);
    expect(pairs.map((x) => x.user_id)).not.toContain(U);

    // a delete can't follow: her rows no longer carry her id
    await expect(ER.createErasure(pid, { userId: U, mode: 'delete' }, OWNER)).rejects.toMatchObject({ status: 409 });
  });

  it('checks files written after the request again', async () => {
    const pid = await project('Late');
    await seed(pid);
    const req = await ER.createErasure(pid, { userId: U, mode: 'delete' }, OWNER);
    // a queued batch lands for an old day while the job is busy with a later table
    const loc = location();
    const list = loc.list.bind(loc);
    let injected = false;
    vi.spyOn(loc, 'list').mockImplementation(async (prefix, opts) => {
      if (!injected && prefix === projectPrefix('replays', pid)) {
        injected = true;
        await writeRows('events', [event(pid, d1, { session_id: 's-alice-9', anon_id: 'a-alice', user_id: U })]);
      }
      return list(prefix, opts);
    });
    await run();
    expect(injected).toBe(true);
    expect(await request(pid, req.id)).toMatchObject({ status: 'done' });
    expect(has(await rows(pid, 'events'), U)).toEqual([]);
  });

  it('resumes with the same pseudonyms, and re-filing keeps the request\'s key and ids', async () => {
    const pid = await project('Resume');
    await seed(pid);
    const req = await ER.createErasure(pid, { userId: U, mode: 'deidentify' }, OWNER);
    // the clock runs out right after the first file is rewritten
    const loc = location();
    const remove = loc.remove.bind(loc);
    const real = Date.now;
    let late = 0;
    vi.spyOn(loc, 'remove').mockImplementation(async (keys) => {
      await remove(keys);
      late = 3600_000;
    });
    vi.spyOn(Date, 'now').mockImplementation(() => real() + late);
    expect(await run()).toMatchObject({ done: false, completed: 0 });
    vi.restoreAllMocks();

    const half = await request(pid, req.id);
    expect(half).toMatchObject({ status: 'pending' });
    expect(half.progress).toMatchObject({ phase: 'files', table: 'events' });
    expect(half.counts.files).toBe(1);

    // failed meanwhile, then filed again: only status and error reset
    await query(`UPDATE erasure_requests SET status = 'failed', error = 'x', stalled_runs = 5 WHERE id = $1`, [req.id]);
    await ER.createErasure(pid, { userId: U, mode: 'deidentify' }, OWNER);
    expect(await request(pid, req.id)).toMatchObject({ status: 'pending', error: null, stalled_runs: 0, secret: half.secret, anon_ids: half.anon_ids, progress: half.progress });

    await run();
    expect(await request(pid, req.id)).toMatchObject({ status: 'done' });
    const events = await rows(pid, 'events');
    expect(has(events, U)).toEqual([]);
    expect(new Set(events.filter((e) => String(e.user_id).startsWith('anon_')).map((e) => e.user_id))).toEqual(new Set([ER.pseudonym(half.secret, U)]));
  });

  it('a delete takes over a half-done de-identify and finds the rows it already rewrote', async () => {
    const pid = await project('Switch');
    await seed(pid);
    const req = await ER.createErasure(pid, { userId: U, mode: 'deidentify' }, OWNER);
    const loc = location();
    const remove = loc.remove.bind(loc);
    const real = Date.now;
    let late = 0;
    vi.spyOn(loc, 'remove').mockImplementation(async (keys) => { await remove(keys); late = 3600_000; });
    vi.spyOn(Date, 'now').mockImplementation(() => real() + late);
    await run();
    vi.restoreAllMocks();
    expect((await rows(pid, 'events')).some((e) => String(e.user_id).startsWith('anon_'))).toBe(true); // some already pseudonymised
    expect(has(await rows(pid, 'events'), U).length).toBeGreaterThan(0); // and some not yet

    const again = await ER.createErasure(pid, { userId: U, mode: 'delete' }, OWNER);
    expect(again).toMatchObject({ id: req.id, mode: 'delete', status: 'pending' });
    await run();
    const events = await rows(pid, 'events');
    expect(events.filter((e) => String(e.user_id ?? e.anon_id ?? '').startsWith('anon_'))).toEqual([]);
    expect(has(events, U)).toEqual([]);
    expect(events.filter((e) => e.user_id === V)).toHaveLength(2);
  });

  it('fails a request that keeps erroring, without holding up the next one', async () => {
    const broken = await project('Broken');
    await seed(broken);
    const bad = dayPrefix('events', broken, dayOf(d1.getTime())) + '1700000000000-deadbeef00.parquet';
    const path = location().url(bad);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'not parquet');
    const stuck = await ER.createErasure(broken, { userId: U, mode: 'delete' }, OWNER);
    const fine = await project('Fine');
    await seed(fine);
    const next = await ER.createErasure(fine, { userId: U, mode: 'delete' }, OWNER);

    expect(await run()).toEqual({ done: true, completed: 1, failed: 0 });
    expect(await request(fine, next.id)).toMatchObject({ status: 'done' });
    for (let i = 0; i < 3; i++) await run();
    expect(await request(broken, stuck.id)).toMatchObject({ status: 'pending', stalled_runs: 4 });
    expect(await run()).toMatchObject({ failed: 1 });
    const failed = await request(broken, stuck.id);
    expect(failed).toMatchObject({ status: 'failed', user_id: U });
    expect(failed.error).toBeTruthy();
    expect((await ER.getErasure(broken, stuck.id)).userId).toBe(U);
  });

  it('validates requests and keeps one open request per person', async () => {
    const pid = await project('Rules');
    await seed(pid);
    await expect(ER.createErasure(pid, { userId: U }, OWNER)).rejects.toMatchObject({ status: 400 });
    await expect(ER.createErasure(pid, { userId: U, mode: 'anonymise' }, OWNER)).rejects.toMatchObject({ status: 400 });
    await expect(ER.createErasure(pid, { userId: U, anonId: 'a-w', mode: 'delete' }, OWNER)).rejects.toMatchObject({ status: 400 });
    await expect(ER.createErasure(pid, { mode: 'delete' }, OWNER)).rejects.toMatchObject({ status: 400 });
    await expect(ER.createErasure(pid, { userId: 'x'.repeat(257), mode: 'delete' }, OWNER)).rejects.toMatchObject({ status: 400 });
    // an anonymous id that identified as a user belongs to that user
    await expect(ER.createErasure(pid, { anonId: 'a-bob', mode: 'delete' }, OWNER)).rejects.toMatchObject({ status: 409 });

    const a = await ER.createErasure(pid, { anonId: 'a-w', mode: 'delete' }, OWNER);
    expect(await ER.createErasure(pid, { anonId: 'a-w', mode: 'delete' }, OWNER)).toMatchObject({ id: a.id });
    // a delete stays a delete
    expect(await ER.createErasure(pid, { anonId: 'a-w', mode: 'deidentify' }, OWNER)).toMatchObject({ id: a.id, mode: 'delete' });
    expect((await ER.listErasures(pid)).map((r) => r.id)).toEqual([a.id]);
    // the subject hash is keyed per project and kind
    const other = await project('Rules 2');
    expect((await ER.createErasure(other, { anonId: 'a-w', mode: 'delete' }, OWNER)).subjectHash).not.toBe(a.subjectHash);

    await run();
    expect(has(await rows(pid, 'events'), 'a-w')).toEqual([]);
    expect(has(await rows(pid, 'visitor_days'), 'a-w')).toEqual([]);
  });

  it('server-key API', async () => {
    const pid = await project('Server');
    const call = async (method: string, path: string, key?: string, body?: unknown) => {
      const r = (await privacy({
        rawPath: path, headers: key ? { 'x-wgo-server-key': key } : {}, isBase64Encoded: false,
        body: body === undefined ? undefined : JSON.stringify(body), requestContext: { http: { method } },
      } as unknown as APIGatewayProxyEventV2)) as APIGatewayProxyStructuredResultV2;
      return { status: r.statusCode!, body: JSON.parse(r.body as string) };
    };
    expect((await call('POST', '/privacy/erasures', undefined, { userId: U, mode: 'delete' })).status).toBe(401);
    expect((await call('POST', '/privacy/erasures', 'sk_' + 'a'.repeat(43), { userId: U, mode: 'delete' })).status).toBe(401);
    await expect(P.getServerKey('stranger@example.com', pid)).rejects.toMatchObject({ status: 404 });

    const { serverKey } = await P.getServerKey(OWNER, pid);
    expect(serverKey).toMatch(/^sk_/);
    expect((await P.getServerKey(OWNER, pid)).serverKey).toBe(serverKey);
    expect((await call('POST', '/privacy/erasures', serverKey, { userId: U })).status).toBe(400);
    const created = await call('POST', '/privacy/erasures', serverKey, { userId: U, mode: 'delete' });
    expect(created).toMatchObject({ status: 202, body: { status: 'pending', mode: 'delete', requestedBy: 'server key', userId: U } });
    expect(await call('GET', `/privacy/erasures/${created.body.id}`, serverKey)).toMatchObject({ status: 200, body: { id: created.body.id } });
    expect((await call('GET', `/privacy/erasures/${randomUUID()}`, serverKey)).status).toBe(404);

    const { serverKey: rotated } = await P.rotateServerKey(OWNER, pid);
    expect((await call('GET', `/privacy/erasures/${created.body.id}`, serverKey)).status).toBe(401);
    expect((await call('GET', `/privacy/erasures/${created.body.id}`, rotated)).status).toBe(200);
  });
});
