import Anthropic from '@anthropic-ai/sdk';
import type { AiModelPrices } from '../../../contract';
import { redactSecrets } from '../redact';
import { PROVIDER_TIMEOUT_MS, ProviderError, type SearchCitation, type SearchRequest, type SearchResult } from './types';

/**
 * Anthropic: keys are checked by listing models (free), keeping those that can search the web. Questions go to the
 * Messages API with the server-side web search tool, through the official SDK: the answer's text blocks carry
 * `web_search_result_location` citations, and the `web_search_tool_result` blocks list every page the model was
 * given. https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
 *
 * The basic tool version (web_search_20250305) is used for every model: it works on all of them, the results arrive
 * as plain result blocks, and `max_uses` bounds the searches of the whole answer. The newer versions filter results
 * with code execution first, which only some models support.
 */

const LIST_TIMEOUT_MS = 10_000;
/** how many times a paused answer (stop_reason pause_turn: the API's own loop limit) is continued */
const MAX_CONTINUATIONS = 2;
export const SEARCH_TOOL = 'web_search_20250305';

/** Developer API keys: sk-ant-api03-…. A key scoped to one workspace: one scoped to the organization would need a workspace id on every request. */
export const keyPattern = /^sk-ant-[A-Za-z0-9_-]{16,400}$/;

/**
 * WGO's prices for Claude models in US dollars, from https://platform.claude.com/docs/en/about-claude/pricing (base
 * input and output; cache reads are priced as ordinary input, so estimates err high). Web search costs $10 per 1,000
 * searches, with the search results billed as input tokens (they're in the usage Anthropic reports). Claude Haiku 5.5
 * costs more for prompts over 100,000 tokens, which a question with four searches stays well below.
 * Models not listed can still be used: the admin enters their prices, or counts the budget in tokens.
 */
export const pricesCheckedOn = '2026-12-04';
const SEARCH = 0.01;
const p = (inputPerMTok: number, outputPerMTok: number): AiModelPrices => ({ inputPerMTok, outputPerMTok, perSearch: SEARCH });
export const prices: Record<string, AiModelPrices> = {
  'claude-fable-5-2': p(8, 40),
  'claude-fable-5-1': p(10, 50),
  'claude-fable-5': p(10, 50),
  'claude-opus-5-5': p(4, 20),
  'claude-opus-5': p(5, 25),
  'claude-opus-4-8': p(5, 25),
  'claude-opus-4-7': p(5, 25),
  'claude-opus-4-6': p(5, 25),
  'claude-opus-4-5': p(5, 25),
  'claude-sonnet-5-5': p(2, 10),
  'claude-sonnet-5': p(2, 10),
  'claude-sonnet-4-6': p(3, 15),
  'claude-haiku-5-5': p(0.1, 0.5),
  'claude-haiku-4-5': p(1, 5),
};

/** A client for one call: the key given here (never one from the environment), no retries (the queue retries). */
const client = (key: string, timeout: number) => new Anthropic({ apiKey: key, baseURL: 'https://api.anthropic.com', maxRetries: 0, timeout });

export async function listModels(key: string): Promise<string[]> {
  const ids: string[] = [];
  try {
    for await (const m of client(key, LIST_TIMEOUT_MS).models.list({ limit: 100 })) {
      // keep the models that can search; an unknown capability is kept (the call says otherwise)
      if (m.capabilities?.server_tools?.web_search?.supported === false) continue;
      ids.push(m.id);
    }
  } catch (err) {
    throw providerError(err, key, LIST_TIMEOUT_MS);
  }
  return ids.sort();
}

/** The request for one question, without the prompt (that's the user message). */
export function requestConfig(req: SearchRequest): Record<string, unknown> {
  const loc = req.location ?? {};
  const where = Object.fromEntries(Object.entries({ country: loc.country, region: loc.region, city: loc.city, timezone: loc.timezone }).filter(([, v]) => v));
  return {
    model: req.model,
    max_tokens: req.maxOutputTokens,
    // the model decides whether to search, as it does for a person asking
    tools: [{ type: SEARCH_TOOL, name: 'web_search', max_uses: req.maxSearches, ...(Object.keys(where).length ? { user_location: { type: 'approximate', ...where } } : {}) }],
  };
}

