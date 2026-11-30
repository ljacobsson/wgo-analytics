import { runCrawl, runReview } from '../lib/siteReview/run';

/** Invoked asynchronously by lib/siteReviews.ts (dispatch) with one crawl or review; never retried (MaximumRetryAttempts 0). */
export async function handler(req: { mode: 'crawl' | 'review'; projectId: string; id: string }): Promise<{ ok: true }> {
  if (req.mode === 'crawl') await runCrawl(req.projectId, req.id);
  else await runReview(req.projectId, req.id);
  return { ok: true };
}
