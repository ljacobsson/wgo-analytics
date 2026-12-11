import { HttpError } from '../http';

/**
 * Buffer's GraphQL API (https://developers.buffer.com), with a personal API key the user creates at
 * publish.buffer.com/settings/api. The key reaches every organization and channel of the Buffer account that made it.
 * Buffer has no API for connecting a social channel: that happens in Buffer, and WGO lists what's connected there.
 */

export const API_URL = 'https://api.buffer.com';
export const KEY_URL = 'https://publish.buffer.com/settings/api';
export const CONNECT_URL = 'https://publish.buffer.com/channels/connect';

/** Buffer refused the key (revoked, deleted, or never valid). */
export class BufferAuthError extends Error {}

export interface BufferAccount {
  id: string;
  email: string | null;
  name: string | null;
  organizations: Array<{ id: string; name: string }>;
}

export interface BufferChannelRow {
  id: string;
  name: string;
  displayName: string | null;
  service: string;
  descriptor: string | null;
  avatar: string | null;
  externalLink: string | null;
  isDisconnected: boolean;
  isLocked: boolean;
  isQueuePaused: boolean;
}

export interface BufferApi {
  account(): Promise<BufferAccount>;
  channels(organizationId: string): Promise<BufferChannelRow[]>;
  /** A text post: a draft (draft: true) or added to the channel's queue. */
  createPost(input: { channelId: string; text: string; draft: boolean }): Promise<{ id: string }>;
}

const AUTH_CODES = new Set(['UNAUTHENTICATED', 'UNAUTHORIZED']);

/** Turns Buffer's answer into data or a readable error. GraphQL errors come with HTTP 200, a bad key with 401. */
export function readResponse<T>(status: number, body: unknown, retryAfter: string | null): T {
  const b = (body ?? {}) as { data?: T | null; errors?: Array<{ message?: string; extensions?: { code?: string } }> };
  const first = b.errors?.[0];
  const code = first?.extensions?.code;
  if (status === 401 || status === 403 || (code && AUTH_CODES.has(code))) {
    throw new BufferAuthError('Buffer didn’t accept the API key. It may have been deleted or replaced in Buffer.');
  }
  if (status === 429 || code === 'RATE_LIMIT_EXCEEDED') {
    const wait = Number(retryAfter);
    throw new HttpError(429, `Buffer’s rate limit for this API key is used up${Number.isFinite(wait) && wait > 0 ? `; try again in ${Math.ceil(wait / 60)} min` : ''}`);
  }
  if (first) throw new HttpError(502, `Buffer: ${first.message ?? code ?? 'request failed'}`);
  if (status >= 400 || !b.data) throw new HttpError(502, `Buffer answered with HTTP ${status}`);
  return b.data;
}

export function bufferApi(apiKey: string, fetchFn: typeof fetch = fetch): BufferApi {
  async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetchFn(API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new HttpError(502, `Couldn’t reach Buffer: ${(err as Error).message}`);
    }
    const body = await res.json().catch(() => null);
    return readResponse<T>(res.status, body, res.headers.get('retry-after'));
  }

  return {
    async account() {
      const d = await gql<{ account: { id: string; email?: string | null; name?: string | null; organizations?: Array<{ id: string; name: string }> } }>(
        'query WgoAccount { account { id email name organizations { id name } } }',
      );
      const a = d.account;
      return { id: a.id, email: a.email ?? null, name: a.name ?? null, organizations: (a.organizations ?? []).map((o) => ({ id: o.id, name: o.name })) };
    },
    async channels(organizationId) {
      const d = await gql<{ channels: Array<Partial<BufferChannelRow> & { id: string }> }>(
        `query WgoChannels($organizationId: OrganizationId!) {
           channels(input: { organizationId: $organizationId }) {
             id name displayName service descriptor avatar externalLink isDisconnected isLocked isQueuePaused
           }
         }`,
        { organizationId },
      );
      return d.channels.map((c) => ({
        id: c.id, name: c.name ?? '', displayName: c.displayName || null, service: String(c.service ?? ''), descriptor: c.descriptor || null,
        avatar: c.avatar || null, externalLink: c.externalLink || null,
        isDisconnected: !!c.isDisconnected, isLocked: !!c.isLocked, isQueuePaused: !!c.isQueuePaused,
      }));
    },
    async createPost({ channelId, text, draft }) {
      const d = await gql<{ createPost: { post?: { id: string } | null; message?: string } | null }>(
        `mutation WgoCreatePost($channelId: ChannelId!, $text: String!, $draft: Boolean) {
           createPost(input: { channelId: $channelId, text: $text, schedulingType: automatic, mode: addToQueue, saveToDraft: $draft }) {
             ... on PostActionSuccess { post { id } }
             ... on MutationError { message }
           }
         }`,
        { channelId, text, draft },
      );
      const r = d.createPost;
      if (r?.post?.id) return { id: r.post.id };
      throw new HttpError(502, `Buffer didn’t take the post: ${r?.message ?? 'no reason given'}`);
    },
  };
}
