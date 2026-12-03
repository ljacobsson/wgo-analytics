import { query } from '../db';
import { filterSql, flaggedSql } from '../filters';
import { listGoals } from '../goals';
import { gaqlDate, num, toMoney } from '../googleAds/api';
import { cached } from '../googleAds/cache';
import { getConn as getAdsConn, withAds } from '../googleAds/connection';
import { AD_MEDIUMS, AD_SOURCES, addDays, dayIn, money } from '../googleAds/report';
import { GOOGLE_SQL } from '../searchConsole';
import { rawQuery } from '../store/duck';
import { suppressedSql } from '../suppressions';
import { pagePath } from './crawl';
import { trafficWindow } from './traffic';

/**
 * Google's side of a site, for site reviews, when the project connected it: what Search Console says about each
 * page (clicks, impressions, position, the queries it shows up for), and which pages Google Ads sends visitors to
 * (cost, clicks, the ads and the search terms behind them). Next to each, what the visitors Google sent did on the
 * page (WGO's raw events), so the agent can cite numbers from both. Nothing here is required: a review without
 * Google connected, or with a failing connection, just goes without.
 */

export const SEARCH_DAYS = 28;
export const ADS_DAYS = 30;

export interface SearchNumbers { clicks: number; impressions: number; ctr: number | null; position: number | null }
export interface SearchQuery extends SearchNumbers { query: string; path?: string }

export interface SearchContext {
  site: string; // the Search Console property
  from: string; // Pacific Time days, as Search Console counts
  to: string;
  totals: SearchNumbers;
  pages: Map<string, SearchNumbers>; // by page path (trailing slash removed, like the crawl's paths)
}

/** A page path as the crawl writes it: no trailing slash (except "/"), no query string. */
export const bare = (path: string) => {
  const p = path.split('?')[0];
  return p.length > 1 ? p.replace(/\/+$/, '') || '/' : p || '/';
};
/** The stored variants of a crawled path (Search Console keeps the trailing slash). */
const variants = (path: string) => {
  const b = bare(path);
  return b === '/' ? ['/'] : [b, `${b}/`];
};

const numbers = (clicks: number, impressions: number, pos: number | null): SearchNumbers => ({
  clicks, impressions, ctr: impressions ? clicks / impressions : null, position: impressions && pos != null ? pos / impressions : null,
});

interface SumRow { key: string; clicks: string; impressions: string; pos: string | null }
const toNumbers = (r: SumRow) => numbers(Number(r.clicks), Number(r.impressions), r.pos == null ? null : Number(r.pos));

/** The last SEARCH_DAYS days Search Console has data for; null when it isn't connected or has nothing yet. */
export async function searchContext(pid: string): Promise<SearchContext | null> {
  const [c] = await query<{ site_url: string | null }>('SELECT site_url FROM search_console WHERE project_id = $1', [pid]);
  if (!c?.site_url) return null;
  const [last] = await query<{ last: string | null }>('SELECT max(day)::text AS last FROM search_days WHERE project_id = $1', [pid]);
  if (!last?.last) return null;
  const to = last.last, from = addDays(to, -(SEARCH_DAYS - 1));
  const [[t], rows] = await Promise.all([
    query<{ clicks: string | null; impressions: string | null; pos: string | null }>(
      'SELECT sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_days WHERE project_id = $1 AND day >= $2 AND day <= $3',
      [pid, from, to]),
    query<SumRow>(
      `SELECT path AS key, sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_pages
        WHERE project_id = $1 AND day >= $2 AND day <= $3 GROUP BY path ORDER BY 3 DESC LIMIT 2000`, [pid, from, to]),
  ]);
  const pages = new Map<string, SearchNumbers>();
  for (const r of rows) {
    const k = bare(r.key);
    const prev = pages.get(k);
    const n = toNumbers(r);
    if (!prev) pages.set(k, n);
    else {
      // "/x" and "/x/" are one page to the crawl: add them up (position weighted by impressions)
      const pos = (prev.position ?? 0) * prev.impressions + (n.position ?? 0) * n.impressions;
      pages.set(k, numbers(prev.clicks + n.clicks, prev.impressions + n.impressions, pos));
    }
  }
  return {
    site: c.site_url, from, to, pages,
    totals: numbers(Number(t?.clicks ?? 0), Number(t?.impressions ?? 0), t?.pos == null ? null : Number(t.pos)),
  };
}

