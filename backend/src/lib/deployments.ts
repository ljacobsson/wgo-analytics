import type { SiteFindingOutcome } from '../contract';
import { execute, query } from './db';
import { getJobState, setJobState } from './jobState';

/**
 * When a site finding's change went live. Its GitHub Agent pull request was merged at mergedAt (GitHub's merged_at);
 * the deployment is the first web release WGO sees after that (releases come from the SDK's `release` option, see
 * lib/releases.ts), or the merge itself when the site reports no releases, or no new release came within WAIT_DAYS.
 * The outcome is kept on the finding (site_findings.outcome), with the pull request, so it outlives a later run.
 */

const DAY = 86_400_000;
/** How long to wait for a release after the merge before taking the merge as the deployment. */
export const WAIT_DAYS = 7;
/** A site that sent no release in this many days before the merge "reports no releases". */
const RECENT_DAYS = 30;
const SWEEP_JOB = 'finding_deployments';
const SWEEP_MS = 10 * 60_000;
const SWEEP_MAX = 500;

type Deployment = Pick<SiteFindingOutcome, 'deployedAt' | 'release' | 'basis'>;

export async function detectDeployment(pid: string, mergedAt: Date, now = Date.now()): Promise<Deployment> {
  const [next] = await query<{ version: string; first_seen: Date }>(
    `SELECT version, first_seen FROM releases WHERE project_id = $1 AND kind = 'web' AND first_seen > $2 ORDER BY first_seen, version LIMIT 1`, [pid, mergedAt]);
  if (next) return { deployedAt: next.first_seen.toISOString(), release: next.version, basis: 'release' };
  const [recent] = await query(`SELECT 1 FROM releases WHERE project_id = $1 AND kind = 'web' AND last_seen > $2 LIMIT 1`, [pid, new Date(mergedAt.getTime() - RECENT_DAYS * DAY)]);
  if (!recent) return { deployedAt: mergedAt.toISOString(), release: null, basis: 'no_releases' };
  if (now - mergedAt.getTime() >= WAIT_DAYS * DAY) return { deployedAt: mergedAt.toISOString(), release: null, basis: 'no_new_release' };
  return { deployedAt: null, release: null, basis: null }; // waiting for the next release
}

/** A GitHub Agent pull request for site findings was merged: its findings get an outcome, deployed or waiting. */
export async function recordMerge(pid: string, runId: string, mergedAt: Date, now = Date.now()): Promise<void> {
  const [run] = await query<{ pr_number: number | null; pr_url: string | null }>('SELECT pr_number, pr_url FROM fix_runs WHERE project_id = $1 AND id = $2', [pid, runId]);
  if (!run?.pr_number || !run.pr_url) return;
  const outcome: SiteFindingOutcome = { runId, prNumber: run.pr_number, prUrl: run.pr_url, mergedAt: mergedAt.toISOString(), ...await detectDeployment(pid, mergedAt, now) };
  await execute('UPDATE site_findings SET outcome = $3 WHERE project_id = $1 AND fix_run_id = $2', [pid, runId, JSON.stringify(outcome)]);
}

/** From the monitor (every minute, acting every 10): findings still waiting for the release after their merge. */
export async function sweepDeployments(now = Date.now()): Promise<{ deployed: number }> {
  const last = await getJobState(SWEEP_JOB);
  if (last && now - last.getTime() < SWEEP_MS - 5000) return { deployed: 0 };
  await setJobState(SWEEP_JOB, new Date(now));
  const rows = await query<{ project_id: string; id: string; outcome: SiteFindingOutcome }>(
    `SELECT project_id, id, outcome FROM site_findings WHERE outcome IS NOT NULL AND outcome->>'deployedAt' IS NULL LIMIT ${SWEEP_MAX}`);
  // the findings of one pull request share the answer
  const byMerge = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${r.project_id}|${r.outcome.mergedAt}`;
    byMerge.set(k, [...(byMerge.get(k) ?? []), r]);
  }
  let deployed = 0;
  for (const list of byMerge.values()) {
    const { project_id: pid, outcome } = list[0];
    const d = await detectDeployment(pid, new Date(outcome.mergedAt), now);
    if (!d.deployedAt) continue;
    for (const r of list) {
      await execute(`UPDATE site_findings SET outcome = $3 WHERE project_id = $1 AND id = $2 AND outcome->>'deployedAt' IS NULL`, [pid, r.id, JSON.stringify({ ...r.outcome, ...d })]);
      deployed++;
    }
  }
  return { deployed };
}
