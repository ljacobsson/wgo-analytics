import type { AdsCampaign, OutreachTopicSource } from '../contract';
import { getSettings as aiSettings } from './aiSearch/settings';
import { query } from './db';
import { flaggedSql } from './filters';
import { AD_MEDIUMS, AD_SOURCES, campaignMatcher, loadReport } from './googleAds/report';
import { getConn } from './googleAds/connection';
import { SIGN_IN_PATH } from './siteReview/crawl';
import { rawQuery } from './store/duck';
import { suppressedSql } from './suppressions';
import { siteOrigin } from './siteReviews';

/**
 * What suggested posts can be about, besides AI search findings (site_findings, source ai_search): topics WGO reads
 * from Google Search and Google Ads when a batch starts. They aren't stored as findings; a batch keeps a snapshot
 * (outreach_batches.topics) and each post its topic's key (outreach_posts.topic_key), so a topic with a post in the
 * last 30 days isn't written about again.
 *
 * Google Search (Search Console's queries, the latest 28 days it has against the 28 before):
 * - rising_query: a query Google shows the site for at least twice as often as before; interest is growing.
 * - close_to_top: a query shown often where the page ranks 4 to 20; people want it and the page nearly wins it.
 * Queries with the brand's or a competitor's name, or personal data, are left out: they aren't topics.
 *
 * Google Ads (the Google Ads page's report: the last 30 days, its verdicts):
 * - paid_converts: a campaign whose visitors convert ('working'): its message works, so say it for free too.
 * - budget_limited: a campaign that misses searches for lack of budget ('limited'): posts reach some of that demand.
 * The page a campaign leads to is its visitors' most common landing page in WGO's data (utm_campaign = its id or name).
 */

export interface Topic {
  id: string; // what the model refers to: the finding's id, or gs1, ga1, …
  key: string; // the 30-day repeat rule: the finding's id, or search:rising_query:/path, ads:paid_converts:<campaign id>
  source: OutreachTopicSource;
  kind: string;
  title: string; // for the person who reviews the posts
  suggestion: string; // what it means and what a post can do
  path: string;
  questions: string[]; // what people ask or search for
}

const MAX_PER_SOURCE = 3;
const CACHE_MS = 10 * 60_000;
const PERSONAL = /[\w.+-]+@[\w-]+\.\w|\+?\d[\d\s().-]{7,}\d/;
export const privatePath = (p: string) => !p.startsWith('/') || PERSONAL.test(p) || SIGN_IN_PATH.test(p) || /\d{6,}|[0-9a-f]{8}-[0-9a-f]{4}-/i.test(p);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Matches any of the names as a word (case ignored). */
export const wordPattern = (names: string[]) => {
  const n = names.map((x) => x.trim()).filter((x) => x.length >= 3);
  return n.length ? new RegExp(`(^|[^\\p{L}\\p{N}])(${n.map(escapeRe).join('|')})($|[^\\p{L}\\p{N}])`, 'iu') : null;
};

// ---------------------------------------------------------------- Google Search

export interface QueryRow { query: string; path: string; recent: boolean; clicks: number; impressions: number; pos: number | null } // pos: average position
const pct = (n: number) => `${Math.round(n * 100)}%`;

/** Search topics from per query and page sums (recent: the latest 28 days, else the 28 before). Pure. */
export function searchTopicsFrom(rows: QueryRow[], exclude: RegExp | null): Topic[] {
  interface Q { query: string; impr: number; prev: number; clicks: number; posW: number; posImpr: number; paths: Map<string, number> }
  const qs = new Map<string, Q>();
  for (const r of rows) {
    const q = r.query.trim().toLowerCase();
    if (q.length < 3 || PERSONAL.test(q) || (exclude && exclude.test(q)) || privatePath(r.path)) continue;
    let x = qs.get(q);
    if (!x) qs.set(q, (x = { query: q, impr: 0, prev: 0, clicks: 0, posW: 0, posImpr: 0, paths: new Map() }));
    if (!r.recent) { x.prev += r.impressions; continue; }
    x.impr += r.impressions;
    x.clicks += r.clicks;
    if (r.pos != null) { x.posW += r.pos * r.impressions; x.posImpr += r.impressions; }
    x.paths.set(r.path, (x.paths.get(r.path) ?? 0) + r.impressions);
  }
  const topPath = (x: Q) => [...x.paths].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const pos = (x: Q) => (x.posImpr ? x.posW / x.posImpr : null);
  const rising = [...qs.values()].filter((x) => x.impr >= 100 && x.impr >= 2 * Math.max(x.prev, 25)).sort((a, b) => b.impr - b.prev - (a.impr - a.prev));
  const close = [...qs.values()].filter((x) => { const p = pos(x); return x.impr >= 200 && p != null && p >= 4 && p <= 20; }).sort((a, b) => b.impr - a.impr);

  // one topic per page: its strongest query leads, the others on the page are the questions
  const byPath = new Map<string, string[]>();
  for (const x of [...qs.values()].sort((a, b) => b.impr - a.impr)) {
    const p = topPath(x);
    if (p) byPath.set(p, [...(byPath.get(p) ?? []), x.query]);
  }
  const out: Topic[] = [];
  const used = new Set<string>();
  const add = (kind: 'rising_query' | 'close_to_top', x: Q) => {
    const path = topPath(x);
    if (!path || used.has(path) || out.filter((t) => t.kind === kind).length >= MAX_PER_SOURCE) return;
    used.add(path);
    const p = pos(x);
    out.push({
      id: '', key: `search:${kind}:${path}`, source: 'google_search', kind, path,
      title: kind === 'rising_query' ? `Searches for “${x.query}” are rising` : `“${x.query}” is searched often and ${path} ranks close to the top`,
      suggestion: kind === 'rising_query'
        ? `Google showed the site for “${x.query}” ${x.impr} times in the last 28 days, against ${x.prev} in the 28 days before, with ${path} as the page. Interest is growing: a post on the topic now meets it.`
        : `Google showed ${path} for “${x.query}” ${x.impr} times in the last 28 days at position ${p!.toFixed(1)}, and ${x.clicks} people clicked (${pct(x.clicks / x.impr)}). People want this and the page nearly wins it: a post brings it to followers and can earn the links that lift it.`,
      questions: (byPath.get(path) ?? [x.query]).slice(0, 5),
    });
  };
  for (const x of rising) add('rising_query', x);
  for (const x of close) add('close_to_top', x);
  return out;
}