/** The queries one page shows up for in Google, most impressions first. */
export async function pageQueries(pid: string, ctx: SearchContext, path: string, limit = 15): Promise<SearchQuery[]> {
  const rows = await query<SumRow>(
    `SELECT query AS key, sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_queries
      WHERE project_id = $1 AND path = ANY($2::text[]) AND day >= $3 AND day <= $4 GROUP BY query ORDER BY 3 DESC, 2 DESC LIMIT ${limit}`,
    [pid, variants(path), ctx.from, ctx.to]);
  return rows.map((r) => ({ query: r.key, ...toNumbers(r) }));
}

/** The site's top queries by impressions, each with the page it shows up with most. */
export async function siteQueries(pid: string, ctx: SearchContext, limit = 60): Promise<SearchQuery[]> {
  const rows = await query<SumRow>(
    `SELECT query AS key, sum(clicks) AS clicks, sum(impressions) AS impressions, sum(position * impressions) AS pos FROM search_queries
      WHERE project_id = $1 AND day >= $2 AND day <= $3 GROUP BY query ORDER BY 3 DESC, 2 DESC LIMIT ${limit}`,
    [pid, ctx.from, ctx.to]);
  if (!rows.length) return [];
  const split = await query<{ query: string; path: string; impressions: string }>(
    `SELECT query, path, sum(impressions) AS impressions FROM search_queries
      WHERE project_id = $1 AND day >= $2 AND day <= $3 AND query = ANY($4::text[]) GROUP BY query, path`,
    [pid, ctx.from, ctx.to, rows.map((r) => r.key)]);
  const top = new Map<string, { path: string; n: number }>();
  for (const s of split) {
    const n = Number(s.impressions);
    if (!top.has(s.query) || top.get(s.query)!.n < n) top.set(s.query, { path: bare(s.path), n });
  }
  return rows.map((r) => ({ query: r.key, ...toNumbers(r), path: top.get(r.key)?.path }));
}

// ---------------------------------------------------------------- Google Ads

export interface AdsLanding {
  path: string;
  clicks: number;
  cost: number;
  conversions: number; // Google Ads' own
  ads: Array<{ campaign: string; adGroup: string; headlines: string[]; descriptions: string[]; clicks: number }>;
  searchTerms: Array<{ term: string; clicks: number; cost: number; conversions: number }>;
}

export interface AdsContext {
  account: string;
  currency: string;
  from: string; // the account's days
  to: string;
  landings: Map<string, AdsLanding>; // by page path
  offSite: number; // ad clicks that went to other sites or URLs WGO couldn't read
}

type Row = Record<string, Record<string, unknown> | undefined>;
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String((x as { text?: unknown })?.text ?? '')).filter(Boolean) : []);

/**
 * The account's last ADS_DAYS days by landing page: Google Ads' landing page view, its enabled ads with their final
 * URLs and text, and the search terms that got clicks (credited to a page through their ad group's ads). Cached for
 * 10 minutes like the report. Null when Google Ads isn't connected; throws when the account can't be read.
 */
