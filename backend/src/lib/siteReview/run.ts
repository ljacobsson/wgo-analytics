import { AfterToolCallEvent, Agent, NullConversationManager, type Model } from '@strands-agents/sdk';
import type { FixStep, SiteReviewNotice } from '../../contract';
import { execute, query } from '../db';
import { effectiveConfig, type EffectiveConfig } from '../fixConfig';
import { estimateCost, makeModel, type Usage } from '../fixAgent/agent';
import { HttpError } from '../http';
import * as SR from '../siteReviews';
import { location } from '../store/files';
import { fetchText, openSiteBrowser, type FetchText, type SiteBrowser } from './browser';
import { runChecks } from './checks';
import { lighthouseChecks } from './lighthouse';
import { latestReports } from '../lighthouse';
import { byViews, crawlPage, crawlSite, reviewable, type CrawlSnapshot, type PageSnapshot } from './crawl';
import { notifySiteReview } from '../triggers';
import type { FindingDraft } from './checks';
import { firstMessage, SYSTEM_PROMPT } from './prompt';
import { reviewTools, stepSummary, type GoogleDeps } from './tools';
import { aiSearchSide, type AiSearchBrief, type AiSearchDeps } from './aiSearch';
import { experimentsSide, type ExperimentsSide } from './experiments';
import { adsContext, googleVisitors, pageQueries, searchContext, searchLine, siteQueries } from './google';
import { money } from '../googleAds/report';
import { goalsSummary, pageDetail, pageTraffic, topPaths } from './traffic';
import { contextFor } from '../companyContext';

/**
 * What SiteReviewFunction runs (handlers/sitereview.ts), one crawl or review per invocation.
 *
 * A review: crawl the site (reusing a crawl cached in the last 3 hours), run the fixed checks, then let the agent read
 * the pages and traffic and report findings. Bounded like the GitHub Agent: model turns and tokens, wall-clock time
 * (it stops itself before the Lambda's 15 minutes) and cancellation from the dashboard (checked after every tool call).
 */

const DEADLINE_MS = 13.5 * 60_000;
const CRAWL_MS = 5 * 60_000;
const DISCOVER_PAGES = 200;
const SCREENSHOTS = 5;
const FLUSH_MS = 4000;
const MAX_STEPS = 200;

const env = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Seam for tests: everything that talks to the outside world. */
export interface Deps {
  model: (cfg: EffectiveConfig) => Model | Promise<Model>;
  browser: (origin: string) => Promise<SiteBrowser>;
  fetchText: FetchText;
}

const DEFAULT_DEPS: Deps = { model: makeModel, browser: openSiteBrowser, fetchText };

const saver = (pid: string, crawlId: string) => async (path: string, device: 'desktop' | 'mobile', bytes: Uint8Array) => {
  const key = SR.shotKey(pid, crawlId, path, device);
  await location().put(key, bytes);
  return key;
};

/** Writes the pages found so far at most every few seconds (setup polls them). */
function progressWriter(pid: string, crawlId: string) {
  let last = 0;
  return async (pages: unknown[], force = false) => {
    if (!force && Date.now() - last < FLUSH_MS) return;
    last = Date.now();
    await execute('UPDATE site_crawls SET pages = $3::jsonb WHERE project_id = $1 AND id = $2', [pid, crawlId, JSON.stringify(pages)]);
  };
}

// ---------------------------------------------------------------- crawl (setup)

