import type { AiModelPrices } from '../../../contract';
import { redactSecrets } from '../redact';
import { PROVIDER_TIMEOUT_MS, ProviderError, type SearchCitation, type SearchRequest, type SearchResult } from './types';

/**
 * Google Gemini: keys are checked by listing models (free). Questions go to the Interactions API with the
 * `google_search` tool (grounding with Google Search): the answer's text carries `url_citation` annotations, and the
 * usage says how many searches were billed. https://aistudio.google.com/docs/google-search
 *
 * Nothing is kept at Google after the answer (`store: false`; by default it keeps interactions for 55 days). Google
 * Search can't be told where the person asking is, so Gemini answers as from nowhere in particular.
 *
 * Grounded answers can cite Google's redirect links (vertexaisearch.cloud.google.com/grounding-api-redirect/…) rather
 * than the pages. Those links expire, so they're resolved right after the answer, by reading where Google redirects
 * to (nothing else is fetched), and what they resolved to is kept with the raw response. A link that can't be
 * resolved counts as the site its title names.
 */

const API = 'https://generativelanguage.googleapis.com/v1beta';
const API_REVISION = '2026-05-20';
const LIST_TIMEOUT_MS = 10_000;
const RESOLVE_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 40;
const REDIRECT_HOST = 'vertexaisearch.cloud.google.com';

/** Google API keys (AIza…); auth keys are newer and may look different, so any plausible key is let through to the check */
export const keyPattern = /^[A-Za-z0-9_.-]{30,200}$/;

/**
 * WGO's prices for Gemini models in US dollars, from https://aistudio.google.com/docs/pricing (paid tier, Standard).
 * Thinking is billed as output. Grounding with Google Search costs $14 per 1,000 search queries on Gemini 3 and newer,
 * counting every query the model runs (5,000 a month are free, which isn't counted here, so estimates err high).
 * Gemini 3.8 Flash is priced as from 2027-01-01, when its price doubles.
 * Gemini 2.5 and older bill grounding per prompt instead ($35 per 1,000): one search fee per answer that searched.
 * Models not listed can still be used: the admin enters their prices, or counts the budget in tokens.
 */
export const pricesCheckedOn = '2026-12-04';
const SEARCH = 0.014;
const p = (inputPerMTok: number, outputPerMTok: number, perSearch = SEARCH): AiModelPrices => ({ inputPerMTok, outputPerMTok, perSearch });
export const prices: Record<string, AiModelPrices> = {
  'gemini-4-carbon': p(4, 20),
  'gemini-4-argon': p(4, 20),
  'gemini-4-neon': p(3, 15),
  'gemini-4-hydrogen': p(1.5, 7.5),
  'gemini-3.8-flash': p(1.5, 7.5),
};

/** Models that can't answer a text question with search: embeddings, speech, images, live audio. */
const NOT_TEXT = /embedding|tts|image|live|transcribe|audio|robotics|aqa|imagen|veo/i;

