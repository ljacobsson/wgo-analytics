import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { Model } from '@strands-agents/sdk';
import type { AiCompetitor, AiCompetitorCrawl, AiCompetitorCrawls, AiCrawledPage, AiCiteReason, AiSiteSignals } from '../../contract';
import { execute, query } from '../db';
import { estimateCost, makeModel, type Usage } from '../fixAgent/agent';
import { effectiveConfig, modelLabel, type EffectiveConfig } from '../fixConfig';
import { HttpError } from '../http';
import { aiSearchOn } from '../installSettings';
import { fetchText as liveFetch, openSiteBrowser, type Extracted, type FetchText, type SiteBrowser } from '../siteReview/browser';
import { pagePath, SIGN_IN_PATH } from '../siteReview/crawl';
import { siteOrigin } from '../siteReviews';
import { forgetFileLists } from '../store/cache';
import { inList, rawQuery, type Window } from '../store/duck';
import { rangeOf } from './analysis';
import { reserveProjectUsd, settleProject } from './budget';
import { attachCiteFindings } from './citeFindings';
import { CRAWL_ESTIMATE, explainCitations, keyTerms, pageSignals, pageTypeOf, siteSignals, type ExplainInput, type ReadPage } from './citeReasons';
import { monthOf } from './install';
import { latestCitations } from './metrics';
import { robotsTxt, siteFiles } from './opportunityChecks';
import { redactSecrets } from './redact';

/**
 * Why a competitor is cited: an owner starts a crawl of one competitor from the Visibility tab, over the window the tab
 * shows. In SiteReviewFunction (mode 'ai_competitor_crawl'), the 5 pages of theirs the window's answers cite most are
 * fetched (their HTML, as the assistants' crawlers read it) and rendered (with JavaScript), and so are up to 3 of the
 * brand's closest pages: its own pages the answers cite for the same questions, else sitemap pages of the same kind
 * or about the same words, else its home page. Each site's robots.txt and llms.txt are read. citeReasons.ts reads
 * each page, and the agents' model says why their pages are likely cited (one call, reserved against the project's cap
 * and settled to what it cost; at the cap, only WGO's own readings are kept). The latest crawl of each competitor is
 * shown; earlier ones stay in the table until the project is deleted.
 */

const DAY = 86_400_000;
/** A crawl that didn't end after this lost its function. */
export const CRAWL_MS = 15 * 60_000;
/** Pages are read until this long after the start, leaving the model call time within the function's 900 seconds. */
const READ_MS = 8 * 60_000;
const CALL_MS = 4 * 60_000;
export const MAX_THEIR_PAGES = 5, MAX_BRAND_PAGES = 3;
export const MAX_PER_DAY = 20;

interface Row {
  project_id: string; id: string; competitor_id: string; status: AiCompetitorCrawl['status']; requested_by: string | null;
  window_from: Date; window_to: Date; result: Pick<AiCompetitorCrawl, 'questions' | 'pages' | 'sites' | 'reasons'> | null;
  cost_usd: number | null; error: string | null; created_at: Date; started_at: Date | null; finished_at: Date | null;
}
interface SettingsRow {
  enabled: boolean; brand: string | null; aliases: string[] | null; domains: string[] | null; description: string | null; competitors: AiCompetitor[] | null;
}

const ACTIVE = `('queued', 'running')`;
/** A crawl still queued or running this long after it was started (or created) lost its function. */
const stale = (r: Row, now: number) => (r.status === 'queued' || r.status === 'running') && now - (r.started_at ?? r.created_at).getTime() > CRAWL_MS;

