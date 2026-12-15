import type { LlmCall, LlmKind } from '../../contract';
import { listCost, normalizeModel, providerOfModel } from '../llmPrices';
import type { SpanRow } from './normalize';

/**
 * LLM calls from OpenTelemetry spans, as they're stored (store/tables.ts llm_calls): one row per model call, tool
 * execution and agent run, with the model, tokens, cost and who it ran for. The prompt and response text stay in the
 * span (raw retention); llm_calls holds none, so it can be kept as long as rollups.
 *
 * Read from what the common instrumentations write:
 * - the OpenTelemetry GenAI conventions (gen_ai.operation.name chat | embeddings | execute_tool | invoke_agent …):
 *   AI SDK 7 (@ai-sdk/otel, wgo-ai), Strands Agents (Python, TypeScript), OpenLLMetry and others,
 * - the AI SDK's own spans before 7 (ai.generateText.doGenerate, ai.toolCall …, ai.usage.*),
 * - OpenInference (openinference.span.kind LLM | EMBEDDING | TOOL | AGENT, llm.token_count.*).
 * Only model calls (generation, embedding) carry a cost: agent runs and the spans around them repeat their calls'
 * usage (Strands' invoke_agent does by default), so summing those too would count it twice.
 */

export interface LlmCallRow {
  project_id: string;
  ts: Date;
  span_id: string;
  trace_id: string;
  parent_span_id: string | null;
  service: string;
  kind: LlmKind;
  operation: string;
  provider: string | null;
  model: string | null;
  function: string | null;
  user_id: string | null;
  conversation_id: string | null;
  status: 'ok' | 'error';
  error: string | null;
  finish_reason: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_source: 'reported' | 'list' | null;
  duration_ms: number;
  ttft_ms: number | null;
  tool_name: string | null;
}

export const LLM_COLUMNS: (keyof LlmCallRow)[] = [
  'project_id', 'ts', 'span_id', 'trace_id', 'parent_span_id', 'service', 'kind', 'operation', 'provider', 'model', 'function',
  'user_id', 'conversation_id', 'status', 'error', 'finish_reason', 'input_tokens', 'output_tokens', 'cache_read_tokens',
  'cache_write_tokens', 'cost_usd', 'cost_source', 'duration_ms', 'ttft_ms', 'tool_name',
];

type A = Record<string, unknown>;

const str = (v: unknown): string | null => {
  if (typeof v === 'string') return v.trim() ? v.trim().slice(0, 300) : null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
};
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const first = <T>(a: A, keys: string[], f: (v: unknown) => T | null): T | null => {
  for (const k of keys) {
    const v = f(a[k]);
    if (v !== null) return v;
  }
  return null;
};

// AI SDK 7 GenAI operation names → kind; agent_step / Strands' loop cycles are left out (they repeat their calls)
const OPERATIONS: Record<string, LlmKind> = {
  chat: 'generation', text_completion: 'generation', generate_content: 'generation',
  embeddings: 'embedding', execute_tool: 'tool', invoke_agent: 'run',
};
// the AI SDK before 7: ai.operationId
const LEGACY: Record<string, LlmKind> = {
  'ai.generateText.doGenerate': 'generation', 'ai.streamText.doStream': 'generation',
  'ai.generateObject.doGenerate': 'generation', 'ai.streamObject.doStream': 'generation',
  'ai.embed.doEmbed': 'embedding', 'ai.embedMany.doEmbed': 'embedding', 'ai.toolCall': 'tool',
  'ai.generateText': 'run', 'ai.streamText': 'run', 'ai.generateObject': 'run', 'ai.streamObject': 'run',
};
const OPENINFERENCE: Record<string, LlmKind> = { LLM: 'generation', EMBEDDING: 'embedding', TOOL: 'tool', AGENT: 'run' };

/** What the span is, or null when it isn't an LLM span. */
function classify(s: SpanRow): { kind: LlmKind; operation: string } | null {
  const a = s.attributes ?? {};
  const legacy = str(a['ai.operationId']);
  if (legacy) return Object.hasOwn(LEGACY, legacy) ? { kind: LEGACY[legacy], operation: legacy } : null;
  const op = str(a['gen_ai.operation.name']);
  if (op) {
    if (!Object.hasOwn(OPERATIONS, op)) return null;
    const kind = OPERATIONS[op];
    // AI SDK 7 writes an embeddings span around the provider requests too; only those carry usage
    if (kind === 'embedding' && usage(a).input === null) return { kind: 'run', operation: op };
    return { kind, operation: op };
  }
  const oi = str(a['openinference.span.kind']);
  if (oi) return Object.hasOwn(OPENINFERENCE, oi.toUpperCase()) ? { kind: OPENINFERENCE[oi.toUpperCase()], operation: oi.toLowerCase() } : null;
  // older GenAI conventions (gen_ai.system + a model, no operation name), e.g. early OpenLLMetry
  if ((a['gen_ai.system'] || a['gen_ai.provider.name']) && (a['gen_ai.request.model'] || a['gen_ai.response.model'])) {
    return { kind: 'generation', operation: str(a['llm.request.type']) ?? 'chat' };
  }
  return null;
}

