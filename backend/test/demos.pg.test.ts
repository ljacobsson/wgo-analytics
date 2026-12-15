/**
 * Instant Demo end to end against PostgreSQL (own schema): starting a demo (limits), the simulator's progress reports
 * (secret, one claim per run), the demo's token (its project only, read-only, until it expires), ingest forcing
 * everything synthetic, and the expiry sweep.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/demos.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DemoStarted, DemoState } from '../src/contract';

vi.mock('../src/lib/live', () => ({ fanOut: vi.fn(async () => {}), putConnection: vi.fn(async () => {}), deleteConnection: vi.fn(), send: vi.fn(), setSubscription: vi.fn() }));

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'demos_test';

d('Instant Demo (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.USER_POOL_ID ??= 'eu-west-1_test';
  process.env.USER_POOL_CLIENT_ID ??= 'test';
  process.env.DEMO_SALT = 'test';

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { createProject } = await import('../src/lib/projects');
  const { createKiosk } = await import('../src/lib/kiosks');
  const demos = await import('../src/lib/demos');
  const kiosk = (await import('../src/handlers/kiosk')).handler;
  const ingest = (await import('../src/handlers/ingest')).handler;
  const demoApi = (await import('../src/handlers/demo')).handler;
  const { fanOut } = await import('../src/lib/live');
  type Job = import('../src/lib/demos').DemoJob;

  type Res = APIGatewayProxyStructuredResultV2;
  const ev = (method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; query?: Record<string, string>; ip?: string } = {}) =>
    ({
      rawPath: path, headers: opts.headers ?? {}, queryStringParameters: opts.query,
      body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body), isBase64Encoded: false,
      requestContext: { http: { method, sourceIp: opts.ip ?? '198.51.100.7' } },
    }) as unknown as APIGatewayProxyEventV2;
  const screen = async <T = any>(token: string, path: string, q?: Record<string, string>) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = (await kiosk(ev('GET', path, { headers: { authorization: `Bearer ${token}` }, query: q }))) as Res;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) as T };
  };

  const jobs: Job[] = [];
  const opts = (o: { now?: Date; env?: NodeJS.ProcessEnv } = {}) => ({
    checkHost: async (host: string) => !host.endsWith('.internal'),
    dispatch: async (j: Job) => void jobs.push(j),
    env: { DEMO_SALT: 'test', ...o.env },
    now: o.now,
  });
  const start = (u: string, ip = '198.51.100.7', o: Parameters<typeof opts>[0] = {}) => demos.startDemo(u, ip, opts(o));
  const fails = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e: { status?: number; retryAfter?: number; message: string }) => e);
  const hours = (n: number) => new Date(Date.now() - n * 3600_000);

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

  let demo: DemoStarted;
  let job: Job;

  it('creates a temporary project, its token and a queued run', async () => {
    demo = await start('https://Example.com/pricing?x=1');
    expect(demo.token).toMatch(/^ks_[A-Za-z0-9]{40}$/);
    expect(demo.dashboardPath).toBe(`#/demo/${demo.token}`);
    expect(new Date(demo.expiresAt).getTime() - Date.now()).toBeGreaterThan(23.9 * 3600_000);
    job = jobs.at(-1)!;
    expect(job).toMatchObject({ id: demo.id, url: 'https://example.com/pricing?x=1', visitors: ['explorer', 'mobile', 'impatient', 'customer', 'curious'] });
    expect(job.secret.length).toBeGreaterThan(30);
    const [p] = await query<{ owner: string; expires_at: Date; write_key: string }>(
      'SELECT m.email AS owner, p.expires_at, p.write_key FROM projects p JOIN project_members m ON m.project_id = p.id WHERE p.id = $1', [job.projectId]);
    expect(p).toMatchObject({ owner: demos.DEMO_OWNER, write_key: job.writeKey });
    expect(p.expires_at.toISOString()).toBe(demo.expiresAt);
    // the secret is stored hashed, the IP address never
    const [r] = await query<{ secret_hash: string; ip_hash: string; host: string }>('SELECT secret_hash, ip_hash, host FROM demo_runs WHERE id = $1', [demo.id]);
    expect(r.host).toBe('example.com');
    expect(JSON.stringify(r)).not.toContain(job.secret);
    expect(JSON.stringify(r)).not.toContain('198.51.100.7');
    expect(r.ip_hash).toBe(demos.ipKey('198.51.100.7', 'test'));

    const s = await screen<DemoState>(demo.token, '/kiosk/v1/demo');
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ id: demo.id, status: 'queued', queuePosition: 0, host: 'example.com', pages: 0, project: { id: job.projectId } });
    expect(s.body.visitors.map((v) => v.state)).toEqual(['waiting', 'waiting', 'waiting', 'waiting', 'waiting']);
    expect(s.body.links.realTracking).toMatch(/^https:\/\//);
    expect(s.body.links.getStarted).toBe('https://wgo-analytics.com/#install'); // the homepage's getting-started section
  });

  it('refuses addresses that are not public websites', async () => {
    for (const bad of ['ftp://example.com/', 'https://localhost/', 'http://example.com:8080/', 'https://10.0.0.1/', 'https://db.internal/', 'nope', 42, 'https://x/' + 'a'.repeat(2100)]) {
      const e = await fails(demos.startDemo(bad, '198.51.100.8', opts()));
      expect(e.status).toBe(400);
    }
    expect(jobs).toHaveLength(1);
  });

  it('takes progress only with the run secret, and lets one simulator claim the run', async () => {
    const report = (body: unknown, secret = job.secret, id = job.id) =>
      demoApi(ev('POST', `/demo/v1/runs/${id}/progress`, { body, headers: { 'x-demo-secret': secret } })) as Promise<Res>;
    expect((await report({ kind: 'start' }, 'wrong')).statusCode).toBe(404);
    expect((await report({ kind: 'start' }, job.secret, randomUUID())).statusCode).toBe(404);
    expect((await report({ kind: 'events', events: [] })).statusCode).toBe(409); // not started
    expect((await report({ kind: 'start' })).statusCode).toBe(200);
    expect((await report({ kind: 'start' })).statusCode).toBe(409); // a redelivered message

    const at = Date.now();
    expect((await report({ kind: 'events', events: [
      { type: 'started', visitor: 'explorer', at },
      { type: 'page', visitor: 'explorer', at, path: '/pricing', title: 'Pricing' },
      { type: 'interaction', visitor: 'explorer', at, kind: 'tab', text: 'Annual' },
      { type: 'page', visitor: 'intruder', at, path: '/evil' },
    ] })).statusCode).toBe(200);
    const s = (await screen<DemoState>(demo.token, '/kiosk/v1/demo')).body;
    expect(s).toMatchObject({ status: 'running', pages: 1, interactions: 1, queuePosition: null });
    expect(s.visitors.find((v) => v.id === 'explorer')).toMatchObject({ state: 'browsing', pages: 1, path: '/pricing' });
    expect(s.feed.map((f) => f.text)).toEqual(['/pricing', 'Annual']);
    expect(JSON.stringify(s)).not.toContain('intruder');
    // the start page's screenshot: a JPEG only, kept once
    expect((await report({ kind: 'screenshot', jpeg: '<svg onload=alert(1)>' })).statusCode).toBe(400);
    expect((await report({ kind: 'screenshot', jpeg: '/9j/' + 'A'.repeat(800_000) })).statusCode).toBe(400);
    expect((await report({ kind: 'screenshot', jpeg: '/9j/4AAQ' })).statusCode).toBe(200);
    expect((await report({ kind: 'screenshot', jpeg: '/9j/SECOND' })).statusCode).toBe(200);
    expect((await query<{ screenshot: string }>('SELECT screenshot FROM demo_runs WHERE id = $1', [job.id]))[0].screenshot).toBe('/9j/4AAQ');
    expect(JSON.stringify((await screen<DemoState>(demo.token, '/kiosk/v1/demo')).body)).not.toContain('/9j/'); // not in the state the dashboard polls

    expect((await report({ kind: 'finish', outcome: 'done', costUsd: 0.02, result: { durationMs: 61000, visitors: [{ visitor: 'explorer', pages: ['/a', '/b'], interactions: 3, reason: 'done' }] } })).statusCode).toBe(200);
    expect((await report({ kind: 'events', events: [] })).statusCode).toBe(409);
    const [r] = await query<{ status: string; outcome: string; cost_usd: number; result: unknown }>('SELECT status, outcome, cost_usd, result FROM demo_runs WHERE id = $1', [job.id]);
    expect(r).toMatchObject({ status: 'done', outcome: 'done', cost_usd: 0.02 });
    expect(JSON.stringify(r.result)).not.toContain('/a'); // counts only
    expect((await screen<DemoState>(demo.token, '/kiosk/v1/demo')).body).toMatchObject({ status: 'done', outcome: 'done' });
  });

  it('marks everything sent to a demo synthetic, the site\'s own events too, and still shows it live', async () => {
    vi.mocked(fanOut).mockClear();
    const ts = Date.now();
    const batch = { k: job.writeKey, a: 'anon-x', sentAt: ts, ctx: { sdk: 'wgo-js/0.1.0', ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36', tz: 'Asia/Tokyo' },
      e: [{ id: randomUUID(), t: 'pageview', ts, s: 's-1', url: 'https://example.com/', path: '/' }] };
    // sent from the simulator's AWS region, by a browser running in Tokyo's time zone
    const res = (await ingest(ev('POST', '/ingest', { body: JSON.stringify(batch), headers: { 'cloudfront-viewer-country': 'IE', 'cloudfront-viewer-city': 'Dublin', 'cloudfront-viewer-latitude': '53.3', 'cloudfront-viewer-longitude': '-6.3' } }))) as Res;
    expect(res.statusCode).toBe(202);
    expect(vi.mocked(fanOut).mock.calls.flatMap((c) => c[1] as unknown[])).toHaveLength(1);

    const events = await screen<{ events: Array<{ url: string; bot: string | null; country: string | null; city: string | null }> }>(demo.token, '/kiosk/v1/events', { from: new Date(ts - 60_000).toISOString(), to: new Date(ts + 60_000).toISOString() });
    expect(events.status).toBe(200);
    // a batch that looks like any visitor's (no syn, no webdriver) is stored synthetic
    expect(events.body.events.map((e) => [e.url, e.bot])).toEqual([['https://example.com/', 'synthetic']]);
    // located at the browser's simulated place, not the AWS region
    expect(events.body.events.map((e) => [e.country, e.city])).toEqual([['JP', 'Tokyo']]);
    const [run] = await query<{ first_data_at: Date | null }>('SELECT first_data_at FROM demo_runs WHERE id = $1', [job.id]);
    expect(run.first_data_at).not.toBeNull();
  });

  it('keeps the token to its own project, read-only', async () => {
    const other = await createProject('someone@example.com', 'Real shop');
    const realKiosk = await createKiosk(other.id, 'someone@example.com', { name: 'TV' });
    const ts = Date.now();
    const batch = { k: other.writeKey, a: 'anon-real', sentAt: ts, ctx: { sdk: 'wgo-js/0.1.0', ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36', tz: 'Europe/Dublin' },
      e: [{ id: randomUUID(), t: 'pageview', ts, s: 's-real', url: 'https://shop.example/', path: '/' }] };
    expect(((await ingest(ev('POST', '/ingest', { body: JSON.stringify(batch), headers: { 'cloudfront-viewer-country': 'IE', 'cloudfront-viewer-city': 'Dublin', 'cloudfront-viewer-latitude': '53.3', 'cloudfront-viewer-longitude': '-6.3' } }))) as Res).statusCode).toBe(202);
    const range = { from: new Date(ts - 600_000).toISOString(), to: new Date(ts + 60_000).toISOString() };
    // the real project's event is not synthetic, and the demo token never sees it, whatever it asks for
    const real = await screen<{ events: Array<{ url: string; bot: string | null; city: string | null }> }>(realKiosk.token, '/kiosk/v1/events', range);
    expect(real.body.events.map((e) => [e.url, e.bot])).toEqual([['https://shop.example/', null]]);
    expect(real.body.events[0].city).toBe('Dublin'); // a real project keeps the edge's location
    const mine = await screen<{ events: Array<{ url: string }> }>(demo.token, '/kiosk/v1/events', { ...range, project: other.id, projectId: other.id });
    expect(mine.body.events.map((e) => e.url)).toEqual(['https://example.com/']);
    // a real project's kiosk doesn't get the demo routes
    expect((await screen(realKiosk.token, '/kiosk/v1/demo')).status).toBe(404);
    expect((await screen(realKiosk.token, '/kiosk/v1/recordings')).status).toBe(404);
    // and the demo token writes nothing
    for (const [m, p] of [['POST', '/kiosk/v1/demo'], ['DELETE', '/kiosk/v1/recordings'], ['GET', '/kiosk/v1/recording-settings'], ['GET', '/kiosk/v1/projects']] as const) {
      const r = (await kiosk(ev(m, p, { headers: { authorization: `Bearer ${demo.token}` } }))) as Res;
      expect(r.statusCode, `${m} ${p}`).toBeGreaterThanOrEqual(400);
    }
  });

  it('builds the report from what the run stored, and publishes only its public part', async () => {
    const ts = Date.now();
    const secret = 'TypeError: cannot read token=sk_live_SECRET of https://example.com/api?key=SECRET';
    const batch = { k: job.writeKey, a: 'anon-x', sentAt: ts, ctx: { sdk: 'wgo-js/0.1.0', ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36' },
      e: [
        { id: randomUUID(), t: 'error', ts, s: 's-1', url: 'https://example.com/', path: '/', d: { msg: secret, kind: 'error' } },
        { id: randomUUID(), t: 'vitals', ts, s: 's-1', url: 'https://example.com/', path: '/', d: { lcp: 4800, fcp: 900, cls: 0.02, ttfb: 200 } },
      ] };
    expect(((await ingest(ev('POST', '/ingest', { body: JSON.stringify(batch) }))) as Res).statusCode).toBe(202);

    const private_ = await screen<import('../src/contract').DemoReport>(demo.token, '/kiosk/v1/demo/report');
    expect(private_.status).toBe(200);
    expect(private_.body).toMatchObject({ ready: false, host: 'example.com', published: null });
    expect(private_.body.errors[0].message).toContain('SECRET'); // the token holder sees the message
    expect(private_.body.observed.errors).toBe(1);
    expect(private_.body.observed.findings.map((f) => f.id)).toEqual(expect.arrayContaining(['vital-lcp', 'js-errors']));

    // not before the run's last events are stored
    const { publishReport, publicReportResponse, unpublishReport } = await import('../src/lib/demo/publish');
    const render = vi.fn(async () => Buffer.from('png-bytes'));
    await expect(publishReport(job.projectId, new Date(), render)).rejects.toMatchObject({ status: 409 });
    // only the demo's own token publishes
    const pub = (token?: string, method = 'POST') => demoApi(ev(method, '/demo/v1/report', { headers: token ? { authorization: `Bearer ${token}` } : {} })) as Promise<Res>;
    expect((await pub()).statusCode).toBe(401);
    expect((await pub('ks_' + 'x'.repeat(40))).statusCode).toBe(401);
    const other = await createProject('owner2@example.com', 'Real');
    const realKiosk = await createKiosk(other.id, 'owner2@example.com', { name: 'TV' });
    expect((await pub(realKiosk.token)).statusCode).toBe(404);

    const later = new Date(Date.now() + 120_000);
    const p = await publishReport(job.projectId, later, render);
    expect(render).toHaveBeenCalledOnce();
    expect(p.id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(p.url).toMatch(new RegExp(`/r/${p.id}$`));
    expect(new Date(p.expiresAt).getTime() - later.getTime()).toBe(30 * 86_400_000);
    // again: the same report, not a second one
    expect((await publishReport(job.projectId, later, render)).id).toBe(p.id);
    expect(render).toHaveBeenCalledOnce();

    const [stored] = await query<{ report: unknown; host: string }>('SELECT report, host FROM demo_reports WHERE id = $1', [p.id]);
    expect(JSON.stringify(stored)).not.toMatch(/SECRET|sk_live|key=|ks_|anon-x|s-1/);
    expect(stored.host).toBe('example.com');

    const html = await publicReportResponse(p.id, 'page', later);
    expect(html).toMatchObject({ status: 200, type: expect.stringContaining('text/html') });
    expect(html.body).toContain('example.com');
    expect(html.body).not.toMatch(/SECRET|ks_/);
    const card = await publicReportResponse(p.id, 'card', later);
    expect(card).toMatchObject({ status: 200, type: 'image/png', base64: true });
    expect(Buffer.from(card.body, 'base64').toString()).toBe('png-bytes');
    // through the handler: public, not indexed, no scripts
    const r = (await demoApi(ev('GET', `/r/${p.id}`))) as Res;
    expect(r.statusCode).toBe(200);
    expect(r.headers).toMatchObject({ 'x-robots-tag': 'noindex', 'content-security-policy': expect.stringContaining("default-src 'none'") });
    for (const bad of ['/r/nope', '/r/../../etc', `/r/${p.id}/other.png`]) expect(((await demoApi(ev('GET', bad))) as Res).statusCode).toBe(404);
    expect(((await demoApi(ev('POST', `/r/${p.id}`))) as Res).statusCode).toBe(405);

    // the demo shows it, and the token holder can take it down
    expect((await screen<DemoState>(demo.token, '/kiosk/v1/demo')).body.published).toMatchObject({ id: p.id });
    await unpublishReport(job.projectId);
    expect((await publicReportResponse(p.id, 'page', later)).status).toBe(404);
    expect((await screen<DemoState>(demo.token, '/kiosk/v1/demo')).body.published).toBeNull();

    // published again for the expiry test below
    (globalThis as { __report?: string }).__report = (await publishReport(job.projectId, later, render)).id;
  });

  it('shares the finished run as a replay link that reads the demo and changes nothing', async () => {
    const pid = job.projectId;
    const share = (token: string | undefined, method = 'POST') =>
      demoApi(ev(method, '/demo/v1/share', { headers: token ? { authorization: `Bearer ${token}` } : {} })) as Promise<Res>;
    const body = (r: Res) => JSON.parse(r.body as string);
    expect((await share(undefined)).statusCode).toBe(401);
    const other = await createProject('owner3@example.com', 'Real');
    expect((await share((await createKiosk(other.id, 'owner3@example.com', { name: 'TV' })).token)).statusCode).toBe(404);

    // not while the visitors are still browsing
    await query(`UPDATE demo_runs SET status = 'running', first_data_at = now() WHERE id = $1`, [job.id]);
    expect((await share(demo.token)).statusCode).toBe(409);
    await query(`UPDATE demo_runs SET status = 'done', finished_at = now() WHERE id = $1`, [job.id]);
    const [run] = await query<{ created_at: Date }>('SELECT created_at FROM demo_runs WHERE id = $1', [job.id]);

    const r = await share(demo.token);
    expect(r.statusCode).toBe(200);
    const s = body(r) as import('../src/contract').DemoShared;
    // the link is the share's public page: the preview's tags and card, then on to the replay
    const id = /\/s\/([A-Za-z0-9_-]{12})$/.exec(s.url)?.[1];
    expect(id).toBeTruthy();
    expect(s.imageUrl).toBe(`${s.url}/card.png`);
    const { publicShareResponse } = await import('../src/lib/demo/share');
    const later = new Date(Date.now() + 120_000);
    const html = await publicShareResponse(id!, 'page', later);
    expect(html).toMatchObject({ status: 200, type: expect.stringContaining('text/html') });
    expect(html.body).toContain('<meta property="og:image" content="' + s.imageUrl + '">');
    expect(html.body).toContain('summary_large_image');
    expect(html.body).toContain('example.com');
    expect(html.body).not.toMatch(/SECRET|<script/);
    const replayToken = /<meta http-equiv="refresh" content="0;url=[^"]*#\/demo\/(ks_\w+)">/.exec(html.body)?.[1];
    expect(replayToken).toMatch(/^ks_/);
    expect(replayToken).not.toBe(demo.token);
    // the card: drawn once the run's last events are stored, then kept
    const render = vi.fn(async (h: string) => Buffer.from(h.includes('example.com') ? 'card-png' : 'wrong'));
    const card = await publicShareResponse(id!, 'card', later, render);
    expect(card).toMatchObject({ status: 200, type: 'image/png', base64: true });
    expect(Buffer.from(card.body, 'base64').toString()).toBe('card-png');
    expect(Buffer.from((await publicShareResponse(id!, 'card', later, render)).body, 'base64').toString()).toBe('card-png');
    expect(render).toHaveBeenCalledOnce();
    // the phone on the card shows the run's screenshot of the start page
    expect(render.mock.calls[0][0]).toContain('src="data:image/jpeg;base64,/9j/4AAQ"');
    // through the handler: public, not indexed, no scripts
    const pageRes = (await demoApi(ev('GET', `/s/${id}`))) as Res;
    expect(pageRes.statusCode).toBe(200);
    expect(pageRes.headers).toMatchObject({ 'x-robots-tag': 'noindex', 'content-security-policy': expect.stringContaining("default-src 'none'") });
    for (const bad of ['/s/nope', `/s/${id}/other.png`, '/s/' + 'x'.repeat(12)]) expect(((await demoApi(ev('GET', bad))) as Res).statusCode).toBe(404);
    // the demo now lasts 30 days from its start
    expect(new Date(s.expiresAt).getTime()).toBe(run.created_at.getTime() + 30 * 86_400_000);
    // again: the same link
    expect(body(await share(demo.token)).url).toBe(s.url);
    expect(await query('SELECT kiosk_id FROM demo_shares WHERE project_id = $1', [pid])).toHaveLength(1);

    // the owner sees the link; the replay reads the same demo, knows it is one, and sees no link
    const owner = (await screen<DemoState>(demo.token, '/kiosk/v1/demo')).body;
    expect(owner).toMatchObject({ replay: false, shared: { url: s.url } });
    const replay = await screen<DemoState>(replayToken!, '/kiosk/v1/demo');
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ id: job.id, replay: true, shared: null, host: 'example.com' });
    expect((await screen(replayToken!, '/kiosk/v1/recordings')).status).toBe(200);
    expect((await screen(replayToken!, '/kiosk/v1/demo/report')).status).toBe(200);
    // but can't share, unshare or publish
    expect((await share(replayToken)).statusCode).toBe(403);
    expect((await share(replayToken, 'DELETE')).statusCode).toBe(403);
    expect(((await demoApi(ev('POST', '/demo/v1/report', { headers: { authorization: `Bearer ${replayToken}` } }))) as Res).statusCode).toBe(403);

    // unsharing ends the link and the extra days
    expect((await share(demo.token, 'DELETE')).statusCode).toBe(200);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000); // past the token cache
    expect((await screen(replayToken!, '/kiosk/v1/demo')).status).toBe(401);
    clock.mockRestore();
    const [p] = await query<{ expires_at: Date }>('SELECT expires_at FROM projects WHERE id = $1', [pid]);
    expect(p.expires_at.getTime()).toBe(run.created_at.getTime() + 24 * 3600_000);
    expect((await screen<DemoState>(demo.token, '/kiosk/v1/demo')).body.shared).toBeNull();
    expect((await publicShareResponse(id!, 'page', later)).status).toBe(404);

    // shared again for the expiry test below
    expect((await share(demo.token)).statusCode).toBe(200);
  });

  it('ends the token when the demo expires, and the sweep deletes the project', async () => {
    const pid = job.projectId;
    await query('UPDATE projects SET expires_at = $1 WHERE id = $2', [new Date(Date.now() - 1000), pid]);
    // within half a minute (how long a container keeps a token)
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
    const s = await screen<{ error: string }>(demo.token, '/kiosk/v1/demo');
    clock.mockRestore();
    expect(s.status).toBe(401);
    expect(s.body.error).toMatch(/expired/);

    const before = await query<{ id: string }>('SELECT id FROM projects WHERE expires_at IS NULL');
    expect((await demos.expireDemos(Date.now() + 10_000)).expired).toBe(1);
    expect(await query('SELECT id FROM projects WHERE id = $1', [pid])).toHaveLength(0);
    expect(await query('SELECT id FROM kiosks WHERE project_id = $1', [pid])).toHaveLength(0);
    expect(await query('SELECT kiosk_id FROM demo_shares WHERE project_id = $1', [pid])).toHaveLength(0);
    expect((await query<{ screenshot: string | null }>('SELECT screenshot FROM demo_runs WHERE id = $1', [job.id]))[0].screenshot).toBeNull();
    const [r] = await query<{ url: string | null; progress: unknown; host: string }>('SELECT url, progress, host FROM demo_runs WHERE id = $1', [job.id]);
    expect(r).toMatchObject({ url: null, progress: null });
    // real projects are never swept
    expect(await query<{ id: string }>('SELECT id FROM projects WHERE expires_at IS NULL')).toEqual(before);
    // a published report outlives its demo, until it expires itself
    const reportId = (globalThis as { __report?: string }).__report!;
    expect(await query('SELECT id FROM demo_reports WHERE id = $1', [reportId])).toHaveLength(1);
    await query('UPDATE demo_reports SET expires_at = $1 WHERE id = $2', [new Date(Date.now() - 1000), reportId]);
    await demos.expireDemos(Date.now() + 10_000);
    expect(await query('SELECT id FROM demo_reports WHERE id = $1', [reportId])).toHaveLength(0);
    // old runs go after 35 days
    await query('UPDATE demo_runs SET created_at = $1 WHERE id = $2', [hours(36 * 24), job.id]);
    await demos.expireDemos(Date.now() + 10_000);
    expect(await query('SELECT id FROM demo_runs WHERE id = $1', [job.id])).toHaveLength(0);
  });
  it('enforces the per-IP, per-site, daily and waiting limits', async () => {
    await query('DELETE FROM demo_runs');
    const ip = '2001:db8:1:2::1';
    await start('https://one.example/', ip);
    await start('https://two.example/', '2001:db8:1:2:ffff::9'); // same /64
    await start('https://three.example/', ip);
    const e = await fails(start('https://four.example/', ip));
    expect(e).toMatchObject({ status: 429, retryAfter: 3600 });
    // via the API: a retry-after header, and no DNS lookup (four.example doesn't resolve)
    const r = (await demoApi(ev('POST', '/demo/v1/runs', { body: { url: 'https://four.example/' }, ip }))) as Res;
    expect(r.statusCode).toBe(429);
    expect(r.headers?.['retry-after']).toBe('3600');
    // older than an hour no longer counts
    await query('UPDATE demo_runs SET created_at = $1', [hours(2)]);
    await start('https://four.example/', ip);

    await query('DELETE FROM demo_runs');
    for (let i = 0; i < 3; i++) await start('https://site.example/', `203.0.113.${i}`, { env: { DEMO_RUNS_PER_SITE_PER_DAY: '3' } });
    expect(await fails(start('https://www.site.example/', '203.0.113.50', { env: { DEMO_RUNS_PER_SITE_PER_DAY: '3' } }))).toMatchObject({ status: 429, retryAfter: 86_400 });

    await query('DELETE FROM demo_runs');
    for (let i = 0; i < 2; i++) await start(`https://d${i}.example/`, `203.0.113.${i}`, { env: { DEMO_RUNS_PER_DAY: '2' } });
    expect(await fails(start('https://d9.example/', '203.0.113.9', { env: { DEMO_RUNS_PER_DAY: '2' } }))).toMatchObject({ status: 503 });

    await query('DELETE FROM demo_runs');
    for (let i = 0; i < 2; i++) await start(`https://w${i}.example/`, `203.0.113.${i}`, { env: { DEMO_MAX_WAITING: '2' } });
    expect(await fails(start('https://w9.example/', '203.0.113.9', { env: { DEMO_MAX_WAITING: '2' } }))).toMatchObject({ status: 503, retryAfter: 60 });
    // a run nobody picked up for 10 minutes no longer holds a place
    await query('UPDATE demo_runs SET created_at = $1', [hours(0.5)]);
    await start('https://w9.example/', '203.0.113.9', { env: { DEMO_MAX_WAITING: '2' } });
  });

  it('stops for the month once the budget is spent', async () => {
    await query('DELETE FROM demo_runs');
    const a = await start('https://b1.example/', '203.0.113.1', { env: { DEMO_MONTHLY_BUDGET_USD: '0.05' } });
    await query('UPDATE demo_runs SET cost_usd = 0.05, status = $2 WHERE id = $1', [a.id, 'done']);
    expect(await fails(start('https://b2.example/', '203.0.113.2', { env: { DEMO_MONTHLY_BUDGET_USD: '0.05' } }))).toMatchObject({ status: 503 });
  });

  it('shows a run that never reported back as failed', async () => {
    const s = await start('https://stale.example/', '203.0.113.77');
    const [run] = await query<{ project_id: string }>('SELECT project_id FROM demo_runs WHERE id = $1', [s.id]);
    await query('UPDATE demo_runs SET created_at = $1 WHERE id = $2', [hours(1), s.id]);
    expect(await demos.demoState(run.project_id)).toMatchObject({ status: 'failed', outcome: 'failed', queuePosition: null });
  });

});
