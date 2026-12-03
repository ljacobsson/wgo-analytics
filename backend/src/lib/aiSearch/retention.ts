import { execute, query } from '../db';
import { ROLLUP_RETENTION_DAYS } from '../rollups';
import { location } from '../store/files';
import { dayOf } from '../store/tables';

/**
 * Cleanup of what AI search keeps besides its Parquet tables (which retention.ts expires with the other raw tables):
 * the raw provider responses in S3 live as long as the answers (ROLLUP_RETENTION_DAYS); finished runs and their
 * executions (DSQL, operational state) for RUN_RETENTION_DAYS.
 */

const DAY = 86_400_000;
export const RUN_RETENTION_DAYS = 90;
const BATCH = 500;

const rawPrefix = (pid: string) => `ai-search/project_id=${pid}/`;

/** Expire one project's old raw responses and runs; false when it ran out of time. */
export async function expireAiSearch(pid: string, now: number, deadline: number): Promise<boolean> {
  const cutoffDay = dayOf(now - ROLLUP_RETENTION_DAYS * DAY);
  const prefix = rawPrefix(pid);
  for (;;) {
    if (Date.now() > deadline) return false;
    // keys are ai-search/project_id=<pid>/<yyyy-mm-dd>/<id>.json.gz, listed in day order
    const old = await location().list(prefix, { until: (k) => k.slice(prefix.length, prefix.length + 10) >= cutoffDay });
    const expired = old.filter((f) => f.key.slice(prefix.length, prefix.length + 10) < cutoffDay);
    if (!expired.length) break;
    await location().remove(expired.map((f) => f.key));
  }
  const runs = await query<{ id: string }>(
    `SELECT id FROM ai_search_runs WHERE project_id = $1 AND finished_at < $2 ORDER BY finished_at LIMIT 100`, [pid, new Date(now - RUN_RETENTION_DAYS * DAY)]);
  for (const r of runs) {
    for (;;) {
      if (Date.now() > deadline) return false;
      const n = await execute(
        `DELETE FROM ai_search_executions WHERE project_id = $1 AND id IN (SELECT id FROM ai_search_executions WHERE project_id = $1 AND run_id = $2 LIMIT ${BATCH})`,
        [pid, r.id]);
      if (n < BATCH) break;
    }
    await execute('DELETE FROM ai_search_runs WHERE project_id = $1 AND id = $2', [pid, r.id]);
  }
  return runs.length < 100;
}

/** A deleted project's raw responses (its tables are purged with the others, purge.ts). */
export async function purgeAiSearchFiles(pid: string): Promise<number> {
  let n = 0;
  for (;;) {
    const files = await location().list(rawPrefix(pid));
    if (!files.length) return n;
    await location().remove(files.map((f) => f.key));
    n += files.length;
    if (files.length < 1000) return n;
  }
}
