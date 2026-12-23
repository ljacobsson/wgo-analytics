import { createHash, randomUUID } from 'node:crypto';
import type { DevAuthor, DevReference, DevSessionDispatchInput, DevSessionDispatchResult, DevSessionStatus, FixRun } from '../../contract';
import { query } from '../db';
import * as FX from '../fixes';
import { HttpError } from '../http';
import { fingerprintOf, GITHUB_AGENT, mutate, scratchpad, sessionRow, type Change } from './index';
import { LIMITS, pullRequestOf, text } from './input';

/**
 * Handing a development session to the GitHub Agent, and writing what its runs and pull requests did to the timeline.
 *
 * Dispatching is always its own request; creating or changing a session never starts anything. The same dispatch twice
 * (an assistant retrying a request that timed out) starts one run: a dispatch first claims the session, and one that
 * asks for the same thing as the last one, with nothing new in the session since, returns that run.
 */

/** A claim whose request died before it started a run. The API's Lambda is long gone by then. */
const CLAIM_MS = 60_000;
const LINK_CHECK_MS = 60_000;
const WORKING = (s: string) => s === 'queued' || s === 'running';

/** The runs' state in short, to see whether something happened that the timeline doesn't have yet. */
export const markOf = (runs: FixRun[]): string | null =>
  (runs.length ? createHash('sha1').update(runs.map((r) => `${r.runId}:${r.status}:${r.prState}`).sort().join('|')).digest('hex') : null);

function move(c: Change, to: DevSessionStatus): void {
  const from = c.row.status;
  if (from === to || from === 'archived') return;
  c.event({ kind: 'status', text: to, data: { from, to } });
  c.set({ status: to });
}

/** Writes finished runs, and pull requests merged or closed, to the timeline, each once, and moves the status along. */
export async function syncRuns(pid: string, id: string, given?: FixRun[]): Promise<boolean> {
  const runs = given ?? (await FX.runsOf(pid, [fingerprintOf(id)], false));
  const mark = markOf(runs);
  return mutate(pid, id, { email: null, agent: GITHUB_AGENT }, async (c) => {
    if (c.row.run_mark === mark) return false;
    const known = new Set((await c.q<{ dedupe_key: string }>(
      'SELECT dedupe_key FROM dev_session_events WHERE project_id = $1 AND session_id = $2 AND dedupe_key IS NOT NULL', [pid, id])).map((r) => r.dedupe_key));
    let fresh = false;
    let merged = false;
    for (const r of [...runs].reverse()) {
      const once = (dedupeKey: string, body: string, prState = r.prState) => {
        if (known.has(dedupeKey)) return false;
        known.add(dedupeKey);
        fresh = true;
        c.event({
          kind: 'run', text: body, dedupeKey,
          data: { runId: r.runId, runStatus: r.status, repo: r.repo, ...(r.prNumber ? { prNumber: r.prNumber } : {}), ...(r.prUrl ? { prUrl: r.prUrl } : {}), ...(prState ? { prState } : {}), ...(r.result?.files.length ? { files: r.result.files } : {}) },
        });
        return true;
      };
      if (!WORKING(r.status)) {
        once(`run:${r.runId}`, r.status === 'failed' ? r.error ?? 'The run failed' : r.status === 'cancelled' ? 'The run was stopped' : r.result?.summary || 'Finished', r.prState ? 'open' : null);
      }
      if (r.prNumber && r.prState === 'merged' && once(`pr:${r.repo}#${r.prNumber}:merged`, `Pull request #${r.prNumber} was merged`)) merged = true;
      if (r.prNumber && r.prState === 'closed') once(`pr:${r.repo}#${r.prNumber}:closed`, `Pull request #${r.prNumber} was closed without merging`);
    }
    if (runs.some((r) => WORKING(r.status))) move(c, 'in_progress');
    else if (runs.some((r) => r.prState === 'open')) move(c, 'in_review');
    else if (merged) move(c, 'done');
    else if (fresh && c.row.status !== 'done') move(c, 'ready');
    c.set({ run_mark: mark });
    return true;
  }, true);
}