/** A crawl started from setup: every page it can find (exclusions aren't applied, so setup can preview them). */
export async function runCrawl(pid: string, id: string, deps: Deps = DEFAULT_DEPS): Promise<void> {
  const started = await execute(`UPDATE site_crawls SET status = 'running' WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, id]);
  if (!started) return;
  const row = (await SR.crawlRow(pid, id))!;
  try {
    const traffic = await topPaths(pid);
    const write = progressWriter(pid, id);
    const snap = await crawlSite(() => deps.browser(row.origin), deps.fetchText, {
      origin: row.origin, exclude: [], maxPages: DISCOVER_PAGES, traffic, deadline: Date.now() + 11 * 60_000,
      screenshots: SCREENSHOTS, saveImage: saver(pid, id), progress: (p) => write(p),
    });
    await finishCrawl(pid, id, snap);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'site crawl failed', crawl: id, error: String(err), stack: (err as Error)?.stack }));
    await execute(`UPDATE site_crawls SET status = 'failed', error = $3, finished_at = now() WHERE project_id = $1 AND id = $2`,
      [pid, id, `The crawl failed: ${String((err as Error)?.message ?? err).slice(0, 300)}`]);
  }
}

const crawlPages = (snap: CrawlSnapshot) => snap.pages.map(crawlPage).sort(byViews);

async function finishCrawl(pid: string, id: string, snap: CrawlSnapshot): Promise<void> {
  const key = await SR.saveSnapshot(pid, id, snap);
  const ok = snap.pages.some((p) => p.data);
  await execute(`UPDATE site_crawls SET status = $3, pages = $4::jsonb, data_key = $5, error = $6, finished_at = now() WHERE project_id = $1 AND id = $2`,
    [pid, id, ok ? 'done' : 'failed', JSON.stringify(crawlPages(snap)), key, ok ? null : `No page of ${snap.origin} could be read${snap.pages[0]?.error ? `: ${snap.pages[0].error}` : snap.pages[0] ? ` (the home page answered ${snap.pages[0].status})` : ''}`]);
  await SR.pruneCrawls(pid).catch((err) => console.warn(JSON.stringify({ msg: 'pruning site crawls failed', project: pid, error: String(err) })));
}

// ---------------------------------------------------------------- review

async function status(pid: string, id: string): Promise<string | null> {
  return (await query<{ status: string }>('SELECT status FROM site_reviews WHERE project_id = $1 AND id = $2', [pid, id]))[0]?.status ?? null;
}

/** Final update; never overwrites a review the dashboard cancelled. Whether it was the final update. */
async function finish(pid: string, id: string, fields: Record<string, unknown>): Promise<boolean> {
  const keys = Object.keys(fields);
  const json = new Set(['counts', 'steps']);
  const set = keys.map((k, i) => `${k} = $${i + 3}${json.has(k) ? '::jsonb' : ''}`).join(', ');
  return (await execute(`UPDATE site_reviews SET ${set}, finished_at = now() WHERE project_id = $1 AND id = $2 AND status = 'running'`,
    [pid, id, ...keys.map((k) => (json.has(k) ? JSON.stringify(fields[k]) : fields[k]))])) > 0;
}

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 } as const;

/** Tell the project's site_review triggers (lib/triggers.ts) that a review ended; never fails the review. */
async function notifyEnd(pid: string, id: string, fresh: string[]): Promise<void> {
  try {
    const r = await SR.getReview(pid, id);
    if (r.status !== 'done' && r.status !== 'failed') return;
    const top = fresh.length ? (await SR.listFindings(pid, { ids: fresh.slice(0, 100) })).filter((f) => f.status === 'open').slice(0, 5) : [];
    const notice: SiteReviewNotice = {
      id, status: r.status, trigger: r.trigger, origin: r.origin, pages: r.pages, found: r.found, stillOpen: r.stillOpen, resolved: r.resolved,
      overview: r.summary, error: r.error, findings: top.map((f) => ({ id: f.id, title: f.title, severity: f.severity, category: f.category, path: f.path })),
    };
    await notifySiteReview(pid, notice);
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'site review notifications failed', review: id, error: String(err) }));
  }
}

type Step = (tool: string, summary: string, error?: boolean) => void;

/**
 * Search Console and Google Ads, when the project connected them. A source that fails is left out of the review (the
 * step list and the agent's brief say so); it never fails the review.
 */
async function googleSide(pid: string, origin: string, step: Step): Promise<{ deps?: GoogleDeps; brief: { search: string | null; ads: string | null; unavailable: string[] } }> {
  const unavailable: string[] = [];
  const failed = (what: string) => (err: unknown) => {
    console.warn(JSON.stringify({ msg: `site review: ${what} failed`, project: pid, error: String(err) }));
    const why = err instanceof HttpError ? err.message : 'it couldn’t be read';
    step('google', `${what}: ${why}`.slice(0, 200), true);
    unavailable.push(`${what} is connected but couldn't be read for this review: review without it.`);
    return null;
  };
  const [search, ads] = await Promise.all([searchContext(pid).catch(failed('Search Console')), adsContext(pid, origin).catch(failed('Google Ads'))]);
  if (!search && !ads) return { brief: { search: null, ads: null, unavailable } };
  const visitors = await googleVisitors(pid).catch((err) => {
    console.warn(JSON.stringify({ msg: 'site review: counting visitors from Google failed', project: pid, error: String(err) }));
    return null;
  });
  let searchBrief: string | null = null, adsBrief: string | null = null;
  if (search) {
    const shown = [...search.pages.values()].filter((n) => n.impressions).length;
    searchBrief = `property ${search.site}, ${search.from} to ${search.to}: ${searchLine(search.totals)}; ${shown} pages shown in search`;
    step('google', `Search Console: ${search.totals.clicks} clicks, ${search.totals.impressions} impressions on ${shown} pages (${search.from} to ${search.to})`);
  }
  if (ads) {
    const all = [...ads.landings.values()];
    const clicks = all.reduce((a, l) => a + l.clicks, 0), cost = all.reduce((a, l) => a + l.cost, 0);
    const pages = all.filter((l) => l.clicks).length;
    adsBrief = `account ${ads.account}, ${ads.from} to ${ads.to}: ${clicks} ad clicks to this site for ${money(cost, ads.currency)}, on ${pages} landing page${pages === 1 ? '' : 's'}`;
    step('google', `Google Ads: ${clicks} clicks on ${pages} landing pages (${ads.from} to ${ads.to})`);
  }
  return {
    deps: { search, ads, visitors, pageQueries: (path) => (search ? pageQueries(pid, search, path) : Promise.resolve([])), siteQueries: () => (search ? siteQueries(pid, search) : Promise.resolve([])) },
    brief: { search: searchBrief, ads: adsBrief, unavailable },
  };
}

