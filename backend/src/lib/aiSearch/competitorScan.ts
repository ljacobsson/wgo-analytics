import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { Model } from '@strands-agents/sdk';
import type { AiCompetitor, AiCompetitorScan, AiCompetitorSuggestion, AiCompetitorSuggestions, AiSearchSettings } from '../../contract';
import { execute, query } from '../db';
import { stableUuid } from '../events';
import { estimateCost, makeModel, type Usage } from '../fixAgent/agent';
import { effectiveConfig, type EffectiveConfig } from '../fixConfig';
import { HttpError } from '../http';
import { aiSearchOn } from '../installSettings';
import { isUuid } from '../projects';
import { forgetFileLists } from '../store/cache';
import { inList, rawQuery } from '../store/duck';
import { reserveProjectUsd, settleProject } from './budget';
import { monthOf } from './install';
import { latest, latestCitations } from './metrics';
import { redactSecrets } from './redact';
import { known, SCAN_ESTIMATE, scanAnswers, type Found, type Named, type ScanAnswer } from './scan';
import { getSettings } from './settings';

/**
 * Suggested competitors: after each finished run (done or partial), the monitor hands its answers to
 * SiteReviewFunction (mode 'ai_competitors'), where the agents' model reads them for businesses that aren't the brand
 * or a competitor in Setup (scan.ts). Each run is scanned once: the monitor claims it (scanned_at) and the result is
 * kept on it (scan). Its estimate is reserved against the project's cap first and settled to what it cost; at the cap
 * the scan is skipped.
 *
 * What's found is one row per business (ai_search_competitor_suggestions), updated by each run that finds it again.
 * The dashboard shows the open ones of the latest scan that found any; accepting one adds it to the settings'
 * competitors, and an accepted or dismissed one isn't suggested again (the model is told about them, and WGO drops
 * them).
 */

const DAY = 86_400_000;
/** A claimed run whose scan didn't end after this lost its function. */
export const SCAN_MS = 15 * 60_000;
const CALL_MS = 5 * 60_000;

interface RunRow { id: string; status: string; finished_at: Date | null; scanned_at: Date | null; scan: Omit<AiCompetitorScan, 'runId'> | null }
interface SettingsRow {
  enabled: boolean; brand: string | null; aliases: string[] | null; domains: string[] | null; description: string | null; segments: string | null;
  competitors: AiCompetitor[] | null; suggest_competitors: boolean | null;
}
interface SuggestionRow {
  project_id: string; id: string; name: string; aliases: string[] | null; domains: string[] | null; answers: number; total: number;
  evidence: AiCompetitorSuggestion['evidence'] | null; run_id: string; status: 'open' | 'added' | 'dismissed'; seen_at: Date;
}

const named = (s: SettingsRow) => ({
  brand: { name: s.brand ?? '', aliases: s.aliases ?? [], domains: s.domains ?? [], description: s.description ?? '', segments: s.segments ?? '' },
  competitors: (s.competitors ?? []).map((c): Named => ({ name: c.name, aliases: c.aliases, domains: c.domains })),
});

// ---------------------------------------------------------------- handing scans over

/**
 * From the monitor, each minute: each project's latest run that finished in the last day and wasn't scanned yet is
 * scanned, when the project has a brand and suggestions on. Claiming it claims the project's earlier unscanned runs
 * too, so only the latest is read.
 */
