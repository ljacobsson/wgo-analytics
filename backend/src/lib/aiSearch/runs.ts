import { randomUUID } from 'node:crypto';
import type { SQSClient } from '@aws-sdk/client-sqs';
import type {
  AiExecutionStatus, AiProviderId, AiSearchEstimate, AiSearchExecution, AiSearchRun, AiSearchRunDetail, AiSearchRunStatus,
  AiSearchSettingsInput,
} from '../../contract';
import { collectionPaused } from '../budgets';
import { buildInsert, execute, query } from '../db';
import { stableUuid } from '../events';
import { HttpError } from '../http';
import { aiSearchOn } from '../installSettings';
import { getJobState, setJobState } from '../jobState';
import { isUuid } from '../projects';
import { lastSlot } from '../siteReviews';
import { chargeOf } from './budget';
import { reservation } from './cost';
import { monthOf, providerRows, providerScopeOf, providerUsable, usedThisMonth, type ProviderRow } from './install';
import { enqueueRunClassification } from './analysis';
import { promptRows, type PromptRow } from './prompts';
import { isProviderId } from './providers';
import { requireFeature } from '../limits';

/**
 * Runs: one scheduled slot or one Run now asks every chosen prompt of every enabled provider model in the project's
 * settings. Each prompt × model is an execution (ai_search_executions) with an id derived from the run, prompt,
 * provider and model, sent to AiSearchQueue as one message; AiSearchFunction (execute.ts) asks it. A scheduled run's
 * id is derived from its slot, so a slot makes one run however often the sweep sees it.
 */

const HOUR = 3600_000;
export const MAX_RUNS_LISTED = 100;

export interface RunRow {
  project_id: string; id: string; trigger: AiSearchRun['trigger']; requested_by: string | null; status: AiSearchRunStatus;
  counts: AiSearchRun['counts'] | null; cost_usd: number | null; created_at: Date; finished_at: Date | null;
}
export interface ExecutionRow {
  project_id: string; id: string; run_id: string; prompt_id: string; provider: string; model: string; status: AiExecutionStatus;
  attempts: number; reserved: number | null; reserved_usd: number | null; cost_usd: number | null; input_tokens: string | number | null;
  output_tokens: string | number | null; search_calls: number | null; error_code: string | null; error: string | null; raw_key: string | null;
  created_at: Date; started_at: Date | null; finished_at: Date | null;
}
interface SettingsRow { enabled: boolean; brand: string | null; providers: AiSearchSettingsInput['providers'] | null; project_cap_usd: number | null; month: string | null; month_spent_usd: number }

const STATUSES: AiExecutionStatus[] = ['queued', 'running', 'done', 'failed', 'skipped_budget', 'cancelled'];
const ACTIVE = `('queued', 'running')`;

// ---------------------------------------------------------------- what a run asks

interface Model { provider: AiProviderId; model: string; row: ProviderRow }
interface Plan { prompts: PromptRow[]; models: Model[]; settings: SettingsRow | undefined }

/** The prompts (all enabled ones, or the given ones) and the enabled provider models a run of `pid` would ask now. */
async function plan(pid: string, promptIds: string[] | undefined, now: number): Promise<Plan> {
  const [[settings], prompts, rows] = await Promise.all([
    query<SettingsRow>('SELECT enabled, brand, providers, project_cap_usd, month, month_spent_usd FROM ai_search_settings WHERE project_id = $1', [pid]),
    promptRows(pid),
    providerScopeOf(pid).then(providerRows),
  ]);
  let chosen = prompts.filter((p) => p.enabled);
  if (promptIds) {
    const ids = new Set(promptIds);
    chosen = prompts.filter((p) => ids.has(p.id));
    if (chosen.length !== ids.size) throw new HttpError(400, 'promptIds must be questions of this project');
  }
  const models: Model[] = [];
  for (const m of settings?.providers ?? []) {
    const row = rows.find((r) => r.provider === m.provider);
    // a model the admin stopped offering, or a provider that's off or suspended, isn't asked
    if (!m.enabled || !row || !isProviderId(m.provider) || !row.models.some((x) => x.id === m.model)) continue;
    if (!providerUsable(row, now) && row.suspended_reason !== 'budget') continue;
    models.push({ provider: m.provider, model: m.model, row });
  }
  return { prompts: chosen, models, settings };
}

