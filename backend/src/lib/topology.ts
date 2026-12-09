import {
  TOPOLOGY_TRIGGERS, type TopologyEdge, type TopologyNode, type TopologyNodeKind, type TopologyResponse, type TopologyTrigger, type TopologyTriggerType,
} from '../contract';
import { parseRange } from './analytics';
import { aliasMap } from './clickAliases';
import { filtersFrom } from './filters';
import { projectRetention } from './retention';
import { rawQuery } from './store/duck';

/**
 * The monitored system as a graph, from what's already stored:
 * - visitors → website (one node per host): pageviews and clicks,
 * - website → service: a trace's entry span, when the trace id starts with the id of the pageview or click that
 *   caused the request (the web SDK builds it so, see sdk/src/client.ts traceparent); "other callers" otherwise,
 * - service → service: a span whose parent span is in another service,
 * - service → database / queue / external API: client and producer spans without children, named by their
 *   db.*, messaging.*, peer.service or server.address attributes.
 * Every span edge is attributed to its trace's trigger, so a database edge says which clicks sent its queries.
 */

const DAY_MS = 86_400_000;
/** How far back a span's trigger may lie: a request from a page that was opened this long ago still links to it. */
export const TRIGGER_LOOKBACK_MS = 30 * 60_000;
/** Website nodes; further hosts are merged into one. */
const HOSTS = 4;
const OPERATIONS = 5;
const TARGET_BUCKETS = 60;
const WIDTHS = [10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000);

/** A bucket width giving at most about TARGET_BUCKETS buckets over the range. */
export function topologyBuckets(fromMs: number, toMs: number): { bucketMs: number; buckets: number } {
  const span = Math.max(1, toMs - fromMs);
  const bucketMs = WIDTHS.find((w) => span / w <= TARGET_BUCKETS) ?? Math.ceil(span / TARGET_BUCKETS / DAY_MS) * DAY_MS;
  return { bucketMs, buckets: Math.max(1, Math.ceil(span / bucketMs)) };
}

/**
 * Rows of both statements:
 * - v: n = sessions on the website(s)
 * - h: host a; n = sessions
 * - w: visitors → host a, trigger (tt, tk) or NULL for the rest, bucket b; n = pageviews/clicks, e = JavaScript errors
 * - c: click selector tk; a = its most common name or text, p = the page it's most clicked on
 * - b: span edge a → d, bucket b; n = calls, e = errors, ms = total duration
 * - o: span edge a → d, operation tk; n = calls (top OPERATIONS per edge)
 * - t: span edge a → d, trigger (tt, tk) or NULL for the rest, bucket b; n = calls, e = errors
 * - l: n = traces a pageview or click started, e = traces nothing on the website started
 */
export interface TopologyRow {
  kind: 'v' | 'h' | 'w' | 'c' | 'b' | 'o' | 't' | 'l';
  a: string | null; d: string | null; tt: string | null; tk: string | null; p: string | null;
  b: number | null; n: number; e: number | null; ms: number | null;
}

const jp = (k: string) => `json_extract_string(s.attributes, '$."${k}"')`;
const host = (col: string) => `nullif(regexp_extract(${col}, '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#:]+)', 1), '')`;
const bucketSql = (col: string, fromMs: number, bucketMs: number, buckets: number) =>
  `least(greatest(floor((epoch_ms(${col}) - ${fromMs}) / ${bucketMs}), 0), ${buckets - 1})::int`;

/** Where a client or producer span goes: a database, a queue or an external host (NULL: nowhere we can name). */
const DEP_ID = `CASE
  WHEN ${jp('db.system')} IS NOT NULL THEN 'db:' || ${jp('db.system')} || ':' || coalesce(${jp('db.namespace')}, ${jp('db.name')}, '')
  WHEN ${jp('messaging.system')} IS NOT NULL THEN 'mq:' || ${jp('messaging.system')} || ':' || coalesce(${jp('messaging.destination.name')}, ${jp('messaging.destination')}, '')
  WHEN s.kind = 3 THEN 'ext:' || coalesce(${jp('peer.service')}, ${jp('server.address')}, ${jp('net.peer.name')}, ${host(`coalesce(${jp('url.full')}, ${jp('http.url')})`)})
END`;
const DEP_OP = `coalesce(${jp('db.operation.name')}, ${jp('db.operation')}, ${jp('messaging.operation')}, s.name)`;