export async function dispatchScans(now = Date.now()): Promise<number> {
  if (!(await aiSearchOn())) return 0;
  const rows = await query<{ project_id: string; id: string; finished_at: Date }>(
    `SELECT r.project_id, r.id, r.finished_at FROM ai_search_runs r JOIN ai_search_settings s ON s.project_id = r.project_id
      WHERE r.status IN ('done', 'partial') AND r.scanned_at IS NULL AND r.finished_at > $1
        AND s.enabled AND s.brand IS NOT NULL AND s.suggest_competitors IS NOT FALSE
      ORDER BY r.finished_at DESC`, [new Date(now - DAY)]);
  const latestRun = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latestRun.has(r.project_id)) latestRun.set(r.project_id, r);
  let n = 0;
  for (const r of latestRun.values()) {
    const claimed = await execute(
      `UPDATE ai_search_runs SET scanned_at = $3 WHERE project_id = $1 AND status IN ('done', 'partial') AND scanned_at IS NULL AND finished_at <= $2`,
      [r.project_id, r.finished_at, new Date(now)]);
    if (!claimed) continue;
    try {
      await dispatch(r.project_id, r.id);
      n++;
    } catch (err) {
      console.warn(JSON.stringify({ msg: 'handing over an ai search competitor scan failed', projectId: r.project_id, run: r.id, error: String(err) }));
      await end(r.project_id, r.id, { status: 'failed', found: 0, costUsd: null, error: 'Couldn’t start' });
    }
  }
  return n;
}

let lambda: LambdaClient | undefined;
/** Hand a run's scan to SiteReviewFunction (async); locally, without the function, it runs in this process. */
async function dispatch(projectId: string, runId: string): Promise<void> {
  const fn = process.env.SITE_REVIEW_FUNCTION;
  if (!fn) {
    void runCompetitorScan(projectId, runId).catch((err) => console.error('ai search competitor scan failed', redactSecrets(String(err))));
    return;
  }
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ mode: 'ai_competitors', projectId, id: runId })) }));
}

/** Keep how a run's scan ended, once. */
async function end(pid: string, runId: string, scan: Omit<AiCompetitorScan, 'runId' | 'at'>): Promise<void> {
  const error = scan.error ? redactSecrets(scan.error).slice(0, 300) : null;
  await execute('UPDATE ai_search_runs SET scan = $3::jsonb WHERE project_id = $1 AND id = $2 AND scan IS NULL',
    [pid, runId, JSON.stringify({ ...scan, error, at: new Date().toISOString() })]);
}

// ---------------------------------------------------------------- scanning a run

/** Seam for tests: the model. */
export interface Deps { model: (cfg: EffectiveConfig) => Model | Promise<Model> }
const DEFAULT_DEPS: Deps = { model: makeModel };

