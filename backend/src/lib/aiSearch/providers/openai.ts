import type { AiModelPrices } from '../../../contract';
import { redactSecrets } from '../redact';
import { PROVIDER_TIMEOUT_MS, ProviderError, type SearchCitation, type SearchRequest, type SearchResult } from './types';

/**
 * OpenAI: keys are checked by listing models (free). Questions go to the Responses API with the `web_search` tool,
 * which answers with `url_citation` annotations on the text and, with `include: web_search_call.action.sources`,
 * every URL the model consulted. https://developers.openai.com/api/docs/guides/tools-web-search
 */

const API = 'https://api.openai.com/v1';
const LIST_TIMEOUT_MS = 10_000;

/** User, project and service account keys: sk-…, sk-proj-…, sk-svcacct-… */
export const keyPattern = /^sk-[A-Za-z0-9_-]{16,400}$/;

/**
 * WGO's prices for OpenAI models in US dollars, from https://developers.openai.com/api/docs/pricing (Standard tier,
 * short context). Web search costs $10 per 1,000 calls, with the search results billed as input tokens at the
 * model's rate (they're in the usage OpenAI reports). For gpt-4o-mini and gpt-4.1-mini the results are instead billed
 * as a fixed 8,000 input tokens per call, which is added to their per-search price here.
 * Models not listed (newer ones, -pro models) can still be used: the admin enters their prices, or counts the budget
 * in tokens.
 */
export const pricesCheckedOn = '2026-12-03';
const SEARCH = 0.01;
const p = (inputPerMTok: number, outputPerMTok: number, perSearch = SEARCH): AiModelPrices => ({ inputPerMTok, outputPerMTok, perSearch });
export const prices: Record<string, AiModelPrices> = {
  'gpt-6.2-astra': p(8, 40),
  'gpt-6.2-sol': p(2, 10),
  'gpt-6.1-sol': p(2, 10),
  'gpt-6.1-terra': p(1, 5),
  'gpt-6-astra': p(10, 50),
  'gpt-6-sol': p(2, 10),
  'gpt-6-luna': p(0.1, 0.5),
  'gpt-5.6-sol': p(5, 30),
  'gpt-5.6-terra': p(2, 12),
  'gpt-5.6-luna': p(0.2, 1.2),
  'gpt-5.5': p(5, 30),
  'gpt-5.4': p(2.5, 15),
  'gpt-5.4-mini': p(0.75, 4.5),
  'gpt-5.4-nano': p(0.2, 1.25),
  'gpt-5.2': p(1.75, 14),
  'gpt-5.1': p(1.25, 10),
  'gpt-5': p(1.25, 10),
  'gpt-5-mini': p(0.25, 2),
  'gpt-5-nano': p(0.05, 0.4),
  'gpt-4.1': p(2, 8),
  'gpt-4.1-mini': p(0.4, 1.6, SEARCH + (8000 * 0.4) / 1e6),
  'gpt-4o': p(2.5, 10),
  'gpt-4o-mini': p(0.15, 0.6, SEARCH + (8000 * 0.15) / 1e6),
  'o3': p(2, 8),
};

