import {
  LLM_GROUP_BY, type LlmCall, type LlmCallsResponse, type LlmGroupBy, type LlmGroupRow, type LlmOrigin, type LlmTotals, type LlmUsageResponse, type TraceResponse,
} from '../contract';
import { bucketStarts, pickBucket, trace } from './analytics';
import { aliasMap } from './clickAliases';
import { filtersFrom } from './filters';
import { HttpError } from './http';
import { toLlmCall } from './otlp/llm';
import { ROLLUP_RETENTION_DAYS } from './rollups';
import { rawQuery } from './store/duck';
import { firstDay } from './store/maintain';
import { TRIGGER_LOOKBACK_MS } from './topology';

/**
 * LLM usage and calls from llm_calls (written at ingest from spans, lib/otlp/llm.ts).
 *
 * Who a call ran for and which function it belongs to are often only on the agent run around it (AI SDK 7 puts the
 * user on the run and step spans; Strands' chat spans have no agent name), and a run's span is exported after its
 * calls, often in another batch. So each call takes what it lacks from the innermost run of its trace that was going
 * on when it started (RUNS below), here rather than at ingest.
 *
 * What started a call in the browser: the pageview or click whose id begins its trace id (the web SDK builds its
 * traceparent so, see lib/topology.ts; wgo-ai/convex passes it through Convex). Only model calls (generation,
 * embedding) are counted and costed: a run repeats its calls' usage.
 */

type Params = Record<string, string | undefined>;
interface Win { from: Date; to: Date }

const DAY = 86_400_000;
/** A run may have started this long before a call in the range (a long agent loop). */
const RUN_LOOKBACK_MS = 3600_000;
const MODEL_CALL = `kind IN ('generation', 'embedding')`;
const TOP_SERIES = 5;
const MAX_GROUPS = 100;

function range(p: Params, defaultMs: number): Win {
  const to = p.to ? new Date(p.to) : new Date();
  const from = p.from ? new Date(p.from) : new Date(to.getTime() - defaultMs);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) throw new HttpError(400, 'Invalid from/to');
  if (from >= to) throw new HttpError(400, '`from` must be before `to`');
  if (to.getTime() - from.getTime() > ROLLUP_RETENTION_DAYS * DAY) throw new HttpError(400, `Range too large (max ${ROLLUP_RETENTION_DAYS} days)`);
  return { from, to };
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d == null ? null : new Date(String(d)).toISOString());
const num = (v: unknown) => (v == null ? 0 : Number(v));
const numOrNull = (v: unknown) => (v == null ? null : Math.round(Number(v) * 1000) / 1000);
const usd = (v: unknown) => Math.round(num(v) * 1e6) / 1e6;

/**
 * The calls in [$2, $3) with what they lack taken from their run, then the page's filters (`F`, over the llm_calls
 * columns). $4 is where runs (and ORIGINS' events) are read from, RUN_LOOKBACK_MS before $2 or earlier: the relation
 * passed to rawQuery starts there.
 */
const CALLS = (F: string, where = 'true') => `
  runs AS (
    SELECT trace_id, epoch_ms(ts) AS rs, epoch_ms(ts) + duration_ms + 1 AS re, function AS rf, user_id AS ru, conversation_id AS rc
      FROM llm_calls WHERE project_id = $1 AND kind = 'run' AND ts >= $4 AND ts < $3),
  raw AS (SELECT * FROM llm_calls WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND ${where}),
  joined AS (
    SELECT l.* REPLACE (coalesce(l.function, r.rf) AS function, coalesce(l.user_id, r.ru) AS user_id, coalesce(l.conversation_id, r.rc) AS conversation_id)
      FROM raw l LEFT JOIN runs r
        ON (l.function IS NULL OR l.user_id IS NULL OR l.conversation_id IS NULL) AND l.kind <> 'run'
       AND r.trace_id = l.trace_id AND r.rs <= epoch_ms(l.ts) AND r.re >= epoch_ms(l.ts)
    QUALIFY row_number() OVER (PARTITION BY l.trace_id, l.span_id ORDER BY r.rs DESC NULLS LAST) = 1),
  c AS (SELECT * FROM joined WHERE true${F})`;

/** The pageview or click that started each trace of `c` (event id prefix = trace id prefix). */
const ORIGINS = `
  ev AS (
    SELECT substr(replace(id, '-', ''), 1, 16) AS k, arg_min(id, ts) AS eid, min(ts) AS ets, arg_min(type, ts) AS etype, arg_min(path, ts) AS path,
           arg_min(selector, ts) AS selector, arg_min(coalesce(track_name, element_text), ts) AS txt, arg_min(session_id, ts) AS session_id,
           arg_min(anon_id, ts) AS anon_id, arg_min(user_id, ts) AS euser
      FROM events WHERE project_id = $1 AND ts >= $4 AND ts < $3 AND type IN ('pageview', 'click')
       AND substr(replace(id, '-', ''), 1, 16) IN (SELECT DISTINCT substr(trace_id, 1, 16) FROM c)
     GROUP BY 1)`;

