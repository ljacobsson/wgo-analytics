import type { Filter, LlmCall, LlmCallsResponse, LlmGroupBy, LlmGroupRow, LlmOrigin, LlmTotals, LlmUsageResponse, Span, TraceResponse } from '../api/contract';
import { hex, rnd, weighted } from './rng';
import * as F from './filters';

/**
 * LLM calls in mock mode, deterministic per 6-minute slot: a support agent on Convex (wgo-ai, GenAI semconv), ticket
 * summaries (AI SDK 6 legacy spans), search embeddings, a scheduled Strands research agent (message events) and an
 * intent classifier on a model without a list price. Trace ids are 'a1' + the slot, so llmTrace rebuilds them.
 */
const SLOT = 6 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

type Workload = 'support' | 'summary' | 'search' | 'research' | 'classify';
const WORKLOADS: Array<{ id: Workload; w: number }> = [{ id: 'support', w: 34 }, { id: 'summary', w: 30 }, { id: 'search', w: 22 }, { id: 'research', w: 10 }, { id: 'classify', w: 4 }];
// $ per million tokens: input, output, cached input
const PRICE: Record<string, [number, number, number] | undefined> = {
  'claude-sonnet-5-5': [2, 10, 0.1], 'claude-haiku-5-5': [0.1, 0.5, 0.01], 'text-embedding-3-small': [0.02, 0, 0],
  'us.anthropic.claude-sonnet-4-5-20250929-v1:0': [3, 15, 0.3],
};
const cost = (model: string, input: number, output: number, cached = 0): number | null => {
  const p = PRICE[model];
  return p ? +(((input - cached) * p[0] + output * p[1] + cached * p[2]) / 1e6).toFixed(8) : null;
};

interface Run { calls: LlmCall[]; spans: Span[]; origin: LlmOrigin | null }

const traceIdOf = (k: number) => 'a1' + k.toString(16).padStart(12, '0') + hex(18, k, 7);
const userOf = (k: number) => `user_${1 + Math.floor(rnd(k, 3) ** 2 * 48)}`;
/** More runs in the working day (UTC) than at night. */
const busy = (ms: number) => { const h = new Date(ms).getUTCHours(); return 0.18 + 0.72 * Math.max(0, Math.sin(((h - 5) / 16) * Math.PI)); };

