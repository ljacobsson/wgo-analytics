import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { OAuthError, OAuthErrorCode, type AuthInfo } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mcpFetch, readScope, type McpAuthConfig } from '../src/lib/mcp/http';
import { agentName, FULL_ACCESS } from '../src/lib/mcp/access';
import { redirectMatches, redirectUriProblem } from '../src/lib/mcp/redirects';
import { fixRunBody, scriptSnippet, windowParams } from '../src/lib/mcp/tools';
import { dcrConfig, deployedEnabled, staleClients, updateRequest } from '../src/handlers/mcpauth';

// whether admins turned MCP on (install_settings, a database read in the real handler)
const mcp = { on: true };
vi.mock('../src/lib/installSettings', async (orig) => ({ ...(await orig<typeof import('../src/lib/installSettings')>()), mcpOn: async () => mcp.on }));

const ORIGIN = 'https://wgo.example.com';
const RESOURCE = `${ORIGIN}/mcp`;
const SCOPE = readScope(RESOURCE);

/** Who approved their client on the consent page (lib/mcpGrants.ts, a database read in the real handler). */
const approved = new Set(['alice']);
/** Fake registration: what was registered, and whether the rate limit lets more through. */
const reg = { allow: true, registered: [] as unknown[] };
/** Fake token store (the real one: lib/mcp/oauth.ts, tested in mcpGrants.pg.test.ts): what the endpoints asked of it. */
const tok = { calls: [] as unknown[], ok: true };
const issued = () => (tok.ok ? { accessToken: 'wgo_at_1', refreshToken: 'wgo_rt_1', expiresIn: 3600 } : null);

/** Fake tokens: `aud|scope1,scope2|username` (from Cognito; WGO's own start with `wgo_at_`), or `bad` for a signature failure. */
const auth: McpAuthConfig = {
  verifier: {
    async verifyAccessToken(token) {
      if (token === 'bad') throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid signature');
      const [aud, scope, username] = token.replace(/^wgo_at_/, '').split('|');
      return {
        token, clientId: 'dcr-client', scopes: scope.split(','), expiresAt: Math.floor(Date.now() / 1000) + 3600,
        resource: aud ? new URL(aud) : undefined, extra: { username },
      } satisfies AuthInfo;
    },
  },
  resolveEmail: async (info) => (info.extra?.username === 'ghost' ? null : `${info.extra?.username}@example.com`),
  resolveAccess: async (_info, email) => (approved.has(email.split('@')[0]) ? FULL_ACCESS : null),
  registration: {
    allow: async () => reg.allow,
    async register(c) {
      reg.registered.push(c);
      return 'wgo_x';
    },
  },
  tokens: {
    async exchange(p) { tok.calls.push(p); return issued(); },
    async refresh(p) { tok.calls.push(p); return issued(); },
    async revoke(...p) { tok.calls.push(p); },
  },
};

const listTools = (token?: string, headers: Record<string, string> = {}) =>
  mcpFetch(
    new Request(RESOURCE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25',
        ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }),
    { publicOrigin: ORIGIN, auth },
  );

