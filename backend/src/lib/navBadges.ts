import type { NavBadgePage, NavBadges } from '../contract';
import { getCompetitorSuggestions } from './aiSearch/competitorScan';
import { query } from './db';

/**
 * The dashboard menu's indicators (GET /api/projects/{pid}/nav-badges): per page, how many things arrived since the
 * caller last opened it (?site-review=ISO&surveys=ISO&…, kept per browser), and what is wrong right now. Each count
 * stops at CAP; the menu shows "99+" above that.
 */
export const NAV_BADGE_PAGES: readonly NavBadgePage[] = ['site-review', 'surveys', 'outreach', 'google-ads', 'ai-search', 'competitors', 'agent-workspace'];
const CAP = 100;
const WEEK = 7 * 86400e3;

/** A page's ?since, or a week ago when it's missing or not a date (a page never opened in this browser). */
function since(q: Record<string, string | undefined>, page: NavBadgePage, now: number): Date {
  const t = Date.parse(q[page] ?? '');
  return new Date(Number.isFinite(t) ? Math.min(t, now) : now - WEEK);
}

const count = async (sql: string, params: unknown[]) =>
  (await query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql} LIMIT ${CAP}) x`, params))[0]?.n ?? 0;

/** Competitor suggestions waiting for a decision that were first suggested since then (the ones AI search shows). */
async function newCompetitorSuggestions(pid: string, from: Date): Promise<number> {
  const fresh = await query<{ id: string }>(
    `SELECT id FROM ai_search_competitor_suggestions WHERE project_id = $1 AND status = 'open' AND created_at > $2 LIMIT ${CAP}`, [pid, from]);
  if (!fresh.length) return 0;
  const ids = new Set(fresh.map((r) => r.id));
  return (await getCompetitorSuggestions(pid)).suggestions.filter((s) => ids.has(s.id)).length;
}

export async function navBadges(pid: string, q: Record<string, string | undefined>, now = Date.now(), email: string | null = null): Promise<NavBadges> {
  const s = (page: NavBadgePage) => since(q, page, now);
  const [siteReview, surveys, outreach, googleAds, aiSearch, competitors, agentWorkspace, uptimeDown] = await Promise.all([
    count(`SELECT 1 FROM site_reviews WHERE project_id = $1 AND status = 'done' AND finished_at > $2`, [pid, s('site-review')]),
    count(`SELECT 1 FROM survey_responses WHERE project_id = $1 AND created_at > $2`, [pid, s('surveys')]),
    count(`SELECT 1 FROM outreach_posts WHERE project_id = $1 AND status = 'open' AND created_at > $2`, [pid, s('outreach')]),
    count(`SELECT 1 FROM google_ads_changes c JOIN google_ads_plans p ON p.project_id = c.project_id AND p.id = c.plan_id
            WHERE c.project_id = $1 AND c.status = 'proposed' AND p.status = 'done' AND p.finished_at > $2`, [pid, s('google-ads')]),
    newCompetitorSuggestions(pid, s('ai-search')),
    // competitor reports with something to read: a digest is only written when competitors changed something (or on a first look)
    count(`SELECT 1 FROM competitor_reports WHERE project_id = $1 AND status = 'done' AND digest IS NOT NULL AND finished_at > $2`, [pid, s('competitors')]),
    // development sessions an assistant or the GitHub Agent added to, of those `email` can see
    count(`SELECT 1 FROM dev_sessions WHERE project_id = $1 AND status <> 'archived' AND last_agent_at > $2 AND (visibility = 'project' OR created_by = $3)`, [pid, s('agent-workspace'), email]),
    count(`SELECT 1 FROM uptime_checks WHERE project_id = $1 AND enabled AND state = 'down'`, [pid]),
  ]);
  return { new: { 'site-review': siteReview, surveys, outreach, 'google-ads': googleAds, 'ai-search': aiSearch, competitors, 'agent-workspace': agentWorkspace }, uptimeDown };
}