function run(k: number): Run | null {
  const t0 = k * SLOT + Math.floor(rnd(k, 1) * SLOT * 0.9);
  if (rnd(k, 2) > busy(t0)) return null;
  const w = weighted(WORKLOADS, k, 4).id;
  const traceId = traceIdOf(k), user = w === 'research' ? null : userOf(k);
  const spans: Span[] = [], calls: LlmCall[] = [];
  let n = 0;
  const r = (a: number, b: number, s: number) => Math.round(a + rnd(k, 20 + s) * (b - a));
  const span = (service: string, name: string, parent: string | null, start: number, dur: number, attributes: Record<string, unknown>, o: { err?: string; events?: Span['events']; kind?: number } = {}): string => {
    const spanId = hex(16, k, 100 + n++);
    spans.push({ traceId, spanId, parentSpanId: parent, name, kind: o.kind ?? 1, service, start: iso(t0 + start), end: iso(t0 + start + dur), durationMs: dur, statusCode: o.err ? 2 : 1, statusMessage: o.err ?? null,
      attributes, resource: { 'service.name': service }, events: o.events ?? [] });
    return spanId;
  };
  const call = (spanId: string, c: Partial<LlmCall> & Pick<LlmCall, 'kind' | 'operation' | 'service' | 'durationMs'>) => {
    const s = spans.find((x) => x.spanId === spanId)!;
    calls.push({ traceId, spanId, parentSpanId: s.parentSpanId, ts: s.start, provider: null, model: null, function: null, userId: user, conversationId: null, status: s.statusCode === 2 ? 'error' : 'ok', error: s.statusMessage,
      finishReason: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, costSource: null, ttftMs: null, toolName: null, ...c });
  };
  const session = 's_' + hex(12, k, 9), anon = hex(8, k, 10) + '-anon';
  const originOf = (type: 'pageview' | 'click', path: string, selector: string | null, label: string | null): LlmOrigin =>
    ({ type, eventId: traceId.slice(0, 16) + hex(16, k, 11), ts: iso(t0 - r(200, 1500, 1)), path, selector, label, sessionId: session, anonId: anon, userId: user });
  const priced = (model: string, input: number, output: number, cached = 0) => { const c = cost(model, input, output, cached); return { costUsd: c, costSource: c == null ? null : ('list' as const) }; };

  if (w === 'support') {
    const order = 40000 + (k % 9000), conv = 'conv_' + hex(10, k, 12), fn = 'support-agent', model = 'claude-sonnet-5-5';
    const sys = 'You are the support assistant for Acme. Draft a reply the support agent can send. Look orders up before you answer.';
    const ask = `Customer wrote: "Where is my order #${order}? It was supposed to arrive on Monday."`;
    const d1 = r(900, 2200, 2), dt = r(30, 140, 3), d2 = r(1400, 4200, 4), fail = rnd(k, 5) < 0.04;
    const total = d1 + (fail ? 0 : dt + d2) + 40;
    const root = span('convex', 'convex.action support:draftReply', null, 0, total, { 'convex.function.type': 'action', 'enduser.id': user }, { kind: 2, err: fail ? 'Error: 429 rate_limit_error' : undefined });
    const agent = span('convex', `invoke_agent ${fn}`, root, 10, total - 20, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': fn, 'gen_ai.conversation.id': conv, 'enduser.id': user }, { err: fail ? 'Error: 429 rate_limit_error' : undefined });
    const in1 = r(1800, 4200, 6), out1 = r(40, 90, 7), cache1 = Math.round(in1 * 0.6);
    const toolId = 'toolu_' + hex(12, k, 13);
    const c1 = span('convex', `chat ${model}`, agent, 15, d1, {
      'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': model, 'gen_ai.response.model': model,
      'gen_ai.usage.input_tokens': in1, 'gen_ai.usage.output_tokens': fail ? 0 : out1, 'gen_ai.usage.cache_read.input_tokens': cache1,
      'gen_ai.system_instructions': JSON.stringify([{ type: 'text', content: sys }]),
      'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: ask }] }]),
      ...(fail ? {} : { 'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'tool_call', id: toolId, name: 'lookup_order', arguments: { orderId: String(order) } }], finish_reason: 'tool_call' }]), 'gen_ai.response.finish_reasons': ['tool_call'] }),
    }, { err: fail ? '429 rate_limit_error: Number of request tokens has exceeded your per-minute rate limit' : undefined, kind: 3 });
    call(c1, { kind: 'generation', operation: 'chat', service: 'convex', provider: 'anthropic', model, function: fn, conversationId: conv, inputTokens: in1, outputTokens: fail ? 0 : out1, cacheReadTokens: cache1, durationMs: d1, ttftMs: r(280, 700, 8), finishReason: fail ? null : 'tool_call', ...priced(model, in1, fail ? 0 : out1, cache1) });
    if (!fail) {
      const eta = new Date(t0 + 2 * 86400e3).toISOString().slice(0, 10);
      const result = { status: 'in_transit', carrier: 'DHL', eta };
      const tool = span('convex', 'execute_tool lookup_order', agent, 20 + d1, dt, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'lookup_order', 'gen_ai.tool.call.id': toolId, 'gen_ai.tool.call.arguments': JSON.stringify({ orderId: String(order) }), 'gen_ai.tool.call.result': JSON.stringify(result) });
      call(tool, { kind: 'tool', operation: 'execute_tool', service: 'convex', function: fn, conversationId: conv, toolName: 'lookup_order', durationMs: dt });
      const in2 = in1 + r(120, 260, 9), out2 = r(140, 420, 10), cache2 = in1;
      const answer = `Hi! Your order #${order} is on its way with DHL and should arrive on ${eta}. Sorry it's later than we said. I'll keep an eye on it and write again if anything changes.`;
      const c2 = span('convex', `chat ${model}`, agent, 25 + d1 + dt, d2, {
        'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': model, 'gen_ai.response.model': model,
        'gen_ai.usage.input_tokens': in2, 'gen_ai.usage.output_tokens': out2, 'gen_ai.usage.cache_read.input_tokens': cache2, 'gen_ai.response.finish_reasons': ['stop'],
        'gen_ai.system_instructions': JSON.stringify([{ type: 'text', content: sys }]),
        'gen_ai.input.messages': JSON.stringify([
          { role: 'user', parts: [{ type: 'text', content: ask }] },
          { role: 'assistant', parts: [{ type: 'tool_call', id: toolId, name: 'lookup_order', arguments: { orderId: String(order) } }] },
          { role: 'tool', parts: [{ type: 'tool_call_response', id: toolId, response: result }] },
        ]),
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: answer }], finish_reason: 'stop' }]),
      }, { kind: 3 });
      call(c2, { kind: 'generation', operation: 'chat', service: 'convex', provider: 'anthropic', model, function: fn, conversationId: conv, inputTokens: in2, outputTokens: out2, cacheReadTokens: cache2, durationMs: d2, ttftMs: r(300, 800, 11), finishReason: 'stop', ...priced(model, in2, out2, cache2) });
    }
    call(agent, { kind: 'run', operation: 'invoke_agent', service: 'convex', function: fn, conversationId: conv, durationMs: total - 20 });
    return { spans, calls, origin: originOf('click', '/app/inbox', 'button#draft-reply', 'Draft reply') };
  }

  if (w === 'summary') {
    const ticket = 4810 + (k % 6), model = 'claude-haiku-5-5', fn = 'summarize-ticket';
    const input = r(900, 2600, 2), output = r(70, 190, 3), d = r(500, 1400, 4);
    const text = `Ticket #${ticket}: the customer can't export invoices as PDF since the last update. They tried two browsers. Suggested next step: check the export service logs for their account.`;
    const root = span('convex', 'convex.action tickets:summarize', null, 0, d + 30, { 'convex.function.type': 'action', 'enduser.id': user }, { kind: 2 });
    const gen = span('convex', 'ai.generateText', root, 5, d + 20, { 'ai.operationId': 'ai.generateText', 'ai.telemetry.functionId': fn, 'ai.telemetry.metadata.userId': user, 'ai.prompt': JSON.stringify({ system: 'Summarize the support ticket in two sentences and suggest a next step.', prompt: `Ticket #${ticket} thread…` }), 'ai.response.text': text });
    const doGen = span('convex', 'ai.generateText.doGenerate', gen, 10, d, { 'ai.operationId': 'ai.generateText.doGenerate', 'ai.model.id': model, 'ai.model.provider': 'anthropic.messages', 'ai.usage.inputTokens': input, 'ai.usage.outputTokens': output, 'ai.response.finishReason': 'stop',
      'ai.prompt.messages': JSON.stringify([{ role: 'system', content: 'Summarize the support ticket in two sentences and suggest a next step.' }, { role: 'user', content: [{ type: 'text', text: `Ticket #${ticket} thread…` }] }]), 'ai.response.text': text }, { kind: 3 });
    call(doGen, { kind: 'generation', operation: 'ai.generateText.doGenerate', service: 'convex', provider: 'anthropic', model, function: fn, inputTokens: input, outputTokens: output, durationMs: d, finishReason: 'stop', ...priced(model, input, output) });
    return { spans, calls, origin: originOf('pageview', `/app/tickets/${ticket}`, null, null) };
  }

  if (w === 'search') {
    const model = 'text-embedding-3-small', input = r(6, 40, 2), d = r(70, 220, 3);
    const root = span('api', 'POST /api/search', null, 0, d + 60, { 'http.request.method': 'POST', 'http.route': '/api/search' }, { kind: 2 });
    const e = span('api', `embeddings ${model}`, root, 8, d, { 'gen_ai.operation.name': 'embeddings', 'gen_ai.provider.name': 'openai', 'gen_ai.request.model': model, 'gen_ai.usage.input_tokens': input }, { kind: 3 });
    call(e, { kind: 'embedding', operation: 'embeddings', service: 'api', provider: 'openai', model, function: 'docs-search', inputTokens: input, durationMs: d, ...priced(model, input, 0) });
    return { spans, calls, origin: originOf('click', '/docs', 'form.search button', 'Search') };
  }

  if (w === 'research') {
    const model = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', fn = 'research-agent';
    const topic = ['pricing pages of competitors', 'new EU accessibility rules', 'reviews of the mobile app'][k % 3];
    const d1 = r(1800, 3600, 2), dt = r(400, 1500, 3), d2 = r(2500, 6000, 4), total = d1 + dt + d2 + 80;
    const agent = span('research-worker', `invoke_agent ${fn}`, null, 0, total, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.system': 'strands-agents', 'gen_ai.agent.name': fn, 'gen_ai.request.model': model }, { kind: 1 });
    const cyc1 = span('research-worker', 'execute_event_loop_cycle', agent, 5, d1 + dt + 20, { 'event_loop.cycle_id': 'cycle-1' });
    const in1 = r(2400, 5200, 5), out1 = r(60, 120, 6);
    const ask = `Write a short brief on ${topic}. Use web_search.`;
    const ev = (name: string, attributes: Record<string, unknown>, at: number) => ({ name, ts: iso(t0 + at), attributes });
    const ch1 = span('research-worker', 'chat', cyc1, 10, d1, { 'gen_ai.operation.name': 'chat', 'gen_ai.system': 'strands-agents', 'gen_ai.request.model': model, 'gen_ai.usage.input_tokens': in1, 'gen_ai.usage.output_tokens': out1 }, {
      events: [ev('gen_ai.system.message', { content: JSON.stringify([{ text: 'You research topics and write short, sourced briefs.' }]) }, 10), ev('gen_ai.user.message', { content: JSON.stringify([{ text: ask }]) }, 10),
        ev('gen_ai.choice', { finish_reason: 'tool_use', message: JSON.stringify([{ toolUse: { toolUseId: 'tooluse_1', name: 'web_search', input: { query: topic } } }]) }, 10 + d1)],
    });
    call(ch1, { kind: 'generation', operation: 'chat', service: 'research-worker', provider: 'anthropic', model, function: fn, inputTokens: in1, outputTokens: out1, durationMs: d1, finishReason: 'tool_use', ...priced(model, in1, out1) });
    const tool = span('research-worker', 'execute_tool web_search', cyc1, 15 + d1, dt, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'web_search', 'gen_ai.tool.status': 'success' }, {
      events: [ev('gen_ai.tool.message', { content: JSON.stringify({ query: topic }) }, 15 + d1), ev('gen_ai.choice', { message: JSON.stringify([{ text: '5 results: …' }]) }, 15 + d1 + dt)],
    });
    call(tool, { kind: 'tool', operation: 'execute_tool', service: 'research-worker', function: fn, toolName: 'web_search', durationMs: dt });
    const cyc2 = span('research-worker', 'execute_event_loop_cycle', agent, 30 + d1 + dt, d2 + 20, { 'event_loop.cycle_id': 'cycle-2', 'event_loop.parent_cycle_id': 'cycle-1' });
    const in2 = in1 + r(1500, 3000, 7), out2 = r(400, 900, 8);
    const ch2 = span('research-worker', 'chat', cyc2, 40 + d1 + dt, d2, { 'gen_ai.operation.name': 'chat', 'gen_ai.system': 'strands-agents', 'gen_ai.request.model': model, 'gen_ai.usage.input_tokens': in2, 'gen_ai.usage.output_tokens': out2 }, {
      events: [ev('gen_ai.user.message', { content: JSON.stringify([{ text: ask }]) }, 40 + d1 + dt),
        ev('gen_ai.assistant.message', { content: JSON.stringify([{ toolUse: { toolUseId: 'tooluse_1', name: 'web_search', input: { query: topic } } }]) }, 40 + d1 + dt),
        ev('gen_ai.tool.message', { content: JSON.stringify([{ toolResult: { toolUseId: 'tooluse_1', status: 'success', content: [{ text: '5 results: …' }] } }]) }, 40 + d1 + dt),
        ev('gen_ai.choice', { finish_reason: 'end_turn', message: JSON.stringify([{ text: `Brief: ${topic}. Three things changed this month…` }]) }, 40 + d1 + dt + d2)],
    });
    call(ch2, { kind: 'generation', operation: 'chat', service: 'research-worker', provider: 'anthropic', model, function: fn, inputTokens: in2, outputTokens: out2, durationMs: d2, finishReason: 'end_turn', ...priced(model, in2, out2) });
    call(agent, { kind: 'run', operation: 'invoke_agent', service: 'research-worker', function: fn, durationMs: total, inputTokens: in1 + in2, outputTokens: out1 + out2 });
    return { spans, calls, origin: null };
  }

  // classify: a fine-tuned model WGO has no list price for
  const model = 'mistral-small-custom', input = r(200, 600, 2), output = r(2, 6, 3), d = r(150, 420, 4);
  const intent = ['refund', 'shipping', 'bug report', 'other'][k % 4];
  const root = span('api', 'POST /api/classify', null, 0, d + 40, { 'http.request.method': 'POST', 'http.route': '/api/classify' }, { kind: 2 });
  const c = span('api', `chat ${model}`, root, 6, d, { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'mistral_ai', 'gen_ai.request.model': model, 'gen_ai.usage.input_tokens': input, 'gen_ai.usage.output_tokens': output,
    'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: 'Classify the intent of this message: …' }] }]), 'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: intent }], finish_reason: 'stop' }]) }, { kind: 3 });
  call(c, { kind: 'generation', operation: 'chat', service: 'api', provider: 'mistral_ai', model, function: 'classify-intent', inputTokens: input, outputTokens: output, durationMs: d, finishReason: 'stop' });
  return { spans, calls, origin: originOf('pageview', '/app/inbox', null, null) };
}

