import {
  TOPOLOGY_GROUP_NODES, TOPOLOGY_HIDDEN_MAX, TOPOLOGY_TRIGGERS, type TopologyEdge, type TopologyGroupAttr, type TopologyGroupInput, type TopologyGroupsResponse, type TopologyGroupType, type TopologyHideInput, type TopologyNode, type TopologyNodeKind, type TopologyResponse, type TopologyTrigger, type TopologyTriggerType,
} from '../contract';
import { parseRange } from './analytics';
import { aliasMap } from './clickAliases';
import { filtersFrom, jsonPath } from './filters';
import { projectRetention } from './retention';
import { query } from './db';
import { HttpError } from './http';
import { rawQuery } from './store/duck';

/**
 * The monitored system as a graph, from what's already stored:
 * - visitors → website (one node per host): pageviews and clicks,
 * - website → service: a trace's entry span, when the trace id starts with the id of the pageview or click that
 *   caused the request (the web SDK builds it so, see sdk/src/client.ts traceparent). The SDK sends no trace context
 *   to other origins (an API on its own domain that isn't in traceOrigins), so a trace without it goes to what the
 *   same signed-in visitor last did on a site, by the user.id or enduser.id of its entry span (see USER_MATCH);
 *   "other callers" otherwise,
 * - service → service: a span whose parent span is in another service,
 * - service → database / queue / external API: client and producer spans without children, named by their
 *   db.*, messaging.*, peer.service or server.address attributes. A database is identified by db.system.name (the
 *   stable database conventions) or, from older instrumentations, db.system.
 * Every span edge is attributed to its trace's trigger, so a database edge says which clicks sent its queries.
 */

const DAY_MS = 86_400_000;
/** How far back a span's trigger may lie: a request from a page that was opened this long ago still links to it. */
export const TRIGGER_LOOKBACK_MS = 30 * 60_000;
/**
 * A trace matched by its user (no trace context from the browser) goes to that user's last click when the click came
 * at most CAUSE_MS before it (the SDK's own rule, sdk/src/client.ts), else to their last pageview within
 * TRIGGER_LOOKBACK_MS. SLACK_MS covers what lies between the two clocks: the request's way to the server, and a
 * browser clock slightly off (the ingest corrects only gross skew, lib/events.ts clockSkew).
 */
export const USER_MATCH = { CAUSE_MS: 1500, SLACK_MS: 1000 };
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
 * - n: dependency node a: tt = its kind of dependency (DepType), tk = the value of the grouping attribute (or NULL)
 */
export interface TopologyRow {
  kind: 'v' | 'h' | 'w' | 'c' | 'b' | 'o' | 't' | 'l' | 'n';
  a: string | null; d: string | null; tt: string | null; tk: string | null; p: string | null;
  b: number | null; n: number; e: number | null; ms: number | null;
}

const jp = (k: string, t = 's') => `json_extract_string(${t}.attributes, '$."${k}"')`;
const host = (col: string) => `nullif(regexp_extract(${col}, '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#:]+)', 1), '')`;
const bucketSql = (col: string, fromMs: number, bucketMs: number, buckets: number) =>
  `least(greatest(floor((epoch_ms(${col}) - ${fromMs}) / ${bucketMs}), 0), ${buckets - 1})::int`;

/**
 * db.system values the stable database conventions renamed in db.system.name: legacy → stable. Spans from older and
 * newer instrumentations of one database then share a node.
 */
export const LEGACY_DB_SYSTEMS: Record<string, string> = {
  mssql: 'microsoft.sql_server', oracle: 'oracle.db', dynamodb: 'aws.dynamodb', redshift: 'aws.redshift', db2: 'ibm.db2',
  informix: 'ibm.informix', netezza: 'ibm.netezza', cosmosdb: 'azure.cosmosdb', spanner: 'gcp.spanner', hanadb: 'sap.hana',
  maxdb: 'sap.maxdb', cache: 'intersystems.cache', adabas: 'softwareag.adabas', ingres: 'actian.ingres', firebird: 'firebirdsql',
  h2: 'h2database',
};
const LEGACY_SQL = (col: string) =>
  `CASE ${col} ${Object.entries(LEGACY_DB_SYSTEMS).map(([o, n]) => `WHEN '${o}' THEN '${n}'`).join(' ')} ELSE ${col} END`;
