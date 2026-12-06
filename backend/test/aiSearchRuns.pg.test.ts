/**
 * The AI search pipeline against PostgreSQL: prompts and runs through the API, then each execution as the queue
 * consumer processes it, with OpenAI a stubbed fetch (fixtures in test/fixtures/aiSearch/openai) and Secrets Manager
 * an in-memory map. Covers the claim (a duplicate message asks once), the budget reservations in dollars and tokens
 * under concurrent executions, the project cap, settling to actual usage, the month rollover, alerts firing once,
 * suspensions, retries and failure accounting, and that no key reaches a table, response, S3 object or log line.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSearchRuns.pg.test.ts
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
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
const SCHEMA = 'ai_search_runs_test';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/aiSearch/openai/${name}.json`, import.meta.url), 'utf8');

d('AI search runs (PostgreSQL)', async () => {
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
  const RUNS = await import('../src/lib/aiSearch/runs');
  const { processExecution, RetryLater, MAX_ATTEMPTS } = await import('../src/lib/aiSearch/execute');
  const { checkAlerts } = await import('../src/lib/aiSearch/budget');
  const { location } = await import('../src/lib/store/files');
  const { rawQuery } = await import('../src/lib/store/duck');
  const { forgetFileLists } = await import('../src/lib/store/cache');

  const ADMIN = 'admin@example.com', MEMBER = 'member@example.com', STRANGER = 'stranger@example.com';
  const KEY = 'sk-proj-GoodKey1234567890abcdefGHIJ';
  const seen: string[] = []; // every API response body and log line: no key may appear in any
  const ev = (method: string, path: string, body: unknown, email: string, qs: Record<string, string> = {}) => ({
    rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: qs, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async (method: string, path: string, body?: unknown, email = ADMIN, qs?: Record<string, string>) => {
    IS.forgetSettings();
    const res = (await api(ev(method, path, body, email, qs) as never)) as APIGatewayProxyStructuredResultV2;
    seen.push(res.body as string);
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };

  // OpenAI: /models lists two models; /responses answers with what `answer` says (default: the success fixture)
  type Answer = () => Promise<Response>;
  let answer: Answer = async () => new Response(fixture('success'), { status: 200 });
  let asked = 0;
  const openai = vi.fn(async (u: string, init: RequestInit) => {
    seen.push(String(init.body ?? ''));
    if (u.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'gpt-5-mini' }, { id: 'my-model' }] }), { status: 200 });
    asked++;
    return answer();
  });

  let pid = '', prompts: string[] = [];
  const dispatched: string[] = [];
  const P = () => `/api/projects/${pid}/ai-search`;
  const month = new Date().toISOString().slice(0, 7);
  const provider = async () => (await query<{ month: string; month_used: number; suspended_reason: string | null; alerts_sent: number[] | null }>(
    'SELECT month, month_used, suspended_reason, alerts_sent FROM ai_search_providers WHERE provider = $1', ['openai']))[0];
  const project = async () => (await query<{ month_spent_usd: number; suspended_reason: string | null }>('SELECT month_spent_usd, suspended_reason FROM ai_search_settings WHERE project_id = $1', [pid]))[0];
  const exec = async (id: string) => (await query<Record<string, unknown>>('SELECT * FROM ai_search_executions WHERE project_id = $1 AND id = $2', [pid, id]))[0];
  const setBudget = (budget: { unit: 'usd' | 'tokens'; limit: number }, alertAt = [0.5, 0.8, 1]) => call('PUT', '/api/install/ai-search/providers/openai', { models: [{ id: 'gpt-5-mini' }], budget, alertAt });
  /** start a run (Run now) over `n` of the prompts and return its execution ids */
  const run = async (n = prompts.length) => {
    dispatched.length = 0;
    const r = await call('POST', `${P()}/runs`, { promptIds: prompts.slice(0, n) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { run: r.body, ids: [...dispatched] };
  };
  const RESERVE_USD = 40_000 * 0.25 / 1e6 + 6000 * 2 / 1e6 + 4 * 0.01; // gpt-5-mini's reservation: 0.062
  const ACTUAL_USD = 0.016508; // the success fixture at gpt-5-mini's prices

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    process.env.ADMIN_EMAILS = ADMIN;
    vi.stubGlobal('fetch', openai);
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { seen.push(args.map(String).join(' ')); });
    }
    RUNS.setDispatcher(async (_pid, ids) => { dispatched.push(...ids); });

    pid = (await call('POST', '/api/projects', { name: 'Pingis' })).body.id;
    await call('POST', `/api/projects/${pid}/members`, { email: MEMBER, role: 'member' });
    await call('PATCH', '/api/install/ai-search', { enabled: true });
    expect((await call('PUT', '/api/install/ai-search/providers/openai', { apiKey: KEY, models: [{ id: 'gpt-5-mini' }], budget: { unit: 'usd', limit: 10 } })).status).toBe(200);
    const s = await call('PATCH', `${P()}/settings`, { enabled: true, brand: 'Acme PM', domains: ['acme-pm.com'], competitors: [{ name: 'Rival', domains: ['rival.io'] }], providers: [{ provider: 'openai', model: 'gpt-5-mini', enabled: true }], location: { country: 'SE', city: 'Stockholm' } });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
  });

  beforeEach(async () => {
    // each test starts with no runs, empty ledgers and the default answer
    await execute('DELETE FROM ai_search_executions');
    await execute('DELETE FROM ai_search_runs');
    await execute(`UPDATE ai_search_providers SET month = NULL, month_used = 0, alerts_sent = '[]', suspended_at = NULL, suspended_reason = NULL, enabled = true`);
    await execute('UPDATE ai_search_settings SET month = NULL, month_spent_usd = 0, suspended_at = NULL, suspended_reason = NULL, project_cap_usd = NULL, enabled = true');
    await setBudget({ unit: 'usd', limit: 10 });
    answer = async () => new Response(fixture('success'), { status: 200 });
    asked = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    RUNS.setDispatcher(null);
    delete process.env.ADMIN_EMAILS;
    delete process.env.SECRET_PREFIX;
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  it('keeps a project’s questions: owners write them, members read them', async () => {
    expect((await call('POST', `${P()}/prompts`, { text: 'Best ping pong club in Stockholm?' }, MEMBER)).status).toBe(403);
    expect((await call('POST', `${P()}/prompts`, { text: '   ' })).status).toBe(400);
    expect((await call('POST', `${P()}/prompts`, { text: 'x'.repeat(501) })).status).toBe(400);
    expect((await call('POST', `${P()}/prompts`, { text: 'Hi', market: 'Sweden' })).status).toBe(400);
    const texts = ['Best ping pong club in Stockholm?', 'Where can kids learn table tennis?', 'Which table tennis bat should a beginner buy?', 'Table tennis tables for clubs', 'Is table tennis good exercise?'];
    for (const [i, text] of texts.entries()) {
      const r = await call('POST', `${P()}/prompts`, { text: ` ${text} `, topic: i < 2 ? 'clubs' : 'gear', language: 'EN', market: i === 0 ? 'se' : null });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      prompts.push(r.body.id);
    }
    expect((await call('POST', `${P()}/prompts`, { text: texts[0].toUpperCase() })).status).toBe(409);
    const list = (await call('GET', `${P()}/prompts`, undefined, MEMBER)).body;
    expect(list.map((p: { text: string }) => p.text)).toEqual(texts);
    expect(list[0]).toMatchObject({ topic: 'clubs', language: 'en', market: 'SE', enabled: true, source: 'manual', createdBy: ADMIN });
    expect([403, 404]).toContain((await call('GET', `${P()}/prompts`, undefined, STRANGER)).status);
    // edit and delete; a deleted question isn't listed or asked
    const extra = (await call('POST', `${P()}/prompts`, { text: 'Delete me' })).body.id;
    expect((await call('PATCH', `${P()}/prompts/${extra}`, { topic: 'misc', enabled: false })).body).toMatchObject({ topic: 'misc', enabled: false });
    expect((await call('DELETE', `${P()}/prompts/${extra}`)).status).toBe(200);
    expect((await call('PATCH', `${P()}/prompts/${extra}`, { topic: 'x' })).status).toBe(404);
    expect((await call('GET', `${P()}/prompts`)).body).toHaveLength(5);
  });

  it('starts a run with one execution per question and model, says what it can cost, and allows one at a time', async () => {
    const est = (await call('GET', `${P()}/runs/estimate`, undefined, MEMBER, { promptIds: prompts.slice(0, 2).join(',') })).body;
    expect(est).toMatchObject({ questions: 2, byModel: [{ provider: 'openai', model: 'gpt-5-mini', questions: 2, maxTokens: 92_000 }] });
    expect(est.maxUsd).toBeCloseTo(2 * RESERVE_USD, 4);
    expect((await call('POST', `${P()}/runs`, {}, MEMBER)).status).toBe(403);
    expect((await call('POST', `${P()}/runs`, { promptIds: ['not-an-id'] })).status).toBe(400);

    const { run: r, ids } = await run();
    expect(r).toMatchObject({ trigger: 'manual', requestedBy: ADMIN, status: 'queued', counts: { total: 5, queued: 5 } });
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    expect((await call('POST', `${P()}/runs`, {})).status).toBe(409);
    // the members' view of runs
    expect((await call('GET', `${P()}/runs`, undefined, MEMBER)).body.map((x: { id: string }) => x.id)).toEqual([r.id]);
    const detail = (await call('GET', `${P()}/runs/${r.id}`, undefined, MEMBER)).body;
    expect(detail.executions.map((e: { prompt: string }) => e.prompt)).toHaveLength(5);
    expect(detail.executions[0]).toMatchObject({ provider: 'openai', model: 'gpt-5-mini', status: 'queued', attempts: 0, costUsd: null });

    // cancel: nothing more is asked
    const c = (await call('POST', `${P()}/runs/${r.id}/cancel`)).body;
    expect(c).toMatchObject({ status: 'cancelled', counts: { cancelled: 5 } });
    expect(await processExecution(pid, ids[0])).toBeNull();
    expect(asked).toBe(0);
  });

  it('asks a question once, however often its message arrives, and stores the answer', async () => {
    const { run: r, ids } = await run(1);
    const [first, again] = await Promise.all([processExecution(pid, ids[0]), processExecution(pid, ids[0])]);
    expect([first, again].sort()).toEqual(['done', null]);
    expect(await processExecution(pid, ids[0])).toBeNull();
    expect(asked).toBe(1);

    // what was sent: the prompt and the search options (the market's country), the key only in the header
    const [, init] = openai.mock.calls.find(([u]) => u.endsWith('/responses'))!;
    const body = JSON.parse(init.body as string);
    expect(body.input).toBe('Best ping pong club in Stockholm?');
    expect(body.tools[0].user_location).toEqual({ type: 'approximate', country: 'SE', city: 'Stockholm' });

    const e = await exec(ids[0]);
    expect(e).toMatchObject({ status: 'done', attempts: 1, reserved: null, reserved_usd: null, search_calls: 1, error_code: null });
    expect(Number(e.input_tokens)).toBe(18734);
    expect(Number(e.cost_usd)).toBeCloseTo(ACTUAL_USD, 6);
    // the raw response in S3, without the key
    const raw = await location().get(e.raw_key as string);
    expect(JSON.parse(gunzipSync(raw!).toString()).model).toBe('gpt-5-mini-2025-08-07');
    expect(e.raw_key).toMatch(new RegExp(`^ai-search/project_id=${pid}/\\d{4}-\\d{2}-\\d{2}/${ids[0]}\\.json\\.gz$`));
    // the answer and its citations in Parquet
    forgetFileLists();
    const win = { from: new Date(Date.now() - 86400e3), to: new Date(Date.now() + 86400e3) };
    const [resp] = await rawQuery<Record<string, unknown>>(pid, win, 'SELECT * FROM ai_responses');
    expect(resp).toMatchObject({ id: ids[0], run_id: r.id, prompt_id: prompts[0], topic: 'clubs', provider: 'openai', model: 'gpt-5-mini', model_version: 'gpt-5-mini-2025-08-07', status: 'ok', citation_count: 4 });
    // what the answer says about the brand: first in its list, its site cited
    expect(resp).toMatchObject({ analysis_version: 2, brand_mentioned: 1, brand_cited: 1, brand_rank: 1 });
    // and the competitor's: second in the list, its site only consulted
    const rivalId = (await call('GET', `${P()}/settings`)).body.competitors[0].id;
    const entities = typeof resp.entities === 'string' ? JSON.parse(resp.entities) : resp.entities;
    expect(entities).toEqual([
      { id: 'brand', mentioned: true, cited: true, rank: 1, method: 'match' },
      { id: rivalId, mentioned: true, cited: false, rank: 2, method: 'match' },
    ]);
    const cites = await rawQuery<{ url: string; host: string; inline: number; position: number; own: number; competitor_id: string | null }>(pid, win, 'SELECT url, host, inline, position, own, competitor_id FROM ai_citations ORDER BY position');
    const rival = (await call('GET', `${P()}/settings`)).body.competitors[0].id;
    expect(cites.map((c) => [c.position, c.host, c.inline, c.own, c.competitor_id])).toEqual([
      [1, 'acme-pm.com', 1, 1, null], [2, 'example-reviews.com', 1, 0, null], [3, 'rival.io', 0, 0, rival], [4, 'docs.acme-pm.com', 0, 1, null],
    ]);
    // the run is done, the ledgers hold the actual cost
    expect((await call('GET', `${P()}/runs/${r.id}`)).body).toMatchObject({ status: 'done', counts: { done: 1, total: 1 } });
    expect(Number((await provider()).month_used)).toBeCloseTo(ACTUAL_USD, 6);
    expect(Number((await project()).month_spent_usd)).toBeCloseTo(ACTUAL_USD, 6);
  });

  it('never lets concurrent questions overrun a dollar budget, and suspends the provider when it’s used up', async () => {
    await setBudget({ unit: 'usd', limit: 0.13 }); // room for two reservations of 0.062, not three
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    answer = async () => { await gate; return new Response(fixture('success'), { status: 200 }); };
    const { run: r, ids } = await run(3);
    const pending = ids.map((id) => processExecution(pid, id));
    await vi.waitFor(() => expect(asked).toBe(2));
    // while two are being asked, their reservations hold the budget
    expect(Number((await provider()).month_used)).toBeCloseTo(2 * RESERVE_USD, 6);
    expect((await call('GET', '/api/install/ai-search')).body.providers[0].usage).toMatchObject({ reserved: expect.closeTo(2 * RESERVE_USD, 6) });
    release();
    expect((await Promise.all(pending)).sort()).toEqual(['done', 'done', 'skipped_budget']);
    expect(asked).toBe(2);
    const p = await provider();
    expect(Number(p.month_used)).toBeCloseTo(2 * ACTUAL_USD, 6);
    expect(p.suspended_reason).toBe('budget');
    const skipped = (await query<{ error_code: string; reserved: number | null }>(`SELECT error_code, reserved FROM ai_search_executions WHERE status = 'skipped_budget'`))[0];
    expect(skipped).toEqual({ error_code: 'budget', reserved: null });
    expect((await call('GET', `${P()}/runs/${r.id}`)).body).toMatchObject({ status: 'partial', counts: { done: 2, skipped_budget: 1 } });
    // used up: Run now is refused until an admin raises the budget, which lifts the suspension
    expect((await call('POST', `${P()}/runs`, {})).status).toBe(402);
    await setBudget({ unit: 'usd', limit: 20 });
    expect((await provider()).suspended_reason).toBeNull();
    expect((await call('POST', `${P()}/runs`, {})).status).toBe(200);
  });

  it('counts a token budget in input and output tokens', async () => {
    await setBudget({ unit: 'tokens', limit: 100_000 }); // reservations of 46,000 tokens: two fit
    const { ids } = await run(3);
    expect(await processExecution(pid, ids[0])).toBe('done');
    expect(Number((await provider()).month_used)).toBe(19_646);
    expect(await processExecution(pid, ids[1])).toBe('done');
    expect(Number((await provider()).month_used)).toBe(2 * 19_646);
    // 39,292 + 46,000 still fits; the next one wouldn't
    expect(await processExecution(pid, ids[2])).toBe('done');
    expect(Number((await provider()).month_used)).toBe(3 * 19_646);
    // dollars are still recorded for the project, from the list price
    expect(Number((await project()).month_spent_usd)).toBeCloseTo(3 * ACTUAL_USD, 6);
  });

  it('stops a project at its cap without touching the provider budget it didn’t use', async () => {
    await call('PATCH', `${P()}/settings`, { projectCapUsd: 0.1 });
    const { ids } = await run(5);
    const out = [];
    for (const id of ids) out.push(await processExecution(pid, id));
    // 0.0165 settled per answer: the 4th reservation (0.0495 + 0.062) passes the cap
    expect(out).toEqual(['done', 'done', 'done', 'skipped_budget', 'skipped_budget']);
    expect((await project()).suspended_reason).toBe('cap');
    expect(Number((await project()).month_spent_usd)).toBeCloseTo(3 * ACTUAL_USD, 6);
    expect(Number((await provider()).month_used)).toBeCloseTo(3 * ACTUAL_USD, 6);
    expect((await call('GET', `${P()}/settings`)).body.suspended).toMatchObject({ reason: 'cap' });
    expect((await query(`SELECT error_code FROM ai_search_executions WHERE status = 'skipped_budget'`)).map((r) => r.error_code)).toEqual(['cap', 'cap']);
    // a higher cap lifts it
    await call('PATCH', `${P()}/settings`, { projectCapUsd: 5 });
    expect((await project()).suspended_reason).toBeNull();
  });

  it('starts a new month with an empty ledger, lifting last month’s budget suspension and alerts', async () => {
    await execute(`UPDATE ai_search_providers SET month = '2020-01', month_used = 999, alerts_sent = '[0.5, 0.8, 1]', suspended_at = '2020-01-20', suspended_reason = 'budget'`);
    await execute(`UPDATE ai_search_settings SET month = '2020-01', month_spent_usd = 999, suspended_at = '2020-01-20', suspended_reason = 'cap', project_cap_usd = 1`);
    const { ids } = await run(1);
    expect(await processExecution(pid, ids[0])).toBe('done');
    const p = await provider();
    expect(p).toMatchObject({ month, suspended_reason: null, alerts_sent: [] });
    expect(Number(p.month_used)).toBeCloseTo(ACTUAL_USD, 6);
    expect(Number((await project()).month_spent_usd)).toBeCloseTo(ACTUAL_USD, 6);
  });

  it('records each alert threshold once a month', async () => {
    await setBudget({ unit: 'usd', limit: 0.1 }, [0.25, 0.5, 1]);
    const { ids } = await run(2);
    expect(await processExecution(pid, ids[0])).toBe('done'); // 16.5%
    expect((await provider()).alerts_sent).toEqual([]);
    expect(await processExecution(pid, ids[1])).toBe('done'); // 33%
    expect((await provider()).alerts_sent).toEqual([0.25]);
    expect(seen.filter((l) => l.includes('"event":"budget_alert"') && l.includes('"percent":25'))).toHaveLength(1);
    // two settlements checking at once record a threshold once
    await execute('UPDATE ai_search_providers SET month_used = 0.06');
    const both = await Promise.all([checkAlerts('openai', Date.now()), checkAlerts('openai', Date.now())]);
    expect(both.flat()).toEqual([0.5]);
    expect((await provider()).alerts_sent).toEqual([0.25, 0.5]);
    expect((await call('GET', '/api/install/ai-search')).body.providers[0].usage.alerted).toEqual([0.25, 0.5]);
  });

  it('retries a busy or failing provider, releasing what wasn’t billed, and fails the question after the last attempt', async () => {
    const { run: r, ids } = await run(1);
    answer = async () => new Response('{"error":{"message":"overloaded"}}', { status: 503 });
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      const err = await processExecution(pid, ids[0]).catch((e) => e);
      expect(err).toBeInstanceOf(RetryLater);
      expect(err.delayMs).toBe(attempt === 1 ? 30_000 : 120_000);
      expect(await exec(ids[0])).toMatchObject({ status: 'queued', attempts: attempt, reserved: null, error_code: 'server' });
      expect(Number((await provider()).month_used)).toBe(0);
    }
    expect(await processExecution(pid, ids[0])).toBe('failed');
    expect(await exec(ids[0])).toMatchObject({ status: 'failed', attempts: 3, error_code: 'server', cost_usd: null });
    expect(Number((await provider()).month_used)).toBe(0);
    expect((await call('GET', `${P()}/runs/${r.id}`)).body).toMatchObject({ status: 'failed', counts: { failed: 1 } });
    forgetFileLists();
    const win = { from: new Date(Date.now() - 86400e3), to: new Date(Date.now() + 86400e3) };
    expect(await rawQuery(pid, win, `SELECT status, error_code, text FROM ai_responses WHERE id = '${ids[0]}'`)).toEqual([{ status: 'failed', error_code: 'server', text: null }]);
  });

  it('waits as long as a rate-limited provider asks, through the queue', async () => {
    const { ids } = await run(1);
    answer = async () => new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'retry-after': '7' } });
    const visibility: number[] = [];
    process.env.AI_SEARCH_QUEUE_URL = 'https://sqs.example.com/q';
    const sqs = await import('@aws-sdk/client-sqs');
    const send = vi.spyOn(sqs.SQSClient.prototype, 'send').mockImplementation(async (c: unknown) => { visibility.push((c as { input: { VisibilityTimeout: number } }).input.VisibilityTimeout); return {}; });
    try {
      const out = await consumer({ Records: [{ messageId: 'm1', receiptHandle: 'rh', body: JSON.stringify({ projectId: pid, executionId: ids[0] }) }] } as never);
      expect(out).toEqual({ batchItemFailures: [{ itemIdentifier: 'm1' }] });
      expect(visibility).toEqual([7]);
      // a malformed message is dropped, not retried
      expect(await consumer({ Records: [{ messageId: 'm2', receiptHandle: 'rh', body: 'nope' }] } as never)).toEqual({ batchItemFailures: [] });
    } finally {
      send.mockRestore();
      delete process.env.AI_SEARCH_QUEUE_URL;
    }
    answer = async () => new Response(fixture('success'), { status: 200 });
    const ok = await consumer({ Records: [{ messageId: 'm1', receiptHandle: 'rh', body: JSON.stringify({ projectId: pid, executionId: ids[0] }) }] } as never);
    expect(ok).toEqual({ batchItemFailures: [] });
    expect(await exec(ids[0])).toMatchObject({ status: 'done', attempts: 2, error_code: null, error: null });
  });

  it('counts a call that timed out as spent, since the provider may have billed it', async () => {
    const { ids } = await run(1);
    answer = async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); };
    expect(await processExecution(pid, ids[0]).catch((e) => e)).toBeInstanceOf(RetryLater);
    expect(Number((await provider()).month_used)).toBeCloseTo(RESERVE_USD, 6);
    expect(Number((await exec(ids[0])).cost_usd)).toBeCloseTo(RESERVE_USD, 6);
    answer = async () => new Response(fixture('success'), { status: 200 });
    expect(await processExecution(pid, ids[0])).toBe('done');
    expect(Number((await provider()).month_used)).toBeCloseTo(RESERVE_USD + ACTUAL_USD, 6);
    expect(Number((await exec(ids[0])).cost_usd)).toBeCloseTo(RESERVE_USD + ACTUAL_USD, 6);
  });

  it('fails a question the provider won’t take, charging nothing', async () => {
    const { ids } = await run(2);
    answer = async () => new Response(fixture('error-400-tool'), { status: 400 });
    expect(await processExecution(pid, ids[0])).toBe('failed');
    expect(await exec(ids[0])).toMatchObject({ status: 'failed', attempts: 1, error_code: 'bad_request', cost_usd: null });
    expect(String((await exec(ids[0])).error)).toContain('not supported');
    expect(Number((await provider()).month_used)).toBe(0);
    expect((await provider()).suspended_reason).toBeNull();
    // an unreadable answer may have been billed
    answer = async () => new Response('<html>oops</html>', { status: 200 });
    expect(await processExecution(pid, ids[1])).toBe('failed');
    expect(await exec(ids[1])).toMatchObject({ error_code: 'malformed' });
    expect(Number((await provider()).month_used)).toBeCloseTo(RESERVE_USD, 6);
  });

  it('suspends the provider for every project when its key is rejected, but not when the key was just replaced', async () => {
    const { ids } = await run(3);
    // the admin saved a new key while this question was being asked with the old one: ask again
    answer = async () => {
      secrets.set('wgo-test/ai-search/openai', 'sk-proj-NewKey1234567890abcdefKLMN');
      return new Response(fixture('error-401'), { status: 401 });
    };
    expect(await processExecution(pid, ids[0]).catch((e) => e)).toBeInstanceOf(RetryLater);
    expect((await provider()).suspended_reason).toBeNull();
    secrets.set('wgo-test/ai-search/openai', KEY);
    IS.forgetSettings();
    // the saved key itself is rejected
    answer = async () => new Response(fixture('error-401'), { status: 401 });
    expect(await processExecution(pid, ids[1])).toBe('failed');
    expect(await exec(ids[1])).toMatchObject({ error_code: 'auth' });
    expect(String((await exec(ids[1])).error)).not.toMatch(/sk-proj|GHIJ/);
    expect((await provider()).suspended_reason).toBe('key_rejected');
    expect((await call('GET', '/api/install/ai-search')).body.providers[0].suspended).toMatchObject({ reason: 'key_rejected' });
    // what's left isn't asked
    asked = 0;
    expect(await processExecution(pid, ids[2])).toBe('cancelled');
    expect(await exec(ids[2])).toMatchObject({ error_code: 'provider_off' });
    expect(asked).toBe(0);
    expect((await call('POST', `${P()}/runs`, {})).status).toBe(409);
    // a new key lifts it
    expect((await call('PUT', '/api/install/ai-search/providers/openai', { apiKey: KEY, models: [{ id: 'gpt-5-mini' }], budget: { unit: 'usd', limit: 10 } })).status).toBe(200);
    expect((await provider()).suspended_reason).toBeNull();
  });

  it('suspends the provider when the account is out of credit, until it’s saved again', async () => {
    const { ids } = await run(1);
    answer = async () => new Response(fixture('error-429-quota'), { status: 429 });
    expect(await processExecution(pid, ids[0])).toBe('failed');
    expect(await exec(ids[0])).toMatchObject({ error_code: 'quota', attempts: 1 });
    expect((await provider()).suspended_reason).toBe('quota');
    await setBudget({ unit: 'usd', limit: 10 });
    expect((await provider()).suspended_reason).toBeNull();
  });

  it('drops the rest of a run when the project or install is turned off', async () => {
    const { run: r, ids } = await run(2);
    await call('PATCH', `${P()}/settings`, { enabled: false });
    expect(await processExecution(pid, ids[0])).toBe('cancelled');
    expect(await exec(ids[0])).toMatchObject({ error_code: 'off' });
    await call('PATCH', `${P()}/settings`, { enabled: true });
    await call('PATCH', '/api/install/ai-search', { enabled: false });
    IS.forgetSettings();
    expect(await processExecution(pid, ids[1])).toBe('cancelled');
    expect((await call('GET', `${P()}/runs/${r.id}`)).body.status).toBe('cancelled');
    expect((await call('POST', `${P()}/runs`, {})).status).toBe(409);
    await call('PATCH', '/api/install/ai-search', { enabled: true });
    expect(asked).toBe(0);
  });

  it('runs on schedule once per slot, and gives up on questions that can’t finish', async () => {
    const now = Date.now();
    const hour = new Date(now).getUTCHours();
    await call('PATCH', `${P()}/settings`, { schedule: 'daily', hour, tz: 'UTC' });
    await execute('UPDATE ai_search_settings SET last_slot = NULL');
    await execute(`DELETE FROM job_state WHERE name = 'ai_search_sweep'`);
    dispatched.length = 0;
    expect(await RUNS.sweep(now)).toMatchObject({ started: 1 });
    expect(dispatched).toHaveLength(5);
    await execute(`DELETE FROM job_state WHERE name = 'ai_search_sweep'`);
    expect(await RUNS.sweep(now + 60_000)).toMatchObject({ started: 0 });
    // the same slot again (say, a sweep that lost its job state) makes no second run
    const slot = Math.floor(now / 3600e3) * 3600e3;
    const a = await RUNS.startRun(pid, null, 'scheduled', { slot }, now).catch((e) => e);
    expect(a.status ?? a.id).toBeTruthy();
    expect((await query('SELECT id FROM ai_search_runs')).length).toBe(1);
    const [scheduled] = (await call('GET', `${P()}/runs`)).body;
    expect(scheduled).toMatchObject({ trigger: 'scheduled', requestedBy: null });

    // one question was claimed by a function that died; one never left the queue
    const ids = dispatched;
    await execute(`UPDATE ai_search_executions SET status = 'running', started_at = $2, reserved = 0.062, reserved_usd = 0.062 WHERE id = $1`, [ids[0], new Date(now - 2 * 3600e3)]);
    await execute(`UPDATE ai_search_executions SET created_at = $2 WHERE id <> $1`, [ids[0], new Date(now - 25 * 3600e3)]);
    expect(await RUNS.expireStale(now)).toBe(5);
    expect((await exec(ids[0]))).toMatchObject({ status: 'failed', error_code: 'lost', reserved: null });
    expect(Number((await exec(ids[0])).cost_usd)).toBeCloseTo(0.062, 6);
    expect((await exec(ids[1]))).toMatchObject({ status: 'failed', error_code: 'expired' });
    expect((await call('GET', `${P()}/runs/${scheduled.id}`)).body.status).toBe('failed');
    await call('PATCH', `${P()}/settings`, { schedule: 'off' });
  });

  it('a question whose function died is asked again after its lease, without reserving twice', async () => {
    const { ids } = await run(1);
    const now = Date.now();
    // claimed and reserved 10 minutes ago, then the function died
    await execute(`UPDATE ai_search_executions SET status = 'running', attempts = 1, started_at = $2, reserved = $3, reserved_usd = $3 WHERE id = $1`, [ids[0], new Date(now - 600e3), RESERVE_USD]);
    await execute(`UPDATE ai_search_providers SET month = $1, month_used = $2`, [month, RESERVE_USD]);
    await execute(`UPDATE ai_search_settings SET month = $1, month_spent_usd = $2`, [month, RESERVE_USD]);
    expect(await processExecution(pid, ids[0], now)).toBe('done');
    expect(await exec(ids[0])).toMatchObject({ attempts: 2 });
    expect(Number((await provider()).month_used)).toBeCloseTo(ACTUAL_USD, 6);
    expect(Number((await project()).month_spent_usd)).toBeCloseTo(ACTUAL_USD, 6);
  });

  it('never stores, returns or logs a key', async () => {
    for (const t of ['ai_search_providers', 'ai_search_settings', 'ai_search_prompts', 'ai_search_runs', 'ai_search_executions', 'install_settings']) {
      const rows = await query(`SELECT * FROM ${t}`);
      expect(JSON.stringify(rows), t).not.toContain(KEY);
    }
    for (const f of await location().list('ai-search/')) {
      expect(gunzipSync((await location().get(f.key))!).toString()).not.toContain(KEY);
    }
    expect(seen.length).toBeGreaterThan(50);
    for (const s of seen) {
      expect(s).not.toContain(KEY);
      expect(s).not.toContain('GoodKey');
    }
  });
});
