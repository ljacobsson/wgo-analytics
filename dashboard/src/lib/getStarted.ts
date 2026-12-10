import { useSyncExternalStore } from 'react';

/**
 * What someone did with a project's Get started steps, per browser: steps they skipped ("Not now"), steps WGO can't
 * see for itself that they marked as done (source maps, MCP), and whether the guide is handled. While it isn't, the
 * menu shows Get started on top, highlighted, with the steps left; once handled it moves down next to Settings and
 * stops asking the API about every step.
 */
export interface GuideState {
  skipped: string[];
  marked: string[];
  handled: boolean;
}

const KEY = (pid: string) => `wgo.getStarted.${pid}`;
const EVENT = 'wgo-get-started';
const EMPTY: GuideState = { skipped: [], marked: [], handled: false };

// useSyncExternalStore needs the same object back while nothing changed
const cache = new Map<string, { raw: string | null; state: GuideState }>();

function read(pid: string): GuideState {
  let raw: string | null = null;
  try { raw = localStorage.getItem(KEY(pid)); } catch { /* private mode */ }
  const hit = cache.get(pid);
  if (hit && hit.raw === raw) return hit.state;
  let state = EMPTY;
  try {
    const v = JSON.parse(raw ?? 'null') as Partial<GuideState> | null;
    if (v && typeof v === 'object') {
      state = {
        skipped: Array.isArray(v.skipped) ? v.skipped.filter((s) => typeof s === 'string') : [],
        marked: Array.isArray(v.marked) ? v.marked.filter((s) => typeof s === 'string') : [],
        handled: v.handled === true,
      };
    }
  } catch { /* unreadable: start over */ }
  cache.set(pid, { raw, state });
  return state;
}

function write(pid: string, next: GuideState): void {
  try { localStorage.setItem(KEY(pid), JSON.stringify(next)); } catch { /* private mode: nothing to remember */ }
  window.dispatchEvent(new Event(EVENT));
}

const without = (list: string[], id: string) => list.filter((x) => x !== id);

/** "Not now": the step counts as handled. Taking it back also brings the guide back to the top of the menu. */
export const skipStep = (pid: string, id: string) => { const s = read(pid); write(pid, { ...s, skipped: [...without(s.skipped, id), id] }); };
/** For steps WGO can't check itself. */
export const markStep = (pid: string, id: string) => { const s = read(pid); write(pid, { ...s, marked: [...without(s.marked, id), id] }); };
export const undoStep = (pid: string, id: string) => { const s = read(pid); write(pid, { skipped: without(s.skipped, id), marked: without(s.marked, id), handled: false }); };
export const setHandled = (pid: string, handled: boolean) => { const s = read(pid); if (s.handled !== handled) write(pid, { ...s, handled }); };

const subscribe = (cb: () => void) => {
  window.addEventListener(EVENT, cb);
  window.addEventListener('storage', cb); // other tabs
  return () => { window.removeEventListener(EVENT, cb); window.removeEventListener('storage', cb); };
};

export const useGuideState = (pid: string) => useSyncExternalStore(subscribe, () => read(pid));
