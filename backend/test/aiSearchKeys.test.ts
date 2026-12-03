import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactSecrets } from '../src/lib/aiSearch/redact';
import { listModels, keyPattern } from '../src/lib/aiSearch/providers/openai';
import { ProviderError } from '../src/lib/aiSearch/providers';

const KEY = 'sk-proj-Abc123_def456-GHI789jkl012mno345pqr678';

describe('redactSecrets', () => {
  it('removes a known secret wherever it appears', () => {
    expect(redactSecrets(`calling with ${KEY} failed (${KEY})`, [KEY])).toBe('calling with [redacted] failed ([redacted])');
  });

  it('removes anything shaped like a credential, masked or not', () => {
    const cases: Array<[string, string]> = [
      ['Incorrect API key provided: sk-proj-********************abcd. You can find your API key at …', 'Incorrect API key provided: [redacted]. You can find your API key at …'],
      ['x-api-key sk-ant-api03-AbCdEf123456 rejected', 'x-api-key [redacted] rejected'],
      ['Authorization: Bearer eyJhbGciOi.payload.sig', 'Authorization: [redacted]'],
      ['GET https://generativelanguage.googleapis.com/v1/models?key=AIzaSyA1234567890abcdef&alt=json', 'GET https://generativelanguage.googleapis.com/v1/models?key=[redacted]&alt=json'],
      ['bad key AIzaSyA1234567890abcdef', 'bad key [redacted]'],
      ['pplx-1234567890abcdef is invalid', '[redacted] is invalid'],
      ['key sk-proj-…wxyz. Check it', 'key [redacted]. Check it'],
    ];
    for (const [input, out] of cases) expect(redactSecrets(input)).toBe(out);
  });

  it('leaves ordinary text alone and cuts long messages', () => {
    expect(redactSecrets('Rate limit reached for gpt-4o in organization org-123 on requests per min')).toBe('Rate limit reached for gpt-4o in organization org-123 on requests per min');
    const long = redactSecrets('x'.repeat(2000));
    expect(long).toHaveLength(500);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('OpenAI key check', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('knows what a key looks like', () => {
    for (const k of [KEY, 'sk-abcdefghijklmnopqrstuvwx', 'sk-svcacct-abcdefghijklmnopqrstuvwx']) expect(keyPattern.test(k), k).toBe(true);
    for (const k of ['', 'abc', 'sk-short', `${KEY} `, 'sk-ant-api03 with spaces', 'pk-abcdefghijklmnopqrstuvwx']) expect(keyPattern.test(k), k).toBe(false);
  });

  it('lists the models a key can use, sending the key only in the Authorization header', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'gpt-b' }, { id: 'gpt-a' }, { nope: 1 }] }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    expect(await listModels(KEY)).toEqual(['gpt-a', 'gpt-b']);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/models');
    expect(url).not.toContain(KEY);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
  });

  it('says a rejected key is rejected, without repeating it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}. You can find your API key at https://platform.openai.com/account/api-keys.` } }), { status: 401 })));
    const err = await listModels(KEY).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.kind).toBe('auth');
    expect(err.message).toContain('OpenAI rejected the key');
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain('sk-proj');
  });

  it('tells outages from bad requests', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    expect(await listModels(KEY).catch((e) => e.kind)).toBe('unavailable');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
    expect(await listModels(KEY).catch((e) => e.kind)).toBe('unavailable');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 429 })));
    expect(await listModels(KEY).catch((e) => e.kind)).toBe('unavailable');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{"message":"nope"}}', { status: 400 })));
    expect(await listModels(KEY).catch((e) => e.kind)).toBe('bad_request');
  });
});
