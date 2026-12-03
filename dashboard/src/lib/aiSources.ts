import { AI_SOURCES, type AiSourceId } from '../api/contract';

/**
 * The AI assistant a visit came from, with the rules of backend/src/lib/aiSources.ts (which has the tests): the
 * referrer host (any subdomain of a listed host, port and trailing dot ignored), else utm_source. Used on live events
 * the warehouse doesn't have yet, and in mock mode.
 */

const BY_HOST = new Map<string, AiSourceId>(AI_SOURCES.flatMap((s) => s.hosts.map((h) => [h, s.id] as const)));
const BY_UTM = new Map<string, AiSourceId>(AI_SOURCES.flatMap((s) => s.utmSources.map((u) => [u, s.id] as const)));

export function aiSourceOfHost(host: string | null | undefined): AiSourceId | null {
  let h = (host ?? '').toLowerCase().replace(/\.?(:\d*)?$/, '');
  while (h) {
    const hit = BY_HOST.get(h);
    if (hit) return hit;
    const dot = h.indexOf('.');
    h = dot < 0 ? '' : h.slice(dot + 1);
  }
  return null;
}

export const aiSourceOf = (referrerHost: string | null | undefined, utmSource: string | null | undefined): AiSourceId | null =>
  aiSourceOfHost(referrerHost) ?? (utmSource ? BY_UTM.get(utmSource.trim().toLowerCase()) ?? null : null);

/** The AI source of a landing pageview (backend PAGEVIEW_AI_SOURCE_SQL); null for other events and in-app navigations. */
export function pageviewAiSource(e: { type?: unknown; referrer?: unknown; url?: unknown; utmSource?: unknown }): AiSourceId | null {
  if (e.type !== 'pageview') return null;
  const hostOf = (v: unknown) => (typeof v === 'string' ? v.split('/')[2] ?? '' : null);
  const ref = hostOf(e.referrer);
  if (ref !== null && (typeof e.url !== 'string' || ref === hostOf(e.url))) return null;
  return aiSourceOf(ref, typeof e.utmSource === 'string' ? e.utmSource : null);
}

/** 'chatgpt' → 'ChatGPT'; anything else as it is. */
export const aiSourceLabel = (id: string): string => AI_SOURCES.find((s) => s.id === id)?.label ?? id;
