/**
 * Public dashboard links end to end against PostgreSQL (own schema): members turn a link on, replace it and turn it
 * off; the link reads that one dashboard's tiles (their saved queries over the saved range) and nothing else.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/dashboardShares.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Dashboard, DashboardShare, DashboardTile, SharedDashboard, SharedTileData } from '../src/contract';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'dashboard_shares_test';

d('public dashboard links (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { createProject } = await import('../src/lib/projects');
  const api = (await import('../src/handlers/api')).handler;
  const share = (await import('../src/handlers/share')).handler;
  const kiosk = (await import('../src/handlers/kiosk')).handler;

  const OWNER = 'owner@example.com';
  const STRANGER = 'someone@example.com';
  let pid = '';
  let dash: Dashboard;

  type Res = APIGatewayProxyStructuredResultV2;
  const ev = (method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; query?: Record<string, string>; email?: string } = {}) =>
    ({
      rawPath: path, headers: opts.headers ?? {}, queryStringParameters: opts.query,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body), isBase64Encoded: false,
      requestContext: { http: { method }, authorizer: { jwt: { claims: { email: opts.email ?? OWNER } } } },
    }) as unknown as APIGatewayProxyEventV2;
  const call = async <T = any>(method: string, path: string, opts: Parameters<typeof ev>[2] = {}) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = (await api(ev(method, path, opts) as never)) as Res;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) as T };
  };
  const pub = async <T = any>(token: string | undefined, path: string, opts: { query?: Record<string, string>; method?: string } = {}) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = (await share(ev(opts.method ?? 'GET', path, { headers: token ? { authorization: `Bearer ${token}` } : {}, query: opts.query }))) as Res;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) as T, headers: r.headers ?? {} };
  };

  const TILES: DashboardTile[] = [
    { id: 'pv', title: 'Pageviews', viz: 'number', layout: { x: 0, y: 0, w: 4, h: 2 }, measures: [{ source: 'events', agg: 'count', filters: [{ field: 'type', op: 'eq', value: 'pageview' }] }] },
    { id: 'hour', viz: 'line', range: '1h', layout: { x: 4, y: 0, w: 8, h: 4 }, measures: [{ source: 'events', agg: 'sessions' }] },
    { id: 'note', viz: 'text', text: 'Weekly numbers', measures: [], layout: { x: 0, y: 4, w: 12, h: 1 } },
    { id: 'sq', viz: 'number', layout: { x: 0, y: 5, w: 4, h: 2 }, measures: [], sql: { query: 'SELECT count(*) AS secret_column_name FROM events' } },
  ];

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await createProject(OWNER, 'Shop')).id;
    await createProject(STRANGER, 'Elsewhere');
    dash = (await call<Dashboard>('POST', `/api/projects/${pid}/dashboards`, { body: { name: 'KPIs', config: { tiles: TILES, range: '7d', filters: [{ field: 'path', op: 'eq', value: '/pricing' }] } } })).body;
  });
  afterAll(async () => closeDb());

  let link: DashboardShare;

  it('lets members turn a link on, and nobody else', async () => {
    expect((await call('GET', `/api/projects/${pid}/dashboards/${dash.id}/share`)).body).toBeNull();
    expect((await call('POST', `/api/projects/${pid}/dashboards/${dash.id}/share`, { email: STRANGER })).status).toBeGreaterThanOrEqual(403);
    const made = await call<DashboardShare>('POST', `/api/projects/${pid}/dashboards/${dash.id}/share`);
    expect(made.status).toBe(200);
    link = made.body;
    expect(link).toMatchObject({ createdBy: OWNER, lastViewedAt: null });
    expect(link.token).toMatch(/^dsh_[A-Za-z0-9]{40}$/);
    expect((await call<DashboardShare>('GET', `/api/projects/${pid}/dashboards/${dash.id}/share`)).body.token).toBe(link.token);
    expect((await call('GET', `/api/projects/${pid}/dashboards/${dash.id}/share`, { email: STRANGER })).status).toBeGreaterThanOrEqual(403);
  });

  it('shows the dashboard without its SQL, author or project', async () => {
    const r = await pub<SharedDashboard>(link.token, '/share/v1/dashboard');
    expect(r.status).toBe(200);
    expect(r.headers['x-robots-tag']).toBe('noindex');
    expect(r.body).toMatchObject({ name: 'KPIs', range: '7d', filters: [{ field: 'path', op: 'eq', value: '/pricing' }] });
    expect(r.body.tiles.map((t) => t.id)).toEqual(['pv', 'hour', 'note', 'sq']);
    expect(r.body.tiles[3].sql?.query).toBe('');
    const raw = JSON.stringify(r.body);
    for (const leak of ['secret_column_name', OWNER, pid, dash.id, 'Shop']) expect(raw).not.toContain(leak);
    expect((await call<DashboardShare>('GET', `/api/projects/${pid}/dashboards/${dash.id}/share`)).body.lastViewedAt).not.toBeNull();
  });

  it('runs a tile’s saved query over the saved range, whatever the request asks', async () => {
    const r = await pub<SharedTileData>(link.token, '/share/v1/tiles/pv', {
      query: { q: JSON.stringify({ shape: 'top', groupBy: 'userId', measures: [{ source: 'logs', agg: 'count' }] }), from: '2020-01-01T00:00:00Z', to: '2020-01-02T00:00:00Z', range: '15m', filters: '[]', bots: '1' },
    });
    expect(r.status).toBe(200);
    expect(Date.parse(r.body.to) - Date.parse(r.body.from)).toBe(7 * 86400e3);
    expect(Date.now() - Date.parse(r.body.to)).toBeLessThan(120e3);
    expect(r.body.result?.measures).toHaveLength(1);
    expect(r.body.result?.measures[0]).toMatchObject({ total: 0, previous: 0 });
    expect(r.body.result?.measures[0].groups).toBeUndefined();

    // a tile with its own range keeps it
    const hour = await pub<SharedTileData>(link.token, '/share/v1/tiles/hour');
    expect(hour.status).toBe(200);
    expect(Date.parse(hour.body.to) - Date.parse(hour.body.from)).toBe(3600e3);
    expect(hour.body.result?.measures[0].series).toBeDefined();
  });

  it('answers SQL tiles with their rows only', async () => {
    const r = await pub<SharedTileData>(link.token, '/share/v1/tiles/sq');
    // the store may not run SQL in every test setup; then the page learns only that the query failed
    if (r.status === 200) expect(r.body.sql).toMatchObject({ elapsedMs: 0, scanned: { files: 0, bytes: 0 } });
    else expect(r.body).toEqual({ error: 'This tile’s query failed.' });
  });

  it('reaches nothing but this dashboard’s tiles', async () => {
    expect((await pub(link.token, '/share/v1/tiles/note')).status).toBe(404);
    expect((await pub(link.token, '/share/v1/tiles/nope')).status).toBe(404);
    for (const path of ['/share/v1/stats', '/share/v1/query', '/share/v1/dashboards', `/share/v1/dashboards/${dash.id}`, '/share/v1/tiles/pv/data', '/share/v2/dashboard']) {
      expect((await pub(link.token, path)).status, path).toBe(404);
    }
    expect((await pub(link.token, '/share/v1/dashboard', { method: 'POST' })).status).toBe(405);
    // not a kiosk token
    const k = (await kiosk(ev('GET', '/kiosk/v1/stats', { headers: { authorization: `Bearer ${link.token}` } }))) as Res;
    expect(k.statusCode).toBe(401);
    expect((await pub(undefined, '/share/v1/dashboard')).status).toBe(401);
    expect((await pub('dsh_short', '/share/v1/dashboard')).status).toBe(401);
    expect((await pub(`dsh_${'a'.repeat(40)}`, '/share/v1/dashboard')).status).toBe(401);
  });

  it('shows edits, and stops working when replaced or turned off', async () => {
    await call('PATCH', `/api/projects/${pid}/dashboards/${dash.id}`, { body: { name: 'KPIs (weekly)' } });
    expect((await pub<SharedDashboard>(link.token, '/share/v1/dashboard')).body.name).toBe('KPIs (weekly)');

    const next = (await call<DashboardShare>('POST', `/api/projects/${pid}/dashboards/${dash.id}/share`)).body;
    expect(next.token).not.toBe(link.token);
    expect((await pub(link.token, '/share/v1/dashboard')).status).toBe(401);
    expect((await pub(link.token, '/share/v1/tiles/pv')).status).toBe(401);
    expect((await pub(next.token, '/share/v1/dashboard')).status).toBe(200);

    expect((await call('DELETE', `/api/projects/${pid}/dashboards/${dash.id}/share`)).status).toBe(200);
    expect((await pub(next.token, '/share/v1/dashboard')).status).toBe(401);
    expect((await call('GET', `/api/projects/${pid}/dashboards/${dash.id}/share`)).body).toBeNull();
  });

  it('goes away with its dashboard', async () => {
    const again = (await call<DashboardShare>('POST', `/api/projects/${pid}/dashboards/${dash.id}/share`)).body;
    expect((await call('DELETE', `/api/projects/${pid}/dashboards/${dash.id}`)).status).toBe(200);
    expect((await pub(again.token, '/share/v1/dashboard')).status).toBe(401);
    expect(await query('SELECT 1 FROM dashboard_shares WHERE project_id = $1', [pid])).toEqual([]);
  });
});