/** The database system of a span: db.system.name, else db.system under its stable name. */
const DB_SYSTEM = `coalesce(${jp('db.system.name')}, ${LEGACY_SQL(jp('db.system'))})`;

/**
 * The kind of dependency a client or producer span calls, by the OpenTelemetry conventions: 'db:{db.system.name}',
 * 'mq:{messaging.system}' or 'rpc:{rpc.system}:{rpc.service}' (an AWS SDK call to S3 is 'rpc:aws-api:S3'). NULL: a
 * plain HTTP call, named by its host instead.
 */
const DEP_TYPE = `coalesce('db:' || ${DB_SYSTEM}, 'mq:' || ${jp('messaging.system')},
  CASE WHEN ${jp('rpc.system')} IS NOT NULL THEN 'rpc:' || ${jp('rpc.system')} || ':' || coalesce(${jp('rpc.service')}, '') END)`;
/** The attributes that define a kind: never offered for splitting it (they have one value). */
const TYPE_KEYS = new Set(['db.system.name', 'db.system', 'messaging.system', 'rpc.system', 'rpc.service']);

/** A kind of dependency with a legacy database system under its stable name: 'db:mssql' → 'db:microsoft.sql_server'. */
export function canonicalType(type: string): string {
  const m = /^db:(.*)$/.exec(type);
  return m && Object.hasOwn(LEGACY_DB_SYSTEMS, m[1]) ? `db:${LEGACY_DB_SYSTEMS[m[1]]}` : type;
}
/** The kinds saved under another name before (a choice saved as 'db:mssql' applies to 'db:microsoft.sql_server'). */
const legacyTypes = (type: string) =>
  Object.entries(LEGACY_DB_SYSTEMS).filter(([, n]) => `db:${n}` === type).map(([o]) => `db:${o}`);
/**
 * Saved choices under their kind's current name. A choice saved under a legacy name yields to one saved under the
 * current name.
 */
function canonicalRows<R extends { dep_type: string }>(rows: R[]): R[] {
  const out = new Map<string, R>();
  for (const r of rows) {
    const t = canonicalType(r.dep_type);
    if (!out.has(t) || t === r.dep_type) out.set(t, { ...r, dep_type: t });
  }
  return [...out.values()];
}
const EXT_HOST = `coalesce(${jp('peer.service', 'd')}, ${jp('server.address', 'd')}, ${jp('net.peer.name', 'd')}, ${host(`coalesce(${jp('url.full', 'd')}, ${jp('http.url', 'd')})`)})`;
const DEP_OP = `coalesce(${jp('db.operation.name')}, ${jp('db.operation')}, ${jp('messaging.operation')}, ${jp('rpc.method')}, s.name)`;
/** What splits a kind without a saved choice: databases by name, queues by destination; RPC services stay one node. */
export const DEFAULT_GROUP: Record<'db' | 'mq', string[]> = { db: ['db.namespace', 'db.name'], mq: ['messaging.destination.name', 'messaging.destination'] };
const NONE = '(none)';
const OTHER = '(other)';

/**
 * The value that splits a dependency into nodes (gv), from the project's choices (`rules`: kind → attribute) or the
 * defaults. An array attribute (aws.dynamodb.table_names) counts by its first element; a span without the chosen
 * attribute gets NONE.
 */
