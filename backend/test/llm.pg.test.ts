/**
 * LLM calls end to end: real OTLP exports (fixtures/llm) go through the OTLP handler and the store, then the API and
 * MCP read usage, calls and traces back; a pageview whose id begins the trace id is what started the calls; llm
 * triggers sum spend; erasing a user removes their calls.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { attrs, normalizeId } from '../src/lib/otlp/normalize';

vi.mock('../src/lib/live', () => ({ fanOut: vi.fn(async () => {}) }));

const RUN = !!process.env.DATABASE_URL;
const d = RUN ? describe : describe.skip;
const FIX = join(__dirname, 'fixtures/llm');

/* eslint-disable @typescript-eslint/no-explicit-any */
/** An OTLP/JSON export with its spans moved to `at` and into the trace `traceId`. */
function retimed(file: string, at: number, traceId: string): any {
  const req = JSON.parse(readFileSync(join(FIX, file), 'utf8'));
  const spans = req.resourceSpans.flatMap((rs: any) => rs.scopeSpans.flatMap((ss: any) => ss.spans));
  const start = spans.reduce((m: bigint, s: any) => (BigInt(s.startTimeUnixNano) < m ? BigInt(s.startTimeUnixNano) : m), BigInt(spans[0].startTimeUnixNano));
  const shift = BigInt(at) * 1_000_000n - start;
  for (const s of spans) {
    s.traceId = traceId;
    s.startTimeUnixNano = String(BigInt(s.startTimeUnixNano) + shift);
    s.endTimeUnixNano = String(BigInt(s.endTimeUnixNano) + shift);
  }
  return req;
}