function toCrawl(r: Row, now = Date.now()): AiCompetitorCrawl {
  const lost = stale(r, now);
  return {
    id: r.id, competitorId: r.competitor_id, status: lost ? 'failed' : r.status, requestedBy: r.requested_by,
    from: r.window_from.toISOString(), to: r.window_to.toISOString(),
    questions: r.result?.questions ?? [], pages: r.result?.pages ?? [], sites: r.result?.sites ?? [], reasons: r.result?.reasons ?? null,
    costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
    error: lost ? 'The crawl didn’t finish' : r.error,
    createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------- reading and starting

/** GET …/ai-search/competitor-crawls (members): the latest crawl of each competitor in Setup. */
export async function listCompetitorCrawls(pid: string, now = Date.now()): Promise<AiCompetitorCrawls> {
  const [[s], rows, cfg] = await Promise.all([
    query<Pick<SettingsRow, 'competitors'>>('SELECT competitors FROM ai_search_settings WHERE project_id = $1', [pid]),
    query<Row>('SELECT * FROM ai_search_competitor_crawls WHERE project_id = $1 ORDER BY created_at DESC LIMIT 200', [pid]),
    effectiveConfig(pid),
  ]);
  const ids = new Set((s?.competitors ?? []).map((c) => c.id));
  const latestOf = new Map<string, Row>();
  for (const r of rows) if (ids.has(r.competitor_id) && !latestOf.has(r.competitor_id)) latestOf.set(r.competitor_id, r);
  const per = estimateCost(cfg.modelId, CRAWL_ESTIMATE);
  const crawls = [...latestOf.values()].map((r) => toCrawl(r, now));
  await attachCiteFindings(pid, crawls);
  return {
    crawls,
    estimateUsd: per == null ? null : Math.round(per * 1e4) / 1e4,
    model: modelLabel(cfg.provider, cfg.modelId),
  };
}

/** The competitor's pages the window's answers cite, the most cited first. */
async function citedPages(pid: string, w: Window, competitorId: string, limit: number) {
  return rawQuery<{ host: string; path: string; url: string; answers: number; prompts: string[] }>(pid, w, `
    SELECT host, path, min(url) AS url, count(DISTINCT response_id)::INTEGER AS answers, list(DISTINCT prompt_id) AS prompts
      FROM (${latestCitations('ci.ts >= $1 AND ci.ts < $2')}) WHERE competitor_id = $3
     GROUP BY host, path ORDER BY answers DESC, host, path LIMIT ${limit}`, [w.from, w.to, competitorId]);
}

/** POST …/ai-search/competitor-crawls {competitorId, from?, to?} (owners) */
export async function startCompetitorCrawl(pid: string, email: string, body: Record<string, unknown> | null, now = Date.now()): Promise<AiCompetitorCrawl> {
  const competitorId = typeof body?.competitorId === 'string' ? body.competitorId : '';
  const w = rangeOf(body ?? {}, now);
  if (!(await aiSearchOn())) throw new HttpError(409, 'AI search is off for this WGO: an admin turns it on on the AI search admin page');
  const [s] = await query<SettingsRow>('SELECT enabled, brand, competitors FROM ai_search_settings WHERE project_id = $1', [pid]);
  if (!s?.brand) throw new HttpError(409, 'Name the brand in Setup first');
  const competitor = (s.competitors ?? []).find((c) => c.id === competitorId);
  if (!competitor) throw new HttpError(404, 'Competitor not found');
  const recent = await query<Row>('SELECT * FROM ai_search_competitor_crawls WHERE project_id = $1 AND created_at > $2', [pid, new Date(now - DAY)]);
  if (recent.some((r) => r.competitor_id === competitorId && (r.status === 'queued' || r.status === 'running') && !stale(r, now))) {
    throw new HttpError(409, `${competitor.name} is being crawled already`);
  }
  if (recent.length >= MAX_PER_DAY) throw new HttpError(429, `At most ${MAX_PER_DAY} crawls a day. Try again tomorrow`);
  if (!(await citedPages(pid, w, competitorId, 1)).length) throw new HttpError(409, `No answer in this range cited ${competitor.name}`);
  const id = randomUUID();
  await execute(
    `INSERT INTO ai_search_competitor_crawls (project_id, id, competitor_id, status, requested_by, window_from, window_to, created_at)
     VALUES ($1, $2, $3, 'queued', $4, $5, $6, $7)`, [pid, id, competitorId, email, w.from, w.to, new Date(now)]);
  try {
    await dispatch(pid, id);
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'starting an ai search competitor crawl failed', projectId: pid, error: String(err) }));
    await finish(pid, id, 'failed', null, null, 'Couldn’t start');
  }
  const [r] = await query<Row>('SELECT * FROM ai_search_competitor_crawls WHERE project_id = $1 AND id = $2', [pid, id]);
  return toCrawl(r, now);
}

