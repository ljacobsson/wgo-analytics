import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { costUsd, tokensOf, worstCase } from '../src/lib/aiSearch/cost';
import { builtinPrices, ProviderError, type SearchRequest } from '../src/lib/aiSearch/providers';
import { cleanUrl, prices, search } from '../src/lib/aiSearch/providers/openai';

/**
 * The OpenAI provider against fixtures in the shape of the Responses API (test/fixtures/aiSearch/openai). fetch is
 * stubbed in every test: nothing here reaches the network. `npm run aisearch:smoke` checks the real API.
 */

const KEY = 'sk-proj-Abc123_def456-GHI789jkl012mno345pqrWXYZ';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/aiSearch/openai/${name}.json`, import.meta.url), 'utf8');
const REQ: SearchRequest = { model: 'gpt-5-mini', prompt: 'Which project management tool is best for a small agency?', location: { country: 'SE', city: 'Stockholm', region: null }, maxOutputTokens: 2000, maxSearches: 3 };

function answer(status: number, body: string, headers: Record<string, string> = {}) {
  const f = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } }));
  vi.stubGlobal('fetch', f);
  return f;
}
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a ProviderError'); }, (e: unknown) => {
  expect(e).toBeInstanceOf(ProviderError);
  return e as ProviderError;
});

afterEach(() => vi.unstubAllGlobals());

describe('OpenAI search request', () => {
  it('sends the prompt and search options only, the key only in the Authorization header', async () => {
    const f = answer(200, fixture('success'));
    const r = await search(KEY, REQ);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({
      model: 'gpt-5-mini',
      input: REQ.prompt,
      tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'SE', city: 'Stockholm' } }],
      tool_choice: 'auto',
      include: ['web_search_call.action.sources'],
      max_output_tokens: 2000,
      max_tool_calls: 3,
      store: false,
    });
    expect(init.body).not.toContain(KEY);
    // what's recorded as search_config: the request without the prompt
    const { input: _input, ...config } = body;
    expect(r.config).toEqual(config);
    expect(JSON.stringify(r.raw)).not.toContain(KEY);
  });

  it('asks without a location as from nowhere in particular, not the United States', async () => {
    const f = answer(200, fixture('no-citations'));
    await search(KEY, { ...REQ, location: null });
    expect(JSON.parse(f.mock.calls[0][1].body as string).tools).toEqual([{ type: 'web_search', user_location: { type: 'approximate' } }]);
  });
});

describe('OpenAI answers', () => {
  it('reads the text, citations, searches and usage', async () => {
    answer(200, fixture('success'));
    const r = await search(KEY, REQ);
    expect(r.modelVersion).toBe('gpt-5-mini-2025-08-07');
    expect(r.text.startsWith('For a small agency, three tools stand out:')).toBe(true);
    expect(r.refusal).toBeNull();
    expect(r.incomplete).toBeNull();
    expect(r.queries).toEqual(['best project management tool for small agencies', 'project management software agencies 2026']);
    // one search is billed; opening a page isn't
    expect(r.usage).toEqual({ inputTokens: 18734, outputTokens: 912, searchCalls: 1 });
    // cited in the text first (each URL once, without OpenAI's utm tag), then what was only consulted
    expect(r.citations.map((c) => [c.position, c.url, c.inline, c.title])).toEqual([
      [1, 'https://www.acme-pm.com/agencies', true, 'Acme PM for agencies'],
      [2, 'https://example-reviews.com/best-pm-tools', true, 'The best PM tools of 2026'],
      [3, 'https://rival.io/', false, null],
      [4, 'https://docs.acme-pm.com/pricing', false, null],
    ]);
    const first = r.citations[0];
    expect(r.text.slice(first.start!, first.end!)).toBe('([acme-pm.com](https://www.acme-pm.com/agencies?utm_source=openai))');
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('records an answer from memory, with no search and no citations', async () => {
    answer(200, fixture('no-citations'));
    const r = await search(KEY, { ...REQ, model: 'gpt-4.1' });
    expect(r.citations).toEqual([]);
    expect(r.queries).toEqual([]);
    expect(r.usage).toEqual({ inputTokens: 312, outputTokens: 18, searchCalls: 0 });
    expect(r.modelVersion).toBe('gpt-4.1-2025-04-14');
  });

  it('keeps an answer cut short, saying why', async () => {
    answer(200, fixture('incomplete'));
    const r = await search(KEY, REQ);
    expect(r.incomplete).toBe('max_output_tokens');
    expect(r.text).toBe('Acme PM is well reviewed for');
    expect(r.usage).toEqual({ inputTokens: 9120, outputTokens: 2000, searchCalls: 1 });
  });

  it('keeps a refusal apart from the text', async () => {
    answer(200, JSON.stringify({
      status: 'completed', model: 'gpt-5-mini', output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'I can’t help with that.' }] }],
      usage: { input_tokens: 40, output_tokens: 9 },
    }));
    const r = await search(KEY, REQ);
    expect(r.text).toBe('');
    expect(r.refusal).toBe('I can’t help with that.');
  });

  it('joins several text parts, keeping citation offsets on the joined text', async () => {
    answer(200, JSON.stringify({
      status: 'completed', model: 'gpt-5-mini', usage: { input_tokens: 1, output_tokens: 1 },
      output: [{ type: 'message', role: 'assistant', content: [
        { type: 'output_text', text: 'First.', annotations: [] },
        { type: 'output_text', text: 'See acme.', annotations: [{ type: 'url_citation', url: 'https://acme.com/', title: 'Acme', start_index: 4, end_index: 8 }] },
      ] }],
    }));
    const r = await search(KEY, REQ);
    expect(r.text).toBe('First.\n\nSee acme.');
    expect(r.text.slice(r.citations[0].start!, r.citations[0].end!)).toBe('acme');
  });

  it('drops citations that aren’t web pages', async () => {
    expect(cleanUrl('javascript:alert(1)')).toBeNull();
    expect(cleanUrl('not a url')).toBeNull();
    expect(cleanUrl('https://a.com/x?utm_source=openai&id=2')).toBe('https://a.com/x?id=2');
    expect(cleanUrl('https://a.com/x?utm_source=newsletter')).toBe('https://a.com/x?utm_source=newsletter');
  });
});

describe('OpenAI failures', () => {
  it('says a rejected key is rejected, without repeating it', async () => {
    answer(401, fixture('error-401'));
    const e = await failure(search(KEY, REQ));
    expect([e.kind, e.code, e.status, e.transient]).toEqual(['auth', 'auth', 401, false]);
    expect(e.message).toContain('OpenAI rejected the key');
    expect(e.message).not.toMatch(/sk-proj|WXYZ/);
  });

  it('waits as long as OpenAI asks when rate limited', async () => {
    answer(429, fixture('error-429-rate'), { 'retry-after-ms': '2700' });
    const e = await failure(search(KEY, REQ));
    expect([e.kind, e.code, e.transient, e.retryAfterMs]).toEqual(['unavailable', 'rate_limited', true, 2700]);
    answer(429, fixture('error-429-rate'), { 'retry-after': '20' });
    expect((await failure(search(KEY, REQ))).retryAfterMs).toBe(20_000);
    answer(429, fixture('error-429-rate'), { 'retry-after': '99999' });
    expect((await failure(search(KEY, REQ))).retryAfterMs).toBe(600_000);
  });

  it('tells an account out of credit from a rate limit', async () => {
    answer(429, fixture('error-429-quota'));
    const e = await failure(search(KEY, REQ));
    expect([e.kind, e.code, e.transient]).toEqual(['quota', 'quota', false]);
  });

  it('retries outages', async () => {
    for (const status of [500, 502, 503, 408]) {
      answer(status, '{"error":{"message":"The server had an error"}}');
      const e = await failure(search(KEY, REQ));
      expect([e.kind, e.code, e.transient, e.status]).toEqual(['unavailable', 'server', true, status]);
    }
    answer(200, fixture('failed'));
    const e = await failure(search(KEY, REQ));
    expect([e.kind, e.code, e.transient]).toEqual(['unavailable', 'server', true]);
  });

  it('gives up on a request OpenAI won’t take', async () => {
    answer(404, fixture('error-404-model'));
    let e = await failure(search(KEY, { ...REQ, model: 'gpt-9' }));
    expect([e.kind, e.code, e.transient]).toEqual(['bad_request', 'invalid_model', false]);
    answer(400, fixture('error-400-tool'));
    e = await failure(search(KEY, { ...REQ, model: 'gpt-4.1-nano' }));
    expect([e.kind, e.code]).toEqual(['bad_request', 'bad_request']);
    expect(e.message).toContain('not supported with gpt-4.1-nano');
    answer(200, JSON.stringify({ status: 'failed', output: [], error: { code: 'invalid_prompt', message: 'Invalid prompt: flagged.' } }));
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
    for (const body of ['<html>Bad gateway</html>', '{}', '{"output":"x"}', JSON.stringify({ status: 'completed', output: [] })]) {
      answer(200, body);
      const e = await failure(search(KEY, REQ));
      expect([e.kind, e.code, e.transient], body).toEqual(['malformed', 'malformed', false]);
    }
  });
});

describe('OpenAI prices', () => {
  it('has a sane price for every model it lists', () => {
    expect(Object.keys(prices).length).toBeGreaterThan(10);
    for (const [model, p] of Object.entries(prices)) {
      expect(p.inputPerMTok, model).toBeGreaterThan(0);
      expect(p.outputPerMTok, model).toBeGreaterThanOrEqual(p.inputPerMTok);
      expect(p.perSearch, model).toBeGreaterThanOrEqual(0.01);
    }
    // the fixed 8,000 search tokens of the mini models
    expect(prices['gpt-4.1-mini'].perSearch).toBeCloseTo(0.0132, 6);
  });

  it('prices a dated snapshot as its model, and unknown models not at all', () => {
    expect(builtinPrices('openai', 'gpt-5-mini-2025-08-07')).toEqual(prices['gpt-5-mini']);
    expect(builtinPrices('openai', 'gpt-5-mini')).toEqual(prices['gpt-5-mini']);
    expect(builtinPrices('openai', 'gpt-5-pro')).toBeNull();
    expect(builtinPrices('openai', 'my-fine-tune')).toBeNull();
  });

  it('estimates what a call cost', async () => {
    answer(200, fixture('success'));
    const r = await search(KEY, REQ);
    // 18,734 × $0.25/M + 912 × $2/M + 1 search × $0.01
    expect(costUsd(prices['gpt-5-mini'], r.usage)).toBeCloseTo(0.016508, 6);
    expect(tokensOf(r.usage)).toBe(19646);
    // the most one call can cost with these limits: 128k input, 2,000 output, 3 searches
    expect(costUsd(prices['gpt-5-mini'], worstCase(2000, 3))).toBeCloseTo(0.032 + 0.004 + 0.03, 6);
  });
});