export async function topology(pid: string, p: Record<string, string | undefined>): Promise<TopologyResponse> {
  const r = parseRange(p, 3600_000);
  const fromMs = r.from.getTime(), toMs = r.to.getTime();
  const { bucketMs, buckets } = topologyBuckets(fromMs, toMs);
  const look = new Date(fromMs - TRIGGER_LOOKBACK_MS);
  const B = (col: string) => bucketSql(col, fromMs, bucketMs, buckets);

  // visitors → website, from the events alone (the page's filters apply here)
  const evParams: unknown[] = [pid, r.from, r.to, look];
  const F = filtersFrom(p, 'events', evParams);
  const web = rawQuery<TopologyRow>(pid, { from: look, to: r.to },
    `WITH ev AS (
       SELECT ts, type, session_id, path, selector, coalesce(track_name, element_text) AS txt, coalesce(${host('url')}, '(unknown)') AS host
         FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND type IN ('pageview', 'click', 'error')
          AND ((type = 'click' AND selector IS NOT NULL) OR (type <> 'click' AND path IS NOT NULL))${F}),
     g AS (SELECT host, CASE WHEN type = 'click' THEN 'click' ELSE 'pageview' END AS tt, CASE WHEN type = 'click' THEN selector ELSE path END AS tk,
                  ${B('ts')} AS b, count(*) FILTER (WHERE type <> 'error')::int AS n, count(*) FILTER (WHERE type = 'error')::int AS e
             FROM ev GROUP BY ALL),
     rk AS (SELECT host, tt, tk, row_number() OVER (PARTITION BY host ORDER BY sum(n) DESC, sum(e) DESC, tk) AS r FROM g GROUP BY host, tt, tk),
     -- click labels: also for clicks before the range that started its traces
     ck AS (SELECT selector, mode(coalesce(track_name, element_text)) AS txt, mode(path) AS page FROM events
             WHERE project_id = $1 AND ts >= $4 AND ts < $3 AND type = 'click' AND selector IS NOT NULL GROUP BY selector)
     SELECT 'v' AS kind, NULL::text AS a, NULL::text AS d, NULL::text AS tt, NULL::text AS tk, NULL::text AS p, NULL::int AS b,
            count(DISTINCT session_id)::int AS n, NULL::int AS e, NULL::double AS ms FROM ev WHERE type <> 'error'
     UNION ALL (SELECT 'h', host, NULL, NULL, NULL, NULL, NULL, count(DISTINCT session_id)::int, NULL, NULL FROM ev WHERE type <> 'error' GROUP BY host)
     UNION ALL (SELECT 'w', g.host, NULL, CASE WHEN rk.r <= ${TOPOLOGY_TRIGGERS} THEN g.tt END, CASE WHEN rk.r <= ${TOPOLOGY_TRIGGERS} THEN g.tk END, NULL,
                       g.b, sum(g.n)::int, sum(g.e)::int, NULL
                  FROM g JOIN rk ON rk.host = g.host AND rk.tt = g.tt AND rk.tk = g.tk GROUP BY ALL)
     UNION ALL (SELECT 'c', txt, NULL, 'click', selector, page, NULL, 0, NULL, NULL FROM ck)`,
    evParams,
  );

  // spans: edges, each attributed to what started its trace
  const spans = rawQuery<TopologyRow>(pid, { from: look, to: r.to },
    `WITH sp AS (
       SELECT trace_id, span_id, parent_span_id, service, name, kind, status_code = 2 AS err, duration_ms, start_time, attributes, ${B('start_time')} AS b
         FROM spans WHERE project_id = $1 AND start_time >= $2 AND start_time < $3),
     ev AS (SELECT substr(replace(id, '-', ''), 1, 16) AS k, min(type) AS type, min(CASE WHEN type = 'click' THEN selector ELSE path END) AS tk,
                   min(coalesce(${host('url')}, '(unknown)')) AS host
              FROM events WHERE project_id = $1 AND ts >= $4 AND ts < $3 AND type IN ('pageview', 'click') GROUP BY 1),
     ch AS (SELECT DISTINCT trace_id, parent_span_id AS id FROM sp WHERE parent_span_id IS NOT NULL),
     lk AS (SELECT s.*, p.service AS psvc, p.span_id IS NOT NULL AS hp, c.id IS NOT NULL AS hc FROM sp s
              LEFT JOIN sp p ON p.trace_id = s.trace_id AND p.span_id = s.parent_span_id
              LEFT JOIN ch c ON c.trace_id = s.trace_id AND c.id = s.span_id),
     -- what started each trace: a pageview or click, else its first entry span
     tr AS (SELECT n.trace_id, e.type AS etype, coalesce(e.tk, n.name) AS tk, e.host
              FROM (SELECT trace_id, arg_min(name, start_time) AS name FROM lk WHERE NOT hp GROUP BY trace_id) n
              LEFT JOIN ev e ON e.k = substr(n.trace_id, 1, 16)),
     -- client and producer spans that end in this service: where they go
     dp AS (SELECT s.service, s.trace_id, s.b, s.err, s.duration_ms, ${DEP_ID} AS dep, ${DEP_OP} AS dop FROM lk s WHERE s.kind IN (3, 4) AND NOT s.hc),
     ed AS (
       SELECT CASE WHEN s.hp THEN 'svc:' || s.psvc WHEN t.etype IS NOT NULL THEN 'web:' || t.host ELSE 'callers' END AS a,
              'svc:' || s.service AS d, s.name AS op, s.trace_id, s.b, s.err, s.duration_ms
         FROM lk s LEFT JOIN tr t ON t.trace_id = s.trace_id WHERE NOT s.hp OR s.psvc <> s.service
       UNION ALL
       SELECT 'svc:' || service, dep, dop, trace_id, b, err, duration_ms FROM dp
        WHERE dep IS NOT NULL
          -- a database that reports spans as a service of its own ("postgres") is already a service edge
          AND (dep LIKE 'ext:%' OR (strpos(lower(split_part(dep, ':', 2)), lower(service)) = 0 AND strpos(lower(service), lower(split_part(dep, ':', 2))) = 0))),
     et AS (SELECT ed.*, coalesce(t.etype, 'request') AS tt, t.tk FROM ed LEFT JOIN tr t ON t.trace_id = ed.trace_id),
     top AS (SELECT a, d, tt, tk, row_number() OVER (PARTITION BY a, d ORDER BY count(*) DESC, tk) AS r FROM et GROUP BY a, d, tt, tk),
     op AS (SELECT a, d, op, count(*)::int AS n, row_number() OVER (PARTITION BY a, d ORDER BY count(*) DESC, op) AS r FROM ed GROUP BY a, d, op)
     SELECT 'b' AS kind, a, d, NULL::text AS tt, NULL::text AS tk, NULL::text AS p, b, count(*)::int AS n,
            count(*) FILTER (WHERE err)::int AS e, sum(duration_ms)::double AS ms FROM ed GROUP BY a, d, b
     UNION ALL (SELECT 'o', a, d, NULL, op, NULL, NULL, n, NULL, NULL FROM op WHERE r <= ${OPERATIONS})
     UNION ALL (SELECT 't', et.a, et.d, CASE WHEN top.r <= ${TOPOLOGY_TRIGGERS} THEN et.tt END, CASE WHEN top.r <= ${TOPOLOGY_TRIGGERS} THEN et.tk END, NULL,
                       et.b, count(*)::int, count(*) FILTER (WHERE et.err)::int, NULL
                  FROM et JOIN top ON top.a = et.a AND top.d = et.d AND top.tt = et.tt AND top.tk IS NOT DISTINCT FROM et.tk GROUP BY ALL)
     UNION ALL (SELECT 'l', NULL, NULL, NULL, NULL, NULL, NULL, count(*) FILTER (WHERE etype IS NOT NULL)::int, count(*) FILTER (WHERE etype IS NULL)::int, NULL FROM tr)`,
    [pid, r.from, r.to, look],
  );

  const [webRows, spanRows, aliases] = await Promise.all([web, spans, aliasMap(pid)]);
  const out = buildTopology([...webRows, ...spanRows], { from: r.from.toISOString(), to: r.to.toISOString(), bucketMs, buckets }, aliases);
  if (!out.backend) out.backendEver = await anySpans(pid);
  return out;
}

