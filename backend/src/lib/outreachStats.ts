import type { OutreachPerformance, OutreachPostPerformance } from '../contract';
import { execute, query } from './db';
import { filtersFrom } from './filters';
import { listGoals, matchedEvents } from './goals';
import { TAG_PLACEHOLDER, toPost, type PostRow } from './outreachPosts';
import { projectRetention } from './retention';
import { rawQuery } from './store/duck';

/**
 * How sent outreach posts did, from WGO's own data: the visits each post's link brought and the goals they reached.
 * Nothing is asked of Buffer. A post's link carries its own tag (utm_content, lib/outreachPosts.ts postTag), so a visit
 * with that tag is the post's. Posts sent before links had the tag are matched by network (utm_source) and landing
 * page: a visit goes to the latest such post sent before it started. Counts are read from raw events and kept as the
 * highest seen (outreach_posts.site), so they outlive the project's raw data retention.
 */

const DAY = 86_400_000;
export const PERFORMANCE_DAYS = 90;
const CAMPAIGN = 'wgo-outreach';

/** outreach_posts.site */
export interface SiteCounts { visits: number; bounced: number; goals: Record<string, number> }
type Row = PostRow & { site: SiteCounts | null };

/** One visit that came through an outreach link. */
export interface OutreachVisit { session_id: string; start: Date; source: string | null; tag: string | null; path: string | null; pages: number }

const norm = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p) || '/';
function parseLink(link: string | null): { tag: string | null; path: string } | null {
  if (!link) return null;
  try {
    const u = new URL(link);
    const tag = u.searchParams.get('utm_content');
    return { tag: tag && tag !== TAG_PLACEHOLDER ? tag : null, path: norm(u.pathname) };
  } catch {
    return null;
  }
}

/** How a post's visits are matched: by its tag, by network and page (sent before links had one), or not at all (no link). */
export const matchedBy = (link: string | null): 'link' | 'page' | null => {
  const l = parseLink(link);
  return !l ? null : l.tag ? 'link' : 'page';
};

/** Which post each visit came through (post id → its session ids). */
export function attribute(posts: Array<Pick<PostRow, 'id' | 'service' | 'link' | 'sent_at'>>, visits: OutreachVisit[]): Map<string, string[]> {
  const byTag = new Map<string, string>();
  const untagged: Array<{ id: string; source: string; path: string; sent: number }> = [];
  for (const p of posts) {
    const l = parseLink(p.link);
    if (!l || !p.sent_at) continue;
    if (l.tag) byTag.set(l.tag, p.id);
    else untagged.push({ id: p.id, source: p.service.toLowerCase(), path: l.path, sent: p.sent_at.getTime() });
  }
  untagged.sort((a, b) => b.sent - a.sent); // latest first
  const out = new Map<string, string[]>();
  const add = (id: string, session: string) => out.set(id, [...(out.get(id) ?? []), session]);
  for (const v of visits) {
    const tagged = v.tag ? byTag.get(v.tag) : undefined;
    if (tagged) { add(tagged, v.session_id); continue; }
    if (v.tag && v.tag !== TAG_PLACEHOLDER) continue; // another tag: a post of another project, or one deleted
    const path = v.path ? norm(v.path) : null;
    const start = v.start.getTime();
    const p = untagged.find((u) => u.source === (v.source ?? '').toLowerCase() && u.path === path && u.sent <= start);
    if (p) add(p.id, v.session_id);
  }
  return out;
}

/** The higher of each count. */
export function mergeCounts(stored: SiteCounts | null, now: SiteCounts): SiteCounts {
  if (!stored) return now;
  const goals: Record<string, number> = { ...stored.goals };
  for (const [id, n] of Object.entries(now.goals)) goals[id] = Math.max(goals[id] ?? 0, n);
  return { visits: Math.max(stored.visits, now.visits), bounced: Math.max(stored.bounced, now.bounced), goals };
}