async function searchTopics(pid: string, exclude: RegExp | null): Promise<Topic[]> {
  const rows = await query<{ query: string; path: string; recent: boolean; clicks: string; impressions: string; pos: string | null }>(
    `WITH last AS (SELECT max(day) AS d FROM search_queries WHERE project_id = $1)
     SELECT query, path, day > (SELECT d FROM last) - 28 AS recent, sum(clicks) AS clicks, sum(impressions) AS impressions,
            sum(position * impressions) / nullif(sum(impressions) FILTER (WHERE position IS NOT NULL), 0) AS pos
       FROM search_queries WHERE project_id = $1 AND day > (SELECT d FROM last) - 56
      GROUP BY 1, 2, 3 HAVING sum(impressions) >= 5 ORDER BY sum(impressions) DESC LIMIT 5000`, [pid]);
  return searchTopicsFrom(rows.map((r) => ({ query: r.query, path: r.path, recent: r.recent, clicks: Number(r.clicks), impressions: Number(r.impressions), pos: r.pos == null ? null : Number(r.pos) })), exclude);
}

// ---------------------------------------------------------------- Google Ads

export interface Landing { campaignId: string; path: string; visits: number }

/** Ads topics from the report's campaigns and their landing pages. Pure. */
export function adsTopicsFrom(campaigns: AdsCampaign[], landings: Landing[]): Topic[] {
  const pathOf = new Map<string, string>();
  for (const l of [...landings].sort((a, b) => b.visits - a.visits)) {
    if (l.visits >= 3 && !privatePath(l.path) && !pathOf.has(l.campaignId)) pathOf.set(l.campaignId, l.path);
  }
  const out: Topic[] = [];
  const used = new Set<string>();
  const add = (kind: 'paid_converts' | 'budget_limited', c: AdsCampaign) => {
    const path = pathOf.get(c.id);
    if (!path || used.has(path) || out.filter((t) => t.kind === kind).length >= MAX_PER_SOURCE) return;
    used.add(path);
    const conv = c.goalConversions || c.conversions;
    out.push({
      id: '', key: `ads:${kind}:${c.id}`, source: 'google_ads', kind, path, questions: [],
      title: kind === 'paid_converts' ? `Google Ads campaign “${c.name}” wins customers on ${path}` : `Google Ads campaign “${c.name}” misses searches for lack of budget`,
      suggestion: kind === 'paid_converts'
        ? `People who click this campaign's ads land on ${path} and convert (${Math.round(conv)} conversions in the last 30 days). What the page offers works when it's paid for: posts can carry the same message to followers for free.`
        : `The campaign, leading to ${path}, lost ${pct(c.lostToBudget ?? 0)} of the searches it could show for to its budget in the last 30 days. More people want this than the ads reach: posts about the page meet some of that demand without more spend.`,
    });
  };
  for (const c of campaigns.filter((x) => x.verdict === 'working').sort((a, b) => (b.goalConversions || b.conversions) - (a.goalConversions || a.conversions))) add('paid_converts', c);
  for (const c of campaigns.filter((x) => x.verdict === 'limited').sort((a, b) => (b.lostToBudget ?? 0) - (a.lostToBudget ?? 0))) add('budget_limited', c);
  return out;
}

