import type { AiSourceId, AiTrafficReport, AiTrafficRow } from '../contract';
import { PAGEVIEW_AI_SOURCE_SQL, aiSourceLabel } from './aiSources';
import { bucketStarts, parseRange, pickBucket } from './analytics';
import { filterSql, filtersFrom } from './filters';
import { findGoal } from './goals';
import { projectRetention } from './retention';
import { PAID_MEDIUMS_SQL } from './searchConsole';
import { rawQuery } from './store/duck';
import { firstDay } from './store/maintain';

/**
 * GET /ai-traffic: visits from AI assistants (lib/aiSources.ts) next to organic search and all traffic, from raw
 * events. See AiTrafficReport in contract.ts.
 */

type Params = Record<string, string | undefined>;
const DAY_MS = 86_400_000;
const LANDING_PAGES = 50;

/** Search engine referrer hosts (any subdomain; the Google app on Android sends its package name). */
export const SEARCH_ENGINE_PATTERN =
  '(^|\\.)(google\\.[a-z.]+|com\\.google\\.android\\.googlequicksearchbox|bing\\.com|duckduckgo\\.com|ecosia\\.org|search\\.brave\\.com|search\\.yahoo\\.com|yandex\\.[a-z.]+|baidu\\.com)\\.?(:[0-9]*)?$';
/**
 * Organic search over a session's landing `source` (external referrer host, lower case) and `medium` (utm_medium):
 * a search engine, and no paid campaign medium. Like GOOGLE_SQL in lib/searchConsole.ts, for more engines.
 */
export const ORGANIC_SEARCH_SQL =
  `regexp_matches(source, '${SEARCH_ENGINE_PATTERN}') AND (medium IS NULL OR lower(medium) NOT IN ${PAID_MEDIUMS_SQL})`;

/** What the numbers can't show; shown as they are in the dashboard and by MCP. */
export const AI_TRAFFIC_LIMITATIONS = [
  'Only visits that arrive with a referrer or utm_source from a known AI assistant are counted. Links copied out of an assistant, and some apps, send no referrer: those visits count as direct traffic.',
  'Google AI Overviews and AI Mode can\'t be told apart from regular Google results, so they count as organic search. The same goes for Copilot answers on bing.com and Grok inside x.com.',
  'WGO doesn\'t know which question or answer sent a visit, or how often an assistant mentioned the site without anyone clicking.',
  'AI crawlers and agents that don\'t run JavaScript are never seen. Agentic browsers that do may be recognised as bots and left out.',
];

interface Row {
  kind: 'source' | 'ai' | 'organic' | 'all' | 'series' | 'landing';
  key: string | null;
  b: number | bigint | null;
  sessions: number;
  visitors: number;
  pv: number | bigint | null;
  dur: number | null;
  bounces: number;
  conv: number;
  top: string | null;
}

const AGG = `count(*)::INTEGER AS sessions, count(DISTINCT anon)::INTEGER AS visitors, sum(pv)::BIGINT AS pv,
             sum(dur)::DOUBLE AS dur, count(*) FILTER (WHERE bounce)::INTEGER AS bounces, count(*) FILTER (WHERE conv)::INTEGER AS conv`;

const LABELS = { ai: 'All AI assistants', organic: 'Organic search', all: 'All traffic' } as const;

function toRow(key: AiTrafficRow['key'], r: Row | undefined, withGoal: boolean): AiTrafficRow {
  const sessions = r?.sessions ?? 0;
  const per = (v: number) => (sessions ? v / sessions : null);
  const conversions = withGoal ? r?.conv ?? 0 : null;
  return {
    key,
    label: key in LABELS ? LABELS[key as keyof typeof LABELS] : aiSourceLabel(key),
    sessions,
    visitors: r?.visitors ?? 0,
    pageviewsPerSession: per(Number(r?.pv ?? 0)),
    avgDurationMs: per(Number(r?.dur ?? 0)),
    bounces: r?.bounces ?? 0,
    bounceRate: per(r?.bounces ?? 0),
    conversions,
    conversionRate: conversions == null ? null : per(conversions),
  };
}

/** Where raw events start for a project: its retention, or its first stored day if later. */
export async function rawStart(pid: string, now: number): Promise<number> {
  const [retention, first] = await Promise.all([projectRetention(pid), firstDay('events', pid)]);
  return Math.max(now - retention * DAY_MS, first ? Date.parse(`${first}T00:00:00Z`) : now);
}