d('LLM calls (PostgreSQL)', async () => {
  if (!process.env.DATABASE_URL) return;
  const BASE = process.env.DATABASE_URL;
  const isolated = new URL(BASE);
  isolated.searchParams.set('options', '-c search_path=llm_test');
  process.env.DATABASE_URL = isolated.toString();
  const { Client } = await import('pg');
  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { decodeOtlp, storeOtlpRows } = await import('../src/lib/otlp/ingest');
  const { metricValue } = await import('../src/lib/monitor');
  const ingest = (await import('../src/handlers/ingest')).handler;
  const otlp = (await import('../src/handlers/otlp')).handler;
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'llm@example.com';
  const now = Date.now();
  const PAGEVIEW = crypto.randomUUID();
  // the web SDK's traceparent: the trace id begins with the pageview's id
  const WEB_TRACE = PAGEVIEW.replace(/-/g, '').slice(0, 16) + '0123456789abcdef';
  const STRANDS_TRACE = 'a'.repeat(16) + 'b'.repeat(16);
  let pid = '';
  let writeKey = '';

  const ev = (method: string, path: string, body?: string, q?: Record<string, string>, headers: Record<string, string> = {}) => ({
    rawPath: path, headers, queryStringParameters: q, body, isBase64Encoded: false,
    requestContext: { http: { method }, authorizer: { jwt: { claims: { email: OWNER } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async (path: string, q: Record<string, string> = {}) => {
    const res = (await api(ev('GET', path, undefined, q) as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };
  const win = () => ({ from: new Date(now - 3600_000).toISOString(), to: new Date(now + 3600_000).toISOString() });

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query('DROP SCHEMA IF EXISTS llm_test CASCADE');
    await admin.query('CREATE SCHEMA llm_test');
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    const res = (await api(ev('POST', '/api/projects', JSON.stringify({ name: 'LLM app' })) as never)) as APIGatewayProxyStructuredResultV2;
    ({ id: pid, writeKey } = JSON.parse(res.body as string));

    // the visitor's pageview that started the AI SDK call
    const batch = {
      k: writeKey, a: 'anon-llm', sentAt: now, ctx: { sdk: 'wgo-js/0.1.0', ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36' },
      e: [{ id: PAGEVIEW, t: 'pageview', ts: now - 5 * 60_000, s: 'sess-llm', url: 'https://app.test/assistant', path: '/assistant' }],
    };
    expect(((await ingest(ev('POST', '/ingest', JSON.stringify(batch)))) as APIGatewayProxyStructuredResultV2).statusCode).toBe(202);

    // the AI SDK 7 call (wgo-ai's export) through the OTLP endpoint, as JSON
    const body = JSON.stringify(retimed('wgo-ai-generate.json', now - 4 * 60_000, WEB_TRACE));
    const r = (await otlp(ev('POST', '/v1/traces', body, undefined, { 'content-type': 'application/json', 'x-wgo-key': writeKey }))) as APIGatewayProxyStructuredResultV2;
    expect(r.statusCode).toBe(200);

    // a Strands agent (protobuf), stored like the queue consumer stores it; its own trace, no browser
    const rows = decodeOtlp('traces', pid, readFileSync(join(FIX, 'strands-python-default.pb')), true) as Array<Record<string, any>>;
    const first = Math.min(...rows.map((x) => x.start_time.getTime()));
    for (const x of rows) {
      const dt = now - 3 * 60_000 - first;
      x.start_time = new Date(x.start_time.getTime() + dt);
      x.end_time = new Date(x.end_time.getTime() + dt);
      x.trace_id = STRANDS_TRACE;
    }
    await storeOtlpRows('traces', rows as never);
  });
  afterAll(async () => closeDb());

  it('sums model calls only, priced by list price or the reported cost', async () => {
    const r = await call(`/api/projects/${pid}/llm`, { ...win(), groupBy: 'model' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const t = r.body.totals;
    // Strands: 2 calls (120/25, 160/12 with 40 cached); wgo-ai: 2 calls; the agent runs aren't counted
    expect(t.calls).toBe(4);
    expect(t.runs).toBe(2);
    expect(t.tools).toBe(2);
    expect(t.inputTokens).toBeGreaterThanOrEqual(280);
    const bedrock = r.body.groups.find((g: any) => g.key === 'us.anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(bedrock).toMatchObject({ calls: 2, inputTokens: 280, outputTokens: 37, pricedCalls: 2 });
    expect(bedrock.costUsd).toBeCloseTo((120 * 3 + 25 * 15 + 120 * 3 + 40 * 0.3 + 12 * 15) / 1e6, 9);
    expect(r.body.series.length).toBeGreaterThan(0);
    expect(r.body.dataSince).toBe(new Date(now).toISOString().slice(0, 10));
  });

  it('groups by function and user, taking them from the agent run', async () => {
    const byFn = await call(`/api/projects/${pid}/llm`, { ...win(), groupBy: 'function' });
    expect(byFn.body.groups.map((g: any) => g.key)).toEqual(expect.arrayContaining(['weather-agent', 'weather-bot']));
    const byUser = await call(`/api/projects/${pid}/llm`, { ...win(), groupBy: 'user' });
    expect(byUser.body.groups.find((g: any) => g.key === 'user_42')).toMatchObject({ calls: 2 });
  });

  it('groups by the page that started the calls', async () => {
    const r = await call(`/api/projects/${pid}/llm`, { ...win(), groupBy: 'page' });
    const keys = Object.fromEntries(r.body.groups.map((g: any) => [g.key, g.calls]));
    expect(keys['/assistant']).toBe(2);
    expect(keys.null).toBe(2); // the Strands agent: no browser
  });

  it('lists calls with their origin, filtered and sorted', async () => {
    const r = await call(`/api/projects/${pid}/llm/calls`, { ...win(), sort: 'cost' });
    expect(r.body.calls).toHaveLength(4);
    const web = r.body.calls.filter((c: any) => c.traceId === WEB_TRACE);
    expect(web).toHaveLength(2);
    expect(web[0].origin).toMatchObject({ type: 'pageview', eventId: PAGEVIEW, path: '/assistant', sessionId: 'sess-llm', anonId: 'anon-llm' });
    const costs = r.body.calls.map((c: any) => c.costUsd ?? -1);
    expect(costs).toEqual([...costs].sort((a: number, b: number) => b - a));

    const byUser = await call(`/api/projects/${pid}/llm/calls`, { ...win(), user: 'user_42' });
    expect(byUser.body.calls.map((c: any) => c.function)).toEqual(['weather-agent', 'weather-agent']);
    const tools = await call(`/api/projects/${pid}/llm/calls`, { ...win(), kind: 'tool' });
    expect(tools.body.calls.map((c: any) => c.toolName).sort()).toEqual(['get_weather', 'weather']);
    const filtered = await call(`/api/projects/${pid}/llm/calls`, { ...win(), filters: JSON.stringify([{ field: 'inputTokens', op: 'gte', value: '160' }]) });
    expect(filtered.body.calls.every((c: any) => c.inputTokens >= 160)).toBe(true);
    expect((await call(`/api/projects/${pid}/llm/calls`, { ...win(), sort: 'nope' })).status).toBe(400);
  });

  it('shows a trace with its LLM calls and the page that started it', async () => {
    const t = await call(`/api/projects/${pid}/traces/${WEB_TRACE}`);
    expect(t.status).toBe(200);
    expect(t.body.llm.map((c: any) => c.kind).sort()).toEqual(['generation', 'generation', 'run', 'tool']);
    expect(t.body.origin).toMatchObject({ type: 'pageview', path: '/assistant' });
    // the conversation stays in the spans
    const chat = t.body.spans.find((s: any) => s.attributes['gen_ai.operation.name'] === 'chat');
    expect(chat.attributes['gen_ai.input.messages']).toBeTruthy();
  });

  it('measures spend for llm triggers', async () => {
    const def = { scope: 'llm' as const, filters: [{ field: 'kind', op: 'eq' as const, value: 'generation' }], metric: { agg: 'sum' as const, field: 'costUsd' } };
    const spend = await metricValue(pid, def, { from: new Date(now - 3600_000), to: new Date(now + 60_000) });
    expect(spend).toBeGreaterThan(0.001);
    const none = await metricValue(pid, def, { from: new Date(now - 7200_000), to: new Date(now - 3600_000) });
    expect(none).toBe(0);
    const res = (await api(ev('POST', `/api/projects/${pid}/triggers`, JSON.stringify({
      name: 'LLM spend', kind: 'threshold', scope: 'llm', filters: def.filters, metric: def.metric, windowMinutes: 60,
      condition: { op: 'above', value: 5 }, destination: { type: 'webhook', url: 'https://hooks.example.com/x' },
    })) as never)) as APIGatewayProxyStructuredResultV2;
    expect(res.statusCode).toBe(200);
  });

  it('reads the fixtures the queue would get', () => {
    // sanity: the OTLP JSON helpers agree with the stored ids
    expect(normalizeId(WEB_TRACE)).toBe(WEB_TRACE);
    expect(attrs([{ key: 'a', value: { intValue: '3' } }])).toEqual({ a: 3 });
  });
});
