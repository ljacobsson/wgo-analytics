import { runSummary } from '../lib/summaries';

/**
 * Invoked asynchronously by lib/summaries/index.ts (dispatch) with one executive summary run: computes its report,
 * keeps it, then notifies the triggers and emails the recipients. Never retried (MaximumRetryAttempts 0): a run that
 * doesn't finish is marked failed by the monitor's sweep.
 */
export async function handler(req: { projectId: string; id: string }): Promise<{ ok: true }> {
  await runSummary(req.projectId, req.id);
  return { ok: true };
}