function groupSql(rules: Map<string, string>, params: unknown[]): string {
  const cases = [...rules].map(([type, attr]) => {
    const t = `$${params.push(type)}`, first = `$${params.push(jsonPath([attr]) + '[0]')}`, whole = `$${params.push(jsonPath([attr]))}`;
    return `WHEN d.dtype = ${t} THEN coalesce(json_extract_string(d.attributes, ${first}), json_extract_string(d.attributes, ${whole}), '${NONE}')`;
  });
  const def = (k: 'db' | 'mq') => `coalesce(${DEFAULT_GROUP[k].map((a) => jp(a, 'd')).join(', ')})`;
  return `CASE ${cases.join(' ')} WHEN d.dtype LIKE 'db:%' THEN ${def('db')} WHEN d.dtype LIKE 'mq:%' THEN ${def('mq')} END`;
}

/** The saved choices: kind of dependency → attribute. */
async function groupRules(pid: string): Promise<Map<string, string>> {
  const rows = await query<{ dep_type: string; attribute: string }>('SELECT dep_type, attribute FROM topology_groups WHERE project_id = $1 LIMIT $2', [pid, MAX_RULES]);
  return new Map(canonicalRows(rows).map((r) => [r.dep_type, r.attribute]));
}
const MAX_RULES = 200;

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
  const rules = await groupRules(pid);
  const spanParams: unknown[] = [pid, r.from, r.to, look];
  const GV = groupSql(rules, spanParams);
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
     -- each trace's entry: its first entry span, when it came, and the signed-in user it served
     n AS (SELECT trace_id, arg_min(name, start_time) AS name, epoch_ms(min(start_time)) AS st,
                  min(coalesce(${jp('user.id')}, ${jp('enduser.id')})) AS uid
             FROM lk s WHERE NOT s.hp GROUP BY trace_id),
     t0 AS (SELECT n.*, e.type AS etype, e.tk, e.host FROM n LEFT JOIN ev e ON e.k = substr(n.trace_id, 1, 16)),
     -- no trace context from the browser: what the same user last did on a site (USER_MATCH)
     ue AS (SELECT user_id AS uid, epoch_ms(ts) AS ms, type, CASE WHEN type = 'click' THEN selector ELSE path END AS tk,
                   coalesce(${host('url')}, '(unknown)') AS host
              FROM events WHERE project_id = $1 AND ts >= $4 AND ts < $3 AND type IN ('pageview', 'click') AND user_id IS NOT NULL
               AND ((type = 'click' AND selector IS NOT NULL) OR (type = 'pageview' AND path IS NOT NULL))),
     um AS (SELECT q.trace_id,
                   CASE WHEN c.ms >= q.st - ${USER_MATCH.CAUSE_MS + USER_MATCH.SLACK_MS} THEN 'click'
                        WHEN p.ms >= q.st - ${TRIGGER_LOOKBACK_MS} THEN 'pageview' END AS etype,
                   CASE WHEN c.ms >= q.st - ${USER_MATCH.CAUSE_MS + USER_MATCH.SLACK_MS} THEN c.tk
                        WHEN p.ms >= q.st - ${TRIGGER_LOOKBACK_MS} THEN p.tk END AS tk,
                   CASE WHEN c.ms >= q.st - ${USER_MATCH.CAUSE_MS + USER_MATCH.SLACK_MS} THEN c.host
                        WHEN p.ms >= q.st - ${TRIGGER_LOOKBACK_MS} THEN p.host END AS host
              FROM (SELECT trace_id, uid, st, st + ${USER_MATCH.SLACK_MS} AS at FROM t0 WHERE etype IS NULL AND uid IS NOT NULL) q
              ASOF LEFT JOIN (SELECT * FROM ue WHERE type = 'pageview') p ON p.uid = q.uid AND q.at >= p.ms
              ASOF LEFT JOIN (SELECT * FROM ue WHERE type = 'click') c ON c.uid = q.uid AND q.at >= c.ms),
     -- what started each trace: a pageview or click, else its first entry span
     tr AS (SELECT t.trace_id, coalesce(t.etype, m.etype) AS etype, coalesce(t.tk, m.tk, t.name) AS tk, coalesce(t.host, m.host) AS host
              FROM t0 t LEFT JOIN um m ON m.trace_id = t.trace_id),
     -- client and producer spans that end in this service: where they go
     d0 AS (SELECT s.service, s.trace_id, s.b, s.err, s.duration_ms, s.kind, s.attributes, ${DEP_TYPE} AS dtype, ${DEP_OP} AS dop
              FROM lk s WHERE s.kind IN (3, 4) AND NOT s.hc),
     d1 AS (SELECT d.*, ${GV} AS gv, CASE WHEN d.dtype IS NULL AND d.kind = 3 THEN ${EXT_HOST} END AS xh FROM d0 d),
     -- a kind splits into its busiest TOPOLOGY_GROUP_NODES values; the rest share one node
     gr AS (SELECT dtype, gv, row_number() OVER (PARTITION BY dtype ORDER BY count(*) DESC, gv) AS r FROM d1 WHERE dtype IS NOT NULL AND gv IS NOT NULL GROUP BY dtype, gv),
     dp AS (SELECT d.service, d.trace_id, d.b, d.err, d.duration_ms, d.dop, d.dtype, g.gv,
                   CASE WHEN d.dtype IS NOT NULL THEN d.dtype || coalesce('#' || g.gv, '') WHEN d.xh IS NOT NULL THEN 'ext:' || d.xh END AS dep
              FROM d1 d LEFT JOIN (SELECT dtype, gv AS raw, CASE WHEN r <= ${TOPOLOGY_GROUP_NODES} THEN gv ELSE '${OTHER}' END AS gv FROM gr) g
                ON g.dtype = d.dtype AND g.raw = d.gv),
     ed AS (
       SELECT CASE WHEN s.hp THEN 'svc:' || s.psvc WHEN t.etype IS NOT NULL THEN 'web:' || t.host ELSE 'callers' END AS a,
              'svc:' || s.service AS d, s.name AS op, s.trace_id, s.b, s.err, s.duration_ms
         FROM lk s LEFT JOIN tr t ON t.trace_id = s.trace_id WHERE NOT s.hp OR s.psvc <> s.service
       UNION ALL
       SELECT 'svc:' || service, dep, dop, trace_id, b, err, duration_ms FROM dp
        WHERE dep IS NOT NULL
          -- a database that reports spans as a service of its own ("postgres") is already a service edge
          AND (dtype IS NULL OR dtype LIKE 'rpc:%'
               OR (strpos(lower(split_part(dtype, ':', 2)), lower(service)) = 0 AND strpos(lower(service), lower(split_part(dtype, ':', 2))) = 0))),
     et AS (SELECT ed.*, coalesce(t.etype, 'request') AS tt, t.tk FROM ed LEFT JOIN tr t ON t.trace_id = ed.trace_id),
     top AS (SELECT a, d, tt, tk, row_number() OVER (PARTITION BY a, d ORDER BY count(*) DESC, tk) AS r FROM et GROUP BY a, d, tt, tk),
     op AS (SELECT a, d, op, count(*)::int AS n, row_number() OVER (PARTITION BY a, d ORDER BY count(*) DESC, op) AS r FROM ed GROUP BY a, d, op)
     SELECT 'b' AS kind, a, d, NULL::text AS tt, NULL::text AS tk, NULL::text AS p, b, count(*)::int AS n,
            count(*) FILTER (WHERE err)::int AS e, sum(duration_ms)::double AS ms FROM ed GROUP BY a, d, b
     UNION ALL (SELECT 'o', a, d, NULL, op, NULL, NULL, n, NULL, NULL FROM op WHERE r <= ${OPERATIONS})
     UNION ALL (SELECT 't', et.a, et.d, CASE WHEN top.r <= ${TOPOLOGY_TRIGGERS} THEN et.tt END, CASE WHEN top.r <= ${TOPOLOGY_TRIGGERS} THEN et.tk END, NULL,
                       et.b, count(*)::int, count(*) FILTER (WHERE et.err)::int, NULL
                  FROM et JOIN top ON top.a = et.a AND top.d = et.d AND top.tt = et.tt AND top.tk IS NOT DISTINCT FROM et.tk GROUP BY ALL)
     UNION ALL (SELECT 'l', NULL, NULL, NULL, NULL, NULL, NULL, count(*) FILTER (WHERE etype IS NOT NULL)::int, count(*) FILTER (WHERE etype IS NULL)::int, NULL FROM tr)
     UNION ALL (SELECT DISTINCT 'n', dep, NULL, dtype, gv, NULL, NULL, 0, NULL, NULL FROM dp WHERE dtype IS NOT NULL AND dep IN (SELECT d FROM ed))`,
    spanParams,
  );

  const [webRows, spanRows, aliases, hidden] = await Promise.all([web, spans, aliasMap(pid), hiddenNodes(pid)]);
  const out = hideNodes(buildTopology([...webRows, ...spanRows], { from: r.from.toISOString(), to: r.to.toISOString(), bucketMs, buckets }, aliases, rules), hidden);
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
  postgresql: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', 'microsoft.sql_server': 'SQL Server', redis: 'Redis', mongodb: 'MongoDB',
  'aws.dynamodb': 'DynamoDB', 'aws.redshift': 'Redshift', elasticsearch: 'Elasticsearch', opensearch: 'OpenSearch', sqlite: 'SQLite',
  cassandra: 'Cassandra', memcached: 'Memcached', 'oracle.db': 'Oracle', clickhouse: 'ClickHouse', cockroachdb: 'CockroachDB',
  'ibm.db2': 'Db2', 'azure.cosmosdb': 'Cosmos DB', 'gcp.spanner': 'Spanner', 'sap.hana': 'SAP HANA', couchbase: 'Couchbase',
  couchdb: 'CouchDB', neo4j: 'Neo4j', influxdb: 'InfluxDB', trino: 'Trino', hbase: 'HBase', valkey: 'Valkey',
};
const MQ_NAMES: Record<string, string> = { kafka: 'Kafka', rabbitmq: 'RabbitMQ', aws_sqs: 'SQS', aws_sns: 'SNS', gcp_pubsub: 'Pub/Sub', servicebus: 'Service Bus', eventhubs: 'Event Hubs', nats: 'NATS', kinesis: 'Kinesis' };

/** How a kind of dependency is shown: "PostgreSQL", "S3" (sub "aws-api"), "Kafka". */
export function describeType(type: string): { kind: 'database' | 'queue' | 'external'; label: string; sub: string | null } {
  const [k, sys = '', ...svc] = type.split(':');
  const service = svc.join(':');
  if (k === 'db') return { kind: 'database', label: DB_NAMES[sys.toLowerCase()] ?? sys, sub: null };
  if (k === 'mq') return { kind: 'queue', label: MQ_NAMES[sys.toLowerCase()] ?? sys, sub: null };
  return { kind: 'external', label: service || sys, sub: service ? sys : null };
}

/**
 * A node for an id: its kind, label and sub-label. A dependency split by an attribute (`dep`: its kind and value)
 * is named by the value ("orders-bucket", sub "S3"); unsplit, by its kind ("S3", sub "aws-api").
 */
export function describeNode(id: string, dep?: { type: string; value: string | null }, rules?: Map<string, string>): Pick<TopologyNode, 'kind' | 'label' | 'sub' | 'depType'> {
  if (id === 'visitors') return { kind: 'visitors', label: 'Visitors', sub: null, depType: null };
  if (id === 'callers') return { kind: 'callers', label: 'Other callers', sub: 'API clients, jobs, apps', depType: null };
  if (dep) {
    const t = describeType(dep.type);
    const base = { kind: t.kind, depType: dep.type };
    if (dep.value == null) return { ...base, label: t.label, sub: t.sub };
    if (dep.value === OTHER) return { ...base, label: t.label, sub: 'Everything else' };
    if (dep.value === NONE) return { ...base, label: t.label, sub: `No ${rules?.get(dep.type) ?? 'value'}` };
    // a bare number (Redis reports its database index as db.namespace) reads better next to the system: "Redis 0"
    return { ...base, label: /^\d+$/.test(dep.value) ? `${t.label} ${dep.value}` : dep.value, sub: t.label };
  }
  const [k, ...rest] = id.split(':');
  const name = rest.join(':');
  if (k === 'web') return { kind: 'web', label: name === '(other)' ? 'Other sites' : name, sub: null, depType: null };
  if (k === 'svc') return { kind: 'service', label: name, sub: null, depType: null };
  return { kind: 'external' as TopologyNodeKind, label: name, sub: null, depType: null };
}

interface Acc { edge: TopologyEdge; ms: number; spans: number; trig: Map<string, TopologyTrigger> }

/** The response from the statements' rows. `aliases` (selector → alias) name clicks ahead of their text. */
export function buildTopology(
  rows: TopologyRow[], w: { from: string; to: string; bucketMs: number; buckets: number }, aliases: Map<string, string> = new Map(), rules: Map<string, string> = new Map(),
): TopologyResponse {
  const zeros = () => new Array<number>(w.buckets).fill(0);
  const deps = new Map<string, { type: string; value: string | null }>();
  for (const x of rows) if (x.kind === 'n' && x.a && x.tt) deps.set(x.a, { type: x.tt, value: x.tk });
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
    if (!n) nodes.set(id, (n = { id, ...describeNode(id, deps.get(id), rules), calls: 0, errors: 0 }));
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
  return { from: w.from, to: w.to, bucketMs: w.bucketMs, buckets: w.buckets, nodes: [...nodes.values()], edges: out, backend, backendEver: backend, linked, unlinked, hidden: [] };
}

// ---------------- hidden nodes ----------------

export interface HiddenNode { by: string; at: number }

async function hiddenNodes(pid: string): Promise<Map<string, HiddenNode>> {
  const rows = await query<{ node_id: string; hidden_by: string; hidden_at: Date }>(
    'SELECT node_id, hidden_by, hidden_at FROM topology_hidden WHERE project_id = $1 LIMIT $2', [pid, TOPOLOGY_HIDDEN_MAX]);
  return new Map(rows.map((r) => [r.node_id, { by: r.hidden_by, at: new Date(r.hidden_at).getTime() }]));
}

/**
 * Leaves hidden nodes off the map unless they were discovered again: a node is back when any of its lines (in or
 * out) has traffic in a bucket that starts at or after the hiding. The lines of a node left off go too, and so do
 * nodes only those lines reached; the nodes they called lose those calls.
 */
export function hideNodes(t: TopologyResponse, hidden: Map<string, HiddenNode>): TopologyResponse {
  if (!hidden.size) return t;
  const from = Date.parse(t.from);
  const off = new Set<string>();
  for (const n of t.nodes) {
    const h = hidden.get(n.id);
    if (!h || n.kind === 'visitors') continue;
    const first = Math.max(0, Math.ceil((h.at - from) / t.bucketMs)); // the first bucket wholly after the hiding
    const back = t.edges.some((e) => (e.source === n.id || e.target === n.id) && e.series.slice(first).some((v) => v > 0));
    if (!back) off.add(n.id);
  }
  if (!off.size) return t;
  const gone = (e: TopologyEdge) => off.has(e.source) || off.has(e.target);
  const edges = t.edges.filter((e) => !gone(e));
  const linked = new Set(edges.flatMap((e) => [e.source, e.target]));
  const before = new Set(t.edges.flatMap((e) => [e.source, e.target]));
  const lost = new Map<string, { calls: number; errors: number }>();
  for (const e of t.edges) {
    if (!gone(e) || off.has(e.target)) continue;
    const l = lost.get(e.target) ?? { calls: 0, errors: 0 };
    l.calls += e.count; l.errors += e.errors;
    lost.set(e.target, l);
  }
  const nodes = t.nodes.filter((n) => !off.has(n.id) && (linked.has(n.id) || !before.has(n.id))).map((n) => {
    const l = lost.get(n.id);
    return l && n.kind !== 'visitors' ? { ...n, calls: Math.max(0, n.calls - l.calls), errors: Math.max(0, n.errors - l.errors) } : n;
  });
  return {
    ...t, nodes, edges, backend: edges.some((e) => e.source !== 'visitors'),
    hidden: t.nodes.filter((n) => off.has(n.id)).map((n) => ({
      id: n.id, kind: n.kind, label: n.label, sub: n.sub, hiddenBy: hidden.get(n.id)!.by, hiddenAt: new Date(hidden.get(n.id)!.at).toISOString(),
    })),
  };
}

/** Hides a node until it's discovered again (hiding it again starts over from now), or shows it again. */
export async function setTopologyHidden(pid: string, email: string, body: Partial<TopologyHideInput>): Promise<{ ok: true }> {
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id || id.length > 500) throw new HttpError(400, 'id must be a node id of 1-500 characters');
  if (id === 'visitors') throw new HttpError(400, 'Visitors can’t be hidden');
  if (typeof body.hidden !== 'boolean') throw new HttpError(400, 'hidden must be true or false');
  if (!body.hidden) {
    await query('DELETE FROM topology_hidden WHERE project_id = $1 AND node_id = $2', [pid, id]);
    return { ok: true };
  }
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM topology_hidden WHERE project_id = $1 AND node_id <> $2', [pid, id]);
  if (n >= TOPOLOGY_HIDDEN_MAX) throw new HttpError(400, `A project can hide at most ${TOPOLOGY_HIDDEN_MAX} nodes`);
  await query(
    `INSERT INTO topology_hidden (project_id, node_id, hidden_by, hidden_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (project_id, node_id) DO UPDATE SET hidden_by = EXCLUDED.hidden_by, hidden_at = now()`,
    [pid, id, email]);
  return { ok: true };
}

// ---------------- grouping choices ----------------

const MAX_ATTRS = 40;
const TYPE_RE = /^(db|mq):[^:#]{1,100}$|^rpc:[^:#]{1,100}:[^#]{0,200}$/;

/**
 * The kinds of dependency calls in the range (plus any with a saved choice), each with the span attributes that
 * could split it: those its calls carry, with how many calls have each and its distinct values. Attributes with a
 * few values on most calls come first: they make good nodes.
 */
export async function topologyGroups(pid: string, p: Record<string, string | undefined>): Promise<TopologyGroupsResponse> {
  const r = parseRange(p, 3600_000);
  const [rows, saved] = await Promise.all([
    rawQuery<{ kind: 't' | 'k'; dtype: string; key: string | null; n: number; v: number | null }>(pid, r,
      `WITH sp AS (SELECT trace_id, span_id, parent_span_id, kind, attributes FROM spans WHERE project_id = $1 AND start_time >= $2 AND start_time < $3),
       ch AS (SELECT DISTINCT trace_id, parent_span_id AS id FROM sp WHERE parent_span_id IS NOT NULL),
       d AS (SELECT * FROM (SELECT ${DEP_TYPE} AS dtype, s.attributes FROM sp s LEFT JOIN ch c ON c.trace_id = s.trace_id AND c.id = s.span_id
                              WHERE s.kind IN (3, 4) AND c.id IS NULL) x WHERE dtype IS NOT NULL),
       k AS (SELECT dtype, unnest(json_keys(attributes)) AS key, attributes FROM d)
       SELECT 't' AS kind, dtype, NULL::text AS key, count(*)::int AS n, NULL::int AS v FROM d GROUP BY dtype
       UNION ALL (SELECT 'k', dtype, key, count(*)::int,
                         count(DISTINCT json_extract_string(attributes, '$."' || replace(replace(key, '\\', '\\\\'), '"', '\\"') || '"'))::int
                    FROM k GROUP BY dtype, key)`,
      [pid, r.from, r.to]),
    query<{ dep_type: string; attribute: string; updated_by: string; updated_at: Date }>('SELECT * FROM topology_groups WHERE project_id = $1 LIMIT $2', [pid, MAX_RULES]),
  ]);
  const types = new Map<string, TopologyGroupType>();
  const type = (t: string) => {
    let x = types.get(t);
    if (!x) {
      const k = t.split(':')[0] as 'db' | 'mq' | 'rpc';
      types.set(t, (x = { type: t, ...describeType(t), spans: 0, attribute: null, defaultAttribute: k === 'rpc' ? null : DEFAULT_GROUP[k][0], attributes: [], updatedBy: null, updatedAt: null }));
    }
    return x;
  };
  for (const x of rows) {
    if (x.kind === 't') type(x.dtype).spans = x.n;
    else if (x.key && !TYPE_KEYS.has(x.key)) type(x.dtype).attributes.push({ key: x.key, spans: x.n, values: x.v ?? 0 });
  }
  for (const s of canonicalRows(saved)) Object.assign(type(s.dep_type), { attribute: s.attribute, updatedBy: s.updated_by, updatedAt: s.updated_at.toISOString() });
  for (const t of types.values()) t.attributes = rankAttributes(t.attributes, t.spans).slice(0, MAX_ATTRS);
  return { types: [...types.values()].sort((a, b) => b.spans - a.spans || a.type.localeCompare(b.type)) };
}

/** Good splitters first: on most calls, with between 2 and a map's worth of values; then by coverage and fewer values. */
export function rankAttributes(attrs: TopologyGroupAttr[], spans: number): TopologyGroupAttr[] {
  const good = (a: TopologyGroupAttr) => (a.values >= 2 && a.values <= TOPOLOGY_GROUP_NODES * 4 && a.spans >= spans * 0.5 ? 1 : 0);
  return [...attrs].sort((a, b) => good(b) - good(a) || b.spans - a.spans || a.values - b.values || a.key.localeCompare(b.key));
}

/** Saves (or, with attribute null, clears) the choice for one kind of dependency. */
export async function setTopologyGroup(pid: string, email: string, body: Partial<TopologyGroupInput>, p: Record<string, string | undefined>): Promise<TopologyGroupsResponse> {
  const type = canonicalType(typeof body.type === 'string' ? body.type.trim() : '');
  if (!TYPE_RE.test(type)) throw new HttpError(400, 'type must be db:{system}, mq:{system} or rpc:{system}:{service}');
  const attr = body.attribute == null ? null : typeof body.attribute === 'string' ? body.attribute.trim() : '';
  if (attr === '' || (attr && attr.length > 200)) throw new HttpError(400, 'attribute must be 1-200 characters, or null');
  // a choice saved under the kind's legacy name goes too: the new one replaces it
  const old = legacyTypes(type);
  if (attr === null || old.length) await query('DELETE FROM topology_groups WHERE project_id = $1 AND dep_type = ANY($2::text[])', [pid, attr === null ? [type, ...old] : old]);
  if (attr !== null) {
    const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM topology_groups WHERE project_id = $1 AND dep_type <> $2', [pid, type]);
    if (n >= MAX_RULES) throw new HttpError(400, `A project can have at most ${MAX_RULES} groupings`);
    await query(
      `INSERT INTO topology_groups (project_id, dep_type, attribute, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (project_id, dep_type) DO UPDATE SET attribute = EXCLUDED.attribute, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [pid, type, attr, email]);
  }
  return topologyGroups(pid, p);
}
