import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { Model } from '@strands-agents/sdk';
import type { AiAnalysis, AiAnalysisEstimate, AiAnalysisStatus, AiCompetitor, AiIssue, AiProviderId } from '../../contract';
import { execute, query } from '../db';
import { stableUuid } from '../events';
import { estimateCost, makeModel, type Usage } from '../fixAgent/agent';
import { effectiveConfig, modelLabel, type EffectiveConfig } from '../fixConfig';
import { HttpError } from '../http';
import { aiSearchOn } from '../installSettings';
import { isUuid } from '../projects';
import { forgetFileLists } from '../store/cache';
import { inList, rawQuery, type Window } from '../store/duck';
import { location as store } from '../store/files';
import { TABLES } from '../store/tables';
import { writeRows } from '../store/write';
import { analyzeEntities, ANALYSIS_VERSION, classifyCitation, type Subject } from './analyze';
import { reserveProjectUsd, settleProject } from './budget';
import { CLASSIFY_ESTIMATE, classifyAnswer, type Classification, type ClassifyInput } from './classify';
import { monthOf } from './install';
import { ENTITIES_TYPE, latest } from './metrics';
import { isProviderId, providerModule } from './providers';
import { redactSecrets } from './redact';

/**
 * Analysing answers again (the plan, steps 9.3 and 15), in SiteReviewFunction (mode 'ai_analyze'):
 *
 * - kind 'range' (owners, from Setup): each answer of a window is read again from its stored raw response (S3, kept
 *   400 days) with its provider's parser, and analysed with the settings of now: a competitor, alias or domain added
 *   since is found in earlier answers. Optionally classified too.
 * - kind 'run' (when classify is on in Setup): when a run finishes, its answers are classified.
 *
 * Classifying is one call of the agents' model per answer that mentions the brand or a competitor (classify.ts); one
 * that mentions nobody recommends nobody, without a call. Each call's estimate is reserved against the project's
 * monthly cap first and settled to what it cost; at the cap, classifying stops and the job ends 'partial'.
 *
 * Each answer analysed gets a new row with the next analysis version (the table's key includes it) and, read again,
 * its citations with that version too; readers take each answer's latest, so earlier analyses stay as they were. A
 * job goes through its answers in (ts, id) order, 25 at a time, saving where it got to: near the function's timeout
 * it's queued again and resumes from there. One job runs at a time per project, the oldest first; the monitor hands
 * queued jobs (and ones whose function died) to the function each minute.
 */

const DAY = 86_400_000;
const CHUNK = 25;
const CONCURRENCY = 3;
/** SiteReviewFunction has 15 minutes: stop taking chunks after this and queue the rest. */
const RUN_MS = 12 * 60_000;
/** A running job not heard from for this long lost its function. */
export const STALE_MS = 20 * 60_000;
/** Queued for this long without being picked up by the API's own dispatch: the monitor hands it over. */
const DISPATCH_AFTER_MS = 30_000;
/** A job not finished after this keeps failing: it's given up. */
const GIVE_UP_MS = DAY;
const DEFAULT_DAYS = 30, MAX_DAYS = 400, MAX_PER_DAY = 5, LISTED = 10;
const CALL_MS = 120_000;

interface Counts { total: number; done: number; classified: number; skipped: number; failed: number }
interface Row {
  project_id: string; id: string; kind: AiAnalysis['kind']; status: AiAnalysisStatus; requested_by: string | null; run_id: string | null;
  range_from: Date | null; range_to: Date | null; classify: boolean; model_id: string | null; counts: Counts | null;
  cursor_ts: Date | null; cursor_id: string | null; cost_usd: number | null; error: string | null;
  created_at: Date; started_at: Date | null; beat_at: Date | null; finished_at: Date | null;
}

const ZERO: Counts = { total: 0, done: 0, classified: 0, skipped: 0, failed: 0 };
const ACTIVE = `('queued', 'running')`;