interface LinkedRow { session_id: string; id: string; text: string; reference: DevReference & { checkedAt?: string } }

/** Asks GitHub about linked pull requests (someone else's, e.g. one Claude Code opened) in repositories the App can see. */
export async function refreshLinked(pid: string, ids: string[], now = Date.now()): Promise<void> {
  if (!ids.length) return;
  const rows = await query<LinkedRow>(
    `SELECT session_id, id, text, reference FROM dev_session_items
      WHERE project_id = $1 AND session_id = ANY($2::uuid[]) AND type = 'reference' AND state = 'active' AND reference->>'kind' = 'pull_request'`, [pid, ids]);
  const due = rows.filter((r) => (r.reference.prState ?? 'open') === 'open' && now - Date.parse(r.reference.checkedAt ?? '1970-01-01') > LINK_CHECK_MS).slice(0, 5);
  await Promise.all(due.map(async (r) => {
    const pr = pullRequestOf(r.reference.ref);
    const state = pr && (await FX.prStateOf(pid, pr.repo, pr.number).catch((err) => { console.warn(JSON.stringify({ msg: 'checking a linked pull request failed', pr: r.reference.ref, error: String(err) })); return null; }));
    if (!pr || !state) return;
    const all = rows.filter((x) => x.session_id === r.session_id);
    await mutate(pid, r.session_id, { email: null, agent: 'GitHub' }, async (c) => {
      const [cur] = await c.q<LinkedRow>('SELECT reference FROM dev_session_items WHERE project_id = $1 AND session_id = $2 AND id = $3', [pid, r.session_id, r.id]);
      const was = cur?.reference.prState;
      await c.q('UPDATE dev_session_items SET reference = $4::jsonb WHERE project_id = $1 AND session_id = $2 AND id = $3',
        [pid, r.session_id, r.id, JSON.stringify({ ...r.reference, prState: state, checkedAt: new Date(now).toISOString() })]);
      r.reference.prState = state;
      if (was === state) return;
      if (state !== 'open') c.event({ kind: 'run', text: `Pull request #${pr.number} was ${state === 'merged' ? 'merged' : 'closed without merging'}`, data: { prNumber: pr.number, prUrl: pr.url, prState: state, repo: pr.repo } });
      const open = all.some((x) => (x.reference.prState ?? 'open') === 'open');
      if (state === 'open' && c.row.status === 'in_progress') move(c, 'in_review');
      else if (state === 'merged' && !open) move(c, 'done');
      else if (state === 'closed' && !open && c.row.status === 'in_review') move(c, 'ready');
    }, true);
  }));
}

/** The repository a session's run works in: the one asked for, the last run's, or the only one that fits. */
async function pickRepo(pid: string, id: string, asked: string | undefined, runs: FixRun[]): Promise<string | undefined> {
  if (asked) return asked;
  const repos = (await FX.projectRepos(pid)).map((r) => r.fullName);
  if (repos.length < 2) return undefined; // startRun says so when there is none
  if (runs[0] && repos.includes(runs[0].repo)) return runs[0].repo;
  const refs = await query<{ reference: DevReference }>(
    `SELECT reference FROM dev_session_items WHERE project_id = $1 AND session_id = $2 AND type = 'reference' AND state = 'active'`, [pid, id]);
  const named = new Set(refs.map(({ reference: r }) => (r.kind === 'repository' ? r.ref : r.repo)).filter((r): r is string => !!r && repos.includes(r)));
  if (named.size === 1) return [...named][0];
  throw new HttpError(409, `This project has several repositories. Say which one the change goes into: ${repos.join(', ')}`);
}