/** Google Ads visits per campaign key (lower-cased utm_campaign) and landing page, from the raw events. */
async function adLandings(pid: string, from: Date, to: Date): Promise<Array<{ camp: string; path: string; n: number }>> {
  const params: unknown[] = [pid, from, to];
  const list = (xs: string[]) => xs.map((x) => `'${x}'`).join(', ');
  const S = await suppressedSql(pid, params);
  const rows = await rawQuery<{ camp: string; path: string; n: number }>(pid, { from, to },
    `WITH s AS (
       SELECT session_id, arg_min(path, ts) AS path, arg_min(utm_source, ts) AS src, arg_min(utm_medium, ts) AS med, arg_min(utm_campaign, ts) AS camp
         FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND type = 'pageview' AND session_id IS NOT NULL AND path IS NOT NULL${flaggedSql({})}${S}
        GROUP BY session_id)
     SELECT lower(trim(camp)) AS camp, split_part(split_part(path, '?', 1), '#', 1) AS path, count(*)::int AS n FROM s
      WHERE camp IS NOT NULL AND lower(COALESCE(src, '')) IN (${list(AD_SOURCES)}) AND lower(COALESCE(med, '')) IN (${list(AD_MEDIUMS)})
      GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 500`,
    params);
  return rows.map((r) => ({ camp: r.camp, path: r.path, n: Number(r.n) }));
}

/** Seam for tests: the campaigns and their landing pages (null: Google Ads isn't connected). */
export const seam: { ads: (pid: string, now: number) => Promise<{ campaigns: AdsCampaign[]; landings: Landing[] } | null> } = {
  ads: async (pid, now) => {
    const c = await getConn(pid);
    if (!c?.customer_id) return null;
    const { report } = await loadReport(pid, {}, now);
    const match = campaignMatcher(report.campaigns);
    const landings = (await adLandings(pid, new Date(now - 30 * 86_400_000), new Date(now)))
      .flatMap((l) => { const id = match(l.camp); return id ? [{ campaignId: id, path: l.path, visits: l.n }] : []; });
    return { campaigns: report.campaigns, landings };
  },
};

async function adsTopics(pid: string, now: number): Promise<Topic[]> {
  const d = await seam.ads(pid, now);
  if (!d) return [];
  const topics = adsTopicsFrom(d.campaigns, d.landings);
  if (!topics.length) return topics;
  // what people search for on those pages, when Search Console has it
  const rows = await query<{ path: string; query: string }>(
    `SELECT path, query FROM search_queries WHERE project_id = $1 AND day >= $2 AND path = ANY($3::text[])
      GROUP BY 1, 2 ORDER BY sum(impressions) DESC LIMIT 200`,
    [pid, new Date(now - 30 * 86_400_000).toISOString().slice(0, 10), topics.map((t) => t.path)]);
  for (const t of topics) t.questions = rows.filter((r) => r.path === t.path && !PERSONAL.test(r.query)).map((r) => r.query).slice(0, 5);
  return topics;
}

// ---------------------------------------------------------------- together

const cache = new Map<string, { at: number; search: Topic[]; ads: Topic[] }>();
export const forgetTopics = (pid?: string) => (pid ? cache.delete(pid) : cache.clear());

/**
 * The project's Google Search and Google Ads topics without a post in the last 30 days. Reading them is slow (the Ads
 * API, the raw events), so they're kept for 10 minutes; the repeat rule is applied each time. A source that fails is
 * left out, with a warning: posts can still be written from the others.
 */
export async function otherTopics(pid: string, since: Date, now = Date.now()): Promise<{ search: Topic[]; ads: Topic[] }> {
  let c = cache.get(pid);
  if (!c || now - c.at > CACHE_MS) {
    const [s, origin] = await Promise.all([aiSettings(pid), siteOrigin(pid)]);
    const host = origin ? new URL(origin).hostname.replace(/^www\./, '').split('.')[0] : '';
    const exclude = wordPattern([s.brand, host, ...s.competitors.flatMap((x) => [x.name, ...x.aliases])]);
    const warn = (source: string) => (err: unknown) => {
      console.warn(JSON.stringify({ msg: 'outreach topics failed', projectId: pid, source, error: String(err).slice(0, 300) }));
      return [] as Topic[];
    };
    const [search, ads] = await Promise.all([searchTopics(pid, exclude).catch(warn('google_search')), adsTopics(pid, now).catch(warn('google_ads'))]);
    cache.set(pid, (c = { at: now, search, ads }));
  }
  const keys = [...c.search, ...c.ads].map((t) => t.key);
  const recent = keys.length
    ? new Set((await query<{ topic_key: string }>(
      'SELECT DISTINCT topic_key FROM outreach_posts WHERE project_id = $1 AND topic_key = ANY($2::text[]) AND created_at > $3', [pid, keys, since])).map((r) => r.topic_key))
    : new Set<string>();
  const fresh = (ts: Topic[], prefix: string) => ts.filter((t) => !recent.has(t.key)).map((t, i) => ({ ...t, id: `${prefix}${i + 1}` }));
  return { search: fresh(c.search, 'gs'), ads: fresh(c.ads, 'ga') };
}

/** Up to `max` of each source in turn, so a batch covers every source that has something. */
export function interleave<T>(lists: T[][], max: number): T[] {
  const out: T[] = [];
  for (let i = 0; out.length < max && lists.some((l) => i < l.length); i++) {
    for (const l of lists) if (i < l.length && out.length < max) out.push(l[i]);
  }
  return out;
}