function originOf(r: Record<string, unknown>, aliases: Map<string, string>): LlmOrigin | null {
  if (!r.eid) return null;
  const selector = (r.selector as string | null) ?? null;
  const type = r.etype === 'click' ? 'click' : 'pageview';
  return {
    type, eventId: String(r.eid), ts: iso(r.ets)!, path: (r.path as string | null) ?? null,
    selector: type === 'click' ? selector : null,
    label: type === 'click' ? (selector && aliases.get(selector)) || ((r.txt as string | null) ?? null) : null,
    sessionId: (r.session_id as string | null) ?? null, anonId: (r.anon_id as string | null) ?? null, userId: (r.euser as string | null) ?? null,
  };
}

const GROUP_SQL: Record<Exclude<LlmGroupBy, 'page'>, string> = {
  model: 'c.model', provider: 'c.provider', function: 'c.function', user: 'c.user_id', service: 'c.service',
};
const PAGE_KEY = `CASE WHEN e.etype = 'click' THEN 'click ' || e.selector WHEN e.etype = 'pageview' THEN e.path END`;

const TOTALS_SQL = `
  count(*) FILTER (WHERE ${MODEL_CALL})::int AS calls,
  count(*) FILTER (WHERE ${MODEL_CALL} AND status = 'error')::int AS errors,
  coalesce(sum(input_tokens) FILTER (WHERE ${MODEL_CALL}), 0)::double AS input_tokens,
  coalesce(sum(output_tokens) FILTER (WHERE ${MODEL_CALL}), 0)::double AS output_tokens,
  coalesce(sum(cache_read_tokens) FILTER (WHERE ${MODEL_CALL}), 0)::double AS cache_read_tokens,
  coalesce(sum(cost_usd) FILTER (WHERE ${MODEL_CALL}), 0)::double AS cost_usd,
  count(cost_usd) FILTER (WHERE ${MODEL_CALL})::int AS priced_calls`;

