/**
 * Workspaces mode against PostgreSQL (own schema): who sees which projects, roles, invites (and their email), the
 * last-owner rules, deleting a workspace, and moving an existing install's projects into workspaces.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/workspaces.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Email } from '../src/lib/email';
import type { PlatformEvent } from '../src/lib/platformEvents';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'workspaces_test';

d('workspaces (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.WORKSPACES = 'true';
  process.env.EMAIL_FROM = 'wgo@example.com';
  delete process.env.ADMIN_EMAILS;

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { setEmailSender } = await import('../src/lib/email');
  const { setEventPublisher } = await import('../src/lib/platformEvents');
  const { isAdmin } = await import('../src/lib/admins');
  const WS = await import('../src/lib/workspaces');
  const P = await import('../src/lib/projects');
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com';
  const ADMIN = 'admin@example.com';
  const MEMBER = 'member@example.com';
  const STRANGER = 'stranger@example.com';

  const mail: Email[] = [];
  const events: PlatformEvent[] = [];

  const call = async (method: string, path: string, email: string, body?: unknown) => {
    const r = (await api({
      rawPath: path, headers: { origin: 'https://wgo.example.com' }, isBase64Encoded: false,
      body: body === undefined ? undefined : JSON.stringify(body),
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) };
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
  });

  afterAll(async () => {
    setEmailSender(null);
    setEventPublisher(null);
    delete process.env.WORKSPACES;
    delete process.env.EMAIL_FROM;
    await closeDb();
  });

  beforeEach(() => { mail.length = 0; events.length = 0; });

  let wid: string;
  let pid: string;

  it('makes the creator owner, and puts a new project into their only workspace', async () => {
    const created = await call('POST', '/api/workspaces', OWNER, { name: 'Acme' });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ name: 'Acme', role: 'owner', pausedReason: null });
    wid = created.body.id;
    expect(events).toEqual([{ type: 'Workspace Created', detail: { workspaceId: wid, name: 'Acme', owner: OWNER } }]);

    const project = await call('POST', '/api/projects', OWNER, { name: 'acme.com' });
    expect(project.status).toBe(200);
    expect(project.body).toMatchObject({ role: 'owner', workspaceId: wid });
    pid = project.body.id;
    // no project_members row: access comes from the workspace
    expect(await query('SELECT 1 FROM project_members WHERE project_id = $1', [pid])).toHaveLength(0);

    const me = await call('GET', '/api/me', OWNER);
    expect(me.body.workspaces.map((w: { id: string }) => w.id)).toEqual([wid]);
    expect(me.body.projects.map((p: { id: string }) => p.id)).toEqual([pid]);
    expect(me.body.invites).toEqual([]);
  });

  it('keeps other people out', async () => {
    expect((await call('GET', `/api/projects/${pid}`, STRANGER)).status).toBe(404);
    expect((await call('GET', `/api/workspaces/${wid}`, STRANGER)).status).toBe(404);
    expect((await call('POST', '/api/projects', STRANGER, { name: 'x', workspaceId: wid })).status).toBe(404);
    expect((await call('POST', '/api/projects', STRANGER, { name: 'x' })).body.error).toMatch(/Create a workspace first/);
    expect((await call('GET', '/api/me', STRANGER)).body.projects).toEqual([]);
  });

  it('invites by email, and only that email can accept', async () => {
    const inv = await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: 'Member@Example.com' });
    expect(inv.status).toBe(200);
    expect(inv.body).toMatchObject({ email: MEMBER, role: 'member', workspaceName: 'Acme', invitedBy: OWNER, emailed: true });
    expect(mail).toHaveLength(1);
    expect(mail[0].to).toBe(MEMBER);
    expect(mail[0].subject).toBe(`${OWNER} invited you to Acme on WGO`);
    expect(mail[0].text).toContain('https://wgo.example.com/');

    expect((await call('GET', '/api/me', MEMBER)).body.invites.map((i: { id: string }) => i.id)).toEqual([inv.body.id]);
    expect((await call('POST', `/api/invites/${inv.body.id}/accept`, STRANGER)).status).toBe(404);
    const joined = await call('POST', `/api/invites/${inv.body.id}/accept`, MEMBER);
    expect(joined.body).toMatchObject({ id: wid, role: 'member' });
    expect((await call('GET', '/api/me', MEMBER)).body.invites).toEqual([]);

    // a member sees the project but doesn't own it
    expect((await call('GET', `/api/projects/${pid}`, MEMBER)).body.role).toBe('member');
    expect((await call('DELETE', `/api/projects/${pid}`, MEMBER)).status).toBe(403);
    expect((await call('POST', `/api/workspaces/${wid}/invites`, MEMBER, { email: 'x@example.com' })).status).toBe(403);
    expect((await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: MEMBER })).status).toBe(409);
  });

  it('makes workspace admins owners of its projects, and only owners hand out ownership', async () => {
    const inv = await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: ADMIN, role: 'admin' });
    await call('POST', `/api/invites/${inv.body.id}/accept`, ADMIN);
    expect((await call('GET', `/api/projects/${pid}`, ADMIN)).body.role).toBe('owner');
    expect((await call('POST', `/api/workspaces/${wid}/invites`, ADMIN, { email: 'boss@example.com', role: 'owner' })).status).toBe(403);
    expect((await call('PATCH', `/api/workspaces/${wid}/members/${MEMBER}`, ADMIN, { role: 'admin' })).status).toBe(403);
    expect((await call('DELETE', `/api/workspaces/${wid}/members/${OWNER}`, ADMIN)).status).toBe(403);
    // and project-level invites are not a way around the workspace
    expect((await call('POST', `/api/projects/${pid}/members`, OWNER, { email: STRANGER })).status).toBe(400);
  });

  it('always keeps one owner', async () => {
    expect((await call('PATCH', `/api/workspaces/${wid}/members/${OWNER}`, OWNER, { role: 'admin' })).status).toBe(400);
    expect((await call('DELETE', `/api/workspaces/${wid}/members/${OWNER}`, OWNER)).status).toBe(400);
    expect((await call('PATCH', `/api/workspaces/${wid}/members/${ADMIN}`, OWNER, { role: 'owner' })).body.role).toBe('owner');
    expect((await call('PATCH', `/api/workspaces/${wid}/members/${OWNER}`, OWNER, { role: 'admin' })).body.role).toBe('admin');
    expect((await call('PATCH', `/api/workspaces/${wid}/members/${OWNER}`, ADMIN, { role: 'owner' })).body.role).toBe('owner');
  });

  it('lets members leave, and revoked invites stop working', async () => {
    expect((await call('DELETE', `/api/workspaces/${wid}/members/${MEMBER}`, MEMBER)).status).toBe(200);
    expect((await call('GET', `/api/projects/${pid}`, MEMBER)).status).toBe(404);
    const inv = await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: MEMBER });
    expect((await call('GET', `/api/workspaces/${wid}/members`, MEMBER)).status).toBe(404);
    expect((await call('GET', `/api/workspaces/${wid}/members`, OWNER)).body.invites).toHaveLength(1);
    await call('DELETE', `/api/workspaces/${wid}/invites/${inv.body.id}`, OWNER);
    expect((await call('POST', `/api/invites/${inv.body.id}/accept`, MEMBER)).status).toBe(404);
  });

  it('turns down expired invites', async () => {
    const inv = await call('POST', `/api/workspaces/${wid}/invites`, OWNER, { email: MEMBER });
    await query(`UPDATE workspace_invites SET expires_at = now() - interval '1 minute' WHERE id = $1`, [inv.body.id]);
    expect((await call('POST', `/api/invites/${inv.body.id}/accept`, MEMBER)).status).toBe(410);
    expect((await call('GET', '/api/me', MEMBER)).body.invites).toEqual([]);
  });

  it('needs a workspace pick when someone administers several', async () => {
    await call('POST', '/api/workspaces', OWNER, { name: 'Second' });
    expect((await call('POST', '/api/projects', OWNER, { name: 'y' })).body.error).toMatch(/Pick the workspace/);
  });

  it('asks a new workspace\'s creator to agree to the terms (TERMS_URL), and keeps the record', async () => {
    const who = 'terms@example.com';
    const { getPlatformWorkspace } = await import('../src/lib/platform');
    // no terms asked for: nothing recorded
    const plain = await call('POST', '/api/workspaces', who, { name: 'No terms' });
    expect((await getPlatformWorkspace(plain.body.id)).terms).toBeNull();
    process.env.TERMS_URL = 'https://example.com/terms/';
    try {
      for (const acceptTerms of [undefined, false, 'yes']) {
        const r = await call('POST', '/api/workspaces', who, { name: 'Refused', acceptTerms });
        expect(r.status).toBe(400);
        expect(r.body.error).toMatch(/Agree to the terms/);
      }
      const before = Date.now();
      const r = await call('POST', '/api/workspaces', who, { name: 'Agreed', acceptTerms: true });
      expect(r.status).toBe(200);
      const pw = await getPlatformWorkspace(r.body.id);
      expect(pw).toMatchObject({ createdBy: who, terms: { url: 'https://example.com/terms/' } });
      expect(Date.parse(pw.terms!.acceptedAt)).toBeGreaterThanOrEqual(before - 1000);
      expect((await WS.listWorkspaces(who)).map((w) => w.name)).toEqual(['No terms', 'Agreed']);
    } finally {
      delete process.env.TERMS_URL;
    }
  });

  it('has no admins without ADMIN_EMAILS (the oldest project is a customer\'s)', async () => {
    expect(await isAdmin(OWNER)).toBe(false);
    process.env.ADMIN_EMAILS = 'ops@example.com';
    try {
      expect(await isAdmin('ops@example.com')).toBe(true);
      expect((await call('GET', '/api/me', 'ops@example.com')).body.admin).toBe(true);
    } finally {
      delete process.env.ADMIN_EMAILS;
    }
  });

  it('moves an existing install\'s projects into their owners\' workspaces, without widening access', async () => {
    const legacy = randomUUID(), legacyOwner = 'old@example.com', legacyMember = 'oldmember@example.com';
    await query('INSERT INTO projects (id, name, write_key) VALUES ($1, $2, $3)', [legacy, 'old.com', `wk_${randomUUID().replace(/-/g, '')}`]);
    await query(`INSERT INTO project_members (project_id, email, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')`, [legacy, legacyOwner, legacyMember]);
    // the owner's other project in someone else's workspace must not decide where this one goes
    expect(await WS.backfillWorkspaces()).toBe(1);
    expect(await WS.backfillWorkspaces()).toBe(0);
    const [{ workspace_id }] = await query<{ workspace_id: string }>('SELECT workspace_id FROM projects WHERE id = $1', [legacy]);
    const ws = await WS.listWorkspaces(legacyOwner);
    expect(ws).toHaveLength(1);
    expect(ws[0]).toMatchObject({ id: workspace_id, name: "old's workspace", role: 'owner' });
    expect(events.map((e) => e.type)).toEqual(['Workspace Created']);
    // the old member keeps the project (and only it), through their project_members row
    expect((await P.listProjects(legacyMember)).map((p) => [p.id, p.role])).toEqual([[legacy, 'member']]);
    expect(await WS.listWorkspaces(legacyMember)).toEqual([]);
    expect((await call('GET', `/api/projects/${legacy}`, STRANGER)).status).toBe(404);
  });

  it('deletes a workspace with its projects (owners only)', async () => {
    expect((await call('DELETE', `/api/workspaces/${wid}`, ADMIN)).status).toBe(200); // ADMIN became an owner above
    events.length = 0;
    const other = await call('POST', '/api/workspaces', OWNER, { name: 'Doomed' });
    const doomed = await call('POST', '/api/projects', OWNER, { name: 'gone.com', workspaceId: other.body.id });
    await call('POST', `/api/workspaces/${other.body.id}/invites`, OWNER, { email: MEMBER });
    expect((await call('DELETE', `/api/workspaces/${other.body.id}`, MEMBER)).status).toBe(404);
    expect((await call('DELETE', `/api/workspaces/${other.body.id}`, OWNER)).status).toBe(200);
    expect((await call('GET', `/api/projects/${doomed.body.id}`, OWNER)).status).toBe(404);
    expect(await query('SELECT 1 FROM deleted_projects WHERE id = $1', [doomed.body.id])).toHaveLength(1);
    expect(await query('SELECT 1 FROM workspace_invites WHERE workspace_id = $1', [other.body.id])).toHaveLength(0);
    expect(events.at(-1)).toEqual({ type: 'Workspace Deleted', detail: { workspaceId: other.body.id, name: 'Doomed', by: OWNER } });
  });
});