/** One run's scan, in SiteReviewFunction. */
export async function runCompetitorScan(pid: string, runId: string, deps: Deps = DEFAULT_DEPS): Promise<void> {
  const [run] = await query<RunRow>('SELECT id, status, finished_at, scanned_at, scan FROM ai_search_runs WHERE project_id = $1 AND id = $2', [pid, runId]);
  if (!run || run.scan || !run.finished_at) return;
  const [s] = await query<SettingsRow>(
    'SELECT enabled, brand, aliases, domains, description, segments, competitors, suggest_competitors FROM ai_search_settings WHERE project_id = $1', [pid]);
  if (!(await aiSearchOn()) || !s?.enabled) return end(pid, runId, { status: 'skipped', found: 0, costUsd: null, error: 'AI search was turned off' });
  if (!s.brand) return end(pid, runId, { status: 'skipped', found: 0, costUsd: null, error: 'The brand isn’t named in Setup' });
  if (s.suggest_competitors === false) return end(pid, runId, { status: 'skipped', found: 0, costUsd: null, error: 'Suggesting competitors was turned off' });

  // the run's answers were written moments ago
  forgetFileLists();
  const answers = await runAnswers(pid, run);
  if (!answers.length) return end(pid, runId, { status: 'skipped', found: 0, costUsd: null, error: 'The run has no answers to read' });
  const excluded = (await query<Pick<SuggestionRow, 'name' | 'aliases' | 'domains'>>(
    `SELECT name, aliases, domains FROM ai_search_competitor_suggestions WHERE project_id = $1 AND status <> 'open'`, [pid]))
    .map((r): Named => ({ name: r.name, aliases: r.aliases ?? [], domains: r.domains ?? [] }));

  const cfg = await effectiveConfig(pid);
  const per = estimateCost(cfg.modelId, SCAN_ESTIMATE) ?? 0;
  const month = monthOf(Date.now());
  if (per && !(await reserveProjectUsd(pid, per, Date.now()))) {
    return end(pid, runId, { status: 'skipped', found: 0, costUsd: null, error: 'The project’s monthly cap was reached' });
  }
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let found: Found[] | null = null;
  let error: string | null = null;
  try {
    const out = await scanAnswers(await deps.model(cfg), { ...named(s), excluded, answers }, AbortSignal.timeout(CALL_MS));
    usage = out.usage;
    found = out.result;
    if (!found) error = 'The model didn’t list any businesses';
  } catch (err) {
    // a model error can echo a key (the Claude API's): logged redacted, like what's stored
    error = `The model couldn’t be used: ${err instanceof Error ? err.message : String(err)}`;
    console.error('ai search competitor scan failed', redactSecrets(error));
  }
  const spent = estimateCost(cfg.modelId, usage);
  await settleProject(pid, month, (spent ?? 0) - per);
  const costUsd = spent == null ? null : Math.round(spent * 1e6) / 1e6;
  if (!found) return end(pid, runId, { status: 'failed', found: 0, costUsd, error });

  const seen = new Date();
  for (const f of found) {
    await execute(
      `INSERT INTO ai_search_competitor_suggestions (project_id, id, name, aliases, domains, answers, total, evidence, run_id, status, seen_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8::jsonb, $9, 'open', $10)
       ON CONFLICT (project_id, id) DO UPDATE SET name = EXCLUDED.name, aliases = EXCLUDED.aliases, domains = EXCLUDED.domains,
         answers = EXCLUDED.answers, total = EXCLUDED.total, evidence = EXCLUDED.evidence, run_id = EXCLUDED.run_id, seen_at = EXCLUDED.seen_at`,
      [pid, stableUuid(`ai-competitor:${pid}:${f.key}`), f.name, JSON.stringify(f.aliases), JSON.stringify(f.domains), f.answers, answers.length,
        JSON.stringify(f.evidence), runId, seen]);
  }
  await end(pid, runId, { status: 'done', found: found.length, costUsd, error: null });
}

/** A run's answered answers (their latest analyses), with the hosts each cites. */
async function runAnswers(pid: string, run: RunRow): Promise<ScanAnswer[]> {
  const [r] = await query<{ created_at: Date }>('SELECT created_at FROM ai_search_runs WHERE project_id = $1 AND id = $2', [pid, run.id]);
  const w = { from: new Date((r?.created_at ?? run.finished_at!).getTime() - 60_000), to: new Date(run.finished_at!.getTime() + 60_000) };
  const rows = await rawQuery<{ id: string; prompt: string; text: string }>(pid, w,
    `SELECT id, prompt, text FROM (${latest('r.ts >= $1 AND r.ts < $2 AND r.run_id = $3')}) a
      WHERE a.status <> 'failed' AND a.text IS NOT NULL AND a.text <> '' ORDER BY ts, id`, [w.from, w.to, run.id]);
  if (!rows.length) return [];
  const params: unknown[] = [w.from, w.to];
  const cited = await rawQuery<{ response_id: string; host: string }>(pid, w,
    `SELECT DISTINCT response_id, host FROM (${latestCitations(`ci.ts >= $1 AND ci.ts < $2 AND ci.response_id IN ${inList(params, rows.map((x) => x.id))}`)}) c`, params);
  const hosts = new Map<string, string[]>();
  for (const c of cited) hosts.set(c.response_id, [...(hosts.get(c.response_id) ?? []), c.host]);
  return rows.map((x) => ({ id: x.id, question: x.prompt, text: x.text, hosts: hosts.get(x.id) ?? [] }));
}

// ---------------------------------------------------------------- reading, accepting, dismissing

const toSuggestion = (r: SuggestionRow): AiCompetitorSuggestion => ({
  id: r.id, name: r.name, aliases: r.aliases ?? [], domains: r.domains ?? [], answers: r.answers, of: r.total,
  evidence: r.evidence ?? [], runId: r.run_id, seenAt: r.seen_at.toISOString(),
});