function usage(a: A) {
  return {
    input: first(a, ['gen_ai.usage.input_tokens', 'gen_ai.usage.prompt_tokens', 'ai.usage.inputTokens', 'ai.usage.promptTokens', 'ai.usage.tokens', 'llm.token_count.prompt'], num),
    output: first(a, ['gen_ai.usage.output_tokens', 'gen_ai.usage.completion_tokens', 'ai.usage.outputTokens', 'ai.usage.completionTokens', 'llm.token_count.completion'], num),
    cacheRead: first(a, ['gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.cache_read_input_tokens', 'ai.usage.cachedInputTokens', 'ai.usage.inputTokenDetails.cacheReadTokens', 'llm.token_count.prompt_details.cache_read'], num),
    cacheWrite: first(a, ['gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_creation_input_tokens', 'gen_ai.usage.cache_write_input_tokens', 'ai.usage.inputTokenDetails.cacheWriteTokens', 'llm.token_count.prompt_details.cache_write'], num),
  };
}

// AI SDK provider ids name the API too (openai.chat, anthropic.messages, google.generative-ai)
const providerName = (v: string | null) => v?.replace(/\.(?:chat|messages|responses|completion|completions|embedding|embeddings|generative-ai|text_embedding|image|transcription|speech)$/, '') ?? null;
const FRAMEWORKS = new Set(['strands-agents', 'langchain', 'llama_index', 'crewai']);

function provider(a: A, model: string | null): string | null {
  const own = (v: string | null) => (v && !FRAMEWORKS.has(v) ? providerName(v) : null);
  return own(str(a['gen_ai.provider.name'])) ?? providerName(first(a, ['ai.model.provider', 'llm.provider'], str))
    ?? own(str(a['gen_ai.system']))
    ?? str(a['llm.system'])
    ?? providerOfModel(model);
}

/** A cost the telemetry reported itself: wgo-ai's, or the AI Gateway's / OpenRouter's in the provider metadata. */
function reportedCost(a: A): number | null {
  const direct = first(a, ['wgo.llm.cost_usd', 'gen_ai.usage.cost', 'llm.cost.total'], num);
  if (direct !== null) return direct;
  let meta = a['ai.response.providerMetadata'];
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { return null; }
  }
  if (!meta || typeof meta !== 'object') return null;
  const m = meta as Record<string, Record<string, unknown> | undefined>;
  return num(m.gateway?.cost) ?? num((m.openrouter?.usage as A | undefined)?.cost);
}

function finishReason(s: SpanRow): string | null {
  const a = s.attributes ?? {};
  let v = a['gen_ai.response.finish_reasons'];
  if (typeof v === 'string' && v.startsWith('[')) {
    try { v = JSON.parse(v); } catch { /* as is */ }
  }
  const direct = Array.isArray(v) ? str(v[0]) : str(v) ?? str(a['ai.response.finishReason']);
  if (direct) return direct;
  // in the output messages (GenAI conventions), or on Strands' gen_ai.choice event
  const fromMessages = (out: unknown): string | null => {
    if (typeof out !== 'string' || !out.includes('finish_reason')) return null;
    try {
      const msgs = JSON.parse(out) as Array<{ finish_reason?: unknown }>;
      return Array.isArray(msgs) ? msgs.map((x) => str(x?.finish_reason)).find(Boolean) ?? null : null;
    } catch {
      return null;
    }
  };
  const fromAttr = fromMessages(a['gen_ai.output.messages']);
  if (fromAttr) return fromAttr;
  for (const e of s.events ?? []) {
    const r = e.name === 'gen_ai.choice' ? str(e.attributes?.finish_reason) : fromMessages(e.attributes?.['gen_ai.output.messages']);
    if (r) return r;
  }
  return null;
}

/** Time to first token in ms: the GenAI conventions give seconds, the older AI SDK milliseconds. */
function ttft(s: SpanRow): number | null {
  const a = s.attributes ?? {};
  const sec = num(a['gen_ai.client.operation.time_to_first_chunk']) ?? num(a['gen_ai.response.time_to_first_chunk']);
  if (sec !== null) return Math.round(sec * 1e6) / 1e3;
  const ms = num(a['ai.response.msToFirstChunk']) ?? num(s.events?.find((e) => e.name === 'ai.stream.firstChunk')?.attributes?.['ai.response.msToFirstChunk']);
  return ms;
}

const USER_KEYS = [
  'enduser.id', 'user.id', 'ai.telemetry.metadata.userId', 'ai.telemetry.metadata.user_id', 'ai.settings.runtimeContext.userId', 'ai.settings.context.userId',
  'ai.telemetry.metadata.posthog_distinct_id', 'langfuse.user.id', 'user_id',
];
const CONVERSATION_KEYS = [
  'gen_ai.conversation.id', 'session.id', 'ai.telemetry.metadata.sessionId', 'ai.telemetry.metadata.session_id',
  'ai.telemetry.metadata.$ai_session_id', 'ai.settings.runtimeContext.sessionId', 'ai.settings.context.sessionId', 'langfuse.session.id', 'session_id',
];

