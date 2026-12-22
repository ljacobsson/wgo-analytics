import type { SearchReferrerSite, SearchReferrers } from '../contract';
import { PAGEVIEW_AI_SOURCE_SQL } from './aiSources';
import { SEARCH_ENGINE_PATTERN, rawStart } from './aiTraffic';
import { parseRange } from './analytics';
import { filterSql, flaggedSql } from './filters';
import { goalFor, PAID_MEDIUMS_SQL } from './searchConsole';
import { rawQuery } from './store/duck';

/**
 * GET /search/referrers: the sites that link to the project's site, from the landing referrer of each visit in raw
 * events (Search Console's API has no list of linking sites). See SearchReferrers in contract.ts.
 */

type Params = Record<string, string | undefined>;
const SITES = 100, PER_SITE = 5;

/** Host of a URL column: lower case, without port and www. (www.example.com and example.com are one site). */
const hostOf = (c: string) => `regexp_replace(regexp_replace(lower(split_part(${c}, '/', 3)), ':[0-9]*$', ''), '^www\\.', '')`;
/** A URL without its query string and fragment (they can carry personal data, and split one page into many). */
const bare = (c: string) => `regexp_replace(${c}, '[?#].*$', '')`;

interface Row {
  kind: 'site' | 'link' | 'landing' | 'prev';
  host: string;
  key: string | null;
  visits: number;
  bounces: number | null;
  conv: number | null;
  first: Date | string | null;
  last: Date | string | null;
  total: number | null;
}