function callsIn(from: number, to: number, filters: Filter[]): Array<LlmCall & { origin: LlmOrigin | null }> {
  const out: Array<LlmCall & { origin: LlmOrigin | null }> = [];
  for (let k = Math.floor(from / SLOT); k * SLOT < to; k++) {
    const x = run(k);
    if (!x) continue;
    for (const c of x.calls) { const t = Date.parse(c.ts); if (t >= from && t < to && (!filters.length || F.matches('llm', c, filters))) out.push({ ...c, origin: x.origin }); }
  }
  return out;
}

const isModel = (c: LlmCall) => c.kind === 'generation' || c.kind === 'embedding';
const sum = (a: LlmCall[], f: (c: LlmCall) => number | null) => a.reduce((s, c) => s + (f(c) ?? 0), 0);
const quantile = (v: number[], q: number) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

function totalsOf(all: LlmCall[]): LlmTotals {
  const m = all.filter(isModel), tools = all.filter((c) => c.kind === 'tool');
  const unpriced = new Map<string, number>();
  for (const c of m) if (c.costUsd == null && c.model) unpriced.set(c.model, (unpriced.get(c.model) ?? 0) + 1);
  return {
    calls: m.length, errors: m.filter((c) => c.status === 'error').length, inputTokens: sum(m, (c) => c.inputTokens), outputTokens: sum(m, (c) => c.outputTokens),
    cacheReadTokens: sum(m, (c) => c.cacheReadTokens), costUsd: +sum(m, (c) => c.costUsd).toFixed(6), pricedCalls: m.filter((c) => c.costUsd != null).length,
    unpricedModels: [...unpriced].sort((a, b) => b[1] - a[1]).map(([k]) => k).slice(0, 10), tools: tools.length, toolErrors: tools.filter((c) => c.status === 'error').length,
    runs: all.filter((c) => c.kind === 'run').length, users: new Set(m.map((c) => c.userId).filter(Boolean)).size,
    p50Ms: quantile(m.map((c) => c.durationMs), 0.5), p95Ms: quantile(m.map((c) => c.durationMs), 0.95), p95TtftMs: quantile(m.map((c) => c.ttftMs).filter((v): v is number => v != null), 0.95),
  };
}