function toAnalysis(r: Row): AiAnalysis {
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    id: r.id, kind: r.kind, status: r.status, requestedBy: r.requested_by, runId: r.run_id, from: iso(r.range_from), to: iso(r.range_to),
    classify: r.classify, model: r.model_id, counts: { ...ZERO, ...(r.counts ?? {}) }, costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
    error: r.error, createdAt: r.created_at.toISOString(), startedAt: iso(r.started_at), finishedAt: iso(r.finished_at),
  };
}

async function analysisRow(pid: string, id: string): Promise<Row> {
  if (!isUuid(id)) throw new HttpError(404, 'Analysis not found');
  const [r] = await query<Row>('SELECT * FROM ai_search_analyses WHERE project_id = $1 AND id = $2', [pid, id]);
  if (!r) throw new HttpError(404, 'Analysis not found');
  return r;
}

/** GET …/ai-search/analyses: the latest, newest first. */
export async function listAnalyses(pid: string): Promise<AiAnalysis[]> {
  const rows = await query<Row>(`SELECT * FROM ai_search_analyses WHERE project_id = $1 ORDER BY created_at DESC, id LIMIT ${LISTED}`, [pid]);
  return rows.map(toAnalysis);
}

/** A requested window: the last 30 days by default, at most 400 days, ending by now. */
export function rangeOf(q: { from?: unknown; to?: unknown }, now: number): Window {
  const to = q.to ? new Date(String(q.to)) : new Date(now);
  const from = q.from ? new Date(String(q.from)) : new Date(to.getTime() - DEFAULT_DAYS * DAY);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) throw new HttpError(400, 'Invalid from/to');
  if (from >= to) throw new HttpError(400, '`from` must be before `to`');
  if (to.getTime() - from.getTime() > MAX_DAYS * DAY) throw new HttpError(400, `Range too large (max ${MAX_DAYS} days)`);
  return { from, to: new Date(Math.min(to.getTime(), now)) };
}

const perAnswerUsd = (cfg: EffectiveConfig) => estimateCost(cfg.modelId, CLASSIFY_ESTIMATE);

/** GET …/ai-search/analyses/estimate?from&to&classify=1 */
export async function estimateAnalysis(pid: string, q: Record<string, string | undefined>, now = Date.now()): Promise<AiAnalysisEstimate> {
  const w = rangeOf(q, now);
  const classify = q.classify === '1' || q.classify === 'true';
  const [[counts], [stored], cfg] = await Promise.all([
    rawQuery<{ n: number; m: number }>(pid, w, `
      SELECT count(*)::INTEGER AS n,
             (count(*) FILTER (WHERE brand_mentioned = 1 OR len(list_filter(coalesce(from_json(entities, ${ENTITIES_TYPE}), []), lambda x: x.mentioned)) > 0))::INTEGER AS m
        FROM (${latest('r.ts >= $1 AND r.ts < $2')}) WHERE status <> 'failed' AND text IS NOT NULL`, [w.from, w.to]),
    // an answer's ts is when its execution was claimed for the attempt that answered (execute.ts)
    query<{ n: string | number }>(
      `SELECT count(*) AS n FROM ai_search_executions WHERE project_id = $1 AND status = 'done' AND raw_key IS NOT NULL AND started_at >= $2 AND started_at < $3`,
      [pid, w.from, w.to]),
    effectiveConfig(pid),
  ]);
  const answers = counts?.n ?? 0;
  const toClassify = classify ? counts?.m ?? 0 : 0;
  const per = perAnswerUsd(cfg);
  return {
    answers,
    unavailable: Math.max(0, answers - Number(stored?.n ?? 0)),
    toClassify,
    estimateUsd: per == null ? null : Math.round(per * toClassify * 1e4) / 1e4,
    model: modelLabel(cfg.provider, cfg.modelId),
  };
}

