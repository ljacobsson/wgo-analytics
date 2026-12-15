import { randomUUID } from 'node:crypto';
import type { Model } from '@strands-agents/sdk';
import { MAX_WATCHED_COMPETITORS, type CompetitorSuggestion, type CompetitorWatchState } from '../../contract';
import { redactSecrets } from '../aiSearch/redact';
import { execute, query } from '../db';
import { estimateCost, makeModel, type Usage } from '../fixAgent/agent';
import { effectiveConfig, type EffectiveConfig } from '../fixConfig';
import { HttpError } from '../http';
import { isUuid } from '../projects';
import { fetchText as liveFetch, type FetchText } from '../siteReview/browser';
import { siteOrigin } from '../siteReviews';
import {
  addCompetitor, competitorRows, DAY, dispatch, fitsCap, getState, notReady, originOf, sameOrigin, SUGGEST_MS, syncAiSearch, toBatch,
  type SuggestionBatchRow,
} from '.';
import { brandOf } from './check';
import { htmlText } from './pages';
import { SUGGEST_ESTIMATE, suggestCompetitors } from './prompt';

/**
 * Suggested competitors (owners ask for them on the Competitors page). Two sources: businesses AI search's answers name
 * that aren't competitors yet and have a site of their own (no model call), and the agents' model's suggestions from the
 * brand's description, its own pages and its company context (one call, in SiteReviewFunction, mode
 * 'competitor_suggest'). WGO keeps one only when its home page loads, it isn't the brand's own site, and it isn't
 * watched, suggested before or dismissed.
 */

const MAX_PER_DAY = 5;
const COUNT = 6;
const CALL_MS = 3 * 60_000;

/** POST …/competitors/suggestions (owners) */
export async function startSuggestions(pid: string, email: string, now = Date.now()) {
  const reason = await notReady(pid);
  if (reason) throw new HttpError(409, reason);
  const recent = await query<SuggestionBatchRow>('SELECT * FROM competitor_suggestions WHERE project_id = $1 AND created_at > $2', [pid, new Date(now - DAY)]);
  if (recent.some((r) => (r.status === 'queued' || r.status === 'running') && now - r.created_at.getTime() < SUGGEST_MS)) throw new HttpError(409, 'Suggestions are on their way already');
  if (recent.length >= MAX_PER_DAY) throw new HttpError(429, `At most ${MAX_PER_DAY} suggestion rounds a day. Try again tomorrow`);
  const id = randomUUID();
  await execute(`INSERT INTO competitor_suggestions (project_id, id, status, requested_by, created_at) VALUES ($1, $2, 'queued', $3, $4)`, [pid, id, email, new Date(now)]);
  try {
    await dispatch('competitor_suggest', pid, id);
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'starting competitor suggestions failed', projectId: pid, error: String(err) }));
    await execute(`UPDATE competitor_suggestions SET status = 'failed', error = 'Couldn’t start', finished_at = now() WHERE project_id = $1 AND id = $2`, [pid, id]);
  }
  const [r] = await query<SuggestionBatchRow>('SELECT * FROM competitor_suggestions WHERE project_id = $1 AND id = $2', [pid, id]);
  return toBatch(r, now);
}

export interface Deps { model: (cfg: EffectiveConfig) => Model | Promise<Model>; fetch: FetchText }
const DEFAULT_DEPS: Deps = { model: makeModel, fetch: liveFetch };

