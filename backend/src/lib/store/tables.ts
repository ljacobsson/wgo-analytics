/**
 * Raw telemetry tables. They live as Parquet files in the data bucket (see store/files.ts), one directory per
 * table, project and UTC day:  {table}/project_id={uuid}/dt={YYYY-MM-DD}/{file}.parquet
 * DSQL only keeps configuration, error stacks and the hourly rollups.
 *
 * Column order and types here are the file schema. Add new columns at the end: readers union files by name,
 * so older files simply read the new column as NULL.
 */
export type ColType = 'string' | 'json' | 'timestamp' | 'int' | 'bigint' | 'double';

export interface TableDef {
  name: RawTable;
  /** time column: partitions (dt) and range filters use it */
  time: string;
  /** unique key within a project, used to drop duplicates when files are compacted */
  key: string[];
  /** sort order of compacted files (row-group min/max then prune scans on the leading column) */
  sort: string[];
  columns: Array<[string, ColType]>;
  /** columns added after raw data moved to Parquet: the legacy DSQL tables (store/maintain.ts moveLegacyRows) lack them */
  parquetOnly?: string[];
}

export type RawTable = 'events' | 'logs' | 'spans' | 'metric_points' | 'replays' | 'checks' | 'visitor_days' | 'lighthouse' | 'ai_responses' | 'ai_citations' | 'llm_calls';

const s = 'string' as const, j = 'json' as const, ts = 'timestamp' as const, i = 'int' as const, d = 'double' as const, b = 'bigint' as const;

