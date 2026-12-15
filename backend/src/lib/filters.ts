import type { Filter, FilterOp, FilterScope } from '../contract';
import { PAGEVIEW_AI_SOURCE_SQL } from './aiSources';
import { DEV_SQL, HUMAN_SQL } from './bots';
import { HttpError } from './http';

/**
 * Rich filters → SQL for the raw-data queries (DuckDB, see store/duck.ts). Everything user-supplied (values,
 * JSON paths) is bound as a parameter; only column names from the fixed registry below are interpolated.
 */

type ColType = 'text' | 'number';
/** `visit`: a visit-level field (see VISIT_REFERRER_SQL and filterSql). */
interface Column { sql: string; type: ColType; visit?: true }

const col = (sql: string, type: ColType = 'text'): Column => ({ sql, type });

const host = (c: string) => `split_part(${c}, '/', 3)`;
/**
 * Visit referrer, per event: a pageview's external referrer host, or '(direct)' for a pageview without a referrer
 * (as the referrer breakdown in analytics.ts keys it). NULL for other events and for in-app navigations, which
 * carry the app's own URL as referrer.
 */
export const VISIT_REFERRER_SQL =
  `CASE WHEN type = 'pageview' AND (referrer IS NULL OR ${host('referrer')} <> ${host('url')}) THEN COALESCE(NULLIF(${host('referrer')}, ''), '(direct)') END`;

/** The campaign fields (API name, column): visit-level, from the landing pageview's utm_* parameters. */
export const CAMPAIGN_FIELDS = [
  ['utmSource', 'utm_source'], ['utmMedium', 'utm_medium'], ['utmCampaign', 'utm_campaign'], ['utmTerm', 'utm_term'], ['utmContent', 'utm_content'],
] as const;

/**
 * Scopes the generic query (lib/query.ts) can read: the filterable ones, plus OpenTelemetry metric points, uptime
 * check runs and Lighthouse audits. The public FilterScope (triggers, the filter bar) is events, logs, spans and llm.
 */
export type QueryScope = FilterScope | 'metrics' | 'checks' | 'lighthouse';

/** Built-in fields per scope, keyed by their API (camelCase) name. */
export const COLUMNS: Record<QueryScope, Record<string, Column>> = {
  events: {
    type: col('type'), path: col('path'), url: col('url'), title: col('title'), referrer: col('referrer'),
    // host part of the referrer URL, as the referrer breakdown groups it
    referrerHost: col(`NULLIF(split_part(referrer, '/', 3), '')`),
    // a condition on it keeps every event of the matching visits, not only their landing pageviews
    visitReferrer: { sql: VISIT_REFERRER_SQL, type: 'text', visit: true },
    selector: col('selector'), elementText: col('element_text'), elementTag: col('element_tag'), trackName: col('track_name'),
    errorMessage: col('error_message'), errorSource: col('error_source'), fingerprint: col('fingerprint'),
    httpMethod: col('http_method'), httpUrl: col('http_url'), httpRoute: col('http_route'),
    httpStatus: col('http_status', 'number'), durationMs: col('duration_ms', 'number'),
    name: col('name'), sessionId: col('session_id'), anonId: col('anon_id'), userId: col('user_id'),
    browser: col('browser'), os: col('os'), device: col('device'),
    country: col('country'), region: col('region'), city: col('city'), lat: col('lat', 'number'), lon: col('lon', 'number'),
    bot: col('bot'),
    // the visit's campaign (set on its landing pageview, lib/events.ts campaignOf); like visitReferrer, a condition
    // keeps every event of the matching visits
    ...Object.fromEntries(CAMPAIGN_FIELDS.map(([field, column]) => [field, { sql: column, type: 'text', visit: true } satisfies Column])),
    // the AI assistant a visit came from (lib/aiSources.ts): an AI_SOURCES id on its landing pageview. aiSource keeps
    // every event of the matching visits (set = from any AI source); pageviewAiSource is that pageview alone, which
    // match triggers can check as it arrives
    aiSource: { sql: PAGEVIEW_AI_SOURCE_SQL, type: 'text', visit: true },
    pageviewAiSource: col(PAGEVIEW_AI_SOURCE_SQL),
  },
  logs: {
    body: col('body'), service: col('service'), severityText: col('severity_text'), severityNumber: col('severity_number', 'number'),
    traceId: col('trace_id'), spanId: col('span_id'),
  },
  spans: {
    name: col('name'), service: col('service'), durationMs: col('duration_ms', 'number'), statusCode: col('status_code', 'number'),
    statusMessage: col('status_message'), kind: col('kind', 'number'), traceId: col('trace_id'), spanId: col('span_id'),
  },
  metrics: {
    name: col('name'), service: col('service'), type: col('type'), unit: col('unit'), value: col('value', 'number'),
  },
  // LLM calls (llm_calls, lib/otlp/llm.ts); the field names are LlmCall's
  llm: {
    kind: col('kind'), operation: col('operation'), provider: col('provider'), model: col('model'), function: col('function'),
    userId: col('user_id'), conversationId: col('conversation_id'), service: col('service'), status: col('status'), error: col('error'),
    finishReason: col('finish_reason'), toolName: col('tool_name'), costSource: col('cost_source'), traceId: col('trace_id'),
    costUsd: col('cost_usd', 'number'), inputTokens: col('input_tokens', 'number'), outputTokens: col('output_tokens', 'number'),
    cacheReadTokens: col('cache_read_tokens', 'number'), durationMs: col('duration_ms', 'number'), ttftMs: col('ttft_ms', 'number'),
  },
  checks: {
    checkId: col('check_id'), ok: col('ok', 'number'), status: col('status', 'number'), durationMs: col('duration_ms', 'number'),
    error: col('error'), region: col('region'),
  },
  lighthouse: {
    pageId: col('page_id'), url: col('url'), path: col('path'), formFactor: col('form_factor'), error: col('error'),
    performance: col('performance', 'number'), accessibility: col('accessibility', 'number'), bestPractices: col('best_practices', 'number'),
    seo: col('seo', 'number'), lcp: col('lcp', 'number'), fcp: col('fcp', 'number'), cls: col('cls', 'number'), tbt: col('tbt', 'number'),
    si: col('si', 'number'), ttfb: col('ttfb', 'number'),
  },
};

