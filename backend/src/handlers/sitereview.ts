import { runAnalysis } from '../lib/aiSearch/analysis';
import { runSuggestions } from '../lib/aiSearch/suggest';
import { runCrawl, runReview } from '../lib/siteReview/run';

/**
 * Invoked asynchronously by lib/siteReviews.ts (dispatch) with one crawl or review, by lib/aiSearch/suggest.ts with
 * a batch of suggested AI search questions, or by lib/aiSearch/analysis.ts with an analysis of AI search answers; never
 * retried (MaximumRetryAttempts 0): an analysis that doesn't finish is handed over again by the monitor.
 */
export async function handler(req: { mode: 'crawl' | 'review' | 'ai_suggest' | 'ai_analyze'; projectId: string; id: string }): Promise<{ ok: true }> {
  if (req.mode === 'crawl') await runCrawl(req.projectId, req.id);
  else if (req.mode === 'ai_suggest') await runSuggestions(req.projectId, req.id);
  else if (req.mode === 'ai_analyze') await runAnalysis(req.projectId, req.id);
  else await runReview(req.projectId, req.id);
  return { ok: true };
}