export async function llmUsage(pid: string, p: Params): Promise<LlmUsageResponse> {
  const r = range(p, DAY);
  const groupBy = (p.groupBy ?? 'model') as LlmGroupBy;
  if (!LLM_GROUP_BY.includes(groupBy)) throw new HttpError(400, `groupBy must be one of ${LLM_GROUP_BY.join(', ')}`);
  const len = r.to.getTime() - r.from.getTime();
  const look = new Date(r.from.getTime() - Math.max(RUN_LOOKBACK_MS, TRIGGER_LOOKBACK_MS));
  const params: unknown[] = [pid, r.from, r.to, look];
  const F = filtersFrom(p, 'llm', params);
  const bucket = pickBucket(r);
  const page = groupBy === 'page';
  const key = page ? PAGE_KEY : GROUP_SQL[groupBy];

  const [totalsRows, groupRows, seriesRows, unpriced, since, aliases] = await Promise.all([
    rawQuery<Record<string, unknown>>(pid, { from: look, to: r.to },
      `WITH ${CALLS(F)}
       SELECT ${TOTALS_SQL},
              count(*) FILTER (WHERE kind = 'tool')::int AS tools,
              count(*) FILTER (WHERE kind = 'tool' AND status = 'error')::int AS tool_errors,
              count(*) FILTER (WHERE kind = 'run')::int AS runs,
              count(DISTINCT user_id) FILTER (WHERE ${MODEL_CALL})::int AS users,
              quantile_cont(duration_ms, 0.5) FILTER (WHERE ${MODEL_CALL}) AS p50,
              quantile_cont(duration_ms, 0.95) FILTER (WHERE ${MODEL_CALL}) AS p95,
              quantile_cont(ttft_ms, 0.95) FILTER (WHERE ${MODEL_CALL}) AS p95_ttft
         FROM c`, params),
    rawQuery<Record<string, unknown>>(pid, { from: look, to: r.to },
      `WITH ${CALLS(F, MODEL_CALL)}${page ? `, ${ORIGINS}` : ''}
       SELECT ${key} AS key, ${page ? `min(CASE WHEN e.etype = 'click' THEN e.selector END)` : 'NULL'} AS sel,
              ${page ? `mode(CASE WHEN e.etype = 'click' THEN e.txt END)` : 'NULL'} AS txt,
              ${TOTALS_SQL}, -- the origin join adds no column of llm_calls' names
              quantile_cont(c.duration_ms, 0.95) AS p95, count(DISTINCT c.user_id)::int AS users
         FROM c ${page ? 'LEFT JOIN ev e ON e.k = substr(c.trace_id, 1, 16)' : ''}
        GROUP BY 1 ORDER BY cost_usd DESC, calls DESC, key NULLS LAST LIMIT ${MAX_GROUPS}`, params),
    rawQuery<{ t: Date; key: string | null; calls: number; cost_usd: number; tokens: number }>(pid, { from: look, to: r.to },
      `WITH ${CALLS(F, MODEL_CALL)}${page ? `, ${ORIGINS}` : ''},
       k AS (SELECT ${key} AS key, time_bucket(INTERVAL '${bucket} seconds', c.ts) AS t, c.cost_usd, c.input_tokens, c.output_tokens
               FROM c ${page ? 'LEFT JOIN ev e ON e.k = substr(c.trace_id, 1, 16)' : ''}),
       top AS (SELECT key FROM k GROUP BY key ORDER BY coalesce(sum(cost_usd), 0) DESC, count(*) DESC, key NULLS LAST LIMIT ${TOP_SERIES})
       SELECT t, CASE WHEN k.key IN (SELECT key FROM top) OR (k.key IS NULL AND EXISTS (SELECT 1 FROM top WHERE key IS NULL)) THEN k.key ELSE '(other)' END AS key,
              count(*)::int AS calls, coalesce(sum(cost_usd), 0)::double AS cost_usd,
              coalesce(sum(input_tokens), 0)::double + coalesce(sum(output_tokens), 0)::double AS tokens
         FROM k GROUP BY ALL ORDER BY t`, params),
    rawQuery<{ model: string }>(pid, { from: look, to: r.to },
      `WITH ${CALLS(F, MODEL_CALL)}
       SELECT model FROM c WHERE cost_usd IS NULL AND model IS NOT NULL AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)
        GROUP BY model ORDER BY count(*) DESC LIMIT 10`, params),
    firstDay('llm_calls', pid),
    page ? aliasMap(pid) : Promise.resolve(new Map<string, string>()),
  ]);

  // the previous range of the same length, unless it lies before the first day with data
  let previous: LlmUsageResponse['previous'] = null;
  const prevFrom = new Date(r.from.getTime() - len);
  if (since && Date.parse(since) <= r.from.getTime()) {
    const prevLook = new Date(prevFrom.getTime() - RUN_LOOKBACK_MS);
    const pp: unknown[] = [pid, prevFrom, r.from, prevLook];
    const PF = filtersFrom(p, 'llm', pp);
    const [x] = await rawQuery<Record<string, unknown>>(pid, { from: prevLook, to: r.from },
      `WITH ${CALLS(PF)} SELECT ${TOTALS_SQL} FROM c`, pp);
    if (x) previous = { calls: num(x.calls), errors: num(x.errors), inputTokens: num(x.input_tokens), outputTokens: num(x.output_tokens), costUsd: usd(x.cost_usd) };
  }

  const t = totalsRows[0] ?? {};
  const totals: LlmTotals = {
    calls: num(t.calls), errors: num(t.errors), inputTokens: num(t.input_tokens), outputTokens: num(t.output_tokens),
    cacheReadTokens: num(t.cache_read_tokens), costUsd: usd(t.cost_usd), pricedCalls: num(t.priced_calls),
    unpricedModels: unpriced.map((u) => u.model), tools: num(t.tools), toolErrors: num(t.tool_errors), runs: num(t.runs), users: num(t.users),
    p50Ms: numOrNull(t.p50), p95Ms: numOrNull(t.p95), p95TtftMs: numOrNull(t.p95_ttft),
  };
  const groups: LlmGroupRow[] = groupRows.map((g) => {
    const sel = (g.sel as string | null) ?? null;
    return {
      key: (g.key as string | null) ?? null,
      label: page && sel ? aliases.get(sel) ?? ((g.txt as string | null) ?? null) : null,
      calls: num(g.calls), errors: num(g.errors), inputTokens: num(g.input_tokens), outputTokens: num(g.output_tokens),
      costUsd: usd(g.cost_usd), pricedCalls: num(g.priced_calls), p95Ms: numOrNull(g.p95), users: num(g.users),
    };
  });

  const starts = bucketStarts(r, bucket);
  const byKey = new Map<string | null, Map<number, { calls: number; costUsd: number; tokens: number }>>();
  for (const s of seriesRows) {
    const m = byKey.get(s.key) ?? new Map();
    byKey.set(s.key, m);
    m.set(new Date(s.t).getTime(), { calls: num(s.calls), costUsd: usd(s.cost_usd), tokens: num(s.tokens) });
  }
  const series = [...byKey].map(([k, m]) => ({
    key: k,
    points: starts.map((ms) => ({ t: new Date(ms).toISOString(), ...(m.get(ms) ?? { calls: 0, costUsd: 0, tokens: 0 }) })),
  }));

  return {
    from: r.from.toISOString(), to: r.to.toISOString(), groupBy, bucketSeconds: bucket, totals, previous, series, groups,
    dataSince: since,
  };
}

