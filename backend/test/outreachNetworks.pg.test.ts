/**
 * Outreach before Buffer is connected: owners pick the networks posts are written for, posts are written for them
 * (by the model, and by an assistant) and wait for review; sending needs Buffer, then each post goes to the chosen
 * channel on its network (asked which one when there's more than one) and is that channel's from then on.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/outreachNetworks.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BufferChannel, OutreachBatch, OutreachPost, OutreachPostsState, OutreachSetup } from '../src/contract';
import type { BufferApi, BufferChannelRow } from '../src/lib/buffer/api';

vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send() { return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));

class ScriptedModel extends Model {
  seen: Message[][] = [];
  constructor(private readonly input: object) { super(); }
  updateConfig() {}
  getConfig() { return { modelId: 'scripted' }; }
  async *stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    const first = !this.seen.length;
    this.seen.push([...messages]);
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if (first) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: 'submit_posts', toolUseId: 't1' } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(this.input) } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    yield { type: 'modelMessageStopEvent', stopReason: first ? 'toolUse' : 'endTurn' };
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 3000, outputTokens: 300, totalTokens: 3300 } };
  }
}
const textOf = (m: Message[]) => m.flatMap((x) => x.content).map((b) => (b as { text?: string }).text ?? '').join('\n');

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'outreach_networks_test';

d('Outreach before Buffer is connected (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.SITE_REVIEW_FUNCTION = 'wgo-SiteReviewFunction-run';
  process.env.FIX_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';
  process.env.STORE_URL = (await import('node:fs')).mkdtempSync(`${(await import('node:os')).tmpdir()}/wgo-outreach-net-`);
  delete process.env.SECRET_PREFIX;

  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const api = (await import('../src/handlers/api')).handler;
  const OUT = await import('../src/lib/outreach');
  const OUTP = await import('../src/lib/outreachPosts');
  const { forgetSettings } = await import('../src/lib/installSettings');

  const OWNER = 'owner@example.com';
  let pid = '';

  // Buffer, once it's connected: two LinkedIn pages and an X account
  const ch = (id: string, service: string, displayName: string): BufferChannelRow =>
    ({ id, name: id, displayName, service, descriptor: null, avatar: null, externalLink: null, isDisconnected: false, isLocked: false, isQueuePaused: false });
  const created: Array<{ channelId: string; text: string; draft: boolean }> = [];
  OUT.seam.api = (): BufferApi => ({
    async account() { return { id: 'acc1', email: 'social@pingis.test', name: 'Pingis', organizations: [{ id: 'org1', name: 'Pingis' }] }; },
    async channels() { return [ch('li1', 'linkedin', 'Pingis'), ch('li2', 'linkedin', 'Pingis Juniors'), ch('x1', 'twitter', '@pingis')]; },
    async createPost(input) { created.push(input); return { id: `bp_${created.length}` }; },
    async uploadImage() { return { id: 'asset_1' }; },
  });

  const ev = (method: string, path: string, body?: string) => ({
    rawPath: path, headers: {}, queryStringParameters: {}, body, isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email: OWNER } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async <T = unknown>(method: string, path: string, body?: object) => {
    const res = (await api(ev(method, path, body && JSON.stringify(body)) as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) as T & { error?: string } };
  };
  const out = (p = '') => `/api/projects/${pid}/outreach${p ? `/${p}` : ''}`;

  let topic = '';
  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    forgetSettings();
    process.env.ADMIN_EMAILS = OWNER;
    pid = (await call<{ id: string }>('POST', '/api/projects', { name: 'Pingis' })).body.id;
    await execute(`INSERT INTO project_sites (project_id, origin, origin_checked_at) VALUES ($1, 'https://pingis.test', now())`, [pid]);
    await call('PATCH', '/api/install/ai-search', { enabled: true });
    await call('PATCH', `/api/projects/${pid}/ai-search/settings`, { brand: 'Pingis', description: 'Table tennis rankings and clubs in Sweden.' });
    topic = randomUUID();
    await execute(
      `INSERT INTO site_findings (project_id, id, key, review_id, last_review_id, category, severity, path, title, evidence, suggestion, impact, source, status, refs)
       VALUES ($1, $2, 'ai:coverage:clubs', $3, $3, 'ai_visibility', 'medium', '/', 'AI answers about “clubs” don’t name Pingis', 'evidence', 'Write a page.', 10, 'ai_search', 'open', '{"responses":[],"prompts":[],"metrics":{}}'::jsonb)`,
      [pid, topic, randomUUID()]);
  });
  afterAll(async () => { await closeDb(); });

  it('without Buffer or networks there is nothing to write for', async () => {
    expect((await call<BufferChannel[]>('GET', out('channels'))).body).toEqual([]);
    const r = await call('POST', out('posts/suggest'));
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/networks to write for/);
  });

  it('owners pick networks; they stand in for channels', async () => {
    expect((await call('PATCH', out(), { networks: ['linkedin', 'youtube'] })).status).toBe(400);
    const s = await call<OutreachSetup>('PATCH', out(), { networks: ['linkedin', 'twitter', 'linkedin'] });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body.settings.networks).toEqual(['linkedin', 'twitter']);
    expect(s.body.connection).toBeNull();
    const chs = (await call<BufferChannel[]>('GET', out('channels'))).body;
    expect(chs.map((c) => [c.id, c.name, c.selected])).toEqual([['network:linkedin', 'LinkedIn', true], ['network:twitter', 'X', true]]);
    expect((await call<OutreachPostsState>('GET', out('posts'))).body.channels).toBe(2);
  });

  it('the model writes posts for the networks; they wait for review, and sending needs Buffer', async () => {
    const b = await call<OutreachBatch>('POST', out('posts/suggest'));
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const model = new ScriptedModel({
      ideas: [{
        topicId: topic, angle: 'Where to play', rationale: 'People ask.', path: '/',
        posts: [
          { channelId: 'network:linkedin', text: 'Looking for a table tennis club in Stockholm? Our club finder lists every club with beginner times.' },
          { channelId: 'network:twitter', text: 'Every table tennis club in Stockholm, with beginner times.' },
        ],
      }],
    });
    await OUTP.runBatch(pid, b.body.id, { model: () => model });
    expect(textOf(model.seen[0])).toMatch(/"network": "LinkedIn"/);
    const st = (await call<OutreachPostsState>('GET', out('posts'))).body;
    expect(st.latest).toMatchObject({ status: 'done', posts: 2 });
    expect(st.posts.map((p) => [p.channelId, p.channelName, p.status]).sort()).toEqual([['network:linkedin', 'LinkedIn', 'open'], ['network:twitter', 'X', 'open']]);
    const li = st.posts.find((p) => p.service === 'linkedin')!;
    const edited = await call<OutreachPost>('PATCH', out(`posts/${li.id}`), { text: 'Find a table tennis club in Stockholm, with beginner times for every club.' });
    expect(edited.status).toBe(200);
    const r = await call('POST', out(`posts/${li.id}/send`));
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/Connect Buffer/);
  });

  it('an assistant writes posts for a network by name', async () => {
    const [p] = await OUTP.writeOwnPosts(pid, OWNER, { posts: [{ channel: 'linkedin', text: 'Our weekly rankings: every Swedish table tennis player, updated on Mondays.' }], path: '/rankings' });
    expect(p).toMatchObject({ channelId: 'network:linkedin', service: 'linkedin', status: 'open' });
    expect((await OUTP.postChannels(pid)).map((c) => c.id)).toEqual(['network:linkedin', 'network:twitter']);
  });

  it('once Buffer is connected, each post goes to the chosen channel on its network', async () => {
    await call('PUT', out('buffer'), { apiKey: 'buf_live_key_1234' });
    await call('PATCH', out(), { channelIds: ['li1', 'li2'] });
    const open = (await call<OutreachPostsState>('GET', out('posts'))).body.posts.filter((p) => p.status === 'open');
    const [li, li2] = open.filter((p) => p.service === 'linkedin');
    const x = open.find((p) => p.service === 'twitter')!;

    // two LinkedIn channels are chosen: which one?
    const many = await call('POST', out(`posts/${li.id}/send`));
    expect(many.status).toBe(409);
    expect(many.body.error).toMatch(/More than one LinkedIn channel.*li1: Pingis; li2: Pingis Juniors/);
    expect((await call('POST', out(`posts/${li.id}/send`), { channelId: 'x1' })).status).toBe(400);
    const s1 = await call<OutreachPost>('POST', out(`posts/${li.id}/send`), { channelId: 'li2' });
    expect(s1.status, JSON.stringify(s1.body)).toBe(200);
    expect(s1.body).toMatchObject({ status: 'sent', channelId: 'li2', channelName: 'Pingis Juniors', sentAs: 'draft' });
    expect(created.at(-1)).toMatchObject({ channelId: 'li2', draft: true });

    // one LinkedIn channel: it goes there
    await call('PATCH', out(), { channelIds: ['li1'] });
    const s2 = await call<OutreachPost>('POST', out(`posts/${li2.id}/send`));
    expect(s2.body).toMatchObject({ status: 'sent', channelId: 'li1', channelName: 'Pingis' });

    // no X channel chosen
    const none = await call('POST', out(`posts/${x.id}/send`));
    expect(none.status).toBe(409);
    expect(none.body.error).toMatch(/Choose a channel on X in Settings/);
    await call('PATCH', out(), { channelIds: ['li1', 'x1'] });
    expect((await call<OutreachPost>('POST', out(`posts/${x.id}/send`))).body).toMatchObject({ status: 'sent', channelId: 'x1' });

    // connected, Buffer's channels count, not the networks
    expect((await call<BufferChannel[]>('GET', out('channels'))).body.map((c) => c.id)).toEqual(['li1', 'li2', 'x1']);
  });
});