export const TABLES: Record<RawTable, TableDef> = {
  events: {
    name: 'events', time: 'ts', key: ['id'], sort: ['ts'],
    columns: [
      ['ts', ts], ['id', s], ['type', s], ['session_id', s], ['anon_id', s], ['user_id', s], ['url', s], ['path', s], ['title', s],
      ['referrer', s], ['selector', s], ['element_text', s], ['element_tag', s], ['track_name', s], ['error_message', s],
      ['error_stack', s], ['error_source', s], ['fingerprint', s], ['http_method', s], ['http_url', s], ['http_route', s],
      ['http_status', i], ['duration_ms', i], ['name', s], ['props', j], ['browser', s], ['os', s], ['device', s],
      ['country', s], ['region', s], ['city', s], ['lat', d], ['lon', d], ['bot', s],
      ['utm_source', s], ['utm_medium', s], ['utm_campaign', s], ['utm_term', s], ['utm_content', s],
    ],
    parquetOnly: ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'],
  },
  logs: {
    name: 'logs', time: 'ts', key: ['id'], sort: ['ts'],
    columns: [
      ['ts', ts], ['id', s], ['severity_number', i], ['severity_text', s], ['body', s], ['service', s], ['trace_id', s],
      ['span_id', s], ['attributes', j], ['resource', j],
    ],
  },
  // compacted span files are sorted by trace: opening one trace then reads a single row group per file
  spans: {
    name: 'spans', time: 'start_time', key: ['trace_id', 'span_id'], sort: ['trace_id', 'start_time'],
    columns: [
      ['start_time', ts], ['span_id', s], ['trace_id', s], ['parent_span_id', s], ['name', s], ['kind', i], ['service', s],
      ['end_time', ts], ['duration_ms', d], ['status_code', i], ['status_message', s], ['attributes', j], ['resource', j], ['events', j],
    ],
  },
  metric_points: {
    name: 'metric_points', time: 'ts', key: ['id'], sort: ['ts'],
    columns: [
      ['ts', ts], ['id', s], ['name', s], ['type', s], ['unit', s], ['description', s], ['service', s], ['value', d],
      ['count', 'bigint'], ['attributes', j],
    ],
  },
  // session recordings (lib/recordings.ts): one row per chunk the recorder sent, `data` its records as JSON text.
  // Compacted files are sorted by session, so opening one recording reads a single row group per file.
  replays: {
    name: 'replays', time: 'ts', key: ['id'], sort: ['session_id', 'ts'],
    columns: [
      ['ts', ts], ['id', s], ['session_id', s], ['anon_id', s], ['page_id', s], ['seq', i], ['dur', i], ['url', s], ['data', s],
    ],
  },
  // one row per uptime check run (lib/uptime.ts); ok is 1 or 0
  checks: {
    name: 'checks', time: 'ts', key: ['id'], sort: ['ts'],
    columns: [['ts', ts], ['id', s], ['check_id', s], ['ok', i], ['status', i], ['duration_ms', d], ['error', s], ['region', s]],
  },
  // one row per Lighthouse audit of a page on one device (lib/lighthouse.ts), kept ROLLUP_RETENTION_DAYS (score trends
  // need more than raw retention). Scores 0-100, metrics in ms (cls unitless); all null when the run failed (error).
  lighthouse: {
    name: 'lighthouse', time: 'ts', key: ['id'], sort: ['ts'],
    columns: [
      ['ts', ts], ['id', s], ['page_id', s], ['url', s], ['path', s], ['form_factor', s],
      ['performance', d], ['accessibility', d], ['best_practices', d], ['seo', d],
      ['lcp', d], ['fcp', d], ['cls', d], ['tbt', d], ['si', d], ['ttfb', d], ['error', s],
    ],
  },
  // one row per visitor and UTC day (lib/visitors.ts), kept ROLLUP_RETENTION_DAYS: retention cohorts need more history
  // than raw events. The time column is `day`, not `dt`: `dt` is the hive partition column every view adds.
  // The key includes the day because unmerged files of several days are deduplicated together (store/duck.ts relation).
  visitor_days: {
    name: 'visitor_days', time: 'day', key: ['day', 'person'], sort: ['person'],
    columns: [
      ['day', ts], ['person', s], ['anon_id', s], ['user_id', s], ['sessions', i], ['events', i], ['device', s], ['country', s],
      ['source', s], ['goals', j],
    ],
  },
  // AI search (lib/aiSearch/), both kept ROLLUP_RETENTION_DAYS. One row per finished execution, answered or failed: the
  // prompt as asked, the answer text, usage and cost, and the facts analysis found (brand_* 1/0, rank only for ordered
  // lists; entities and issues JSON). The provider's full response is in S3 (raw_key of the execution). Analysing an
  // answer again writes another row of it with a higher analysis_version, so both are kept; readers take the latest.
  ai_responses: {
    name: 'ai_responses', time: 'ts', key: ['id', 'analysis_version'], sort: ['ts'],
    columns: [
      ['ts', ts], ['id', s], ['run_id', s], ['prompt_id', s], ['prompt', s], ['topic', s], ['language', s], ['market', s],
      ['provider', s], ['model', s], ['model_version', s], ['status', s], ['error_code', s], ['text', s], ['search_config', j],
      ['input_tokens', b], ['output_tokens', b], ['search_calls', i], ['cost_usd', d], ['latency_ms', i], ['analysis_version', i],
      ['brand_mentioned', i], ['brand_cited', i], ['brand_rank', i], ['citation_count', i],
      ['brand_recommended', i], ['sentiment', s], ['classify_confidence', d], ['entities', j], ['issues', j],
    ],
  },
  // one row per URL an AI response cited; inline: cited in the text rather than only listed as a source; own: the
  // project's domain; competitor_id: a competitor's (ai_search_settings.competitors). Analysing an answer again writes
  // its citations again with that analysis_version (NULL: the first analysis); readers take the answer's latest.
  ai_citations: {
    name: 'ai_citations', time: 'ts', key: ['id'], sort: ['ts'],
    columns: [
      ['ts', ts], ['id', s], ['response_id', s], ['prompt_id', s], ['topic', s], ['provider', s], ['model', s],
      ['url', s], ['host', s], ['path', s], ['title', s], ['position', i], ['inline', i], ['own', i], ['competitor_id', s],
      ['analysis_version', i],
    ],
  },
  // LLM calls from OpenTelemetry spans (lib/otlp/llm.ts): one row per model call, tool execution and agent run, with
  // model, tokens and cost, kept ROLLUP_RETENTION_DAYS for spend over time. No prompt or response text: that stays in
  // the span (raw retention). Keyed by span like spans; only generation and embedding rows carry a cost.
  llm_calls: {
    name: 'llm_calls', time: 'ts', key: ['trace_id', 'span_id'], sort: ['ts'],
    columns: [
      ['ts', ts], ['span_id', s], ['trace_id', s], ['parent_span_id', s], ['service', s], ['kind', s], ['operation', s],
      ['provider', s], ['model', s], ['function', s], ['user_id', s], ['conversation_id', s], ['status', s], ['error', s],
      ['finish_reason', s], ['input_tokens', b], ['output_tokens', b], ['cache_read_tokens', b], ['cache_write_tokens', b],
      ['cost_usd', d], ['cost_source', s], ['duration_ms', d], ['ttft_ms', d], ['tool_name', s],
    ],
  },
};

export const RAW_TABLES = Object.keys(TABLES) as RawTable[];
export const isRawTable = (t: string): t is RawTable => Object.hasOwn(TABLES, t);

export const DUCK_TYPES: Record<ColType, string> = {
  string: 'VARCHAR', json: 'JSON', timestamp: 'TIMESTAMP', int: 'INTEGER', bigint: 'BIGINT', double: 'DOUBLE',
};

const DAY = 86_400_000;
export const dayOf = (t: number) => new Date(Math.floor(t / DAY) * DAY).toISOString().slice(0, 10);
export const floorDay = (t: number) => Math.floor(t / DAY) * DAY;

/** Directory of one table's files for a project (and day). */
export const projectPrefix = (table: RawTable, pid: string) => `${table}/project_id=${pid}/`;
export const dayPrefix = (table: RawTable, pid: string, day: string) => `${projectPrefix(table, pid)}dt=${day}/`;
/** The day a file key belongs to, or null if the key isn't a data file. */
export const dayOfKey = (key: string): string | null => /\/dt=(\d{4}-\d{2}-\d{2})\/[^/]+\.parquet$/.exec(key)?.[1] ?? null;