export function llmCallOf(s: SpanRow): LlmCallRow | null {
  const c = classify(s);
  if (!c) return null;
  const a = s.attributes ?? {};
  const rawModel = first(a, ['gen_ai.response.model', 'gen_ai.request.model', 'ai.response.model', 'ai.model.id', 'llm.model_name', 'embedding.model_name'], str);
  const u = usage(a);
  const priced = c.kind === 'generation' || c.kind === 'embedding';
  let cost: number | null = null;
  let source: LlmCallRow['cost_source'] = null;
  if (priced) {
    const reported = reportedCost(a);
    if (reported !== null) [cost, source] = [reported, 'reported'];
    else if (u.input !== null || u.output !== null) {
      cost = listCost(rawModel, { input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0 });
      source = cost === null ? null : 'list';
    }
  }
  const toolFailed = str(a['gen_ai.tool.status']) === 'error';
  const failed = s.status_code === 2 || toolFailed;
  return {
    project_id: s.project_id,
    ts: s.start_time,
    span_id: s.span_id,
    trace_id: s.trace_id,
    parent_span_id: s.parent_span_id,
    service: s.service,
    kind: c.kind,
    operation: c.operation,
    provider: c.kind === 'tool' ? null : provider(a, rawModel),
    model: c.kind === 'tool' ? null : (normalizeModel(rawModel) === null ? null : rawModel),
    function: first(a, ['gen_ai.agent.name', 'ai.telemetry.functionId'], str),
    user_id: first(a, USER_KEYS, str),
    conversation_id: first(a, CONVERSATION_KEYS, str),
    status: failed ? 'error' : 'ok',
    error: failed ? (s.status_message || str(a['error.type']) || (toolFailed ? 'tool failed' : null))?.slice(0, 500) ?? null : null,
    finish_reason: c.kind === 'tool' ? null : finishReason(s),
    input_tokens: u.input,
    output_tokens: u.output,
    cache_read_tokens: u.cacheRead,
    cache_write_tokens: u.cacheWrite,
    cost_usd: cost,
    cost_source: source,
    duration_ms: s.duration_ms,
    ttft_ms: c.kind === 'generation' ? ttft(s) : null,
    tool_name: c.kind === 'tool' ? first(a, ['gen_ai.tool.name', 'ai.toolCall.name', 'tool.name'], str) ?? s.name.replace(/^execute_tool\s+/, '') : null,
  };
}

/**
 * The LLM calls among spans. A model call without a function or user takes them from the agent run (or other span)
 * above it in the same batch; across batches the queries do the same from the stored runs (lib/llm.ts).
 */
export function extractLlmCalls(spans: SpanRow[]): LlmCallRow[] {
  const rows: LlmCallRow[] = [];
  for (const s of spans) {
    const r = llmCallOf(s);
    if (r) rows.push(r);
  }
  if (!rows.length) return rows;
  const byId = new Map(spans.map((s) => [`${s.trace_id}:${s.span_id}`, s]));
  for (const r of rows) {
    if (r.function && r.user_id && r.conversation_id) continue;
    let p = r.parent_span_id ? byId.get(`${r.trace_id}:${r.parent_span_id}`) : undefined;
    for (let depth = 0; p && depth < 16; depth++) {
      const a = p.attributes ?? {};
      r.function ??= first(a, ['gen_ai.agent.name', 'ai.telemetry.functionId'], str);
      r.user_id ??= first(a, USER_KEYS, str);
      r.conversation_id ??= first(a, CONVERSATION_KEYS, str);
      p = p.parent_span_id ? byId.get(`${p.trace_id}:${p.parent_span_id}`) : undefined;
    }
  }
  return rows;
}

/** A stored row in its API shape (the llm filter fields are its keys, so match triggers can check it as it arrives). */
export function toLlmCall(r: LlmCallRow | Record<string, unknown>): LlmCall {
  const x = r as Record<string, unknown>;
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const t = x.ts instanceof Date ? x.ts.toISOString() : new Date(String(x.ts)).toISOString();
  return {
    traceId: String(x.trace_id), spanId: String(x.span_id), parentSpanId: (x.parent_span_id as string | null) ?? null, ts: t,
    service: String(x.service ?? ''), kind: x.kind as LlmKind, operation: String(x.operation ?? ''), provider: (x.provider as string | null) ?? null,
    model: (x.model as string | null) ?? null, function: (x.function as string | null) ?? null, userId: (x.user_id as string | null) ?? null,
    conversationId: (x.conversation_id as string | null) ?? null, status: x.status === 'error' ? 'error' : 'ok', error: (x.error as string | null) ?? null,
    finishReason: (x.finish_reason as string | null) ?? null, inputTokens: n(x.input_tokens), outputTokens: n(x.output_tokens),
    cacheReadTokens: n(x.cache_read_tokens), cacheWriteTokens: n(x.cache_write_tokens), costUsd: n(x.cost_usd),
    costSource: (x.cost_source as LlmCall['costSource']) ?? null, durationMs: Number(x.duration_ms ?? 0), ttftMs: n(x.ttft_ms),
    toolName: (x.tool_name as string | null) ?? null,
  };
}
