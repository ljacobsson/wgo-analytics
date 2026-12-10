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
  const { topology, topologyGroups, setTopologyGroup, setTopologyHidden } = await import('../src/lib/topology');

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
      // a signed-in visitor of an app whose API is on another origin: its requests carry no trace context
      { id: randomUUID(), t: 'pageview', ts: t0 + 20_000, s: 's4', u: 'u1', url: 'https://app.shop.test/orders', path: '/orders' },
      { id: randomUUID(), t: 'click', ts: t0 + 30_000, s: 's4', u: 'u1', url: 'https://app.shop.test/orders', path: '/orders', d: { sel: 'button.save', text: 'Save', tag: 'button' } },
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
    // nothing on the website started this one: uploads to two S3 buckets and a DynamoDB lookup (AWS SDK spans)
    {
      const tr = hex();
      const g = span(tr, null, 'gateway', 'GET /health', 2, t0 + 7000);
      const s3 = (bucket: string | null, at: number) =>
        span(tr, g, 'gateway', 'S3.PutObject', 3, at, { 'rpc.system': 'aws-api', 'rpc.service': 'S3', 'rpc.method': 'PutObject', ...(bucket ? { 'aws.s3.bucket': bucket } : {}) });
      s3('invoices', t0 + 7001); s3('invoices', t0 + 7002); s3('avatars', t0 + 7003); s3(null, t0 + 7004);
      span(tr, g, 'gateway', 'DynamoDB.GetItem', 3, t0 + 7005, { 'rpc.system': 'aws-api', 'rpc.service': 'DynamoDB', 'db.system': 'dynamodb', 'aws.dynamodb.table_names': ['users'] });
      // SQL Server from a newer instrumentation (the stable conventions: db.system.name) and an older one (db.system)
      span(tr, g, 'gateway', 'SELECT invoices', 3, t0 + 7006, { 'db.system.name': 'microsoft.sql_server', 'db.namespace': 'billing', 'server.address': 'sql.internal', 'db.operation.name': 'SELECT' });
      span(tr, g, 'gateway', 'SELECT invoices', 3, t0 + 7007, { 'db.system': 'mssql', 'db.name': 'billing', 'net.peer.name': 'sql.internal', 'db.operation': 'SELECT' });
    }
    // the app's API, matched by the user its entry span served: the page it loaded, then the click just before
    span(hex(), null, 'api', 'GET /orders', 2, t0 + 20_300, { 'enduser.id': 'u1' });
    span(hex(), null, 'api', 'GET /orders', 2, t0 + 25_000, { 'user.id': 'u1' });
    span(hex(), null, 'api', 'POST /orders', 2, t0 + 30_400, { 'enduser.id': 'u1' });
    // before the user's first pageview, and a user never seen on a site: other callers
    span(hex(), null, 'api', 'GET /orders', 2, t0 + 15_000, { 'enduser.id': 'u1' });
    span(hex(), null, 'api', 'GET /orders', 2, t0 + 20_300, { 'enduser.id': 'u2' });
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
      'web:app.shop.test': 'web:app.shop.test',
      callers: 'callers:Other callers/API clients, jobs, apps',
      'svc:gateway': 'service:gateway',
      'svc:catalog': 'service:catalog',
      'svc:cart': 'service:cart',
      'svc:postgres': 'service:postgres',
      'svc:api': 'service:api',
      'db:postgresql#shop': 'database:shop/PostgreSQL',
      'mq:kafka#orders': 'queue:orders/Kafka',
      'ext:api.stripe.com': 'external:api.stripe.com',
      'rpc:aws-api:S3': 'external:S3/aws-api',
      'db:aws.dynamodb': 'database:DynamoDB',
      'db:microsoft.sql_server#billing': 'database:billing/SQL Server',
    });
    expect(res.nodes.find((n) => n.id === 'db:microsoft.sql_server#billing')?.calls).toBe(2);
    expect(res.nodes.find((n) => n.id === 'rpc:aws-api:S3')).toMatchObject({ depType: 'rpc:aws-api:S3', calls: 4 });
    expect(res.nodes.find((n) => n.id === 'visitors')?.calls).toBe(4);
    expect(res.backend).toBe(true);
    expect(res.linked).toBe(7);
    expect(res.unlinked).toBe(3);
  });

  it('counts visitor actions per site, errors on their page', () => {
    expect(edge('visitors>web:shop.test')).toMatchObject({ count: 3, errors: 1, avgMs: null });
    expect(triggers('visitors>web:shop.test')).toEqual(['pageview:/=1', 'pageview:/products=1', 'click:Add to cart button=1']);
    expect(edge('visitors>web:shop.test')!.triggers.find((t) => t.key === '/')?.errors).toBe(1);
  });

  it('links every edge of a trace to the action that started it', () => {
    expect(triggers('web:shop.test>svc:gateway')).toEqual(['pageview:/products=3', 'click:Add to cart button=1']);
    expect(triggers('svc:gateway>svc:catalog')).toEqual(['pageview:/products=3']);
    expect(triggers('svc:catalog>db:postgresql#shop')).toEqual(['pageview:/products=3']);
    expect(triggers('svc:cart>ext:api.stripe.com')).toEqual(['click:Add to cart button=1']);
    expect(triggers('callers>svc:gateway')).toEqual(['request:GET /health=1']);
    expect(edge('svc:cart>ext:api.stripe.com')).toMatchObject({ count: 1, errors: 1, avgMs: 20 });
    expect(edge('web:shop.test>svc:gateway')).toMatchObject({ count: 4, errors: 1 });
    expect(edge('svc:catalog>db:postgresql#shop')?.operations).toEqual([{ name: 'SELECT', count: 3 }]);
    expect(edge('svc:cart>mq:kafka#orders')?.count).toBe(1);
    expect(res.edges.find((e) => e.source === 'svc:postgres')).toBeUndefined();
    expect(edge('svc:cart>svc:postgres')?.count).toBe(1);
  });

  it('links a trace without trace context to what the same signed-in visitor last did', () => {
    expect(triggers('web:app.shop.test>svc:api')).toEqual(['pageview:/orders=2', 'click:Save=1']);
    expect(triggers('callers>svc:api')).toEqual(['request:GET /orders=2']);
  });

  it('puts traffic in time buckets', () => {
    const e = edge('web:shop.test>svc:gateway')!;
    expect(e.series).toHaveLength(res.buckets);
    expect(e.series.reduce((a, b) => a + b, 0)).toBe(4);
    const b = Math.floor((now - 1800_000 - Date.parse(res.from)) / res.bucketMs);
    expect(e.series[b]).toBeGreaterThan(0);
  });

  it('lists the kinds of dependency with the attributes that could split them', async () => {
    const g = await topologyGroups(pid, range);
    expect(g.types.map((t) => `${t.type}=${t.spans}`)).toEqual(['db:postgresql=4', 'rpc:aws-api:S3=4', 'db:microsoft.sql_server=2', 'db:aws.dynamodb=1', 'mq:kafka=1']);
    const s3 = g.types.find((t) => t.type === 'rpc:aws-api:S3')!;
    expect(s3).toMatchObject({ kind: 'external', label: 'S3', sub: 'aws-api', attribute: null, defaultAttribute: null });
    // the bucket splits well (2 values, on most calls); the method has one value; the kind's own keys aren't offered
    expect(s3.attributes.map((a) => `${a.key}:${a.spans}/${a.values}`)).toEqual(['aws.s3.bucket:3/2', 'rpc.method:4/1']);
    expect(g.types.find((t) => t.type === 'db:postgresql')).toMatchObject({ label: 'PostgreSQL', defaultAttribute: 'db.namespace' });
    // neither name of the system attribute is offered
    const mssql = g.types.find((t) => t.type === 'db:microsoft.sql_server')!;
    expect(mssql.label).toBe('SQL Server');
    expect(mssql.attributes.map((a) => a.key)).not.toContain('db.system.name');
    expect(mssql.attributes.map((a) => a.key)).not.toContain('db.system');
  });

  it('splits a kind into a node per value of the chosen attribute, and back', async () => {
    let g = await setTopologyGroup(pid, 'me@x.test', { type: 'rpc:aws-api:S3', attribute: 'aws.s3.bucket' }, range);
    expect(g.types.find((t) => t.type === 'rpc:aws-api:S3')).toMatchObject({ attribute: 'aws.s3.bucket', updatedBy: 'me@x.test' });
    // an array attribute counts by its first element; a choice saved under the legacy name ('db:dynamodb') still applies
    await query(`INSERT INTO topology_groups (project_id, dep_type, attribute, updated_by, updated_at) VALUES ($1, 'db:dynamodb', 'aws.dynamodb.table_names', 'x', now())`, [pid]);
    // a database split by host instead of name
    await setTopologyGroup(pid, 'me@x.test', { type: 'db:postgresql', attribute: 'db.operation' }, range);
    const split = await topology(pid, range);
    const deps = Object.fromEntries(split.nodes.filter((n) => n.depType).map((n) => [n.id, `${n.label}/${n.sub}=${n.calls}`]));
    expect(deps).toEqual({
      'rpc:aws-api:S3#invoices': 'invoices/S3=2',
      'rpc:aws-api:S3#avatars': 'avatars/S3=1',
      'rpc:aws-api:S3#(none)': 'S3/No aws.s3.bucket=1',
      'db:aws.dynamodb#users': 'users/DynamoDB=1',
      'db:postgresql#SELECT': 'SELECT/PostgreSQL=3',
      'db:microsoft.sql_server#billing': 'billing/SQL Server=2',
      'mq:kafka#orders': 'orders/Kafka=1',
    });
    expect(split.edges.find((e) => e.id === 'svc:gateway>rpc:aws-api:S3#invoices')?.operations).toEqual([{ name: 'PutObject', count: 2 }]);

    expect((await topologyGroups(pid, range)).types.find((t) => t.type === 'db:aws.dynamodb')?.attribute).toBe('aws.dynamodb.table_names');
    // saving under the current name replaces the legacy row
    g = await setTopologyGroup(pid, 'me@x.test', { type: 'db:aws.dynamodb', attribute: 'rpc.method' }, range);
    expect(g.types.find((t) => t.type === 'db:aws.dynamodb')).toMatchObject({ attribute: 'rpc.method', updatedBy: 'me@x.test' });
    expect(await query(`SELECT dep_type FROM topology_groups WHERE project_id = $1 AND dep_type LIKE '%dynamodb'`, [pid])).toEqual([{ dep_type: 'db:aws.dynamodb' }]);

    g = await setTopologyGroup(pid, 'me@x.test', { type: 'rpc:aws-api:S3', attribute: null }, range);
    expect(g.types.find((t) => t.type === 'rpc:aws-api:S3')?.attribute).toBeNull();
    expect((await topology(pid, range)).nodes.some((n) => n.id === 'rpc:aws-api:S3')).toBe(true);
  });

  it('rejects malformed choices', async () => {
    await expect(setTopologyGroup(pid, 'x', { type: 'S3', attribute: 'a' }, range)).rejects.toThrow(/type must be/);
    await expect(setTopologyGroup(pid, 'x', { type: 'db:postgresql', attribute: ' ' }, range)).rejects.toThrow(/attribute must be/);
  });

  it('hides a node until it has traffic after the hiding', async () => {
    const ids = (t: TopologyResponse) => t.nodes.map((n) => n.id);
    await setTopologyHidden(pid, 'me@x.test', { id: 'svc:cart', hidden: true });
    let t = await topology(pid, range);
    // its lines go, and what only it called: Stripe, Kafka and the database reported as a service
    expect(ids(t)).not.toContain('svc:cart');
    expect(ids(t).filter((id) => /stripe|kafka|postgres$/.test(id))).toEqual([]);
    expect(t.edges.some((e) => e.source === 'svc:cart' || e.target === 'svc:cart')).toBe(false);
    expect(t.hidden).toMatchObject([{ id: 'svc:cart', kind: 'service', label: 'cart', hiddenBy: 'me@x.test' }]);
    // hidden before its traffic: discovered again
    await query(`UPDATE topology_hidden SET hidden_at = now() - interval '2 hours' WHERE project_id = $1`, [pid]);
    t = await topology(pid, range);
    expect(ids(t)).toContain('svc:cart');
    expect(t.hidden).toEqual([]);
    // hiding again starts over; showing it removes the row
    await setTopologyHidden(pid, 'me@x.test', { id: 'svc:cart', hidden: true });
    expect(ids(await topology(pid, range))).not.toContain('svc:cart');
    await setTopologyHidden(pid, 'me@x.test', { id: 'svc:cart', hidden: false });
    expect(ids(await topology(pid, range))).toContain('svc:cart');
    expect(await query('SELECT * FROM topology_hidden WHERE project_id = $1', [pid])).toEqual([]);
    await expect(setTopologyHidden(pid, 'x', { id: 'visitors', hidden: true })).rejects.toThrow(/Visitors/);
    await expect(setTopologyHidden(pid, 'x', { id: 'svc:cart' })).rejects.toThrow(/hidden must be/);
  });

  it('says whether the backend ever sent spans', async () => {
    const empty = await topology(randomUUID(), range);
    expect(empty).toMatchObject({ backend: false, backendEver: false, edges: [], nodes: [] });
  });
});
