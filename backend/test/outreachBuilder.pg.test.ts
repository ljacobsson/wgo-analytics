/**
 * The post builder end to end, with a scripted model and a stand-in for Buffer: the pages with their trend lines and
 * Search Console numbers (from rollups and search tables), suggesting angles from a brief, writing posts for a picked
 * angle or from notes alone, what the model is given, and the checks on what comes back.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/outreachBuilder.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OutreachBatch, OutreachPagesResponse, OutreachPostsState } from '../src/contract';
import type { BufferApi, BufferChannelRow } from '../src/lib/buffer/api';

const invoked: Array<{ Payload: { mode: string; projectId: string; id: string } }> = [];
vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send(cmd: { input: { Payload: Uint8Array } }) { invoked.push({ Payload: JSON.parse(Buffer.from(cmd.input.Payload).toString()) }); return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));

type Turn = { tools?: Array<{ name: string; input: object }> };
class ScriptedModel extends Model {
  seen: Message[][] = [];
  constructor(private readonly turns: Turn[]) { super(); }
  updateConfig() {}
  getConfig() { return { modelId: 'scripted' }; }
  async *stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    this.seen.push([...messages]);
    const t = this.turns.shift() ?? {};
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    for (const [i, call] of (t.tools ?? []).entries()) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: call.name, toolUseId: `t${this.seen.length}-${i}` } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(call.input) } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    yield { type: 'modelMessageStopEvent', stopReason: t.tools?.length ? 'toolUse' : 'endTurn' };
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 2000, outputTokens: 200, totalTokens: 2200 } };
  }
}
const textOf = (m: Message[]) => m.flatMap((x) => x.content).map((b) => (b as { text?: string }).text ?? '').join('\n');

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'outreach_builder_test';
const DAY = 86_400_000;

d('Outreach post builder (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.SITE_REVIEW_FUNCTION = 'wgo-SiteReviewFunction-run';
  process.env.FIX_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';
  delete process.env.SECRET_PREFIX;

  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const api = (await import('../src/handlers/api')).handler;
  const OUT = await import('../src/lib/outreach');
  const OUTP = await import('../src/lib/outreachPosts');
  const OUTB = await import('../src/lib/outreachBuilder');
  const { forgetSettings } = await import('../src/lib/installSettings');

  const OWNER = 'owner@example.com';
  let pid = '';
  const ch = (id: string, service: string): BufferChannelRow =>
    ({ id, name: id, displayName: null, service, descriptor: null, avatar: null, externalLink: null, isDisconnected: false, isLocked: false, isQueuePaused: false });
  OUT.seam.api = (): BufferApi => ({
    async account() { return { id: 'acc1', email: null, name: 'Lampshop', organizations: [{ id: 'org1', name: 'Lampshop' }] }; },
    async channels() { return [ch('li1', 'linkedin'), ch('x1', 'twitter')]; },
    async createPost() { return { id: 'bp_1' }; },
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
  const out = (p: string) => `/api/projects/${pid}/outreach/${p}`;
  const now = Date.now();
  const today = Math.floor(now / DAY) * DAY;

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    forgetSettings();
    pid = (await call<{ id: string }>('POST', '/api/projects', { name: 'Lampshop' })).body.id;
    await execute(`INSERT INTO project_sites (project_id, origin, origin_checked_at) VALUES ($1, 'https://lamps.test', now())`, [pid]);
    await call('PATCH', '/api/install/ai-search', { enabled: true });
    await call('PATCH', `/api/projects/${pid}/ai-search/settings`, { brand: 'Lampshop', description: 'Reading lamps and floor lamps.', competitors: [{ name: 'Glowco', aliases: [], domains: ['glow.test'] }] });
    await call('PUT', out('buffer'), { apiKey: 'buf_live_key_1234' });
    await call('PATCH', `/api/projects/${pid}/outreach`, { channelIds: ['li1', 'x1'] });

    // /lamps/reading rises (10 a day before, 30 a day lately); /chairs is flat; /account/123456 is private
    const roll = async (path: string, dayIdx: number, n: number) => execute(
      `INSERT INTO rollups (project_id, dim, hour, key, events, sessions) VALUES ($1, 'page', $2, $3, $4, $4)`, [pid, new Date(today - dayIdx * DAY + 3_600_000 * 10), path, n]);
    for (let i = 0; i < 56; i++) {
      await roll('/lamps/reading', i, i < 28 ? 30 : 10);
      await roll('/chairs', i, 5);
      if (i < 3) await roll('/account/123456', i, 50);
    }
    const day = (i: number) => new Date(today - i * DAY).toISOString().slice(0, 10);
    for (let i = 1; i < 56; i++) {
      await execute(`INSERT INTO search_pages (project_id, day, path, clicks, impressions, position, synced_at) VALUES ($1, $2, '/lamps/reading', $3, $4, 6.5, now())`,
        [pid, day(i), i < 28 ? 4 : 2, 100]);
    }
    await execute(`INSERT INTO search_queries (project_id, day, query, path, clicks, impressions, position, synced_at) VALUES ($1, $2, 'best reading lamp', '/lamps/reading', 40, 900, 5, now())`, [pid, day(2)]);
    await execute(`INSERT INTO search_queries (project_id, day, query, path, clicks, impressions, position, synced_at) VALUES ($1, $2, 'lamp for jane.doe@mail.test', '/lamps/reading', 90, 900, 5, now())`, [pid, day(2)]);
    await execute(`INSERT INTO site_crawls (project_id, id, status, origin, pages) VALUES ($1, $2, 'done', 'https://lamps.test', $3::jsonb)`, [pid, randomUUID(), JSON.stringify([
      { path: '/lamps/reading', title: 'Reading lamps | Lampshop', status: 200, views: 0, source: 'traffic', redirect: null, signIn: false },
      { path: '/about', title: 'About us', status: 200, views: 0, source: 'link', redirect: null, signIn: false },
      { path: '/login', title: 'Sign in', status: 200, views: 0, source: 'link', redirect: null, signIn: false },
    ])]);
  });
  afterAll(async () => { await closeDb(); });

  it('lists pages with a 28-day trend line, Search Console numbers and queries; private paths left out', async () => {
    const r = await call<OutreachPagesResponse>('GET', out('pages'));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.days).toBe(28);
    expect(r.body.pages.map((p) => p.path)).toEqual(['/lamps/reading', '/chairs', '/about']);
    const lamp = r.body.pages[0];
    expect(lamp).toMatchObject({ title: 'Reading lamps | Lampshop', url: 'https://lamps.test/lamps/reading', views: 28 * 30, viewsPrev: 28 * 10, openFindings: 0, lastPromotedAt: null });
    expect(lamp.daily).toHaveLength(28);
    expect(lamp.daily.every((n) => n === 30)).toBe(true);
    expect(lamp).toMatchObject({ searchClicks: 27 * 4, searchClicksPrev: 28 * 2, impressions: 2700, position: 6.5 });
    expect(lamp.topQueries).toEqual(['best reading lamp']); // the one with an email address is left out
    expect(r.body.pages.find((p) => p.path === '/about')).toMatchObject({ views: 0, daily: new Array(28).fill(0) });
  });

  it('checks the brief', async () => {
    expect((await call('POST', out('angles'), { paths: [], goal: 'visits' })).status).toBe(400);
    expect((await call('POST', out('angles'), { paths: ['/a', '/b', '/c', '/d', '/e', '/f'], goal: 'visits' })).status).toBe(400);
    expect((await call('POST', out('angles'), { paths: ['/lamps/reading'], goal: 'viral' })).status).toBe(400);
    expect((await call('POST', out('angles'), { paths: ['/lamps/reading'], goal: 'visits', channelIds: ['ig9'] })).status).toBe(400);
    expect((await call('POST', out('compose'), { paths: ['/lamps/reading'], goal: 'visits' })).status).toBe(400); // no angle, no notes
    expect((await call('POST', out('angles'), { paths: ['/lamps/reading'], goal: 'visits', language: 'not a language' })).status).toBe(400);
  });

  it('suggests angles from the pages’ data and the notes; angles that name a competitor are dropped', async () => {
    await call('PATCH', `/api/projects/${pid}/outreach`, { tone: 'Calm and expert. Short sentences.' });
    const r = await call<OutreachBatch>('POST', out('angles'), { paths: ['/lamps/reading', '/chairs'], goal: 'teach', notes: 'Mention free returns.', language: 'SV' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ kind: 'angles', status: 'queued', brief: { paths: ['/lamps/reading', '/chairs'], goal: 'teach', notes: 'Mention free returns.', channelIds: ['li1', 'x1'], language: 'sv' } });
    expect(invoked.at(-1)!.Payload).toEqual({ mode: 'outreach_suggest', projectId: pid, id: r.body.id });
    const model = new ScriptedModel([{ tools: [{ name: 'submit_angles', input: { angles: [
      { title: 'Light for long reads', hook: 'Your eyes tire after 20 pages? It may be the lamp.', why: 'Reading lamps are up 200% and people search “best reading lamp”.', paths: ['/lamps/reading'] },
      { title: 'Better than Glowco', hook: 'Why we beat Glowco.', why: 'Competitor', paths: ['/lamps/reading'] },
      { title: 'A reading corner', hook: 'Lamp, chair, done.', why: 'Both pages together.', paths: ['/lamps/reading', '/chairs', '/nope'] },
    ] } }] }]);
    await OUTP.runBatch(pid, r.body.id, { model: () => model });
    const sent = textOf(model.seen[0]);
    expect(sent).toContain('<owner_notes>\nMention free returns.\n</owner_notes>');
    expect(sent).toContain('"trend": "+200% vs the 28 days before"');
    expect(sent).toContain('best reading lamp');
    expect(sent).toContain('Explain or teach');
    expect(sent).toContain('Language: write every title, hook and reason in Swedish (sv)');
    expect(sent).toContain('<tone_of_voice>\nCalm and expert. Short sentences.\n</tone_of_voice>');
    for (const prompt of [OUTB.ANGLES_PROMPT, OUTB.COMPOSE_PROMPT]) expect(prompt).toContain('The tone of voice (in tone_of_voice');
    await call('PATCH', `/api/projects/${pid}/outreach`, { tone: null });
    const b = (await call<OutreachBatch>('GET', out(`batches/${r.body.id}`))).body;
    expect(b).toMatchObject({ status: 'done', dropped: 1, dropReasons: [{ reason: 'Posts never name a competitor (it names “Glowco”)', count: 1 }] });
    expect(b.angles!.map((a) => [a.title, a.paths])).toEqual([['Light for long reads', ['/lamps/reading']], ['A reading corner', ['/lamps/reading', '/chairs']]]);
    // angle batches don't show as the latest batch of posts
    expect((await call<OutreachPostsState>('GET', out('posts'))).body.latest).toBeNull();
  });

  it('writes posts for the picked angle, on the picked channels, leading to a picked page', async () => {
    const r = await call<OutreachBatch>('POST', out('compose'), {
      paths: ['/lamps/reading'], goal: 'teach', notes: '', channelIds: ['li1'], angle: { title: 'Light for long reads', hook: 'Your eyes tire after 20 pages?' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.brief!.channelIds).toEqual(['li1']);
    const model = new ScriptedModel([{ tools: [{ name: 'submit_posts', input: { ideas: [{
      angle: 'Light for long reads', rationale: 'Rising page, teach a tip.', path: '/somewhere-else',
      posts: [
        { channelId: 'li1', text: 'Your eyes tire after 20 pages? Warm light around 2700 K and an arm you can aim make long reads easier.' },
        { channelId: 'x1', text: 'Not picked for this brief, so it is dropped even though it is fine.' },
      ],
    }] } }] }]);
    await OUTP.runBatch(pid, r.body.id, { model: () => model });
    expect(textOf(model.seen[0])).toContain('Angle: Light for long reads (hook: Your eyes tire after 20 pages?)');
    const st = (await call<OutreachPostsState>('GET', out('posts'))).body;
    expect(st.latest).toMatchObject({ kind: 'compose', status: 'done', posts: 1, dropped: 1, dropReasons: [{ reason: 'Written for a channel that isn’t chosen for this batch', count: 1 }] });
    expect(st.posts).toHaveLength(1);
    expect(st.posts[0]).toMatchObject({ channelId: 'li1', finding: null, angle: 'Light for long reads', status: 'open',
      link: `https://lamps.test/lamps/reading?utm_source=linkedin&utm_medium=social&utm_campaign=wgo-outreach&utm_content=${st.posts[0].id.slice(0, 8)}` }); // the post's own tag
  });

  it('writes from notes alone, and the page shows when it was last promoted', async () => {
    const r = await call<OutreachBatch>('POST', out('compose'), { paths: ['/chairs'], goal: 'announce', notes: 'New oak chairs arrive Friday.' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const model = new ScriptedModel([{ tools: [{ name: 'submit_posts', input: { ideas: [{
      angle: 'Oak chairs on Friday', rationale: 'From the notes.', path: '/chairs',
      posts: [{ channelId: 'x1', text: 'New oak chairs arrive on Friday. Solid, warm and built to last.' }],
    }] } }] }]);
    await OUTP.runBatch(pid, r.body.id, { model: () => model });
    expect(textOf(model.seen[0])).toContain('No angle was picked: take it from the owner’s notes.');
    const post = (await call<OutreachPostsState>('GET', out('posts'))).body.posts.find((p) => p.channelId === 'x1')!;
    expect((await call('POST', out(`posts/${post.id}/send`))).status).toBe(200);
    const chairs = (await call<OutreachPagesResponse>('GET', out('pages'))).body.pages.find((p) => p.path === '/chairs')!;
    expect(chairs.lastPromotedAt).not.toBeNull();
  });

  it('says why, when every post it wrote is left out', async () => {
    const r = await call<OutreachBatch>('POST', out('compose'), { paths: ['/chairs'], goal: 'announce', notes: 'New oak chairs.', channelIds: ['li1'] });
    const model = new ScriptedModel([{ tools: [{ name: 'submit_posts', input: { ideas: [{
      angle: 'Oak chairs', rationale: 'From the notes.', path: '/chairs',
      posts: [{ channelId: 'li1', text: 'Our oak chairs, found with WGO, beat anything Glowco sells.' }, { channelId: 'li1', text: 'Too short' }],
    }] } }] }]);
    await OUTP.runBatch(pid, r.body.id, { model: () => model });
    const b = (await call<OutreachBatch>('GET', out(`batches/${r.body.id}`))).body;
    expect(b.status).toBe('failed');
    expect(b.error).toBe('None of the 2 posts the model wrote held up: Posts don’t mention WGO; The post is too short (at least 20 characters). Try again');
  });

  it('lets posts name WGO when WGO is the brand', async () => {
    await call('PATCH', `/api/projects/${pid}/ai-search/settings`, { brand: 'WGO Analytics' });
    const r = await call<OutreachBatch>('POST', out('compose'), { paths: ['/chairs'], goal: 'announce', notes: 'Flags are out.', channelIds: ['li1'] });
    const model = new ScriptedModel([{ tools: [{ name: 'submit_posts', input: { ideas: [{
      angle: 'Flags', rationale: 'From the notes.', path: '/chairs',
      posts: [{ channelId: 'li1', text: 'WGO Analytics now has feature flags and A/B tests, next to the monitoring you already run.' }],
    }] } }] }]);
    await OUTP.runBatch(pid, r.body.id, { model: () => model });
    expect(textOf(model.seen[0])).toContain('WGO Analytics is WGO itself: the posts may name it');
    expect((await call<OutreachBatch>('GET', out(`batches/${r.body.id}`))).body).toMatchObject({ status: 'done', posts: 1, dropped: 0, dropReasons: [] });
  });
});
