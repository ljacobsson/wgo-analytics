/** Google Ads' numbers per project and window, for 10 minutes (a report and a plan right after it share them). */
const TTL_MS = 10 * 60_000;
const cache = new Map<string, { exp: number; value: Promise<unknown> }>();

export function cached<T>(pid: string, key: string, load: () => Promise<T>): Promise<T> {
  const k = `${pid}|${key}`;
  const hit = cache.get(k);
  if (hit && hit.exp > Date.now()) return hit.value as Promise<T>;
  const value = load();
  cache.set(k, { exp: Date.now() + TTL_MS, value });
  value.catch(() => cache.delete(k)); // a failure isn't kept
  return value;
}

/** After a change in Google Ads (a budget, a status, the URL suffix): the next report reads it again. */
export function forgetAds(pid: string): void {
  for (const k of cache.keys()) if (k.startsWith(`${pid}|`)) cache.delete(k);
}
