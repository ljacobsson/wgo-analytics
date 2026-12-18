import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { OAuthError, OAuthErrorCode, type AuthInfo } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mcpFetch, readScope, type McpAuthConfig } from '../src/lib/mcp/http';
import { fixRunBody, scriptSnippet, windowParams } from '../src/lib/mcp/tools';
import { dcrConfig, updateRequest } from '../src/handlers/mcpauth';

// whether admins turned MCP on (install_settings, a database read in the real handler)
const mcp = { on: true };
vi.mock('../src/lib/installSettings', async (orig) => ({ ...(await orig<typeof import('../src/lib/installSettings')>()), mcpOn: async () => mcp.on }));

const ORIGIN = 'https://wgo.example.com';
const RESOURCE = `${ORIGIN}/mcp`;
const SCOPE = readScope(RESOURCE);

/** Fake Cognito: tokens are `aud|scope1,scope2|username`, or `bad` for a signature failure. */
const auth: McpAuthConfig = {
  cognitoDomain: 'wgo-1a2b3c4d.auth.eu-west-1.amazoncognito.com',
  cognitoIssuer: 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_abc',
  verifier: {
    async verifyAccessToken(token) {
      if (token === 'bad') throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid signature');
      const [aud, scope, username] = token.split('|');
      return {
        token, clientId: 'dcr-client', scopes: scope.split(','), expiresAt: Math.floor(Date.now() / 1000) + 3600,
        resource: aud ? new URL(aud) : undefined, extra: { username },
      } satisfies AuthInfo;
    },
  },
  resolveEmail: async (info) => (info.extra?.username === 'ghost' ? null : `${info.extra?.username}@example.com`),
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

  it('describes Cognito managed login, token and DCR endpoints in RFC 8414 metadata', async () => {
    const res = await mcpFetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), { publicOrigin: ORIGIN, auth });
    expect(res.status).toBe(200);
    const doc = await res.json();
    const as = `https://${auth.cognitoDomain}`;
    expect(doc).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${as}/oauth2/authorize`,
      token_endpoint: `${as}/oauth2/token`,
      registration_endpoint: `${ORIGIN}/mcp/register`,
      jwks_uri: `${auth.cognitoIssuer}/.well-known/jwks.json`,
      code_challenge_methods_supported: ['S256'],
    });
    expect(doc.token_endpoint_auth_methods_supported).toContain('none');
  });

  it('has no discovery documents in local development', async () => {
    const res = await mcpFetch(new Request('http://localhost:8787/.well-known/oauth-protected-resource/mcp'), { publicOrigin: 'http://localhost:8787', auth: null });
    expect(res.status).toBe(404);
  });
});

describe('MCP dynamic client registration', () => {
  afterEach(() => vi.unstubAllGlobals());

  const register = (body: string, method = 'POST') =>
    mcpFetch(new Request(`${ORIGIN}/mcp/register`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? body : undefined }), { publicOrigin: ORIGIN, auth });

  const stubCognito = () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response('{"client_id":"dcr_x"}', { status: 201, headers: { 'content-type': 'application/json;charset=UTF-8', 'set-cookie': 'XSRF-TOKEN=1' } });
    });
    return calls;
  };

  it('adds the read and OIDC scopes when the client registers without a scope (ChatGPT)', async () => {
    const calls = stubCognito();
    const res = await register(JSON.stringify({ client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/cb'], token_endpoint_auth_method: 'none' }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ client_id: 'dcr_x' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://${auth.cognitoDomain}/oauth2/register`);
    expect(calls[0].body).toMatchObject({ client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/cb'], token_endpoint_auth_method: 'none' });
    expect(String(calls[0].body.scope).split(' ').sort()).toEqual([SCOPE, 'email', 'openid', 'profile'].sort());
  });

  it('keeps the scopes a client asks for and adds the missing ones', async () => {
    const calls = stubCognito();
    await register(JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/cb'], scope: `${SCOPE} offline_access` }));
    const scopes = String(calls[0].body.scope).split(' ');
    expect(scopes.filter((s) => s === SCOPE)).toHaveLength(1);
    expect(scopes).toContain('offline_access');
    expect(scopes).toContain('openid');
  });

  it('passes Cognito errors through', async () => {
    vi.stubGlobal('fetch', async () => new Response('{"error":"invalid_redirect_uri"}', { status: 400, headers: { 'content-type': 'application/json' } }));
    const res = await register(JSON.stringify({ redirect_uris: ['http://evil'] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_redirect_uri' });
  });

  it('rejects bodies that are not a JSON object, and other methods', async () => {
    const calls = stubCognito();
    expect((await register('not json')).status).toBe(400);
    expect((await register('[1]')).status).toBe(400);
    expect((await register('', 'GET')).status).toBe(405);
    expect(calls).toHaveLength(0);
  });

  it('does not exist in local development', async () => {
    const res = await mcpFetch(new Request('http://localhost:8787/mcp/register', { method: 'POST', body: '{}' }), { publicOrigin: 'http://localhost:8787', auth: null });
    expect(res.status).toBe(404);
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
    // the only tools that write create a project, import records, name a click target, define goals, surveys, feature flags, experiments, triggers and destinations, open the visual editor, upload source maps, start agents and audits, check competitors' sites, set and compare on competitor topics, pin Lighthouse URLs, create, change, delete and run executive summaries, decide on suggested competitors, mark site findings, write, edit, picture and send outreach posts, write to the company context or file GDPR requests, and they're marked as such
    const writes = msg.result.tools.filter((t: { annotations?: { readOnlyHint?: boolean } }) => !t.annotations?.readOnlyHint);
    expect(writes.map((t: { name: string }) => t.name).sort()).toEqual([
      'add_dashboard_tile', 'check_competitors', 'compare_competitors', 'create_dashboard', 'create_destination', 'create_executive_summary', 'create_experiment', 'create_flag', 'create_goal', 'create_outreach_post', 'create_project', 'create_survey', 'create_trigger', 'decide_competitor_suggestion', 'delete_dashboard', 'delete_destination', 'delete_executive_summary', 'delete_experiment', 'delete_flag',
      'delete_goal', 'delete_survey', 'delete_trigger', 'dismiss_outreach_post', 'edit_outreach_post', 'erase_user', 'flag_editor_link', 'import_records', 'pin_lighthouse_url', 'run_executive_summary', 'run_lighthouse', 'send_outreach_post', 'set_click_alias', 'set_competitor_topics', 'set_outreach_post_image', 'ship_experiment', 'start_ai_visibility_check',
      'start_competitor_crawl', 'start_fix_run', 'start_google_ads_plan', 'start_site_review', 'suggest_outreach_posts', 'test_trigger', 'update_dashboard', 'update_executive_summary', 'update_experiment', 'update_flag', 'update_goal',
      'update_site_findings', 'update_survey', 'update_trigger', 'upload_sourcemaps', 'write_company_context',
    ]);
    expect(names).toEqual(expect.arrayContaining(['get_topology', 'list_competitor_crawls', 'get_company_context', 'get_competitor_watch', 'check_competitors']));
    expect(names).toEqual(expect.arrayContaining(['get_llm_usage', 'list_llm_calls']));
    expect(names).toEqual(expect.arrayContaining(['list_executive_summaries', 'get_executive_summary', 'run_executive_summary']));
    const llmUsage = msg.result.tools.find((t: { name: string }) => t.name === 'get_llm_usage');
    expect(llmUsage.annotations.readOnlyHint).toBe(true);
    expect(llmUsage.inputSchema.properties.groupBy.enum).toEqual(['model', 'provider', 'function', 'user', 'page', 'service']);
    expect(names).toEqual(expect.arrayContaining(['list_datasets', 'import_records', 'run_sql']));
    expect(msg.result.tools).toHaveLength(119);
    const hints = (name: string) => writes.find((t: { name: string }) => t.name === name).annotations;
    expect(hints('set_click_alias')).toMatchObject({ destructiveHint: false, idempotentHint: true });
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
    process.env.COGNITO_DOMAIN = 'wgo-x.auth.eu-west-1.amazoncognito.com';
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
  it('enables open registration for the authorization code grant with the MCP scope', () => {
    expect(dcrConfig(true, [SCOPE])).toEqual({
      EnableStatus: 'Enabled', OpenDcrEnabled: true, OpenDcrGrantTypes: ['code'], AuthenticatedGrantTypes: ['code'], AllowedScopes: [SCOPE],
    });
    expect(dcrConfig(false, [SCOPE])).toEqual({ EnableStatus: 'Disabled' });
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
    expect(/\n {2}McpAuth:\n[\s\S]*?PoolConfigVersion: '(\d+)'/.exec(template)![1]).toBe('3');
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