/** The project's A/B tests and their results; ones that can't be read are left out of the review, like Google's. */
async function experimentsOf(pid: string, step: Step): Promise<ExperimentsSide | null> {
  try {
    const x = await experimentsSide(pid);
    if (x) step('experiments', `${x.brief.length} A/B test${x.brief.length === 1 ? '' : 's'}: ${x.counts.running} running, ${x.counts.decided} decided, ${x.counts.shipped} shipped`);
    return x;
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'site review: reading experiments failed', project: pid, error: String(err) }));
    step('experiments', 'The A/B tests couldn’t be read for this review', true);
    return null;
  }
}

/** AI search's side (category ai_visibility); one that fails is left out of the review, like Google's. */
async function aiSide(pid: string, step: Step): Promise<{ deps: AiSearchDeps; brief: AiSearchBrief } | null> {
  try {
    const r = await aiSearchSide(pid);
    step('ai_search', r.brief.brand ? `${r.brief.answers} AI answers in 30 days, ${r.brief.reported.length} found by AI search's checks` : 'AI traffic only (AI search isn’t set up)');
    return r;
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'site review: reading AI search failed', project: pid, error: String(err) }));
    step('ai_search', 'AI search couldn’t be read for this review', true);
    return null;
  }
}

export async function runReview(pid: string, id: string, deps: Deps = DEFAULT_DEPS): Promise<void> {
  const started = await execute(`UPDATE site_reviews SET status = 'running', started_at = now() WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, id]);
  if (!started) return;
  const t0 = Date.now();
  const review = await SR.reviewRow(pid, id);
  const cfg = await effectiveConfig(pid);
  if (cfg.modelId !== review.model_id) await execute('UPDATE site_reviews SET model_id = $3 WHERE project_id = $1 AND id = $2', [pid, id, cfg.modelId]);
  const steps: FixStep[] = [];
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };
  const tally: SR.Tally = { found: 0, stillOpen: 0, resolved: 0 };
  // ids of the findings this review counts as new (for the notification), and the limit on them (maxFindings)
  const fresh: string[] = [];
  let max: number | null = null;
  // one at a time: the agent's tool calls of one turn run concurrently, and each must see the count the one before left
  let queue: Promise<unknown> = Promise.resolve();
  const record = (d: FindingDraft, impact: number, prev: string | null, canAdd: boolean | (() => boolean)) => {
    const run = queue.then(async () => {
      const before = tally.found;
      const r = await SR.recordFinding(pid, id, d, impact, tally, prev, typeof canAdd === 'function' ? canAdd() : canAdd);
      if (tally.found > before && r && r !== SR.OVER_LIMIT) fresh.push(r);
      return r;
    });
    queue = run.catch(() => undefined);
    return run;
  };
  const cancel = new AbortController();
  let pages = 0;
  const step = (tool: string, summary: string, error = false) => {
    if (steps.length < MAX_STEPS) steps.push({ ts: new Date().toISOString(), tool, summary: summary.slice(0, 200), ...(error ? { error } : {}) });
  };
  const counts = () => ({ pages, ...tally });
  let flushed = 0;
  const flush = async (force = false) => {
    if (!force && Date.now() - flushed < FLUSH_MS) return;
    flushed = Date.now();
    const u = usage;
    await execute(`UPDATE site_reviews SET steps = $3::jsonb, counts = $4::jsonb, input_tokens = $5, output_tokens = $6 WHERE project_id = $1 AND id = $2`,
      [pid, id, JSON.stringify(steps), JSON.stringify(counts()), u.inputTokens + (u.cacheReadInputTokens ?? 0) + (u.cacheWriteInputTokens ?? 0), u.outputTokens]);
    if ((await status(pid, id)) === 'cancelled') cancel.abort();
  };
  const addUsage = (u?: Partial<Usage>) => {
    if (!u) return;
    usage.inputTokens += u.inputTokens ?? 0;
    usage.outputTokens += u.outputTokens ?? 0;
    usage.cacheReadInputTokens! += u.cacheReadInputTokens ?? 0;
    usage.cacheWriteInputTokens! += u.cacheWriteInputTokens ?? 0;
  };
  const costFields = () => ({
    input_tokens: usage.inputTokens + (usage.cacheReadInputTokens ?? 0) + (usage.cacheWriteInputTokens ?? 0),
    output_tokens: usage.outputTokens,
    cost_usd: estimateCost(cfg.modelId, usage),
  });

  try {
    const s = await SR.settingsInput(pid);
    max = s.maxFindings;
    const origin = review.origin;

    // 1. the crawl: the pages of a setup crawl from the last 3 hours are reused (exclusions applied now) by the first
    //    review after it; the rest are rendered
    const cached = await SR.reusableCrawl(pid, origin, id);
    let reuse: Map<string, PageSnapshot> | undefined;
    if (cached?.data_key) {
      const old = await SR.loadSnapshot(cached.data_key).catch(() => null);
      if (old) reuse = new Map(old.pages.map((p) => [p.path, p]));
    }
    const crawlId = await SR.newCrawl(pid, origin, null, 'running');
    await execute('UPDATE site_reviews SET crawl_id = $3 WHERE project_id = $1 AND id = $2', [pid, id, crawlId]);
    step('crawl', reuse ? `${origin} (reusing the crawl from ${Math.round((Date.now() - cached!.created_at.getTime()) / 60_000)} min ago)` : origin);
    await flush(true);
    const write = progressWriter(pid, crawlId);
    const snap = await crawlSite(() => deps.browser(origin), deps.fetchText, {
      origin, exclude: s.exclude, maxPages: s.maxPages, traffic: await topPaths(pid), deadline: t0 + CRAWL_MS,
      screenshots: SCREENSHOTS, saveImage: saver(pid, crawlId), progress: (p) => write(p), reuse,
    });
    await finishCrawl(pid, crawlId, snap);
    pages = snap.pages.filter(reviewable).length;
    if (!pages && snap.pages.some((p) => p.signIn || p.finalPath)) throw new HttpError(422, `Every page reviewed redirected or asked to sign in. WGO reviews what signed-out visitors see: exclude the signed-in part of the site (e.g. /app/**) on the Setup tab`);
    if (!pages) throw new HttpError(422, `No page of ${origin} could be read${snap.pages[0]?.error ? `: ${snap.pages[0].error}` : snap.pages[0] ? ` (the home page answered ${snap.pages[0].status})` : ''}`);
    step('crawl', `${pages} pages rendered, ${snap.broken.length} broken links`);

    // 2. the fixed checks, most severe and most viewed first. With a limit they add at most half of it now; those held
    //    back may fill what the agent leaves unused. Earlier findings seen again are always recorded.
    const traffic = await pageTraffic(pid, snap.pages.map((p) => p.path));
    const views = (path: string) => traffic.get(path.split('?')[0])?.views ?? 0;
    // Lighthouse's failing audits of the crawled pages, from their latest reports (when the project audits them)
    const reviewed = snap.pages.filter(reviewable).map((p) => p.path);
    const lighthouse = lighthouseChecks(await latestReports(pid).catch(() => []), origin, reviewed, s.categories);
    const checks = [...runChecks(snap, traffic, s.categories), ...lighthouse.findings]
      .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || views(b.path) - views(a.path));
    const checkShare = max === null ? Infinity : Math.floor(max / 2);
    const held: FindingDraft[] = [];
    for (const c of checks) {
      if ((await record(c, views(c.path), null, tally.found < checkShare)) === SR.OVER_LIMIT) held.push(c);
    }
    // only pages the checks could look at: one that didn't load this time says nothing about its old findings
    await SR.resolveMissingChecks(pid, id, reviewed, s.categories, tally, lighthouse.paths);
    step('checks', `${checks.length} found by the fixed checks`);
    await flush(true);
    if (cancel.signal.aborted) return;

    // 3. the agent
    let summary: string | null = null;
    const previous = (await SR.previousFindings(pid)).filter((f) => f.source === 'agent');
    const [hasGoals] = await query('SELECT 1 FROM goals WHERE project_id = $1 LIMIT 1', [pid]);
    const google = await googleSide(pid, origin, step);
    const ai = s.categories.includes('ai_visibility') ? await aiSide(pid, step) : null;
    const experiments = await experimentsOf(pid, step);
    await flush(true);
    if (cancel.signal.aborted) return;
    const agent = new Agent({
      model: await deps.model(cfg),
      systemPrompt: SYSTEM_PROMPT,
      tools: reviewTools({
        snap, traffic, categories: s.categories,
        image: (key) => location().get(key),
        detail: (path) => pageDetail(pid, path),
        goals: (s.categories.includes('conversion') || s.categories.includes('ai_visibility')) && hasGoals ? () => goalsSummary(pid) : null,
        report: async (d, prev) => {
          const r = await record(d, views(d.path), prev, () => max === null || tally.found < max);
          return r === SR.OVER_LIMIT ? false : r;
        },
        resolve: (fid, reason) => SR.resolveFinding(pid, id, fid, reason, tally),
        finish: (text) => { summary = text; },
        google: google.deps,
        ai: ai?.deps,
        experiments: experiments ? async () => experiments.text : undefined,
      }),
      conversationManager: new NullConversationManager(),
      printer: false,
      name: 'wgo-site-review',
    });
    agent.addHook(AfterToolCallEvent, async (e) => {
      step(e.toolUse.name, stepSummary(e.toolUse.name, e.toolUse.input), e.result.status === 'error');
      await flush();
    });
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(Math.max(60_000, t0 + DEADLINE_MS - Date.now()))]);
    const limits = { turns: env('SITE_REVIEW_MAX_TURNS', 60), totalTokens: env('SITE_REVIEW_MAX_TOTAL_TOKENS', 3_000_000) };
    const brief = firstMessage({
      origin, categories: s.categories, instructions: s.instructions, pages, excluded: s.exclude,
      checks: checks.map((c) => ({ category: c.category, path: c.path, title: c.title })),
      budget: max === null ? null : Math.max(0, max - tally.found),
      previous: previous.map((p) => ({ id: p.id, category: p.category, path: p.path, title: p.title, status: p.status })),
      google: google.brief,
      ai: ai?.brief ?? null,
      context: (await contextFor(pid, 'review')).block,
      experiments: experiments?.brief,
    });
    const first = await agent.invoke(brief, { limits, cancelSignal: signal });
    addUsage(first.metrics?.accumulatedUsage);
    if (!summary && !signal.aborted && first.stopReason !== 'cancelled') {
      const again = await agent.invoke('Stop reviewing now: report any findings you are sure of that you haven’t reported yet, then call finish.', { limits: { turns: 4 }, cancelSignal: signal });
      addUsage(again.metrics?.accumulatedUsage);
    }
    if (cancel.signal.aborted || (await status(pid, id)) === 'cancelled') {
      const c = costFields();
      await execute('UPDATE site_reviews SET steps = $3::jsonb, counts = $4::jsonb, input_tokens = $5, output_tokens = $6, cost_usd = $7 WHERE project_id = $1 AND id = $2',
        [pid, id, JSON.stringify(steps), JSON.stringify(counts()), c.input_tokens, c.output_tokens, c.cost_usd]);
      return;
    }
    // the limit's unused part goes to the fixed checks held back
    if (held.length && max !== null && tally.found < max) {
      const n = tally.found;
      for (const c of held) if (tally.found < max) await record(c, views(c.path), null, true);
      if (tally.found > n) step('checks', `${tally.found - n} more from the fixed checks, up to the limit of ${max}`);
    }
    // findings are stored as they're reported, so a review that ran out of time still keeps them
    const fallback = signal.aborted ? 'The review ran out of time before the agent wrote its overview. The findings it reported are kept.' : 'The agent stopped without an overview. The findings it reported are kept.';
    if (await finish(pid, id, { status: 'done', summary: summary ?? fallback, steps, counts: counts(), ...costFields() })) await notifyEnd(pid, id, fresh);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'site review failed', review: id, error: String(err), stack: (err as Error)?.stack }));
    const message = err instanceof HttpError ? err.message : `The review failed: ${String((err as Error)?.message ?? err).slice(0, 300)}`;
    if (await finish(pid, id, { status: 'failed', error: message, steps, counts: counts(), ...costFields() }).catch(() => false)) await notifyEnd(pid, id, fresh);
  }
}
