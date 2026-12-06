import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { costUsd, tokensOf } from '../src/lib/aiSearch/cost';
import { builtinPrices, ProviderError, providerModule, type SearchRequest } from '../src/lib/aiSearch/providers';
import { isRedirect, listModels, parse, prices, resolveRedirects, search } from '../src/lib/aiSearch/providers/gemini';

/**
 * The Gemini provider against fixtures in the shape of the Interactions API (test/fixtures/aiSearch/gemini). fetch is
 * stubbed in every test: nothing here reaches the network.
 */

const KEY = 'AIzaSyAbc123_def456-GHI789jkl012mnoWXYZ';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/aiSearch/gemini/${name}.json`, import.meta.url), 'utf8');
const REQ: SearchRequest = { model: 'gemini-4-hydrogen', prompt: 'Which project management tool is best for a small agency?', location: { country: 'SE', city: 'Stockholm', region: null }, maxOutputTokens: 2000, maxSearches: 3 };
const REVIEWS = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHreviews';
const RIVAL = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHrival';

type Reply = { status: number; body?: string; headers?: Record<string, string> };
/** fetch answering by URL: the Gemini API with `api`, Google's redirect links with `links` (a missing link fails) */
function stub(api: Reply | Reply[], links: Record<string, Reply> = {}) {
  const queue = Array.isArray(api) ? [...api] : [api];
  const f = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith('https://generativelanguage.googleapis.com/')) {
      const r = queue.length > 1 ? queue.shift()! : queue[0];
      return new Response(r.body ?? '', { status: r.status, headers: { 'content-type': 'application/json', ...r.headers } });
    }
    const r = links[u];
    if (!r) throw new TypeError('fetch failed');
    return new Response(r.body ?? null, { status: r.status, headers: r.headers });
  });
  vi.stubGlobal('fetch', f);
  return f;
}
const answer = (status: number, body: string, headers: Record<string, string> = {}) => stub({ status, body, headers });
const LINKS = { [REVIEWS]: { status: 302, headers: { location: 'https://example-reviews.com/best-pm-tools' } }, [RIVAL]: { status: 500 } };
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a ProviderError'); }, (e: unknown) => {
  expect(e).toBeInstanceOf(ProviderError);
  return e as ProviderError;
});
const interaction = (o: Record<string, unknown>) => JSON.stringify({
  id: 'v1_1', object: 'interaction', status: 'completed', model: 'gemini-4-hydrogen', steps: [],
  usage: { total_input_tokens: 10, total_output_tokens: 5, total_tokens: 15 }, ...o,
});
const googleError = (code: number, status: string, message: string, details: unknown[] = []) => JSON.stringify({ error: { code, status, message, details } });

afterEach(() => vi.unstubAllGlobals());

describe('Gemini search request', () => {
  it('sends the prompt and search options only, the key only in its header, and nothing is stored', async () => {
    const f = stub({ status: 200, body: fixture('success') }, LINKS);
    const r = await search(KEY, REQ);
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    const headers = new Headers(init!.headers);
    expect(headers.get('x-goog-api-key')).toBe(KEY);
    expect(String(url)).not.toContain(KEY);
    const body = JSON.parse(init!.body as string);
    expect(body).toEqual({
      model: 'gemini-4-hydrogen',
      input: REQ.prompt,
      tools: [{ type: 'google_search' }],
      generation_config: { max_output_tokens: 2000 },
      store: false,
    });
    const { input: _input, ...config } = body;
    expect(r.config).toEqual(config);
    // the redirect links are fetched without the key
    for (const [u, i] of f.mock.calls.slice(1)) {
      expect(isRedirect(String(u))).toBe(true);
      expect(JSON.stringify(i)).not.toContain(KEY);
    }
    expect(JSON.stringify(r.raw)).not.toContain(KEY);
  });

  it('is the provider registered as gemini', () => {
    expect(providerModule('gemini').search).toBe(search);
  });
});

describe('Gemini answers', () => {
  it('reads the answer after the searches, its citations, searches and usage', async () => {
    stub({ status: 200, body: fixture('success') }, LINKS);
    const r = await search(KEY, REQ);
    expect(r.modelVersion).toBe('gemini-4-hydrogen');
    // the output before the search ("Let me check …") isn't the answer
    expect(r.text).toBe('Acme PM is built for agencies. Rival suits creative teams.');
    expect([r.refusal, r.incomplete]).toEqual([null, null]);
    expect(r.queries).toEqual(['best project management tool for small agencies', 'agency project management software 2026']);
    // thinking is billed as output; grounding's tokens as input; each query is a billed search
    expect(r.usage).toEqual({ inputTokens: 7300, outputTokens: 730, searchCalls: 2 });
    // redirect links as the pages they lead to; one that can't be resolved as the site its title names
    expect(r.citations.map((c) => [c.position, c.url, c.inline, c.title])).toEqual([
      [1, 'https://www.acme-pm.com/agencies', true, 'acme-pm.com'],
      [2, 'https://example-reviews.com/best-pm-tools', true, 'example-reviews.com'],
      [3, 'https://rival.io/', true, 'rival.io'],
    ]);
    expect(r.text.slice(r.citations[2].start!, r.citations[2].end!)).toBe('Rival suits creative teams.');
    // where the links led is kept with the response, so reading it again needs no network
    expect(r.raw).toMatchObject({ resolved: { [REVIEWS]: 'https://example-reviews.com/best-pm-tools', [RIVAL]: null } });
    vi.unstubAllGlobals();
    const { config: _config, raw: _raw, latencyMs: _latency, ...read } = r;
    expect(parse(JSON.parse(JSON.stringify(r.raw)), REQ.model)).toEqual(read);
  });

  it('records an answer from memory, with no search and no citations', async () => {
    const f = answer(200, interaction({ steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Acme PM.' }] }] }));
    const r = await search(KEY, REQ);
    expect([r.text, r.citations, r.queries]).toEqual(['Acme PM.', [], []]);
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, searchCalls: 0 });
    expect(r.raw).toEqual(JSON.parse(interaction({ steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Acme PM.' }] }] })));
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('keeps an answer cut short, saying so', async () => {
    answer(200, interaction({ status: 'incomplete', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Acme PM is well reviewed for' }] }] }));
    const r = await search(KEY, REQ);
    expect([r.incomplete, r.text]).toEqual(['incomplete', 'Acme PM is well reviewed for']);
  });

  it('keeps a refusal apart from the text', async () => {
    answer(200, interaction({ status: 'incomplete', errors: [{ code: 'safety', message: 'Blocked for safety.' }] }));
    const r = await search(KEY, REQ);
    expect([r.text, r.refusal, r.incomplete]).toEqual(['', 'Gemini declined to answer', null]);
  });

  it('bills grounding per prompt on Gemini 2.5 and older', async () => {
    answer(200, interaction({ model: 'gemini-2.5-flash', usage: { total_input_tokens: 10, total_output_tokens: 5, grounding_tool_count: [{ type: 'google_search', count: 3 }] } }));
    expect((await search(KEY, { ...REQ, model: 'gemini-2.5-flash' })).usage.searchCalls).toBe(1);
  });

  it('only ever fetches Google’s redirect links, and keeps only web pages they lead to', async () => {
    expect(isRedirect(REVIEWS)).toBe(true);
    expect(isRedirect('http://vertexaisearch.cloud.google.com/grounding-api-redirect/x')).toBe(false);
    expect(isRedirect('https://vertexaisearch.cloud.google.com.evil.com/grounding-api-redirect/x')).toBe(false);
    expect(isRedirect('https://example.com/grounding-api-redirect/x')).toBe(false);
    const f = stub({ status: 200 }, {
      [`${REVIEWS}1`]: { status: 302, headers: { location: 'javascript:alert(1)' } },
      [`${REVIEWS}2`]: { status: 200, body: '<html>' },
      [`${REVIEWS}3`]: { status: 301, headers: { location: '/somewhere' } },
    });
    const r = await resolveRedirects([`${REVIEWS}1`, `${REVIEWS}2`, `${REVIEWS}3`, 'https://internal.local/x', `${REVIEWS}1`]);
    expect(r).toEqual({ [`${REVIEWS}1`]: null, [`${REVIEWS}2`]: null, [`${REVIEWS}3`]: null });
    expect(f).toHaveBeenCalledTimes(3);
    expect(f.mock.calls.every(([, i]) => i!.redirect === 'manual')).toBe(true);
  });
});

describe('Gemini models', () => {
  it('lists the text models, page by page', async () => {
    const f = stub([{ status: 200, body: fixture('models') }, { status: 200, body: JSON.stringify({ models: [{ name: 'models/gemini-4-carbon', supportedGenerationMethods: ['generateContent'] }] }) }]);
    expect(await listModels(KEY)).toEqual(['gemini-3.8-flash', 'gemini-4-carbon', 'gemini-4-hydrogen']);
    expect(String(f.mock.calls[1][0])).toContain('pageToken=page2');
    expect(f.mock.calls.every(([u]) => !String(u).includes(KEY))).toBe(true);
  });
});

describe('Gemini failures', () => {
  it('says a rejected key is rejected, without repeating it', async () => {
    answer(400, googleError(400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.', [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }]));
    let e = await failure(search(KEY, REQ));
    expect([e.kind, e.code, e.transient]).toEqual(['auth', 'auth', false]);
    answer(401, JSON.stringify({ error: { code: 'authentication', message: `The API key ${KEY} is expired.` } }));
    e = await failure(listModels(KEY));
    expect(e.kind).toBe('auth');
    expect(e.message).not.toContain('WXYZ');
  });

  it('tells a project that can’t be billed from a rate limit', async () => {
    for (const [status, body] of [
      [402, JSON.stringify({ error: { code: 'payment_required', message: 'Prepay credit depleted.' } })],
      [400, JSON.stringify({ error: { code: 'failed_precondition', message: 'Billing is disabled for this project.' } })],
      [403, googleError(403, 'PERMISSION_DENIED', 'Your project has been denied access. Please contact support.')],
    ] as const) {
      answer(status, body);
      const e = await failure(search(KEY, REQ));
      expect([e.kind, e.code, e.transient], body).toEqual(['quota', 'quota', false]);
    }
  });

  it('waits as long as Google asks when rate limited', async () => {
    answer(429, googleError(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded.', [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '31s' }]));
    let e = await failure(search(KEY, REQ));
    expect([e.kind, e.code, e.transient, e.retryAfterMs]).toEqual(['unavailable', 'rate_limited', true, 31_000]);
    answer(429, JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Too fast.' } }), { 'retry-after': '99999' });
    e = await failure(search(KEY, REQ));
    expect(e.retryAfterMs).toBe(600_000);
  });

  it('retries outages', async () => {
    for (const status of [500, 503, 504, 408]) {
      answer(status, googleError(status, 'UNAVAILABLE', 'The model is overloaded.'));
      const e = await failure(search(KEY, REQ));
      expect([e.kind, e.code, e.transient, e.status]).toEqual(['unavailable', 'server', true, status]);
    }
    answer(200, interaction({ status: 'failed', errors: [{ code: 'service_unavailable', message: 'Try later.' }] }));
    expect((await failure(search(KEY, REQ))).code).toBe('server');
  });

  it('gives up on a request Gemini won’t take', async () => {
    answer(404, JSON.stringify({ error: { code: 'model_not_found', message: 'models/gemini-9 is not found.' } }));
    let e = await failure(search(KEY, { ...REQ, model: 'gemini-9' }));
    expect([e.kind, e.code, e.transient]).toEqual(['bad_request', 'invalid_model', false]);
    answer(400, JSON.stringify({ error: { code: 'invalid_request', message: 'Search grounding is not supported for this model.' } }));
    e = await failure(search(KEY, REQ));
    expect([e.kind, e.code]).toEqual(['bad_request', 'bad_request']);
    answer(200, interaction({ status: 'failed', errors: [{ code: 'prohibited_content', message: 'Prohibited.' }] }));
    e = await failure(search(KEY, REQ));
    expect([e.kind, e.code]).toEqual(['bad_request', 'refused']);
  });

  it('times out', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    })));
    const e = await failure(search(KEY, { ...REQ, timeoutMs: 20 }));
    expect([e.kind, e.code, e.transient]).toEqual(['unavailable', 'timeout', true]);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    expect((await failure(search(KEY, REQ))).code).toBe('network');
  });

  it('won’t trust a body it can’t read', async () => {
    for (const body of ['<html>Bad gateway</html>', '{}', '{"steps":"x"}', JSON.stringify({ status: 'completed', steps: [] })]) {
      answer(200, body);
      const e = await failure(search(KEY, REQ));
      expect([e.kind, e.code, e.transient], body).toEqual(['malformed', 'malformed', false]);
    }
  });
});

describe('Gemini prices', () => {
  it('has a sane price for every model it lists', () => {
    for (const [model, p] of Object.entries(prices)) {
      expect(p.inputPerMTok, model).toBeGreaterThan(0);
      expect(p.outputPerMTok, model).toBeGreaterThanOrEqual(p.inputPerMTok);
      expect(p.perSearch, model).toBe(0.014);
    }
    expect(builtinPrices('gemini', 'gemini-4-hydrogen')).toEqual(prices['gemini-4-hydrogen']);
    expect(builtinPrices('gemini', 'gemini-2.5-flash')).toBeNull();
  });

  it('estimates what a call cost', async () => {
    stub({ status: 200, body: fixture('success') }, LINKS);
    const r = await search(KEY, REQ);
    // 7,300 × $1.50/M + 730 × $7.50/M + 2 searches × $0.014
    expect(costUsd(prices['gemini-4-hydrogen'], r.usage)).toBeCloseTo(0.0109500 + 0.0054750 + 0.028, 6);
    expect(tokensOf(r.usage)).toBe(8030);
  });
});
