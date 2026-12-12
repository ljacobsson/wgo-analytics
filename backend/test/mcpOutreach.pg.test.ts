/**
 * MCP outreach tools against PostgreSQL (own schema), with a stand-in for Buffer and a scripted model: listing,
 * suggesting, editing, dismissing and sending posts (owners only; publishing to the queue needs confirm), the post
 * builder's pages, angles and posts, and posts an assistant writes itself with their pictures.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/mcpOutreach.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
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
  process.env.STORE_URL = mkdtempSync(`${tmpdir()}/wgo-mcp-outreach-`);
  delete process.env.SECRET_PREFIX;

  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const P = await import('../src/lib/projects');
  const OUT = await import('../src/lib/outreach');
  const OUTP = await import('../src/lib/outreachPosts');
  const OUTI = await import('../src/lib/outreachImages');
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

  it('an assistant writes a post itself (owners), and gives it a picture: a photo from a URL, a drawing it wrote, or none', async () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 6, 0x40, 0, 0, 3, 0x84]), Buffer.alloc(64)]);
    const server = createServer((req, res) => {
      if (req.url === '/ljubljana.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); }
      else if (req.url === '/moved') { res.writeHead(302, { location: '/ljubljana.png' }); res.end(); }
      else if (req.url === '/huge.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)])); }
      else if (req.url === '/page') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>hi</p>'); }
      else { res.writeHead(404); res.end(); }
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const port = (server.address() as AddressInfo).port;
    const at = (p: string) => `http://127.0.0.1:${port}${p}`;
    try {
      // the channels a post can go to, with what fits
      const l = await callTool('list_outreach_posts', { projectId: pid }, MEMBER);
      expect(l.json.channels).toEqual([{ id: 'li1', name: 'li1', network: 'LinkedIn', maxChars: expect.any(Number) }]);

      const TEXT = 'How well do you know the world’s capitals?\n\nWhich country is this city the capital of?\nA) Slovakia\nB) Croatia\nC) Slovenia\nD) Czechia\n\nGuess in the comments! #WorldCapitals';
      expect((await callTool('create_outreach_post', { projectId: pid, posts: [{ channel: 'linkedin', text: TEXT }] }, MEMBER)).isError).toBe(true); // owners only
      const linked = await callTool('create_outreach_post', { projectId: pid, posts: [{ channel: 'linkedin', text: `${TEXT}\nPlay at https://shop.test` }] });
      expect(linked.text).toMatch(/Leave links and web addresses out of the text/);
      expect((await callTool('create_outreach_post', { projectId: pid, posts: [{ channel: 'x', text: TEXT }] })).text).toMatch(/No chosen channel “x”\. Channels: li1 \(LinkedIn, li1\)/);
      const c = await callTool('create_outreach_post', { projectId: pid, posts: [{ channel: 'linkedin', text: TEXT }], path: '/lamps', angle: 'Capitals quiz: Ljubljana' });
      expect(c.isError, c.text).toBe(false);
      const [post] = c.json.posts;
      expect(post).toMatchObject({ status: 'open', channel: 'li1', service: 'linkedin', angle: 'Capitals quiz: Ljubljana', from: null, image: null, text: TEXT,
        link: 'https://shop.test/lamps?utm_source=linkedin&utm_medium=social&utm_campaign=wgo-outreach', rationale: `Written with an AI assistant for ${OWNER}.` });
      const latest = (await callTool('list_outreach_posts', { projectId: pid })).json.latest;
      expect(latest).toMatchObject({ kind: 'compose', status: 'done', posts: 1, model: null, costUsd: 0 }); // no model: not a batch of the day's 10

      // a photo from a URL: only public addresses (this test's server is on localhost, so first it's refused)
      const img = (args: object, email = OWNER) => callTool('set_outreach_post_image', { projectId: pid, postId: post.id, ...args }, email);
      expect((await img({ kind: 'url', url: at('/ljubljana.png') })).text).toMatch(/default port/);
      OUTI.urlSeam.ports.add(String(port));
      expect((await img({ kind: 'url', url: at('/ljubljana.png') })).text).toMatch(/isn’t a public address/);
      expect((await img({ kind: 'url', url: 'http://169.254.169.254/latest/meta-data' })).text).toMatch(/isn’t a public address/);
      OUTI.urlSeam.publicHost = async () => true;
      expect((await img({ kind: 'url', url: at('/ljubljana.png') }, MEMBER)).isError).toBe(true); // owners only
      expect((await img({ kind: 'url', url: at('/huge.png') })).text).toMatch(/too large: at most 4 MB/);
      expect((await img({ kind: 'url', url: at('/page') })).text).toMatch(/PNG, JPEG, GIF or WebP/);
      expect((await img({ kind: 'url', url: at('/gone.png') })).text).toMatch(/answered 404/);
      const photo = await img({ kind: 'url', url: at('/moved'), alt: 'Ljubljana from above, the river and the castle hill' });
      expect(photo.isError, photo.text).toBe(false);
      expect(photo.json).toMatchObject({ imageStatus: null, image: { kind: 'upload', source: at('/moved'), width: 1600, height: 900, alt: 'Ljubljana from above, the river and the castle hill' } });

      // a drawing it wrote: checked, then made in the background
      expect((await img({ kind: 'drawing', svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' })).text).toMatch(/The SVG can’t be shown/);
      const drawn = await img({ kind: 'drawing', svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 675"><text class="heading" font-size="60" x="80" y="200">Which capital?</text></svg>', alt: 'Which capital?' });
      expect(drawn.json).toMatchObject({ imageStatus: 'rendering', image: { kind: 'upload' } }); // the photo stays until the drawing is done
      await execute(`UPDATE outreach_posts SET image_status = NULL WHERE id = $1`, [post.id]); // (no browser here)

      // or none
      expect((await img({ kind: 'none' })).json).toMatchObject({ image: null });
    } finally {
      server.close();
    }
  });
});
