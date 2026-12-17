import type { Context } from 'aws-lambda';
import { checkBudgets } from '../lib/budgets';
import { expireDemos } from '../lib/demos';
import { cleanupCookieless } from '../lib/cookieless';
import { compactAllDatasets } from '../lib/datasets';
import { runErasures } from '../lib/erasures';
import { reportCluster } from '../lib/cluster';
import { purgeDeletedProjects } from '../lib/purge';
import { runRetention } from '../lib/retention';
import { runSearchSync } from '../lib/searchConsole';
import { detectSites } from '../lib/sites';
import { refreshDueTargets } from '../lib/lighthouse';
import { runRerolls, runRollups, runSignalCounts } from '../lib/rollups';
import { moveLegacyRows, runCompaction } from '../lib/store/maintain';
import { runVisitorDays } from '../lib/visitors';

/**
 * Scheduled every 15 minutes (one at a time): moving raw rows left in DSQL by older versions into Parquet
 * (until there are none), removing the data of deleted projects, merging small Parquet files, hourly rollups,
 * hourly cluster metrics, daily retention.
 * Each step resumes where it stopped, so a run that hits its time budget simply continues next time.
 */
export async function handler(_event: unknown, context: Context): Promise<object> {
  const deadline = Date.now() + Math.min(context.getRemainingTimeInMillis() - 90_000, 12 * 60_000);
  const legacy = await moveLegacyRows(deadline);
  // Instant Demo projects past their expiry (lib/demos.ts): deleted like any project, so the purge below removes their data
  const demos = await expireDemos(Math.min(deadline, Date.now() + 60_000)).catch((err) => {
    console.warn('expiring demos failed', err);
    return null;
  });
  // data of deleted projects; usually nothing to do. Gets a share of the run so a big project can't starve the rest.
  const purge = await purgeDeletedProjects(Math.min(deadline, Date.now() + 3 * 60_000));
  // merging gets a share of the run, so rollups and retention always get time too
  const compaction = await runCompaction(Math.min(deadline, Date.now() + 4 * 60_000));
  // imported datasets (lib/datasets/): each import is a file, merged here keeping each record's latest version
  const datasets = await compactAllDatasets(Math.min(deadline, Date.now() + 2 * 60_000)).catch((err) => {
    console.error('dataset compaction failed', err);
    return null;
  });
  // GDPR requests (lib/erasures.ts): after compaction, so the two never rewrite the same files; a share of the run
  const erasures = await runErasures(Math.min(deadline, Date.now() + 3 * 60_000)).catch((err) => {
    console.error('erasures failed', err);
    return null;
  });
  const rollups = await runRollups(deadline);
  // spans, logs and metric points per hour (the Costs page); a first run backfills a day per pass, with a share of the run
  const signals = await runSignalCounts(Math.min(deadline, Date.now() + 3 * 60_000));
  const cluster = await reportCluster().catch((err) => {
    console.warn('cluster metrics failed', err);
    return null;
  });
  // projects whose error suppression rules changed: recount their rolled hours that hold errors
  const rerolls = rollups.caughtUp ? await runRerolls(Math.min(deadline, Date.now() + 3 * 60_000), rollups.until) : null;
  // cost budgets: alerts and pausing collection (Cost Explorer is cached, so this asks AWS at most twice a day)
  const budgets = await checkBudgets().catch((err) => {
    console.warn('checking budgets failed', err);
    return null;
  });
  // per-visitor-per-day rows for retention cohorts, built from complete days; gets a share of the run
  const visitors = rollups.caughtUp ? await runVisitorDays(Math.min(deadline, Date.now() + 5 * 60_000), rollups.until) : null;
  // each project's public website, re-checked daily (ScreenshotFunction takes the homepage screenshots)
  const sites = await detectSites(Math.min(deadline, Date.now() + 2 * 60_000)).catch((err) => {
    console.warn('detecting sites failed', err);
    return null;
  });
  // the pages Lighthouse audits (lib/lighthouse.ts): each enabled project's top pages, picked again daily; after detectSites
  const lighthouse = await refreshDueTargets(Math.min(deadline, Date.now() + 2 * 60_000)).catch((err) => {
    console.warn('lighthouse targets failed', err);
    return null;
  });
  // Google Search Console numbers of connected projects (lib/searchConsole.ts), every few hours; gets a share of the run
  const search = await runSearchSync(Math.min(deadline, Date.now() + 2 * 60_000)).catch((err) => {
    console.warn('search console sync failed', err);
    return null;
  });
  // raw events are only deleted after they are rolled up (and turned into visitor_days); retention waits until rollups have caught up
  const retention = rollups.caughtUp ? await runRetention(deadline, rollups.until, Date.now(), visitors?.until, signals.until) : { done: false, deleted: {} };
  // cookieless visits (lib/cookieless.ts): salts, page-load mappings and visits older than two days
  const cookieless = await cleanupCookieless(Math.min(deadline, Date.now() + 60_000)).catch((err) => {
    console.warn('cookieless cleanup failed', err);
    return null;
  });
  const result = { legacy, demos, purge, compaction, datasets, erasures, rollups, signals, rerolls, budgets, visitors, sites, lighthouse, search, cookieless, cluster, retention };
  console.log(JSON.stringify(result));
  return result;
}