/** One batch, in SiteReviewFunction. Never throws. */
export async function runSuggestions(pid: string, id: string, deps: Deps = DEFAULT_DEPS): Promise<void> {
  const claimed = await execute(`UPDATE competitor_suggestions SET status = 'running' WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, id]);
  if (!claimed) return;
  try {
    await suggest(pid, id, deps);
  } catch (err) {
    console.error('competitor suggestions failed', redactSecrets(String(err)));
    await end(pid, id, { suggestions: [], dropped: 0, costUsd: null, error: 'Suggesting failed' });
  }
}

async function end(pid: string, id: string, b: { suggestions: CompetitorSuggestion[]; dropped: number; costUsd: number | null; error: string | null }): Promise<void> {
  await execute(
    `UPDATE competitor_suggestions SET status = $3, suggestions = $4::jsonb, dropped = $5, cost_usd = $6, error = $7, finished_at = now()
      WHERE project_id = $1 AND id = $2 AND status IN ('queued', 'running')`,
    [pid, id, b.error && !b.suggestions.length ? 'failed' : 'done', JSON.stringify(b.suggestions), b.dropped, b.costUsd, b.error ? redactSecrets(b.error).slice(0, 300) : null]);
}

async function suggest(pid: string, id: string, deps: Deps): Promise<void> {
  await syncAiSearch(pid);
  const [rows, own, past, [ai]] = await Promise.all([
    competitorRows(pid, true), siteOrigin(pid),
    query<SuggestionBatchRow>('SELECT * FROM competitor_suggestions WHERE project_id = $1 AND id <> $2 AND suggestions IS NOT NULL ORDER BY created_at DESC LIMIT 20', [pid, id]),
    query<{ competitors: Array<{ name: string; domains?: string[] }> | null }>('SELECT competitors FROM ai_search_settings WHERE project_id = $1', [pid]).catch(() => []),
  ]);
  // not again: watched or removed, AI search's, and suggested before (open, added or dismissed)
  const before = past.flatMap((b) => b.suggestions ?? []);
  const known = [
    ...rows.map((r) => ({ name: r.name, origin: r.origin as string | null })),
    ...(ai?.competitors ?? []).map((c) => ({ name: c.name, origin: (c.domains ?? []).map(originOf).find(Boolean) ?? null })),
    ...before.map((s) => ({ name: s.name, origin: s.origin as string | null })),
  ];
  const isKnown = (name: string, origin: string) => known.some((k) => (k.origin && sameOrigin(k.origin, origin)) || k.name.toLowerCase() === name.toLowerCase()) || (!!own && sameOrigin(own, origin));

  const out: CompetitorSuggestion[] = [];
  let dropped = 0;
  /** Keep a suggestion when its home page loads as HTML (its title is shown with it). */
  const vet = async (name: string, site: string, why: string, source: CompetitorSuggestion['source']) => {
    const origin = originOf(site);
    if (!origin || isKnown(name, origin) || out.some((o) => sameOrigin(o.origin, origin))) { dropped++; return; }
    const home = await deps.fetch(`${origin}/`, { maxBytes: 1_000_000 });
    if (home.status < 200 || home.status >= 300 || !/html/i.test(home.contentType ?? '') || !home.text) { dropped++; return; }
    let final = origin;
    try { final = new URL(home.finalUrl).origin; } catch { /* the one asked */ }
    if (own && sameOrigin(own, final)) { dropped++; return; }
    out.push({ id: randomUUID(), name, origin: final, why, title: htmlText(home.text, home.finalUrl).title?.slice(0, 160) ?? null, source, status: 'open' });
  };

  // AI search's answers: businesses they name, with a site, that aren't competitors yet
  const named = await query<{ name: string; domains: string[] | null; answers: number; total: number }>(
    `SELECT name, domains, answers, total FROM ai_search_competitor_suggestions WHERE project_id = $1 AND status = 'open' ORDER BY seen_at DESC, answers DESC LIMIT 10`, [pid]).catch(() => []);
  for (const n of named) {
    const d = (n.domains ?? [])[0];
    if (d) await vet(n.name, d, `AI assistants name them in ${n.answers} of ${n.total} answers to your AI search questions.`, 'ai_answers');
  }

  const cfg = await effectiveConfig(pid);
  const per = estimateCost(cfg.modelId, SUGGEST_ESTIMATE) ?? 0;
  if (!(await fitsCap(pid, per))) {
    return end(pid, id, { suggestions: out, dropped, costUsd: null, error: out.length ? null : 'This month’s cap for competitor watch was reached' });
  }
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let error: string | null = null;
  try {
    const brand = await brandOf(pid, [], deps.fetch);
    const res = await suggestCompetitors(await deps.model(cfg), {
      brand, known, answers: named.map((n) => ({ name: n.name, domains: n.domains ?? [] })), count: COUNT,
    }, AbortSignal.timeout(CALL_MS));
    usage = res.usage;
    if (!res.result) error = 'The model didn’t suggest any';
    for (const s of res.result ?? []) {
      if (out.filter((o) => o.source === 'model').length >= COUNT) break;
      await vet(s.name, s.website, s.why, 'model');
    }
  } catch (err) {
    error = `The model couldn’t be used: ${err instanceof Error ? err.message : String(err)}`;
    console.error('competitor suggestions failed', redactSecrets(error));
  }
  const spent = estimateCost(cfg.modelId, usage);
  await end(pid, id, { suggestions: out, dropped, costUsd: spent == null ? null : Math.round(spent * 1e6) / 1e6, error: out.length ? null : error ?? 'No competitor whose site loads was found' });
}

async function batchWith(pid: string, sid: string): Promise<{ row: SuggestionBatchRow; s: CompetitorSuggestion }> {
  const rows = isUuid(sid) ? await query<SuggestionBatchRow>('SELECT * FROM competitor_suggestions WHERE project_id = $1 ORDER BY created_at DESC LIMIT 20', [pid]) : [];
  for (const row of rows) {
    const s = (row.suggestions ?? []).find((x) => x.id === sid);
    if (s) {
      if (s.status !== 'open') throw new HttpError(409, `That suggestion was ${s.status} already`);
      return { row, s };
    }
  }
  throw new HttpError(404, 'Suggestion not found');
}

async function decide(pid: string, row: SuggestionBatchRow, sid: string, status: CompetitorSuggestion['status']): Promise<void> {
  const next = (row.suggestions ?? []).map((x) => (x.id === sid ? { ...x, status } : x));
  await execute('UPDATE competitor_suggestions SET suggestions = $3::jsonb WHERE project_id = $1 AND id = $2', [pid, row.id, JSON.stringify(next)]);
}

/** POST …/competitors/suggestions/{sid}/accept (owners): watched from the next check. */
export async function acceptSuggestion(pid: string, sid: string, email: string): Promise<CompetitorWatchState> {
  const { row, s } = await batchWith(pid, sid);
  if ((await competitorRows(pid)).length >= MAX_WATCHED_COMPETITORS) throw new HttpError(409, `A project watches at most ${MAX_WATCHED_COMPETITORS} competitors: remove one first`);
  await addCompetitor(pid, email, { name: s.name, url: s.origin }, 'suggested');
  await decide(pid, row, sid, 'added');
  return getState(pid, true);
}

/** POST …/competitors/suggestions/{sid}/dismiss (owners): not suggested again. */
export async function dismissSuggestion(pid: string, sid: string): Promise<CompetitorWatchState> {
  const { row } = await batchWith(pid, sid);
  await decide(pid, row, sid, 'dismissed');
  return getState(pid, true);
}