export async function listModels(key: string): Promise<string[]> {
  const ids = new Set<string>();
  let page = '';
  for (let i = 0; i < 10; i++) {
    const res = await call(key, `${API}/models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, { headers: { 'x-goog-api-key': key } }, LIST_TIMEOUT_MS);
    const body = (await res.json().catch(() => null)) as { models?: Array<Json>; nextPageToken?: unknown } | null;
    for (const m of body?.models ?? []) {
      const id = str(m.baseModelId) ?? str(m.name)?.replace(/^models\//, '');
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (id && id.startsWith('gemini-') && !NOT_TEXT.test(id) && methods.includes('generateContent')) ids.add(id);
    }
    page = str(body?.nextPageToken) ?? '';
    if (!page) break;
  }
  return [...ids].sort();
}

/** The request for one question, without the prompt (that's `input`). */
export function requestConfig(req: SearchRequest): Record<string, unknown> {
  return {
    model: req.model,
    // the model decides whether to search, as it does for a person asking; Google Search takes no location
    tools: [{ type: 'google_search' }],
    generation_config: { max_output_tokens: req.maxOutputTokens },
    // nothing is kept at Google after the answer
    store: false,
  };
}

export async function search(key: string, req: SearchRequest): Promise<SearchResult> {
  const config = requestConfig(req);
  const started = Date.now();
  const timeout = req.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  const res = await call(key, `${API}/interactions`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json', 'api-revision': API_REVISION },
    body: JSON.stringify({ ...config, input: req.prompt }),
  }, timeout);
  const text = await res.text().catch(() => null);
  let body: unknown;
  try { body = text == null ? null : JSON.parse(text); } catch { body = null; }
  // read it first: a body that can't be read isn't worth resolving links for
  parseResponse(body, req.model);
  const left = Math.max(1000, Math.min(RESOLVE_TIMEOUT_MS, timeout - (Date.now() - started)));
  const resolved = await resolveRedirects(citedUrls(body), left);
  const raw = Object.keys(resolved).length ? { interaction: body, resolved } : body;
  return { ...parseResponse(raw, req.model), config, raw, latencyMs: Date.now() - started };
}

// ---------------------------------------------------------------- Google's redirect links

/** Whether a URL is one of Google's grounding redirect links (only those are ever fetched) */
export function isRedirect(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === REDIRECT_HOST && u.pathname.startsWith('/grounding-api-redirect/');
  } catch { return false; }
}

/**
 * Where each redirect link leads (null when it couldn't be told): the Location of Google's redirect, read without
 * following it or reading the page. No key or cookie is sent.
 */
export async function resolveRedirects(urls: string[], timeoutMs = RESOLVE_TIMEOUT_MS): Promise<Record<string, string | null>> {
  const todo = [...new Set(urls.filter(isRedirect))].slice(0, MAX_REDIRECTS);
  const out: Record<string, string | null> = {};
  await Promise.all(todo.map(async (u) => {
    try {
      const res = await fetch(u, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'text/html' } });
      await res.body?.cancel().catch(() => undefined);
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      const to = location ? webUrl(new URL(location, u).toString()) : null;
      // a page on Google's redirect host isn't the source either
      out[u] = to && new URL(to).hostname !== REDIRECT_HOST ? to : null;
    } catch {
      out[u] = null;
    }
  }));
  return out;
}

// ---------------------------------------------------------------- reading the answer

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

function webUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
}

/** A citation's title, when it is a site's host name (Gemini titles grounded links with the domain) */
const hostOf = (title: string | null) => (title && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(title.trim()) ? title.trim().toLowerCase() : null);

const SEARCH_STEPS = new Set(['google_search_call', 'google_search_result']);
const steps = (body: unknown): Json[] => (obj(body) && Array.isArray(body.steps) ? body.steps.filter(obj) : []);

/** every URL cited in the answer's text */
function citedUrls(body: unknown): string[] {
  const urls: string[] = [];
  for (const s of steps(body)) {
    if (s.type !== 'model_output' || !Array.isArray(s.content)) continue;
    for (const c of s.content) for (const a of obj(c) && Array.isArray(c.annotations) ? c.annotations : []) if (obj(a) && str(a.url)) urls.push(a.url as string);
  }
  return urls;
}

const REFUSED = /safety|block|prohibited|recitation|spii|policy/i;

/**
 * An Interactions API body as a SearchResult (less config, raw and latency); throws ProviderError when it can't be
 * read. `raw` is the body, or {interaction, resolved} with where its redirect links led.
 */
export function parseResponse(raw: unknown, asked: string): Omit<SearchResult, 'config' | 'raw' | 'latencyMs'> {
  const wrapped = obj(raw) && obj(raw.interaction) && obj(raw.resolved);
  const body = wrapped ? (raw as Json).interaction : raw;
  const resolved = (wrapped ? (raw as Json).resolved : {}) as Record<string, unknown>;
  if (!obj(body) || !Array.isArray(body.steps)) throw new ProviderError('malformed', 'Gemini’s answer couldn’t be read', 200, 'malformed');
  if (body.status === 'failed') {
    const e = (Array.isArray(body.errors) ? body.errors.find(obj) : null) ?? {};
    const code = str(e.code) ?? '';
    const msg = redactSecrets(`Gemini couldn’t answer${str(e.message) ? `: ${str(e.message)}` : ''}`);
    if (/unavailable|internal|api_error|deadline/i.test(code)) throw new ProviderError('unavailable', msg, 200, 'server');
    if (/rate|quota|exhausted|too_many/i.test(code)) throw new ProviderError('unavailable', msg, 200, 'rate_limited');
    throw new ProviderError('bad_request', msg, 200, REFUSED.test(code) ? 'refused' : 'bad_request');
  }
  const usage = obj(body.usage) ? body.usage : {};
  const input = int(usage.total_input_tokens), output = int(usage.total_output_tokens);
  // without usage the cost can't be settled, so the answer isn't trusted either
  if (input == null || output == null) throw new ProviderError('malformed', 'Gemini’s answer had no token usage', 200, 'malformed');
  const thought = int(usage.total_thought_tokens) ?? 0, total = int(usage.total_tokens);
  // thinking is billed as output; the rest of the total (grounding's own instructions and results) as input
  const inputTokens = total != null && total - output - thought >= input ? total - output - thought : input + (int(usage.total_tool_use_tokens) ?? 0);
  const queries: string[] = [];
  for (const s of body.steps as Json[]) {
    if (s.type !== 'google_search_call' || !obj(s.arguments) || !Array.isArray(s.arguments.queries)) continue;
    for (const q of s.arguments.queries) if (str(q)?.trim() && !queries.includes((q as string).trim())) queries.push((q as string).trim());
  }
  const counted = (Array.isArray(usage.grounding_tool_count) ? usage.grounding_tool_count : []).filter(obj).find((g) => g.type === 'google_search');
  let searchCalls = int(counted?.count) ?? queries.length;
  // Gemini 2.5 and older bill grounding per prompt
  if (/^gemini-(1|2)(\.|-)/.test(str(body.model) ?? asked)) searchCalls = Math.min(searchCalls, 1);

  // the answer is the output after the last search: output before it says what the model is about to look up
  const all = body.steps as Json[];
  const lastSearch = all.reduce((at, s, i) => (SEARCH_STEPS.has(s.type as string) ? i : at), -1);
  const outputs = (from: number) => all.slice(from).filter((s) => s.type === 'model_output' && Array.isArray(s.content));
  let answer = outputs(lastSearch + 1);
  const textOf = (ss: Json[]) => ss.flatMap((s) => (s.content as unknown[]).filter((c): c is Json => obj(c) && c.type === 'text' && !!str(c.text)));
  if (!textOf(answer).some((c) => (c.text as string).trim())) answer = outputs(0);

  let text = '';
  const cited: Array<{ url: string; title: string | null; start: number | null; end: number | null }> = [];
  for (const c of textOf(answer)) {
    const offset = text ? text.length + 2 : 0;
    const t = c.text as string;
    text = text ? `${text}\n\n${t}` : t;
    for (const a of Array.isArray(c.annotations) ? c.annotations : []) {
      if (!obj(a) || a.type !== 'url_citation' || !str(a.url)) continue;
      const start = int(a.start_index), end = int(a.end_index);
      cited.push({ url: a.url as string, title: str(a.title), start: start == null ? null : Math.min(start, t.length) + offset, end: end == null ? null : Math.min(end, t.length) + offset });
    }
  }

  const citations: SearchCitation[] = [];
  const seen = new Set<string>();
  for (const c of cited) {
    let url: string | null;
    if (isRedirect(c.url)) {
      const to = str(resolved[c.url]);
      const host = hostOf(c.title);
      url = to ? webUrl(to) : host ? `https://${host}/` : null;
    } else url = webUrl(c.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    citations.push({ url, title: c.title, position: citations.length + 1, inline: true, start: c.start, end: c.end });
  }

  // an answer withheld for safety: no text, and an error saying why
  const refused = !text.trim() && Array.isArray(body.errors) && REFUSED.test(JSON.stringify(body.errors));
  return {
    modelVersion: str(body.model) ?? asked,
    text: refused ? '' : text,
    refusal: refused ? 'Gemini declined to answer' : null,
    citations: refused ? [] : citations,
    queries,
    usage: { inputTokens, outputTokens: output + thought, searchCalls },
    incomplete: refused ? null : body.status === 'incomplete' ? 'incomplete' : body.status === 'requires_continuation' ? 'requires_continuation' : null,
  };
}

/** A stored response read again (analysing an answer again); its redirect links aren't resolved again. */
export const parse = (raw: unknown, model: string) => parseResponse(raw, model);

// ---------------------------------------------------------------- calling Gemini

/** fetch, with every failure as a ProviderError whose message can't contain the key */
async function call(key: string, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if ((err as Error)?.name === 'TimeoutError') throw new ProviderError('unavailable', `Gemini didn’t answer within ${Math.round(timeoutMs / 1000)} s`, undefined, 'timeout');
    throw new ProviderError('unavailable', 'Gemini didn’t answer', undefined, 'network');
  }
  if (res.ok) return res;
  const e = await errorOf(res, key);
  const detail = e.message ? `: ${e.message}` : '';
  const code = `${e.code} ${e.reasons.join(' ')}`;
  if (res.status === 401 || /API_KEY_INVALID|API_KEY_EXPIRED|authentication|unauthenticated/i.test(code) || /API key (not valid|expired|invalid)/i.test(e.message)) {
    throw new ProviderError('auth', `Gemini rejected the key${detail}`, res.status, 'auth');
  }
  // no credit left (402), billing off (400 failed_precondition), an unpaid balance or a project denied access (403)
  if (res.status === 402 || /payment_required|failed_precondition|BILLING/i.test(code) || (res.status === 403 && /billing|balance|denied access|prepay/i.test(e.message))) {
    throw new ProviderError('quota', `The Gemini project is out of credit or can’t be billed${detail}`, res.status, 'quota');
  }
  if (res.status === 403) throw new ProviderError('auth', `Gemini refused the key${detail}`, 403, 'auth');
  if (res.status === 429) throw new ProviderError('unavailable', `Gemini is rate limiting the project${detail}`, 429, 'rate_limited', retryAfter(res, e.retryDelay));
  if (res.status === 408 || res.status === 409 || res.status >= 500) throw new ProviderError('unavailable', `Gemini answered ${res.status}${detail}`, res.status, 'server', retryAfter(res, e.retryDelay));
  const badModel = res.status === 404 || /model_not_found|not_found/i.test(code);
  throw new ProviderError('bad_request', `Gemini answered ${res.status}${detail}`, res.status, badModel ? 'invalid_model' : 'bad_request');
}

