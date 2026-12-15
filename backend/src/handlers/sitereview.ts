import { runAnalysis } from '../lib/aiSearch/analysis';
import { runCompetitorCrawl } from '../lib/aiSearch/competitorCrawl';
import { runCompetitorScan } from '../lib/aiSearch/competitorScan';
import { runOpportunityChecks } from '../lib/aiSearch/opportunityChecks';
import { runSuggestions } from '../lib/aiSearch/suggest';
import { runImageRequest } from '../lib/outreachImages';
import { runBatch as runOutreachBatch } from '../lib/outreachPosts';
import { runCheck as runCompetitorCheck } from '../lib/competitors/check';
import { runSuggestions as runCompetitorSuggestions } from '../lib/competitors/suggest';
import { runComparison as runCompetitorComparison } from '../lib/competitors/compare';
import { runCrawl, runReview } from '../lib/siteReview/run';

/**
 * Invoked asynchronously by lib/siteReviews.ts (dispatch) with one crawl or review, by lib/aiSearch/suggest.ts with
 * a batch of suggested AI search questions, by lib/aiSearch/analysis.ts with an analysis of AI search answers, or by
 * lib/aiSearch/opportunities.ts with AI search's opportunity checks (id: the run they follow, or a manual check's), or by
 * lib/aiSearch/competitorScan.ts with a finished run to read for competitors the settings don't name (id: the run), or by
 * lib/aiSearch/competitorCrawl.ts with a crawl of a competitor's cited pages (id: the crawl), or by lib/outreachPosts.ts
 * with a batch of suggested social posts (id: the batch), or by lib/outreachImages.ts with one post's image to make
 * (id: the post), or by lib/competitors/index.ts with one competitor's check (id: the check) or a batch of suggested
 * competitors (id: the batch) or a comparison on the topics (id: the comparison, lib/competitors/compare.ts); never
 * retried (MaximumRetryAttempts 0): an analysis that doesn't finish is handed over again by the monitor.
 */
export async function handler(req: { mode: 'crawl' | 'review' | 'ai_suggest' | 'ai_analyze' | 'ai_opportunities' | 'ai_competitors' | 'ai_competitor_crawl' | 'outreach_suggest' | 'outreach_image' | 'competitor_check' | 'competitor_suggest' | 'competitor_compare'; projectId: string; id: string }): Promise<{ ok: true }> {
  if (req.mode === 'crawl') await runCrawl(req.projectId, req.id);
  else if (req.mode === 'ai_suggest') await runSuggestions(req.projectId, req.id);
  else if (req.mode === 'ai_analyze') await runAnalysis(req.projectId, req.id);
  else if (req.mode === 'ai_opportunities') await runOpportunityChecks(req.projectId, req.id);
  else if (req.mode === 'ai_competitors') await runCompetitorScan(req.projectId, req.id);
  else if (req.mode === 'ai_competitor_crawl') await runCompetitorCrawl(req.projectId, req.id);
  else if (req.mode === 'outreach_suggest') await runOutreachBatch(req.projectId, req.id);
  else if (req.mode === 'outreach_image') await runImageRequest(req.projectId, req.id);
  else if (req.mode === 'competitor_check') await runCompetitorCheck(req.projectId, req.id);
  else if (req.mode === 'competitor_suggest') await runCompetitorSuggestions(req.projectId, req.id);
  else if (req.mode === 'competitor_compare') await runCompetitorComparison(req.projectId, req.id);
  else await runReview(req.projectId, req.id);
  return { ok: true };
}
