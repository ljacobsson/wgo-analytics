import { runPlan } from '../lib/googleAds/run';

/** Invoked asynchronously by lib/googleAds/plans.ts (dispatch) with one plan; never retried (MaximumRetryAttempts 0). */
export async function handler(req: { projectId: string; id: string }): Promise<{ ok: true }> {
  await runPlan(req.projectId, req.id);
  return { ok: true };
}