/**
 * Google's error body, in either of its shapes: {error: {code: 'quota_exceeded', message}} (Interactions) or
 * {error: {code: 429, status: 'RESOURCE_EXHAUSTED', message, details: [{reason}, {retryDelay}]}}; the message without
 * the key it may quote.
 */
async function errorOf(res: Response, key: string): Promise<{ message: string; code: string; reasons: string[]; retryDelay: string | null }> {
  const body = (await res.json().catch(() => null)) as { error?: Json } | null;
  const e = obj(body?.error) ? body.error : {};
  const details = (Array.isArray(e.details) ? e.details : []).filter(obj);
  return {
    message: redactSecrets(str(e.message) ?? '', [key]),
    code: [str(e.code), str(e.status)].filter(Boolean).join(' '),
    reasons: details.map((d) => str(d.reason)).filter((r): r is string => !!r),
    retryDelay: details.map((d) => str(d.retryDelay)).find(Boolean) ?? null,
  };
}

/** how long Google asked to wait (retry-after, or a RetryInfo delay like "30s"), capped at 10 minutes */
function retryAfter(res: Response, delay: string | null): number | undefined {
  const h = Number(res.headers.get('retry-after') ?? NaN);
  if (Number.isFinite(h) && h >= 0) return Math.min(h * 1000, 600_000);
  const s = delay ? Number(/^(\d+(?:\.\d+)?)s$/.exec(delay)?.[1] ?? NaN) : NaN;
  return Number.isFinite(s) ? Math.min(Math.round(s * 1000), 600_000) : undefined;
}