/**
 * JSON columns per scope and how a field maps into them. Event props nest (`props.props.plan` is a custom
 * event's `plan`), so the remainder is a path. OpenTelemetry attribute keys contain dots themselves
 * (`http.route`), so the remainder is one key.
 */
const JSON_PREFIXES: Record<QueryScope, Record<string, { column: string; nested: boolean }>> = {
  events: { props: { column: 'props', nested: true } },
  logs: { attributes: { column: 'attributes', nested: false }, resource: { column: 'resource', nested: false } },
  spans: { attributes: { column: 'attributes', nested: false }, resource: { column: 'resource', nested: false } },
  metrics: { attributes: { column: 'attributes', nested: false } },
  llm: {},
  checks: {},
  lighthouse: {},
};

export const OPS: FilterOp[] = ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'ends_with', 'gt', 'gte', 'lt', 'lte', 'set', 'not_set'];
const MAX_FILTERS = 20;
const MAX_VALUE = 500;

export function parseFilters(raw: string | undefined): Filter[] {
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'filters must be a JSON array');
  }
  if (!Array.isArray(list)) throw new HttpError(400, 'filters must be a JSON array');
  if (list.length > MAX_FILTERS) throw new HttpError(400, `At most ${MAX_FILTERS} filters`);
  return list.map((f) => {
    const { field, op, value } = (f ?? {}) as Record<string, unknown>;
    if (typeof field !== 'string' || !field || field.length > 200) throw new HttpError(400, 'Each filter needs a field');
    if (!OPS.includes(op as FilterOp)) throw new HttpError(400, `Unknown filter op: ${String(op)}`);
    if (op !== 'set' && op !== 'not_set' && (typeof value !== 'string' && typeof value !== 'number')) throw new HttpError(400, `Filter on ${field} needs a value`);
    return { field, op: op as FilterOp, value: value === undefined ? undefined : String(value).slice(0, MAX_VALUE) };
  });
}

/** DuckDB JSON path with every key quoted: `$."props"."plan"`, `$."http.route"`. */
export const jsonPath = (keys: string[]) => '$' + keys.map((k) => `."${k.replace(/["\\]/g, (c) => '\\' + c)}"`).join('');

/** True for a visit-level field: its filters select whole visits (sessions), so a single event can't be checked alone. */
export const isVisitField = (scope: QueryScope, field: string) => !!COLUMNS[scope][field]?.visit;

/** Resolve a field to a SQL expression (+ its params) or reject it. */
function expression(scope: QueryScope, field: string, bind: (v: unknown) => string): { sql: string; type: ColType | 'json'; visit?: true } {
  const c = COLUMNS[scope][field];
  if (c) return c;
  const dot = field.indexOf('.');
  const prefix = dot > 0 ? JSON_PREFIXES[scope][field.slice(0, dot)] : undefined;
  const rest = dot > 0 ? field.slice(dot + 1) : '';
  if (!prefix || !rest) throw new HttpError(400, `Unknown field for ${scope}: ${field}`);
  const path = prefix.nested ? rest.split('.').filter(Boolean) : [rest];
  return { sql: `json_extract_string(${prefix.column}, ${bind(jsonPath(path))})`, type: 'json' };
}

/** SQL expression and kind of one field, binding any JSON path into `params`. */
export function fieldInfo(scope: QueryScope, field: string, params: unknown[]): { sql: string; type: ColType | 'json' } {
  return expression(scope, field, (v) => `$${params.push(v)}`);
}