const BUCKETS = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400];
const keyOf = (groupBy: LlmGroupBy, c: LlmCall & { origin: LlmOrigin | null }): string | null =>
  groupBy === 'page' ? (c.origin ? (c.origin.type === 'click' ? `click ${c.origin.selector}` : c.origin.path) : null)
    : groupBy === 'user' ? c.userId : groupBy === 'function' ? c.function : groupBy === 'provider' ? c.provider : groupBy === 'service' ? c.service : c.model;

export function llmUsage(from: number, to: number, groupBy: LlmGroupBy, filters: Filter[], now = Date.now()): LlmUsageResponse {
  const all = callsIn(from, to, filters), m = all.filter(isModel);
  const len = to - from, prev = totalsOf(callsIn(from - len, from, filters));
  const groups = new Map<string | null, typeof m>();
  for (const c of m) { const k = keyOf(groupBy, c); groups.set(k, [...(groups.get(k) ?? []), c]); }
  const rows: LlmGroupRow[] = [...groups].map(([key, cs]) => ({
    key, label: groupBy === 'page' && cs[0].origin?.type === 'click' ? cs[0].origin.label : null,
    calls: cs.length, errors: cs.filter((c) => c.status === 'error').length, inputTokens: sum(cs, (c) => c.inputTokens), outputTokens: sum(cs, (c) => c.outputTokens),
    costUsd: +sum(cs, (c) => c.costUsd).toFixed(6), pricedCalls: cs.filter((c) => c.costUsd != null).length, p95Ms: quantile(cs.map((c) => c.durationMs), 0.95), users: new Set(cs.map((c) => c.userId).filter(Boolean)).size,
  })).sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls);
  const top = new Set(rows.slice(0, 5).map((g) => g.key));
  const bucket = BUCKETS.find((b) => len / 1000 / b <= 120) ?? 86400, step = bucket * 1000;
  const starts: number[] = [];
  for (let t = Math.floor(from / step) * step; t < to; t += step) starts.push(t);
  const series = new Map<string | null, Map<number, { calls: number; costUsd: number; tokens: number }>>();
  for (const c of m) {
    const k0 = keyOf(groupBy, c), k = top.has(k0) ? k0 : '(other)', t = Math.floor(Date.parse(c.ts) / step) * step;
    const s = series.get(k) ?? new Map(); series.set(k, s);
    const p = s.get(t) ?? { calls: 0, costUsd: 0, tokens: 0 };
    s.set(t, { calls: p.calls + 1, costUsd: p.costUsd + (c.costUsd ?? 0), tokens: p.tokens + (c.inputTokens ?? 0) + (c.outputTokens ?? 0) });
  }
  return {
    from: iso(from), to: iso(to), groupBy, bucketSeconds: bucket, totals: totalsOf(all),
    previous: { calls: prev.calls, errors: prev.errors, inputTokens: prev.inputTokens, outputTokens: prev.outputTokens, costUsd: prev.costUsd },
    series: [...series].map(([key, s]) => ({ key, points: starts.map((t) => ({ t: iso(t), ...(s.get(t) ?? { calls: 0, costUsd: 0, tokens: 0 }) })) })),
    groups: rows.slice(0, 50), dataSince: iso(now - 60 * 86400e3),
  };
}

