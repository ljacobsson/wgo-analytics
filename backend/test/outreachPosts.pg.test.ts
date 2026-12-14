/**
 * Suggested posts end to end, with a scripted model driving the real agent loop and a stand-in for Buffer: what a
 * batch needs (Buffer, a text channel, findings), what the model is given, the posts kept and dropped, editing,
 * dismissing, sending as a draft and into the queue (once only), a refused send, and who may do what.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/outreachPosts.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OutreachBatch, OutreachPost, OutreachPostsState, OutreachSetup } from '../src/contract';
import type { BufferApi, BufferChannelRow } from '../src/lib/buffer/api';
import { HttpError } from '../src/lib/http';

const invoked: Array<{ Payload: { mode: string; projectId: string; id: string } }> = [];
vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send(cmd: { input: { Payload: Uint8Array } }) { invoked.push({ Payload: JSON.parse(Buffer.from(cmd.input.Payload).toString()) }); return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));

type Turn = { tools?: Array<{ name: string; input: object }>; text?: string } | Error;
class ScriptedModel extends Model {
  seen: Message[][] = [];
  constructor(private readonly turns: Turn[]) { super(); }
  updateConfig() {}
  getConfig() { return { modelId: 'scripted' }; }
  async *stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    this.seen.push([...messages]);
    const t = this.turns.shift() ?? { text: 'Done.' };
    if (t instanceof Error) throw t;
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    for (const [i, call] of (t.tools ?? []).entries()) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: call.name, toolUseId: `t${this.seen.length}-${i}` } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(call.input) } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    yield { type: 'modelMessageStopEvent', stopReason: t.tools?.length ? 'toolUse' : 'endTurn' };
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 3000, outputTokens: 300, totalTokens: 3300 } };
  }
}
const textOf = (m: Message[]) => m.flatMap((x) => x.content).map((b) => (b as { text?: string }).text ?? '').join('\n');

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'outreach_posts_test';

d('Outreach suggested posts (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.SITE_REVIEW_FUNCTION = 'wgo-SiteReviewFunction-run';
  process.env.FIX_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';
  process.env.STORE_URL = (await import('node:fs')).mkdtempSync(`${(await import('node:os')).tmpdir()}/wgo-outreach-`);
  delete process.env.SECRET_PREFIX;

  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const api = (await import('../src/handlers/api')).handler;
  const OUT = await import('../src/lib/outreach');
  const OUTP = await import('../src/lib/outreachPosts');
  const { createPrompt } = await import('../src/lib/aiSearch/prompts');
  const { forgetSettings } = await import('../src/lib/installSettings');
  const TOPICS = await import('../src/lib/outreachTopics');
  const OUTI = await import('../src/lib/outreachImages');
  const { location } = await import('../src/lib/store/files');

  const OWNER = 'owner@example.com';
  const MEMBER = 'member@example.com';
  let pid = '';

  // ---- Buffer: one organization with LinkedIn, X and Instagram (no text posts); createPost records what it got
  const ch = (id: string, service: string): BufferChannelRow =>
    ({ id, name: id, displayName: null, service, descriptor: null, avatar: null, externalLink: null, isDisconnected: false, isLocked: false, isQueuePaused: false });
  const buffer = { created: [] as Array<{ channelId: string; text: string; draft: boolean; images?: Array<{ id: string; altText: string }> }>, refuse: false,
    uploads: [] as Array<{ organizationId: string; bytes: Uint8Array; filename: string; mime: string }> };
  OUT.seam.api = (): BufferApi => ({
    async account() { return { id: 'acc1', email: 'social@pingis.test', name: 'Pingis', organizations: [{ id: 'org1', name: 'Pingis' }] }; },
    async channels() { return [ch('li1', 'linkedin'), ch('x1', 'twitter'), ch('yt1', 'youtube'), ch('ig1', 'instagram')]; },
    async createPost(input) {
      if (buffer.refuse) throw new HttpError(502, 'Buffer didn’t take the post: Channel posting limit reached');
      buffer.created.push(input);
      return { id: `bp_${buffer.created.length}` };
    },
    async uploadImage(input) { buffer.uploads.push(input); return { id: `asset_${buffer.uploads.length}` }; },
  });

  const ev = (method: string, path: string, body?: string, email = OWNER) => ({
    rawPath: path, headers: {}, queryStringParameters: {}, body, isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async <T = unknown>(method: string, path: string, body?: object, email = OWNER) => {
    const res = (await api(ev(method, path, body && JSON.stringify(body), email) as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) as T & { error?: string } };
  };
  const posts = (p = '') => `/api/projects/${pid}/outreach/posts${p ? `/${p}` : ''}`;
  const finding = async (key: string, title: string, path: string, impact: number, prompts: string[] = [], status = 'open') => {
    const id = randomUUID();
    await execute(
      `INSERT INTO site_findings (project_id, id, key, review_id, last_review_id, category, severity, path, title, evidence, suggestion, impact, source, status, refs)
       VALUES ($1, $2, $3, $4, $4, 'ai_visibility', 'medium', $5, $6, 'evidence', 'Write a page that answers it.', $7, 'ai_search', $8, $9::jsonb)`,
      [pid, id, key, randomUUID(), path, title, impact, status, JSON.stringify({ responses: [], prompts, metrics: {} })]);
    return id;
  };

  let coverage = '', uncited = '';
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
    await call('POST', `/api/projects/${pid}/members`, { email: MEMBER, role: 'member' });
    await execute(`INSERT INTO project_sites (project_id, origin, origin_checked_at) VALUES ($1, 'https://pingis.test', now())`, [pid]);
    await call('PATCH', '/api/install/ai-search', { enabled: true });
    const s = await call('PATCH', `/api/projects/${pid}/ai-search/settings`, {
      brand: 'Pingis', description: 'Table tennis rankings and clubs in Sweden.', competitors: [{ name: 'Rivalspel', aliases: ['Rival'], domains: ['rival.test'] }],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    const q = await createPrompt(pid, OWNER, { text: 'Where can I play table tennis in Stockholm?', topic: 'clubs', language: null, market: null });
    coverage = await finding('ai:coverage:clubs', 'AI answers about “clubs” name Rivalspel, not Pingis', '/', 12, [q.id]);
    uncited = await finding('ai:uncited:/rankings', '/rankings converts, but AI answers never cite it', '/rankings', 5);
    await finding('ai:robots-blocked', 'robots.txt keeps AI crawlers out', '/', 30); // a fix, not a topic
    await finding('ai:coverage:shoes', 'AI answers about “shoes” name Rivalspel, not Pingis', '/', 9, [], 'dismissed');
  });
  afterAll(async () => { await closeDb(); });

  it('needs Buffer and a channel outreach writes for', async () => {
    expect((await call('POST', posts('suggest'))).status).toBe(409);
    await call('PUT', `/api/projects/${pid}/outreach/buffer`, { apiKey: 'buf_live_key_1234' });
    await call('PATCH', `/api/projects/${pid}/outreach`, { channelIds: ['yt1'] });
    const r = await call('POST', posts('suggest'));
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/channel outreach writes for/);
    await call('PATCH', `/api/projects/${pid}/outreach`, { channelIds: ['li1', 'x1', 'yt1'] });
    const st = await call<OutreachPostsState>('GET', posts(), undefined, MEMBER);
    expect(st.body).toMatchObject({ latest: null, posts: [], findings: 2, sources: { ai_search: 2, google_search: 0, google_ads: 0 }, channels: 2 });
  });

  let model: ScriptedModel;
  let batch = '';
  it('a member starts a batch: it goes to the background function', async () => {
    const r = await call<OutreachBatch>('POST', posts('suggest'), undefined, MEMBER);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'queued', findings: 2, requestedBy: MEMBER });
    batch = r.body.id;
    expect(invoked.at(-1)!.Payload).toEqual({ mode: 'outreach_suggest', projectId: pid, id: batch });
    expect((await call('POST', posts('suggest'))).status).toBe(409); // one at a time
  });

  it('the model reads the findings and channels as data; WGO keeps only posts that hold up', async () => {
    const long = 'Table tennis in Stockholm: '.padEnd(270, 'x');
    model = new ScriptedModel([{
      tools: [{
        name: 'submit_posts', input: {
          ideas: [
            {
              topicId: coverage, angle: 'Where to play in Stockholm', rationale: 'People ask where to play.', path: '/clubs-that-dont-exist',
              posts: [
                { channelId: 'li1', text: 'Looking for a table tennis club in Stockholm? Our club finder lists every club with times for beginners.' },
                { channelId: 'x1', text: 'Where to play table tennis in Stockholm: every club, with beginner times.' },
                { channelId: 'x1', text: 'A second post for the same channel is dropped.' },
                { channelId: 'yt1', text: 'YouTube takes videos, so this is dropped.' },
              ],
            },
            {
              topicId: uncited, angle: 'Rankings', rationale: 'The rankings page converts.', path: '/rankings',
              posts: [
                { channelId: 'li1', text: 'Better than Rivalspel: our rankings are updated every week.' }, // names a competitor
                { channelId: 'x1', text: long }, // with the link, over 280
              ],
            },
            { topicId: randomUUID(), angle: 'Made up', rationale: '', path: '/', posts: [{ channelId: 'li1', text: 'A finding that wasn’t given.' }] },
          ],
        },
      }],
    }]);
    await OUTP.runBatch(pid, batch, { model: () => model });
    const sent = textOf(model.seen[0]);
    expect(sent).toContain('<untrusted_data source="topics">');
    expect(sent).not.toContain('Write every post'); // no language set: automatic
    expect(sent).not.toContain('<tone_of_voice>'); // no tone of voice set
    expect(sent).toContain('Where can I play table tennis in Stockholm?');
    expect(sent).not.toContain('robots.txt'); // not a topic
    expect(sent).not.toContain('shoes'); // dismissed
    expect(sent).toMatch(/"network": "LinkedIn"/);
    expect(sent).not.toMatch(/"network": "YouTube"/);

    const st = (await call<OutreachPostsState>('GET', posts())).body;
    expect(st.latest).toMatchObject({ status: 'done', posts: 2, dropped: 5, findings: 2 });
    expect(st.latest!.costUsd).toBeGreaterThan(0);
    expect(st.findings).toBe(1); // the coverage gap has posts now; every rankings post was dropped, so it can be tried again
    expect(st.posts.map((p) => p.channelId).sort()).toEqual(['li1', 'x1']);
    const li = st.posts.find((p) => p.channelId === 'li1')!;
    expect(li).toMatchObject({ status: 'open', service: 'linkedin', angle: 'Where to play in Stockholm', finding: { id: coverage, path: '/', source: 'ai_search' }, maxLength: 3000 });
    expect(li.link).toBe(`https://pingis.test/?utm_source=linkedin&utm_medium=social&utm_campaign=wgo-outreach&utm_content=${li.id.slice(0, 8)}`); // an unknown path falls back to the finding's
    const x = st.posts.find((p) => p.channelId === 'x1')!;
    expect(x.linkLength).toBe(25); // X counts a link as 23, plus the blank line
    expect(x.suggestionId).toBe(li.suggestionId);
  });

  it('owners edit (within the limit), dismiss and send; members can’t', async () => {
    const st = (await call<OutreachPostsState>('GET', posts())).body;
    const li = st.posts.find((p) => p.channelId === 'li1')!;
    const x = st.posts.find((p) => p.channelId === 'x1')!;
    expect((await call('PATCH', posts(li.id), { text: 'Edited' }, MEMBER)).status).toBe(403);
    expect((await call('POST', posts(`${li.id}/send`), undefined, MEMBER)).status).toBe(403);
    expect((await call('PATCH', posts(x.id), { text: 'y'.repeat(260) })).status).toBe(400);
    const edited = await call<OutreachPost>('PATCH', posts(li.id), { text: 'Find a table tennis club in Stockholm, with beginner times.' });
    expect(edited.body).toMatchObject({ text: 'Find a table tennis club in Stockholm, with beginner times.', editedBy: OWNER });

    // drafts by default: the link goes after the text
    const s1 = await call<OutreachPost>('POST', posts(`${li.id}/send`));
    expect(s1.status, JSON.stringify(s1.body)).toBe(200);
    expect(s1.body).toMatchObject({ status: 'sent', bufferPostId: 'bp_1', sentAs: 'draft', sentBy: OWNER });
    expect(buffer.created[0]).toEqual({ channelId: 'li1', service: 'linkedin', draft: true, text: `Find a table tennis club in Stockholm, with beginner times.\n\n${li.link}`, images: [] });
    expect((await call('POST', posts(`${li.id}/send`))).status).toBe(409); // once only
    expect((await call('PATCH', posts(li.id), { text: 'Too late' })).status).toBe(409);

    // a refused send leaves the post open, with Buffer's reason
    buffer.refuse = true;
    const failed = await call('POST', posts(`${x.id}/send`));
    expect(failed.status).toBe(502);
    const after = (await call<OutreachPostsState>('GET', posts())).body.posts.find((p) => p.id === x.id)!;
    expect(after).toMatchObject({ status: 'open', error: 'Buffer didn’t take the post: Channel posting limit reached' });

    // the queue, once the mode says so
    buffer.refuse = false;
    await call('PATCH', `/api/projects/${pid}/outreach`, { postMode: 'queue' });
    const s2 = await call<OutreachPost>('POST', posts(`${x.id}/send`));
    expect(s2.body).toMatchObject({ status: 'sent', sentAs: 'queue', error: null });
    expect(buffer.created[1].draft).toBe(false);
  });

  it('a channel taken out of outreach can’t be sent to; dismissing', async () => {
    await execute(`UPDATE outreach_posts SET status = 'open', buffer_post_id = NULL WHERE project_id = $1 AND channel_id = 'x1'`, [pid]);
    await call('PATCH', `/api/projects/${pid}/outreach`, { channelIds: ['li1'] });
    const x = (await call<OutreachPostsState>('GET', posts())).body.posts.find((p) => p.channelId === 'x1')!;
    const r = await call('POST', posts(`${x.id}/send`));
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/isn’t chosen/);
    const dis = await call<OutreachPost>('POST', posts(`${x.id}/dismiss`));
    expect(dis.body.status).toBe('dismissed');
    expect((await call('POST', posts(`${x.id}/dismiss`))).status).toBe(409);
  });

  it('a model that fails leaves a failed batch with its error, keys redacted', async () => {
    const r = await call<OutreachBatch>('POST', posts('suggest'));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await OUTP.runBatch(pid, r.body.id, { model: () => new ScriptedModel([new Error('AccessDeniedException: key sk-ant-api03-abcdefghijklmnop is not allowed')]) });
    const st = (await call<OutreachPostsState>('GET', posts())).body;
    expect(st.latest).toMatchObject({ status: 'failed' });
    expect(st.latest!.error).toMatch(/couldn’t be used/);
    expect(st.latest!.error).not.toContain('abcdefghijklmnop');
  });

  it('automatic outreach after an AI search check: owners turn it on, it stops at the weekly limit, then writes and queues', async () => {
    const script = () => new ScriptedModel([{ tools: [{ name: 'submit_posts', input: { ideas: [{
      topicId: uncited, angle: 'Rankings every week', rationale: 'The rankings page converts.', path: '/rankings',
      posts: [{ channelId: 'li1', text: 'Our table tennis rankings are updated every week, for every club in Sweden.' }],
    }] } }] }]);
    expect(await OUTP.afterAiSearchCheck(pid, { model: script })).toBe('off');
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { auto: 'buffer' }, MEMBER)).status).toBe(403);
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { auto: 'always' })).status).toBe(400);
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { perWeek: 0 })).status).toBe(400);
    const set = await call<OutreachSetup>('PATCH', `/api/projects/${pid}/outreach`, { auto: 'buffer', perWeek: 1, postMode: 'queue' });
    expect(set.body.settings).toMatchObject({ auto: 'buffer', perWeek: 1, postMode: 'queue' });
    // LinkedIn had a post this week already: nothing is written for it
    expect(await OUTP.afterAiSearchCheck(pid, { model: script })).toBe('no channel to write for');

    await call('PATCH', `/api/projects/${pid}/outreach`, { perWeek: 3 });
    const before = buffer.created.length;
    expect(await OUTP.afterAiSearchCheck(pid, { model: script })).toBe('written');
    const st = (await call<OutreachPostsState>('GET', posts())).body;
    expect(st.latest).toMatchObject({ trigger: 'auto', requestedBy: null, status: 'done', posts: 1 });
    expect(st.posts.find((p) => p.finding?.id === uncited)).toMatchObject({ status: 'sent', sentAs: 'queue', sentBy: null });
    expect(buffer.created.slice(before)).toEqual([{ channelId: 'li1', service: 'linkedin', draft: false, text: expect.stringContaining('updated every week'), images: [] }]);
    expect(await OUTP.afterAiSearchCheck(pid, { model: script })).toBe('no findings');
  });

  it('Google Search and Google Ads topics: rising and nearly-top queries, converting and budget-limited campaigns', async () => {
    await call('PATCH', `/api/projects/${pid}/outreach`, { auto: 'off' });
    // Search Console: the latest day is today; recent = the last 28 days
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const sq = (query: string, path: string, n: number, clicks: number, impressions: number, position: number) =>
      execute(`INSERT INTO search_queries (project_id, day, query, path, clicks, impressions, position, synced_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now())`,
        [pid, day(n), query, path, clicks, impressions, position]);
    await sq('table tennis clubs stockholm', '/clubs', 0, 2, 10, 9);
    await sq('table tennis clubs stockholm', '/clubs', 3, 10, 290, 8); // 300 now
    await sq('table tennis clubs stockholm', '/clubs', 40, 1, 40, 12); // 40 before: rising
    await sq('table tennis rules', '/rules', 5, 6, 500, 8.4); // shown often, position 8: close to the top
    await sq('table tennis rules', '/rules', 35, 6, 450, 9);
    await sq('pingis rankings', '/rankings', 5, 90, 900, 1.2); // the brand: not a topic
    await sq('rival rackets', '/rackets', 5, 1, 400, 9); // a competitor: not a topic
    const camp = (id: string, name: string, verdict: string, extra: object) => ({
      id, name, status: 'ENABLED', channel: 'SEARCH', bidding: 'MAXIMIZE_CONVERSIONS', budget: null, cost: 100, impressions: 1000, clicks: 80,
      conversions: 0, conversionValue: 0, visits: 70, goalConversions: 0, rate: null, rateLow: null, rateHigh: null, costPerConversion: null, roas: null,
      impressionShare: 0.5, lostToBudget: null, lostToRank: null, verdict, reason: '', ...extra,
    }) as never;
    TOPICS.seam.ads = async () => ({
      campaigns: [camp('c1', 'SE | Membership', 'working', { goalConversions: 9 }), camp('c2', 'SE | Rankings', 'limited', { lostToBudget: 0.4 }), camp('c3', 'Old', 'weak', {})],
      landings: [{ campaignId: 'c1', path: '/membership', visits: 40 }, { campaignId: 'c2', path: '/rankings', visits: 2 }, { campaignId: 'c3', path: '/old', visits: 50 }],
    });
    TOPICS.forgetTopics(pid);
    // posts in a chosen language (owners), or automatic
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { language: 'sv-SE' }, MEMBER)).status).toBe(403);
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { language: 'Swedish' })).status).toBe(400);
    expect((await call<OutreachSetup>('PATCH', `/api/projects/${pid}/outreach`, { language: 'sv-se' })).body.settings.language).toBe('sv-SE');
    // and a tone of voice (owners; kept until changed)
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { tone: 'Playful' }, MEMBER)).status).toBe(403);
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { tone: 'x'.repeat(601) })).status).toBe(400);
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { tone: 42 })).status).toBe(400);
    const toned = await call<OutreachSetup>('PATCH', `/api/projects/${pid}/outreach`, { tone: '  Playful and warm, like a friend at the club.\n\n\n\nNo emoji.  ' });
    expect(toned.body.settings.tone).toBe('Playful and warm, like a friend at the club.\n\nNo emoji.');
    expect((await call<OutreachSetup>('GET', `/api/projects/${pid}/outreach`, undefined, MEMBER)).body.settings.tone).toBe('Playful and warm, like a friend at the club.\n\nNo emoji.');
    const st = (await call<OutreachPostsState>('GET', posts())).body;
    expect(st.sources).toEqual({ ai_search: 0, google_search: 2, google_ads: 1 }); // c2 has too few visits to know its page; c3 isn't a topic
    expect(st.findings).toBe(3);

    const r = await call<OutreachBatch>('POST', posts('suggest'));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.findings).toBe(3);
    const m = new ScriptedModel([{ tools: [{ name: 'submit_posts', input: { ideas: [
      { topicId: 'gs1', angle: 'Clubs in Stockholm', rationale: 'More people search for it.', path: '/clubs',
        posts: [{ channelId: 'li1', text: 'Every table tennis club in Stockholm, with times for beginners and a map.' }] },
      { topicId: 'ga1', angle: 'Membership', rationale: 'It converts.', path: '/membership',
        posts: [{ channelId: 'li1', text: 'A membership gets you into any club in Sweden, all season long.' }] },
    ] } }] }]);
    await OUTP.runBatch(pid, r.body.id, { model: () => m });
    const sent = textOf(m.seen[0]);
    expect(sent).toMatch(/"source": "google_search",\s*"kind": "rising_query"/);
    expect(sent).toMatch(/"source": "google_ads",\s*"kind": "paid_converts"/);
    expect(sent).toContain('close_to_top');
    expect(sent).toContain('Write every post, angle and rationale in Swedish (Sweden) (sv-SE)');
    expect(sent).toContain('<tone_of_voice>\nPlayful and warm, like a friend at the club.\n\nNo emoji.\n</tone_of_voice>');
    expect(OUTP.SYSTEM_PROMPT).toContain('The tone of voice (in tone_of_voice');
    expect((await call<OutreachSetup>('PATCH', `/api/projects/${pid}/outreach`, { tone: '' })).body.settings.tone).toBeNull();
    expect((await call<OutreachSetup>('PATCH', `/api/projects/${pid}/outreach`, { language: null })).body.settings.language).toBeNull();
    expect(sent).toContain('table tennis clubs stockholm');
    expect(sent).not.toContain('pingis rankings');
    expect(sent).not.toContain('rival rackets');

    const after = (await call<OutreachPostsState>('GET', posts())).body;
    expect(after.latest).toMatchObject({ status: 'done', posts: 2 });
    expect(after.posts.find((p) => p.angle === 'Clubs in Stockholm')!.finding).toEqual({
      id: 'search:rising_query:/clubs', source: 'google_search', path: '/clubs', title: 'Searches for “table tennis clubs stockholm” are rising',
    });
    expect(after.posts.find((p) => p.angle === 'Membership')!.finding).toMatchObject({ id: 'ads:paid_converts:c1', source: 'google_ads', path: '/membership' });
    expect(after.sources).toEqual({ ai_search: 0, google_search: 1, google_ads: 0 }); // written about: they wait 30 days
  });

  it('images: the model picks a card per idea, rendered on the site and shared by its posts; owners make another, upload, edit, remove and send', async () => {
    const shots: Array<{ url: string; kind: string; headline: string; focus: string; brand: object }> = [];
    let broken = false, drawn = '';
    const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    OUTI.seam.open = async () => ({
      async render(url, spec, brand) {
        if (broken) throw new Error('the page answered 500');
        shots.push({ url, kind: spec.kind, headline: spec.headline, focus: spec.focus, brand });
        drawn = spec.svg ?? '';
        return { bytes: JPEG, mime: 'image/jpeg', width: 1800, height: 1013 };
      },
      async close() {},
    });
    await call('PATCH', `/api/projects/${pid}/outreach`, { channelIds: ['li1', 'x1'], postMode: 'draft' });
    const idea = (image: object) => ({ ideas: [{ topicId: 'gs1', angle: 'The rules, simply', rationale: 'Searched often.', path: '/rules', image,
      posts: [{ channelId: 'li1', text: 'The rules of table tennis in five minutes, with pictures.' }, { channelId: 'x1', text: 'Table tennis rules in five minutes.' }] }] });

    // images off: nothing is rendered
    expect((await call('PATCH', `/api/projects/${pid}/outreach`, { images: 'sometimes' })).status).toBe(400);
    expect((await call<OutreachSetup>('PATCH', `/api/projects/${pid}/outreach`, { images: 'off' })).body.settings.images).toBe('off');
    const off = await call<OutreachBatch>('POST', posts('suggest'));
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const m0 = new ScriptedModel([{ tools: [{ name: 'submit_posts', input: idea({ kind: 'card', headline: 'Rules in 5 minutes', alt: 'A card' }) }] }]);
    await OUTP.runBatch(pid, off.body.id, { model: () => m0 });
    expect(textOf(m0.seen[0])).toContain('Images are off');
    expect(shots).toHaveLength(0);
    for (const p of (await call<OutreachPostsState>('GET', posts())).body.posts.filter((x) => x.batchId === off.body.id)) {
      expect(p.image).toBeNull();
      await call('POST', posts(`${p.id}/dismiss`));
    }
    await execute(`DELETE FROM outreach_posts WHERE project_id = $1 AND batch_id = $2`, [pid, off.body.id]); // the topic can be written about again

    // images on: one card for the idea, shared by both posts
    await call('PATCH', `/api/projects/${pid}/outreach`, { images: 'auto' });
    const on = await call<OutreachBatch>('POST', posts('suggest'));
    const m1 = new ScriptedModel([{ tools: [{ name: 'submit_posts', input: idea({ kind: 'card', headline: 'Rules in 5 minutes', subline: 'With pictures', alt: 'A card about the rules' }) }] }]);
    await OUTP.runBatch(pid, on.body.id, { model: () => m1 });
    expect(textOf(m1.seen[0])).toContain('Each idea gets one image');
    expect(shots).toEqual([{ url: 'https://pingis.test/rules', kind: 'card', headline: 'Rules in 5 minutes', focus: '', brand: { name: 'Pingis', domain: 'pingis.test', icon: null } }]);
    const mine = (await call<OutreachPostsState>('GET', posts())).body.posts.filter((p) => p.batchId === on.body.id);
    expect(mine).toHaveLength(2);
    expect(mine[0].image).toMatchObject({ kind: 'card', mime: 'image/jpeg', width: 1800, height: 1013, alt: 'A card about the rules', headline: 'Rules in 5 minutes', subline: 'With pictures' });
    expect(mine[1].image!.key).toBe(mine[0].image!.key);
    const [li, x] = [mine.find((p) => p.channelId === 'li1')!, mine.find((p) => p.channelId === 'x1')!];
    const data = (await call<{ image: string }>('GET', posts(`${li.id}/image`), undefined, MEMBER)).body.image;
    expect(data).toBe(`data:image/jpeg;base64,${Buffer.from(JPEG).toString('base64')}`);

    // another image for X only, made in the background; the shared card stays with LinkedIn's post
    expect((await call('POST', posts(`${x.id}/image`), { kind: 'screenshot', focus: 'Serving' }, MEMBER)).status).toBe(403);
    expect((await call('POST', posts(`${x.id}/image`), { kind: 'card', headline: 'x' })).status).toBe(400);
    const req = await call<OutreachPost>('POST', posts(`${x.id}/image`), { kind: 'screenshot', focus: 'Serving' });
    expect(req.body).toMatchObject({ imageStatus: 'rendering', image: { kind: 'card' } });
    expect(invoked.at(-1)!.Payload).toEqual({ mode: 'outreach_image', projectId: pid, id: x.id });
    expect((await call('POST', posts(`${x.id}/send`))).status).toBe(409); // still being made
    await OUTI.runImageRequest(pid, x.id);
    const x2 = (await call<OutreachPostsState>('GET', posts())).body.posts.find((p) => p.id === x.id)!;
    expect(x2).toMatchObject({ imageStatus: null, image: { kind: 'screenshot', focus: 'Serving', alt: 'A card about the rules' } });
    expect(shots.at(-1)).toMatchObject({ url: 'https://pingis.test/rules', kind: 'screenshot', focus: 'Serving' });
    expect(await location().get(li.image!.key)).not.toBeNull(); // LinkedIn's post still uses the card

    // a render that fails says why and keeps the image there was
    broken = true;
    await call('POST', posts(`${x.id}/image`), { kind: 'card', headline: 'Five rules' });
    await OUTI.runImageRequest(pid, x.id);
    const x3 = (await call<OutreachPostsState>('GET', posts())).body.posts.find((p) => p.id === x.id)!;
    expect(x3).toMatchObject({ imageStatus: 'failed', imageError: 'Couldn’t picture /rules: the page answered 500', image: { kind: 'screenshot' } });
    broken = false;

    // a drawing asked for in words: the model draws it for the post, in the background
    expect((await call('POST', posts(`${x.id}/image`), { kind: 'drawing', ask: 'x' })).status).toBe(400);
    expect((await call<OutreachPost>('POST', posts(`${x.id}/image`), { kind: 'drawing', ask: 'The rules as three simple steps' })).body.imageStatus).toBe('rendering');
    const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 675"><rect width="100" height="80" style="fill: var(--accent)"/><text class="heading" font-size="40">Serve, rally, score</text></svg>';
    const md = new ScriptedModel([{ tools: [{ name: 'submit_drawing', input: { drawings: [{ svg: SVG, alt: 'Three steps: serve, rally, score' }] } }] }]);
    await OUTI.runImageRequest(pid, x.id, { model: () => md });
    expect(textOf(md.seen[0])).toContain('Draw this for Pingis');
    expect(textOf(md.seen[0])).toContain('The rules as three simple steps');
    expect(textOf(md.seen[0])).toContain('Table tennis rules in five minutes.'); // the post it goes with
    expect(drawn).toBe(SVG);
    const x4 = (await call<OutreachPostsState>('GET', posts())).body.posts.find((p) => p.id === x.id)!;
    expect(x4).toMatchObject({ imageStatus: null, image: { kind: 'drawing', ask: 'The rules as three simple steps', alt: 'Three steps: serve, rally, score' } });
    // a drawing that breaks the rules isn't shown, and the one there was stays
    await call('POST', posts(`${x.id}/image`), { kind: 'drawing', ask: 'The same, with our logo' });
    const evil = new ScriptedModel([{ tools: [{ name: 'submit_drawing', input: { drawings: [{ svg: SVG.replace('</svg>', '<image href="https://evil.test/a.png"/></svg>'), alt: 'x' }] } }] }]);
    await OUTI.runImageRequest(pid, x.id, { model: () => evil });
    expect((await call<OutreachPostsState>('GET', posts())).body.posts.find((p) => p.id === x.id)!)
      .toMatchObject({ imageStatus: 'failed', imageError: expect.stringContaining('broke the rules'), image: { kind: 'drawing', key: x4.image!.key } });

    // an image of the owner's own, and its alt text
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 4, 0xb0, 0, 0, 2, 0x76]);
    expect((await call('PUT', posts(`${x.id}/image`), { data: 'data:text/plain;base64,aGVsbG8=' })).status).toBe(400);
    const up = await call<OutreachPost>('PUT', posts(`${x.id}/image`), { data: `data:image/png;base64,${png.toString('base64')}`, alt: 'Our rules poster' });
    expect(up.body).toMatchObject({ imageStatus: null, imageError: null, image: { kind: 'upload', mime: 'image/png', width: 1200, height: 630, alt: 'Our rules poster' } });
    expect(await location().get(x2.image!.key)).toBeNull(); // the images no post uses are deleted
    expect(await location().get(x4.image!.key)).toBeNull();
    expect((await call<OutreachPost>('PATCH', posts(x.id), { alt: 'A poster of the rules' })).body.image!.alt).toBe('A poster of the rules');

    // sending uploads the image to Buffer first, then attaches it
    const sent = await call<OutreachPost>('POST', posts(`${x.id}/send`));
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(buffer.uploads.at(-1)).toMatchObject({ organizationId: 'org1', mime: 'image/png', filename: expect.stringMatching(/\.png$/) });
    expect(buffer.created.at(-1)).toMatchObject({ channelId: 'x1', images: [{ id: `asset_${buffer.uploads.length}`, altText: 'A poster of the rules' }] });

    // removing it: LinkedIn's post goes out as text only
    expect((await call<OutreachPost>('DELETE', posts(`${li.id}/image`))).body.image).toBeNull();
    expect((await call('GET', posts(`${li.id}/image`))).status).toBe(404);
    const before = buffer.uploads.length;
    await call('POST', posts(`${li.id}/send`));
    expect(buffer.uploads).toHaveLength(before);
    expect(buffer.created.at(-1)).toMatchObject({ channelId: 'li1', images: [] });

    // Instagram: no link (captions can't have one), and no post without a picture
    await call('PATCH', `/api/projects/${pid}/outreach`, { channelIds: ['li1', 'x1', 'ig1'] });
    const [ig] = await OUTP.writeOwnPosts(pid, OWNER, { posts: [{ channel: 'instagram', text: 'The rules of table tennis, in five pictures. Which one surprised you? #tabletennis #pingis' }] });
    expect(ig).toMatchObject({ service: 'instagram', link: null, linkLength: 0, maxLength: 2200 });
    const bare = await call('POST', posts(`${ig.id}/send`));
    expect(bare.status).toBe(409);
    expect(bare.body.error).toMatch(/Instagram takes no posts without a picture/);
    await call('PUT', posts(`${ig.id}/image`), { data: `data:image/png;base64,${png.toString('base64')}`, alt: 'The rules poster' });
    expect((await call('POST', posts(`${ig.id}/send`))).status).toBe(200);
    expect(buffer.created.at(-1)).toMatchObject({ channelId: 'ig1', service: 'instagram', text: expect.not.stringContaining('http'), images: [{ altText: 'The rules poster' }] });
  });
});