/** SQL expression for one field, binding any JSON path into `params` (used for value suggestions). */
export function fieldExpression(scope: QueryScope, field: string, params: unknown[]): string {
  return expression(scope, field, (v) => `$${params.push(v)}`).sql;
}

const like = (v: string, pre: string, post: string) => pre + v.replace(/[\\%_]/g, (c) => '\\' + c) + post;
const NUMERIC = /^\s*-?\d+(\.\d+)?\s*$/;

/**
 * Compile filters into `AND …` SQL (empty string when none). Params are appended to `params`, so this works
 * after a query has already bound its own parameters.
 */
export function filterSql(filters: Filter[], scope: QueryScope, params: unknown[]): string {
  if (!filters.length) return '';
  const bind = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const parts = filters.map(({ field, op, value = '' }) => {
    const e = expression(scope, field, bind);
    if (!e.visit) return condition(e, op, value, bind);
    // A visit field keeps every event of the visits where some event matches; a negated operator keeps the visits
    // where none does ("visit referrer is not google" leaves out every visit that came from Google). The events view
    // only holds the project's files for the queried days (store/duck.ts), so the subquery is already scoped to them.
    const positive = NEGATED[op];
    const inner = condition(e, positive ?? op, value, bind);
    return `session_id ${positive ? 'NOT IN' : 'IN'} (SELECT session_id FROM events WHERE session_id IS NOT NULL AND (${inner}))`;
  });
  return ' AND ' + parts.map((p) => `(${p})`).join(' AND ');
}

/** For visit fields: the positive operator a negated one excludes. */
const NEGATED: Partial<Record<FilterOp, FilterOp>> = { neq: 'eq', not_contains: 'contains', not_set: 'set' };

/** One condition on one field's expression. */
function condition(e: { sql: string; type: ColType | 'json' }, op: FilterOp, value: string, bind: (v: unknown) => string): string {
  // text view of the field: numeric columns compare as text for string operators
  const text = e.type === 'number' ? `(${e.sql})::text` : e.sql;
  const isNumber = NUMERIC.test(value);
  // numeric view: json values only when they look like numbers, so a stray string never breaks the cast
  const num = e.type === 'number' ? e.sql : `(CASE WHEN ${e.sql} ~ '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$' THEN (${e.sql})::double END)`;
  switch (op) {
    case 'eq':
      return e.type === 'number' ? (isNumber ? `${e.sql} = ${bind(Number(value))}` : 'false') : `${text} = ${bind(value)}`;
    case 'neq':
      return e.type === 'number' ? (isNumber ? `${e.sql} IS DISTINCT FROM ${bind(Number(value))}` : 'true') : `${text} IS DISTINCT FROM ${bind(value)}`;
    case 'contains':
      return `${text} ILIKE ${bind(like(value, '%', '%'))} ESCAPE '\\'`;
    case 'not_contains':
      return `(${text} IS NULL OR ${text} NOT ILIKE ${bind(like(value, '%', '%'))} ESCAPE '\\')`;
    case 'starts_with':
      return `${text} ILIKE ${bind(like(value, '', '%'))} ESCAPE '\\'`;
    case 'ends_with':
      return `${text} ILIKE ${bind(like(value, '%', ''))} ESCAPE '\\'`;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const sym = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
      // numbers compare numerically; anything else (ISO dates, versions…) as text
      return isNumber ? `${num} ${sym} ${bind(Number(value))}` : `${text} ${sym} ${bind(value)}`;
    }
    case 'set':
      return `NULLIF(${text}, '') IS NOT NULL`;
    case 'not_set':
      return `NULLIF(${text}, '') IS NULL`;
  }
}

/** Parse the `filters` request param and compile it in one go. */
export function filtersFrom(p: Record<string, string | undefined>, scope: FilterScope, params: unknown[]): string {
  // bot and development traffic are left out of product analytics unless explicitly included
  return filterSql(parseFilters(p.filters), scope, params) + (scope === 'events' ? flaggedSql(p) : '');
}

const flag = (v: string | undefined) => v === '1' || v === 'true';
/** `bots=1`: include bot traffic (scrapers, crawlers, automation). */
export const includeBots = (p: Record<string, string | undefined>) => flag(p.bots);
/** `dev=1`: include development traffic (lib/devTraffic.ts; stored as bot = 'development'). */
export const includeDev = (p: Record<string, string | undefined>) => flag(p.dev);
/** Whether any flagged traffic is asked for (then hourly rollups, which hold human traffic only, can't answer). */
export const includesFlagged = (p: Record<string, string | undefined>) => includeBots(p) || includeDev(p);

/** The condition (' AND …', or '') leaving out the flagged traffic the request doesn't include. */
export function flaggedSql(p: Record<string, string | undefined>): string {
  const bots = includeBots(p), dev = includeDev(p);
  if (bots && dev) return '';
  if (bots) return ` AND NOT ${DEV_SQL}`;
  if (dev) return ` AND (${HUMAN_SQL} OR ${DEV_SQL})`;
  return ` AND ${HUMAN_SQL}`;
}
