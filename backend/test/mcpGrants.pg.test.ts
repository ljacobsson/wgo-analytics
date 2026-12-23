/**
 * Approving AI assistants against PostgreSQL (own schema), in Workspaces mode: the consent page's checks, approvals
 * per workspace, what an approved assistant reaches over MCP (workspace switch, plan), revoking, and the rate limit.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/mcpGrants.pg.test.ts
 */
import { createHash } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { Client } from 'pg';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { McpAuthorizeInfo, McpGrant } from '../src/contract';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'mcp_grants_test';
const ORIGIN = 'https://wgo.example.com';
const MCP_URL = `${ORIGIN}/mcp`;
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

d('MCP approvals (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.WORKSPACES = 'true';
  process.env.USER_POOL_ID = 'eu-west-1_abc';
  process.env.EDGE_SECRET = 'edge';
  delete process.env.MCP_AUTH_FUNCTION;
  delete process.env.ADMIN_EMAILS;
  delete process.env.ALLOWED_EMAIL_DOMAINS;

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { setSetting, forgetSettings } = await import('../src/lib/installSettings');
  const { forgetLimits } = await import('../src/lib/limits');
  const MG = await import('../src/lib/mcpGrants');
  const WS = await import('../src/lib/workspaces');
  const P = await import('../src/lib/projects');
  const { mcpFetch, readScope } = await import('../src/lib/mcp/http');
  const api = (await import('../src/handlers/api')).handler;
  const mcpLambda = (await import('../src/handlers/mcp')).handler;
  const { sweepOwn } = await import('../src/handlers/mcpauth');
  const OA = await import('../src/lib/mcp/oauth');

  const OWNER = 'owner@example.com';
  const MEMBER = 'member@example.com';
  const STRANGER = 'stranger@example.com';
  const CLIENT = 'dcr_claude';
  const REDIRECT = 'http://localhost:33418/callback';

  const call = async (method: string, path: string, email: string, body?: unknown) => {
    const [rawPath, rawQueryString = ''] = path.split('?');
    const r = (await api({
      rawPath, rawQueryString, headers: { origin: ORIGIN }, isBase64Encoded: false,
      queryStringParameters: Object.fromEntries(new URLSearchParams(rawQueryString)),
      body: body === undefined ? undefined : JSON.stringify(body),
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) };
  };

  const authorizeQuery = (over: Record<string, string | null> = {}) => {
    const q = new URLSearchParams({
      response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT, state: 'st&ate', code_challenge: CHALLENGE, code_challenge_method: 'S256',
      scope: `${readScope(MCP_URL)} openid`, resource: MCP_URL,
    });
    for (const [k, v] of Object.entries(over)) if (v === null) q.delete(k); else q.set(k, v);
    return q.toString();
  };

  /** Calls a tool through the real MCP endpoint, as `email` with a token of client `clientId` (fake tokens). */
  const callTool = async (name: string, args: Record<string, unknown>, email = MEMBER, clientId = CLIENT) => {
    const res = await mcpFetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer wgo_at_${email}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      {
        publicOrigin: ORIGIN,
        auth: {
          verifier: { verifyAccessToken: async (token) => ({ token, clientId, scopes: [readScope(MCP_URL)], expiresAt: Math.floor(Date.now() / 1000) + 3600, resource: new URL(MCP_URL), extra: { email: token.replace(/^wgo_at_/, '') } }) },
          resolveEmail: async (info: AuthInfo) => String(info.extra?.email),
          resolveAccess: (info, e) => MG.resolveAccess(info.clientId, e),
          registration: { allow: async () => true, register: async () => 'x' },
          tokens: { exchange: async () => null, refresh: async () => null, revoke: async () => undefined },
        },
      },
    );
    if (res.status !== 200) return { status: res.status, isError: true, text: await res.text() };
    const body = await res.text();
    const msg = JSON.parse(body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    const result = msg.result as { content: Array<{ text: string }>; isError?: boolean };
    return { status: 200, isError: !!result.isError, text: result.content[0].text };
  };

  /** A client with a known id, from when WGO registered them with Cognito. */
  const saveClient = (uris: string[]) => query(`INSERT INTO mcp_clients (client_id, name, redirect_uris, source) VALUES ($1, 'Claude Code', $2::jsonb, 'wgo')`, [CLIENT, JSON.stringify(uris)]);

  let wa: string, wb: string, pa: string, pb: string;

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    await setSetting('mcp', { enabled: true, chosen: true, userPoolId: 'eu-west-1_abc', scopes: [readScope(MCP_URL)] }, 'dashboard');
    wa = (await WS.createWorkspace(OWNER, 'Alpha')).id;
    wb = (await WS.createWorkspace(OWNER, 'Beta')).id;
    await query(`INSERT INTO workspace_members (workspace_id, email, role) VALUES ($1, $2, 'member')`, [wa, MEMBER]);
    await query(`INSERT INTO workspace_members (workspace_id, email, role) VALUES ($1, $2, 'member')`, [wb, MEMBER]);
    pa = (await P.createProject(OWNER, 'alpha.example', wa)).id;
    pb = (await P.createProject(OWNER, 'beta.example', wb)).id;
    await saveClient(['http://localhost/callback']);
  });
  afterAll(async () => closeDb());

  it('checks the authorization request: code flow, PKCE S256, this server as the resource', () => {
    expect(() => MG.parseAuthorize(authorizeQuery({ response_type: 'token' }), MCP_URL)).toThrow(/response_type/);
    expect(() => MG.parseAuthorize(authorizeQuery({ code_challenge: null }), MCP_URL)).toThrow(/PKCE/);
    expect(() => MG.parseAuthorize(authorizeQuery({ code_challenge_method: 'plain' }), MCP_URL)).toThrow(/S256/);
    expect(() => MG.parseAuthorize(authorizeQuery({ resource: 'https://evil.example/mcp' }), MCP_URL)).toThrow(/resource/);
    expect(() => MG.parseAuthorize(`${authorizeQuery()}&client_id=other`, MCP_URL)).toThrow(/more than once/);
    const r = MG.parseAuthorize(authorizeQuery({ resource: null }), MCP_URL);
    // the token is bound to this server also when the client didn't say so
    expect(r).toEqual({ clientId: CLIENT, redirectUri: REDIRECT, state: 'st&ate', challenge: CHALLENGE, resource: MCP_URL });
  });

  it('describes the assistant and the workspaces it can be approved for', async () => {
    const r = await call('GET', `/api/mcp/authorize?${authorizeQuery()}`, MEMBER);
    expect(r.status).toBe(200);
    const info = r.body as McpAuthorizeInfo;
    expect(info).toMatchObject({ clientId: CLIENT, clientName: 'Claude Code', redirectUri: REDIRECT, redirectHost: 'localhost', local: true, approved: false });
    expect(info.workspaces).toEqual([
      { id: wa, name: 'Alpha', available: true, granted: false },
      { id: wb, name: 'Beta', available: true, granted: false },
    ]);
  });

  it('refuses unknown clients and redirect URIs the client never registered', async () => {
    expect((await call('GET', `/api/mcp/authorize?${authorizeQuery({ client_id: 'dcr_unknown' })}`, MEMBER)).status).toBe(400);
    const r = await call('GET', `/api/mcp/authorize?${authorizeQuery({ redirect_uri: 'https://evil.example/callback' })}`, MEMBER);
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('redirect_uri');
    // and no redirect to it on Deny either
    expect((await call('POST', '/api/mcp/consent', MEMBER, { query: authorizeQuery({ redirect_uri: 'https://evil.example/callback' }), allow: false })).status).toBe(400);
  });

  it('sends a Deny back to the assistant with access_denied and its state', async () => {
    const r = await call('POST', '/api/mcp/consent', MEMBER, { query: authorizeQuery(), allow: false });
    expect(r.status).toBe(200);
    const back = new URL(r.body.redirect);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('st&ate');
    expect(await MG.resolveAccess(CLIENT, MEMBER)).toBeNull();
  });

  it('answers 401 over MCP until the person approves the assistant', async () => {
    const r = await callTool('list_projects', {});
    expect(r.status).toBe(401);
  });

  it('approves only workspaces the person is in, and only with MCP on', async () => {
    expect((await call('POST', '/api/mcp/consent', MEMBER, { query: authorizeQuery(), allow: true, workspaceIds: [] })).status).toBe(400);
    expect((await call('POST', '/api/mcp/consent', STRANGER, { query: authorizeQuery(), allow: true, workspaceIds: [wa] })).status).toBe(404);
    await WS.setWorkspaceMcp(OWNER, wb, false);
    const off = await call('POST', '/api/mcp/consent', MEMBER, { query: authorizeQuery(), allow: true, workspaceIds: [wb] });
    expect(off.status).toBe(403);
    expect(off.body.error).toContain('Beta');
    await WS.setWorkspaceMcp(OWNER, wb, true);
  });

  it('records the approval and sends the person back to the assistant with a code', async () => {
    const r = await call('POST', '/api/mcp/consent', MEMBER, { query: authorizeQuery(), allow: true, workspaceIds: [wa] });
    expect(r.status).toBe(200);
    const back = new URL(r.body.redirect);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(Object.fromEntries(back.searchParams)).toEqual({ code: expect.stringMatching(/^wgo_ac_/), state: 'st&ate', iss: ORIGIN });
    const again = (await call('GET', `/api/mcp/authorize?${authorizeQuery()}`, MEMBER)).body as McpAuthorizeInfo;
    expect(again.approved).toBe(false); // on this computer: any program could be asking
    expect(again.workspaces!.find((w) => w.id === wa)!.granted).toBe(true);
  });

  it('reaches only the approved workspace\'s projects over MCP', async () => {
    const list = await callTool('list_projects', {});
    expect(list.isError).toBe(false);
    const body = JSON.parse(list.text);
    expect(body.projects.map((p: { id: string }) => p.id)).toEqual([pa]);
    expect(body.note).toContain('1 more project');
    expect((await callTool('get_install_snippet', { projectId: pa })).isError).toBe(false);
    const other = await callTool('get_install_snippet', { projectId: pb });
    expect(other.isError).toBe(true);
    expect(other.text).toContain('Project not found');
    // another person's approval doesn't count for you, nor one of another client
    expect((await callTool('list_projects', {}, OWNER)).status).toBe(401);
    expect((await callTool('list_projects', {}, MEMBER, 'dcr_other')).status).toBe(401);
  });

  it('stops reaching a workspace when its admins turn MCP off, or its plan leaves it out', async () => {
    await WS.setWorkspaceMcp(OWNER, wa, false);
    expect(JSON.parse((await callTool('list_projects', {})).text).projects).toEqual([]);
    expect((await call('GET', `/api/workspaces/${wa}`, MEMBER)).body.mcpEnabled).toBe(false);
    await WS.setWorkspaceMcp(OWNER, wa, true);
    // members can't flip the switch
    expect((await call('PATCH', `/api/workspaces/${wa}/mcp`, MEMBER, { enabled: false })).status).toBe(403);

    await query('UPDATE workspaces SET limits = $2::jsonb WHERE id = $1', [wa, JSON.stringify({ monthlySignals: null, projects: null, seats: null, retentionDays: null, features: { mcp: false } })]);
    forgetLimits();
    expect(JSON.parse((await callTool('list_projects', {})).text).projects).toEqual([]);
    const info = (await call('GET', `/api/mcp/authorize?${authorizeQuery()}`, MEMBER)).body as McpAuthorizeInfo;
    expect(info.workspaces!.find((w) => w.id === wa)!.available).toBe(false);
    expect(info.approved).toBe(false); // nothing it reaches: the page asks again
    await query('UPDATE workspaces SET limits = NULL WHERE id = $1', [wa]);
    forgetLimits();
    expect(JSON.parse((await callTool('list_projects', {})).text).projects.map((p: { id: string }) => p.id)).toEqual([pa]);
  });

  it('creates projects only in an approved workspace', async () => {
    // the member administers no workspace; the owner approves the same client for Beta only
    await call('POST', '/api/mcp/consent', OWNER, { query: authorizeQuery(), allow: true, workspaceIds: [wb] });
    const denied = await callTool('create_project', { name: 'gamma.example', workspaceId: wa }, OWNER);
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('approved');
    const made = await callTool('create_project', { name: 'gamma.example' }, OWNER); // the one usable workspace
    expect(made.isError).toBe(false);
    expect((await P.getProject(OWNER, JSON.parse(made.text).project.id)).workspaceId).toBe(wb);
  });

  it('lists approvals: your own, and for workspace admins everyone\'s in the workspace', async () => {
    const mine = (await call('GET', '/api/mcp/grants', MEMBER)).body as McpGrant[];
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ clientId: CLIENT, clientName: 'Claude Code', email: MEMBER, redirectHost: 'localhost', workspaceIds: [wa] });
    expect((await call('GET', `/api/mcp/grants?workspace=${wa}`, MEMBER)).status).toBe(403);
    const inA = (await call('GET', `/api/mcp/grants?workspace=${wa}`, OWNER)).body as McpGrant[];
    expect(inA.map((g) => g.email)).toEqual([MEMBER]);
    const inB = (await call('GET', `/api/mcp/grants?workspace=${wb}`, OWNER)).body as McpGrant[];
    expect(inB.map((g) => g.email)).toEqual([OWNER]);
  });

  it('revokes: people their own, workspace admins anyone\'s for their workspace', async () => {
    expect((await call('DELETE', `/api/mcp/grants/${CLIENT}?email=${OWNER}`, MEMBER)).status).toBe(403);
    expect((await call('DELETE', `/api/mcp/grants/${CLIENT}?workspace=${wa}&email=${MEMBER}`, MEMBER)).status).toBe(403);
    expect((await call('DELETE', `/api/mcp/grants/${CLIENT}?workspace=${wa}&email=${MEMBER}`, OWNER)).status).toBe(200);
    MG.forgetGrants();
    expect(await MG.resolveAccess(CLIENT, MEMBER)).toBeNull();
    expect((await callTool('list_projects', {})).status).toBe(401);
    expect((await call('DELETE', `/api/mcp/grants/${CLIENT}`, OWNER)).status).toBe(200);
    expect((await call('DELETE', `/api/mcp/grants/${CLIENT}`, OWNER)).status).toBe(404);
    // with no approval left, the client itself goes (the MCP auth function deletes it from the user pool)
    expect(await MG.getClient(CLIENT)).toBeNull();
  });

  it('rate-limits registrations per IP and for everyone', async () => {
    const at = new Date('2026-12-18T10:30:00Z');
    for (let i = 0; i < MG.REGISTRATIONS_PER_IP; i++) expect(await MG.allowRegistration('203.0.113.9', at)).toBe(true);
    expect(await MG.allowRegistration('203.0.113.9', at)).toBe(false);
    expect(await MG.allowRegistration('203.0.113.9', new Date('2026-12-18T11:00:00Z'))).toBe(true); // the next hour
    expect(await MG.allowRegistration('198.51.100.1', at)).toBe(true);
  });

  it('outside Workspaces mode, approves all of the person\'s projects, and asks again after the mode changes', async () => {
    await saveClient(['http://localhost/callback']);
    process.env.WORKSPACES = 'false';
    try {
      const res = await call('GET', `/api/mcp/authorize?${authorizeQuery()}`, STRANGER);
      expect(res.body).toMatchObject({ clientId: CLIENT });
      const info = res.body as McpAuthorizeInfo;
      expect(info.workspaces).toBeNull();
      expect((await call('POST', '/api/mcp/consent', STRANGER, { query: authorizeQuery(), allow: true })).status).toBe(200);
      expect(await MG.resolveAccess(CLIENT, STRANGER)).not.toBeNull();
      MG.forgetGrants();
    } finally {
      process.env.WORKSPACES = 'true';
    }
    // an all-projects approval means nothing once projects belong to workspaces
    expect(await MG.resolveAccess(CLIENT, STRANGER)).toBeNull();
  });

  describe('codes and tokens', () => {
    const at = new Date('2026-12-22T12:00:00Z');
    const later = (ms: number) => new Date(at.getTime() + ms);
    const who = { clientId: 'wgo_c', email: MEMBER, username: 'user-1', resource: MCP_URL };
    const code = () => OA.issueCode({ ...who, redirectUri: REDIRECT, challenge: CHALLENGE }, at);
    const good = (c: string) => ({ code: c, clientId: who.clientId, redirectUri: REDIRECT, verifier: VERIFIER });
    const yes = async () => true;
    const tokens = async () => (await OA.exchangeCode(good(await code()), at))!;
    const refresh = (refreshToken: string, ms: number, clientId = who.clientId, approved = yes) => OA.refresh({ refreshToken, clientId }, approved, later(ms));

    it('exchanges a code only for its client, redirect URI and verifier, within a minute', async () => {
      const c = await code();
      expect(await OA.exchangeCode({ ...good(c), clientId: 'wgo_other' }, at)).toBeNull();
      expect(await OA.exchangeCode({ ...good(c), redirectUri: 'http://localhost:1/callback' }, at)).toBeNull();
      expect(await OA.exchangeCode({ ...good(c), verifier: 'w'.repeat(43) }, at)).toBeNull();
      expect(await OA.exchangeCode({ ...good(c), verifier: 'short' }, at)).toBeNull();
      expect(await OA.exchangeCode(good('wgo_ac_unknown'), at)).toBeNull();
      expect(await OA.exchangeCode(good(c), later(OA.CODE_TTL_MS + 1))).toBeNull();
      const t = (await OA.exchangeCode(good(c), at))!; // failed attempts didn't use it up
      expect(await OA.verifyAccessToken(t.accessToken, at)).toMatchObject(who);
      expect(await OA.verifyAccessToken(t.accessToken, later(OA.ACCESS_TTL_MS + 1))).toBeNull();
      expect(await OA.verifyAccessToken(t.refreshToken, at)).toBeNull(); // a refresh token is no access token
      expect(await OA.refresh({ refreshToken: t.accessToken, clientId: who.clientId }, yes, at)).toBeNull(); // nor the other way
    });

    it('takes the tokens back when a code is used twice', async () => {
      const c = await code();
      const t = (await OA.exchangeCode(good(c), at))!;
      expect(await OA.exchangeCode(good(c), at)).toBeNull();
      expect(await OA.verifyAccessToken(t.accessToken, at)).toBeNull();
      expect(await refresh(t.refreshToken, 0)).toBeNull();
    });

    it('gives tokens at most once to exchanges at the same moment', async () => {
      const c = await code();
      const all = await Promise.all(Array.from({ length: 4 }, () => OA.exchangeCode(good(c), at)));
      expect(all.filter(Boolean).length).toBe(1);
    });

    it('stores only hashes', async () => {
      const t = await tokens();
      const rows = JSON.stringify([await query('SELECT * FROM mcp_tokens'), await query('SELECT * FROM mcp_codes')]);
      expect(rows).not.toContain(t.accessToken);
      expect(rows).not.toContain(t.refreshToken);
      expect(rows).not.toMatch(/wgo_(at|rt|ac)_/);
    });

    it('replaces refresh tokens, with a minute\'s grace, and ends the family when an old one comes back later', async () => {
      const a = await tokens();
      const b = (await refresh(a.refreshToken, 1000))!;
      const parallel = (await refresh(a.refreshToken, 30_000))!;
      expect(b.refreshToken).not.toBe(parallel.refreshToken);
      expect(await OA.verifyAccessToken(b.accessToken, later(2000))).not.toBeNull();
      const other = await tokens();
      expect(await refresh(a.refreshToken, 1000 + OA.REFRESH_GRACE_MS + 1)).toBeNull();
      expect(await OA.verifyAccessToken(b.accessToken, later(2000))).toBeNull();
      expect(await refresh(parallel.refreshToken, 62_000)).toBeNull();
      expect(await OA.verifyAccessToken(other.accessToken, at)).not.toBeNull(); // another approval's
    });

    it('refreshes only for its client, while approved and not expired', async () => {
      const t = await tokens();
      expect(await refresh(t.refreshToken, 0, 'wgo_other')).toBeNull();
      expect(await refresh(t.refreshToken, 0, who.clientId, async () => false)).toBeNull();
      expect(await refresh(t.refreshToken, OA.REFRESH_TTL_MS + 1)).toBeNull();
      const next = (await refresh(t.refreshToken, OA.REFRESH_TTL_MS - 1))!;
      expect(await refresh(next.refreshToken, OA.REFRESH_TTL_MS + 1000)).not.toBeNull(); // counted from the last use
    });

    it('revokes for the token\'s own client', async () => {
      const t = await tokens();
      await OA.revokeToken(t.refreshToken, 'wgo_other');
      expect(await OA.verifyAccessToken(t.accessToken, at)).not.toBeNull();
      await OA.revokeToken(t.refreshToken, who.clientId);
      expect(await OA.verifyAccessToken(t.accessToken, at)).toBeNull();
    });

    it('sweeps expired codes and tokens, and own clients nobody approved', async () => {
      const id = await MG.registerClient({ name: 'New', redirectUris: [REDIRECT] });
      const old = await MG.registerClient({ name: 'Old', redirectUris: [REDIRECT] });
      const kept = await MG.registerClient({ name: 'Approved', redirectUris: [REDIRECT] });
      await query(`UPDATE mcp_clients SET created_at = now() - interval '2 days' WHERE client_id IN ($1, $2)`, [old, kept]);
      await query(`INSERT INTO mcp_grants (client_id, email, workspace_ids, all_projects, redirect_uri) VALUES ($1, $2, '[]', false, $3)`, [kept, STRANGER, REDIRECT]);
      await sweepOwn(new Date());
      expect((await MG.getClient(id))?.name).toBe('New');
      expect(await MG.getClient(old)).toBeNull();
      expect((await MG.getClient(kept))?.name).toBe('Approved');
      await tokens();
      await OA.sweepExpired(later(OA.REFRESH_TTL_MS * 3));
      expect(await query('SELECT hash FROM mcp_tokens')).toHaveLength(0);
      expect(await query('SELECT hash FROM mcp_codes')).toHaveLength(0);
    });
  });

  it('connects an assistant through the real handlers: register, approve, exchange, call, refresh, disconnect', async () => {
    const user = { enabled: true };
    const send = vi.spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation((async (cmd: { input: { Username: string } }) =>
      ({ Enabled: user.enabled, UserAttributes: [{ Name: 'email', Value: cmd.input.Username }] })) as never);
    try {
      const mcp = async (method: string, path: string, body: string, headers: Record<string, string> = {}) => {
        const r = await mcpLambda({
          rawPath: path, rawQueryString: '', body, isBase64Encoded: false,
          headers: { 'x-forwarded-host': 'wgo.example.com', 'x-wgo-edge': 'edge', ...headers },
          requestContext: { domainName: 'api.example.com', http: { method, sourceIp: '192.0.2.7' } },
        } as unknown as APIGatewayProxyEventV2);
        return { status: r.statusCode!, headers: r.headers!, body: r.body?.startsWith('{') ? JSON.parse(r.body) : {} };
      };
      const form = { 'content-type': 'application/x-www-form-urlencoded' };
      const list = (token: string) => mcp('POST', '/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${token}` });

      const reg = await mcp('POST', '/mcp/register', JSON.stringify({ client_name: 'Web', redirect_uris: ['https://web.example/cb'] }), { 'content-type': 'application/json' });
      expect(reg.status).toBe(201);
      const over = { client_id: reg.body.client_id, redirect_uri: 'https://web.example/cb' };
      const ok = await call('POST', '/api/mcp/consent', MEMBER, { query: authorizeQuery(over), allow: true, workspaceIds: [wa] });
      const code = new URL(ok.body.redirect).searchParams.get('code')!;
      expect(((await call('GET', `/api/mcp/authorize?${authorizeQuery(over)}`, MEMBER)).body as McpAuthorizeInfo).approved).toBe(true); // a website: straight on

      const t = await mcp('POST', '/mcp/token', new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, resource: MCP_URL, ...over }).toString(), form);
      expect(t.status).toBe(200);
      expect((await list(t.body.access_token)).status).toBe(200);
      expect((await list('wgo_at_made-up')).status).toBe(401);
      const renew = (refresh_token: string) => mcp('POST', '/mcp/token', new URLSearchParams({ grant_type: 'refresh_token', refresh_token, client_id: over.client_id }).toString(), form);
      const t2 = await renew(t.body.refresh_token);
      expect(t2.status).toBe(200);
      expect((await list(t2.body.access_token)).status).toBe(200);

      expect((await call('DELETE', `/api/mcp/grants/${over.client_id}`, MEMBER)).status).toBe(200);
      expect((await list(t2.body.access_token)).status).toBe(401);
      expect((await renew(t2.body.refresh_token)).body.error).toBe('invalid_grant');
      expect(await MG.getClient(over.client_id)).toBeNull();
    } finally {
      send.mockRestore();
    }
  });

  it('refuses consent while MCP is off for the install', async () => {
    await setSetting('mcp', { enabled: false, chosen: true, userPoolId: 'eu-west-1_abc', scopes: [readScope(MCP_URL)] }, 'dashboard');
    forgetSettings();
    expect((await call('GET', `/api/mcp/authorize?${authorizeQuery()}`, MEMBER)).status).toBe(403);
  });
});
