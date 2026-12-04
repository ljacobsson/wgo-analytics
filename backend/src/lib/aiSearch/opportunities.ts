import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { AiOpportunityStatus } from '../../contract';
import { execute, query } from '../db';
import { HttpError } from '../http';
import { aiSearchOn } from '../installSettings';
import { getJobState, setJobState } from '../jobState';
import { redactSecrets } from './redact';
import { getSettings } from './settings';

/**
 * Handing AI search's opportunity checks (opportunityChecks.ts) to SiteReviewFunction: after each finished run (from
 * the monitor) and when an owner asks. The checks need no model, so they cost nothing but the function's time.
 * When a check started and finished is kept in job_state per project.
 */

const DAY = 86_400_000;
/** A check not finished after this lost its function: it no longer shows as checking. */
export const CHECK_MS = 15 * 60_000;
const MIN_GAP_MS = 60_000;

export const startedKey = (pid: string) => `ai_opps_started:${pid}`;
export const doneKey = (pid: string) => `ai_opps_done:${pid}`;

/** GET …/ai-search/opportunities/status */
export async function status(pid: string): Promise<AiOpportunityStatus> {
  const [started, done] = await Promise.all([getJobState(startedKey(pid)), getJobState(doneKey(pid))]);
  return { checkedAt: done?.toISOString() ?? null, startedAt: started?.toISOString() ?? null };
}

const checking = (s: AiOpportunityStatus, now: number) =>
  !!s.startedAt && (!s.checkedAt || s.checkedAt < s.startedAt) && now - Date.parse(s.startedAt) < CHECK_MS;

/** POST …/ai-search/opportunities/check (owners) */
export async function checkNow(pid: string, now = Date.now()): Promise<AiOpportunityStatus> {
  const s = await getSettings(pid, now);
  if (!s.installEnabled) throw new HttpError(409, 'AI search is off for this WGO: an admin turns it on on the AI search admin page');
  const before = await status(pid);
  if (checking(before, now)) throw new HttpError(409, 'The checks are running already');
  if (before.startedAt && now - Date.parse(before.startedAt) < MIN_GAP_MS) throw new HttpError(429, 'The checks ran less than a minute ago');
  await start(pid, randomUUID(), now);
  return status(pid);
}

async function start(pid: string, id: string, now: number): Promise<void> {
  await setJobState(startedKey(pid), new Date(now));
  try {
    await dispatch(pid, id);
  } catch (err) {
    console.error('starting ai search opportunity checks failed', redactSecrets(String(err)));
    await setJobState(doneKey(pid), new Date());
    throw new HttpError(502, 'Couldn’t start the checks. Try again');
  }
}

let lambda: LambdaClient | undefined;
/** Hand the checks to SiteReviewFunction (async); locally, without the function, they run in this process. */
async function dispatch(projectId: string, id: string): Promise<void> {
  const fn = process.env.SITE_REVIEW_FUNCTION;
  if (!fn) {
    void import('./opportunityChecks')
      .then((m) => m.runOpportunityChecks(projectId, id))
      .catch((err) => console.error('ai search opportunity checks failed', redactSecrets(String(err))));
    return;
  }
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ mode: 'ai_opportunities', projectId, id })) }));
}

/**
 * From the monitor, each minute: runs that finished (done or partial) in the last day and weren't checked yet get
 * their project's checks, once per project for its latest such run. Each run is claimed first (checked_at), so two
 * monitors never both hand it over.
 */
export async function dispatchChecks(now = Date.now()): Promise<number> {
  if (!(await aiSearchOn())) return 0;
  const rows = await query<{ project_id: string; id: string; finished_at: Date }>(
    `SELECT project_id, id, finished_at FROM ai_search_runs
      WHERE status IN ('done', 'partial') AND checked_at IS NULL AND finished_at > $1 ORDER BY finished_at DESC`, [new Date(now - DAY)]);
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(r.project_id)) latest.set(r.project_id, r);
  let n = 0;
  for (const r of latest.values()) {
    const claimed = await execute(
      `UPDATE ai_search_runs SET checked_at = $3 WHERE project_id = $1 AND status IN ('done', 'partial') AND checked_at IS NULL AND finished_at <= $2`,
      [r.project_id, r.finished_at, new Date(now)]);
    if (!claimed) continue;
    try {
      await start(r.project_id, r.id, now);
      n++;
    } catch (err) {
      console.warn(JSON.stringify({ msg: 'handing over ai search opportunity checks failed', projectId: r.project_id, run: r.id, error: String(err) }));
    }
  }
  return n;
}