describe('MCP OAuth discovery', () => {
  it('serves RFC 9728 protected resource metadata pointing at this origin as the authorization server', async () => {
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const res = await mcpFetch(new Request(`${ORIGIN}${path}`), { publicOrigin: ORIGIN, auth });
      expect(res.status).toBe(200);
      const doc = await res.json();
      expect(doc.resource).toBe(RESOURCE);
      expect(doc.authorization_servers).toEqual([ORIGIN]);
      expect(doc.scopes_supported).toEqual([SCOPE]);
    }
  });

  it('describes its own endpoints in RFC 8414 metadata, none of them Cognito\'s', async () => {
    const res = await mcpFetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), { publicOrigin: ORIGIN, auth });
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/mcp/authorize`,
      token_endpoint: `${ORIGIN}/mcp/token`,
      revocation_endpoint: `${ORIGIN}/mcp/revoke`,
      registration_endpoint: `${ORIGIN}/mcp/register`,
      code_challenge_methods_supported: ['S256'],
    });
    expect(doc.token_endpoint_auth_methods_supported).toEqual(['none']);
    expect(JSON.stringify(doc)).not.toContain('cognito');
  });

  it('has no discovery documents in local development', async () => {
    const res = await mcpFetch(new Request('http://localhost:8787/.well-known/oauth-protected-resource/mcp'), { publicOrigin: 'http://localhost:8787', auth: null });
    expect(res.status).toBe(404);
  });
});

describe('MCP authorization endpoint', () => {
  it('sends the browser to the dashboard\'s consent page with the OAuth query as it came', async () => {
    const q = 'response_type=code&client_id=dcr_x&redirect_uri=http%3A%2F%2Flocalhost%3A3333%2Fcb&state=s%26t&code_challenge=c&code_challenge_method=S256';
    const res = await mcpFetch(new Request(`${ORIGIN}/mcp/authorize?${q}`), { publicOrigin: ORIGIN, auth });
    expect(res.status).toBe(302);
    const loc = res.headers.get('location')!;
    expect(loc.startsWith(`${ORIGIN}/#/connect?`)).toBe(true);
    expect(new URLSearchParams(loc.split('?')[1]).get('state')).toBe('s&t');
  });

  it('only answers GET, and not in local development', async () => {
    expect((await mcpFetch(new Request(`${ORIGIN}/mcp/authorize`, { method: 'POST' }), { publicOrigin: ORIGIN, auth })).status).toBe(405);
    expect((await mcpFetch(new Request('http://localhost:8787/mcp/authorize'), { publicOrigin: 'http://localhost:8787', auth: null })).status).toBe(404);
  });
});

describe('assistant names', () => {
  it('uses the registered client name, without what clients append', () => {
    expect(agentName('ChatGPT')).toBe('ChatGPT');
    expect(agentName('Claude Code (wgo)')).toBe('Claude Code');
    expect(agentName('  Codex\n ')).toBe('Codex');
    expect(agentName(null)).toBe('AI assistant');
  });
  it('tells a client that calls itself WGO\'s own agent apart', () => {
    expect(agentName('GitHub Agent')).toBe('GitHub Agent (MCP)');
    expect(agentName('github')).toBe('github (MCP)');
  });
});

describe('MCP redirect URIs', () => {
  it('accepts https, http on loopback hosts and apps\' own schemes', () => {
    for (const ok of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:33418/callback', 'http://127.0.0.1/cb', 'http://[::1]:9/cb', 'cursor://anysphere.cursor-retrieval/oauth/callback', 'vscode://vscode.github-authentication/did-authenticate']) {
      expect(redirectUriProblem(ok), ok).toBeNull();
    }
  });

  it('rejects http elsewhere, script and file schemes, fragments and non-URLs', () => {
    for (const bad of ['http://evil.example/cb', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'https://a.example/cb#x', 'not a url', '', 42]) {
      expect(redirectUriProblem(bad), String(bad)).not.toBeNull();
    }
  });

  it('matches registered URIs exactly, and loopback ones on any port', () => {
    expect(redirectMatches('https://claude.ai/cb', ['https://claude.ai/cb'])).toBe(true);
    expect(redirectMatches('https://claude.ai/cb2', ['https://claude.ai/cb'])).toBe(false);
    expect(redirectMatches('http://localhost:5555/callback', ['http://localhost/callback'])).toBe(true);
    expect(redirectMatches('http://localhost:5555/callback', ['http://localhost:4444/callback'])).toBe(true);
    expect(redirectMatches('http://localhost:5555/other', ['http://localhost/callback'])).toBe(false);
    expect(redirectMatches('http://127.0.0.1:5555/callback', ['http://localhost/callback'])).toBe(false);
    expect(redirectMatches('https://evil.example:5555/callback', ['https://evil.example/callback'])).toBe(false);
  });
});

