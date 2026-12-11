/**
 * Filling in the AI search Setup with AI: starting one through the API (owners, limits, budget reservations), the queue
 * consumer asking the provider (OpenAI a stubbed fetch, fixtures in test/fixtures/aiSearch/openai) and settling, and
 * reading the answer as data.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSearchAutofill.pg.test.ts
 */
import { readFileSync } from 'node:fs';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
const SCHEMA = 'ai_search_autofill_test';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/aiSearch/openai/${name}.json`, import.meta.url), 'utf8');

/** The success fixture with `text` as the answer. */
function answerWith(text: string): string {
  const r = JSON.parse(fixture('success'));
  for (const o of r.output) if (o.type === 'message') for (const c of o.content) if (c.type === 'output_text') { c.text = text; c.annotations = []; }
  return JSON.stringify(r);
}

d('AI search autofill (PostgreSQL)', async () => {
  if (!BASE) return;
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.SECRET_PREFIX = 'wgo-test';
  const { Client } = await import('pg');
  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const api = (await import('../src/handlers/api')).handler;
  const consumer = (await import('../src/handlers/aisearch')).handler;
  const IS = await import('../src/lib/installSettings');
  const AF = await import('../src/lib/aiSearch/autofill');

  const ADMIN = 'admin@example.com', MEMBER = 'member@example.com';
  const KEY = 'sk-proj-GoodKey1234567890abcdefGHIJ';
  const ev = (method: string, path: string, body: unknown, email: string) => ({
    rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: {}, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async (method: string, path: string, body?: unknown, email = ADMIN) => {
    IS.forgetSettings();
    const res = (await api(ev(method, path, body, email) as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };

  const ANSWER = 'Here you go:\n```json\n' + JSON.stringify({
    brand: { name: 'Acme PM', aliases: ['Acme'], domains: ['https://www.acme-pm.com/', 'not a domain'], description: 'Acme PM is project management software for small agencies.' },
    competitors: [
      { name: 'Rival', aliases: [], domains: ['rival.io'], why: 'Also for agencies.' },
      { name: 'Taskly', aliases: ['Taskly App'], domains: ['taskly.com'], why: 'Same price range.' },
      { name: 'Acme PM', domains: ['acme-pm.com'], why: 'itself' },
      { name: 'Mirror', domains: ['acme-pm.com'], why: 'owns the brand’s domain' },
      { name: '', domains: ['x.com'] },
    ],
  }) + '\n```';
  let answer = async () => new Response(answerWith(ANSWER), { status: 200 });
  let prompt = '';
  const openai = vi.fn(async (u: string, init: RequestInit) => {
    if (u.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'gpt-5-mini' }] }), { status: 200 });
    prompt = JSON.parse(String(init.body)).input ?? '';
    return answer();
  });
  const dispatched: string[] = [];
  let pid = '';
  const P = () => `/api/projects/${pid}/ai-search/autofill`;
  const message = (id: string) => ({ Records: [{ messageId: 'm1', receiptHandle: 'r', body: JSON.stringify({ kind: 'autofill', projectId: pid, autofillId: id }) }] }) as never;
  const ledgers = async () => ({
    provider: Number((await query<{ month_used: number }>(`SELECT month_used FROM ai_search_providers WHERE provider = 'openai'`))[0].month_used),
    project: Number((await query<{ month_spent_usd: number }>('SELECT month_spent_usd FROM ai_search_settings WHERE project_id = $1', [pid]))[0]?.month_spent_usd ?? 0),
  });
  const RESERVE_USD = 40_000 * 0.25 / 1e6 + 6000 * 2 / 1e6 + 4 * 0.01; // gpt-5-mini's reservation: 0.062

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    process.env.ADMIN_EMAILS = ADMIN;
    vi.stubGlobal('fetch', openai);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    AF.setAutofillDispatcher(async (_pid, id) => { dispatched.push(id); });
    pid = (await call('POST', '/api/projects', { name: 'Pingis' })).body.id;
    await call('POST', `/api/projects/${pid}/members`, { email: MEMBER, role: 'member' });
  });
  beforeEach(async () => {
    await execute('DELETE FROM ai_search_autofills');
    await execute(`UPDATE ai_search_providers SET month = NULL, month_used = 0, suspended_at = NULL, suspended_reason = NULL`);
    await execute('UPDATE ai_search_settings SET month = NULL, month_spent_usd = 0, project_cap_usd = NULL');
    answer = async () => new Response(answerWith(ANSWER), { status: 200 });
    dispatched.length = 0;
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    AF.setAutofillDispatcher(null);
    delete process.env.ADMIN_EMAILS;
    delete process.env.SECRET_PREFIX;
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  it('needs AI search on, a provider, and something to start from; only owners start one', async () => {
    expect((await call('POST', P(), { brand: 'Acme PM' })).body.error).toMatch(/AI search is off/);
    await call('PATCH', '/api/install/ai-search', { enabled: true });
    expect((await call('POST', P(), { brand: 'Acme PM' })).body.error).toMatch(/No AI provider can be asked/);
    expect((await call('PUT', '/api/install/ai-search/providers/openai', { apiKey: KEY, models: [{ id: 'gpt-5-mini' }], budget: { unit: 'usd', limit: 10 } })).status).toBe(200);
    expect((await call('POST', P(), {})).body.error).toMatch(/Type the brand or a domain first/);
    expect((await call('POST', P(), { domains: ['nope'] })).status).toBe(400);
    expect((await call('POST', P(), { brand: 'Acme PM' }, MEMBER)).status).toBe(403);
    expect((await call('GET', P(), undefined, MEMBER)).body).toBeNull();
  });

  it('reserves, asks with web search, reads the answer as data and settles to what it used', async () => {
    const start = await call('POST', P(), { brand: 'Acme PM', domains: ['acme-pm.com'], competitors: ['Rival'] });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    expect(start.body).toMatchObject({ status: 'queued', provider: 'openai', model: 'gpt-5-mini', label: 'OpenAI gpt-5-mini', brand: null, competitors: [] });
    expect(dispatched).toEqual([start.body.id]);
    expect(await ledgers()).toEqual({ provider: RESERVE_USD, project: RESERVE_USD });
    // one at a time
    expect((await call('POST', P(), { brand: 'Acme PM' })).status).toBe(409);

    await consumer(message(start.body.id));
    await consumer(message(start.body.id)); // a duplicate message asks once
    expect(openai.mock.calls.filter(([u]) => !String(u).endsWith('/models'))).toHaveLength(1);
    expect(prompt).toContain('Business: Acme PM');
    expect(prompt).toContain('leave them out): Rival');

    const done = (await call('GET', P(), undefined, MEMBER)).body;
    expect(done).toMatchObject({
      status: 'done', error: null,
      brand: { name: 'Acme PM', aliases: ['Acme'], domains: ['acme-pm.com'], description: 'Acme PM is project management software for small agencies.' },
      // Rival is already listed, Acme PM is the brand, Mirror has the brand's domain, and one has no name
      competitors: [{ name: 'Taskly', aliases: ['Taskly App'], domains: ['taskly.com'], why: 'Same price range.' }],
    });
    expect(done.costUsd).toBeGreaterThan(0);
    expect(done.costUsd).toBeLessThan(RESERVE_USD);
    const l = await ledgers();
    expect(l.provider).toBeCloseTo(done.costUsd, 6);
    expect(l.project).toBeCloseTo(done.costUsd, 6);
  });

  it('fails an unreadable answer or a rejected key, charging only what was billed', async () => {
    answer = async () => new Response(answerWith('I could not find that business.'), { status: 200 });
    let id = (await call('POST', P(), { brand: 'Acme PM' })).body.id;
    await consumer(message(id));
    let r = (await call('GET', P())).body;
    expect(r).toMatchObject({ status: 'failed', error: expect.stringMatching(/nothing WGO could read/) });
    expect((await ledgers()).provider).toBeCloseTo(r.costUsd, 6);

    await execute('UPDATE ai_search_providers SET month_used = 0');
    await execute('UPDATE ai_search_settings SET month_spent_usd = 0');
    answer = async () => new Response(fixture('error-401'), { status: 401 });
    id = (await call('POST', P(), { domains: ['acme-pm.com'] })).body.id;
    await consumer(message(id));
    r = (await call('GET', P())).body;
    expect(r.status).toBe('failed');
    expect(r.error).not.toContain('GoodKey');
    expect(await ledgers()).toEqual({ provider: 0, project: 0 });
    expect((await query<{ suspended_reason: string }>(`SELECT suspended_reason FROM ai_search_providers WHERE provider = 'openai'`))[0].suspended_reason).toBe('key_rejected');
  });

  it('refuses over the project cap, and fails one that died with its function', async () => {
    await execute('UPDATE ai_search_settings SET project_cap_usd = 0.01 WHERE project_id = $1', [pid]);
    const capped = await call('POST', P(), { brand: 'Acme PM' });
    expect(capped.status).toBe(402);
    expect(await ledgers()).toEqual({ provider: 0, project: 0 });
    await execute('UPDATE ai_search_settings SET project_cap_usd = NULL');

    const id = (await call('POST', P(), { brand: 'Acme PM' })).body.id;
    const later = Date.now() + AF.STALE_MS + 1000;
    expect(await AF.getAutofill(pid, later)).toMatchObject({ id, status: 'failed', error: expect.stringMatching(/too long/), costUsd: RESERVE_USD });
    expect(await ledgers()).toEqual({ provider: RESERVE_USD, project: RESERVE_USD });
  });

  it('allows 10 a day', async () => {
    for (let i = 0; i < AF.MAX_PER_DAY; i++) {
      await query(`INSERT INTO ai_search_autofills (project_id, id, status, provider, model, input, created_by) VALUES ($1, gen_random_uuid(), 'done', 'openai', 'gpt-5-mini', '{}', $2)`, [pid, ADMIN]);
    }
    expect((await call('POST', P(), { brand: 'Acme PM' })).status).toBe(429);
  });
});