/** POST …/ai-search/analyses {from?, to?, classify?} (owners) */
export async function startAnalysis(pid: string, email: string, body: Record<string, unknown> | null, now = Date.now()): Promise<AiAnalysis> {
  const w = rangeOf(body ?? {}, now);
  if (body?.classify !== undefined && typeof body.classify !== 'boolean') throw new HttpError(400, 'classify must be true or false');
  const classify = body?.classify === true;
  if (!(await aiSearchOn())) throw new HttpError(409, 'AI search is off for this WGO: an admin turns it on on the AI search admin page');
  const [settings] = await query<{ brand: string | null }>('SELECT brand FROM ai_search_settings WHERE project_id = $1', [pid]);
  if (!settings?.brand) throw new HttpError(409, 'Name the brand in Setup first: answers are analysed for it');
  const recent = await query<Row>(`SELECT * FROM ai_search_analyses WHERE project_id = $1 AND kind = 'range' AND created_at > $2`, [pid, new Date(now - DAY)]);
  const all = await query<Row>(`SELECT * FROM ai_search_analyses WHERE project_id = $1 AND kind = 'range' AND status IN ${ACTIVE}`, [pid]);
  if (all.length) throw new HttpError(409, 'Answers are being analysed again already');
  if (recent.length >= MAX_PER_DAY) throw new HttpError(429, `At most ${MAX_PER_DAY} analyses a day. Try again tomorrow`);
  const cfg = classify ? await effectiveConfig(pid) : null;
  const id = randomUUID();
  await execute(
    `INSERT INTO ai_search_analyses (project_id, id, kind, status, requested_by, range_from, range_to, classify, model_id, created_at)
     VALUES ($1, $2, 'range', 'queued', $3, $4, $5, $6, $7, $8)`,
    [pid, id, email, w.from, w.to, classify, cfg ? modelLabel(cfg.provider, cfg.modelId) : null, new Date(now)]);
  // the monitor hands it over if this doesn't
  await dispatch(pid, id).catch((err) => console.warn(JSON.stringify({ msg: 'starting an ai search analysis failed', error: String(err) })));
  return toAnalysis(await analysisRow(pid, id));
}

/** From finishRun: classify a finished run's answers, when classify is on (one job per run, however often it's called). */
export async function enqueueRunClassification(pid: string, runId: string): Promise<void> {
  const [s] = await query<{ classify: boolean | null }>('SELECT classify FROM ai_search_settings WHERE project_id = $1', [pid]);
  if (!s?.classify) return;
  await execute(
    `INSERT INTO ai_search_analyses (project_id, id, kind, status, run_id, classify) VALUES ($1, $2, 'run', 'queued', $3, true) ON CONFLICT DO NOTHING`,
    [pid, stableUuid(`ai-analysis:${runId}`), runId]);
}

let lambda: LambdaClient | undefined;
/** Hand a job to SiteReviewFunction (async); locally, without the function, it runs in this process. */
async function dispatch(projectId: string, id: string): Promise<void> {
  const fn = process.env.SITE_REVIEW_FUNCTION;
  if (!fn) {
    void runAnalysis(projectId, id).catch((err) => console.error('ai search analysis failed', redactSecrets(String(err))));
    return;
  }
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ mode: 'ai_analyze', projectId, id })) }));
}

/**
 * From the monitor, each minute: each project's oldest unfinished job goes to the function when it's waiting (queued
 * and not just handed over) or its function died; jobs that couldn't finish in a day are given up.
 */
export async function dispatchAnalyses(now = Date.now()): Promise<number> {
  const rows = await query<Pick<Row, 'project_id' | 'id' | 'status' | 'created_at' | 'beat_at'>>(
    `SELECT project_id, id, status, created_at, beat_at FROM ai_search_analyses WHERE status IN ${ACTIVE}`);
  if (!rows.length) return 0;
  const oldest = new Map<string, (typeof rows)[number]>();
  for (const r of [...rows].sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id))) {
    if (now - r.created_at.getTime() > GIVE_UP_MS) {
      await execute(
        `UPDATE ai_search_analyses SET status = 'failed', error = 'It didn’t finish within a day', finished_at = now() WHERE project_id = $1 AND id = $2 AND status IN ${ACTIVE}`,
        [r.project_id, r.id]);
      continue;
    }
    if (!oldest.has(r.project_id)) oldest.set(r.project_id, r);
  }
  let n = 0;
  for (const r of oldest.values()) {
    const since = now - (r.beat_at ?? r.created_at).getTime();
    if (r.status === 'queued' ? since < DISPATCH_AFTER_MS : since < STALE_MS) continue;
    try {
      await dispatch(r.project_id, r.id);
      n++;
    } catch (err) {
      console.warn(JSON.stringify({ msg: 'handing over an ai search analysis failed', project: r.project_id, error: String(err) }));
    }
  }
  return n;
}