const SORT: Record<string, (a: LlmCall, b: LlmCall) => number> = {
  recent: (a, b) => Date.parse(b.ts) - Date.parse(a.ts), cost: (a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1),
  latency: (a, b) => b.durationMs - a.durationMs, tokens: (a, b) => (b.inputTokens ?? 0) + (b.outputTokens ?? 0) - (a.inputTokens ?? 0) - (a.outputTokens ?? 0),
};
export function llmCalls(from: number, to: number, q: { kind?: string; sort?: string; errorsOnly?: boolean; traceId?: string; limit: number }, filters: Filter[]): LlmCallsResponse {
  // a long range would build many slots: the newest week is plenty for a list
  const start = Math.max(from, to - 7 * 86400e3);
  const kind = q.kind ?? 'model';
  const calls = callsIn(start, to, filters).filter((c) => (kind === 'all' ? true : kind === 'model' ? isModel(c) : c.kind === kind) && (!q.errorsOnly || c.status === 'error') && (!q.traceId || c.traceId === q.traceId));
  return { calls: calls.sort(SORT[q.sort ?? 'recent'] ?? SORT.recent).slice(0, Math.min(q.limit, 500)) };
}

/** A mock LLM trace by id, or null when the id isn't one. */
export function llmTrace(id: string): TraceResponse | null {
  if (!/^a1[0-9a-f]{30}$/.test(id)) return null;
  const x = run(parseInt(id.slice(2, 14), 16));
  if (!x || x.calls[0]?.traceId !== id) return null;
  return { spans: x.spans, llm: x.calls, origin: x.origin };
}

/** A threshold trigger's number over the calls in [from, to): what the backend's metricValue computes. */
export function metricValue(from: number, to: number, filters: Filter[], agg: string, field?: string): number | null {
  const rows = callsIn(from, to, filters);
  if (agg === 'count') return rows.length;
  const v = rows.map((c) => (field ? (c as unknown as Record<string, unknown>)[field] : null)).filter((x): x is number => typeof x === 'number');
  if (agg === 'sum') return +v.reduce((a, b) => a + b, 0).toFixed(6);
  if (!v.length) return null;
  if (agg === 'avg') return v.reduce((a, b) => a + b, 0) / v.length;
  return quantile(v, agg === 'p75' ? 0.75 : 0.95);
}

/** Sample rows for field discovery and value suggestions. */
export const sample = (from: number, to: number) => callsIn(Math.max(from, to - 86400e3), to, []).slice(0, 400);