let lambda: LambdaClient | undefined;
/** Hand a crawl to SiteReviewFunction (async); locally, without the function, it runs in this process. */
async function dispatch(projectId: string, id: string): Promise<void> {
  const fn = process.env.SITE_REVIEW_FUNCTION;
  if (!fn) {
    void runCompetitorCrawl(projectId, id).catch((err) => console.error('ai search competitor crawl failed', redactSecrets(String(err))));
    return;
  }
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ mode: 'ai_competitor_crawl', projectId, id })) }));
}

async function finish(pid: string, id: string, status: 'done' | 'failed', result: Row['result'], costUsd: number | null, error: string | null): Promise<void> {
  await execute(
    `UPDATE ai_search_competitor_crawls SET status = $3, result = $4::jsonb, cost_usd = $5, error = $6, finished_at = now()
      WHERE project_id = $1 AND id = $2 AND status IN ${ACTIVE}`,
    [pid, id, status, result ? JSON.stringify(result) : null, costUsd, error ? redactSecrets(error).slice(0, 300) : null]);
}

// ---------------------------------------------------------------- crawling

/** Seams for tests: the model, fetching without the browser, and the browser (one per site). */
export interface Deps {
  model: (cfg: EffectiveConfig) => Model | Promise<Model>;
  fetch: FetchText;
  browser: (origin: string) => Promise<SiteBrowser>;
}
const DEFAULT_DEPS: Deps = { model: makeModel, fetch: liveFetch, browser: openSiteBrowser };

interface Planned { ref: string; url: string; origin: string; answers: number; promptIds: string[]; chosenBy: AiCrawledPage['chosenBy']; brand: boolean }

const TRACKING = /^(utm_\w+|gclid|fbclid|msclkid|ref)$/i;
/** A cited URL without tracking parameters or fragment, and its origin; null when it isn't http(s). */
function cleanUrl(raw: string): { url: string; origin: string } | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
    u.hash = '';
    return { url: u.href, origin: u.origin };
  } catch {
    return null;
  }
}