// ---------------------------------------------------------------- running a job

/** Seams for tests: the model, the clock and how many answers a chunk takes. */
export interface Deps { model: (cfg: EffectiveConfig) => Model | Promise<Model>; now?: () => number; chunk?: number }
const DEFAULT_DEPS: Deps = { model: makeModel };

/** An ai_responses row as read back (all its columns). */
type ResponseRow = Record<string, unknown> & {
  id: string; ts: Date; run_id: string; prompt_id: string; prompt: string; topic: string | null; provider: string; model: string;
  status: string; text: string | null; model_version: string | null; analysis_version: number | null; brand_mentioned: number | null;
  brand_recommended: number | null; entities: unknown; issues: unknown;
};
interface StoredEntity { id: string; mentioned: boolean; cited: boolean; rank: number | null; method?: string; recommended?: boolean; sentiment?: string; evidence?: string[]; confidence?: number }
const CLASS_KEYS = ['recommended', 'sentiment', 'evidence', 'confidence'] as const;

const parseJson = <T>(v: unknown): T | null => {
  if (v == null) return null;
  try { return (typeof v === 'string' ? JSON.parse(v) : v) as T; } catch { return null; }
};

interface Settings { brand: string | null; aliases: string[] | null; domains: string[] | null; description: string | null; competitors: AiCompetitor[] | null }

/** Claim the job: only a project's oldest unfinished job, queued or with a dead function. */
async function claim(pid: string, id: string, now: number): Promise<Row | null> {
  const [r] = await query<Row>(
    `UPDATE ai_search_analyses SET status = 'running', started_at = COALESCE(started_at, $3), beat_at = $3
      WHERE project_id = $1 AND id = $2 AND (status = 'queued' OR (status = 'running' AND beat_at < $4))
        AND id = (SELECT id FROM ai_search_analyses WHERE project_id = $1 AND status IN ${ACTIVE} ORDER BY created_at, id LIMIT 1)
      RETURNING *`,
    [pid, id, new Date(now), new Date(now - STALE_MS)]);
  return r ?? null;
}

