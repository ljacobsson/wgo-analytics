import type { AnalyticsEvent, Filter, FilterScope } from '../api/contract';
import { pageviewAiSource } from './aiSources';

/**
 * Filters applied in memory, with the semantics of backend/src/lib/filters.ts: mock mode answers queries with it,
 * and pages use it on live events that the warehouse doesn't have yet.
 */

export const NUMBER_FIELDS = new Set(['httpStatus', 'durationMs', 'lat', 'lon', 'severityNumber', 'statusCode', 'kind', 'costUsd', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'ttftMs']);
export const BUILTIN: Record<FilterScope, string[]> = {
  events: ['type', 'path', 'url', 'title', 'referrer', 'referrerHost', 'visitReferrer', 'selector', 'elementText', 'elementTag', 'trackName', 'errorMessage', 'errorSource', 'fingerprint',
    'httpMethod', 'httpUrl', 'httpRoute', 'httpStatus', 'durationMs', 'name', 'sessionId', 'anonId', 'userId', 'browser', 'os', 'device', 'country', 'region', 'city', 'lat', 'lon',
    'utmSource', 'utmMedium', 'utmCampaign', 'utmTerm', 'utmContent', 'aiSource', 'pageviewAiSource'],
  logs: ['body', 'service', 'severityText', 'severityNumber', 'traceId', 'spanId'],
  spans: ['name', 'service', 'durationMs', 'statusCode', 'statusMessage', 'kind', 'traceId', 'spanId'],
  llm: ['kind', 'operation', 'provider', 'model', 'function', 'userId', 'conversationId', 'service', 'status', 'error', 'finishReason', 'toolName', 'costSource', 'traceId',
    'costUsd', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'durationMs', 'ttftMs'],
};

/** The campaign fields: the utm_* parameters of a visit's landing pageview (backend lib/events.ts campaignOf). */
export const CAMPAIGN_FIELDS = ['utmSource', 'utmMedium', 'utmCampaign', 'utmTerm', 'utmContent'] as const;
/** Visit-level fields: a filter on one keeps every event of the visits (sessions) where some event matches. */
export const VISIT_FIELDS = new Set<string>(['visitReferrer', ...CAMPAIGN_FIELDS, 'aiSource']);
export const isVisitField = (field: string) => VISIT_FIELDS.has(field);

const hostOf = (u: string) => u.split('/')[2] ?? '';
/**
 * Visit referrer of one event (backend VISIT_REFERRER_SQL): a pageview's external referrer host, or (direct) for a
 * pageview without a referrer; null for other events and for in-app navigations.
 */
export function eventVisitReferrer(e: { type?: unknown; referrer?: unknown; url?: unknown }): string | null {
  if (e.type !== 'pageview') return null;
  if (typeof e.referrer !== 'string') return '(direct)';
  if (typeof e.url !== 'string' || hostOf(e.referrer) === hostOf(e.url)) return null;
  return hostOf(e.referrer) || '(direct)';
}

/** The visit-level keys of a row's visit, when the caller knows them (undefined: only the row's own key is known). */
export type VisitKeys = (row: Record<string, unknown>, field: string) => Array<string | null> | undefined;

function get(obj: unknown, path: string[]): unknown {
  let cur = obj;
  for (const k of path) cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined;
  return cur;
}

/** Resolve a filter field on an event / log record. */
export function valueOf(scope: FilterScope, row: Record<string, unknown>, field: string): unknown {
  if (field.startsWith('props.')) return get(row.props, field.slice(6).split('.'));
  if (field.startsWith('attributes.')) return (row.attributes as Record<string, unknown> | undefined)?.[field.slice(11)];
  if (scope === 'events' && field === 'visitReferrer') return eventVisitReferrer(row);
  // the AI assistant a visit came from, on its landing pageview (backend lib/aiSources.ts)
  if (scope === 'events' && (field === 'aiSource' || field === 'pageviewAiSource')) return pageviewAiSource(row);
  // split_part(referrer, '/', 3), as the backend computes it
  if (scope === 'events' && field === 'referrerHost') return typeof row.referrer === 'string' ? row.referrer.split('/')[2] || null : null;
  if (field.startsWith('resource.')) return (row.resource as Record<string, unknown> | undefined)?.[field.slice(9)];
  return BUILTIN[scope].includes(field) ? row[field] : undefined;
}

const NUM = /^\s*-?\d+(\.\d+)?\s*$/;

/** For visit fields: the positive operator a negated one excludes. */
const NEGATED: Partial<Record<Filter['op'], Filter['op']>> = { neq: 'eq', not_contains: 'contains', not_set: 'set' };

function test(raw: unknown, op: Filter['op'], value: string): boolean {
  const text = raw === null || raw === undefined ? null : typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
  const lower = text?.toLowerCase() ?? null;
  const v = value.toLowerCase();
  switch (op) {
    case 'eq': return text === value;
    case 'neq': return text !== value;
    case 'contains': return lower !== null && lower.includes(v);
    case 'not_contains': return lower === null || !lower.includes(v);
    case 'starts_with': return lower !== null && lower.startsWith(v);
    case 'ends_with': return lower !== null && lower.endsWith(v);
    case 'set': return !!text;
    case 'not_set': return !text;
    default: {
      if (text === null) return false;
      const numeric = NUM.test(value);
      const a: number | string = numeric ? (NUM.test(text) ? Number(text) : NaN) : text;
      const b: number | string = numeric ? Number(value) : value;
      if (typeof a === 'number' && Number.isNaN(a)) return false;
      return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
    }
  }
}

/**
 * Whether a row passes every filter. A visit field passes when some key of the row's visit matches (a negated
 * operator: when none matches); without `visitKeys` only the row's own key is known.
 */
export function matches(scope: FilterScope, row: object, filters: Filter[], visitKeys?: VisitKeys): boolean {
  const r = row as Record<string, unknown>;
  return filters.every(({ field, op, value = '' }) => {
    if (scope !== 'events' || !isVisitField(field)) return test(valueOf(scope, r, field), op, value);
    const keys = visitKeys?.(r, field) ?? [valueOf(scope, r, field) as string | null];
    const positive = NEGATED[op];
    return positive ? !keys.some((k) => test(k, positive, value)) : keys.some((k) => test(k, op, value));
  });
}

/** The events list's free-text search (`q`): the columns backend/src/lib/analytics.ts searches with ILIKE. */
export function matchesEventSearch(e: AnalyticsEvent, q: string): boolean {
  const needle = q.toLowerCase();
  return [e.path, e.selector, e.elementText, e.trackName, e.errorMessage, e.httpUrl, e.name, e.userId].some((x) => x?.toLowerCase().includes(needle));
}
