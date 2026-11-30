import * as A from '../analytics';
import { flaggedSql } from '../filters';
import { frustration, scrollmap } from '../frustration';
import { goalFunnel } from '../funnel';
import { conversions } from '../goals';
import { inList, rawQuery } from '../store/duck';

/**
 * What visitors do on each page, for site reviews: the numbers the checks and the agent weigh pages by. Human
 * traffic only (bots and development traffic left out, like the dashboard), over the 14 days before the review.
 */

export const TRAFFIC_DAYS = 14;

export interface PageTraffic {
  path: string;
  views: number;
  sessions: number;
  entries: number; // page views that started a session
  exits: number; // page views that ended one
  bounces: number; // sessions that viewed only this page
  mobile: number; // page views on phones
  vitals: { samples: number; lcp: number | null; inp: number | null; cls: number | null };
  errors: number; // JavaScript errors on the page
  httpErrors: number; // failed requests from the page
  rageClicks: number;
  deadClicks: number;
}

export const trafficWindow = (now = Date.now()) => ({ from: new Date(now - TRAFFIC_DAYS * 86400e3), to: new Date(now) });

/** The most viewed paths with their pageviews (the crawl's seeds and its order). */
export async function topPaths(pid: string, now = Date.now(), limit = 200): Promise<Map<string, number>> {
  const w = trafficWindow(now);
  const rows = await A.pages(pid, { from: w.from.toISOString(), to: w.to.toISOString(), limit: String(limit) });
  return new Map(rows.map((r) => [r.path, r.views]));
}

/** Per-page numbers for `paths` (a query string on a path is ignored: pageviews are stored by path). */
export async function pageTraffic(pid: string, paths: string[], now = Date.now()): Promise<Map<string, PageTraffic>> {
  const out = new Map<string, PageTraffic>();
  const bare = [...new Set(paths.map((p) => p.split('?')[0]))];
  if (!bare.length) return out;
  const w = trafficWindow(now);
  const human = flaggedSql({});
  const p1: unknown[] = [pid, w.from, w.to];
  const list1 = inList(p1, bare);
  const views = await rawQuery<{ path: string; views: number; sessions: number; entries: number; exits: number; bounces: number; mobile: number }>(pid, w,
    `WITH pv AS (
       SELECT path, session_id, device,
              row_number() OVER (PARTITION BY session_id ORDER BY ts) AS i, count(*) OVER (PARTITION BY session_id) AS n
         FROM events WHERE project_id = $1 AND type = 'pageview' AND ts >= $2 AND ts < $3 AND session_id IS NOT NULL${human})
     SELECT path, count(*)::int AS views, count(DISTINCT session_id)::int AS sessions,
            count(*) FILTER (WHERE i = 1)::int AS entries, count(*) FILTER (WHERE i = n)::int AS exits,
            count(*) FILTER (WHERE n = 1)::int AS bounces, count(*) FILTER (WHERE device = 'mobile')::int AS mobile
       FROM pv WHERE path IN ${list1} GROUP BY path`,
    p1,
  );
  const p2: unknown[] = [pid, w.from, w.to];
  const list2 = inList(p2, bare);
  const pct = (k: string) => `percentile_cont(0.75) WITHIN GROUP (ORDER BY (props->>'${k}')::float8) FILTER (WHERE type = 'vitals') AS ${k}`;
  const other = await rawQuery<{ path: string; vitals: number; lcp: number | null; inp: number | null; cls: number | null; errors: number; http: number; rage: number; dead: number }>(pid, w,
    `SELECT path, count(*) FILTER (WHERE type = 'vitals')::int AS vitals, ${['lcp', 'inp', 'cls'].map(pct).join(', ')},
            count(*) FILTER (WHERE type = 'error')::int AS errors, count(*) FILTER (WHERE type = 'http_error')::int AS http,
            count(*) FILTER (WHERE type = 'click' AND COALESCE(TRY_CAST(json_extract_string(props, '$.rage') AS DOUBLE), 0) >= 3)::int AS rage,
            count(*) FILTER (WHERE type = 'click' AND json_extract_string(props, '$.dead') = '1')::int AS dead
       FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND type IN ('vitals', 'error', 'http_error', 'click')
        AND path IN ${list2}${human}
      GROUP BY path`,
    p2,
  );
  const byPath = new Map(other.map((o) => [o.path, o]));
  for (const path of bare) {
    const v = views.find((x) => x.path === path);
    const o = byPath.get(path);
    out.set(path, {
      path, views: v?.views ?? 0, sessions: v?.sessions ?? 0, entries: v?.entries ?? 0, exits: v?.exits ?? 0, bounces: v?.bounces ?? 0, mobile: v?.mobile ?? 0,
      vitals: { samples: o?.vitals ?? 0, lcp: num(o?.lcp), inp: num(o?.inp), cls: num(o?.cls) },
      errors: o?.errors ?? 0, httpErrors: o?.http ?? 0, rageClicks: o?.rage ?? 0, deadClicks: o?.dead ?? 0,
    });
  }
  return out;
}