function parseIds(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  const list = typeof v === 'string' ? v.split(',').filter(Boolean) : v;
  if (!Array.isArray(list) || !list.every((x) => typeof x === 'string' && isUuid(x)) || list.length > 50) throw new HttpError(400, 'promptIds must be a list of question ids');
  return [...new Set(list as string[])];
}

/** GET …/ai-search/runs/estimate?promptIds */
export async function estimate(pid: string, q: { promptIds?: string }, now = Date.now()): Promise<AiSearchEstimate> {
  const p = await plan(pid, parseIds(q.promptIds), now);
  return estimateOf(p);
}

function estimateOf(p: Plan): AiSearchEstimate {
  const n = p.prompts.length;
  const byModel = p.models.map((m) => {
    const c = chargeOf(m.row, m.model, reservation());
    return { provider: m.provider, model: m.model, questions: n, maxUsd: c?.usd == null ? null : round(c.usd * n), maxTokens: (reservation().inputTokens + reservation().outputTokens) * n };
  });
  const priced = byModel.every((m) => m.maxUsd != null);
  return { questions: n * p.models.length, maxUsd: priced ? round(byModel.reduce((a, m) => a + m.maxUsd!, 0)) : null, byModel };
}

const round = (n: number) => Math.round(n * 1e4) / 1e4;

// ---------------------------------------------------------------- starting

/**
 * Start a run: Run now (owners, MCP) or a scheduled slot. 409 when AI search is off for the install or the project,
 * a run is still going, or there's nothing to ask; 402 when no provider budget or the project cap has room for a
 * question.
 */
export async function startRun(
  pid: string, by: string | null, trigger: AiSearchRun['trigger'], opts: { promptIds?: unknown; slot?: number } = {}, now = Date.now(),
): Promise<AiSearchRun> {
  if (!(await aiSearchOn())) throw new HttpError(409, 'AI search is off for this WGO: an admin turns it on');
  await requireFeature(pid, 'aiSearch');
  const p = await plan(pid, parseIds(opts.promptIds), now);
  if (!p.settings?.enabled) throw new HttpError(409, 'AI search is off for this project: turn it on in its settings');
  if (await collectionPaused(pid)) throw new HttpError(409, 'A cost budget stopped this project, so AI search doesn’t run either');
  if (!p.prompts.length) throw new HttpError(409, 'Add a question to ask first');
  if (!p.models.length) throw new HttpError(409, 'None of the project’s models can be asked now: the providers are off or their keys were rejected');
  const [active] = await query<{ id: string }>(`SELECT id FROM ai_search_runs WHERE project_id = $1 AND status IN ${ACTIVE} LIMIT 1`, [pid]);
  if (active) throw new HttpError(409, 'A run is still going: wait for it to finish, or cancel it');

  // room for at least one question in a provider budget and in the project cap
  const month = monthOf(now);
  const withRoom = p.models.filter((m) => {
    const c = chargeOf(m.row, m.model, reservation());
    return c && providerUsable(m.row, now) && usedThisMonth(m.row, now) + c.units <= Number(m.row.budget_limit);
  });
  if (!withRoom.length) throw new HttpError(402, 'This month’s AI search budget is used up for the project’s providers: an admin can raise it');
  const cap = p.settings.project_cap_usd == null ? null : Number(p.settings.project_cap_usd);
  if (cap != null) {
    const spent = p.settings.month === month ? Number(p.settings.month_spent_usd) : 0;
    const cheapest = Math.min(...withRoom.map((m) => chargeOf(m.row, m.model, reservation())?.usd ?? 0));
    if (spent + cheapest > cap) throw new HttpError(402, `The project’s AI search cap of $${cap.toFixed(2)} is used up this month: an owner can raise it`);
  }

  const id = opts.slot != null ? stableUuid(`ai-search-run:${pid}:${opts.slot}`) : randomUUID();
  const created = await execute(
    `INSERT INTO ai_search_runs (project_id, id, trigger, requested_by, status) VALUES ($1, $2, $3, $4, 'queued') ON CONFLICT DO NOTHING`,
    [pid, id, trigger, by],
  );
  if (!created) return getRun(pid, id); // this slot's run exists already
  const ids: string[] = [];
  const rows: unknown[][] = [];
  for (const prompt of p.prompts) {
    for (const m of p.models) {
      const eid = stableUuid(`${id}:${prompt.id}:${m.provider}:${m.model}`);
      ids.push(eid);
      rows.push([pid, eid, id, prompt.id, m.provider, m.model, 'queued']);
    }
  }
  const cols = ['project_id', 'id', 'run_id', 'prompt_id', 'provider', 'model', 'status'];
  for (let i = 0; i < rows.length; i += 200) {
    const { sql, params } = buildInsert('ai_search_executions', cols, rows.slice(i, i + 200));
    await execute(sql, params);
  }
  await dispatch(pid, ids);
  console.log(JSON.stringify({ msg: 'ai search run started', project: pid, run: id, trigger, questions: ids.length }));
  return getRun(pid, id);
}