const SORTS: Record<string, string> = {
  recent: 'c.ts DESC', cost: 'c.cost_usd DESC NULLS LAST, c.ts DESC', latency: 'c.duration_ms DESC, c.ts DESC',
  tokens: '(coalesce(c.input_tokens, 0) + coalesce(c.output_tokens, 0)) DESC, c.ts DESC',
};
const KINDS = ['generation', 'embedding', 'tool', 'run', 'model', 'all'];

export async function llmCalls(pid: string, p: Params): Promise<LlmCallsResponse> {
  const r = range(p, DAY);
  const look = new Date(r.from.getTime() - Math.max(RUN_LOOKBACK_MS, TRIGGER_LOOKBACK_MS));
  const params: unknown[] = [pid, r.from, r.to, look];
  const kind = p.kind ?? 'model';
  if (!KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`);
  const where: string[] = [];
  if (kind === 'model') where.push(MODEL_CALL);
  else if (kind !== 'all') where.push(`kind = $${params.push(kind)}`);
  const eq = (col: string, v: string | undefined) => { if (v) where.push(`${col} = $${params.push(v)}`); };
  eq('model', p.model); eq('provider', p.provider); eq('service', p.service);
  if (p.errorsOnly === '1' || p.errorsOnly === 'true') where.push(`status = 'error'`);
  if (p.minCostUsd && Number.isFinite(Number(p.minCostUsd))) where.push(`cost_usd >= $${params.push(Number(p.minCostUsd))}`);
  if (p.traceId) eq('trace_id', p.traceId.toLowerCase());
  // function, user and conversation can come from the run: filter after the join
  const after: string[] = [];
  const eqAfter = (col: string, v: string | undefined) => { if (v) after.push(` AND ${col} = $${params.push(v)}`); };
  eqAfter('function', p.function); eqAfter('user_id', p.user); eqAfter('conversation_id', p.conversation);
  const F = filtersFrom(p, 'llm', params) + after.join('');
  const sort = SORTS[p.sort ?? 'recent'];
  if (!sort) throw new HttpError(400, `sort must be one of ${Object.keys(SORTS).join(', ')}`);
  const n = Number(p.limit ?? 100);
  const limit = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 500) : 100;
  const [rows, aliases] = await Promise.all([
    rawQuery<Record<string, unknown>>(pid, { from: look, to: r.to },
      `WITH ${CALLS(F, where.length ? where.join(' AND ') : 'true')}, ${ORIGINS}
       SELECT c.*, e.* EXCLUDE (k) FROM c LEFT JOIN ev e ON e.k = substr(c.trace_id, 1, 16)
        ORDER BY ${sort} LIMIT ${limit}`, params),
    aliasMap(pid),
  ]);
  return { calls: rows.map((x) => ({ ...toLlmCall(x), origin: originOf(x, aliases) })) };
}

/**
 * The LLM calls of one trace (for GET traces/{id}), with function and user from the trace's runs, and what started it
 * in the browser. `w` is where the trace's spans were found. Empty when the trace has none.
 */
export async function traceLlm(pid: string, traceId: string, w: Win): Promise<{ calls: LlmCall[]; origin: LlmOrigin | null }> {
  const look = new Date(w.from.getTime() - Math.max(RUN_LOOKBACK_MS, TRIGGER_LOOKBACK_MS));
  const params: unknown[] = [pid, w.from, w.to, look, traceId];
  const rows = await rawQuery<Record<string, unknown>>(pid, { from: look, to: w.to },
    `WITH ${CALLS('', 'trace_id = $5')}, ${ORIGINS}
     SELECT c.*, e.* EXCLUDE (k) FROM c LEFT JOIN ev e ON e.k = substr(c.trace_id, 1, 16) ORDER BY c.ts`, params);
  if (!rows.length) return { calls: [], origin: null };
  const aliases = await aliasMap(pid);
  return { calls: rows.map((x) => toLlmCall(x)), origin: originOf(rows[0], aliases) };
}

/** GET traces/{id} with the trace's LLM calls and what started it, when it has any. */
export async function traceWithLlm(pid: string, traceId: string, p: Params = {}): Promise<TraceResponse> {
  const t = await trace(pid, traceId, p);
  const own = t.spans.filter((s) => s.service !== 'browser'); // not the synthetic browser roots
  const times = own.flatMap((s) => [Date.parse(s.start), Date.parse(s.end)]).filter(Number.isFinite);
  if (!times.length) return t;
  const w = { from: new Date(Math.min(...times) - 1000), to: new Date(Math.max(...times) + 1000) };
  const { calls, origin } = await traceLlm(pid, traceId.toLowerCase(), w);
  return calls.length ? { ...t, llm: calls, origin } : t;
}
