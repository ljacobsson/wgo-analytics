import { useMemo, useSyncExternalStore } from 'react';
import type { NavBadgePage } from '../api/contract';

/**
 * When someone last opened each page that has a menu indicator, per project and browser: the menu counts what
 * arrived after it (GET …/nav-badges). Opening a page marks it seen, and so does leaving it. Pull requests keep their
 * own time (lib/prSeen.ts), because that page marks them as new.
 */
export const NAV_BADGE_PAGES: readonly NavBadgePage[] = ['site-review', 'surveys', 'outreach', 'google-ads', 'ai-search', 'competitors', 'agent-workspace'];
export const isNavBadgePage = (page: string): page is NavBadgePage => (NAV_BADGE_PAGES as readonly string[]).includes(page);

const KEY = (pid: string, page: NavBadgePage) => `wgo.seen.${pid}.${page}`;
const EVENT = 'wgo-nav-seen';

function lastSeen(pid: string, page: NavBadgePage): string | null {
  try { return localStorage.getItem(KEY(pid, page)); } catch { return null; }
}

export function markSeen(pid: string, page: NavBadgePage, at = new Date().toISOString()): void {
  try { localStorage.setItem(KEY(pid, page), at); } catch { /* private mode: nothing to remember */ }
  window.dispatchEvent(new Event(EVENT));
}

const subscribe = (cb: () => void) => {
  window.addEventListener(EVENT, cb);
  window.addEventListener('storage', cb); // other tabs
  return () => { window.removeEventListener(EVENT, cb); window.removeEventListener('storage', cb); };
};

/** The pages' last-seen times, as the query params for nav-badges (a page never opened here is left out). */
export function useSeenParams(pid: string): Record<string, string> {
  // a string snapshot, so it stays the same until a time changes
  const snap = useSyncExternalStore(subscribe, () => JSON.stringify(NAV_BADGE_PAGES.map((p) => lastSeen(pid, p))));
  return useMemo(() => {
    const times = JSON.parse(snap) as Array<string | null>;
    return Object.fromEntries(NAV_BADGE_PAGES.flatMap((p, i) => (times[i] ? [[p, times[i]!]] : [])));
  }, [snap]);
}