export async function aiTraffic(pid: string, p: Params, now = Date.now()): Promise<AiTrafficReport> {
  const range = parseRange(p);
  const goal = p.goalId ? await findGoal(pid, p.goalId) : null;
  const start = Math.max(range.from.getTime(), await rawStart(pid, now));
  const end = range.to.getTime();
  const rawFrom = start > range.from.getTime() ? new Date(Math.min(start, end)).toISOString() : null;
  const counted = { from: new Date(Math.min(start, end)), to: range.to };
  const bucket = pickBucket(range);

  let rows: Row[] = [];
  if (start < end) {
    const params: unknown[] = [pid, counted.from, counted.to, bucket];
    const hit = goal ? `COALESCE((${filterSql(goal.filters, 'events', params).slice(' AND '.length)}), false)` : 'false';
    const F = filtersFrom(p, 'events', params);
    rows = await rawQuery<Row>(pid, counted,
      `WITH ev AS (
         SELECT session_id, anon_id, ts, type, path, utm_medium,
                -- external referrer host of a pageview ('' = direct or the site's own pages)
                CASE WHEN type = 'pageview' THEN
                  CASE WHEN referrer IS NULL OR split_part(referrer, '/', 3) = split_part(url, '/', 3) THEN '' ELSE lower(split_part(referrer, '/', 3)) END
                END AS ref,
                ${PAGEVIEW_AI_SOURCE_SQL} AS ai,
                ${hit} AS hit
           FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND session_id IS NOT NULL${F}),
       s AS (
         SELECT session_id, max(anon_id) AS anon, min(ts) AS first,
                epoch_ms(max(ts)) - epoch_ms(min(ts)) AS dur,
                (array_agg(ref ORDER BY ts) FILTER (WHERE ref IS NOT NULL))[1] AS source,
                (array_agg(utm_medium ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS medium,
                (array_agg(ai ORDER BY ts) FILTER (WHERE ai IS NOT NULL))[1] AS ai,
                (array_agg(path ORDER BY ts) FILTER (WHERE ai IS NOT NULL))[1] AS landing,
                count(*) FILTER (WHERE type = 'pageview') AS pv,
                count(*) FILTER (WHERE type = 'click') AS clicks,
                bool_or(hit) AS conv
           FROM ev GROUP BY session_id),
       k AS MATERIALIZED (
         SELECT *, pv <= 1 AND clicks = 0 AS bounce,
                COALESCE(ai IS NULL AND source <> '' AND ${ORGANIC_SEARCH_SQL}, false) AS organic
           FROM s),
       lp AS (
         SELECT landing, ai, count(*) AS n, count(*) FILTER (WHERE bounce) AS bounces, count(*) FILTER (WHERE conv) AS conv
           FROM k WHERE ai IS NOT NULL AND landing IS NOT NULL GROUP BY 1, 2)
       SELECT 'source' AS kind, ai AS key, NULL::BIGINT AS b, ${AGG}, NULL AS top FROM k WHERE ai IS NOT NULL GROUP BY ai
       UNION ALL SELECT 'ai', NULL, NULL, ${AGG}, NULL FROM k WHERE ai IS NOT NULL
       UNION ALL SELECT 'organic', NULL, NULL, ${AGG}, NULL FROM k WHERE organic
       UNION ALL SELECT 'all', NULL, NULL, ${AGG}, NULL FROM k
       UNION ALL SELECT 'series', ai, floor(extract(epoch from first) / $4::DOUBLE)::BIGINT, ${AGG}, NULL FROM k WHERE ai IS NOT NULL GROUP BY ai, 3
       UNION ALL (SELECT 'landing', landing, NULL, sum(n)::INTEGER, 0, NULL, NULL, sum(bounces)::INTEGER, sum(conv)::INTEGER, arg_max(ai, n)
                    FROM lp GROUP BY landing ORDER BY 4 DESC, 2 LIMIT ${LANDING_PAGES})`,
      params,
    );
  }

  const one = (kind: Row['kind']) => rows.find((r) => r.kind === kind);
  const withGoal = !!goal;
  const sources = rows.filter((r) => r.kind === 'source')
    .sort((a, b) => b.sessions - a.sessions || String(a.key).localeCompare(String(b.key)))
    .map((r) => toRow(r.key as AiSourceId, r, withGoal));

  const bySlot = new Map<number, Partial<Record<AiSourceId, number>>>();
  for (const r of rows) if (r.kind === 'series' && r.b != null) {
    const t = Number(r.b) * bucket * 1000;
    const slot = bySlot.get(t) ?? {};
    slot[r.key as AiSourceId] = r.sessions;
    bySlot.set(t, slot);
  }
  const series = start < end
    ? bucketStarts(counted, bucket).map((t) => ({ t: new Date(t).toISOString(), sessions: bySlot.get(t) ?? {} }))
    : [];

  const limitations = [...AI_TRAFFIC_LIMITATIONS];
  if (rawFrom) limitations.push(`Raw events start at ${rawFrom.slice(0, 16).replace('T', ' ')} UTC, so these numbers start there too. The Overview's AI breakdown covers longer ranges, as visit counts only.`);

  return {
    range: { from: range.from.toISOString(), to: range.to.toISOString() },
    rawFrom,
    goal: goal ? { id: goal.id, name: goal.name } : null,
    bucketSeconds: bucket,
    sources,
    ai: toRow('ai', one('ai'), withGoal),
    organic: toRow('organic', one('organic'), withGoal),
    all: toRow('all', one('all'), withGoal),
    series,
    landingPages: rows.filter((r) => r.kind === 'landing').map((r) => ({
      path: r.key ?? '', sessions: r.sessions, bounces: r.bounces, conversions: withGoal ? r.conv : null, source: r.top as AiSourceId,
    })),
    limitations,
  };
}