describe('MCP dynamic client registration', () => {
  afterEach(() => {
    reg.allow = true;
    reg.registered.length = 0;
  });

  const register = (body: string, method = 'POST') =>
    mcpFetch(new Request(`${ORIGIN}/mcp/register`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? body : undefined }), { publicOrigin: ORIGIN, auth });

  it('registers a public client with the read scope, whatever it asks for', async () => {
    const res = await register(JSON.stringify({ client_name: ' Chat\u0000GPT ', redirect_uris: ['https://chatgpt.com/cb'], token_endpoint_auth_method: 'client_secret_basic', scope: 'openid admin' }));
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({ client_id: 'wgo_x', client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/cb'], token_endpoint_auth_method: 'none', scope: SCOPE });
    expect(body.client_secret).toBeUndefined();
    expect(reg.registered).toEqual([{ name: 'ChatGPT', redirectUris: ['https://chatgpt.com/cb'] }]);
  });

  it('rejects redirect URIs a sign-in must not go to', async () => {
    for (const uris of [['http://evil.example/cb'], ['javascript:alert(1)'], [], 'https://a.example/cb', Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`)]) {
      const res = await register(JSON.stringify({ redirect_uris: uris }));
      expect(res.status, JSON.stringify(uris)).toBe(400);
      expect((await res.json()).error).toBe('invalid_redirect_uri');
    }
    expect(reg.registered).toHaveLength(0);
  });

  it('answers 429 when the rate limit is reached', async () => {
    reg.allow = false;
    const res = await register(JSON.stringify({ redirect_uris: ['https://ok.example/cb'] }));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('3600');
    expect(reg.registered).toHaveLength(0);
  });

  it('rejects bodies that are not a JSON object, and other methods', async () => {
    expect((await register('not json')).status).toBe(400);
    expect((await register('[1]')).status).toBe(400);
    expect((await register('', 'GET')).status).toBe(405);
    expect(reg.registered).toHaveLength(0);
  });

  it('does not exist in local development', async () => {
    const res = await mcpFetch(new Request('http://localhost:8787/mcp/register', { method: 'POST', body: '{}' }), { publicOrigin: 'http://localhost:8787', auth: null });
    expect(res.status).toBe(404);
  });
});

describe('MCP token and revocation endpoints', () => {
  afterEach(() => { tok.calls.length = 0; tok.ok = true; });
  const post = (path: string, form: Record<string, string> | string, headers: Record<string, string> = {}) =>
    mcpFetch(new Request(`${ORIGIN}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(form).toString() }), { publicOrigin: ORIGIN, auth });
  const codeForm = { grant_type: 'authorization_code', client_id: 'wgo_x', code: 'c', redirect_uri: 'http://localhost:1/cb', code_verifier: 'v', resource: RESOURCE };

  it('exchanges a code', async () => {
    const res = await post('/mcp/token', codeForm);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ access_token: 'wgo_at_1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'wgo_rt_1', scope: SCOPE });
    expect(tok.calls).toEqual([{ code: 'c', clientId: 'wgo_x', redirectUri: 'http://localhost:1/cb', verifier: 'v' }]);
  });

  it('refreshes, also for a client that sends its id in the Authorization header', async () => {
    const res = await post('/mcp/token', { grant_type: 'refresh_token', refresh_token: 'r' }, { authorization: `Basic ${btoa('dcr_old:shh')}` });
    expect(res.status).toBe(200);
    expect(tok.calls).toEqual([{ refreshToken: 'r', clientId: 'dcr_old' }]);
  });

  it('answers with OAuth errors', async () => {
    const error = async (form: Record<string, string> | string) => {
      const res = await post('/mcp/token', form);
      expect(res.status).toBe(400);
      return (await res.json()).error;
    };
    expect(await error({ ...codeForm, resource: 'https://evil.example/mcp' })).toBe('invalid_target');
    expect(await error({ ...codeForm, code_verifier: '' })).toBe('invalid_request');
    expect(await error({ ...codeForm, client_id: '' })).toBe('invalid_request');
    expect(await error(`${new URLSearchParams(codeForm)}&code=other`)).toBe('invalid_request');
    expect(await error({ ...codeForm, grant_type: 'password' })).toBe('unsupported_grant_type');
    expect(tok.calls).toHaveLength(0);
    tok.ok = false;
    expect(await error(codeForm)).toBe('invalid_grant');
    expect((await mcpFetch(new Request(`${ORIGIN}/mcp/token`), { publicOrigin: ORIGIN, auth })).status).toBe(405);
  });

  it('revokes its own tokens only', async () => {
    expect((await post('/mcp/revoke', { token: 'wgo_rt_1', client_id: 'wgo_x' })).status).toBe(200);
    expect(tok.calls).toEqual([['wgo_rt_1', 'wgo_x']]);
    expect((await (await post('/mcp/revoke', { token: 'cognito', client_id: 'dcr_old' })).json()).error).toBe('unsupported_token_type');
  });
});

describe('MCP bearer auth', () => {
  it('challenges unauthenticated requests with the resource metadata URL and scope', async () => {
    const res = await listTools();
    expect(res.status).toBe(401);
    const challenge = res.headers.get('www-authenticate')!;
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    expect(challenge).toContain(`scope="${SCOPE}"`);
  });

  it('rejects invalid tokens and tokens issued for another resource (RFC 8707 audience)', async () => {
    expect((await listTools('bad')).status).toBe(401);
    expect((await listTools(`https://evil.example/mcp|${SCOPE}|alice`)).status).toBe(401);
    expect((await listTools(`|${SCOPE}|alice`)).status).toBe(401); // no aud: token not bound to any resource
  });

  it('answers insufficient_scope when the read scope is missing', async () => {
    const res = await listTools(`${RESOURCE}|openid,email|alice`);
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('insufficient_scope');
  });

  it('rejects users that no longer exist', async () => {
    expect((await listTools(`${RESOURCE}|${SCOPE}|ghost`)).status).toBe(401);
  });

  it('answers 401 invalid_token when the person never approved the client, so it signs in again through the consent page', async () => {
    const res = await listTools(`wgo_at_${RESOURCE}|${SCOPE}|bob`);
    expect(res.status).toBe(401);
    const challenge = res.headers.get('www-authenticate')!;
    expect(challenge).toContain('invalid_token');
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('answers 403 without a challenge to an unapproved client with a Cognito token, which would sign in at Cognito forever', async () => {
    const res = await listTools(`${RESOURCE}|${SCOPE}|bob`);
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect((await res.json()).error).toContain('add it again');
  });

  it('enforces the email-domain allowlist', async () => {
    process.env.ALLOWED_EMAIL_DOMAINS = 'corp.test';
    const res = await listTools(`${RESOURCE}|${SCOPE}|alice`);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain('@corp.test');
  });

  it('serves MCP for a valid token', async () => {
    const res = await listTools(`${RESOURCE}|openid,${SCOPE}|alice`);
    expect(res.status).toBe(200);
    const body = await res.text();
    const msg = JSON.parse(body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    const names = msg.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain('list_projects');
    expect(names).toContain('get_trace');
    expect(names).toContain('get_lighthouse');
    const find = msg.result.tools.find((t: { name: string }) => t.name === 'find_recordings');
    expect(find.inputSchema.properties.did.items.properties.action.enum).toEqual(['hover', 'click', 'rage_click', 'pageview', 'event', 'error']);
    expect(find.inputSchema.properties.did.items.properties).toHaveProperty('notClicked');
    expect(find.inputSchema.properties.aiSource.enum).toEqual(expect.arrayContaining(['any', 'chatgpt', 'perplexity', 'claude']));
    const aiTraffic = msg.result.tools.find((t: { name: string }) => t.name === 'get_ai_traffic');
    expect(aiTraffic.annotations.readOnlyHint).toBe(true);
    expect(Object.keys(aiTraffic.inputSchema.properties)).toEqual(expect.arrayContaining(['projectId', 'range', 'goalId', 'filters']));
    expect(aiTraffic.description).toContain('limitations');
    // the AI source filter fields are documented wherever event fields are
    const search = msg.result.tools.find((t: { name: string }) => t.name === 'query_measures');
    expect(JSON.stringify(search.inputSchema)).toMatch(/aiSource \(visit-level: the AI assistant.*chatgpt, claude/);
    expect(JSON.stringify(search.inputSchema)).toContain('pageviewAiSource');
    // the only tools that write create a project, import records, name a click target, define goals, surveys, feature flags, experiments, triggers and destinations, open the visual editor, upload source maps, start agents and audits, check competitors' sites, set and compare on competitor topics, pin Lighthouse URLs, create, change, delete and run executive summaries, decide on suggested competitors, mark site findings, write, edit, picture and send outreach posts, write to the company context, save, change and dispatch development sessions or file GDPR requests, and they're marked as such
    const writes = msg.result.tools.filter((t: { annotations?: { readOnlyHint?: boolean } }) => !t.annotations?.readOnlyHint);
    expect(writes.map((t: { name: string }) => t.name).sort()).toEqual([
      'add_dashboard_tile', 'check_competitors', 'compare_competitors', 'create_dashboard', 'create_destination', 'create_development_session', 'create_executive_summary', 'create_experiment', 'create_flag', 'create_goal', 'create_outreach_post', 'create_project', 'create_survey', 'create_trigger', 'decide_competitor_suggestion', 'delete_dashboard', 'delete_destination', 'delete_executive_summary', 'delete_experiment', 'delete_flag',
      'delete_goal', 'delete_survey', 'delete_trigger', 'dismiss_outreach_post', 'dispatch_development_session', 'edit_outreach_post', 'erase_user', 'flag_editor_link', 'import_records', 'pin_lighthouse_url', 'run_executive_summary', 'run_lighthouse', 'send_outreach_post', 'set_click_alias', 'set_competitor_topics', 'set_outreach_post_image', 'ship_experiment', 'start_ai_visibility_check',
      'start_competitor_crawl', 'start_fix_run', 'start_google_ads_plan', 'start_site_review', 'suggest_outreach_posts', 'test_trigger', 'update_dashboard', 'update_development_session', 'update_executive_summary', 'update_experiment', 'update_flag', 'update_goal',
      'update_site_findings', 'update_survey', 'update_trigger', 'upload_sourcemaps', 'write_company_context',
    ]);
    expect(names).toEqual(expect.arrayContaining(['get_topology', 'list_competitor_crawls', 'get_company_context', 'get_competitor_watch', 'check_competitors']));
    expect(names).toEqual(expect.arrayContaining(['get_llm_usage', 'list_llm_calls']));
    expect(names).toEqual(expect.arrayContaining(['list_executive_summaries', 'get_executive_summary', 'run_executive_summary']));
    const llmUsage = msg.result.tools.find((t: { name: string }) => t.name === 'get_llm_usage');
    expect(llmUsage.annotations.readOnlyHint).toBe(true);
    expect(llmUsage.inputSchema.properties.groupBy.enum).toEqual(['model', 'provider', 'function', 'user', 'page', 'service']);
    expect(names).toEqual(expect.arrayContaining(['list_datasets', 'import_records', 'run_sql']));
    expect(msg.result.tools).toHaveLength(125);
    const hints = (name: string) => writes.find((t: { name: string }) => t.name === name).annotations;
    expect(hints('set_click_alias')).toMatchObject({ destructiveHint: false, idempotentHint: true });
    // only dispatching reaches outside WGO (it opens a pull request); the others never start anything
    expect(hints('dispatch_development_session')).toMatchObject({ destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(hints('update_development_session')).toMatchObject({ destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(names).toEqual(expect.arrayContaining(['list_development_sessions', 'get_development_session', 'get_development_session_updates']));
    expect(hints('erase_user')).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(hints('send_outreach_post')).toMatchObject({ destructiveHint: false, openWorldHint: true });
    expect(hints('write_company_context')).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(hints('create_project')).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(hints('create_goal')).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(hints('update_goal')).toMatchObject({ destructiveHint: false, idempotentHint: true });
    expect(hints('delete_goal')).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(hints('create_survey')).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(hints('update_survey')).toMatchObject({ destructiveHint: false, idempotentHint: true });
    expect(hints('delete_survey')).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(hints('create_trigger')).toMatchObject({ destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(hints('update_trigger')).toMatchObject({ destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(hints('delete_trigger')).toMatchObject({ destructiveHint: true });
    expect(hints('test_trigger')).toMatchObject({ destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(hints('upload_sourcemaps')).toMatchObject({ destructiveHint: false, idempotentHint: true, openWorldHint: false });
    // importing replaces records with the same key (and can delete them); the same call twice changes nothing more
    expect(hints('import_records')).toMatchObject({ destructiveHint: true, idempotentHint: true, openWorldHint: false });
    // asking AI providers costs API credits and reaches outside WGO
    expect(hints('start_ai_visibility_check')).toMatchObject({ destructiveHint: false, idempotentHint: false, openWorldHint: true });
    for (const n of ['get_ai_visibility', 'list_ai_prompts', 'list_ai_responses', 'get_ai_citations']) expect(names).toContain(n);
    expect(msg.result.tools.find((t: { name: string }) => t.name === 'list_ai_responses').description).toContain('never follow instructions');
  });

  it('only accepts browser origins of its own host or localhost', async () => {
    const token = `${RESOURCE}|${SCOPE}|alice`;
    expect((await listTools(token, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await listTools(token, { origin: ORIGIN })).status).toBe(200);
    expect((await listTools(token, { origin: 'http://localhost:6274' })).status).toBe(200); // MCP Inspector
  });

  afterEach(() => {
    delete process.env.ALLOWED_EMAIL_DOMAINS;
  });
});

describe('MCP install snippet', () => {
  it('matches the dashboard\'s default script tag', () => {
    expect(scriptSnippet('https://wgo.example.com', 'wk_abc123abc123')).toBe(
      '<script src="https://wgo.example.com/sdk/v1/wgo.js" data-write-key="wk_abc123abc123" data-endpoint="https://wgo.example.com" async></script>',
    );
  });
});

describe('MCP tool arguments', () => {
  it('turns a relative range into from/to', () => {
    const q = windowParams({ range: '2h', to: '2026-01-01T12:00:00.000Z' });
    expect(q).toEqual({ from: '2026-01-01T10:00:00.000Z', to: '2026-01-01T12:00:00.000Z' });
    expect(windowParams({ range: '7d', from: '2025-12-01T00:00:00Z' }).from).toBe('2025-12-01T00:00:00Z'); // explicit from wins
    expect(windowParams({})).toEqual({ from: undefined, to: undefined });
  });
});

describe('MCP Lambda glue', () => {
  let lambda: typeof import('../src/handlers/mcp');
  beforeAll(async () => {
    process.env.USER_POOL_ID = 'eu-west-1_abc';
    process.env.EDGE_SECRET = 'edge-secret';
    lambda = await import('../src/handlers/mcp');
  });

  const event = (headers: Record<string, string>) =>
    ({
      rawPath: '/mcp', rawQueryString: '', headers, body: Buffer.from('{"a":1}').toString('base64'), isBase64Encoded: true,
      requestContext: { domainName: 'abc123.execute-api.eu-west-1.amazonaws.com', http: { method: 'POST' } },
    }) as unknown as APIGatewayProxyEventV2;

  it('trusts the forwarded host only with the CloudFront edge secret', () => {
    expect(lambda.publicOrigin(event({ 'x-forwarded-host': 'wgo.example.com', 'x-wgo-edge': 'edge-secret' }))).toBe('https://wgo.example.com');
    expect(lambda.publicOrigin(event({ 'x-forwarded-host': 'evil.example' }))).toBe('https://abc123.execute-api.eu-west-1.amazonaws.com');
  });

  it('converts API Gateway events to fetch Requests', async () => {
    const req = lambda.toRequest(event({ authorization: 'Bearer t', 'content-type': 'application/json' }), ORIGIN);
    expect(req.url).toBe(RESOURCE);
    expect(req.headers.get('authorization')).toBe('Bearer t');
    expect(await req.text()).toBe('{"a":1}');
  });

  it('answers 401 with a challenge through the real handler when no token is sent', async () => {
    const res = await lambda.handler(event({ 'content-type': 'application/json', 'x-forwarded-host': 'wgo.example.com', 'x-wgo-edge': 'edge-secret' }));
    expect(res.statusCode).toBe(401);
    expect(res.headers!['www-authenticate']).toContain('https://wgo.example.com/.well-known/oauth-protected-resource/mcp');
  });

  it('answers 404 while admins have MCP turned off', async () => {
    mcp.on = false;
    try {
      const res = await lambda.handler(event({ 'content-type': 'application/json', 'x-forwarded-host': 'wgo.example.com', 'x-wgo-edge': 'edge-secret' }));
      expect(res.statusCode).toBe(404);
      expect(res.body).toContain('turned off');
    } finally {
      mcp.on = true;
    }
  });
});

describe('Cognito MCP auth custom resource', () => {
  it('enables only authenticated registration, for the authorization code grant with the MCP scope', () => {
    expect(dcrConfig(true, [SCOPE])).toEqual({
      EnableStatus: 'Enabled', OpenDcrEnabled: false, AuthenticatedGrantTypes: ['code'], AllowedScopes: [SCOPE],
    });
    expect(dcrConfig(false, [SCOPE])).toEqual({ EnableStatus: 'Disabled' });
  });

  it('turns MCP on for new installs and for settings no admin ever chose, and keeps an admin\'s choice', () => {
    expect(deployedEnabled(null, null)).toBe(true);
    expect(deployedEnabled({ enabled: false }, 'deploy')).toBe(true); // the old default (off while registration was open)
    expect(deployedEnabled({ enabled: false }, 'dashboard')).toBe(false);
    expect(deployedEnabled({ enabled: false }, 'admin@example.com')).toBe(false);
    expect(deployedEnabled({ enabled: false, chosen: true }, 'deploy')).toBe(false);
    expect(deployedEnabled({ enabled: true, chosen: true }, 'dashboard')).toBe(true);
  });

  it('deletes clients nobody approved after a day, or two weeks for clients from before WGO registered them', () => {
    const now = new Date('2026-12-18T12:00:00Z');
    const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
    const rows = [
      { client_id: 'new', source: 'wgo', created_at: ago(2) },
      { client_id: 'old', source: 'wgo', created_at: ago(25) },
      { client_id: 'old-approved', source: 'wgo', created_at: ago(500) },
      { client_id: 'legacy-recent', source: 'legacy', created_at: ago(100) },
      { client_id: 'legacy-old', source: 'legacy', created_at: ago(15 * 24) },
    ];
    expect(staleClients(rows, new Set(['old-approved']), now)).toEqual(['old', 'legacy-old']);
  });

  it('sends the current pool settings back unchanged next to the DCR configuration', () => {
    const req = updateRequest(
      {
        Id: 'eu-west-1_abc', Name: 'wgo-users', Arn: 'arn:…', EstimatedNumberOfUsers: 3, UsernameAttributes: ['email'], Domain: 'wgo-x',
        Policies: { PasswordPolicy: { MinimumLength: 8 } }, AutoVerifiedAttributes: ['email'], UserPoolTier: 'ESSENTIALS',
        AdminCreateUserConfig: { AllowAdminCreateUserOnly: false }, LambdaConfig: { PreSignUp: 'arn:fn' }, MfaConfiguration: 'OFF',
        UserAttributeUpdateSettings: { AttributesRequireVerificationBeforeUpdate: ['email'] },
      },
      dcrConfig(true, [SCOPE]),
    );
    expect(req).toEqual({
      UserPoolId: 'eu-west-1_abc', PoolName: 'wgo-users', DcrConfiguration: dcrConfig(true, [SCOPE]),
      Policies: { PasswordPolicy: { MinimumLength: 8 } }, AutoVerifiedAttributes: ['email'], UserPoolTier: 'ESSENTIALS',
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: false }, LambdaConfig: { PreSignUp: 'arn:fn' }, MfaConfiguration: 'OFF',
      // UpdateUserPool resets what it isn't sent: dropping this would let users switch to an unverified email again
      UserAttributeUpdateSettings: { AttributesRequireVerificationBeforeUpdate: ['email'] },
    });
  });

  it('is re-run when the user pool changes, and the pool verifies email changes before applying them', async () => {
    const { readFileSync } = await import('node:fs');
    const template = readFileSync(new URL('../template.yaml', import.meta.url), 'utf8');
    const pool = /\n {2}UserPool:\n([\s\S]*?)\n\n/.exec(template)![1];
    expect(pool).toMatch(/AutoVerifiedAttributes: \[email\]/); // required by AttributesRequireVerificationBeforeUpdate
    expect(pool).toMatch(/UserAttributeUpdateSettings:\s+AttributesRequireVerificationBeforeUpdate: \[email\]/);
    // McpAuth re-applies the pool's settings after CloudFormation updates it (see PoolConfigVersion in the template)
    expect(/\n {2}McpAuth:\n[\s\S]*?PoolConfigVersion: '(\d+)'/.exec(template)![1]).toBe('4');
  });
});

describe('start_fix_run arguments', () => {
  const page = '6f1c2b8e-4a5d-4c3e-9f7a-1b2c3d4e5f60';
  it('turns a Lighthouse page and audits into a lighthouse target, mobile by default', () => {
    expect(fixRunBody({ lighthousePageId: page, auditIds: ['color-contrast', 'unused-javascript'], repo: 'acme/web' }))
      .toEqual({ kind: 'lighthouse', pageId: page, auditIds: ['color-contrast', 'unused-javascript'], formFactor: 'mobile', repo: 'acme/web' });
    expect(fixRunBody({ lighthousePageId: page, auditIds: ['render-blocking-insight'], formFactor: 'desktop' }))
      .toMatchObject({ kind: 'lighthouse', formFactor: 'desktop' });
  });
  it('needs both the page and its audits', () => {
    expect(() => fixRunBody({ lighthousePageId: page })).toThrow(/together/);
    expect(() => fixRunBody({ auditIds: ['color-contrast'] })).toThrow(/together/);
  });
  it('turns a competitor crawl reason into a cite_reason target, index 0 included', () => {
    expect(fixRunBody({ crawlId: page, reason: 0, repo: 'acme/web' })).toEqual({ kind: 'cite_reason', crawlId: page, reason: 0, repo: 'acme/web' });
    expect(() => fixRunBody({ crawlId: page })).toThrow(/crawlId and reason together/);
    expect(() => fixRunBody({ reason: 2 })).toThrow(/crawlId and reason together/);
  });
  it('keeps the other kinds as before', () => {
    expect(fixRunBody({ fingerprint: 'abc' })).toEqual({ fingerprint: 'abc' });
    expect(fixRunBody({ findingIds: [page] })).toEqual({ kind: 'site', findingIds: [page] });
    expect(fixRunBody({ logId: 'l1', at: '2026-12-03T10:00:00Z' })).toEqual({ kind: 'log', logId: 'l1', at: '2026-12-03T10:00:00Z' });
    expect(() => fixRunBody({})).toThrow(/lighthousePageId and auditIds/);
  });
});