export async function listModels(key: string): Promise<string[]> {
  const res = await call(key, `${API}/models`, { headers: { authorization: `Bearer ${key}` } }, LIST_TIMEOUT_MS);
  const body = (await res.json().catch(() => null)) as { data?: Array<{ id?: unknown }> } | null;
  return (body?.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string').sort();
}

/** The request body for one question, without the prompt (that's `input`). */
export function requestConfig(req: SearchRequest): Record<string, unknown> {
  const loc = req.location ?? {};
  const where = Object.fromEntries(Object.entries({ country: loc.country, region: loc.region, city: loc.city, timezone: loc.timezone }).filter(([, v]) => v));
  return {
    model: req.model,
    // without a location OpenAI answers as if from the United States; an empty approximate location avoids that
    tools: [{ type: 'web_search', user_location: { type: 'approximate', ...where } }],
    // the model decides whether to search, as it does for a person asking
    tool_choice: 'auto',
    include: ['web_search_call.action.sources'],
    max_output_tokens: req.maxOutputTokens,
    max_tool_calls: req.maxSearches,
    // nothing is kept at OpenAI after the answer
    store: false,
  };
}

export async function search(key: string, req: SearchRequest): Promise<SearchResult> {
  const config = requestConfig(req);
  const started = Date.now();
  const res = await call(key, `${API}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...config, input: req.prompt }),
  }, req.timeoutMs ?? PROVIDER_TIMEOUT_MS);
  const text = await res.text().catch(() => null);
  let body: unknown;
  try { body = text == null ? null : JSON.parse(text); } catch { body = null; }
  return { ...parseResponse(body, req.model), config, raw: body, latencyMs: Date.now() - started };
}

// ---------------------------------------------------------------- reading the answer

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** OpenAI tags cited links with utm_source=openai; that's not part of the page the answer cites. */
export function cleanUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.searchParams.get('utm_source') === 'openai') u.searchParams.delete('utm_source');
  return u.toString();
}

const POLICY = new Set(['invalid_prompt', 'bio_policy', 'misalignment_policy_violation']);

/** A Responses API body as a SearchResult (less config, raw and latency); throws ProviderError when it can't be read. */
export function parseResponse(body: unknown, asked: string): Omit<SearchResult, 'config' | 'raw' | 'latencyMs'> {
  if (!obj(body) || !Array.isArray(body.output)) throw new ProviderError('malformed', 'OpenAI’s answer couldn’t be read', 200, 'malformed');
  if (body.status === 'failed') {
    const e = obj(body.error) ? body.error : {};
    const code = str(e.code) ?? '';
    const msg = redactSecrets(`OpenAI couldn’t answer${str(e.message) ? `: ${str(e.message)}` : ''}`);
    if (code === 'server_error') throw new ProviderError('unavailable', msg, 200, 'server');
    if (code === 'rate_limit_exceeded') throw new ProviderError('unavailable', msg, 200, 'rate_limited');
    throw new ProviderError('bad_request', msg, 200, POLICY.has(code) ? 'refused' : 'bad_request');
  }
  const usage = obj(body.usage) ? body.usage : {};
  const inputTokens = int(usage.input_tokens), outputTokens = int(usage.output_tokens);
  // without usage the cost can't be settled, so the answer isn't trusted either
  if (inputTokens == null || outputTokens == null) throw new ProviderError('malformed', 'OpenAI’s answer had no token usage', 200, 'malformed');

  let text = '';
  let refusal: string | null = null;
  const cited: Array<{ url: string; title: string | null; start: number | null; end: number | null }> = [];
  const consulted: string[] = [];
  const queries: string[] = [];
  let searchCalls = 0;
  for (const item of body.output) {
    if (!obj(item)) continue;
    if (item.type === 'web_search_call') {
      const a = obj(item.action) ? item.action : null;
      // only searches are billed; opening or finding in a page isn't
      if (!a || a.type === 'search' || a.type == null) searchCalls++;
      if (!a) continue;
      for (const q of [a.query, ...(Array.isArray(a.queries) ? a.queries : [])]) if (str(q) && !queries.includes(q as string)) queries.push(q as string);
      if (Array.isArray(a.sources)) for (const s of a.sources) if (obj(s) && str(s.url)) consulted.push(s.url as string);
      if (a.type === 'open_page' && str(a.url)) consulted.push(a.url as string);
      continue;
    }
    if (item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!obj(part)) continue;
      if (part.type === 'refusal' && str(part.refusal)) { refusal = refusal ? `${refusal}\n\n${part.refusal}` : (part.refusal as string); continue; }
      if (part.type !== 'output_text' || !str(part.text)) continue;
      const offset = text ? text.length + 2 : 0;
      text = text ? `${text}\n\n${part.text}` : (part.text as string);
      for (const a of Array.isArray(part.annotations) ? part.annotations : []) {
        if (!obj(a) || a.type !== 'url_citation' || !str(a.url)) continue;
        const start = int(a.start_index), end = int(a.end_index);
        cited.push({ url: a.url as string, title: str(a.title), start: start == null ? null : start + offset, end: end == null ? null : end + offset });
      }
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
  for (const u of consulted) add(u, { title: null, inline: false, start: null, end: null });

  const details = obj(body.incomplete_details) ? body.incomplete_details : {};
  return {
    modelVersion: str(body.model) ?? asked,
    text,
    refusal,
    citations,
    queries,
    usage: { inputTokens, outputTokens, searchCalls },
    incomplete: body.status === 'incomplete' ? str(details.reason) ?? 'incomplete' : null,
  };
}

// ---------------------------------------------------------------- calling OpenAI

/** fetch, with every failure as a ProviderError whose message can't contain the key */
async function call(key: string, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if ((err as Error)?.name === 'TimeoutError') throw new ProviderError('unavailable', `OpenAI didn’t answer within ${Math.round(timeoutMs / 1000)} s`, undefined, 'timeout');
    throw new ProviderError('unavailable', 'OpenAI didn’t answer', undefined, 'network');
  }
  if (res.ok) return res;
  const e = await errorOf(res, key);
  const detail = e.message ? `: ${e.message}` : '';
  if (res.status === 401 || res.status === 403) throw new ProviderError('auth', `OpenAI rejected the key${detail}`, res.status, 'auth');
  if (res.status === 429 && (e.code === 'insufficient_quota' || e.type === 'insufficient_quota')) {
    throw new ProviderError('quota', `The OpenAI account is out of credit or over its spending limit${detail}`, 429, 'quota');
  }
  if (res.status === 429) throw new ProviderError('unavailable', `OpenAI is rate limiting the key${detail}`, 429, 'rate_limited', retryAfter(res));
  if (res.status === 408 || res.status === 409 || res.status >= 500) throw new ProviderError('unavailable', `OpenAI answered ${res.status}${detail}`, res.status, 'server', retryAfter(res));
  const badModel = res.status === 404 || e.code === 'model_not_found' || e.param === 'model';
  throw new ProviderError('bad_request', `OpenAI answered ${res.status}${detail}`, res.status, badModel ? 'invalid_model' : 'bad_request');
}

/** OpenAI's error body ({error: {message, type, code, param}}), its message without the key it may quote */
async function errorOf(res: Response, key: string): Promise<{ message: string; type: string | null; code: string | null; param: string | null }> {
  const body = (await res.json().catch(() => null)) as { error?: Json } | null;
  const e = obj(body?.error) ? body.error : {};
  return { message: redactSecrets(str(e.message) ?? '', [key]), type: str(e.type), code: str(e.code), param: str(e.param) };
}

/** how long OpenAI asked to wait before the next request (retry-after-ms or retry-after), capped at 10 minutes */
function retryAfter(res: Response): number | undefined {
  const ms = Number(res.headers.get('retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return Math.min(ms, 600_000);
  const h = res.headers.get('retry-after');
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s) && s >= 0) return Math.min(s * 1000, 600_000);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.min(Math.max(at - Date.now(), 0), 600_000) : undefined;
}

/** A stored Responses API body read again (analysing an answer again). */
export const parse = (raw: unknown, model: string) => parseResponse(raw, model);
