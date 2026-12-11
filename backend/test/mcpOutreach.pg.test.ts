/**
 * MCP outreach tools against PostgreSQL (own schema), with a stand-in for Buffer and a scripted model: listing,
 * suggesting, editing, dismissing and sending posts (owners only; publishing to the queue needs confirm), and the post
 * builder's pages, angles and posts.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/mcpOutreach.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BufferApi, BufferChannelRow } from '../src/lib/buffer/api';

vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send() { return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));

class ScriptedModel extends Model {
  constructor(private readonly input: object) { super(); }
  updateConfig() {}
  getConfig() { return { modelId: 'scripted' }; }
  private done = false;
  async *stream(_m: Message[]): AsyncIterable<ModelStreamEvent> {
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if (!this.done) {
      this.done = true;
      const name = 'ideas' in this.input ? 'submit_posts' : 'angles' in this.input ? 'submit_angles' : 'submit_posts';
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name, toolUseId: 't1' } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(this.input) } };
      yield { type: 'modelContentBlockStopEvent' };
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' };
    } else yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' };
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 } };
  }
}

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'mcp_outreach_test';
const ORIGIN = 'http://localhost:8787';
const OWNER = 'owner@example.com', MEMBER = 'member@example.com';

d('MCP outreach tools (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.SITE_REVIEW_FUNCTION = 'wgo-SiteReviewFunction-run';
  process.env.FIX_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';
  delete process.env.SECRET_PREFIX;

  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const P = await import('../src/lib/projects');
  const OUT = await import('../src/lib/outreach');
  const OUTP = await import('../src/lib/outreachPosts');
  const { mcpFetch } = await import('../src/lib/mcp/http');

  const ch = (id: string, service: string): BufferChannelRow =>
    ({ id, name: id, displayName: null, service, descriptor: null, avatar: null, externalLink: null, isDisconnected: false, isLocked: false, isQueuePaused: false });
  const created: Array<{ channelId: string; text: string; draft: boolean }> = [];
  OUT.seam.api = (): BufferApi => ({
    async account() { return { id: 'acc1', email: 'social@shop.test', name: 'Shop', organizations: [{ id: 'org1', name: 'Shop' }] }; },
    async channels() { return [ch('li1', 'linkedin')]; },
    async createPost(input) { created.push(input); return { id: `bp_${created.length}` }; },
    async uploadImage() { return { id: 'asset_1' }; },
  });

  const callTool = async (name: string, args: Record<string, unknown>, email = OWNER) => {
    const res = await mcpFetch(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      { publicOrigin: ORIGIN, auth: null, devEmail: email },
    );
    const body = await res.text();
    const msg = JSON.parse(body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    const result = msg.result as { content: Array<{ text: string }>; isError?: boolean };
    const text = result.content[0].text;
    let json: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
    try { json = JSON.parse(text); } catch { /* an error message */ }
    return { isError: !!result.isError, text, json };
  };

  let pid = '', finding = '';
  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await P.createProject(OWNER, 'Shop')).id;
    await P.addMember(OWNER, pid, MEMBER);
    await execute(`INSERT INTO project_sites (project_id, origin, origin_checked_at) VALUES ($1, 'https://shop.test', now())`, [pid]);
    finding = randomUUID();
    await execute(
      `INSERT INTO site_findings (project_id, id, key, review_id, last_review_id, category, severity, path, title, evidence, suggestion, impact, source, status)
       VALUES ($1, $2, 'ai:uncited:/lamps', $3, $3, 'ai_visibility', 'medium', '/lamps', '/lamps converts, but AI answers never cite it', 'e', 'Make it citable.', 5, 'ai_search', 'open')`,
      [pid, finding, randomUUID()]);
  });
  afterAll(async () => closeDb());

  it('lists the outreach of a project without Buffer, and suggesting needs it', async () => {
    const r = await callTool('list_outreach_posts', { projectId: pid }, MEMBER);
    expect(r.json).toMatchObject({ connected: false, postMode: 'draft', auto: 'off', topics: 1, topicsBySource: { ai_search: 1, google_search: 0, google_ads: 0 }, posts: [] });
    expect((await callTool('suggest_outreach_posts', { projectId: pid }, MEMBER)).isError).toBe(true);
  });

  let postId = '';
  it('a member suggests posts; the batch is written; list shows the post and where it came from', async () => {
    const project = await P.getProject(OWNER, pid);
    await OUT.connect(project, OWNER, { apiKey: 'buf_live_key_1234' });
    await OUT.saveSettings(project, OWNER, { channelIds: ['li1'] });
    const r = await callTool('suggest_outreach_posts', { projectId: pid }, MEMBER);
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ status: 'queued', findings: 1, requestedBy: MEMBER });
    await OUTP.runBatch(pid, r.json.id, { model: () => new ScriptedModel({ ideas: [{
      topicId: finding, angle: 'Reading light', rationale: 'It converts.', path: '/lamps',
      posts: [{ channelId: 'li1', text: 'A reading lamp with warm light that is easy on the eyes, all evening long.' }],
    }] }) });
    const b = await callTool('list_outreach_posts', { projectId: pid, batchId: r.json.id }, MEMBER);
    expect(b.json).toMatchObject({ status: 'done', posts: 1 });
    const l = await callTool('list_outreach_posts', { projectId: pid, status: 'open' }, MEMBER);
    expect(l.json.posts).toHaveLength(1);
    expect(l.json.posts[0]).toMatchObject({ status: 'open', channel: 'li1', service: 'linkedin', from: { id: finding, source: 'ai_search', path: '/lamps' } });
    expect(l.json.posts[0].link).toContain('utm_campaign=wgo-outreach');
    postId = l.json.posts[0].id;
  });

  it('only owners edit and send; draft mode sends without confirm, queue mode needs it', async () => {
    expect((await callTool('edit_outreach_post', { projectId: pid, postId, text: 'Member edit' }, MEMBER)).isError).toBe(true);
    expect((await callTool('send_outreach_post', { projectId: pid, postId }, MEMBER)).isError).toBe(true);
    const e = await callTool('edit_outreach_post', { projectId: pid, postId, text: 'Warm light for reading, easy on the eyes all evening.' });
    expect(e.json).toMatchObject({ text: 'Warm light for reading, easy on the eyes all evening.' });

    await OUT.saveSettings(await P.getProject(OWNER, pid), OWNER, { postMode: 'queue' });
    const refused = await callTool('send_outreach_post', { projectId: pid, postId });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/confirm: true/);
    expect(created).toHaveLength(0);
    const sent = await callTool('send_outreach_post', { projectId: pid, postId, confirm: true });
    expect(sent.json).toMatchObject({ status: 'sent', sentAs: 'queue', sentBy: OWNER });
    expect(created).toEqual([{ channelId: 'li1', draft: false, text: expect.stringContaining('Warm light for reading'), images: [] }]);
    expect((await callTool('dismiss_outreach_post', { projectId: pid, postId })).isError).toBe(true); // sent already
  });

  it('the post builder: pages, angles and posts for one, through MCP', async () => {
    const pages = await callTool('list_outreach_pages', { projectId: pid }, MEMBER);
    expect(pages.isError, pages.text).toBe(false);
    expect(pages.json).toMatchObject({ origin: 'https://shop.test', days: 28 });

    expect((await callTool('suggest_outreach_angles', { projectId: pid, paths: ['lamps'] }, MEMBER)).isError).toBe(true); // not a path
    const a = await callTool('suggest_outreach_angles', { projectId: pid, paths: ['/lamps'], goal: 'teach', language: 'de' }, MEMBER);
    expect(a.isError, a.text).toBe(false);
    expect(a.json).toMatchObject({ kind: 'angles', status: 'queued', brief: { paths: ['/lamps'], goal: 'teach', channelIds: ['li1'], language: 'de' } });
    await OUTP.runBatch(pid, a.json.id, { model: () => new ScriptedModel({ angles: [{ title: 'Light for long evenings', hook: 'Evenings are long. Read in comfort.', why: 'Winter.', paths: ['/lamps'] }] }) });
    const done = await callTool('list_outreach_posts', { projectId: pid, batchId: a.json.id }, MEMBER);
    expect(done.json.angles).toEqual([expect.objectContaining({ title: 'Light for long evenings', paths: ['/lamps'] })]);

    const w = await callTool('write_outreach_posts', { projectId: pid, paths: ['/lamps'], angle: { title: 'Light for long evenings', hook: 'Evenings are long.' } }, MEMBER);
    expect(w.isError, w.text).toBe(false);
    expect(w.json).toMatchObject({ kind: 'compose', status: 'queued', brief: { language: null } }); // left out: the project's (automatic)
    expect((await callTool('write_outreach_posts', { projectId: pid, paths: ['/lamps'] }, MEMBER)).isError).toBe(true); // one at a time, and no angle or notes
  });
});