const num = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 1000) / 1000);

/** The deeper look the agent asks for, one page at a time: scroll reach, frustrated clicks, referrers. */
export async function pageDetail(pid: string, path: string, now = Date.now()): Promise<{
  scroll: { views: number; fold: number; reachAt: Array<{ px: number; pct: number }> };
  frustrated: Array<{ target: string; clicks: number; rage: number; dead: number; errors: number }>;
  referrers: Array<{ referrer: string; sessions: number }>;
}> {
  const w = trafficWindow(now);
  const bare = path.split('?')[0];
  const q = { from: w.from.toISOString(), to: w.to.toISOString() };
  const filters = JSON.stringify([{ field: 'path', op: 'eq', value: bare }]);
  const [sm, fr, refs] = await Promise.all([
    scrollmap(pid, { ...q, path: bare }).catch(() => null),
    frustration(pid, { ...q, filters, limit: '10' }).catch(() => []),
    A.breakdown(pid, { ...q, filters, dim: 'referrer' }).catch(() => []),
  ]);
  const reachAt: Array<{ px: number; pct: number }> = [];
  if (sm && sm.views) {
    for (let i = 0; i < sm.reach.length; i += Math.max(1, Math.round(sm.reach.length / 8))) reachAt.push({ px: i * sm.step, pct: Math.round((sm.reach[i] / sm.views) * 100) });
  }
  return {
    scroll: { views: sm?.views ?? 0, fold: sm?.fold ?? 0, reachAt },
    frustrated: fr.map((f) => ({ target: f.alias ?? f.trackName ?? (f.elementText ? `"${f.elementText}" (${f.selector})` : f.selector), clicks: f.clicks, rage: f.rageClicks, dead: f.deadClicks, errors: f.errorClicks })),
    referrers: refs.slice(0, 8).map((r) => ({ referrer: r.key || '(direct)', sessions: r.count })),
  };
}

/**
 * The project's conversion goals over the window: each goal's rate, and for the most converting ones the funnel
 * (sessions per step, where those who stopped left) and the entry pages that convert worst. Null without goals.
 */
export async function goalsSummary(pid: string, now = Date.now()): Promise<unknown | null> {
  const w = trafficWindow(now);
  const q = { from: w.from.toISOString(), to: w.to.toISOString() };
  const c = await conversions(pid, { ...q, series: '0' });
  if (!c.goals.length) return null;
  const top = [...c.goals].sort((a, b) => b.sessions - a.sessions).slice(0, 3);
  const funnels = await Promise.all(top.map((g) => goalFunnel(pid, g.id, q).catch(() => null)));
  return {
    sessions: c.sessions,
    goals: c.goals.map((g) => ({ name: g.name, sessions: g.sessions, rate: c.sessions ? Math.round((g.sessions / c.sessions) * 1000) / 10 : null })),
    funnels: funnels.filter(Boolean).map((f) => ({
      goal: f!.goal.name,
      steps: f!.steps.map((s) => ({ step: s.name, sessions: s.sessions, leftFrom: s.exits.slice(0, 3) })),
      worstEntryPages: f!.dims.entry?.filter((d) => d.sessions >= 10).sort((a, b) => a.rate - b.rate).slice(0, 5).map((d) => ({ page: d.key, sessions: d.sessions, rate: Math.round(d.rate * 1000) / 10 })) ?? [],
    })),
  };
}