const same = (a: SiteCounts | null, b: SiteCounts) => !!a && JSON.stringify(a) === JSON.stringify(b);

/** GET …/outreach/performance (members): the posts sent in the last 90 days, newest first, with what they brought. */
export async function performance(pid: string, now = Date.now()): Promise<OutreachPerformance> {
  const [rows, goals, days] = await Promise.all([
    query<Row>(`SELECT * FROM outreach_posts WHERE project_id = $1 AND status = 'sent' AND sent_at > $2 ORDER BY sent_at DESC, id LIMIT 300`,
      [pid, new Date(now - PERFORMANCE_DAYS * DAY)]),
    listGoals(pid),
    projectRetention(pid),
  ]);

  // raw events hold the visits since the retention's start; what's older lives on in the stored (highest) counts
  const linked = rows.filter((r) => r.link && r.sent_at);
  const earliest = Math.min(...linked.map((r) => r.sent_at!.getTime()));
  const from = new Date(Math.max(earliest, now - days * DAY));
  const fresh = new Map<string, SiteCounts>();
  if (linked.length && from.getTime() < now) {
    const span = { from, to: new Date(now) };
    const p = { filters: JSON.stringify([{ field: 'utmCampaign', op: 'eq', value: CAMPAIGN }]) };
    const vp: unknown[] = [pid, span.from, span.to, CAMPAIGN];
    const visits = rawQuery<OutreachVisit>(pid, span,
      `SELECT session_id, min(ts) AS start,
              max(utm_source) FILTER (WHERE utm_campaign = $4) AS source,
              max(utm_content) FILTER (WHERE utm_campaign = $4) AS tag,
              arg_min(path, ts) FILTER (WHERE utm_campaign = $4) AS path,
              count(*)::int AS pages
         FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND type = 'pageview' AND session_id IS NOT NULL${filtersFrom(p, 'events', vp)}
        GROUP BY session_id`,
      vp,
    );
    const gp: unknown[] = [pid, span.from, span.to];
    const reached = goals.length
      ? rawQuery<{ session_id: string; i: number }>(pid, span,
        `SELECT session_id, goal.i AS i ${matchedEvents(goals, gp, filtersFrom(p, 'events', gp))} AND session_id IS NOT NULL GROUP BY 1, 2`, gp)
      : Promise.resolve([]);
    const [vs, gs] = await Promise.all([visits, reached]);
    const pages = new Map(vs.map((v) => [v.session_id, v.pages]));
    const goalsOf = new Map<string, string[]>();
    for (const g of gs) goalsOf.set(g.session_id, [...(goalsOf.get(g.session_id) ?? []), goals[g.i].id]);
    const byPost = attribute(linked, vs.map((v) => ({ ...v, start: new Date(v.start) })));
    for (const r of linked) {
      const sessions = byPost.get(r.id) ?? [];
      const counts: SiteCounts = { visits: sessions.length, bounced: sessions.filter((s) => pages.get(s) === 1).length, goals: {} };
      for (const s of sessions) for (const g of goalsOf.get(s) ?? []) counts.goals[g] = (counts.goals[g] ?? 0) + 1;
      fresh.set(r.id, counts);
    }
  }

  const posts: OutreachPostPerformance[] = [];
  for (const r of rows) {
    const counted = fresh.get(r.id);
    let site = r.site;
    if (counted) {
      const merged = mergeCounts(r.site, counted);
      if (!same(r.site, merged)) await execute('UPDATE outreach_posts SET site = $3::jsonb WHERE project_id = $1 AND id = $2', [pid, r.id, JSON.stringify(merged)]);
      site = merged;
    }
    posts.push({
      post: toPost(r),
      visits: site?.visits ?? 0,
      bounced: site?.bounced ?? 0,
      goals: goals.map((g) => ({ id: g.id, name: g.name, sessions: site?.goals[g.id] ?? 0 })),
      matched: matchedBy(r.link),
    });
  }
  return { posts, goals: goals.length };
}
