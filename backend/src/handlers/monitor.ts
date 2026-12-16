import { dispatchAnalyses } from '../lib/aiSearch/analysis';
import { dispatchScans as dispatchCompetitorScans } from '../lib/aiSearch/competitorScan';
import { dispatchChecks as dispatchOpportunityChecks } from '../lib/aiSearch/opportunities';
import { sweep as aiSearchSweep } from '../lib/aiSearch/runs';
import { sweep as competitorSweep } from '../lib/competitors';
import { sweepDeployments } from '../lib/deployments';
import { autoSweep, sweepPrStates } from '../lib/fixes';
import { runMonitor } from '../lib/monitor';
import { sweepUsage } from '../lib/limits';
import { sweep as siteReviewSweep } from '../lib/siteReviews';
import { sweep as summarySweep } from '../lib/summaries';

/**
 * Scheduled every minute: evaluates threshold and anomaly triggers, starts automatic GitHub Agent runs (every five
 * minutes, for projects that turned them on), checks whether its open pull requests were merged, and starts scheduled
 * site reviews and AI search runs, and hands analyses of AI search answers, and the opportunity checks and competitor scan after each finished AI search run,
 * to SiteReviewFunction, and starts scheduled competitor checks. With none in use it costs a few small DSQL queries, so an idle
 * install stays close to free.
 */
export async function handler(): Promise<object> {
  const [result, fixes] = await Promise.all([
    runMonitor(),
    autoSweep().catch((err) => {
      console.warn(JSON.stringify({ msg: 'GitHub Agent sweep failed', error: String(err) }));
      return { started: 0 };
    }),
    // merged or closed pull requests of the GitHub Agent
    sweepPrStates().catch((err) => console.warn(JSON.stringify({ msg: 'checking pull requests failed', error: String(err) }))),
    // site findings whose merged pull request waits for the next release (every 10 minutes)
    sweepDeployments().catch((err) => console.warn(JSON.stringify({ msg: 'checking deployments failed', error: String(err) }))),
    // scheduled site reviews (every 15 minutes)
    siteReviewSweep().catch((err) => console.warn(JSON.stringify({ msg: 'site review sweep failed', error: String(err) }))),
    // scheduled executive summaries, and runs that died (every 15 minutes)
    summarySweep().catch((err) => console.warn(JSON.stringify({ msg: 'executive summary sweep failed', error: String(err) }))),
    // scheduled AI search runs, and questions that can't finish any more (every 15 minutes)
    aiSearchSweep().catch((err) => console.warn(JSON.stringify({ msg: 'ai search sweep failed', error: String(err) }))),
    // analyses of AI search answers waiting for SiteReviewFunction, or whose function ran out of time
    dispatchAnalyses().catch((err) => console.warn(JSON.stringify({ msg: 'handing over ai search analyses failed', error: String(err) }))),
    // AI search's opportunity checks for runs that finished since the last minute
    dispatchOpportunityChecks().catch((err) => console.warn(JSON.stringify({ msg: 'handing over ai search opportunity checks failed', error: String(err) }))),
    // the businesses in the latest finished AI search run's answers that aren't named as competitors yet
    dispatchCompetitorScans().catch((err) => console.warn(JSON.stringify({ msg: 'handing over ai search competitor scans failed', error: String(err) }))),
    // scheduled competitor checks, and checks whose function died (every 15 minutes)
    competitorSweep().catch((err) => console.warn(JSON.stringify({ msg: 'competitor watch sweep failed', error: String(err) }))),
    // Workspaces mode: each workspace's volume this month, its limit warnings and pauses (every 15 minutes)
    sweepUsage().catch((err) => console.warn(JSON.stringify({ msg: 'workspace usage sweep failed', error: String(err) }))),
  ]);
  if (result.evaluated || result.failed || fixes.started) console.log(JSON.stringify({ ...result, fixRunsStarted: fixes.started }));
  return { ...result, fixRunsStarted: fixes.started };
}