export async function adsContext(pid: string, origin: string, now = Date.now()): Promise<AdsContext | null> {
  const c = await getAdsConn(pid);
  if (!c?.customer_id) return null;
  const tz = c.time_zone || 'UTC';
  const today = dayIn(tz, now);
  const from = addDays(today, -ADS_DAYS), to = addDays(today, -1);
  const between = `segments.date BETWEEN ${gaqlDate(from)} AND ${gaqlDate(to)}`;
  const [lp, ads, terms] = await cached(pid, `sitereview|${c.customer_id}|${from}|${to}`, () => withAds(c, (api, t) => Promise.all([
    api.search<Row>(t, `SELECT landing_page_view.unexpanded_final_url, metrics.clicks, metrics.cost_micros, metrics.conversions
      FROM landing_page_view WHERE ${between} AND metrics.clicks > 0 ORDER BY metrics.cost_micros DESC LIMIT 500`),
    api.search<Row>(t, `SELECT campaign.name, ad_group.id, ad_group.name, ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines,
        ad_group_ad.ad.responsive_search_ad.descriptions, metrics.clicks
      FROM ad_group_ad WHERE ${between} AND ad_group_ad.status = 'ENABLED' AND campaign.status = 'ENABLED' AND metrics.impressions > 0
      ORDER BY metrics.clicks DESC LIMIT 300`),
    api.search<Row>(t, `SELECT search_term_view.search_term, ad_group.id, metrics.clicks, metrics.cost_micros, metrics.conversions
      FROM search_term_view WHERE ${between} AND metrics.clicks > 0 ORDER BY metrics.clicks DESC LIMIT 500`),
  ])));

  const pathOf = (url: unknown) => {
    const p = typeof url === 'string' ? pagePath(url, origin) : null;
    return p === null ? null : bare(p);
  };
  const landings = new Map<string, AdsLanding>();
  const landing = (path: string) => {
    let l = landings.get(path);
    if (!l) landings.set(path, l = { path, clicks: 0, cost: 0, conversions: 0, ads: [], searchTerms: [] });
    return l;
  };
  let offSite = 0;
  for (const r of lp) {
    const clicks = num(r.metrics?.clicks);
    const path = pathOf(r.landingPageView?.unexpandedFinalUrl);
    if (path === null) { offSite += clicks; continue; }
    const l = landing(path);
    l.clicks += clicks;
    l.cost += toMoney(r.metrics?.costMicros);
    l.conversions += num(r.metrics?.conversions);
  }
  // each ad group's page: where its most clicked ads send visitors
  const groupClicks = new Map<string, Map<string, number>>();
  for (const r of ads) {
    const ad = (r.adGroupAd?.ad ?? {}) as Record<string, unknown>;
    const urls = Array.isArray(ad.finalUrls) ? ad.finalUrls : [];
    const path = pathOf(urls[0]);
    if (path === null) continue;
    const clicks = num(r.metrics?.clicks);
    const rsa = (ad.responsiveSearchAd ?? {}) as Record<string, unknown>;
    const l = landing(path);
    if (l.ads.length < 5) {
      l.ads.push({ campaign: String(r.campaign?.name ?? ''), adGroup: String(r.adGroup?.name ?? ''), headlines: texts(rsa.headlines).slice(0, 15), descriptions: texts(rsa.descriptions).slice(0, 4), clicks });
    }
    const g = String(r.adGroup?.id ?? '');
    const m = groupClicks.get(g) ?? new Map<string, number>();
    m.set(path, (m.get(path) ?? 0) + clicks + 0.001); // an ad without clicks still names its group's page
    groupClicks.set(g, m);
  }
  const groupPage = new Map([...groupClicks].map(([g, m]) => [g, [...m].sort((a, b) => b[1] - a[1])[0][0]]));
  for (const r of terms) {
    const path = groupPage.get(String(r.adGroup?.id ?? ''));
    const term = String(r.searchTermView?.searchTerm ?? '').slice(0, 200);
    if (!path || !term) continue;
    const l = landing(path);
    const prev = l.searchTerms.find((x) => x.term === term);
    const add = { clicks: num(r.metrics?.clicks), cost: toMoney(r.metrics?.costMicros), conversions: num(r.metrics?.conversions) };
    if (prev) { prev.clicks += add.clicks; prev.cost += add.cost; prev.conversions += add.conversions; } else l.searchTerms.push({ term, ...add });
  }
  for (const l of landings.values()) l.searchTerms = l.searchTerms.sort((a, b) => b.clicks - a.clicks).slice(0, 15);
  return { account: `${c.account_name ?? ''} (${c.customer_id})`.trim(), currency: c.currency || 'USD', from, to, landings, offSite };
}

// ---------------------------------------------------------------- what Google's visitors did (WGO)

export interface Landed { sessions: number; bounces: number; converted: number | null }
export interface GoogleVisitors { search: Map<string, Landed>; ads: Map<string, Landed>; goals: string[] }

/**
 * Sessions that landed on each page from organic Google Search and from Google Ads over the traffic window: how many,
 * how many bounced (one pageview, no click), how many reached a goal (null without goals).
 */
