import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listCost, normalizeModel, priceOf, providerOfModel } from '../src/lib/llmPrices';
import { decodeOtlp } from '../src/lib/otlp/ingest';
import { extractLlmCalls, toLlmCall, type LlmCallRow } from '../src/lib/otlp/llm';
import type { SpanRow } from '../src/lib/otlp/normalize';
import { matchesAll } from '../src/lib/filterMatch';

const PID = '11111111-1111-4111-8111-111111111111';
const FIX = join(__dirname, 'fixtures/llm');

/** The spans of real OTLP exports (fixtures/llm/README.md), decoded as ingest decodes them. */
export function fixtureSpans(...files: string[]): SpanRow[] {
  return files.flatMap((f) => decodeOtlp('traces', PID, readFileSync(join(FIX, f)), f.endsWith('.pb')) as SpanRow[]);
}

const pick = (r: LlmCallRow) => ({
  kind: r.kind, provider: r.provider, model: r.model, function: r.function, user: r.user_id, conversation: r.conversation_id,
  input: r.input_tokens, output: r.output_tokens, cacheRead: r.cache_read_tokens ?? 0, tool: r.tool_name, status: r.status,
});
const models = (rows: LlmCallRow[]) => rows.filter((r) => r.kind === 'generation');

describe('model ids and prices', () => {
  it('normalizes provider, Bedrock, Vertex and dated ids', () => {
    expect(normalizeModel('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe('claude-sonnet-4-5');
    expect(normalizeModel('global.anthropic.claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeModel('anthropic.claude-3-haiku-20240307-v1:0')).toBe('claude-3-haiku');
    expect(normalizeModel('amazon.nova-pro-v1:0')).toBe('nova-pro');
    expect(normalizeModel('claude-3-5-sonnet@20240620')).toBe('claude-3-5-sonnet');
    expect(normalizeModel('anthropic/claude-sonnet-4.5')).toBe('claude-sonnet-4-5');
    expect(normalizeModel('openai/gpt-4o-mini')).toBe('gpt-4o-mini');
    expect(normalizeModel('gpt-4o-2024-08-06')).toBe('gpt-4o');
    expect(normalizeModel('ft:gpt-4o-mini-2024-07-18:acme::abc123')).toBe('gpt-4o-mini');
    expect(normalizeModel('models/gemini-2.5-flash')).toBe('gemini-2.5-flash');
    expect(normalizeModel('')).toBeNull();
  });

  it('prices only models it knows, never by a looser prefix', () => {
    expect(priceOf('claude-opus-4-5-20251101')?.input).toBe(5);
    expect(priceOf('claude-opus-4-20250514')?.input).toBe(15);
    expect(priceOf('gemini-2.5-flash-preview-09-2025')?.input).toBe(0.3);
    // a newer version than the table must not be priced as its family's first
    expect(priceOf('claude-opus-4-9')).toBeNull();
    expect(priceOf('gpt-5.9')).toBeNull();
    expect(priceOf('llama-3.1-70b')).toBeNull();
  });

  it('costs uncached input, cache reads and writes and output separately', () => {
    // input counts cached tokens: 1000 in of which 400 read and 100 written; claude-sonnet-4-5 $3/$15, read 0.3, write 3.75
    expect(listCost('claude-sonnet-4-5', { input: 1000, output: 200, cacheRead: 400, cacheWrite: 100 })).toBeCloseTo((500 * 3 + 400 * 0.3 + 100 * 3.75 + 200 * 15) / 1e6, 9);
    expect(listCost('claude-opus-5-5', { input: 1000, output: 0, cacheRead: 1000, cacheWrite: 0 })).toBeCloseTo(1000 * 0.2 / 1e6, 9);
    expect(listCost('unknown-model', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });

  it('tells the provider from the model when telemetry names only the framework', () => {
    expect(providerOfModel('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe('aws.bedrock');
    expect(providerOfModel('claude-haiku-4-5')).toBe('anthropic');
    expect(providerOfModel('gpt-4o-mini')).toBe('openai');
    expect(providerOfModel('o4-mini')).toBe('openai');
    expect(providerOfModel('gemini-2.5-pro')).toBe('gcp.gemini');
  });
});

// Every fixture is the same scenario: a tool call to get_weather (usage 120/25), then the answer (160/12, 40 cached).
const CALL_1 = { input: 120, output: 25, cacheRead: 0 };
const CALL_2 = { input: 160, output: 12, cacheRead: 40 };

describe('LLM calls from real exports', () => {
  it.each([
    ['Strands Python, default conventions', ['strands-python-default.pb']],
    ['Strands Python, latest conventions', ['strands-python-latest.pb']],
    ['Strands TypeScript', ['strands-ts.json']],
  ])('%s: two Bedrock model calls, a tool and the agent run', (_, files) => {
    const rows = extractLlmCalls(fixtureSpans(...files));
    expect(rows.map((r) => r.kind).sort()).toEqual(['generation', 'generation', 'run', 'tool']);
    const [a, b] = models(rows).sort((x, y) => (x.input_tokens ?? 0) - (y.input_tokens ?? 0));
    const common = { provider: 'aws.bedrock', model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', function: 'weather-agent', user: 'user_42', conversation: 'sess_1', status: 'ok' };
    expect(pick(a)).toMatchObject({ ...common, ...CALL_1 });
    expect(pick(b)).toMatchObject({ ...common, ...CALL_2 });
    // list price of claude-sonnet-4-5: $3 / $15, cache read $0.30
    expect(a.cost_usd).toBeCloseTo((120 * 3 + 25 * 15) / 1e6, 9);
    expect(b.cost_usd).toBeCloseTo((120 * 3 + 40 * 0.3 + 12 * 15) / 1e6, 9);
    expect(a.cost_source).toBe('list');
    expect(a.finish_reason).toMatch(/tool_?use/i);
    // the agent run repeats the usage: it's kept, but never costed
    const run = rows.find((r) => r.kind === 'run')!;
    expect([run.input_tokens, run.output_tokens, run.cost_usd]).toEqual([280, 37, null]);
    expect(pick(rows.find((r) => r.kind === 'tool')!)).toMatchObject({ tool: 'get_weather', provider: null, model: null, status: 'ok' });
  });

  it.each([
    ['AI SDK 7 with @ai-sdk/otel', ['aisdk7-otel.pb'], 'chat'],
    ['AI SDK 7 streaming', ['aisdk7-otel-stream.pb'], 'chat'],
    ['AI SDK 6 spans', ['aisdk6-legacy.pb'], 'ai.generateText.doGenerate'],
    ['AI SDK 6 streaming, the run in a later request', ['aisdk6-legacy-stream.1.pb', 'aisdk6-legacy-stream.2.pb'], 'ai.streamText.doStream'],
  ])('%s', (_, files, operation) => {
    const rows = extractLlmCalls(fixtureSpans(...files));
    const [a, b] = models(rows).sort((x, y) => (x.input_tokens ?? 0) - (y.input_tokens ?? 0));
    const common = { provider: 'openai', model: 'gpt-4o-mini', function: 'weather-chat', user: 'user_42', status: 'ok' };
    expect(pick(a)).toMatchObject({ ...common, ...CALL_1 });
    expect(a.operation).toBe(operation);
    expect(pick(b)).toMatchObject({ ...common, input: 160, output: 12 });
    expect(a.cost_usd).toBeCloseTo((120 * 0.15 + 25 * 0.6) / 1e6, 9);
    expect(rows.filter((r) => r.kind === 'tool').map((r) => r.tool_name)).toEqual(['get_weather']);
    expect(rows.filter((r) => r.kind === 'run')).toHaveLength(1);
  });

  it('reads time to first token from streaming calls', () => {
    for (const f of ['aisdk7-otel-stream.pb', 'aisdk6-legacy-stream.1.pb']) {
      expect(models(extractLlmCalls(fixtureSpans(f))).every((r) => r.ttft_ms !== null && r.ttft_ms >= 0)).toBe(true);
    }
  });

  it.each([['wgo-ai-generate.json'], ['wgo-ai-stream.json']])('wgo-ai: %s', (f) => {
    const rows = extractLlmCalls(fixtureSpans(f));
    const gens = models(rows);
    expect(gens.length).toBeGreaterThanOrEqual(1);
    for (const g of gens) {
      expect(g.model).toBeTruthy();
      expect(g.provider).toBeTruthy();
      expect(g.input_tokens).not.toBeNull();
      expect(g.output_tokens).not.toBeNull();
    }
    expect(rows.some((r) => r.kind === 'run')).toBe(true);
  });

  it('takes the reported cost over the list price, and leaves unknown models unpriced', () => {
    const span = (attributes: Record<string, unknown>): SpanRow => ({
      project_id: PID, start_time: new Date(), span_id: 'a'.repeat(16), trace_id: 'b'.repeat(32), parent_span_id: null, name: 'chat x',
      kind: 3, service: 'svc', end_time: new Date(), duration_ms: 10, status_code: 0, status_message: null, attributes, resource: {}, events: [],
    });
    const base = { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': 1000, 'gen_ai.usage.output_tokens': 10 };
    expect(extractLlmCalls([span({ ...base, 'ai.response.providerMetadata': JSON.stringify({ gateway: { cost: '0.0123' } }) })])[0]).toMatchObject({ cost_usd: 0.0123, cost_source: 'reported' });
    expect(extractLlmCalls([span({ ...base, 'wgo.llm.cost_usd': 0.5 })])[0]).toMatchObject({ cost_usd: 0.5, cost_source: 'reported' });
    expect(extractLlmCalls([span({ ...base, 'gen_ai.request.model': 'my-finetune' })])[0]).toMatchObject({ cost_usd: null, cost_source: null, model: 'my-finetune' });
    // an embeddings span without usage wraps the provider requests: a run, not a second embedding
    expect(extractLlmCalls([span({ 'gen_ai.operation.name': 'embeddings', 'gen_ai.request.model': 'text-embedding-3-small' })])[0].kind).toBe('run');
    // spans that aren't LLM calls
    expect(extractLlmCalls([span({ 'http.route': '/x' }), span({ 'gen_ai.operation.name': 'agent_step' })])).toEqual([]);
    // OpenInference
    const oi = extractLlmCalls([span({ 'openinference.span.kind': 'LLM', 'llm.model_name': 'gpt-4o-mini', 'llm.token_count.prompt': 100, 'llm.token_count.completion': 5 })])[0];
    expect(oi).toMatchObject({ kind: 'generation', provider: 'openai', input_tokens: 100, output_tokens: 5, cost_source: 'list' });
  });

  it('matches llm-scope trigger filters against calls as they arrive', () => {
    const calls = extractLlmCalls(fixtureSpans('strands-python-default.pb')).map(toLlmCall);
    const expensive = calls.filter((c) => matchesAll(c, [{ field: 'kind', op: 'eq', value: 'generation' }, { field: 'costUsd', op: 'gt', value: '0.0006' }], 'llm'));
    expect(expensive.map((c) => c.inputTokens)).toEqual([120]);
    expect(calls.filter((c) => matchesAll(c, [{ field: 'toolName', op: 'eq', value: 'get_weather' }], 'llm'))).toHaveLength(1);
  });
});
