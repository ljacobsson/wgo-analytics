import { HttpError } from '../http';

/**
 * Buffer's GraphQL API (https://developers.buffer.com), with a personal API key the user creates at
 * publish.buffer.com/settings/api. The key reaches every organization and channel of the Buffer account that made it.
 * Buffer has no API for connecting a social channel: that happens in Buffer, and WGO lists what's connected there.
 */

export const API_URL = 'https://api.buffer.com';
export const UPLOAD_URL = 'https://uploads.buffer.com/uploads';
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

/**
 * What some networks need besides the text (PostInputMetaData, developers.buffer.com/types): Facebook and Instagram a
 * post type (a feed post, not a story or reel; Instagram's shared to the feed), Google Business Profile its post type
 * (an update: whats_new). Buffer refuses their posts without it.
 */
export const POST_METADATA: Record<string, string> = {
  facebook: 'facebook: { type: post }',
  instagram: 'instagram: { type: post, shouldShareToFeed: true }',
  googlebusiness: 'google: { type: whats_new }',
};

export interface BufferApi {
  account(): Promise<BufferAccount>;
  channels(organizationId: string): Promise<BufferChannelRow[]>;
  /**
   * A post: a draft (draft: true) or added to the channel's queue, with images uploaded by uploadImage. service: the
   * channel's, for the metadata some networks need (POST_METADATA).
   */
  createPost(input: { channelId: string; service?: string; text: string; draft: boolean; images?: Array<{ id: string; altText: string }> }): Promise<{ id: string }>;
  /**
   * Uploads an image to Buffer (media has to live on Buffer's servers) and waits until it can be attached. Needs the
   * key's assets:write and assets:read scopes.
   */
  uploadImage(input: { organizationId: string; bytes: Uint8Array; filename: string; mime: string }): Promise<{ id: string }>;
}

/** The API key lacks the scopes uploads need. */
export const NO_UPLOAD_SCOPE = 'Your Buffer API key can’t upload images. Make a new key in Buffer with the assets:write and assets:read permissions and replace it in Settings, or remove the image from the post';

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
    async createPost({ channelId, service = '', text, draft, images = [] }) {
      const meta = POST_METADATA[service.toLowerCase()];
      // the assets are written into the mutation (JSON strings are valid GraphQL strings), so no input type names are needed
      const assets = images.length
        ? `, assets: [${images.map((i) => `{ image: { id: ${JSON.stringify(i.id)}, metadata: { altText: ${JSON.stringify(i.altText || ' ')} } } }`).join(', ')}]`
        : '';
      const d = await gql<{ createPost: { post?: { id: string } | null; message?: string } | null }>(
        `mutation WgoCreatePost($channelId: ChannelId!, $text: String!, $draft: Boolean) {
           createPost(input: { channelId: $channelId, text: $text, schedulingType: automatic, mode: addToQueue, saveToDraft: $draft${assets}${meta ? `, metadata: { ${meta} }` : ''} }) {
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
    async uploadImage({ organizationId, bytes, filename, mime }) {
      const b64 = (v: string) => Buffer.from(v).toString('base64');
      let res: Response;
      try {
        res = await fetchFn(UPLOAD_URL, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`, 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream',
            'upload-length': String(bytes.byteLength), 'upload-metadata': `filename ${b64(filename)},organizationId ${b64(organizationId)},filetype ${b64(mime)}`,
          },
          body: new Blob([bytes as BlobPart]),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        throw new HttpError(502, `Couldn’t reach Buffer: ${(err as Error).message}`);
      }
      const body = (await res.json().catch(() => null)) as { id?: string; status?: string; error?: string; message?: string } | null;
      if (res.status === 401) throw new BufferAuthError('Buffer didn’t accept the API key. It may have been deleted or replaced in Buffer.');
      if (res.status === 403) throw new HttpError(409, NO_UPLOAD_SCOPE);
      if (res.status === 429) throw new HttpError(429, 'Buffer’s upload limit (30 a minute, 300 an hour) is used up; try again later');
      if (res.status >= 300 || !body?.id) throw new HttpError(502, `Buffer didn’t take the image: ${body?.error ?? body?.message ?? `HTTP ${res.status}`}`);
      let status = body.status ?? 'ready';
      // a processing upload is polled until it's ready (5 s, then doubling; about a minute at most)
      for (let wait = 5_000, waited = 0; status === 'processing' && waited < 60_000; waited += wait, wait *= 2) {
        await new Promise((r) => setTimeout(r, wait));
        const d = await gql<{ assets: { edges: Array<{ node: { id: string; status: string } }> } }>(
          `query WgoAsset($organizationId: OrganizationId!, $ids: [String!]!) { assets(input: { organizationId: $organizationId, ids: $ids }) { edges { node { id status } } } }`,
          { organizationId, ids: [body.id] },
        ).catch((err: unknown) => { if (err instanceof BufferAuthError) throw new HttpError(409, NO_UPLOAD_SCOPE); throw err; });
        status = d.assets.edges.find((e) => e.node.id === body.id)?.node.status ?? 'processing';
      }
      if (status !== 'ready') throw new HttpError(502, status === 'failed' ? 'Buffer couldn’t process the image' : 'Buffer is still processing the image; try again in a minute');
      return { id: body.id };
    },
  };
}