export async function googleVisitors(pid: string, now = Date.now()): Promise<GoogleVisitors> {
  const w = trafficWindow(now);
  const goals = await listGoals(pid);
  const params: unknown[] = [pid, w.from, w.to];
  const hit = goals.length ? `COALESCE((${goals.map((g) => `(${filterSql(g.filters, 'events', params).slice(' AND '.length)})`).join(' OR ')}), false)` : 'false';
  const list = (xs: string[]) => xs.map((x) => `'${x}'`).join(', ');
  const S = await suppressedSql(pid, params);
  const rows = await rawQuery<{ ch: 'search' | 'ads'; path: string; sessions: number; bounces: number; conv: number }>(pid, w,
    `WITH ev AS (
       SELECT session_id, ts, type, path, utm_source, utm_medium,
              CASE WHEN type = 'pageview' THEN
                CASE WHEN referrer IS NULL OR split_part(referrer, '/', 3) = split_part(url, '/', 3) THEN '' ELSE split_part(referrer, '/', 3) END
              END AS ref,
              ${hit} AS hit
         FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND session_id IS NOT NULL${flaggedSql({})}${S}),
     s AS (
       SELECT session_id,
              (array_agg(path ORDER BY ts) FILTER (WHERE type = 'pageview' AND path IS NOT NULL))[1] AS entry,
              (array_agg(ref ORDER BY ts) FILTER (WHERE ref IS NOT NULL))[1] AS source,
              (array_agg(utm_source ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS src,
              (array_agg(utm_medium ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS medium,
              count(*) FILTER (WHERE type = 'pageview') AS pv, count(*) FILTER (WHERE type = 'click') AS clicks, bool_or(hit) AS conv
         FROM ev GROUP BY session_id),
     c AS (
       SELECT *, CASE
                   WHEN lower(COALESCE(src, '')) IN (${list(AD_SOURCES)}) AND lower(COALESCE(medium, '')) IN (${list(AD_MEDIUMS)}) THEN 'ads'
                   WHEN source IS NOT NULL AND ${GOOGLE_SQL} THEN 'search'
                 END AS ch
         FROM s WHERE entry IS NOT NULL)
     SELECT ch, entry AS path, count(*)::int AS sessions, count(*) FILTER (WHERE pv <= 1 AND clicks = 0)::int AS bounces, count(*) FILTER (WHERE conv)::int AS conv
       FROM c WHERE ch IS NOT NULL GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 2000`,
    params,
  );
  const out: GoogleVisitors = { search: new Map(), ads: new Map(), goals: goals.map((g) => g.name) };
  for (const r of rows) {
    const m = out[r.ch];
    const k = bare(r.path);
    const prev = m.get(k) ?? { sessions: 0, bounces: 0, converted: goals.length ? 0 : null };
    m.set(k, { sessions: prev.sessions + Number(r.sessions), bounces: prev.bounces + Number(r.bounces), converted: prev.converted === null ? null : prev.converted + Number(r.conv) });
  }
  return out;
}

// ---------------------------------------------------------------- lines for the agent

const pct = (n: number | null) => (n == null ? '–' : `${(Math.round(n * 1000) / 10).toString()}%`);
const pos = (n: number | null) => (n == null ? '–' : (Math.round(n * 10) / 10).toString());
const q = (s: string) => JSON.stringify(s);

export function searchLine(n: SearchNumbers | undefined): string {
  if (!n || !n.impressions) return 'no impressions in Google Search';
  return `${n.clicks} clicks, ${n.impressions} impressions, CTR ${pct(n.ctr)}, average position ${pos(n.position)}`;
}

export function queryLine(x: SearchQuery): string {
  return `${q(x.query)}: ${x.clicks} clicks, ${x.impressions} impressions, CTR ${pct(x.ctr)}, position ${pos(x.position)}${x.path ? `, mostly ${x.path}` : ''}`;
}

export function landedLine(l: Landed | undefined): string {
  if (!l || !l.sessions) return 'no sessions';
  return `${l.sessions} sessions, ${pct(l.bounces / l.sessions)} bounced${l.converted === null ? '' : `, ${l.converted} reached a goal (${pct(l.converted / l.sessions)})`}`;
}

export function adsLines(l: AdsLanding, currency: string): string[] {
  const m = (n: number) => money(n, currency);
  return [
    `${l.clicks} ad clicks, ${m(l.cost)} cost, ${l.conversions.toFixed(1)} Google Ads conversions${l.clicks ? `, ${m(l.cost / l.clicks)} per click` : ''}`,
    ...l.ads.map((a) => `Ad in "${a.campaign}" / "${a.adGroup}" (${a.clicks} clicks): headlines ${a.headlines.map(q).join(', ') || '(none)'}${a.descriptions.length ? `; descriptions ${a.descriptions.map(q).join(', ')}` : ''}`),
    l.searchTerms.length ? `Search terms that clicked an ad to this page: ${l.searchTerms.map((s) => `${q(s.term)} (${s.clicks} clicks, ${m(s.cost)}, ${s.conversions.toFixed(1)} conv.)`).join('; ')}` : '',
  ].filter(Boolean);
}
