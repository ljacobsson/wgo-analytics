/**
 * The architecture map and Lighthouse MCP tools against PostgreSQL, through the real MCP endpoint: get_topology gives
 * the graph without its per-bucket series; get_lighthouse lists pages with their trend and, for one page, its failing
 * audits and run history; any member can ask for a run, only owners pin a URL; strangers get nothing.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/mcpTopologyLighthouse.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'mcp_topology_lighthouse_test';
const ORIGIN = 'http://localhost:8787';

d('MCP architecture and Lighthouse tools (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  delete process.env.LIGHTHOUSE_FUNCTION;

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { writeRows } = await import('../src/lib/store/write');
  const { normalizeBatch } = await import('../src/lib/events');
  const { createProject } = await import('../src/lib/projects');
  const LH = await import('../src/lib/lighthouse');
  const { mcpFetch } = await import('../src/lib/mcp/http');

  const OWNER = 'owner@shop.test', MEMBER = 'member@shop.test', STRANGER = 'stranger@shop.test';
  const tool = async (name: string, args: Record<string, unknown>, email = MEMBER) => {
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
    return { isError: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
  };

  const now = Date.now();
  const hex = () => randomUUID().replace(/-/g, '');
  let pid = '';

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await createProject(OWNER, 'Shop')).id;
    await query(`INSERT INTO project_members (project_id, email, role) VALUES ($1, $2, 'member')`, [pid, MEMBER]);
    await query('INSERT INTO project_sites (project_id, origin) VALUES ($1, $2)', [pid, 'https://shop.test']);

    // a click on the product page sends gateway → catalog → PostgreSQL
    const t0 = now - 600_000, click = randomUUID();
    const e = [
      { id: randomUUID(), t: 'pageview', ts: t0, s: 's1', url: 'https://shop.test/products', path: '/products' },
      { id: click, t: 'click', ts: t0 + 1000, s: 's1', url: 'https://shop.test/products', path: '/products', d: { sel: 'button.add', text: 'Add to cart', tag: 'button' } },
      { id: randomUUID(), t: 'pageview', ts: t0 + 2000, s: 's2', url: 'https://shop.test/pricing', path: '/pricing' },
    ];
    await writeRows('events', normalizeBatch(pid, { k: 'k', a: 'anon', sentAt: now, ctx: { ua: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36' }, e } as never, now));
    const trace = click.replace(/-/g, '').slice(0, 16) + hex().slice(16);
    const span = (parent: string | null, service: string, name: string, kind: number, at: number, attrs: object = {}) => {
      const id = hex().slice(0, 16);
      spans.push({
        project_id: pid, start_time: new Date(at), end_time: new Date(at + 20), span_id: id, trace_id: trace, parent_span_id: parent, name, kind, service,
        duration_ms: 20, status_code: 1, status_message: null, attributes: attrs, resource: {}, events: [],
      });
      return id;
    };
    const spans: Array<{ project_id: string } & Record<string, unknown>> = [];
    const g = span(hex().slice(0, 16), 'gateway', 'POST /api/cart', 2, t0 + 1100);
    const c = span(g, 'catalog', 'add_item', 2, t0 + 1101);
    span(c, 'catalog', 'SELECT products', 3, t0 + 1102, { 'db.system': 'postgresql', 'db.name': 'shop' });
    await writeRows('spans', spans);
  });

  afterAll(async () => {
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  it('draws the map without the per-bucket series, each edge with the visitor actions behind it', async () => {
    const r = await tool('get_topology', { projectId: pid, range: '1h' });
    expect(r.isError, r.text).toBe(false);
    const ids = r.data.nodes.map((n: { id: string }) => n.id);
    expect(ids).toEqual(expect.arrayContaining(['visitors', 'web:shop.test', 'svc:gateway', 'svc:catalog']));
    expect(ids.some((id: string) => id.startsWith('db:postgresql'))).toBe(true);
    const toGateway = r.data.edges.find((e: { id: string }) => e.id === 'web:shop.test>svc:gateway');
    expect(toGateway).toMatchObject({ count: 1, errors: 0, operations: [{ name: 'POST /api/cart', count: 1 }] });
    expect(toGateway.triggers).toEqual([expect.objectContaining({ type: 'click', key: 'button.add', page: '/products', count: 1 })]);
    expect(r.data).toMatchObject({ backend: true, linked: 1, unlinked: 0 });
    for (const k of ['bucketMs', 'buckets']) expect(r.data).not.toHaveProperty(k);
    expect(r.text).not.toMatch(/"series"|"errorSeries"/);
    // the filters choose the website traffic
    const pricing = await tool('get_topology', { projectId: pid, range: '1h', filters: [{ field: 'path', op: 'eq', value: '/pricing' }] });
    expect(pricing.data.edges.find((e: { id: string }) => e.id === 'visitors>web:shop.test')).toMatchObject({ count: 1 });
    expect((await tool('get_topology', { projectId: pid }, STRANGER)).isError).toBe(true);
  });

  it('says when Lighthouse is off, and refuses runs then', async () => {
    expect((await tool('get_lighthouse', { projectId: pid })).data).toMatchObject({ enabled: false });
    expect(await tool('run_lighthouse', { projectId: pid })).toMatchObject({ isError: true, text: expect.stringMatching(/off/) });
  });

  it('lists pages with their trend, one page with its audits and history, and pages not audited yet', async () => {
    await LH.saveSettings(pid, OWNER, { enabled: true, topPages: 2 });
    await LH.refreshTargets(pid);
    const before = await tool('get_lighthouse', { projectId: pid, path: '/pricing' });
    expect(before.data.pages.map((p: { path: string; scores: unknown }) => [p.path, p.scores])).toEqual(expect.arrayContaining([['/pricing', null]]));
    expect(before.data.note).toMatch(/hasn't been audited on mobile yet/);
    expect(before.data).not.toHaveProperty('history');

    const auditor = async () => ({
      audit: async (u: string) => ({
        finalUrl: u, scores: { performance: 42, accessibility: 88, bestPractices: 100, seo: 91 }, metrics: { lcp: 3100, fcp: 1200, cls: 0.02, tbt: 250, si: 2900, ttfb: 300 },
        audits: [{ id: 'unused-javascript', category: 'performance' as const, title: 'Reduce unused JavaScript', description: 'x', score: 0.5, displayValue: '120 KiB', weight: 0, savingsMs: 300, savingsBytes: 123_000, items: [] }],
        error: null,
      }),
      close: async () => undefined,
    });
    await LH.runDue(Date.now() + 60_000, auditor);

    const all = await tool('get_lighthouse', { projectId: pid });
    const pricing = all.data.pages.find((p: { path: string }) => p.path === '/pricing');
    expect(pricing).toMatchObject({ source: 'top', pending: false, scores: { performance: 42 }, failingAudits: 1 });
    expect(pricing.trend).toHaveLength(30);
    expect(pricing.trend[29]).toBe(42);
    expect(all.data).not.toHaveProperty('history');

    const one = await tool('get_lighthouse', { projectId: pid, path: '/pricing' });
    expect(one.data.pages.find((p: { path: string }) => p.path === '/pricing').failingAudits).toEqual([expect.objectContaining({ id: 'unused-javascript' })]);
    expect(one.data.history).toEqual([expect.objectContaining({ scores: expect.objectContaining({ performance: 42 }), error: null })]);
    expect(one.data).not.toHaveProperty('note');
    // a window that ends before the run has no history
    const old = await tool('get_lighthouse', { projectId: pid, path: '/pricing', from: new Date(now - 10 * 86400e3).toISOString(), to: new Date(now - 9 * 86400e3).toISOString() });
    expect(old.data.history).toEqual([]);
    expect((await tool('get_lighthouse', { projectId: pid, path: '/nowhere' })).data.note).toMatch(/No audited page matches/);
  });

  it('lets any member ask for a run, once within the cooldown', async () => {
    const pricing = (await tool('get_lighthouse', { projectId: pid })).data.pages.find((p: { path: string }) => p.path === '/pricing');
    // it just ran: not queued again
    expect((await tool('run_lighthouse', { projectId: pid, pageId: pricing.pageId })).data).toEqual({ queued: 0 });
    await query('UPDATE lighthouse_pages SET started_at = $2, last_run_at = $3 WHERE project_id = $1', [pid, new Date(now - 3601e3), new Date(now - 3600e3)]);
    expect((await tool('run_lighthouse', { projectId: pid, pageId: pricing.pageId })).data).toEqual({ queued: 1 });
    expect((await tool('get_lighthouse', { projectId: pid })).data.pages.find((p: { path: string }) => p.path === '/pricing').pending).toBe(true);
    expect((await tool('run_lighthouse', { projectId: pid }, STRANGER)).isError).toBe(true);
  });

  it('lets only owners pin a URL', async () => {
    expect(await tool('pin_lighthouse_url', { projectId: pid, url: 'https://shop.test/new' })).toMatchObject({ isError: true, text: 'Only project owners can do that' });
    const r = await tool('pin_lighthouse_url', { projectId: pid, url: 'https://shop.test/new' }, OWNER);
    expect(r.data).toMatchObject({ url: 'https://shop.test/new', path: '/new', source: 'pinned', pending: true });
    expect(await tool('pin_lighthouse_url', { projectId: pid, url: 'https://shop.test/new' }, OWNER)).toMatchObject({ isError: true, text: expect.stringMatching(/already pinned/) });
    expect((await tool('get_lighthouse', { projectId: pid })).data.pages.map((p: { path: string }) => p.path)).toContain('/new');
  });
});
