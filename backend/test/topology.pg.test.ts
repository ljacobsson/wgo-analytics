/**
 * The system topology against real SQL: spans joined to the pageview or click that started their trace. Uses its own
 * schema so it can run alongside the other *.pg tests.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/topology.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TopologyResponse } from '../src/contract';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'topology_test';

d('system topology (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { writeRows } = await import('../src/lib/store/write');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { normalizeBatch } = await import('../src/lib/events');
  const { topology } = await import('../src/lib/topology');

  const pid = randomUUID();
  const now = Date.now();
  const range = { from: new Date(now - 3600_000).toISOString(), to: new Date(now + 60_000).toISOString() };
  const chrome = 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36';
  const hex = () => randomUUID().replace(/-/g, '');
  /** The trace id the web SDK sends for a request an event caused. */
  const traceFor = (eventId: string) => eventId.replace(/-/g, '').slice(0, 16) + hex().slice(16);
  let res: TopologyResponse;

  const edge = (id: string) => res.edges.find((e) => e.id === id);
  const triggers = (id: string) => edge(id)?.triggers.map((t) => `${t.type}:${t.label}=${t.count}`);

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));

    const t0 = now - 1800_000;
    // the pageview that started the product listing was opened 70 minutes ago: before the range, within the lookback
    const pvOld = randomUUID(), pv = randomUUID(), click = randomUUID();
    const e = [
      { id: pvOld, t: 'pageview', ts: now - 70 * 60_000, s: 's0', url: 'https://shop.test/products', path: '/products' },
      { id: pv, t: 'pageview', ts: t0, s: 's1', url: 'https://shop.test/products', path: '/products' },
      { id: click, t: 'click', ts: t0 + 5000, s: 's1', url: 'https://shop.test/products', path: '/products', d: { sel: 'button.add', text: 'Add to cart', tag: 'button' } },
      { id: randomUUID(), t: 'pageview', ts: t0 + 9000, s: 's2', url: 'https://shop.test/', path: '/' },
      { id: randomUUID(), t: 'error', ts: t0 + 9500, s: 's2', url: 'https://shop.test/', path: '/', d: { msg: 'TypeError: x is undefined' } },
      { id: randomUUID(), t: 'pageview', ts: t0 + 9000, s: 's3', url: 'https://docs.shop.test/start', path: '/start' },
    ];
    await writeRows('events', normalizeBatch(pid, { k: 'k', a: 'anon', sentAt: now, ctx: { ua: chrome }, e } as never, now));
    await query(`INSERT INTO click_aliases (project_id, selector, alias, updated_by, updated_at) VALUES ($1, 'button.add', 'Add to cart button', 'x', now())`, [pid]);

    const spans: Array<{ project_id: string } & Record<string, unknown>> = [];
    const span = (trace: string, parent: string | null, service: string, name: string, kind: number, at: number, attrs: object = {}, err = false) => {
      const id = hex().slice(0, 16);
      spans.push({
        project_id: pid, start_time: new Date(at), end_time: new Date(at + 20), span_id: id, trace_id: trace, parent_span_id: parent, name, kind, service,
        duration_ms: 20, status_code: err ? 2 : 1, status_message: null, attributes: attrs, resource: {}, events: [],
      });
      return id;
    };
    // the product listing, twice from the pageview and once from the one before the range: gateway → catalog → PostgreSQL
    for (const [cause, at] of [[pv, t0 + 100], [pv, t0 + 200], [pvOld, t0 + 300]] as const) {
      const tr = traceFor(cause);
      const g = span(tr, hex().slice(0, 16) /* the browser's span: not stored */, 'gateway', 'GET /api/products', 2, at);
      const c = span(tr, g, 'catalog', 'list_products', 2, at + 1);
      span(tr, c, 'catalog', 'SELECT products', 3, at + 2, { 'db.system': 'postgresql', 'db.name': 'shop', 'db.operation': 'SELECT' });
      span(tr, c, 'catalog', 'render', 1, at + 3); // internal: no edge
    }
    // add to cart: gateway → cart → Stripe (failing) and Kafka
    {
      const tr = traceFor(click);
      const g = span(tr, hex().slice(0, 16), 'gateway', 'POST /api/cart', 2, t0 + 5100, {}, true);
      const c = span(tr, g, 'cart', 'add_item', 2, t0 + 5101);
      span(tr, c, 'cart', 'POST', 3, t0 + 5102, { 'url.full': 'https://api.stripe.com/v1/charges' }, true);
      span(tr, c, 'cart', 'orders publish', 4, t0 + 5103, { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders' });
      // a database reported as a service of its own
      span(tr, c, 'postgres', 'UPDATE carts', 3, t0 + 5104, { 'db.system': 'postgresql' });
    }
    // nothing on the website started this one
    span(hex(), null, 'gateway', 'GET /health', 2, t0 + 7000);
    await writeRows('spans', spans);
    res = await topology(pid, range);
  });

  afterAll(async () => {
    await closeDb();
  });

  it('finds the nodes', () => {
    expect(Object.fromEntries(res.nodes.map((n) => [n.id, `${n.kind}:${n.label}${n.sub ? `/${n.sub}` : ''}`]))).toEqual({
      visitors: 'visitors:Visitors',
      'web:shop.test': 'web:shop.test',
      'web:docs.shop.test': 'web:docs.shop.test',
      callers: 'callers:Other callers/API clients, jobs, apps',
      'svc:gateway': 'service:gateway',
      'svc:catalog': 'service:catalog',
      'svc:cart': 'service:cart',
      'svc:postgres': 'service:postgres',
      'db:postgresql:shop': 'database:PostgreSQL/shop',
      'mq:kafka:orders': 'queue:Kafka/orders',
      'ext:api.stripe.com': 'external:api.stripe.com',
    });
    expect(res.nodes.find((n) => n.id === 'visitors')?.calls).toBe(3);
    expect(res.backend).toBe(true);
    expect(res.linked).toBe(4);
    expect(res.unlinked).toBe(1);
  });

  it('counts visitor actions per site, errors on their page', () => {
    expect(edge('visitors>web:shop.test')).toMatchObject({ count: 3, errors: 1, avgMs: null });
    expect(triggers('visitors>web:shop.test')).toEqual(['pageview:/=1', 'pageview:/products=1', 'click:Add to cart button=1']);
    expect(edge('visitors>web:shop.test')!.triggers.find((t) => t.key === '/')?.errors).toBe(1);
  });

  it('links every edge of a trace to the action that started it', () => {
    expect(triggers('web:shop.test>svc:gateway')).toEqual(['pageview:/products=3', 'click:Add to cart button=1']);
    expect(triggers('svc:gateway>svc:catalog')).toEqual(['pageview:/products=3']);
    expect(triggers('svc:catalog>db:postgresql:shop')).toEqual(['pageview:/products=3']);
    expect(triggers('svc:cart>ext:api.stripe.com')).toEqual(['click:Add to cart button=1']);
    expect(triggers('callers>svc:gateway')).toEqual(['request:GET /health=1']);
    expect(edge('svc:cart>ext:api.stripe.com')).toMatchObject({ count: 1, errors: 1, avgMs: 20 });
    expect(edge('web:shop.test>svc:gateway')).toMatchObject({ count: 4, errors: 1 });
    expect(edge('svc:catalog>db:postgresql:shop')?.operations).toEqual([{ name: 'SELECT', count: 3 }]);
    expect(edge('svc:cart>mq:kafka:orders')?.count).toBe(1);
    expect(res.edges.find((e) => e.source === 'svc:postgres')).toBeUndefined();
    expect(edge('svc:cart>svc:postgres')?.count).toBe(1);
  });

  it('puts traffic in time buckets', () => {
    const e = edge('web:shop.test>svc:gateway')!;
    expect(e.series).toHaveLength(res.buckets);
    expect(e.series.reduce((a, b) => a + b, 0)).toBe(4);
    const b = Math.floor((now - 1800_000 - Date.parse(res.from)) / res.bucketMs);
    expect(e.series[b]).toBeGreaterThan(0);
  });

  it('says whether the backend ever sent spans', async () => {
    const empty = await topology(randomUUID(), range);
    expect(empty).toMatchObject({ backend: false, backendEver: false, edges: [], nodes: [] });
  });
});
