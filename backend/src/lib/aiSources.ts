import { AI_SOURCES, type AiSource, type AiSourceId } from '../contract';

/**
 * AI traffic: visits that came from an AI assistant or AI search service (ChatGPT, Claude, Perplexity, Gemini…),
 * recognised at query time from what every pageview already stores: the referrer URL and the utm_source of its URL
 * (lib/events.ts campaignOf). Nothing is classified at ingest, so the list (AI_SOURCES in contract.ts, shared with
 * the dashboard) applies to all stored history and a change to it corrects past data too. AI_SOURCE_PATTERN /
 * aiSourceSql are the DuckDB side of aiSourceOfHost / aiSourceOfUtm; test/aiSources.test.ts keeps them in step.
 *
 * Signals, in order:
 * 1. The referrer host (port and a trailing dot ignored, any subdomain of a listed host). Android apps send
 *    `android-app://<package>/` as referrer, so a package name works as a host.
 * 2. Else utm_source, compared case-insensitively. ChatGPT adds utm_source=chatgpt.com to the links it cites; the
 *    other values are the hosts and names people tag their own links in assistants with.
 *
 * Ambiguous hosts are left out on purpose (see AI_SOURCES). Links copied out of an assistant arrive with no referrer
 * and count as direct. WGO never knows which prompt or answer sent a visit.
 */

export const AI_SOURCE_DEFS: AiSource[] = AI_SOURCES;

const BY_HOST = new Map<string, AiSourceId>(AI_SOURCE_DEFS.flatMap((d) => d.hosts.map((h) => [h, d.id] as const)));
const BY_UTM = new Map<string, AiSourceId>(AI_SOURCE_DEFS.flatMap((d) => d.utmSources.map((u) => [u, d.id] as const)));

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * A host (lower case) ending in a listed host, at a label boundary, with an optional trailing dot and port; group 1
 * is the listed host. Same syntax in JavaScript and DuckDB (RE2).
 */
export const AI_SOURCE_PATTERN = `(?:^|\\.)(${[...BY_HOST.keys()].map(escape).join('|')})\\.?(?::[0-9]*)?$`;
const HOST_RE = new RegExp(AI_SOURCE_PATTERN);

/** The AI source a referrer host belongs to, or null. */
export function aiSourceOfHost(host: string | null | undefined): AiSourceId | null {
  if (!host) return null;
  const m = HOST_RE.exec(host.toLowerCase());
  return m ? BY_HOST.get(m[1]) ?? null : null;
}

/** The AI source a utm_source value names, or null. */
export function aiSourceOfUtm(utmSource: string | null | undefined): AiSourceId | null {
  if (!utmSource) return null;
  return BY_UTM.get(utmSource.trim().toLowerCase()) ?? null;
}

/** A visit's AI source from its landing pageview's external referrer host and utm_source: the referrer first. */
export function aiSourceOf(referrerHost: string | null | undefined, utmSource: string | null | undefined): AiSourceId | null {
  return aiSourceOfHost(referrerHost) ?? aiSourceOfUtm(utmSource);
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

const mapSql = (m: Map<string, string>) => `MAP {${[...m].map(([k, v]) => `${lit(k)}: ${lit(v)}`).join(', ')}}`;

/**
 * DuckDB expression for aiSourceOf over two SQL expressions (a referrer host and a utm_source): the source id, or
 * NULL. The ids and values are constants from the list above, never user input. MAP lookups, not CASE: a CASE with a
 * branch per host made the hourly rollup query several times slower.
 */
export function aiSourceSql(hostExpr: string, utmExpr: string): string {
  return `COALESCE(${mapSql(BY_HOST)}[NULLIF(regexp_extract(lower(${hostExpr}), ${lit(AI_SOURCE_PATTERN)}, 1), '')], `
    + `${mapSql(BY_UTM)}[lower(trim(${utmExpr}))])`;
}

const host = (c: string) => `split_part(${c}, '/', 3)`;

/**
 * The AI source of an `events` row that starts a visit from outside: a pageview whose referrer is another site (or
 * none), by that referrer's host or the pageview's utm_source. NULL for other events and for in-app navigations,
 * which carry the app's own URL as referrer (as VISIT_REFERRER_SQL in lib/filters.ts).
 */
export const PAGEVIEW_AI_SOURCE_SQL =
  `CASE WHEN type = 'pageview' AND (referrer IS NULL OR ${host('referrer')} <> ${host('url')}) THEN ${aiSourceSql(host('referrer'), 'utm_source')} END`;

/** PAGEVIEW_AI_SOURCE_SQL for one event in its API shape (live trigger matching, lib/filterMatch.ts). */
export function pageviewAiSource(e: { type?: unknown; referrer?: unknown; url?: unknown; utmSource?: unknown }): AiSourceId | null {
  if (e.type !== 'pageview') return null;
  const hostOf = (v: unknown) => (typeof v === 'string' ? v.split('/')[2] ?? '' : null);
  const ref = hostOf(e.referrer);
  // split_part(NULL, …) is NULL, and NULL <> x is NULL: a pageview without a url only counts without a referrer
  if (ref !== null && ref === hostOf(e.url)) return null;
  if (ref !== null && typeof e.url !== 'string') return null;
  return aiSourceOf(ref, typeof e.utmSource === 'string' ? e.utmSource : null);
}

/** Display name of a source id ('chatgpt' → 'ChatGPT'); unknown ids as they are. */
export const aiSourceLabel = (id: string): string => AI_SOURCES.find((s) => s.id === id)?.label ?? id;
