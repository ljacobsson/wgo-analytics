import { runSuggestions } from '../lib/aiSearch/suggest';
import { runCrawl, runReview } from '../lib/siteReview/run';

/**
 * Invoked asynchronously by lib/siteReviews.ts (dispatch) with one crawl or review, or by lib/aiSearch/suggest.ts with
 * a batch of suggested AI search questions; never retried (MaximumRetryAttempts 0).
 */
export async function handler(req: { mode: 'crawl' | 'review' | 'ai_suggest'; projectId: string; id: string }): Promise<{ ok: true }> {
  if (req.mode === 'crawl') await runCrawl(req.projectId, req.id);
  else if (req.mode === 'ai_suggest') await runSuggestions(req.projectId, req.id);
  else await runReview(req.projectId, req.id);
  return { ok: true };
}
