/**
 * Workspaces mode, against PostgreSQL (own schema): every AI feature runs on the project's workspace's own keys and
 * model, never on the install's key or Bedrock; a workspace's AI search providers are its own (their ledger rows
 * `<workspace>/<provider>`), out of the install's and other workspaces' sight; deleting the workspace removes them.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiScope.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_scope_test';

d('a workspace\'s own AI (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.WORKSPACES = 'true';
  process.env.ADMIN_EMAILS = 'ops@example.com';
  delete process.env.SECRET_PREFIX; // keys in install_settings rows, as in local development
  delete process.env.FIX_SECRET_NAME;

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { forgetSettings, getSetting } = await import('../src/lib/installSettings');
  const { apiKey, effectiveConfig } = await import('../src/lib/fixConfig');
  const { makeModel, NO_WORKSPACE_KEY } = await import('../src/lib/fixAgent/agent');
  const { setWorkspaceKey } = await import('../src/lib/workspaceKeys');
  const AIS = await import('../src/lib/aiSearch/install');
  const { reserve } = await import('../src/lib/aiSearch/budget');
  const api = (await import('../src/handlers/api')).handler;

  const A_OWNER = 'a@example.com', A_MEMBER = 'a-member@example.com', B_OWNER = 'b@example.com';
  const OPENAI_KEY = `sk-proj-${'x'.repeat(48)}`;
  const CLAUDE_KEY = `sk-ant-api03-${'y'.repeat(40)}`;

  const call = async (method: string, path: string, email: string, body?: unknown) => {
    const r = (await api({
      rawPath: path, headers: {}, isBase64Encoded: false, body: body === undefined ? undefined : JSON.stringify(body),
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) };
  };

  let a = '', b = '', pa = '', pb = '';

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      if (String(u).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'gpt-5-mini' }] }), { status: 200 });
      return new Response('{}', { status: 500 });
    }));
    a = (await call('POST', '/api/workspaces', A_OWNER, { name: 'A' })).body.id;
    b = (await call('POST', '/api/workspaces', B_OWNER, { name: 'B' })).body.id;
    pa = (await call('POST', '/api/projects', A_OWNER, { name: 'a.com' })).body.id;
    pb = (await call('POST', '/api/projects', B_OWNER, { name: 'b.com' })).body.id;
    const inv = await call('POST', `/api/workspaces/${a}/invites`, A_OWNER, { email: A_MEMBER });
    await call('POST', `/api/invites/${inv.body.id}/accept`, A_MEMBER);
    // the install's own settings, which must never be used for a workspace: Bedrock, and an install Claude key
    await query(`INSERT INTO fix_agent_config (id, provider, model_id, effort, anthropic_key, updated_by) VALUES ('config', 'anthropic', 'claude-opus-5-5', 'high', $1, 'ops@example.com')`, [`sk-ant-api03-${'z'.repeat(40)}`]);
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    delete process.env.WORKSPACES;
    delete process.env.ADMIN_EMAILS;
    await closeDb();
  });

  it('runs on the workspace\'s Claude key only, never the install\'s or Bedrock', async () => {
    const cfg = await effectiveConfig(pa);
    expect(cfg).toEqual({ provider: 'anthropic', modelId: 'claude-opus-5-5', effort: 'high', scope: `ws:${a}` });
    await expect(makeModel(cfg)).rejects.toThrow(NO_WORKSPACE_KEY);
    expect(await apiKey()).toBeNull(); // the install's key is out of reach in Workspaces mode
    await expect(makeModel({ provider: 'bedrock', modelId: 'global.anthropic.claude-opus-5-5', effort: null, scope: `ws:${a}` })).rejects.toThrow(NO_WORKSPACE_KEY);
    await expect(makeModel({ provider: 'anthropic', modelId: 'claude-opus-5-5', effort: null })).rejects.toThrow(NO_WORKSPACE_KEY);

    await setWorkspaceKey(a, 'anthropic', CLAUDE_KEY, A_OWNER);
    expect(await apiKey(false, cfg.scope)).toBe(CLAUDE_KEY);
    await expect(makeModel(cfg)).resolves.toBeTruthy();
    // workspace B has no key: A's isn't B's
    await expect(makeModel(await effectiveConfig(pb))).rejects.toThrow(NO_WORKSPACE_KEY);
  });

  it('won\'t let admins set an install-wide model (Bedrock) the workspaces never use', async () => {
    const r = await call('PATCH', '/api/fix-agent', 'ops@example.com', { provider: 'bedrock', modelId: 'global.anthropic.claude-opus-5-5' });
    expect(r.status).toBe(400);
    expect((await query<{ provider: string }>(`SELECT provider FROM fix_agent_config WHERE id = 'config'`))[0].provider).toBe('anthropic');
    // the switches still work
    expect((await call('PATCH', '/api/fix-agent', 'ops@example.com', { siteReview: true })).status).toBe(200);
  });

  it('shows the keys\' last characters to members, and lets only owners and admins change them', async () => {
    expect((await call('PUT', `/api/workspaces/${a}/ai/keys/openai`, A_MEMBER, { apiKey: OPENAI_KEY })).status).toBe(403);
    expect((await call('PUT', `/api/workspaces/${a}/ai/keys/openai`, B_OWNER, { apiKey: OPENAI_KEY })).status).toBe(404);
    expect((await call('PUT', `/api/workspaces/${a}/ai/keys/openai`, A_OWNER, { apiKey: 'nope' })).status).toBe(400);
    const saved = await call('PUT', `/api/workspaces/${a}/ai/keys/openai`, A_OWNER, { apiKey: OPENAI_KEY });
    expect(saved.status).toBe(200);
    expect(saved.body.keys.openai).toMatchObject({ hint: OPENAI_KEY.slice(-4), setBy: A_OWNER });
    expect(JSON.stringify(saved.body)).not.toContain(OPENAI_KEY);
    const seen = await call('GET', `/api/workspaces/${a}/ai`, A_MEMBER);
    expect(Object.keys(seen.body.keys).sort()).toEqual(['anthropic', 'openai']);
    expect(seen.body.models.every((m: { provider: string }) => m.provider === 'anthropic')).toBe(true);
    expect((await call('GET', `/api/workspaces/${b}/ai`, B_OWNER)).body.keys).toEqual({});

    expect((await call('PATCH', `/api/workspaces/${a}/ai/model`, A_OWNER, { modelId: 'global.anthropic.claude-opus-5-5' })).status).toBe(400);
    expect((await call('PATCH', `/api/workspaces/${a}/ai/model`, A_OWNER, { effort: 'max' })).body.model).toMatchObject({ effort: 'max', updatedBy: A_OWNER });
    expect((await effectiveConfig(pa)).effort).toBe('max');
  });

  it('keeps a workspace\'s AI search providers to itself', async () => {
    const put = await call('PUT', `/api/workspaces/${a}/ai-search/providers/openai`, A_OWNER, { models: [{ id: 'gpt-5-mini' }], budget: { unit: 'usd', limit: 5 } });
    expect(put.status).toBe(200);
    const openai = put.body.providers.find((p: { provider: string }) => p.provider === 'openai');
    expect(openai).toMatchObject({ configured: true, key: { hint: OPENAI_KEY.slice(-4) }, budget: { unit: 'usd', limit: 5 } });
    expect(put.body.githubAgentKey).toEqual({ hint: CLAUDE_KEY.slice(-4) });

    expect((await call('PUT', `/api/workspaces/${a}/ai-search/providers/openai`, A_MEMBER, { models: [{ id: 'gpt-5-mini' }], budget: { unit: 'usd', limit: 5 } })).status).toBe(403);
    expect((await AIS.providerRows()).map((r) => r.ledger)).toEqual([]);
    expect((await AIS.providerRows(b)).map((r) => r.ledger)).toEqual([]);
    expect((await AIS.providerRows(a)).map((r) => [r.ledger, r.provider])).toEqual([[`${a}/openai`, 'openai']]);
    expect((await call('GET', '/api/install/ai-search', 'ops@example.com')).body.providers.find((p: { provider: string }) => p.provider === 'openai').configured).toBe(false);
    expect(await AIS.providerKey(await AIS.providerScopeOf(pa), 'openai')).toBe(OPENAI_KEY);
    expect(await AIS.providerKey(await AIS.providerScopeOf(pb), 'openai')).toBeNull();

    // its budget is its own ledger
    expect(await reserve(pa, `${a}/openai`, { units: 2, usd: 2 }, Date.now())).toBe('project_off');
    await query(`INSERT INTO ai_search_settings (project_id, enabled) VALUES ($1, true)`, [pa]);
    expect(await reserve(pa, `${a}/openai`, { units: 2, usd: 2 }, Date.now())).toBeNull();
    expect((await AIS.providerRows(a))[0].month_used).toBe(2);
    expect(await reserve(pa, `${a}/openai`, { units: 4, usd: 4 }, Date.now())).toBe('budget');

    // removing the provider keeps the workspace's key (its other AI features may use it)
    await call('DELETE', `/api/workspaces/${a}/ai-search/providers/openai`, A_OWNER);
    expect(await AIS.providerRows(a)).toEqual([]);
    expect((await call('GET', `/api/workspaces/${a}/ai`, A_OWNER)).body.keys.openai).toBeTruthy();
  });

  it('removes a workspace\'s keys, model and providers with it', async () => {
    await call('PUT', `/api/workspaces/${a}/ai-search/providers/openai`, A_OWNER, { models: [{ id: 'gpt-5-mini' }], budget: { unit: 'usd', limit: 5 } });
    expect((await call('DELETE', `/api/workspaces/${a}`, A_OWNER)).status).toBe(200);
    forgetSettings();
    expect(await getSetting(`secret:ws/${a}`)).toBeNull();
    expect(await query('SELECT 1 FROM fix_agent_config WHERE id = $1', [`ws:${a}`])).toHaveLength(0);
    expect(await query('SELECT 1 FROM ai_search_providers WHERE provider LIKE $1', [`${a}/%`])).toHaveLength(0);
  });
});