// ---------------------------------------------------------------- dispatch

type Dispatcher = (pid: string, executionIds: string[]) => Promise<void>;
let dispatcher: Dispatcher | null = null;
/** Tests replace how executions are handed over. */
export const setDispatcher = (d: Dispatcher | null) => { dispatcher = d; };

let sqs: SQSClient | null = null;

/** One message per execution to AiSearchQueue; without AI_SEARCH_QUEUE_URL (dev server) they run here, one at a time. */
async function dispatch(pid: string, ids: string[]): Promise<void> {
  if (dispatcher) return dispatcher(pid, ids);
  const url = process.env.AI_SEARCH_QUEUE_URL;
  if (!url) {
    const { runInline } = await import('./execute');
    void runInline(pid, ids).catch((err) => console.error('ai search run failed', err));
    return;
  }
  const { SQSClient, SendMessageBatchCommand } = await import('@aws-sdk/client-sqs');
  sqs ??= new SQSClient({});
  for (let i = 0; i < ids.length; i += 10) {
    const batch = ids.slice(i, i + 10);
    const res = await sqs.send(new SendMessageBatchCommand({
      QueueUrl: url,
      Entries: batch.map((id) => ({ Id: id, MessageBody: JSON.stringify({ projectId: pid, executionId: id }) })),
    }));
    // a message that couldn't be sent stays queued; the sweep fails it once it has waited a day
    if (res.Failed?.length) console.warn(JSON.stringify({ msg: 'ai search messages not sent', project: pid, failed: res.Failed.length }));
  }
}

// ---------------------------------------------------------------- reading

type Counts = AiSearchRun['counts'];
const emptyCounts = (): Counts => ({ total: 0, queued: 0, running: 0, done: 0, failed: 0, skipped_budget: 0, cancelled: 0 });

/** Counts and cost per run, from the executions (a cancelled run's calls in flight still finish). */
async function tally(pid: string, runIds: string[]): Promise<Map<string, { counts: Counts; cost: number | null }>> {
  const out = new Map<string, { counts: Counts; cost: number | null }>();
  if (!runIds.length) return out;
  const rows = await query<{ run_id: string; status: AiExecutionStatus; n: number; cost: number | null }>(
    `SELECT run_id, status, COUNT(*)::int AS n, SUM(cost_usd) AS cost FROM ai_search_executions
      WHERE project_id = $1 AND run_id = ANY($2::uuid[]) GROUP BY run_id, status`, [pid, runIds]);
  for (const r of rows) {
    const t = out.get(r.run_id) ?? { counts: emptyCounts(), cost: null };
    if (STATUSES.includes(r.status)) t.counts[r.status] += r.n;
    t.counts.total += r.n;
    if (r.cost != null) t.cost = round((t.cost ?? 0) + Number(r.cost));
    out.set(r.run_id, t);
  }
  return out;
}

