import { query } from './db';

/**
 * The two Instant Demo lookups the ingest path needs (lib/demos.ts has the rest), apart so the ingest function
 * doesn't bundle the simulator.
 */

// project -> demo or not, per container. A project never becomes or stops being a demo, so only expiry matters.
const demoCache = new Map<string, { demo: boolean; exp: number }>();
export async function isDemoProject(pid: string): Promise<boolean> {
  const hit = demoCache.get(pid);
  if (hit && hit.exp > Date.now()) return hit.demo;
  const [row] = await query<{ expires_at: Date | null }>('SELECT expires_at FROM projects WHERE id = $1', [pid]);
  const demo = !!row?.expires_at;
  demoCache.set(pid, { demo, exp: Date.now() + 5 * 60_000 });
  if (demoCache.size > 5000) demoCache.delete(demoCache.keys().next().value!);
  return demo;
}

const firstSeen = new Set<string>();
/** Records when WGO got a demo's first event (time to first data), once per project and container. */
export async function markFirstData(pid: string, at = new Date()): Promise<void> {
  if (firstSeen.has(pid)) return;
  firstSeen.add(pid);
  if (firstSeen.size > 5000) firstSeen.clear();
  await query('UPDATE demo_runs SET first_data_at = $2 WHERE project_id = $1 AND first_data_at IS NULL', [pid, at]).catch((err) => console.warn('demo first data', err));
}
