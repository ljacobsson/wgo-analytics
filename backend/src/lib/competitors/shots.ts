import { createHash } from 'node:crypto';
import type { CompetitorChange, CompetitorImportance, CompetitorPage, CompetitorPageRole, CompetitorPriceChange } from '../../contract';
import { execute, query } from '../db';
import { HttpError } from '../http';
import { isUuid } from '../projects';
import type { SiteBrowser } from '../siteReview/browser';
import { location } from '../store/files';
import { dataPrefix } from '.';

/**
 * Screenshots of a competitor's pages, taken by a check (check.ts) after the model read them, for the report's digest
 * (the digest's model places them in its summary). On a first look: the home page and the pages that say most about
 * the business (pricing, products); later: the pages of the most important changes, scrolled to their quote. Desktop,
 * the window's height only. A screenshot that fails is left out; the check never fails for one.
 */

export const MAX_SHOTS = 3;
/** The competitor's latest this many checks keep their screenshots (about the 20 reports the page lists). */
const KEEP_SHOTS = 20;
const SHOT_MS = 90_000;

export const shotPrefix = (pid: string, competitorId: string, checkId: string) => `${dataPrefix(pid)}${competitorId}/shots/${checkId}/`;
export const shotKey = (pid: string, competitorId: string, checkId: string, path: string) =>
  `${shotPrefix(pid, competitorId, checkId)}${createHash('sha1').update(path).digest('hex').slice(0, 16)}.jpg`;

export interface PlannedShot { path: string; url: string; focus: string | null }

const FIRST_LOOK: CompetitorPageRole[] = ['home', 'pricing', 'features', 'customers', 'integrations', 'compare', 'about', 'news', 'other'];
const RANK: Record<CompetitorImportance, number> = { high: 0, medium: 1, low: 2 };

/** Which of a check's pages to screenshot, most telling first: pages that loaded only, one shot a page. */
export function planShots(pages: CompetitorPage[], o: { baseline: boolean; changes: CompetitorChange[]; prices: CompetitorPriceChange[] }, max = MAX_SHOTS): PlannedShot[] {
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error);
  const out: PlannedShot[] = [];
  const add = (p: CompetitorPage | undefined, focus: string | null) => {
    if (p && out.length < max && !out.some((x) => x.path === p.path)) out.push({ path: p.path, url: p.url, focus: focus?.trim() || null });
  };
  if (o.baseline) {
    for (const role of FIRST_LOOK) add(ok.find((p) => p.role === role), null);
    return out;
  }
  const byUrl = (u: string) => ok.find((p) => p.url === u) ?? ok.find((p) => { try { return p.path === new URL(u).pathname; } catch { return false; } });
  // what's on the page now first: a removed item's page no longer shows it
  const changes = [...o.changes].sort((a, b) => Number(a.type === 'removed') - Number(b.type === 'removed') || RANK[a.importance] - RANK[b.importance]);
  for (const c of changes) add(byUrl(c.url), c.type === 'removed' ? null : c.quote);
  for (const pc of o.prices) add(byUrl(pc.url), pc.after[0] ?? null);
  return out;
}

/** Takes the planned screenshots and stores them; the paths shot, with their focus. Never throws. */
export async function takeShots(
  pid: string, competitorId: string, checkId: string, plan: PlannedShot[], open: () => Promise<SiteBrowser>, deadline = Date.now() + SHOT_MS,
): Promise<Map<string, { focus: string | null }>> {
  const shot = new Map<string, { focus: string | null }>();
  if (!plan.length) return shot;
  let browser: SiteBrowser | null = null;
  try {
    browser = await open();
    for (const p of plan) {
      if (Date.now() > deadline) break;
      const r = await browser.render(p.url, { screenshot: true, extract: false, focus: p.focus ?? undefined }).catch(() => null);
      if (!r?.screenshot || r.error || r.status < 200 || r.status >= 400) continue;
      await location().put(shotKey(pid, competitorId, checkId, p.path), r.screenshot);
      shot.set(p.path, { focus: p.focus });
    }
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'competitor screenshots failed', error: String(err).slice(0, 300) }));
  } finally {
    await browser?.close().catch(() => undefined);
  }
  return shot;
}

/** Removes the screenshots of the competitor's checks older than its latest KEEP_SHOTS. */
export async function pruneShots(pid: string, competitorId: string): Promise<void> {
  const old = await query<{ id: string; pages: CompetitorPage[] | null }>(
    `SELECT id, pages FROM competitor_checks WHERE project_id = $1 AND competitor_id = $2 AND status IN ('done', 'failed')
      ORDER BY created_at DESC OFFSET ${KEEP_SHOTS} LIMIT 50`, [pid, competitorId]);
  for (const o of old.filter((x) => x.pages?.some((p) => p.shot))) {
    const files = await location().list(shotPrefix(pid, competitorId, o.id)).catch(() => []);
    if (files.length) await location().remove(files.map((f) => f.key)).catch(() => undefined);
    const pages = o.pages!.map((p) => ({ ...p, shot: null }));
    await execute('UPDATE competitor_checks SET pages = $3::jsonb WHERE project_id = $1 AND id = $2', [pid, o.id, JSON.stringify(pages)]);
  }
}

/** GET …/competitors/checks/{id}/shot?path=/pricing (members): the screenshot as a data URL. */
export async function getShot(pid: string, checkId: string, path: string | undefined): Promise<{ image: string }> {
  if (!path || !path.startsWith('/') || path.length > 400) throw new HttpError(400, 'path must be a page path');
  const [r] = isUuid(checkId)
    ? await query<{ competitor_id: string; pages: CompetitorPage[] | null }>('SELECT competitor_id, pages FROM competitor_checks WHERE project_id = $1 AND id = $2', [pid, checkId])
    : [];
  if (!r?.pages?.some((p) => p.path === path && p.shot)) throw new HttpError(404, 'No screenshot of that page');
  const bytes = await location().get(shotKey(pid, r.competitor_id, checkId, path)).catch(() => null);
  if (!bytes) throw new HttpError(404, 'No screenshot of that page');
  return { image: 'data:image/jpeg;base64,' + Buffer.from(bytes).toString('base64') };
}
