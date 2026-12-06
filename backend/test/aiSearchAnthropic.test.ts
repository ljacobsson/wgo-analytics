import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { costUsd, tokensOf } from '../src/lib/aiSearch/cost';
import { builtinPrices, ProviderError, providerModule, type SearchRequest } from '../src/lib/aiSearch/providers';
import { keyPattern, listModels, parse, prices, search } from '../src/lib/aiSearch/providers/anthropic';

/**
 * The Anthropic provider against fixtures in the shape of the Messages API (test/fixtures/aiSearch/anthropic), through
 * the official SDK. fetch is stubbed in every test: nothing here reaches the network.
 */

const KEY = 'sk-ant-api03-Abc123_def456-GHI789jkl012mno345pqrWXYZ';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/aiSearch/anthropic/${name}.json`, import.meta.url), 'utf8');
const REQ: SearchRequest = { model: 'claude-sonnet-5-5', prompt: 'Which project management tool is best for a small agency?', location: { country: 'SE', city: 'Stockholm', region: null }, maxOutputTokens: 2000, maxSearches: 3 };

type Reply = { status: number; body: string; headers?: Record<string, string> };
/** fetch answering each call with the next reply (the last one repeats) */
function replies(...rs: Reply[]) {
  let i = 0;
  const f = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const r = rs[Math.min(i++, rs.length - 1)];
    return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', ...r.headers } });
  });
  vi.stubGlobal('fetch', f);
  return f;
}
const answer = (status: number, body: string, headers: Record<string, string> = {}) => replies({ status, body, headers });
const sent = (f: ReturnType<typeof replies>, call = 0) => {
  const [url, init] = f.mock.calls[call];
  return { url: String(url), headers: new Headers(init!.headers), body: JSON.parse(init!.body as string) };
};
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a ProviderError'); }, (e: unknown) => {
  expect(e).toBeInstanceOf(ProviderError);
  return e as ProviderError;
});
const message = (o: Record<string, unknown>) => JSON.stringify({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 0 } }, content: [], ...o,
});

afterEach(() => vi.unstubAllGlobals());

describe('Anthropic search request', () => {
  it('sends the prompt and search options only, the key only in its header', async () => {
    const f = answer(200, fixture('success'));
    const r = await search(KEY, REQ);
    const { url, headers, body } = sent(f);
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(headers.get('x-api-key')).toBeNull();
    // no retries in the SDK: the queue retries
    expect(headers.get('x-stainless-retry-count')).toBe('0');
    expect(body).toEqual({
      model: 'claude-sonnet-5-5',
      max_tokens: 2000,
      messages: [{ role: 'user', content: REQ.prompt }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3, user_location: { type: 'approximate', country: 'SE', city: 'Stockholm' } }],
    });
    expect(JSON.stringify(body)).not.toContain(KEY);
    // what's recorded as search_config: the request without the prompt
    const { messages: _messages, ...config } = body;
    expect(r.config).toEqual(config);
    expect(JSON.stringify(r.raw)).not.toContain(KEY);
  });

  it('asks without a location as from nowhere in particular', async () => {
    const f = answer(200, message({}));
    await search(KEY, { ...REQ, location: null });
    expect(sent(f).body.tools).toEqual([{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }]);
  });

  it('is the provider registered as anthropic', () => {
    expect(providerModule('anthropic').search).toBe(search);
    expect(keyPattern.test(KEY)).toBe(true);
    expect(keyPattern.test('sk-proj-Abc123_def456-GHI789jkl012')).toBe(false);
  });
});

describe('Anthropic answers', () => {
  it('reads the answer after the searches, its citations, searches and usage', async () => {
    answer(200, fixture('success'));
    const r = await search(KEY, REQ);
    expect(r.modelVersion).toBe('claude-sonnet-5-5');
    // the text before the searches ("I'll look up …") isn't the answer
    expect(r.text).toBe('For a small agency, three tools stand out:\n\n1. Acme PM is built for agencies, with client portals and time tracking.\n2. Rival suits creative teams.\n3. Basecamp keeps things simple.');
    expect(r.refusal).toBeNull();
    expect(r.incomplete).toBeNull();
    expect(r.queries).toEqual(['best project management tool for small agencies', 'project management software agencies 2026']);
    // cache reads count as input; the search that failed isn't billed
    expect(r.usage).toEqual({ inputTokens: 16258, outputTokens: 640, searchCalls: 1 });
    // cited in the text first (each URL once), then what was only consulted
    expect(r.citations.map((c) => [c.position, c.url, c.inline, c.title])).toEqual([
      [1, 'https://www.acme-pm.com/agencies', true, 'Acme PM for agencies'],
      [2, 'https://example-reviews.com/best-pm-tools', true, 'The best PM tools of 2026'],
      [3, 'https://rival.io/', false, 'Rival: projects for creative teams'],
    ]);
    // a citation spans the text it supports
    expect(r.text.slice(r.citations[0].start!, r.citations[0].end!)).toBe('Acme PM is built for agencies, with client portals and time tracking');
    expect(r.text.slice(r.citations[1].start!, r.citations[1].end!)).toBe('Acme PM is built for agencies, with client portals and time tracking');
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('records an answer from memory, with no search and no citations', async () => {
    answer(200, message({ content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: 'Acme PM.' }] }));
    const r = await search(KEY, REQ);
    expect([r.text, r.citations, r.queries]).toEqual(['Acme PM.', [], []]);
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, searchCalls: 0 });
  });

  it('keeps an answer cut short, saying why', async () => {
    answer(200, message({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'Acme PM is well reviewed for' }] }));
    const r = await search(KEY, REQ);
    expect([r.incomplete, r.text]).toEqual(['max_output_tokens', 'Acme PM is well reviewed for']);
  });

  it('keeps a refusal apart from the text', async () => {
    answer(200, message({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'general_harms', explanation: 'This could cause harm.' }, content: [{ type: 'text', text: 'Sure, here' }] }));
    let r = await search(KEY, REQ);
    expect([r.text, r.refusal]).toEqual(['', 'This could cause harm.']);
    answer(200, message({ stop_reason: 'refusal', stop_details: null }));
    r = await search(KEY, REQ);
    expect(r.refusal).toBe('Claude declined to answer');
  });

  it('continues a paused answer, sending it back as it is, and adds up what both cost', async () => {
    const paused = [
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'pm tools' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://rival.io/', title: 'Rival', encrypted_content: 'E' }] },
    ];
    const f = replies(
      { status: 200, body: message({ stop_reason: 'pause_turn', content: paused, usage: { input_tokens: 900, output_tokens: 300, server_tool_use: { web_search_requests: 1 } } }) },
      { status: 200, body: message({ content: [{ type: 'text', text: 'Rival', citations: [{ type: 'web_search_result_location', url: 'https://rival.io/', title: 'Rival', cited_text: 'R' }] }, { type: 'text', text: ' is good.' }] }) },
    );
    const r = await search(KEY, REQ);
    const second = sent(f, 1).body;
    expect(second.messages).toEqual([{ role: 'user', content: REQ.prompt }, { role: 'assistant', content: paused }]);
    expect(second.max_tokens).toBe(1700);
    expect(r.text).toBe('Rival is good.');
    expect(r.citations).toEqual([{ url: 'https://rival.io/', title: 'Rival', position: 1, inline: true, start: 0, end: 5 }]);
    expect(r.usage).toEqual({ inputTokens: 910, outputTokens: 305, searchCalls: 1 });
    expect(r.queries).toEqual(['pm tools']);
    // both bodies are kept, and read again the same way
    expect(Array.isArray(r.raw)).toBe(true);
    const { config: _config, raw: _raw, latencyMs: _latency, ...read } = r;
    expect(parse(JSON.parse(JSON.stringify(r.raw)), REQ.model)).toEqual(read);
  });

  it('says an answer still paused is incomplete', async () => {
    replies({ status: 200, body: message({ stop_reason: 'pause_turn', content: [{ type: 'text', text: 'Looking.' }] }) });
    const r = await search(KEY, REQ);
    expect(r.incomplete).toBe('pause_turn');
  });

  it('drops citations that aren’t web pages', async () => {
    answer(200, message({ content: [{ type: 'text', text: 'x', citations: [{ type: 'web_search_result_location', url: 'javascript:alert(1)', title: 'x' }] }] }));
    expect((await search(KEY, REQ)).citations).toEqual([]);
  });
});

describe('Anthropic models', () => {
  it('lists the models that can search the web', async () => {
    const f = answer(200, fixture('models'));
    expect(await listModels(KEY)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5']);
    expect(String(f.mock.calls[0][0])).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models/);
  });

  it('says a rejected key is rejected', async () => {
    answer(401, fixture('error-401'));
    const e = await failure(listModels(KEY));
    expect([e.kind, e.code]).toEqual(['auth', 'auth']);
  });
});

describe('Anthropic failures', () => {
  it('says a rejected key is rejected, without repeating it', async () => {
    answer(401, fixture('error-401'));
    const e = await failure(search(KEY, REQ));
    expect([e.kind, e.code, e.status, e.transient]).toEqual(['auth', 'auth', 401, false]);
    expect(e.message).toBe('Anthropic rejected the key: invalid x-api-key');
    answer(400, fixture('error-400-org-key'));
    expect((await failure(search(KEY, REQ))).kind).toBe('auth');
    answer(401, JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `Key ${KEY} is disabled` } }));
    expect((await failure(search(KEY, REQ))).message).not.toContain('WXYZ');
  });

  it('waits as long as Anthropic asks when rate limited', async () => {
    answer(429, fixture('error-429-rate'), { 'retry-after': '20' });
    const e = await failure(search(KEY, REQ));
    expect([e.kind, e.code, e.transient, e.retryAfterMs]).toEqual(['unavailable', 'rate_limited', true, 20_000]);
    answer(429, fixture('error-429-rate'), { 'retry-after': '99999' });
    expect((await failure(search(KEY, REQ))).retryAfterMs).toBe(600_000);
  });

  it('tells an account over its spending limit or out of credit from a rate limit', async () => {
    for (const [status, body] of [
      [429, fixture('error-429-spend')],
      [400, fixture('error-400-limit')],
      [400, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } })],
      [402, JSON.stringify({ type: 'error', error: { type: 'billing_error', message: 'Payment required.' } })],
    ] as const) {
      answer(status, body);
      const e = await failure(search(KEY, REQ));
      expect([e.kind, e.code, e.transient], body).toEqual(['quota', 'quota', false]);
    }
  });

  it('retries outages', async () => {
    for (const status of [500, 529, 503, 408]) {
      answer(status, JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      const e = await failure(search(KEY, REQ));
      expect([e.kind, e.code, e.transient, e.status]).toEqual(['unavailable', 'server', true, status]);
    }
  });

  it('gives up on a request Anthropic won’t take', async () => {
    answer(404, fixture('error-404-model'));
    let e = await failure(search(KEY, { ...REQ, model: 'claude-9' }));
    expect([e.kind, e.code, e.transient]).toEqual(['bad_request', 'invalid_model', false]);
    answer(400, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Web search is not enabled for your organization.' } }));
    e = await failure(search(KEY, REQ));
    expect([e.kind, e.code]).toEqual(['bad_request', 'bad_request']);
    expect(e.message).toContain('Web search is not enabled');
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
    for (const body of ['{}', '{"content":"x"}', JSON.stringify({ type: 'message', content: [] })]) {
      answer(200, body);
      const e = await failure(search(KEY, REQ));
      expect([e.kind, e.code, e.transient], body).toEqual(['malformed', 'malformed', false]);
    }
  });
});

describe('Anthropic prices', () => {
  it('has a sane price for every model it lists', () => {
    expect(Object.keys(prices).length).toBeGreaterThan(10);
    for (const [model, p] of Object.entries(prices)) {
      expect(p.inputPerMTok, model).toBeGreaterThan(0);
      expect(p.outputPerMTok, model).toBeGreaterThanOrEqual(p.inputPerMTok);
      expect(p.perSearch, model).toBe(0.01);
    }
  });

  it('prices a dated snapshot as its model, and unknown models not at all', () => {
    expect(builtinPrices('anthropic', 'claude-haiku-4-5-20251001')).toEqual(prices['claude-haiku-4-5']);
    expect(builtinPrices('anthropic', 'claude-opus-4-5')).toEqual(prices['claude-opus-4-5']);
    expect(builtinPrices('anthropic', 'claude-mythos-5-2')).toBeNull();
  });

  it('estimates what a call cost', async () => {
    answer(200, fixture('success'));
    const r = await search(KEY, REQ);
    // 16,258 × $2/M + 640 × $10/M + 1 search × $0.01
    expect(costUsd(prices['claude-sonnet-5-5'], r.usage)).toBeCloseTo(0.048916, 6);
    expect(tokensOf(r.usage)).toBe(16898);
  });
});