export async function search(key: string, req: SearchRequest): Promise<SearchResult> {
  const config = requestConfig(req);
  const timeout = req.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  const started = Date.now();
  const api = client(key, timeout);
  const bodies: Json[] = [];
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [{ role: 'user', content: req.prompt }];
  let output = 0;
  for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
    const left = timeout - (Date.now() - started);
    if (i > 0 && left < 5000) break;
    let body: Json;
    try {
      const params = { ...config, max_tokens: req.maxOutputTokens - output, messages } as unknown as Anthropic.MessageCreateParamsNonStreaming;
      body = (await api.messages.create(params, { timeout: left })) as unknown as Json;
    } catch (err) {
      // a continuation that fails leaves the answer as far as it got
      if (i > 0) break;
      throw providerError(err, key, timeout);
    }
    bodies.push(body);
    // a paused answer is continued by sending it back as it is; the API resumes where it stopped
    if (body.stop_reason !== 'pause_turn' || !Array.isArray(body.content)) break;
    const u = obj(body.usage) ? body.usage : {};
    output += int(u.output_tokens) ?? 0;
    if (output >= req.maxOutputTokens) break;
    messages.push({ role: 'assistant', content: body.content });
  }
  const raw = bodies.length === 1 ? bodies[0] : bodies;
  return { ...parseResponse(raw, req.model), config, raw, latencyMs: Date.now() - started };
}

// ---------------------------------------------------------------- reading the answer

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

function cleanUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
}

const STOPPED: Record<string, string> = { max_tokens: 'max_output_tokens', model_context_window_exceeded: 'context_window', pause_turn: 'pause_turn' };
const TOOL_BLOCKS = new Set(['server_tool_use', 'web_search_tool_result']);

/**
 * A Messages API body as a SearchResult (less config, raw and latency); throws ProviderError when it can't be read.
 * `raw` is one message, or the messages of an answer that was paused and continued, in order.
 */
export function parseResponse(raw: unknown, asked: string): Omit<SearchResult, 'config' | 'raw' | 'latencyMs'> {
  const bodies = Array.isArray(raw) ? raw : [raw];
  if (!bodies.length || !bodies.every((b) => obj(b) && Array.isArray(b.content))) throw new ProviderError('malformed', 'Anthropic’s answer couldn’t be read', 200, 'malformed');
  let inputTokens = 0, outputTokens = 0, searchCalls = 0;
  for (const b of bodies as Json[]) {
    const u = obj(b.usage) ? b.usage : null;
    const input = int(u?.input_tokens), output = int(u?.output_tokens);
    // without usage the cost can't be settled, so the answer isn't trusted either
    if (input == null || output == null) throw new ProviderError('malformed', 'Anthropic’s answer had no token usage', 200, 'malformed');
    inputTokens += input + (int(u!.cache_read_input_tokens) ?? 0) + (int(u!.cache_creation_input_tokens) ?? 0);
    outputTokens += output;
    const tools = obj(u!.server_tool_use) ? u!.server_tool_use : {};
    searchCalls += int(tools.web_search_requests) ?? 0;
  }
  const last = bodies[bodies.length - 1] as Json;
  const blocks = (bodies as Json[]).flatMap((b) => (b.content as unknown[]).filter(obj));

  // The answer is the text after the last search: text before it says what the model is about to look up. Claude
  // splits its text into blocks where citations start and end, so they're joined as they are.
  const lastTool = blocks.reduce((at, b, i) => (TOOL_BLOCKS.has(b.type as string) ? i : at), -1);
  let answer = blocks.slice(lastTool + 1).filter((b) => b.type === 'text');
  if (!answer.some((b) => str(b.text)?.trim())) answer = blocks.filter((b) => b.type === 'text');
  let text = '';
  const cited: Array<{ url: string; title: string | null; start: number; end: number }> = [];
  for (const b of answer) {
    const t = str(b.text) ?? '';
    const start = text.length;
    text += t;
    for (const c of Array.isArray(b.citations) ? b.citations : []) {
      if (obj(c) && c.type === 'web_search_result_location' && str(c.url)) cited.push({ url: c.url as string, title: str(c.title), start, end: text.length });
    }
  }
  // trimmed, with the citations' offsets kept on the trimmed text
  const lead = text.length - text.trimStart().length;
  text = text.trim();
  for (const c of cited) { c.start = Math.max(0, c.start - lead); c.end = Math.min(text.length, Math.max(0, c.end - lead)); }

  const queries: string[] = [];
  const consulted: Array<{ url: string; title: string | null }> = [];
  for (const b of blocks) {
    if (b.type === 'server_tool_use' && b.name === 'web_search' && obj(b.input)) {
      const q = str(b.input.query)?.trim();
      if (q && !queries.includes(q)) queries.push(q);
    }
    // on an error, content is one error object instead of a list of results
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      for (const r of b.content) if (obj(r) && r.type === 'web_search_result' && str(r.url)) consulted.push({ url: r.url as string, title: str(r.title) });
    }
  }

  const citations: SearchCitation[] = [];
  const seen = new Set<string>();
  const add = (raw: string, c: Omit<SearchCitation, 'url' | 'position'>) => {
    const url = cleanUrl(raw);
    if (!url || seen.has(url)) return;
    seen.add(url);
    citations.push({ url, position: citations.length + 1, ...c });
  };
  for (const c of cited) add(c.url, { title: c.title, inline: true, start: c.start, end: c.end });
  for (const c of consulted) add(c.url, { title: c.title, inline: false, start: null, end: null });

  let refusal: string | null = null;
  if (last.stop_reason === 'refusal') {
    const d = obj(last.stop_details) ? last.stop_details : {};
    refusal = str(d.explanation)?.trim() || 'Claude declined to answer';
    text = '';
  }
  return {
    modelVersion: str(last.model) ?? asked,
    text,
    refusal,
    citations,
    queries,
    usage: { inputTokens, outputTokens, searchCalls },
    incomplete: STOPPED[str(last.stop_reason) ?? ''] ?? null,
  };
}

