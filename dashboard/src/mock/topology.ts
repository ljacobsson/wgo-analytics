import {
  TOPOLOGY_TRIGGERS, type TopologyEdge, type TopologyHiddenNode, type TopologyGroupInput, type TopologyGroupsResponse, type TopologyGroupType, type TopologyNode,
  type TopologyResponse, type TopologyTrigger, type TopologyTriggerType,
} from '../api/contract';
import { rate, rnd } from './rng';

/**
 * Mock of GET /topology: the demo shop's visitors, site, services, data stores and external APIs, with each
 * visitor action (and each non-visitor caller) sending traffic down a fixed path. A payment provider incident partway
 * through the range lights up the Stripe edge in red. Buckets mirror backend/src/lib/topology.ts.
 */

const WIDTHS = [10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000);
function bucketsFor(from: number, to: number) {
  const span = Math.max(1, to - from);
  const bucketMs = WIDTHS.find((w) => span / w <= 60) ?? Math.ceil(span / 60 / 86_400_000) * 86_400_000;
  return { bucketMs, buckets: Math.max(1, Math.ceil(span / bucketMs)) };
}

const SHOP = 'web:shop.acme.dev', DOCS = 'web:docs.acme.dev';
const GW = 'svc:api-gateway', AUTH = 'svc:auth-service', CAT = 'svc:catalog-service', CART = 'svc:cart-service', PAY = 'svc:payment-service', NOTE = 'svc:notification-service';
const STRIPE = 'ext:api.stripe.com', SENDGRID = 'ext:api.sendgrid.com';

/**
 * Dependencies as the backend sees them: a kind (backend/src/lib/topology.ts DEP_TYPE) and the attributes their
 * spans carry, each value with its share of the calls. A hop can narrow an attribute (which bucket it writes to).
 */
type Values = Array<[string, number]>;
interface Dep { type: string; attrs: Record<string, Values> }
const DEPS: Record<string, Dep> = {
  pg: { type: 'db:postgresql', attrs: { 'db.namespace': [['shop', 1]], 'server.address': [['pg-primary.internal', 0.72], ['pg-replica-1.internal', 0.28]], 'db.collection.name': [['products', 0.42], ['orders', 0.18], ['carts', 0.24], ['users', 0.16]], 'server.port': [['5432', 1]] } },
  redis: { type: 'db:redis', attrs: { 'db.namespace': [['0', 1]], 'server.address': [['cache-1.internal', 0.5], ['cache-2.internal', 0.5]] } },
  es: { type: 'db:elasticsearch', attrs: { 'db.namespace': [['products', 1]], 'server.address': [['search.internal', 1]] } },
  kafka: { type: 'mq:kafka', attrs: { 'messaging.destination.name': [['orders', 1]], 'messaging.kafka.destination.partition': [['0', 0.34], ['1', 0.33], ['2', 0.33]] } },
  s3: { type: 'rpc:aws-api:S3', attrs: { 'aws.s3.bucket': [['acme-product-images', 1]], 'rpc.method': [['GetObject', 1]], 'aws.region': [['eu-west-1', 1]], 'server.address': [['s3.eu-west-1.amazonaws.com', 1]] } },
  ddb: { type: 'db:aws.dynamodb', attrs: { 'aws.dynamodb.table_names': [['sessions', 1]], 'rpc.method': [['GetItem', 1]], 'aws.region': [['eu-west-1', 1]] } },
};
const dep = (key: keyof typeof DEPS, attrs: Record<string, Values> = {}) => `dep:${key}:${JSON.stringify(attrs)}`;
const PG = dep('pg'), REDIS = dep('redis'), ES = dep('es'), KAFKA = dep('kafka');
const S3_IMAGES = dep('s3'), S3_INVOICES = dep('s3', { 'aws.s3.bucket': [['acme-invoices', 1]], 'rpc.method': [['PutObject', 1]] });
const S3_EXPORTS = dep('s3', { 'aws.s3.bucket': [['acme-exports', 1]], 'rpc.method': [['PutObject', 1]] });
const DDB_SESSIONS = dep('ddb'), DDB_CARTS = dep('ddb', { 'aws.dynamodb.table_names': [['carts', 1]], 'rpc.method': [['UpdateItem', 1]] });
/** What splits a kind without a choice, as on the backend. */
const DEFAULT_ATTR = (type: string) => (type.startsWith('db:') ? 'db.namespace' : type.startsWith('mq:') ? 'messaging.destination.name' : null);