/** Whether the project has any spans stored at all: false means its backend doesn't send OpenTelemetry. */
async function anySpans(pid: string): Promise<boolean> {
  const to = new Date(Date.now() + 60_000), from = new Date(to.getTime() - (await projectRetention(pid)) * DAY_MS);
  const rows = await rawQuery<{ n: number }>(pid, { from, to },
    'SELECT 1 AS n FROM spans WHERE project_id = $1 AND start_time >= $2 AND start_time < $3 LIMIT 1', [pid, from, to]);
  return rows.length > 0;
}

/** Display names for database systems (db.system values). */
const DB_NAMES: Record<string, string> = {
  postgresql: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', mssql: 'SQL Server', redis: 'Redis', mongodb: 'MongoDB', dynamodb: 'DynamoDB',
  elasticsearch: 'Elasticsearch', opensearch: 'OpenSearch', sqlite: 'SQLite', cassandra: 'Cassandra', memcached: 'Memcached', oracle: 'Oracle',
  clickhouse: 'ClickHouse', cockroachdb: 'CockroachDB', aws_dynamodb: 'DynamoDB',
};
const MQ_NAMES: Record<string, string> = { kafka: 'Kafka', rabbitmq: 'RabbitMQ', aws_sqs: 'SQS', aws_sns: 'SNS', gcp_pubsub: 'Pub/Sub', servicebus: 'Service Bus', eventhubs: 'Event Hubs', nats: 'NATS', kinesis: 'Kinesis' };

