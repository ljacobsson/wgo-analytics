import { createContext } from 'react';
import type { DemoState } from '../api/contract';
import type { TimeRange } from './time';

/**
 * Instant Demo: the dashboard opened at #/demo/<token> shows a temporary demo project, read-only (demo/DemoApp.tsx).
 * The token is a kiosk token, so the API client and the live socket treat it like one (lib/kiosk.ts KIOSK_API_TOKEN).
 *
 * It is read once at load and kept in sessionStorage, so a reload of any later hash (the hash is replaced by the demo
 * project's own routes) still opens the demo in that tab, and only in that tab. It is never put in another URL and
 * never logged.
 */
const TOKEN_RE = /^ks_[A-Za-z0-9]{40}$/;
const KEY = 'wgo.demoToken';

/** True when the page was opened on a demo link, even one with a malformed token (it shows "expired"). */
export const DEMO_LINK = /^#\/demo\//.test(window.location.hash);

function readToken(): string | null {
  if (/^#\/kiosk\//.test(window.location.hash)) return null;
  const fromHash = window.location.hash.match(/^#\/demo\/([^/?#]+)/)?.[1];
  const ok = (t: string | null | undefined): t is string => !!t && TOKEN_RE.test(t);
  try {
    if (fromHash) {
      if (!ok(fromHash)) { sessionStorage.removeItem(KEY); return null; }
      sessionStorage.setItem(KEY, fromHash);
      return fromHash;
    }
    const stored = sessionStorage.getItem(KEY);
    return ok(stored) ? stored : null;
  } catch {
    return ok(fromHash) ? fromHash : null; // storage blocked: works until the hash changes
  }
}

export const DEMO_TOKEN: string | null = readToken();
export const isDemo = () => DEMO_TOKEN !== null || DEMO_LINK;

export function clearDemoToken() {
  try { sessionStorage.removeItem(KEY); } catch { /* nothing stored */ }
}

/** The pages a demo shows; everything else is hidden from the menu and sent back to the overview. */
export const DEMO_PAGES = ['overview', 'report', 'live', 'events', 'clicks', 'recordings', 'flows', 'goals', 'errors', 'network'] as const;
export const isDemoPage = (page: string): boolean => (DEMO_PAGES as readonly string[]).includes(page);
export const DEMO_RANGE = '1h';

/**
 * What the shell needs to know about the run: `active` while the visitors are still browsing, and the time window
 * every page shows instead of the time picker's (`range`): a finished run's own window, or on a shared replay the
 * run up to the replay's position (demo/replay.ts).
 */
export const DemoCtx = createContext<{ state: DemoState | null; active: boolean; range?: TimeRange; replay?: ReplayClock } | null>(null);

/** A shared replay's position: the run plays back at its own speed from `t0` to `t1` (epoch ms), then holds. */
export interface ReplayClock {
  t0: number;
  t1: number;
  /** where the replay is now (between t0 and t1) */
  at: () => number;
  /** starts it over */
  restart: () => void;
  /** changes when it starts over */
  round: number;
}