/** A hop: from → to, calls per trigger, operation, mean ms, error rate (`incident`: the Stripe outage). */
type Hop = [string, string, number, string, number, number, boolean?];
interface Flow { type: TopologyTriggerType; key: string; label: string; page: string | null; host: string; w: number; hops: Hop[] }

/** A signed-in read through the gateway: the token check, then `svc`. */
const read = (svc: string, op: string, extra: Hop[] = []): Hop[] => [
  [GW, AUTH, 1, 'verify_token', 6, 0.001], [AUTH, REDIS, 1, 'GET', 0.8, 0], [GW, svc, 1, op, 40, 0.003], ...extra,
];
const FLOWS: Flow[] = [
  { type: 'pageview', key: '/', label: '/', page: null, host: SHOP, w: 30, hops: [[SHOP, GW, 2, 'GET /api/featured', 64, 0.002], ...read(CAT, 'list_featured', [[CAT, PG, 1, 'SELECT', 7, 0], [CAT, REDIS, 2, 'GET', 0.9, 0]])] },
  { type: 'pageview', key: '/products', label: '/products', page: null, host: SHOP, w: 16, hops: [[SHOP, GW, 1, 'GET /api/products', 92, 0.004], ...read(CAT, 'list_products', [[CAT, PG, 2, 'SELECT', 11, 0.001]])] },
  { type: 'pageview', key: '/products/aurora-lamp', label: '/products/aurora-lamp', page: null, host: SHOP, w: 9, hops: [[SHOP, GW, 2, 'GET /api/products/:id', 48, 0.002], ...read(CAT, 'get_product', [[CAT, PG, 1, 'SELECT', 4, 0], [CAT, ES, 1, 'search', 22, 0.002], [CAT, S3_IMAGES, 3, 'GetObject', 18, 0.001]])] },
  { type: 'click', key: 'button.add-to-cart', label: 'Add to cart', page: '/products/aurora-lamp', host: SHOP, w: 18, hops: [[SHOP, GW, 1, 'POST /api/cart', 58, 0.004], ...read(CART, 'add_item', [[CART, REDIS, 2, 'HSET', 1.1, 0], [CART, PG, 1, 'INSERT', 6, 0.001], [CART, DDB_CARTS, 1, 'UpdateItem', 7, 0.001]])] },
  { type: 'pageview', key: '/cart', label: '/cart', page: null, host: SHOP, w: 8, hops: [[SHOP, GW, 1, 'GET /api/cart', 36, 0.002], ...read(CART, 'get_cart', [[CART, REDIS, 1, 'HGETALL', 0.9, 0]])] },
  { type: 'click', key: '#checkout-btn', label: 'Checkout', page: '/cart', host: SHOP, w: 10, hops: [
    [SHOP, GW, 1, 'POST /api/checkout', 610, 0.02, true], [GW, AUTH, 1, 'verify_token', 6, 0.001], [AUTH, REDIS, 1, 'GET', 0.8, 0],
    [GW, CART, 1, 'lock_cart', 24, 0.002], [CART, PG, 2, 'UPDATE', 9, 0.001],
    [GW, PAY, 1, 'charge_card', 470, 0.02, true], [PAY, STRIPE, 1, 'POST /v1/charges', 420, 0.03, true], [PAY, PG, 1, 'INSERT', 7, 0.001],
    [PAY, S3_INVOICES, 1, 'PutObject', 46, 0.002],
    [PAY, KAFKA, 1, 'publish', 3, 0], [PAY, NOTE, 1, 'orders process', 120, 0.004], [NOTE, SENDGRID, 1, 'POST /v3/mail/send', 95, 0.006],
  ] },
  { type: 'click', key: '#signup-cta', label: 'Start free trial', page: '/', host: SHOP, w: 6, hops: [
    [SHOP, GW, 1, 'POST /api/signup', 180, 0.006], [GW, AUTH, 1, 'create_user', 140, 0.005], [AUTH, PG, 2, 'INSERT', 8, 0.001],
    [AUTH, NOTE, 1, 'send_welcome', 90, 0.004], [NOTE, SENDGRID, 1, 'POST /v3/mail/send', 95, 0.006],
  ] },
  { type: 'pageview', key: '/login', label: '/login', page: null, host: SHOP, w: 5, hops: [[SHOP, GW, 1, 'POST /api/login', 120, 0.01], [GW, AUTH, 1, 'login', 96, 0.01], [AUTH, PG, 1, 'SELECT', 5, 0], [AUTH, REDIS, 1, 'SET', 1, 0], [AUTH, DDB_SESSIONS, 1, 'PutItem', 6, 0]] },
  { type: 'click', key: 'input.search', label: 'Search', page: '/products', host: SHOP, w: 7, hops: [[SHOP, GW, 3, 'GET /api/search', 140, 0.004], ...read(CAT, 'search_products', [[CAT, ES, 1, 'search', 64, 0.003]])] },
  // nothing on the website starts these
  { type: 'request', key: 'GET /healthz', label: 'GET /healthz', page: null, host: 'callers', w: 6, hops: [['callers', GW, 1, 'GET /healthz', 2, 0]] },
  { type: 'request', key: 'POST /webhooks/stripe', label: 'POST /webhooks/stripe', page: null, host: 'callers', w: 2, hops: [['callers', PAY, 1, 'POST /webhooks/stripe', 34, 0.004], [PAY, PG, 1, 'UPDATE', 6, 0]] },
  { type: 'request', key: 'sync-inventory', label: 'sync-inventory', page: null, host: 'callers', w: 0.6, hops: [['callers', CAT, 1, 'sync-inventory', 2400, 0.01], [CAT, PG, 40, 'UPSERT', 12, 0.001], [CAT, S3_EXPORTS, 2, 'PutObject', 210, 0.004]] },
];
/** Visitor actions on the sites that send nothing to the backend (in-page clicks, the docs). */
const QUIET: Array<{ type: TopologyTriggerType; key: string; label: string; page: string | null; host: string; w: number }> = [
  { type: 'click', key: 'nav a[href="/pricing"]', label: 'Pricing', page: '/', host: SHOP, w: 14 },
  { type: 'pageview', key: '/pricing', label: '/pricing', page: null, host: SHOP, w: 14 },
  { type: 'click', key: '#theme-toggle', label: 'Toggle theme', page: '/', host: SHOP, w: 3 },
  { type: 'pageview', key: '/docs/getting-started', label: '/docs/getting-started', page: null, host: DOCS, w: 6 },
  { type: 'click', key: 'a.docs-link', label: 'Read the docs', page: '/docs/getting-started', host: DOCS, w: 4 },
  { type: 'pageview', key: '/docs/opentelemetry', label: '/docs/opentelemetry', page: null, host: DOCS, w: 2.5 },
];

