/**
 * Workspace limits (Workspaces mode) against PostgreSQL (own schema): the platform's defaults and a workspace's own,
 * projects, seats, retention and features, and the monthly volume: warnings at 80% and 100%, the pause and its end.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/limits.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Email } from '../src/lib/email';
import type { PlatformEvent } from '../src/lib/platformEvents';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'limits_test';

d('workspace limits (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.WORKSPACES = 'true';
  process.env.EMAIL_FROM = 'wgo@example.com';
  process.env.ADMIN_EMAILS = 'ops@example.com';

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { setEmailSender } = await import('../src/lib/email');
  const { setEventPublisher } = await import('../src/lib/platformEvents');
  const { forgetSettings } = await import('../src/lib/installSettings');
  const L = await import('../src/lib/limits');
  const { collectionPaused } = await import('../src/lib/budgets');
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com';
  const mail: Email[] = [];
  const events: PlatformEvent[] = [];

  const call = async (method: string, path: string, email: string, body?: unknown) => {
    const r = (await api({
      rawPath: path, headers: {}, isBase64Encoded: false, body: body === undefined ? undefined : JSON.stringify(body),
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) };
  };

  const NOW = Date.parse('2026-12-20T12:00:00Z');
  let wid = '', pid = '';

  const signals = (n: number, hour = '2026-12-10T08:00:00Z') => query(
    `INSERT INTO rollups (project_id, dim, hour, key, events, sessions) VALUES ($1, 'signal', $2, 'events', $3, 0)
     ON CONFLICT (project_id, dim, hour, key) DO UPDATE SET events = rollups.events + EXCLUDED.events`, [pid, hour, n]);
  const workspace = async () => (await query<{ usage: { signals: number; warned: number[] }; paused_reason: string | null }>(
    'SELECT usage, paused_reason FROM workspaces WHERE id = $1', [wid]))[0];
  const setLimits = async (limits: unknown) => {
    await query('UPDATE workspaces SET limits = $2::jsonb WHERE id = $1', [wid, JSON.stringify(limits)]);
    L.forgetLimits();
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    setEmailSender(async (_from, m) => { mail.push(m); });
    setEventPublisher(async (e) => { events.push(e); });
    await L.setDefaultLimits({ monthlySignals: 100, projects: 1, seats: 2, retentionDays: 30, features: { aiSearch: false, recordings: false } }, 'ops@example.com');
    forgetSettings();
  });

  afterAll(async () => {
    setEmailSender(null);
    setEventPublisher(null);
    delete process.env.WORKSPACES;
    delete process.env.EMAIL_FROM;
    delete process.env.ADMIN_EMAILS;
    await closeDb();
  });

  beforeEach(() => { mail.length = 0; events.length = 0; });

  it('starts a workspace on the platform\'s defaults', async () => {
    const w = await call('POST', '/api/workspaces', OWNER, { name: 'Acme' });
    wid = w.body.id;
    expect(w.body.limits).toEqual({ monthlySignals: 100, projects: 1, seats: 2, retentionDays: 30, features: { aiSearch: false, recordings: false } });
    expect(w.body.features).toMatchObject({ aiSearch: false, recordings: false, outreach: true });
    expect(w.body.usage).toMatchObject({ signals: 0, projects: 0, seats: 1 });
    expect(w.body.billing).toBeNull();
  });

  it('holds projects, seats and retention to the limits', async () => {
    const p = await call('POST', '/api/projects', OWNER, { name: 'a.com' });
    pid = p.body.id;
    expect(p.body.retention.days).toBe(30);
    expect((await call('POST', '/api/projects', OWNER, { name: 'b.com' })).status).toBe(402);
    expect((await call('PATCH', `/api/projects/${pid}`, OWNER, { retentionDays: 60 })).status).toBe(400);
    expect((await call('PATCH', `/api/projects/${pid}`, OWNER, { retentionDays: 20 })).status).toBe(200);

    expect((await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: 'one@example.com' })).status).toBe(200);
    expect((await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: 'two@example.com' })).status).toBe(402);
    // renewing the pending invite takes no new seat
    expect((await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: 'one@example.com' })).status).toBe(200);
  });

  it('keeps features out of reach that the limits leave out', async () => {
    expect(await L.featureAllowed(pid, 'aiSearch')).toBe(false);
    await expect(L.requireFeature(pid, 'aiSearch')).rejects.toThrow(/AI search isn’t included/);
    expect(await L.featureAllowed(pid, 'outreach')).toBe(true);
  });

  it('lets a workspace\'s own limits replace the defaults', async () => {
    await setLimits({ monthlySignals: 100, projects: 3, seats: null, retentionDays: null, features: {} });
    expect((await call('POST', '/api/projects', OWNER, { name: 'b.com' })).status).toBe(200);
    expect((await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: 'two@example.com' })).status).toBe(200);
    expect(await L.featureAllowed(pid, 'aiSearch')).toBe(true);
  });

  it('warns at 80%, pauses at 100%, and resumes when the limit goes up', async () => {
    await signals(85);
    await L.sweepUsage(NOW, true);
    expect((await workspace()).usage).toMatchObject({ signals: 85, warned: [80] });
    expect((await workspace()).paused_reason).toBeNull();
    expect(mail.map((m) => [m.to, m.subject])).toEqual([[[OWNER], 'Acme has used 80% of this month’s volume on WGO']]);
    expect(events).toEqual([{ type: 'Workspace Usage', detail: { workspaceId: wid, month: '2026-12', signals: 85, limit: 100, percent: 80 } }]);

    await L.sweepUsage(NOW, true);
    expect(mail).toHaveLength(1); // once per month

    await signals(20);
    await L.sweepUsage(NOW, true);
    expect((await workspace()).paused_reason).toBe('limit');
    expect(mail.at(-1)!.subject).toBe('Acme: WGO stopped collecting data for this month');
    expect(await collectionPaused(pid)).toBe(true);
    expect((await call('GET', `/api/workspaces/${wid}`, OWNER)).body).toMatchObject({ pausedReason: 'limit', usage: { signals: 105 } });

    await setLimits({ monthlySignals: 1000, projects: 3, seats: null, retentionDays: null, features: {} });
    await L.sweepUsage(NOW, true);
    expect((await workspace()).paused_reason).toBeNull();
  });

  it('starts over in a new month, and leaves a pause the platform set alone', async () => {
    await setLimits({ monthlySignals: 100, projects: 3, seats: null, retentionDays: null, features: {} });
    await L.sweepUsage(NOW, true);
    expect((await workspace()).paused_reason).toBe('limit');
    await L.sweepUsage(Date.parse('2027-01-01T00:20:00Z'), true);
    expect(await workspace()).toMatchObject({ paused_reason: null, usage: { signals: 0, warned: [] } });

    await query(`UPDATE workspaces SET paused_reason = 'billing' WHERE id = $1`, [wid]);
    await L.sweepUsage(Date.parse('2027-01-01T00:40:00Z'), true);
    expect((await workspace()).paused_reason).toBe('billing');
  });

  it('says which hour the count reaches', async () => {
    const { setJobState } = await import('../src/lib/jobState');
    await setJobState('rollup:signals:2', new Date('2026-12-20T11:00:00Z'));
    await L.sweepUsage(NOW, true);
    expect((await call('GET', `/api/workspaces/${wid}`, OWNER)).body.usage)
      .toMatchObject({ month: '2026-12', countedUntil: '2026-12-20T11:00:00.000Z', checkedAt: new Date(NOW).toISOString() });
    // the end of December's last hour belongs to December; in January nothing is counted until its first hour is
    await setJobState('rollup:signals:2', new Date('2027-01-01T00:00:00Z'));
    await L.sweepUsage(Date.parse('2027-01-01T00:20:00Z'), true);
    expect((await workspace()).usage).toMatchObject({ until: null });
    await query(`UPDATE workspaces SET paused_reason = NULL WHERE id = $1`, [wid]);
  });

  it('brings its projects\' retention within a lowered limit', async () => {
    await query('UPDATE projects SET retention_days = NULL WHERE id = $1', [pid]);
    await setLimits({ monthlySignals: null, projects: 3, seats: null, retentionDays: 14, features: {} });
    await L.sweepUsage(NOW, true);
    const rows = await query<{ retention_days: number }>('SELECT retention_days FROM projects WHERE workspace_id = $1', [wid]);
    expect(rows.map((r) => r.retention_days)).toEqual([14, 14]);
  });

  it('only sweeps every 15 minutes', async () => {
    const t = Date.parse('2027-02-01T10:00:00Z');
    expect((await L.sweepUsage(t)).workspaces).toBe(1);
    expect((await L.sweepUsage(t + 60_000)).workspaces).toBe(0);
    expect((await L.sweepUsage(t + 16 * 60_000)).workspaces).toBe(1);
  });

  it('validates limits', () => {
    expect(() => L.parseLimits({ projects: -1 })).toThrow(/whole number/);
    expect(() => L.parseLimits({ features: { teleport: true } })).toThrow(/Unknown feature/);
    expect(L.parseLimits({ seats: 5 }, { ...L.NO_LIMITS, projects: 2 })).toEqual({ ...L.NO_LIMITS, projects: 2, seats: 5 });
  });
});