export async function referrers(pid: string, p: Params, now = Date.now()): Promise<SearchReferrers> {
  const range = parseRange(p);
  const [goal, rawFrom] = await Promise.all([goalFor(pid, p), rawStart(pid, now)]);
  const start = Math.max(range.from.getTime(), rawFrom), end = range.to.getTime();
  const counted = { from: new Date(Math.min(start, end)), to: range.to };
  // the trend: as long a window just before, when raw events cover all of it
  const prevStart = start - (end - start);
  const hasPrev = start < end && prevStart >= rawFrom;
  const scan = { from: hasPrev ? new Date(prevStart) : counted.from, to: counted.to };

  let rows: Row[] = [];
  if (start < end) {
    const params: unknown[] = [pid, scan.from, scan.to, counted.from];
    const hit = goal ? `COALESCE((${filterSql(goal.filters, 'events', params).slice(' AND '.length)}), false)` : 'false';
    rows = await rawQuery<Row>(pid, scan,
      `WITH ev AS (
         SELECT session_id, ts, type, path, utm_medium, referrer,
                -- external referrer host of a pageview ('' = direct or the site's own pages, with or without www.)
                CASE WHEN type = 'pageview' THEN
                  CASE WHEN referrer IS NULL OR ${hostOf('referrer')} = ${hostOf('url')} THEN '' ELSE ${hostOf('referrer')} END
                END AS ref,
                ${PAGEVIEW_AI_SOURCE_SQL} AS ai,
                ${hit} AS hit
           FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND session_id IS NOT NULL${flaggedSql({})}),
       s AS (
         SELECT session_id, min(ts) AS first,
                (array_agg(path ORDER BY ts) FILTER (WHERE type = 'pageview' AND path IS NOT NULL))[1] AS entry,
                (array_agg(ref ORDER BY ts) FILTER (WHERE ref IS NOT NULL))[1] AS source,
                (array_agg(referrer ORDER BY ts) FILTER (WHERE ref IS NOT NULL))[1] AS referrer,
                (array_agg(utm_medium ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS medium,
                (array_agg(ai ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS ai,
                count(*) FILTER (WHERE type = 'pageview') AS pv,
                count(*) FILTER (WHERE type = 'click') AS clicks,
                bool_or(hit) AS conv
           FROM ev GROUP BY session_id),
       r AS MATERIALIZED (
         SELECT source AS host, entry, first, first >= $4 AS cur, conv, pv <= 1 AND clicks = 0 AS bounce,
                -- the linking page, when the browser sent more than the site
                CASE WHEN split_part(${bare('referrer')}, '/', 4) <> '' THEN ${bare('referrer')} END AS link
           FROM s
          WHERE source IS NOT NULL AND source <> '' AND ai IS NULL
            AND NOT regexp_matches(source, '${SEARCH_ENGINE_PATTERN}')
            AND (medium IS NULL OR lower(medium) NOT IN ${PAID_MEDIUMS_SQL})),
       top AS (
         SELECT host, count(*)::INTEGER AS visits, count(*) FILTER (WHERE bounce)::INTEGER AS bounces,
                count(*) FILTER (WHERE conv)::INTEGER AS conv, min(first) AS first, max(first) AS last, (count(*) OVER ())::INTEGER AS total
           FROM r WHERE cur GROUP BY host ORDER BY visits DESC, host LIMIT ${SITES}),
       links AS (
         SELECT host, link AS key, count(*)::INTEGER AS visits FROM r
          WHERE cur AND link IS NOT NULL AND host IN (SELECT host FROM top) GROUP BY host, link
         QUALIFY row_number() OVER (PARTITION BY host ORDER BY count(*) DESC, link) <= ${PER_SITE}),
       lands AS (
         SELECT host, entry AS key, count(*)::INTEGER AS visits FROM r
          WHERE cur AND entry IS NOT NULL AND host IN (SELECT host FROM top) GROUP BY host, entry
         QUALIFY row_number() OVER (PARTITION BY host ORDER BY count(*) DESC, entry) <= ${PER_SITE})
       SELECT 'site' AS kind, host, NULL AS key, visits, bounces, conv, first, last, total FROM top
       UNION ALL SELECT 'link', host, key, visits, NULL, NULL, NULL, NULL, NULL FROM links
       UNION ALL SELECT 'landing', host, key, visits, NULL, NULL, NULL, NULL, NULL FROM lands
       UNION ALL SELECT 'prev', host, NULL, count(*)::INTEGER, count(*) FILTER (WHERE bounce)::INTEGER, count(*) FILTER (WHERE conv)::INTEGER, NULL, NULL, NULL
         FROM r WHERE NOT cur AND host IN (SELECT host FROM top) GROUP BY host`,
      params,
    );
  }

  const sites = new Map<string, SearchReferrerSite>();
  let total = 0;
  for (const r of rows) if (r.kind === 'site') {
    total = Number(r.total ?? 0);
    sites.set(r.host, {
      host: r.host, visits: Number(r.visits), bounces: Number(r.bounces ?? 0), conversions: goal ? Number(r.conv ?? 0) : null,
      links: [], landings: [], firstSeen: new Date(r.first!).toISOString(), lastSeen: new Date(r.last!).toISOString(),
      previous: hasPrev ? { visits: 0, bounces: 0, conversions: goal ? 0 : null } : null,
    });
  }
  for (const r of rows) {
    const site = sites.get(r.host);
    if (site && r.kind === 'prev' && site.previous) site.previous = { visits: Number(r.visits), bounces: Number(r.bounces ?? 0), conversions: goal ? Number(r.conv ?? 0) : null };
    if (!site || r.key == null) continue;
    if (r.kind === 'link') site.links.push({ url: r.key, visits: Number(r.visits) });
    if (r.kind === 'landing') site.landings.push({ path: r.key, visits: Number(r.visits) });
  }
  const byVisits = <T extends { visits: number }>(k: (x: T) => string) => (a: T, b: T) => b.visits - a.visits || k(a).localeCompare(k(b));
  const list = [...sites.values()].sort(byVisits((x) => x.host));
  for (const s of list) {
    s.links.sort(byVisits((x) => x.url));
    s.landings.sort(byVisits((x) => x.path));
  }

  return {
    from: counted.from.toISOString(), to: counted.to.toISOString(),
    rawFrom: start > range.from.getTime() ? counted.from.toISOString() : null,
    previousFrom: hasPrev ? new Date(prevStart).toISOString() : null,
    goal: goal ? { id: goal.id, name: goal.name } : null,
    sites: list,
    otherSites: Math.max(0, total - list.length),
  };
}