const SYSTEMS: Record<string, string> = { postgresql: 'PostgreSQL', redis: 'Redis', elasticsearch: 'Elasticsearch', 'aws.dynamodb': 'DynamoDB', kafka: 'Kafka' };
function describeType(type: string): Pick<TopologyGroupType, 'kind' | 'label' | 'sub'> {
  const [k, sys = '', ...svc] = type.split(':');
  if (k === 'db') return { kind: 'database', label: SYSTEMS[sys] ?? sys, sub: null };
  if (k === 'mq') return { kind: 'queue', label: SYSTEMS[sys] ?? sys, sub: null };
  return { kind: 'external', label: svc.join(':') || sys, sub: svc.length ? sys : null };
}

function describe(id: string, rules: Map<string, string>): Omit<TopologyNode, 'id' | 'calls' | 'errors'> {
  if (id === 'visitors') return { kind: 'visitors', label: 'Visitors', sub: null, depType: null };
  if (id === 'callers') return { kind: 'callers', label: 'Other callers', sub: 'API clients, jobs, apps', depType: null };
  const [k, a = ''] = id.split(':');
  if (k === 'web') return { kind: 'web', label: a, sub: null, depType: null };
  if (k === 'svc') return { kind: 'service', label: a, sub: null, depType: null };
  if (k === 'ext') return { kind: 'external', label: a, sub: null, depType: null };
  const [type, value] = id.split('#');
  const t = describeType(type);
  if (value == null) return { ...t, depType: type };
  if (value === '(none)') return { ...t, sub: `No ${rules.get(type) ?? 'value'}`, depType: type };
  if (value === '(other)') return { ...t, sub: 'Everything else', depType: type };
  return { kind: t.kind, label: /^\d+$/.test(value) ? `${t.label} ${value}` : value, sub: t.label, depType: type };
}