export async function dispatchSession(pid: string, id: string, author: DevAuthor, input: DevSessionDispatchInput): Promise<DevSessionDispatchResult> {
  const instructions = input.instructions?.trim() ? text(input.instructions, LIMITS.instructions, 'instructions') : null;
  const row = await sessionRow(pid, id);
  if (pid === scratchpad(row.created_by).id) throw new HttpError(409, 'This session is in the Scratchpad, which has no repository. Move it to a project first, then send it to the GitHub Agent');
  if (row.status === 'archived') throw new HttpError(409, 'This session is archived. Change its status before dispatching it');
  const runs = await FX.runsOf(pid, [fingerprintOf(id)]);
  const repo = await pickRepo(pid, id, input.repo || undefined, runs);
  const claim = randomUUID();

  const claimed = await mutate(pid, id, author, async ({ q, row: now, set }) => {
    // what people and assistants put in last; what the agent and dispatching itself wrote doesn't count
    const [last] = await q<{ seq: number | null }>(
      `SELECT max(seq) AS seq FROM dev_session_events WHERE project_id = $1 AND session_id = $2 AND kind NOT IN ('run', 'dispatch', 'status') AND (agent IS NULL OR agent <> $3)`, [pid, id, GITHUB_AGENT]);
    const key = createHash('sha256').update(JSON.stringify([last?.seq ?? 0, instructions, input.repo ?? null])).digest('hex').slice(0, 32);
    const [prev] = now.dispatch_run ? await q<{ status: string }>('SELECT status FROM fix_runs WHERE project_id = $1 AND id = $2', [pid, now.dispatch_run]) : [];
    const again = now.dispatch_key === key && !!prev && prev.status !== 'failed' && prev.status !== 'cancelled';
    if (now.dispatch_run && ((prev && WORKING(prev.status)) || again)) return { runId: now.dispatch_run, same: now.dispatch_key === key };
    if (now.claim_id && now.claim_at && Date.now() - now.claim_at.getTime() < CLAIM_MS) return { busy: true as const };
    // the run gets the claim's id, so it's on record before it starts, also when this request dies right after that
    const before = { dispatched_at: now.dispatched_at, dispatch_key: now.dispatch_key, dispatch_run: now.dispatch_run };
    set({ claim_id: claim, claim_at: new Date(), dispatched_at: new Date(), dispatch_key: key, dispatch_run: claim });
    return { before, seq: now.seq };
  }, true);

  if ('busy' in claimed) return { run: null, started: false, message: 'The GitHub Agent is being started on this session right now by another request. Nothing more was started.' };
  if (claimed.runId !== undefined) {
    const run = await FX.getRun(pid, claimed.runId);
    const message = WORKING(run.status)
      ? `The GitHub Agent is already working on this session, so nothing more was started.${claimed.same ? '' : ' These new instructions were not passed on: dispatch again when it has finished.'}`
      : `This was already dispatched and nothing was added to the session since, so nothing more was started.${run.prUrl ? ` Its pull request: ${run.prUrl}.` : ''} To have the agent do more, add what should change (or pass instructions) and dispatch again.`;
    return { run, started: false, message };
  }

  const release = (fields: Parameters<Change['set']>[0], record: boolean) => mutate(pid, id, author, async (c) => {
    if (c.row.claim_id === claim) c.set({ claim_id: null, claim_at: null });
    c.set(fields);
    if (record) {
      c.event({ kind: 'dispatch', text: instructions ?? 'Dispatched to the GitHub Agent', data: { ...(run ? { runId: run.runId, repo: run.repo } : {}) } });
      // a run that ended already (it can within a second, when it can't start) has moved the session on
      const [now] = run ? await c.q<{ status: string }>('SELECT status FROM fix_runs WHERE project_id = $1 AND id = $2', [pid, run.runId]) : [];
      if (now && WORKING(now.status)) move(c, 'in_progress');
    }
  });
  let run: FixRun | undefined;
  try {
    run = await FX.startRun(pid, author.email, repo ? { repo } : {}, 'manual', { runId: claim, session: { id, title: row.title, instructions, seq: claimed.seq } });
  } catch (err) {
    await release(claimed.before, false).catch((e) => console.warn('releasing a dispatch claim failed', e));
    throw err;
  }
  await release({}, true);
  const open = runs.find((r) => r.prState === 'open' && r.repo === run!.repo);
  return {
    run, started: true,
    message: `The GitHub Agent started working in ${run.repo}. ${open ? `It adds its changes to pull request #${open.prNumber}` : 'When it has something to propose, it opens a draft pull request'} for a person to review; that takes a few minutes, up to about 15. The session shows how it goes.`,
  };
}