/** One crawl, in SiteReviewFunction. Never throws: whatever goes wrong ends the crawl as failed. */
export async function runCompetitorCrawl(pid: string, id: string, deps: Deps = DEFAULT_DEPS): Promise<void> {
  const claimed = await execute(
    `UPDATE ai_search_competitor_crawls SET status = 'running', started_at = now() WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, id]);
  if (!claimed) return;
  try {
    await crawl(pid, id, deps);
  } catch (err) {
    console.error('ai search competitor crawl failed', redactSecrets(String(err)));
    await finish(pid, id, 'failed', null, null, 'The crawl failed');
  }
}

async function crawl(pid: string, id: string, deps: Deps): Promise<void> {
  const started = Date.now();
  const [[r], [s]] = await Promise.all([
    query<Row>('SELECT * FROM ai_search_competitor_crawls WHERE project_id = $1 AND id = $2', [pid, id]),
    query<SettingsRow>('SELECT enabled, brand, aliases, domains, description, competitors FROM ai_search_settings WHERE project_id = $1', [pid]),
  ]);
  if (!r) return;
  const competitor = (s?.competitors ?? []).find((c) => c.id === r.competitor_id);
  if (!(await aiSearchOn()) || !s?.enabled || !s.brand) return finish(pid, id, 'failed', null, null, 'AI search was turned off');
  if (!competitor) return finish(pid, id, 'failed', null, null, 'The competitor was removed from Setup');
  const brand = { name: s.brand, aliases: s.aliases ?? [], domains: s.domains ?? [], description: s.description ?? '' };
  const w: Window = { from: r.window_from, to: r.window_to };

  forgetFileLists();
  const theirs = (await citedPages(pid, w, competitor.id, MAX_THEIR_PAGES * 2))
    .map((c) => ({ ...c, clean: cleanUrl(c.url) }))
    .filter((c) => c.clean).slice(0, MAX_THEIR_PAGES);
  if (!theirs.length) return finish(pid, id, 'failed', null, null, 'No answer in the window cited them');
  const promptIds = [...new Set(theirs.flatMap((c) => c.prompts))];
  const qParams: unknown[] = [w.from, w.to];
  const questions = (await rawQuery<{ prompt_id: string; prompt: string }>(pid, w,
    `SELECT prompt_id, min(prompt) AS prompt FROM ai_responses WHERE ts >= $1 AND ts < $2 AND prompt_id IN ${inList(qParams, promptIds)} GROUP BY prompt_id`, qParams))
    .map((q) => ({ promptId: q.prompt_id, text: q.prompt }));
  const questionText = questions.map((q) => q.text);

  const planned: Planned[] = theirs.map((c, i) => ({
    ref: `p${i + 1}`, url: c.clean!.url, origin: c.clean!.origin, answers: c.answers, promptIds: c.prompts, chosenBy: 'cited', brand: false,
  }));
  planned.push(...(await brandPages(pid, w, promptIds, theirs.map((c) => pageTypeOf(c.clean!.url, null)), keyTerms(questionText), deps.fetch)));

  // read the pages, a site at a time (one browser each), until the deadline
  const read: ReadPage[] = [];
  const sites: AiSiteSignals[] = [];
  const byOrigin = new Map<string, Planned[]>();
  for (const p of planned) byOrigin.set(p.origin, [...(byOrigin.get(p.origin) ?? []), p]);
  for (const [origin, pages] of byOrigin) {
    const [robots, llms] = await Promise.all([robotsTxt(origin, deps.fetch), llmsTxt(origin, deps.fetch)]);
    sites.push(siteSignals(origin, pages[0].brand, robots, llms, pages.map((p) => pathOf(p.url))));
    let browser: SiteBrowser | null = null;
    try {
      browser = await deps.browser(origin);
    } catch (err) {
      console.warn(JSON.stringify({ msg: 'starting the browser for a competitor crawl failed', error: String(err) }));
    }
    try {
      for (const p of pages) {
        if (Date.now() - started > READ_MS) {
          read.push({ ...base(p), status: 0, signals: null, error: 'Out of time', text: '', headings: [] });
          continue;
        }
        read.push(await readPage(p, browser, deps.fetch, p.brand ? null : brand, p.brand ? questionText : questionsOf(p, questions)));
      }
    } finally {
      await browser?.close().catch(() => undefined);
    }
  }
  const ordered = planned.map((p) => read.find((x) => x.ref === p.ref)!);
  const pages: AiCrawledPage[] = ordered.map(({ text: _t, headings: _h, ...p }) => p);
  const result: NonNullable<Row['result']> = { questions, pages, sites, reasons: null };
  const loaded = (b: boolean) => ordered.filter((p) => p.signals && p.text && planned.find((x) => x.ref === p.ref)!.brand === b);
  if (!loaded(false).length) return finish(pid, id, 'failed', result, null, 'Couldn’t load any of their cited pages');

  const cfg = await effectiveConfig(pid);
  const per = estimateCost(cfg.modelId, CRAWL_ESTIMATE) ?? 0;
  const month = monthOf(Date.now());
  if (per && !(await reserveProjectUsd(pid, per, Date.now()))) {
    return finish(pid, id, 'done', result, null, 'The project’s monthly cap was reached: these are WGO’s own readings, without the model’s');
  }
  const input: ExplainInput = { brand, competitor, questions, theirs: loaded(false), ours: loaded(true), sites };
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let reasons: AiCiteReason[] | null = null;
  let error: string | null = null;
  try {
    const out = await explainCitations(await deps.model(cfg), input, AbortSignal.timeout(CALL_MS));
    usage = out.usage;
    reasons = out.result;
    if (!reasons) error = 'The model didn’t give any reasons';
  } catch (err) {
    // a model error can echo a key (the Claude API's): logged redacted, like what's stored
    error = `The model couldn’t be used: ${err instanceof Error ? err.message : String(err)}`;
    console.error('ai search competitor crawl failed', redactSecrets(error));
  }
  const spent = estimateCost(cfg.modelId, usage);
  await settleProject(pid, month, (spent ?? 0) - per);
  const costUsd = spent == null ? null : Math.round(spent * 1e6) / 1e6;
  await finish(pid, id, reasons ? 'done' : 'failed', { ...result, reasons }, costUsd, error);
}

const base = (p: Planned) => ({ ref: p.ref, url: p.url, answers: p.answers, promptIds: p.promptIds, chosenBy: p.chosenBy });
const pathOf = (url: string) => { const u = new URL(url); return u.pathname + u.search; };
const questionsOf = (p: Planned, qs: Array<{ promptId: string; text: string }>) => qs.filter((q) => p.promptIds.includes(q.promptId)).map((q) => q.text);

/** /llms.txt: true when it's there (a text file), false when it isn't (404, or an HTML page in its place), null when unknown. */
async function llmsTxt(origin: string, fetch: FetchText): Promise<boolean | null> {
  const r = await fetch(`${origin}/llms.txt`, { maxBytes: 20_000 });
  if (r.status === 200) return !/html/i.test(r.contentType ?? '') && !!r.text?.trim();
  return r.status === 404 || r.status === 410 ? false : null;
}

async function readPage(p: Planned, browser: SiteBrowser | null, fetch: FetchText, brand: { name: string; aliases: string[]; domains: string[] } | null,
  questions: string[]): Promise<ReadPage> {
  const [raw, rendered] = await Promise.all([
    fetch(p.url, { maxBytes: 3_000_000 }),
    browser ? browser.render(p.url, { extract: true }).catch(() => null) : Promise.resolve(null),
  ]);
  const html = raw.status >= 200 && raw.status < 300 && /html/i.test(raw.contentType ?? '') && raw.text != null ? raw.text : null;
  const data: Extracted | null = rendered?.data ?? null;
  const status = rendered?.status || raw.status;
  if (!html && !data) {
    return { ...base(p), status, signals: null, error: rendered?.error ?? (status ? `HTTP ${status}` : 'Didn’t load'), text: '', headings: [] };
  }
  const signals = pageSignals(p.url, html, data, questions, brand);
  const text = data?.text
    ?? (html ?? '').replace(/<(script|style|noscript|template|svg)[\s>][\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&[#\w]+;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 20_000);
  const headings = data?.headings ?? [];
  return { ...base(p), status, signals, error: null, text, headings };
}

/**
 * Up to MAX_BRAND_PAGES of the brand's pages to compare: its own pages the window's answers cite for the same
 * questions, else its sitemap's pages of the same kind as theirs or about the questions' words, else its home page.
 */
async function brandPages(pid: string, w: Window, promptIds: string[], types: Array<string | null>, terms: string[], fetch: FetchText): Promise<Planned[]> {
  const out: Array<Omit<Planned, 'ref'>> = [];
  const seen = new Set<string>();
  const add = (p: Omit<Planned, 'ref'>) => {
    if (out.length < MAX_BRAND_PAGES && !seen.has(p.url)) { seen.add(p.url); out.push(p); }
  };
  if (promptIds.length) {
    const params: unknown[] = [w.from, w.to];
    const own = await rawQuery<{ url: string; answers: number; prompts: string[] }>(pid, w, `
      SELECT min(url) AS url, count(DISTINCT response_id)::INTEGER AS answers, list(DISTINCT prompt_id) AS prompts
        FROM (${latestCitations(`ci.ts >= $1 AND ci.ts < $2 AND ci.prompt_id IN ${inList(params, promptIds)}`)}) WHERE own = 1
       GROUP BY host, path ORDER BY answers DESC, host, path LIMIT ${MAX_BRAND_PAGES * 2}`, params);
    for (const c of own) {
      const u = cleanUrl(c.url);
      if (u) add({ ...u, answers: c.answers, promptIds: c.prompts, chosenBy: 'cited_same_questions', brand: true });
    }
  }
  const origin = await siteOrigin(pid);
  if (!origin) return out.map((p, i) => ({ ...p, ref: `b${i + 1}` }));
  if (out.length < MAX_BRAND_PAGES) {
    const { sitemapPaths } = await siteFiles(origin, fetch).catch(() => ({ sitemapPaths: [] as string[] }));
    const wanted = new Set(types.filter(Boolean));
    const scored = sitemapPaths
      .filter((p) => p !== '/' && !SIGN_IN_PATH.test(p))
      .map((path) => {
        const words = path.toLowerCase().split(/[^\p{L}\p{N}]+/u);
        const type = pageTypeOf(origin + path, null);
        return { path, score: (type && wanted.has(type) ? 3 : 0) + terms.filter((t) => words.includes(t)).length };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.path.length - b.path.length);
    for (const x of scored) {
      const u = cleanUrl(origin.replace(/\/$/, '') + x.path);
      if (u) add({ ...u, answers: 0, promptIds: [], chosenBy: 'sitemap', brand: true });
    }
  }
  if (!out.length) {
    const u = cleanUrl(origin);
    if (u && pagePath(u.url, origin) !== null) add({ ...u, answers: 0, promptIds: [], chosenBy: 'home', brand: true });
  }
  return out.map((p, i) => ({ ...p, ref: `b${i + 1}` }));
}