/** The nodes a hop to a dependency lands on, with their share of its calls, under the project's choices. */
function resolveDep(target: string, rules: Map<string, string>): Array<[string, number]> {
  const [, key, json] = target.match(/^dep:([^:]+):(.*)$/)!;
  const d = DEPS[key], attrs = { ...d.attrs, ...(JSON.parse(json) as Record<string, Values>) };
  const attr = rules.get(d.type) ?? DEFAULT_ATTR(d.type);
  if (!attr) return [[d.type, 1]];
  const values = attrs[attr];
  if (!values) return [[`${d.type}#${rules.has(d.type) ? '(none)' : ''}`.replace(/#$/, ''), 1]];
  return values.map(([v, w]) => [`${d.type}#${v}`, w]);
}

const RULES_KEY = (pid: string) => `wgo.mock.topologyGroups.${pid}`;
interface MockRule { attribute: string; updatedBy: string; updatedAt: string }
function loadRules(pid: string): Record<string, MockRule> {
  try { return JSON.parse(localStorage.getItem(RULES_KEY(pid)) ?? '{}'); } catch { return {}; }
}
const ruleMap = (pid: string) => new Map(Object.entries(loadRules(pid)).map(([t, r]) => [t, r.attribute]));

/** Mock of GET/PUT /topology-groups: the kinds in the demo with the attributes their spans carry. */
export function topologyGroups(pid: string, from: number, to: number, method: string, body: unknown, email: string): TopologyGroupsResponse {
  if (method === 'PUT') {
    const b = (body ?? {}) as TopologyGroupInput;
    const rules = loadRules(pid);
    if (b.attribute) rules[b.type] = { attribute: b.attribute, updatedBy: email, updatedAt: new Date().toISOString() };
    else delete rules[b.type];
    localStorage.setItem(RULES_KEY(pid), JSON.stringify(rules));
  }
  const rules = loadRules(pid);
  const calls = new Map<string, number>();
  for (const n of topology(from, to, Date.now(), pid).nodes) if (n.depType) calls.set(n.depType, (calls.get(n.depType) ?? 0) + n.calls);
  const types = new Map<string, TopologyGroupType>();
  for (const d of Object.values(DEPS)) {
    const spans = calls.get(d.type) ?? 0;
    // every hop's own values count too (S3's buckets are spread over the hops)
    const values = new Map<string, Set<string>>();
    for (const h of FLOWS.flatMap((f) => f.hops)) {
      if (!h[1].startsWith('dep:')) continue;
      const [, key, json] = h[1].match(/^dep:([^:]+):(.*)$/)!;
      if (DEPS[key].type !== d.type) continue;
      for (const [a, vs] of Object.entries({ ...d.attrs, ...JSON.parse(json) as Record<string, Values> })) for (const [v] of vs) (values.get(a) ?? values.set(a, new Set()).get(a)!).add(v);
    }
    const r = rules[d.type];
    types.set(d.type, {
      type: d.type, ...describeType(d.type), spans, attribute: r?.attribute ?? null, defaultAttribute: DEFAULT_ATTR(d.type), updatedBy: r?.updatedBy ?? null, updatedAt: r?.updatedAt ?? null,
      attributes: [...values].map(([key, v]) => ({ key, spans, values: v.size }))
        .sort((a, b) => Number(b.values >= 2) - Number(a.values >= 2) || a.values - b.values || a.key.localeCompare(b.key)),
    });
  }
  return { types: [...types.values()].filter((t) => t.spans || t.attribute).sort((a, b) => b.spans - a.spans) };
}

const HIDDEN_KEY = (pid: string) => `wgo.mock.topologyHidden.${pid}`;
type MockHidden = Record<string, { by: string; at: string }>;
function loadHidden(pid: string): MockHidden {
  try { return JSON.parse(localStorage.getItem(HIDDEN_KEY(pid)) ?? '{}'); } catch { return {}; }
}
/** Mock of PUT /topology-hidden. */
export function setHidden(pid: string, id: string, hidden: boolean, email: string) {
  const all = loadHidden(pid);
  if (hidden) all[id] = { by: email, at: new Date().toISOString() }; else delete all[id];
  localStorage.setItem(HIDDEN_KEY(pid), JSON.stringify(all));
}

/**
 * Hidden nodes off the map, as backend/src/lib/topology.ts hideNodes() does. The demo's traffic never stops, so here a
 * hidden node counts as removed from the code: it isn't discovered again until it's shown again by hand.
 */
function hideNodes(t: TopologyResponse, pid: string): TopologyResponse {
  const hidden = loadHidden(pid);
  const off = new Set(t.nodes.filter((n) => hidden[n.id] && n.kind !== 'visitors').map((n) => n.id));
  if (!off.size) return t;
  const gone = (e: TopologyEdge) => off.has(e.source) || off.has(e.target);
  const edges = t.edges.filter((e) => !gone(e));
  const linked = new Set(edges.flatMap((e) => [e.source, e.target]));
  const lost = new Map<string, number>();
  for (const e of t.edges) if (gone(e) && !off.has(e.target)) lost.set(e.target, (lost.get(e.target) ?? 0) + e.count);
  const out: TopologyHiddenNode[] = t.nodes.filter((n) => off.has(n.id)).map((n) => ({ id: n.id, kind: n.kind, label: n.label, sub: n.sub, hiddenBy: hidden[n.id].by, hiddenAt: hidden[n.id].at }));
  return {
    ...t, edges, backend: edges.some((e) => e.source !== 'visitors'), hidden: out,
    nodes: t.nodes.filter((n) => linked.has(n.id)).map((n) => (lost.has(n.id) && n.kind !== 'visitors' ? { ...n, calls: Math.max(0, n.calls - lost.get(n.id)!) } : n)),
  };
}

const noBackend = () => /[?&]nobackend=1\b/.test(location.hash);

export function topology(from: number, to: number, now = Date.now(), pid = ''): TopologyResponse {
  const { bucketMs, buckets } = bucketsFor(from, to);
  const rules = ruleMap(pid);
  const span = to - from;
  // the Stripe incident: a stretch around 62–72% of the range
  const incident = (t: number) => { const x = (t - from) / span; return x > 0.62 && x < 0.72 ? 1 : 0; };
  // a marketing email at ~35% of the range: a burst of visitors
  const burst = (t: number) => { const x = (t - from) / span; return 1 + 1.6 * Math.exp(-(((x - 0.35) / 0.035) ** 2)); };
  const perBucket = Array.from({ length: buckets }, (_, b) => {
    const t = from + b * bucketMs;
    if (t > now) return 0;
    const len = Math.min(bucketMs, Math.max(0, Math.min(to, now) - t));
    return rate(t) * 9 * burst(t) * (len / 1000);
  });
  const totalW = [...FLOWS, ...QUIET].filter((f) => f.host !== 'callers').reduce((a, f) => a + f.w, 0);
  const seed = Math.floor(from / bucketMs);

  const edges = new Map<string, TopologyEdge & { ms: number }>();
  const edge = (a: string, d: string) => {
    const id = `${a}>${d}`;
    let e = edges.get(id);
    if (!e) edges.set(id, (e = { id, source: a, target: d, count: 0, errors: 0, avgMs: null, series: new Array(buckets).fill(0), errorSeries: new Array(buckets).fill(0), triggers: [], otherTriggers: 0, operations: [], ms: 0 }));
    return e;
  };
  const trig = (e: TopologyEdge, f: { type: TopologyTriggerType; key: string; label: string; page: string | null }) => {
    let t = e.triggers.find((x) => x.type === f.type && x.key === f.key);
    if (!t) e.triggers.push((t = { type: f.type, key: f.key, label: f.label, page: f.page, count: 0, errors: 0, series: new Array(buckets).fill(0) }));
    return t;
  };
  const sessions = { n: 0 };

  const add = (f: Flow | (typeof QUIET)[number], hops: Hop[], fi: number) => {
    const callers = f.host === 'callers';
    for (let b = 0; b < buckets; b++) {
      if (!perBucket[b] && !callers) continue;
      const t = from + b * bucketMs;
      if (t > now) continue;
      const len = Math.min(bucketMs, Math.max(0, Math.min(to, now) - t)) / 1000;
      const base = callers ? f.w * 0.05 * len : (perBucket[b] * f.w) / totalW;
      const n = Math.round(base * (0.75 + 0.5 * rnd(seed + b, fi, 7)));
      if (!n) continue;
      if (!callers) {
        const e = edge('visitors', f.host), tr = trig(e, f);
        e.count += n; e.series[b] += n; tr.count += n; tr.series[b] += n;
        const js = f.key === '/cart' ? Math.round(n * 0.05) : 0; // the cart's TypeError
        e.errors += js; e.errorSeries[b] += js; tr.errors += js;
        if (f.type === 'pageview') sessions.n += n * 0.42;
      }
      for (const [a, target, mult, op, ms, er, inc] of hops) {
        if (noBackend() && a !== 'visitors') continue;
        const total = Math.round(n * mult);
        const totalErr = Math.round(total * (er + (inc ? incident(t) * 0.38 : 0)) * (0.6 + 0.8 * rnd(seed + b, fi, 11)));
        for (const [d, share] of target.startsWith('dep:') ? resolveDep(target, rules) : [[target, 1] as [string, number]]) {
          const e = edge(a, d), tr = trig(e, f);
          const c = Math.round(total * share), err = Math.round(totalErr * share);
          if (!c) continue;
          e.count += c; e.series[b] += c; e.errors += err; e.errorSeries[b] += err; e.ms += c * ms * (inc && incident(t) ? 4 : 1);
          tr.count += c; tr.series[b] += c; tr.errors += err;
          const o = e.operations.find((x) => x.name === op);
          if (o) o.count += c; else e.operations.push({ name: op, count: c });
        }
      }
    }
  };
  FLOWS.forEach((f, i) => add(f, f.hops, i));
  QUIET.forEach((f, i) => add(f, [], 100 + i));

  const nodes = new Map<string, TopologyNode>();
  const node = (id: string) => { let n = nodes.get(id); if (!n) nodes.set(id, (n = { id, ...describe(id, rules), calls: 0, errors: 0 })); return n; };
  const out: TopologyEdge[] = [];
  for (const e of edges.values()) {
    if (!e.count) continue;
    const { ms, ...edgeOut } = e;
    const sorted = [...e.triggers].sort((a, b) => b.count - a.count);
    const tr: TopologyTrigger[] = sorted.slice(0, TOPOLOGY_TRIGGERS);
    out.push({ ...edgeOut, triggers: tr, otherTriggers: sorted.slice(TOPOLOGY_TRIGGERS).reduce((a, t) => a + t.count, 0), avgMs: e.source === 'visitors' ? null : Math.round((ms / e.count) * 10) / 10, operations: e.operations.sort((a, b) => b.count - a.count).slice(0, 5) });
    node(e.source);
    const t = node(e.target); t.calls += e.count; t.errors += e.errors;
  }
  if (nodes.has('visitors')) node('visitors').calls = Math.round(sessions.n);
  out.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const backend = out.some((e) => e.source !== 'visitors');
  const linked = out.filter((e) => e.source.startsWith('web:')).reduce((a, e) => a + e.count, 0);
  const unlinked = out.filter((e) => e.source === 'callers').reduce((a, e) => a + e.count, 0);
  return hideNodes({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), bucketMs, buckets, nodes: [...nodes.values()], edges: out, backend, backendEver: backend, linked, unlinked, hidden: [] }, pid);
}