/** One job, in SiteReviewFunction. */
export async function runAnalysis(pid: string, id: string, deps: Deps = DEFAULT_DEPS): Promise<void> {
  const clock = deps.now ?? Date.now;
  const t0 = clock();
  const job = await claim(pid, id, t0);
  if (!job) return;
  // answers written by an earlier part of this job, or by the run, must be seen
  forgetFileLists();
  const end = (status: AiAnalysisStatus, error: string | null, extra: { counts?: Counts; cost?: number }) => execute(
    `UPDATE ai_search_analyses SET status = $3, error = $4, counts = COALESCE($5::jsonb, counts), cost_usd = COALESCE($6, cost_usd), finished_at = now()
      WHERE project_id = $1 AND id = $2 AND status = 'running'`,
    [pid, id, status, error ? redactSecrets(error) : null, extra.counts ? JSON.stringify(extra.counts) : null, extra.cost ?? null]);
  try {
    if (!(await aiSearchOn())) { await end('failed', 'AI search was turned off for this WGO', {}); return; }
    const [s] = await query<Settings>('SELECT brand, aliases, domains, description, competitors FROM ai_search_settings WHERE project_id = $1', [pid]);
    if (!s?.brand) { await end('failed', 'The brand isn’t named in Setup any more', {}); return; }
    const w = await windowOf(job, t0);
    if (!w) { await end('failed', 'The run was deleted', {}); return; }
    if (job.classify && !job.model_id) {
      const cfg = await effectiveConfig(pid);
      await execute('UPDATE ai_search_analyses SET model_id = $3 WHERE project_id = $1 AND id = $2', [pid, id, modelLabel(cfg.provider, cfg.modelId)]);
    }
    const counts: Counts = { ...ZERO, ...(job.counts ?? {}) };
    if (!job.counts) counts.total = await countAnswers(pid, job, w);
    const ctx = new Context(pid, job, s, deps, counts, Number(job.cost_usd ?? 0));
    let cursor = job.cursor_ts ? { ts: job.cursor_ts, id: job.cursor_id ?? '' } : null;
    for (;;) {
      if (clock() - t0 > RUN_MS) {
        // the rest in the next invocation (the monitor hands it over)
        await execute(`UPDATE ai_search_analyses SET status = 'queued', beat_at = $3 WHERE project_id = $1 AND id = $2 AND status = 'running'`, [pid, id, new Date(clock())]);
        return;
      }
      const rows = await chunkOf(pid, job, w, cursor, deps.chunk ?? CHUNK);
      if (!rows.length) break;
      await ctx.process(rows);
      const last = rows[rows.length - 1];
      cursor = { ts: new Date(last.ts), id: last.id };
      await execute(
        `UPDATE ai_search_analyses SET cursor_ts = $3, cursor_id = $4, counts = $5::jsonb, cost_usd = $6, beat_at = $7 WHERE project_id = $1 AND id = $2 AND status = 'running'`,
        [pid, id, cursor.ts, cursor.id, JSON.stringify(counts), ctx.cost, new Date(clock())]);
      // no call of the job worked: the model can't be used (no access, a wrong key)
      if (ctx.calls > 0 && ctx.callErrors === ctx.calls) {
        await end('failed', `The model couldn’t be used: ${ctx.modelError}`, { counts, cost: ctx.cost });
        return;
      }
      if (ctx.capped && job.kind === 'run') break;
    }
    await end(ctx.capped ? 'partial' : 'done', ctx.capped ? 'The project’s monthly cap was reached: the rest weren’t classified' : null, { counts, cost: ctx.cost });
  } catch (err) {
    // a model error can echo a key (the Claude API's): logged redacted, like what's stored
    console.error('ai search analysis failed', redactSecrets(err instanceof Error ? `${err.name}: ${err.message}` : String(err)));
    await end('failed', err instanceof HttpError ? err.message : 'The analysis failed. Try again', {});
  }
}

/** The answers a job covers: a run's (from its start), or the range's. null when the run is gone. */
async function windowOf(job: Row, now: number): Promise<Window | null> {
  if (job.kind === 'range') return { from: job.range_from!, to: job.range_to! };
  const [run] = await query<{ created_at: Date; finished_at: Date | null }>('SELECT created_at, finished_at FROM ai_search_runs WHERE project_id = $1 AND id = $2', [job.project_id, job.run_id]);
  if (!run) return null;
  return { from: new Date(run.created_at.getTime() - 60_000), to: new Date((run.finished_at?.getTime() ?? now) + 60_000) };
}

/** Filters on the latest analyses (`a`) of a job's answers: answered, and the run's for a run. */
function filters(job: Row, params: unknown[]): string {
  const where = [`a.status <> 'failed'`, 'a.text IS NOT NULL'];
  if (job.kind === 'run') where.push(`a.run_id = $${params.push(job.run_id)}`, 'a.analysis_version IS NOT NULL');
  return where.join(' AND ');
}

async function countAnswers(pid: string, job: Row, w: Window): Promise<number> {
  const params: unknown[] = [w.from, w.to];
  const [r] = await rawQuery<{ n: number }>(pid, w, `SELECT count(*)::INTEGER AS n FROM (${latest('r.ts >= $1 AND r.ts < $2')}) a WHERE ${filters(job, params)}`, params);
  return r?.n ?? 0;
}

async function chunkOf(pid: string, job: Row, w: Window, cursor: { ts: Date; id: string } | null, limit: number): Promise<ResponseRow[]> {
  const params: unknown[] = [w.from, w.to];
  let where = 'r.ts >= $1 AND r.ts < $2';
  if (cursor) where += ` AND (r.ts > $${params.push(cursor.ts)} OR (r.ts = $${params.length} AND r.id > $${params.push(cursor.id)}))`;
  return rawQuery<ResponseRow>(pid, w, `SELECT * FROM (${latest(where)}) a WHERE ${filters(job, params)} ORDER BY ts, id LIMIT ${limit}`, params);
}

