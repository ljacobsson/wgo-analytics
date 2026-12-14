import { describe, expect, it, vi } from 'vitest';
import { API_URL, bufferApi, BufferAuthError, readResponse, UPLOAD_URL } from '../src/lib/buffer/api';
import { HttpError } from '../src/lib/http';

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('Buffer API', () => {
  it('sends the key as a bearer token and reads the account', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const api = bufferApi('key_abc123', async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return reply(200, { data: { account: { id: 'acc1', email: 'me@acme.test', name: null, organizations: [{ id: 'org1', name: 'Acme' }] } } });
    });
    expect(await api.account()).toEqual({ id: 'acc1', email: 'me@acme.test', name: null, organizations: [{ id: 'org1', name: 'Acme' }] });
    expect(calls[0].url).toBe(API_URL);
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer key_abc123');
    expect(JSON.parse(String(calls[0].init.body)).query).toContain('organizations { id name }');
  });

  it('passes the organization as a variable and normalizes channels', async () => {
    let body: { variables: Record<string, unknown> } | null = null;
    const api = bufferApi('k_12345678', async (_url, init) => {
      body = JSON.parse(String(init!.body));
      return reply(200, { data: { channels: [
        { id: 'ch1', name: 'acme', displayName: '', service: 'linkedin', descriptor: 'LinkedIn Page', avatar: 'https://x/a.png', externalLink: null, isDisconnected: false, isLocked: true, isQueuePaused: false },
      ] } });
    });
    const rows = await api.channels('org1');
    expect(body!.variables).toEqual({ organizationId: 'org1' });
    expect(rows).toEqual([{ id: 'ch1', name: 'acme', displayName: null, service: 'linkedin', descriptor: 'LinkedIn Page', avatar: 'https://x/a.png', externalLink: null, isDisconnected: false, isLocked: true, isQueuePaused: false }]);
  });

  it('creates a post as a draft, or reports Buffer’s reason for refusing it', async () => {
    let body: { query: string; variables: Record<string, unknown> } | null = null;
    const ok = bufferApi('k_12345678', async (_url, init) => {
      body = JSON.parse(String(init!.body));
      return reply(200, { data: { createPost: { post: { id: 'post_1' } } } });
    });
    expect(await ok.createPost({ channelId: 'ch1', text: 'Hello', draft: true })).toEqual({ id: 'post_1' });
    expect(body!.variables).toEqual({ channelId: 'ch1', text: 'Hello', draft: true });
    expect(body!.query).toContain('saveToDraft: $draft');
    expect(body!.query).toContain('mode: addToQueue');
    const refused = bufferApi('k_12345678', async () => reply(200, { data: { createPost: { message: 'You have reached the limit of scheduled posts' } } }));
    await expect(refused.createPost({ channelId: 'ch1', text: 'Hello', draft: false })).rejects.toThrow(/didn’t take the post: You have reached the limit/);
  });

  it('attaches uploaded images to a post, with their alt text, written into the mutation', async () => {
    let query = '';
    const api = bufferApi('k_12345678', async (_url, init) => {
      query = JSON.parse(String(init!.body)).query;
      return reply(200, { data: { createPost: { post: { id: 'post_2' } } } });
    });
    await api.createPost({ channelId: 'ch1', text: 'Hi', draft: true, images: [{ id: 'as_1', altText: 'A "card" with a lamp' }] });
    expect(query).toContain('assets: [{ image: { id: "as_1", metadata: { altText: "A \\"card\\" with a lamp" } } }]');
  });

  it('gives Facebook, Instagram and Google Business Profile posts the post type Buffer needs; others none', async () => {
    const queries: string[] = [];
    const api = bufferApi('k_12345678', async (_url, init) => {
      queries.push(JSON.parse(String(init!.body)).query);
      return reply(200, { data: { createPost: { post: { id: 'p' } } } });
    });
    for (const service of ['facebook', 'Instagram', 'googlebusiness', 'linkedin']) await api.createPost({ channelId: 'ch1', service, text: 'Hi', draft: false, images: [{ id: 'as_1', altText: 'x' }] });
    expect(queries[0]).toContain('}], metadata: { facebook: { type: post } } })');
    expect(queries[1]).toContain('metadata: { instagram: { type: post, shouldShareToFeed: true } }');
    expect(queries[2]).toContain('metadata: { google: { type: whats_new } }');
    expect(queries[3]).not.toContain('}], metadata:');
  });

  it('uploads an image with the tus headers, polls while Buffer processes it, and explains a key without the scope', async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let polls = 0;
    const api = bufferApi('k_12345678', async (url, init) => {
      calls.push({ url: String(url), init: init! });
      if (String(url) === UPLOAD_URL) return reply(201, { id: 'as_9', status: 'processing' });
      polls++;
      return reply(200, { data: { assets: { edges: [{ node: { id: 'as_9', status: polls > 1 ? 'ready' : 'processing' } }] } } });
    });
    const p = api.uploadImage({ organizationId: 'org1', bytes: new Uint8Array([1, 2, 3]), filename: 'a.jpg', mime: 'image/jpeg' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await p).toEqual({ id: 'as_9' });
    vi.useRealTimers();
    const h = calls[0].init.headers as Record<string, string>;
    expect(h).toMatchObject({ authorization: 'Bearer k_12345678', 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream', 'upload-length': '3' });
    expect(h['upload-metadata']).toBe(`filename ${btoa('a.jpg')},organizationId ${btoa('org1')},filetype ${btoa('image/jpeg')}`);
    expect(polls).toBe(2);

    const noScope = bufferApi('k_12345678', async () => reply(403, { error: 'insufficient scope' }));
    await expect(noScope.uploadImage({ organizationId: 'org1', bytes: new Uint8Array([1]), filename: 'a.jpg', mime: 'image/jpeg' })).rejects.toThrow(/assets:write/);
    const refused = bufferApi('k_12345678', async () => reply(422, { error: 'Unsupported file type' }));
    await expect(refused.uploadImage({ organizationId: 'org1', bytes: new Uint8Array([1]), filename: 'a.jpg', mime: 'image/jpeg' })).rejects.toThrow(/didn’t take the image: Unsupported file type/);
  });

  it('a refused key is a BufferAuthError (HTTP 401, or an UNAUTHENTICATED/UNAUTHORIZED code with 200)', () => {
    expect(() => readResponse(401, { errors: [{ message: 'Access token is not valid', extensions: { code: 'UNAUTHENTICATED' } }] }, null)).toThrow(BufferAuthError);
    expect(() => readResponse(200, { data: null, errors: [{ message: 'Not authorized', extensions: { code: 'UNAUTHORIZED' } }] }, null)).toThrow(BufferAuthError);
  });

  it('rate limits are a 429 that says when to try again', () => {
    try {
      readResponse(429, { errors: [{ message: 'Too many requests', extensions: { code: 'RATE_LIMIT_EXCEEDED', window: '15m' } }] }, '600');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(429);
      expect((err as Error).message).toContain('10 min');
    }
  });

  it('other GraphQL errors and bad answers are a 502', () => {
    expect(() => readResponse(200, { data: null, errors: [{ message: 'Boom', extensions: { code: 'UNEXPECTED' } }] }, null)).toThrow(/Buffer: Boom/);
    expect(() => readResponse(500, null, null)).toThrow(/HTTP 500/);
  });

  it('a network failure is a 502', async () => {
    const api = bufferApi('k_12345678', async () => { throw new Error('ECONNRESET'); });
    await expect(api.account()).rejects.toThrow(/Couldn’t reach Buffer: ECONNRESET/);
  });
});
