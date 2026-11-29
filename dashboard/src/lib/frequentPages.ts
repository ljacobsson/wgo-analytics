import { useMemo, useSyncExternalStore } from 'react';

/**
 * How often each dashboard page is opened, per browser and across projects: the menu repeats the most visited
 * ones at the top. Counts are halved once they add up to MAX_TOTAL, so a change in habits shows within a few days.
 */
const KEY = 'wgo.pageVisits';
const EVENT = 'wgo-page-visits';
const MAX_TOTAL = 300;
/** A page needs this many visits before it's repeated at the top, so one stray click doesn't put it there. */
const MIN_VISITS = 3;

type Counts = Record<string, number>;

function read(raw: string | null): Counts {
  try {
    const v = JSON.parse(raw ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Counts) : {};
  } catch { return {}; }
}

const rawCounts = () => { try { return localStorage.getItem(KEY); } catch { return null; } };

export function recordVisit(page: string): void {
  const counts = read(rawCounts());
  counts[page] = (counts[page] ?? 0) + 1;
  if (Object.values(counts).reduce((a, b) => a + b, 0) > MAX_TOTAL) {
    for (const k of Object.keys(counts)) {
      counts[k] = Math.floor(counts[k] / 2);
      if (counts[k] === 0) delete counts[k];
    }
  }
  try { localStorage.setItem(KEY, JSON.stringify(counts)); } catch { /* private mode: nothing to remember */ }
  window.dispatchEvent(new Event(EVENT));
}

const subscribe = (cb: () => void) => {
  window.addEventListener(EVENT, cb);
  window.addEventListener('storage', cb); // other tabs
  return () => { window.removeEventListener(EVENT, cb); window.removeEventListener('storage', cb); };
};

/**
 * The `n` most visited of `ids`, in the order they appear in `ids` (the menu's order), so the list doesn't reshuffle
 * as counts change. Ties go to the page higher up in the menu.
 */
export function useFrequentPages(ids: string[], n = 3): string[] {
  const raw = useSyncExternalStore(subscribe, rawCounts);
  const key = ids.join(',');
  return useMemo(() => {
    const counts = read(raw);
    const top = new Set(ids
      .filter((id) => (counts[id] ?? 0) >= MIN_VISITS)
      .map((id, i) => ({ id, i, c: counts[id] }))
      .sort((a, b) => b.c - a.c || a.i - b.i)
      .slice(0, n)
      .map((x) => x.id));
    return ids.filter((id) => top.has(id));
  }, [raw, key, n]); // eslint-disable-line react-hooks/exhaustive-deps
}
