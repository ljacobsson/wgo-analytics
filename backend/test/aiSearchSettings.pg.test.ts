/**
 * AI search setup through the API: the install switch and provider keys and budgets (admins), and a project's
 * settings (owners write, members read). Secrets Manager is an in-memory map and OpenAI a stubbed fetch.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSearchSettings.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const secrets = new Map<string, string>();
vi.mock('@aws-sdk/client-secrets-manager', () => {
  class Cmd { constructor(public input: Record<string, string>) {} }
  class ResourceNotFoundException extends Error {}
  return {
    SecretsManagerClient: class {
      async send(c: Cmd) {
        const name = c.constructor.name, id = c.input.SecretId ?? c.input.Name;
        if (name === 'GetSecretValueCommand') { if (!secrets.has(id)) throw new ResourceNotFoundException('none'); return { SecretString: secrets.get(id) }; }
        if (name === 'PutSecretValueCommand') { if (!secrets.has(id)) throw new ResourceNotFoundException('none'); secrets.set(id, c.input.SecretString); return {}; }
        if (name === 'CreateSecretCommand') { secrets.set(id, c.input.SecretString); return {}; }
        if (name === 'DeleteSecretCommand') { secrets.delete(id); return {}; }
        throw new Error(`unexpected ${name}`);
      }
    },
    GetSecretValueCommand: class GetSecretValueCommand extends Cmd {},
    PutSecretValueCommand: class PutSecretValueCommand extends Cmd {},
    CreateSecretCommand: class CreateSecretCommand extends Cmd {},
    DeleteSecretCommand: class DeleteSecretCommand extends Cmd {},
    ResourceNotFoundException,
  };
});

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_search_settings_test';

d('AI search settings (PostgreSQL)', async () => {
  if (!BASE) return;
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.SECRET_PREFIX = 'wgo-test';
  const { Client } = await import('pg');
  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const api = (await import('../src/handlers/api')).handler;
  const IS = await import('../src/lib/installSettings');

  const ADMIN = 'admin@example.com', MEMBER = 'member@example.com';
  const KEY = 'sk-proj-GoodKey1234567890abcdefGHIJ', BAD = 'sk-proj-BadKey0987654321zyxwvuTSRQ';
  const seen: string[] = []; // every API response body, to check that no key ever comes back
  const ev = (method: string, path: string, body: unknown, email: string) => ({
    rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: {}, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async (method: string, path: string, body?: unknown, email = ADMIN) => {
    IS.forgetSettings();
    const res = (await api(ev(method, path, body, email) as never)) as APIGatewayProxyStructuredResultV2;
    seen.push(res.body as string);
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };
  // OpenAI: the good key lists two models, the bad one is rejected with the key quoted back
  const openai = vi.fn(async (_url: string, init: RequestInit) => {
    const auth = (init.headers as Record<string, string>).authorization;
    if (auth === `Bearer ${KEY}`) return new Response(JSON.stringify({ data: [{ id: 'gpt-search' }, { id: 'gpt-mini' }] }), { status: 200 });
    return new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${auth.slice(7)}.` } }), { status: 401 });
  });
  const providers = '/api/install/ai-search/providers/openai';
  const tokens = { apiKey: KEY, models: [{ id: 'gpt-search' }], budget: { unit: 'tokens', limit: 2_000_000 } };
  let pid = '', other = '';

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    process.env.ADMIN_EMAILS = ADMIN;
    pid = (await call('POST', '/api/projects', { name: 'Pingis' })).body.id;
    other = (await call('POST', '/api/projects', { name: 'Other' })).body.id;
    await call('POST', `/api/projects/${pid}/members`, { email: MEMBER, role: 'member' });
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    delete process.env.ADMIN_EMAILS;
    delete process.env.SECRET_PREFIX;
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  it('is off, and only admins see or change the install settings', async () => {
    expect((await call('GET', '/api/me')).body.features.aiSearch).toBe(false);
    for (const [m, path, body] of [['GET', '/api/install/ai-search'], ['PATCH', '/api/install/ai-search', { enabled: true }], ['PUT', providers, tokens], ['DELETE', providers], ['POST', `${providers}/test`, {}]] as const) {
      expect((await call(m, path, body, MEMBER)).status, `${m} ${path}`).toBe(403);
    }
    const i = (await call('GET', '/api/install/ai-search')).body;
    expect(i).toEqual({ enabled: false, providers: [
      expect.objectContaining({ provider: 'openai', label: 'OpenAI', configured: false, key: null, budget: null }),
      expect.objectContaining({ provider: 'anthropic', label: 'Anthropic', configured: false, key: null, budget: null }),
      expect.objectContaining({ provider: 'gemini', label: 'Gemini', configured: false, key: null, budget: null }),
    ], githubAgentKey: null });
    expect((await call('PATCH', '/api/install/ai-search', { enabled: 'yes' })).status).toBe(400);
    expect((await call('PATCH', '/api/install/ai-search', { enabled: true })).body.enabled).toBe(true);
    expect((await call('GET', '/api/me', undefined, MEMBER)).body.features.aiSearch).toBe(true);
  });

  it('saves a key only with a budget, after OpenAI accepts it', async () => {
    vi.stubGlobal('fetch', openai);
    const put = (body: unknown) => call('PUT', providers, body);
    expect((await put({ ...tokens, apiKey: undefined })).body.error).toMatch(/OpenAI needs an API key/);
    expect((await put({ ...tokens, apiKey: 'not-a-key' })).body.error).toMatch(/doesn’t look like a valid OpenAI API key/);
    expect((await put({ ...tokens, budget: undefined })).body.error).toMatch(/monthly budget is required/);
    expect((await put({ ...tokens, budget: { unit: 'tokens', limit: 0 } })).status).toBe(400);
    expect((await put({ ...tokens, budget: { unit: 'euro', limit: 5 } })).status).toBe(400);
    expect((await put({ ...tokens, models: [] })).status).toBe(400);
    expect((await put({ ...tokens, models: [{ id: 'a' }, { id: 'a' }] })).body.error).toMatch(/listed twice/);
    expect((await put({ ...tokens, alertAt: [0.5, 2] })).status).toBe(400);
    // dollars need a price for every model: WGO's list price, or the admin's for a model WGO doesn't know
    const usd = await put({ ...tokens, budget: { unit: 'usd', limit: 10 } });
    expect(usd.status).toBe(400);
    expect(usd.body.error).toMatch(/no price for gpt-search.*token/);
    expect(openai).not.toHaveBeenCalled(); // nothing is sent before the input is valid
    // a key OpenAI rejects: the error says so without the key
    const bad = await put({ ...tokens, apiKey: BAD });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/OpenAI rejected the key/);
    expect(bad.body.error).not.toContain('BadKey');
    expect(secrets.size).toBe(0);

    const ok = await put(tokens);
    expect(ok.status).toBe(200);
    const p = ok.body.providers[0];
    expect(p).toMatchObject({
      configured: true, enabled: true, key: { hint: 'GHIJ', setBy: ADMIN }, budget: { unit: 'tokens', limit: 2_000_000 }, alertAt: [0.5, 0.8, 1],
      models: [{ id: 'gpt-search', prices: null, priceSource: null }], usage: { used: 0 }, suspended: null,
    });
    expect(secrets.get('wgo-test/ai-search/openai')).toBe(KEY);
  });

  it('keeps the key when other settings change, and prices models the admin prices', async () => {
    vi.stubGlobal('fetch', openai);
    openai.mockClear();
    const r = await call('PUT', providers, {
      models: [{ id: 'gpt-search', prices: { inputPerMTok: 2.5, outputPerMTok: 10, perSearch: 0.01 } }, { id: 'gpt-mini', prices: { inputPerMTok: 0.15, outputPerMTok: 0.6 } }],
      budget: { unit: 'usd', limit: 25.555 }, alertAt: [1, 0.75, 0.75],
    });
    expect(r.status).toBe(200);
    expect(openai).not.toHaveBeenCalled();
    expect(r.body.providers[0]).toMatchObject({
      key: { hint: 'GHIJ' }, budget: { unit: 'usd', limit: 25.56 }, alertAt: [0.75, 1],
      models: [{ id: 'gpt-search', priceSource: 'admin', prices: { perSearch: 0.01 } }, { id: 'gpt-mini', prices: { inputPerMTok: 0.15, outputPerMTok: 0.6, perSearch: 0 } }],
    });
    // a model WGO has a list price for (or a dated snapshot of one) needs no price from the admin
    const listed = await call('PUT', providers, { models: [{ id: 'gpt-5-mini' }, { id: 'gpt-4.1-2025-04-14' }], budget: { unit: 'usd', limit: 5 } });
    expect(listed.status).toBe(200);
    expect(listed.body.providers[0].models).toEqual([
      { id: 'gpt-5-mini', priceSource: 'builtin', prices: { inputPerMTok: 0.25, outputPerMTok: 2, perSearch: 0.01 } },
      { id: 'gpt-4.1-2025-04-14', priceSource: 'builtin', prices: { inputPerMTok: 2, outputPerMTok: 8, perSearch: 0.01 } },
    ]);
  });

  it('keeps this month’s count, except when the unit changes, and lifts a budget suspension when the limit leaves room', async () => {
    const month = new Date().toISOString().slice(0, 7);
    await query(`UPDATE ai_search_providers SET month = $1, month_used = 30, suspended_at = now(), suspended_reason = 'budget'`, [month]);
    const usd = { models: [{ id: 'gpt-search', prices: { inputPerMTok: 2.5, outputPerMTok: 10 } }] };
    let p = (await call('PUT', providers, { ...usd, budget: { unit: 'usd', limit: 25 } })).body.providers[0];
    expect(p).toMatchObject({ usage: { month, used: 30 }, suspended: { reason: 'budget' } });
    p = (await call('PUT', providers, { ...usd, budget: { unit: 'usd', limit: 40 } })).body.providers[0];
    expect(p).toMatchObject({ usage: { used: 30 }, suspended: null });
    p = (await call('PUT', providers, { ...usd, budget: { unit: 'tokens', limit: 1_000_000 } })).body.providers[0];
    expect(p).toMatchObject({ budget: { unit: 'tokens' }, usage: { used: 0 } });
    // last month's count and budget suspension don't hold this month
    await query(`UPDATE ai_search_providers SET month = '2020-01', month_used = 999999999, suspended_at = '2020-01-15', suspended_reason = 'budget'`);
    p = (await call('GET', '/api/install/ai-search')).body.providers[0];
    expect(p).toMatchObject({ usage: { month, used: 0 }, suspended: null });
  });

  it('tests the saved key or a given one, without showing either', async () => {
    vi.stubGlobal('fetch', openai);
    expect((await call('POST', `${providers}/test`, {})).body).toEqual({ ok: true, models: ['gpt-mini', 'gpt-search'] });
    const bad = (await call('POST', `${providers}/test`, { apiKey: BAD })).body;
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/OpenAI rejected the key/);
    expect(JSON.stringify(bad)).not.toContain('BadKey');
    expect((await call('POST', '/api/install/ai-search/providers/perplexity/test', {})).status).toBe(404);
  });

  it('saves a copy of the GitHub Agent’s Claude API key for Anthropic', async () => {
    const AGENT = 'sk-ant-api03-AgentKey1234567890abcdefWXYZ', json = { 'content-type': 'application/json' };
    const anthropic = vi.fn(async (url: string, init: RequestInit) => {
      const h = new Headers(init.headers), key = h.get('x-api-key') ?? h.get('authorization')?.replace(/^Bearer /, '');
      if (!String(url).includes('/v1/models') || key !== AGENT) return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401, headers: json });
      return new Response(JSON.stringify({ data: [{ type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: null, last_id: null }), { status: 200, headers: json });
    });
    vi.stubGlobal('fetch', anthropic);
    const path = '/api/install/ai-search/providers/anthropic';
    const body = { useGithubAgentKey: true, models: [{ id: 'claude-sonnet-5-5' }], budget: { unit: 'tokens', limit: 1_000_000 } };
    // none saved yet
    expect((await call('PUT', path, body)).body.error).toMatch(/GitHub Agent has no Claude API key/);
    process.env.FIX_SECRET_NAME = 'wgo-test/fix-agent/anthropic-api-key';
    try {
      secrets.set(process.env.FIX_SECRET_NAME, AGENT);
      await query(`INSERT INTO fix_agent_config (id, provider, model_id, effort, key_hint, key_set_by, key_set_at, updated_by)
        VALUES ('config', 'anthropic', 'claude-opus-5-5', 'high', 'WXYZ', $1, now(), $1)`, [ADMIN]);
      expect((await call('GET', '/api/install/ai-search')).body.githubAgentKey).toEqual({ hint: 'WXYZ' });
      expect((await call('PUT', providers, { ...tokens, apiKey: undefined, useGithubAgentKey: true })).body.error).toMatch(/Only Anthropic/);
      expect((await call('PUT', path, { ...body, apiKey: 'sk-ant-api03-Other1234567890abcdefghij' })).body.error).toMatch(/either apiKey or useGithubAgentKey/);
      expect((await call('POST', `${path}/test`, { useGithubAgentKey: true })).body).toEqual({ ok: true, models: ['claude-sonnet-5-5'] });
      const ok = await call('PUT', path, body);
      expect(ok.status).toBe(200);
      expect(ok.body.providers[1]).toMatchObject({ configured: true, key: { hint: 'WXYZ', setBy: ADMIN } });
      expect(secrets.get('wgo-test/ai-search/anthropic')).toBe(AGENT);
    } finally {
      secrets.delete(process.env.FIX_SECRET_NAME);
      delete process.env.FIX_SECRET_NAME;
      await query(`DELETE FROM fix_agent_config`);
      await call('DELETE', path);
    }
  });

  it('lets owners set a project up with the install’s models, and members read it', async () => {
    const path = `/api/projects/${pid}/ai-search/settings`;
    const s = (await call('GET', path, undefined, MEMBER)).body;
    expect(s).toMatchObject({ enabled: false, installEnabled: true, brand: '', competitors: [], schedule: 'off', nextRunAt: null, projectCapUsd: null, available: [{ provider: 'openai', label: 'OpenAI', models: ['gpt-search'] }] });
    expect((await call('PATCH', path, { brand: 'Pingis' }, MEMBER)).status).toBe(403);

    const patch = (body: unknown) => call('PATCH', path, body);
    expect((await patch({ domains: ['not a domain'] })).status).toBe(400);
    expect((await patch({ markets: ['Sweden'] })).body.error).toMatch(/two-letter country code/);
    expect((await patch({ languages: ['swedish!'] })).status).toBe(400);
    expect((await patch({ providers: [{ provider: 'openai', model: 'gpt-5-turbo-max' }] })).body.error).toMatch(/isn’t one this WGO offers/);
    expect((await patch({ providers: [{ provider: 'gemini', model: 'x' }] })).body.error).toMatch(/no key for gemini/);
    expect((await patch({ schedule: 'hourly' })).status).toBe(400);
    expect((await patch({ projectCapUsd: -1 })).status).toBe(400);
    expect((await patch({ enabled: true })).body.error).toMatch(/brand/);
    expect((await patch({ enabled: true, brand: 'Pingis' })).body.error).toMatch(/provider model/);

    const r = await patch({
      enabled: true, brand: ' Pingis ', aliases: ['Pingis.net', 'Pingis.net'], domains: ['https://www.Pingis.net/ranking', 'pingis.se'],
      description: 'Table tennis rankings', markets: ['se', 'NO'], languages: ['SV', 'en-gb'], location: { country: 'se', city: 'Malmö' },
      competitors: [{ name: 'Rivalen', domains: ['rivalen.se'] }], providers: [{ provider: 'openai', model: 'gpt-search' }],
      schedule: 'daily', hour: 7, tz: 'Europe/Stockholm', projectCapUsd: 5.123,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      enabled: true, brand: 'Pingis', aliases: ['Pingis.net'], domains: ['www.pingis.net', 'pingis.se'], markets: ['SE', 'NO'], languages: ['sv', 'en-GB'],
      location: { country: 'SE', city: 'Malmö' }, providers: [{ provider: 'openai', model: 'gpt-search', enabled: true }], projectCapUsd: 5.12,
      usage: { spentUsd: 0, capUsd: 5.12 }, updatedBy: ADMIN,
    });
    expect(r.body.competitors).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'Rivalen', aliases: [], domains: ['rivalen.se'] }]);
    const next = new Date(r.body.nextRunAt);
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Stockholm', hour: 'numeric', hourCycle: 'h23' }).format(next)).toBe('07');
    // a competitor keeps its id when it's saved again
    const again = (await patch({ competitors: [...r.body.competitors, { name: 'Tredje' }] })).body.competitors;
    expect(again[0].id).toBe(r.body.competitors[0].id);
    // another project's settings are its own
    expect((await call('GET', `/api/projects/${other}/ai-search/settings`)).body).toMatchObject({ enabled: false, brand: '' });
  });

  it('lifts a cap suspension when the cap leaves room, and won’t turn on while the install is off', async () => {
    const path = `/api/projects/${pid}/ai-search/settings`;
    const month = new Date().toISOString().slice(0, 7);
    await query(`UPDATE ai_search_settings SET month = $2, month_spent_usd = 5, suspended_at = now(), suspended_reason = 'cap' WHERE project_id = $1`, [pid, month]);
    expect((await call('GET', path)).body).toMatchObject({ usage: { spentUsd: 5 }, suspended: { reason: 'cap' } });
    expect((await call('PATCH', path, { projectCapUsd: 5 })).body.suspended).toMatchObject({ reason: 'cap' });
    expect((await call('PATCH', path, { projectCapUsd: 8 })).body.suspended).toBeNull();

    await call('PATCH', '/api/install/ai-search', { enabled: false });
    expect((await call('GET', path)).body).toMatchObject({ installEnabled: false, nextRunAt: null });
    expect((await call('PATCH', `/api/projects/${other}/ai-search/settings`, { enabled: true, brand: 'Other', providers: [{ provider: 'openai', model: 'gpt-search' }] })).status).toBe(409);
    await call('PATCH', '/api/install/ai-search', { enabled: true });
  });

  it('removes the key and settings, and never stores or returns the key anywhere else', async () => {
    // a disabled provider isn't offered to projects
    await query('UPDATE ai_search_providers SET enabled = false');
    expect((await call('GET', `/api/projects/${pid}/ai-search/settings`)).body.available).toEqual([]);

    const tables = await query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1`, [SCHEMA]);
    for (const { table_name } of tables) {
      const rows = await query(`SELECT * FROM ${table_name}`);
      expect(JSON.stringify(rows), table_name).not.toContain(KEY);
    }
    expect(seen.join('\n')).not.toContain(KEY);
    expect(seen.join('\n')).not.toContain('GoodKey');

    const del = await call('DELETE', providers);
    expect(del.body.providers[0]).toMatchObject({ configured: false, key: null });
    expect(secrets.size).toBe(0);
    expect(await query('SELECT 1 FROM ai_search_providers')).toHaveLength(0);
  });
});