const toRun = (r: RunRow, t: { counts: Counts; cost: number | null } | undefined): AiSearchRun => ({
  id: r.id, trigger: r.trigger, requestedBy: r.requested_by, status: r.status, counts: t?.counts ?? r.counts ?? emptyCounts(),
  costUsd: t ? t.cost : r.cost_usd == null ? null : Number(r.cost_usd), createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
});

const num = (v: string | number | null) => (v == null ? null : Number(v));
const toExecution = (e: ExecutionRow, prompt: string | null): AiSearchExecution => ({
  id: e.id, promptId: e.prompt_id, prompt, provider: e.provider as AiProviderId, model: e.model, status: e.status, attempts: e.attempts,
  costUsd: num(e.cost_usd), inputTokens: num(e.input_tokens), outputTokens: num(e.output_tokens), searchCalls: e.search_calls,
  errorCode: e.error_code, error: e.error, startedAt: e.started_at?.toISOString() ?? null, finishedAt: e.finished_at?.toISOString() ?? null,
});

/** GET …/ai-search/runs?limit */
export async function listRuns(pid: string, q: { limit?: string } = {}): Promise<AiSearchRun[]> {
  const limit = Math.min(Math.max(Number(q.limit) || 20, 1), MAX_RUNS_LISTED);
  const rows = await query<RunRow>('SELECT * FROM ai_search_runs WHERE project_id = $1 ORDER BY created_at DESC, id LIMIT $2', [pid, limit]);
  const t = await tally(pid, rows.map((r) => r.id));
  return rows.map((r) => toRun(r, t.get(r.id)));
}

async function runRow(pid: string, id: string): Promise<RunRow> {
  const [r] = isUuid(id) ? await query<RunRow>('SELECT * FROM ai_search_runs WHERE project_id = $1 AND id = $2', [pid, id]) : [];
  if (!r) throw new HttpError(404, 'Run not found');
  return r;
}

/** GET …/ai-search/runs/{id} */
export async function getRun(pid: string, id: string): Promise<AiSearchRunDetail> {
  const r = await runRow(pid, id);
  const [t, execs, prompts] = await Promise.all([
    tally(pid, [id]),
    query<ExecutionRow>('SELECT * FROM ai_search_executions WHERE project_id = $1 AND run_id = $2 ORDER BY created_at, id', [pid, id]),
    promptRows(pid),
  ]);
  const text = new Map(prompts.map((p) => [p.id, p.text]));
  return { ...toRun(r, t.get(id)), executions: execs.map((e) => toExecution(e, text.get(e.prompt_id) ?? null)) };
}

// ---------------------------------------------------------------- cancelling and finishing

/** POST …/ai-search/runs/{id}/cancel: what hasn't started isn't asked; questions being asked finish. */
export async function cancelRun(pid: string, id: string): Promise<AiSearchRun> {
  await runRow(pid, id);
  await execute(`UPDATE ai_search_runs SET status = 'cancelled', finished_at = now() WHERE project_id = $1 AND id = $2 AND status IN ${ACTIVE}`, [pid, id]);
  await execute(`UPDATE ai_search_executions SET status = 'cancelled', finished_at = now() WHERE project_id = $1 AND run_id = $2 AND status = 'queued'`, [pid, id]);
  return getRun(pid, id);
}