/** A node for an id: its kind, label and sub-label. */
export function describeNode(id: string): Pick<TopologyNode, 'kind' | 'label' | 'sub'> {
  if (id === 'visitors') return { kind: 'visitors', label: 'Visitors', sub: null };
  if (id === 'callers') return { kind: 'callers', label: 'Other callers', sub: 'API clients, jobs, apps' };
  const [k, ...rest] = id.split(':');
  const name = rest.join(':');
  if (k === 'web') return { kind: 'web', label: name === '(other)' ? 'Other sites' : name, sub: null };
  if (k === 'svc') return { kind: 'service', label: name, sub: null };
  if (k === 'db' || k === 'mq') {
    const [sys, ...d] = name.split(':');
    const dest = d.join(':') || null;
    return { kind: k === 'db' ? 'database' : 'queue', label: (k === 'db' ? DB_NAMES : MQ_NAMES)[sys.toLowerCase()] ?? sys, sub: dest };
  }
  return { kind: 'external' as TopologyNodeKind, label: name, sub: null };
}

interface Acc { edge: TopologyEdge; ms: number; spans: number; trig: Map<string, TopologyTrigger> }

/** The response from the statements' rows. `aliases` (selector → alias) name clicks ahead of their text. */
export function buildTopology(rows: TopologyRow[], w: { from: string; to: string; bucketMs: number; buckets: number }, aliases: Map<string, string> = new Map()): TopologyResponse {
  const zeros = () => new Array<number>(w.buckets).fill(0);
  const clicks = new Map<string, { txt: string | null; page: string | null }>();
  for (const x of rows) if (x.kind === 'c' && x.tk) clicks.set(x.tk, { txt: x.a, page: x.p });

  // the busiest hosts get a node each; the rest share one
  const hostSessions = rows.filter((x) => x.kind === 'h').sort((a, b) => b.n - a.n || String(a.a).localeCompare(String(b.a)));
  const kept = new Set(hostSessions.slice(0, HOSTS).map((x) => x.a));
  const webId = (h: string | null) => `web:${h && kept.has(h) ? h : hostSessions.length > HOSTS ? '(other)' : h ?? '(unknown)'}`;
  const mapId = (id: string) => (id.startsWith('web:') ? webId(id.slice(4)) : id);

  const edges = new Map<string, Acc>();
  const acc = (a: string, d: string): Acc => {
    const id = `${a}>${d}`;
    let e = edges.get(id);
    if (!e) edges.set(id, (e = { edge: { id, source: a, target: d, count: 0, errors: 0, avgMs: null, series: zeros(), errorSeries: zeros(), triggers: [], otherTriggers: 0, operations: [] }, ms: 0, spans: 0, trig: new Map() }));
    return e;
  };
  const trigger = (e: Acc, type: TopologyTriggerType, key: string, n: number, err: number, b: number) => {
    const id = `${type}\u0000${key}`;
    let t = e.trig.get(id);
    if (!t) {
      const c = type === 'click' ? clicks.get(key) : undefined;
      const label = type === 'click' ? aliases.get(key) ?? c?.txt ?? key : key;
      e.trig.set(id, (t = { type, key, label, page: c?.page ?? null, count: 0, errors: 0, series: zeros() }));
    }
    t.count += n; t.errors += err; t.series[b] += n;
  };
  const triggerType = (tt: string | null): TopologyTriggerType => (tt === 'click' ? 'click' : tt === 'pageview' ? 'pageview' : 'request');

  let visitors = 0, linked = 0, unlinked = 0;
  for (const x of rows) {
    switch (x.kind) {
      case 'v': visitors = x.n; break;
      case 'l': linked = x.n; unlinked = x.e ?? 0; break;
      case 'w': {
        const e = acc('visitors', webId(x.a)), b = x.b ?? 0;
        e.edge.count += x.n; e.edge.errors += x.e ?? 0; e.edge.series[b] += x.n; e.edge.errorSeries[b] += x.e ?? 0;
        if (x.tk) trigger(e, triggerType(x.tt), x.tk, x.n, x.e ?? 0, b); else e.edge.otherTriggers += x.n;
        break;
      }
      case 'b': {
        const e = acc(mapId(x.a!), x.d!), b = x.b ?? 0;
        e.edge.count += x.n; e.edge.errors += x.e ?? 0; e.edge.series[b] += x.n; e.edge.errorSeries[b] += x.e ?? 0;
        e.ms += x.ms ?? 0; e.spans += x.n;
        break;
      }
      case 'o': {
        const e = acc(mapId(x.a!), x.d!), op = e.edge.operations.find((o) => o.name === x.tk);
        if (op) op.count += x.n; else e.edge.operations.push({ name: x.tk ?? '', count: x.n });
        break;
      }
      case 't': {
        const e = acc(mapId(x.a!), x.d!);
        if (x.tk) trigger(e, triggerType(x.tt), x.tk, x.n, x.e ?? 0, x.b ?? 0); else e.edge.otherTriggers += x.n;
        break;
      }
    }
  }

  const nodes = new Map<string, TopologyNode>();
  const node = (id: string) => {
    let n = nodes.get(id);
    if (!n) nodes.set(id, (n = { id, ...describeNode(id), calls: 0, errors: 0 }));
    return n;
  };
  if (visitors) node('visitors').calls = visitors;

  const out: TopologyEdge[] = [];
  for (const e of edges.values()) {
    const sorted = [...e.trig.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    // hosts merged into "Other sites" can bring more than the top N
    e.edge.triggers = sorted.slice(0, TOPOLOGY_TRIGGERS);
    e.edge.otherTriggers += sorted.slice(TOPOLOGY_TRIGGERS).reduce((s, t) => s + t.count, 0);
    e.edge.operations = e.edge.operations.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, OPERATIONS);
    e.edge.avgMs = e.spans ? Math.round((e.ms / e.spans) * 10) / 10 : null;
    node(e.edge.source);
    const t = node(e.edge.target);
    t.calls += e.edge.count; t.errors += e.edge.errors;
    out.push(e.edge);
  }
  out.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const backend = out.some((e) => e.source !== 'visitors');
  return { from: w.from, to: w.to, bucketMs: w.bucketMs, buckets: w.buckets, nodes: [...nodes.values()], edges: out, backend, backendEver: backend, linked, unlinked };
}
