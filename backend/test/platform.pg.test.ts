/**
 * The platform API (Workspaces mode) against PostgreSQL (own schema): reading workspaces, setting their limits,
 * billing status and pauses, the defaults, and the billing page's hand-off token.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/platform.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'platform_test';

d('platform API (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.WORKSPACES = 'true';
  process.env.ADMIN_EMAILS = 'ops@example.com';
  process.env.BILLING_URL = 'https://billing.example.com/plan';
  delete process.env.SECRET_PREFIX;

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { forgetLimits } = await import('../src/lib/limits');
  const { collectionPaused } = await import('../src/lib/budgets');
  const { resolveHandoff } = await import('../src/lib/platform');
  const api = (await import('../src/handlers/api')).handler;
  const platform = (await import('../src/handlers/platform')).handler;

  const OWNER = 'owner@example.com', MEMBER = 'member@example.com';

  const call = async (method: string, path: string, email: string, body?: unknown) => {
    const r = (await api({
      rawPath: path, headers: {}, isBase64Encoded: false, body: body === undefined ? undefined : JSON.stringify(body),
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) };
  };
  const pl = async (method: string, path: string, body?: unknown) => {
    const r = (await platform({
      rawPath: path, headers: {}, isBase64Encoded: false, body: body === undefined ? undefined : JSON.stringify(body),
      requestContext: { http: { method }, authorizer: { iam: { userArn: 'arn:aws:sts::123456789012:assumed-role/billing/fn' } } },
    } as never)) as APIGatewayProxyStructuredResultV2;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) };
  };

  let wid = '', pid = '';

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    wid = (await call('POST', '/api/workspaces', OWNER, { name: 'Acme' })).body.id;
    pid = (await call('POST', '/api/projects', OWNER, { name: 'acme.com' })).body.id;
    const inv = await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: MEMBER });
    await call('POST', `/api/invites/${inv.body.id}/accept`, MEMBER);
  });

  afterAll(async () => {
    delete process.env.WORKSPACES;
    delete process.env.ADMIN_EMAILS;
    delete process.env.BILLING_URL;
    await closeDb();
  });

  it('lists workspaces with their owners and usage', async () => {
    const r = await pl('GET', '/platform/workspaces');
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(1);
    expect(r.body[0]).toMatchObject({ id: wid, name: 'Acme', owners: [OWNER], members: 2, limits: null, pausedReason: null, billing: null, usage: { projects: 1, seats: 2 } });
    expect((await pl('GET', `/platform/workspaces/${wid}`)).body.id).toBe(wid);
    expect((await pl('GET', '/platform/workspaces/nope')).status).toBe(404);
  });

  it('sets defaults and a workspace\'s own limits and billing, which its members see', async () => {
    expect((await pl('PUT', '/platform/defaults', { monthlySignals: 1000, projects: 1, seats: 2, retentionDays: 30, features: { aiSearch: false } })).status).toBe(200);
    expect((await pl('GET', `/platform/workspaces/${wid}`)).body.effectiveLimits).toMatchObject({ projects: 1, retentionDays: 30 });

    const r = await pl('PATCH', `/platform/workspaces/${wid}`, { limits: { projects: 10, features: { aiSearch: true } }, billing: { plan: 'Pro', status: null } });
    expect(r.status).toBe(200);
    // merged into what applied before (the defaults)
    expect(r.body.limits).toEqual({ monthlySignals: 1000, projects: 10, seats: 2, retentionDays: 30, features: { aiSearch: true } });
    // the lower retention applies to its projects at once
    expect((await query<{ retention_days: number }>('SELECT retention_days FROM projects WHERE id = $1', [pid]))[0].retention_days).toBe(30);

    const seen = (await call('GET', `/api/workspaces/${wid}`, MEMBER)).body;
    expect(seen.limits.projects).toBe(10);
    expect(seen.billing).toEqual({ plan: 'Pro', status: null, manageable: true });
    expect((await pl('PATCH', `/platform/workspaces/${wid}`, { limits: { teleports: 1 } })).status).toBe(200); // unknown fields are ignored
    expect((await pl('PATCH', `/platform/workspaces/${wid}`, { limits: { projects: 'many' } })).status).toBe(400);
  });

  it('pauses and resumes collection', async () => {
    expect((await pl('PATCH', `/platform/workspaces/${wid}`, { pausedReason: 'Billing' })).status).toBe(400);
    expect((await pl('PATCH', `/platform/workspaces/${wid}`, { pausedReason: 'billing' })).body.pausedReason).toBe('billing');
    forgetLimits();
    expect(await collectionPaused(pid)).toBe(true);
    expect((await pl('PATCH', `/platform/workspaces/${wid}`, { pausedReason: null })).body.pausedReason).toBeNull();

    // a limit below what was counted this month pauses at once; raising it resumes
    await query(`UPDATE workspaces SET usage = $2::jsonb WHERE id = $1`, [wid, JSON.stringify({ month: new Date().toISOString().slice(0, 7), signals: 5000, warned: [], checkedAt: new Date().toISOString() })]);
    expect((await pl('PATCH', `/platform/workspaces/${wid}`, { limits: { monthlySignals: 4000 } })).body.pausedReason).toBe('limit');
    expect((await pl('PATCH', `/platform/workspaces/${wid}`, { limits: { monthlySignals: 6000 } })).body.pausedReason).toBeNull();
    expect((await pl('PATCH', `/platform/workspaces/${wid}`, { limits: null })).body.limits).toBeNull();
  });

  it('hands the billing page over with a token only owners get', async () => {
    expect((await call('POST', `/api/workspaces/${wid}/billing-link`, MEMBER)).status).toBe(403);
    const link = await call('POST', `/api/workspaces/${wid}/billing-link`, OWNER);
    expect(link.status).toBe(200);
    const u = new URL(link.body.url);
    expect(u.origin + u.pathname).toBe('https://billing.example.com/plan');
    const t = u.searchParams.get('t')!;
    const who = await pl('GET', `/platform/handoff/${encodeURIComponent(t)}`);
    expect(who.body).toEqual({ workspaceId: wid, workspaceName: 'Acme', email: OWNER, role: 'owner' });

    const [data, sig] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ w: wid, e: MEMBER, x: Date.now() + 60_000 })).toString('base64url');
    expect((await pl('GET', `/platform/handoff/${forged}.${sig}`)).status).toBe(400);
    await expect(resolveHandoff(`${data}.${sig}`, Date.now() + 11 * 60_000)).rejects.toThrow(/expired/);
  });

  it('is not there outside Workspaces mode', async () => {
    process.env.WORKSPACES = 'false';
    try {
      expect((await pl('GET', '/platform/workspaces')).status).toBe(404);
      expect((await call('GET', '/api/workspaces', OWNER)).status).toBe(404);
    } finally {
      process.env.WORKSPACES = 'true';
    }
  });
});