/** GET …/ai-search/competitor-suggestions (members) */
export async function getCompetitorSuggestions(pid: string, now = Date.now()): Promise<AiCompetitorSuggestions> {
  const [[s], runs] = await Promise.all([
    query<SettingsRow>('SELECT enabled, brand, aliases, domains, description, segments, competitors, suggest_competitors FROM ai_search_settings WHERE project_id = $1', [pid]),
    query<RunRow>(
      `SELECT id, status, finished_at, scanned_at, scan FROM ai_search_runs WHERE project_id = $1 AND status IN ('done', 'partial')
        ORDER BY finished_at DESC NULLS LAST LIMIT 10`, [pid]),
  ]);
  const on = !!s?.enabled && !!s.brand && s.suggest_competitors !== false;
  const last = runs[0];
  // the latest finished run waits for the monitor (within a minute or so), or its scan is going
  const scanning = on && !!last && !last.scan && !!last.finished_at && now - last.finished_at.getTime() < DAY
    && (!last.scanned_at || now - last.scanned_at.getTime() < SCAN_MS);
  const scanned = runs.find((r) => r.scan);
  const done = runs.find((r) => r.scan?.status === 'done');
  let suggestions: AiCompetitorSuggestion[] = [];
  if (s && done) {
    const rows = await query<SuggestionRow>(
      `SELECT * FROM ai_search_competitor_suggestions WHERE project_id = $1 AND run_id = $2 AND status = 'open' ORDER BY answers DESC, name`, [pid, done.id]);
    // one named in Setup since isn't suggested any more
    const subject = { ...named(s), excluded: [] };
    suggestions = rows.filter((r) => !known(r.name, subject)).map(toSuggestion);
  }
  return { suggestions, latest: scanned ? { runId: scanned.id, ...scanned.scan! } : null, scanning };
}

async function openRow(pid: string, id: string): Promise<SuggestionRow> {
  const [r] = isUuid(id) ? await query<SuggestionRow>('SELECT * FROM ai_search_competitor_suggestions WHERE project_id = $1 AND id = $2', [pid, id]) : [];
  if (!r) throw new HttpError(404, 'Suggestion not found');
  if (r.status !== 'open') throw new HttpError(409, `That suggestion was ${r.status} already`);
  return r;
}

/**
 * POST …/ai-search/competitor-suggestions/{id}/accept (owners): the business becomes a competitor in Setup. Only the
 * competitors change (the name, other names and domains were checked when it was found), so a provider suspended
 * since doesn't stand in the way, as it would of saving the whole setup.
 */
export async function acceptCompetitorSuggestion(pid: string, id: string, email: string): Promise<AiSearchSettings> {
  const r = await openRow(pid, id);
  const s = await getSettings(pid);
  if (s.competitors.length >= 20) throw new HttpError(409, 'A project compares at most 20 competitors: remove one in Setup first');
  const added: AiCompetitor = { id: randomUUID(), name: r.name, aliases: r.aliases ?? [], domains: r.domains ?? [] };
  await execute('UPDATE ai_search_settings SET competitors = $2::jsonb, updated_by = $3, updated_at = now() WHERE project_id = $1',
    [pid, JSON.stringify([...s.competitors, added]), email]);
  await execute(`UPDATE ai_search_competitor_suggestions SET status = 'added', decided_by = $3, decided_at = now() WHERE project_id = $1 AND id = $2`, [pid, id, email]);
  return getSettings(pid);
}

/** POST …/ai-search/competitor-suggestions/{id}/dismiss (owners): not suggested again. */
export async function dismissCompetitorSuggestion(pid: string, id: string, email: string): Promise<AiCompetitorSuggestions> {
  await openRow(pid, id);
  await execute(`UPDATE ai_search_competitor_suggestions SET status = 'dismissed', decided_by = $3, decided_at = now() WHERE project_id = $1 AND id = $2`, [pid, id, email]);
  return getCompetitorSuggestions(pid);
}
