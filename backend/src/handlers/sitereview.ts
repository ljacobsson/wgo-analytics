import { runAnalysis } from '../lib/aiSearch/analysis';
import { runCompetitorScan } from '../lib/aiSearch/competitorScan';
import { runOpportunityChecks } from '../lib/aiSearch/opportunityChecks';
import { runSuggestions } from '../lib/aiSearch/suggest';
import { runCrawl, runReview } from '../lib/siteReview/run';

/**
 * Invoked asynchronously by lib/siteReviews.ts (dispatch) with one crawl or review, by lib/aiSearch/suggest.ts with
 * a batch of suggested AI search questions, by lib/aiSearch/analysis.ts with an analysis of AI search answers, or by
 * lib/aiSearch/opportunities.ts with AI search's opportunity checks (id: the run they follow, or a manual check's), or by
 * lib/aiSearch/competitorScan.ts with a finished run to read for competitors the settings don't name (id: the run); never
 * retried (MaximumRetryAttempts 0): an analysis that doesn't finish is handed over again by the monitor.
 */
export async function handler(req: { mode: 'crawl' | 'review' | 'ai_suggest' | 'ai_analyze' | 'ai_opportunities' | 'ai_competitors'; projectId: string; id: string }): Promise<{ ok: true }> {
  if (req.mode === 'crawl') await runCrawl(req.projectId, req.id);
  else if (req.mode === 'ai_suggest') await runSuggestions(req.projectId, req.id);
  else if (req.mode === 'ai_analyze') await runAnalysis(req.projectId, req.id);
  else if (req.mode === 'ai_opportunities') await runOpportunityChecks(req.projectId, req.id);
  else if (req.mode === 'ai_competitors') await runCompetitorScan(req.projectId, req.id);
  else await runReview(req.projectId, req.id);
  return { ok: true };
}