/** After an execution finished: a run with nothing left to ask is done (all answered), partial or failed (none answered). */
export async function finishRun(pid: string, runId: string): Promise<void> {
  const t = (await tally(pid, [runId])).get(runId);
  if (!t) return;
  const c = t.counts;
  if (c.queued || c.running) {
    await execute(`UPDATE ai_search_runs SET status = 'running' WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, runId]);
    return;
  }
  const status: AiSearchRunStatus = c.cancelled === c.total ? 'cancelled' : c.done === c.total ? 'done' : c.done === 0 ? 'failed' : 'partial';
  const ended = await execute(
    `UPDATE ai_search_runs SET status = $3, counts = $4::jsonb, cost_usd = $5, finished_at = now() WHERE project_id = $1 AND id = $2 AND status IN ${ACTIVE}`,
    [pid, runId, status, JSON.stringify(c), t.cost],
  );
  // its answers are classified next, when classifying is on (the monitor hands the job over)
  if (ended && c.done) {
    await enqueueRunClassification(pid, runId).catch((err) => console.warn(JSON.stringify({ msg: 'queueing a run’s classification failed', run: runId, error: String(err) })));
  }
}

// ---------------------------------------------------------------- the schedule

const SWEEP_JOB = 'ai_search_sweep';
const SWEEP_EVERY_MS = 15 * 60_000;
/** A slot missed by more than this (the install was down) isn't caught up. */
const SLOT_GRACE_MS = 6 * HOUR;
/** A question still queued after this was never delivered (or the queue is far behind): it's given up. */
export const QUEUED_FOR_MS = 24 * HOUR;
/** A question still being asked after this lost its function (timeouts, crashes past the queue's retries). */
export const RUNNING_FOR_MS = HOUR;

/**
 * From the monitor (every minute, acting every 15): start the scheduled runs that are due, and give up on questions
 * that can't finish any more. Off for the install: one cached settings read.
 */
export async function sweep(now = Date.now()): Promise<{ started: number; expired: number }> {
  if (!(await aiSearchOn())) return { started: 0, expired: 0 };
  const last = await getJobState(SWEEP_JOB);
  if (last && now - last.getTime() < SWEEP_EVERY_MS - 5000) return { started: 0, expired: 0 };
  await setJobState(SWEEP_JOB, new Date(now));
  const rows = await query<{ project_id: string; schedule: AiSearchSettingsInput['schedule']; weekday: number; hour: number; tz: string; last_slot: Date | null }>(
    `SELECT s.project_id, s.schedule, s.weekday, s.hour, s.tz, s.last_slot FROM ai_search_settings s JOIN projects p ON p.id = s.project_id
      WHERE s.enabled AND s.schedule <> 'off'`);
  let started = 0;
  for (const r of rows) {
    const slot = lastSlot({ schedule: r.schedule, weekday: r.weekday, monthday: 1, hour: r.hour, tz: r.tz }, now, SLOT_GRACE_MS);
    if (!slot || (r.last_slot && r.last_slot.getTime() >= slot)) continue;
    await execute('UPDATE ai_search_settings SET last_slot = $2 WHERE project_id = $1', [r.project_id, new Date(slot)]);
    try {
      await startRun(r.project_id, null, 'scheduled', { slot }, now);
      started++;
    } catch (err) {
      if (!(err instanceof HttpError) || err.status >= 500) console.warn(JSON.stringify({ msg: 'scheduled ai search run failed', project: r.project_id, error: String(err) }));
      else console.log(JSON.stringify({ msg: 'scheduled ai search run skipped', project: r.project_id, reason: err.message }));
    }
  }
  return { started, expired: await expireStale(now) };
}

/**
 * Questions of active runs that can't finish any more fail: queued for a day, or still being asked after an hour. A
 * lost call keeps its reservation as spent (the provider may have billed it). Then their runs finish.
 */
export async function expireStale(now = Date.now()): Promise<number> {
  const runs = await query<{ project_id: string; id: string }>(`SELECT project_id, id FROM ai_search_runs WHERE status IN ${ACTIVE}`);
  let expired = 0;
  for (const r of runs) {
    const queued = await execute(
      `UPDATE ai_search_executions SET status = 'failed', error_code = 'expired', error = 'It waited too long to be asked', finished_at = now()
        WHERE project_id = $1 AND run_id = $2 AND status = 'queued' AND created_at < $3`, [r.project_id, r.id, new Date(now - QUEUED_FOR_MS)]);
    const lost = await execute(
      `UPDATE ai_search_executions SET status = 'failed', error_code = 'lost', error = 'Asking didn’t finish', finished_at = now(),
              cost_usd = COALESCE(cost_usd, 0) + COALESCE(reserved_usd, 0), reserved = NULL, reserved_usd = NULL
        WHERE project_id = $1 AND run_id = $2 AND status = 'running' AND started_at < $3`, [r.project_id, r.id, new Date(now - RUNNING_FOR_MS)]);
    expired += queued + lost;
    await finishRun(r.project_id, r.id);
  }
  return expired;
}