/** A stored Messages API body (or the bodies of a continued answer) read again. */
export const parse = (raw: unknown, model: string) => parseResponse(raw, model);

// ---------------------------------------------------------------- failures

const QUOTA_CODES = new Set(['enforced_spend_limit_reached', 'contract_spend_limit_reached', 'linked_organization_spend_limit_reached', 'organization_on_hold']);

/** An SDK error as a ProviderError whose message can't contain the key */
export function providerError(err: unknown, key: string, timeoutMs: number): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new ProviderError('unavailable', `Anthropic didn’t answer within ${Math.round(timeoutMs / 1000)} s`, undefined, 'timeout');
  if (!(err instanceof Anthropic.APIError) || err.status == null) return new ProviderError('unavailable', 'Anthropic didn’t answer', undefined, 'network');
  const status = err.status;
  const message = redactSecrets(err.apiMessage ?? '', [key]);
  const detail = message ? `: ${message}` : '';
  // a key scoped to the organization needs a workspace header on every request; WGO asks for a key scoped to one
  // workspace, so it's the key that's wrong
  if (status === 401 || status === 403 || err.type === 'authentication_error' || /not scoped to a workspace/i.test(message)) {
    return new ProviderError('auth', `Anthropic rejected the key${detail}`, status, 'auth');
  }
  // the tier's spend cap (429 enforced_spend_limit_reached), the organization's own limit (400 "You have reached your
  // specified API usage limits"), or no credit left
  if (status === 402 || err.type === 'billing_error' || QUOTA_CODES.has(err.errorCode ?? '') || /credit balance|reached your specified (workspace )?API usage limits/i.test(message)) {
    return new ProviderError('quota', `The Anthropic account is out of credit or over its spending limit${detail}`, status, 'quota');
  }
  if (status === 429) return new ProviderError('unavailable', `Anthropic is rate limiting the key${detail}`, 429, 'rate_limited', retryAfter(err.headers));
  if (status === 408 || status === 409 || status >= 500) return new ProviderError('unavailable', `Anthropic answered ${status}${detail}`, status, 'server', retryAfter(err.headers));
  const badModel = status === 404 || err.type === 'not_found_error' || /\bmodel\b.*\b(not found|does not exist|invalid|unknown|not supported)\b/i.test(message);
  return new ProviderError('bad_request', `Anthropic answered ${status}${detail}`, status, badModel ? 'invalid_model' : 'bad_request');
}

/** how long Anthropic asked to wait before the next request (retry-after, in seconds), capped at 10 minutes */
function retryAfter(h: Headers | undefined): number | undefined {
  const s = Number(h?.get('retry-after') ?? NaN);
  return Number.isFinite(s) && s >= 0 ? Math.min(s * 1000, 600_000) : undefined;
}