/** What a job holds while it runs: the settings, the model, the budget and its counts. */
class Context {
  cost: number;
  capped = false;
  calls = 0;
  callErrors = 0;
  modelError: string | null = null;
  private subject: Subject;
  private names: Map<string, string>;
  private cfg: Promise<EffectiveConfig> | null = null;
  private model: Promise<Model> | null = null;

  constructor(private pid: string, private job: Row, private s: Settings, private deps: Deps, private counts: Counts, cost: number) {
    this.cost = cost;
    this.subject = { brand: s.brand ?? '', aliases: s.aliases ?? [], domains: s.domains ?? [], competitors: s.competitors ?? [] };
    this.names = new Map([['brand', s.brand ?? ''], ...this.subject.competitors.map((c): [string, string] => [c.id, c.name])]);
  }

  async process(rows: ResponseRow[]): Promise<void> {
    const raw = this.job.kind === 'range' ? await this.rawKeys(rows.map((r) => r.id)) : new Map<string, string>();
    const responses: Record<string, unknown>[] = [];
    const citations: Record<string, unknown>[] = [];
    const work = rows.map((r) => async () => {
      const version = Math.max(r.analysis_version ?? 0, ANALYSIS_VERSION - 1) + 1;
      let text = r.text ?? '';
      let entities = parseJson<StoredEntity[]>(r.entities);
      let next: Record<string, unknown> = {};
      if (this.job.kind === 'run') {
        // analysed before competitors were compared (nothing to classify), or classified already (a resumed chunk)
        if (!entities) { this.counts.skipped++; return; }
        if (r.issues != null) { this.counts.done++; return; }
      }
      if (this.job.kind === 'range') {
        const read = await this.reread(r, raw.get(r.id));
        if (!read) { this.counts.skipped++; return; }
        text = read.text || read.refusal || '';
        const facts = analyzeEntities(text, read.citations, this.subject);
        // a classification of the same text carries over to the entities still mentioned
        const earlier = new Map((entities ?? []).map((e) => [e.id, e]));
        entities = facts.map((f) => {
          const e = earlier.get(f.id);
          const keep = e && f.mentioned && e.mentioned ? Object.fromEntries(CLASS_KEYS.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])) : {};
          return { ...f, ...keep };
        });
        const brand = facts[0];
        next = {
          text, model_version: read.modelVersion || r.model_version, citation_count: read.citations.length,
          brand_mentioned: brand.mentioned ? 1 : 0, brand_cited: brand.cited ? 1 : 0, brand_rank: brand.rank,
        };
        // the brand's classification holds while it's still mentioned; newly mentioned, it isn't classified yet
        const was = earlier.get('brand')?.mentioned ?? r.brand_mentioned === 1;
        if (r.issues != null && !brand.mentioned) Object.assign(next, { brand_recommended: 0, sentiment: null, classify_confidence: null, issues: [] });
        else if (r.issues != null && !was) Object.assign(next, { brand_recommended: null, sentiment: null, classify_confidence: null, issues: null });
        for (const c of read.citations) {
          let u: URL;
          try { u = new URL(c.url); } catch { continue; }
          const whose = classifyCitation(c.url, this.subject);
          citations.push({
            project_id: this.pid, ts: r.ts, id: stableUuid(`${r.id}:${c.position}:${version}`), response_id: r.id, prompt_id: r.prompt_id, topic: r.topic,
            provider: r.provider, model: r.model, url: c.url, host: u.hostname.replace(/^www\./, ''), path: u.pathname, title: c.title,
            position: c.position, inline: c.inline ? 1 : 0, own: whose.own ? 1 : 0, competitor_id: whose.competitorId, analysis_version: version,
          });
        }
      }
      if (this.job.classify && entities) {
        const c = await this.classify(r, text, entities);
        if (c) Object.assign(next, c.columns, { entities: c.entities });
        else if (this.job.kind === 'run') return; // nothing new to write
      }
      responses.push({ ...rowOf(this.pid, r), ...next, entities: next.entities ?? entities, analysis_version: version });
      this.counts.done++;
    });
    await pool(work, CONCURRENCY);
    await writeRows('ai_responses', responses as Array<{ project_id: string }>);
    await writeRows('ai_citations', citations as Array<{ project_id: string }>);
  }

  private async rawKeys(ids: string[]): Promise<Map<string, string>> {
    const params: unknown[] = [this.pid];
    const rows = await query<{ id: string; raw_key: string | null }>(
      `SELECT id, raw_key FROM ai_search_executions WHERE project_id = $1 AND id IN ${inList(params, ids)}`, params);
    return new Map(rows.filter((r) => r.raw_key).map((r) => [r.id, r.raw_key!]));
  }

  /** The answer read again from its raw response; null when it's gone or can't be read. */
  private async reread(r: ResponseRow, key: string | undefined) {
    if (!key || !isProviderId(r.provider)) return null;
    try {
      const body = await store().get(key);
      if (!body) return null;
      return providerModule(r.provider as AiProviderId).parse(JSON.parse(gunzipSync(body).toString('utf8')), r.model);
    } catch {
      return null;
    }
  }

  /**
   * The answer's classification as columns and entities, or null when it couldn't be classified (the cap, the
   * model). An answer mentioning nobody is classified without a call: it recommends nobody.
   */
  private async classify(r: ResponseRow, text: string, entities: StoredEntity[]): Promise<{ columns: Record<string, unknown>; entities: StoredEntity[] } | null> {
    const mentioned = entities.filter((e) => e.mentioned && this.names.has(e.id)).map((e) => ({ id: e.id, name: this.names.get(e.id)! }));
    const strip = (e: StoredEntity): StoredEntity => Object.fromEntries(Object.entries(e).filter(([k]) => !(CLASS_KEYS as readonly string[]).includes(k))) as StoredEntity;
    if (!mentioned.length) {
      this.counts.classified++;
      return { columns: { brand_recommended: 0, sentiment: null, classify_confidence: null, issues: [] }, entities: entities.map(strip) };
    }
    if (this.capped) return null;
    this.cfg ??= effectiveConfig(this.pid);
    const cfg = await this.cfg;
    const per = perAnswerUsd(cfg) ?? 0;
    const month = monthOf(Date.now());
    if (per && !(await reserveProjectUsd(this.pid, per, Date.now()))) { this.capped = true; return null; }
    const input: ClassifyInput = {
      question: r.prompt, answer: text, mentioned,
      brand: { name: this.s.brand ?? '', aliases: this.s.aliases ?? [], description: this.s.description ?? '' },
    };
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };
    let result: Classification | null = null;
    this.calls++;
    try {
      this.model ??= Promise.resolve(this.deps.model(cfg));
      const out = await classifyAnswer(await this.model, input, AbortSignal.timeout(CALL_MS));
      usage = out.usage;
      result = out.result;
    } catch (err) {
      this.callErrors++;
      this.modelError ??= redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
    } finally {
      const spent = estimateCost(cfg.modelId, usage) ?? 0;
      this.cost = Math.round((this.cost + spent) * 1e6) / 1e6;
      await settleProject(this.pid, month, spent - per);
    }
    if (!result) { this.counts.failed++; return null; }
    this.counts.classified++;
    const byId = new Map(result.entities.map((e) => [e.id, e]));
    const brand = byId.get('brand');
    const brandMentioned = mentioned.some((m) => m.id === 'brand');
    const issues: AiIssue[] = result.issues;
    return {
      columns: {
        brand_recommended: !brandMentioned ? 0 : brand ? (brand.recommended ? 1 : 0) : null,
        sentiment: brand?.sentiment ?? null, classify_confidence: brand?.confidence ?? null, issues,
      },
      entities: entities.map((e) => {
        const x = byId.get(e.id);
        return x ? { ...strip(e), recommended: x.recommended, sentiment: x.sentiment, evidence: x.evidence, confidence: x.confidence } : strip(e);
      }),
    };
  }
}

/** An answer's row as stored, column by column. */
function rowOf(pid: string, r: ResponseRow): Record<string, unknown> {
  return { project_id: pid, ...Object.fromEntries(TABLES.ai_responses.columns.map(([c]) => [c, r[c] ?? null])) };
}

async function pool(tasks: Array<() => Promise<void>>, n: number): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
    while (i < tasks.length) await tasks[i++]();
  }));
}
