import type { AiCompetitor } from '../../contract';
import { execute, query } from '../db';
import { filterSql, flaggedSql } from '../filters';
import { listGoals } from '../goals';
import { setJobState } from '../jobState';
import { fetchText as liveFetch, type FetchText } from '../siteReview/browser';
import type { FindingDraft } from '../siteReview/checks';
import { pagePath, SIGN_IN_PATH, sitemapLocs } from '../siteReview/crawl';
import { topPaths, trafficWindow, TRAFFIC_DAYS } from '../siteReview/traffic';
import { recordFinding, siteOrigin, type Tally } from '../siteReviews';
import { forgetFileLists } from '../store/cache';
import { rawQuery } from '../store/duck';
import { latest, latestCitations } from './metrics';
import { doneKey } from './opportunities';
import { measureOutcomes } from './outcomes';
import { redactSecrets } from './redact';

/**
 * AI search opportunities (the plan, step 17): fixed checks over the stored answers, the site's traffic and the site
 * itself, with no model, run in SiteReviewFunction (mode 'ai_opportunities') after each run and when an owner asks.
 * What they find are site findings of category ai_visibility and source ai_search, keyed so a later check finds the
 * same one again (a dismissed one stays dismissed). Each check also says which keys it could judge this time: those
 * of its open findings it didn't find again are resolved. A check without the data to judge (too few answers, no
 * goals, the site didn't answer) leaves its findings as they were.
 *
 * - Coverage gap: a topic (or a question without one) where the brand is absent from ≥ 80% of ≥ 6 successful
 *   answers while one competitor is mentioned or cited in ≥ 50%.
 * - Competitor page types: answers cite competitors' guides or comparisons, and the site has no page like that.
 * - Uncited converting pages: the landing pages with the most conversions that no answer cites.
 * - Crawlers: robots.txt keeps the assistants' search and user crawlers off the site or its most viewed pages.
 * - Needs JavaScript: the home page or a most viewed page has next to no text without JavaScript (the assistants'
 *   crawlers don't run it).
 *
 * Answer text never goes into a finding: it's the providers' output, so untrusted. Findings quote the owner's own
 * questions and competitor names and the URLs the answers cited, and refer to the answers by id.
 */

const DAY = 86_400_000;
export const WINDOW_DAYS = 30;
export const MIN_TOPIC_ANSWERS = 6;
const ABSENT_SHARE = 0.8, COMPETITOR_SHARE = 0.5;
export const MIN_TYPE_ANSWERS = 3;
export const MIN_ANSWERS_FOR_UNCITED = 20;
export const MIN_CONVERSIONS = 3;
const MAX_UNCITED = 5;
const JS_PATHS = 3;
export const MIN_WORDS = 30;
const MAX_REFS = 20;

export interface Found { draft: FindingDraft; impact: number }
export interface CheckOutput {
  found: Found[];
  /** whether this check could judge a finding with this key this time (its open ones not found again are resolved) */
  judged: (key: string) => boolean;
}

const NONE: CheckOutput = { found: [], judged: () => false };
const pct = (n: number, d: number) => `${Math.round((n / d) * 100)}%`;
const quote = (s: string, max = 90) => `“${s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s}”`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const draft = (d: Omit<FindingDraft, 'category' | 'source' | 'before' | 'after'>): FindingDraft =>
  ({ ...d, category: 'ai_visibility', source: 'ai_search', before: null, after: null });

// ---------------------------------------------------------------- coverage gaps

export interface AnswerRow {
  id: string; prompt_id: string; topic: string | null; provider: string; model: string;
  brand_mentioned: number | null; brand_cited: number | null; entities: unknown;
}
interface Entity { id: string; mentioned?: boolean; cited?: boolean }

const entitiesOf = (v: unknown): Entity[] => {
  try {
    const list = typeof v === 'string' ? JSON.parse(v) : v;
    return Array.isArray(list) ? (list as Entity[]) : [];
  } catch {
    return [];
  }
};

/** A topic's group key; questions without a topic are each their own group. */
const groupOf = (r: Pick<AnswerRow, 'topic' | 'prompt_id'>) => (r.topic ? `topic:${r.topic.trim().toLowerCase()}` : `prompt:${r.prompt_id}`);

/** `rows`: analysed, successful answers of the window, newest first. */
export function coverageGaps(
  rows: AnswerRow[], ctx: { brand: string; competitors: AiCompetitor[]; prompts: Map<string, string> },
): CheckOutput {
  const groups = new Map<string, AnswerRow[]>();
  for (const r of rows) groups.set(groupOf(r), [...(groups.get(groupOf(r)) ?? []), r]);
  const names = new Map(ctx.competitors.map((c) => [c.id, c.name]));
  const found: Found[] = [];
  for (const [g, list] of groups) {
    const n = list.length;
    if (n < MIN_TOPIC_ANSWERS) continue;
    const absent = list.filter((r) => r.brand_mentioned !== 1 && r.brand_cited !== 1);
    if (absent.length < ABSENT_SHARE * n) continue;
    const per = new Map<string, AnswerRow[]>();
    for (const r of list) {
      for (const e of entitiesOf(r.entities)) {
        if (e.id === 'brand' || !names.has(e.id) || !(e.mentioned || e.cited)) continue;
        per.set(e.id, [...(per.get(e.id) ?? []), r]);
      }
    }
    const ranked = [...per].sort((a, b) => b[1].length - a[1].length || names.get(a[0])!.localeCompare(names.get(b[0])!));
    const top = ranked[0];
    if (!top || top[1].length < COMPETITOR_SHARE * n) continue;
    const topName = names.get(top[0])!;
    const topic = list[0].topic;
    const promptIds = [...new Set(list.map((r) => r.prompt_id))];
    const questions = promptIds.map((id) => ctx.prompts.get(id)).filter((t): t is string => !!t);
    const about = topic ? `about ${quote(topic, 60)}` : `to ${quote(questions[0] ?? 'this question', 60)}`;
    const others = ranked.slice(1).filter(([, l]) => l.length >= 0.25 * n).slice(0, 3)
      .map(([id, l]) => `${names.get(id)} in ${l.length}`);
    const models = [...new Set(list.map((r) => r.model))];
    const present = n - absent.length;
    const topSet = new Set(top[1].map((r) => r.id));
    found.push({
      impact: n,
      draft: draft({
        key: `ai:coverage:${g}`,
        severity: absent.length >= 0.95 * n && top[1].length >= 0.75 * n ? 'high' : 'medium',
        path: '/',
        title: `AI answers ${about} name ${topName}, not ${ctx.brand}`,
        evidence: [
          `In the last ${WINDOW_DAYS} days, ${ctx.brand} was in ${present} of ${plural(n, 'answer')} ${about} (${pct(present, n)}); ${topName} was mentioned or cited in ${top[1].length} (${pct(top[1].length, n)})${others.length ? `, ${others.join(', ')}` : ''}.`,
          `Models: ${models.slice(0, 5).join(', ')}${models.length > 5 ? ` and ${models.length - 5} more` : ''}.`,
          questions.length ? `${questions.length === 1 ? 'Question' : 'Questions'}: ${questions.slice(0, 4).map((q) => quote(q)).join('; ')}${questions.length > 4 ? ` and ${questions.length - 4} more` : ''}.` : '',
        ].filter(Boolean).join('\n'),
        suggestion: `Give assistants a page of your own to cite ${about}: one that answers these questions directly, with facts they can quote (what ${ctx.brand} offers, for whom, prices, how it compares), clear headings and structured data, linked from the main pages. The Citations view shows which pages the answers rely on now.`,
        refs: {
          responses: absent.filter((r) => topSet.has(r.id)).slice(0, MAX_REFS).map((r) => r.id),
          prompts: promptIds.slice(0, MAX_REFS),
          metrics: { answers: n, brandAnswers: present, competitorAnswers: top[1].length },
        },
      }),
    });
  }
  const judged = (key: string) => {
    if (!key.startsWith('ai:coverage:')) return false;
    const list = groups.get(key.slice('ai:coverage:'.length));
    // too few answers to say; no answers at all: the topic's questions are gone or no longer asked
    return !list || list.length >= MIN_TOPIC_ANSWERS;
  };
  return { found, judged };
}

// ---------------------------------------------------------------- competitor page types

export const PAGE_TYPES = {
  comparison: {
    pattern: /(^|[/_-])(vs|versus|compare|comparisons?|alternatives?)([/_.-]|$)/i,
    title: 'Answers cite competitors’ comparison pages; the site has none',
    label: 'comparison pages',
    suggestion: (brand: string, rival: string) =>
      `Publish a fair comparison of ${brand} with the alternatives people ask about (for example ${brand} vs ${rival}), with facts that can be checked, and link it from the product and pricing pages. Don’t make claims about competitors that you can’t back up.`,
  },
  guide: {
    pattern: /(^|[/_-])(guides?|how-?to|tutorials?|learn|academy|handbook|playbook|what-is)([/_.-]|$)/i,
    title: 'Answers cite competitors’ guides; the site has none',
    label: 'guides and how-tos',
    suggestion: (brand: string) =>
      `Publish guides that answer the how-to questions in these topics from your own experience with ${brand}, and link them to the relevant product pages. Write them for people; assistants cite what answers the question well.`,
  },
} as const;
export type PageType = keyof typeof PAGE_TYPES;

export interface CitedPage { competitor_id: string; host: string; path: string; answers: string[]; prompts: string[] }

/** `sitePaths`: every path the site is known to have; empty when nothing is known (then nothing is judged). */
export function pageTypeGaps(cited: CitedPage[], sitePaths: string[], ctx: { brand: string; competitors: AiCompetitor[] }): CheckOutput {
  if (!sitePaths.length) return NONE;
  const names = new Map(ctx.competitors.map((c) => [c.id, c.name]));
  const found: Found[] = [];
  for (const [type, t] of Object.entries(PAGE_TYPES) as Array<[PageType, (typeof PAGE_TYPES)[PageType]]>) {
    if (sitePaths.some((p) => t.pattern.test(p.split('?')[0]))) continue;
    const pages = cited.filter((c) => names.has(c.competitor_id) && t.pattern.test(c.path)).sort((a, b) => b.answers.length - a.answers.length);
    const answers = [...new Set(pages.flatMap((p) => p.answers))];
    if (answers.length < MIN_TYPE_ANSWERS) continue;
    const prompts = [...new Set(pages.flatMap((p) => p.prompts))];
    const byRival = new Map<string, number>();
    for (const p of pages) byRival.set(p.competitor_id, (byRival.get(p.competitor_id) ?? 0) + p.answers.length);
    const rival = names.get([...byRival].sort((a, b) => b[1] - a[1])[0][0])!;
    found.push({
      impact: answers.length,
      draft: draft({
        key: `ai:pagetype:${type}`,
        severity: 'medium',
        path: '/',
        title: t.title,
        evidence: [
          `In the last ${WINDOW_DAYS} days, ${plural(answers.length, 'answer')} cited competitors’ ${t.label}:`,
          ...pages.slice(0, 5).map((p) => `- ${p.host}${p.path} (${names.get(p.competitor_id)}, ${plural(p.answers.length, 'answer')})`),
          pages.length > 5 ? `and ${plural(pages.length - 5, 'more page')}.` : '',
          `None of the site’s pages WGO knows of (the most viewed, the sitemap’s and those the answers cite) looks like one.`,
        ].filter(Boolean).join('\n'),
        suggestion: t.suggestion(ctx.brand, rival),
        refs: { responses: answers.slice(0, MAX_REFS), prompts: prompts.slice(0, MAX_REFS), metrics: { answers: answers.length, pages: pages.length } },
      }),
    });
  }
  return { found, judged: (key) => key.startsWith('ai:pagetype:') };
}

// ---------------------------------------------------------------- converting pages no answer cites

export interface Landing { path: string; sessions: number; conversions: number }

/**
 * `landings`: landing pages by conversions (most first); `cited`: the site's paths the answers cited; `answers`:
 * analysed answers in the window, `citingOwn` of them citing the site. null `landings`: no goals (nothing judged).
 */
export function uncitedPages(landings: Landing[] | null, cited: Set<string>, answers: number, citingOwn: number): CheckOutput {
  if (!landings || answers < MIN_ANSWERS_FOR_UNCITED) return NONE;
  const norm = (p: string) => (p.split('?')[0].replace(/\/+$/, '') || '/');
  const citedNorm = new Set([...cited].map(norm));
  const found: Found[] = landings
    .filter((l) => l.conversions >= MIN_CONVERSIONS && !SIGN_IN_PATH.test(l.path))
    .slice(0, MAX_UNCITED)
    .filter((l) => !citedNorm.has(norm(l.path)))
    .map((l) => ({
      impact: l.conversions,
      draft: draft({
        key: `ai:uncited:${norm(l.path)}`,
        severity: 'medium',
        path: l.path,
        title: `${l.path} converts, but AI answers never cite it`,
        evidence: `${plural(l.conversions, 'visit')} that started on ${l.path} in the last ${TRAFFIC_DAYS} days converted (any goal), of ${l.sessions}. Of ${plural(answers, 'answer')} in the last ${WINDOW_DAYS} days, ${citingOwn} cited the site’s pages, none this one.`,
        suggestion: 'Make the page easy to cite for the questions it answers: say what it offers in its opening text, add facts and prices that can be quoted, structured data, and links to it from the site’s pages that answers do cite (the Citations view lists them).',
        refs: { responses: [], prompts: [], metrics: { conversions: l.conversions, sessions: l.sessions, answers, citingOwn } },
      }),
    }));
  return { found, judged: (key) => key.startsWith('ai:uncited:') };
}

// ---------------------------------------------------------------- robots.txt

/** The assistants' crawlers that fetch pages for answers (not for training: keeping those out is the owner's call). */
export const AI_CRAWLERS = [
  { agent: 'OAI-SearchBot', who: 'ChatGPT search' },
  { agent: 'ChatGPT-User', who: 'ChatGPT, fetching a page for a person' },
  { agent: 'Claude-SearchBot', who: 'Claude’s web search' },
  { agent: 'Claude-User', who: 'Claude, fetching a page for a person' },
  { agent: 'PerplexityBot', who: 'Perplexity search' },
  { agent: 'Perplexity-User', who: 'Perplexity, fetching a page for a person' },
] as const;

interface RobotsGroup { agents: string[]; rules: Array<{ allow: boolean; pattern: string }> }

function robotsGroups(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let cur: RobotsGroup | null = null;
  let inRules = false;
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(raw.replace(/#.*$/, ''));
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2];
    if (k === 'user-agent') {
      if (!cur || inRules) { cur = { agents: [], rules: [] }; groups.push(cur); inRules = false; }
      cur.agents.push(v.toLowerCase());
    } else if ((k === 'allow' || k === 'disallow') && cur) {
      inRules = true;
      if (v) cur.rules.push({ allow: k === 'allow', pattern: v });
    }
  }
  return groups;
}

/** A robots.txt path pattern: * is any characters, a $ at the end anchors it to the end of the path. */
const ruleMatches = (pattern: string, path: string) => {
  const end = pattern.endsWith('$');
  const body = (end ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${body}${end ? '$' : ''}`).test(path);
};

/** Whether robots.txt keeps `agent` off `path` (RFC 9309: its own groups, else *; the longest match wins, allow on a tie). */
export function robotsBlocks(text: string, agent: string, path: string): boolean {
  const groups = robotsGroups(text);
  const name = agent.toLowerCase();
  let mine = groups.filter((g) => g.agents.includes(name));
  if (!mine.length) mine = groups.filter((g) => g.agents.includes('*'));
  let best: { allow: boolean; len: number } | null = null;
  for (const r of mine.flatMap((g) => g.rules)) {
    if (!ruleMatches(r.pattern, path)) continue;
    const len = r.pattern.length;
    if (!best || len > best.len || (len === best.len && r.allow)) best = { allow: r.allow, len };
  }
  return !!best && !best.allow;
}

/** `robots`: robots.txt's text, '' when the site has none, null when it couldn't be read (nothing judged). */
export function robotsFindings(robots: string | null, paths: string[]): CheckOutput {
  if (robots == null) return NONE;
  const checked = ['/', ...paths.filter((p) => p !== '/')].slice(0, 6);
  const blocked = AI_CRAWLERS.map((c) => ({ ...c, paths: checked.filter((p) => robotsBlocks(robots, c.agent, p)) })).filter((c) => c.paths.length);
  const found: Found[] = [];
  if (blocked.length) {
    const whole = blocked.filter((c) => c.paths.includes('/'));
    found.push({
      impact: blocked.length,
      draft: draft({
        key: 'ai:robots-blocked',
        severity: whole.length ? 'high' : 'medium',
        path: '/robots.txt',
        title: whole.length
          ? `robots.txt keeps ${whole.map((c) => c.agent).join(', ')} off the site`
          : `robots.txt keeps AI search crawlers off ${blocked.length === 1 ? 'some' : 'some of the'} most viewed pages`,
        evidence: [
          'These crawlers fetch pages so the assistants can answer from them and cite them:',
          ...blocked.map((c) => `- ${c.agent} (${c.who}): ${c.paths.includes('/') ? 'the whole site' : c.paths.join(', ')}`),
        ].join('\n'),
        suggestion: 'Let these crawlers in (robots.txt: their own User-agent group with Allow: /, or take them out of the rule that blocks them), unless keeping them out is intended. They aren’t the training crawlers (GPTBot, ClaudeBot): those can stay blocked.',
        refs: { responses: [], prompts: [], metrics: { crawlers: blocked.length, wholeSite: whole.length } },
      }),
    });
  }
  return { found, judged: (key) => key === 'ai:robots-blocked' };
}

// ---------------------------------------------------------------- pages that need JavaScript

/** The words a crawler that doesn't run JavaScript reads in `html`. */
export function wordsWithoutJs(html: string): number {
  const body = /<body[\s>]/i.test(html) ? html.slice(html.search(/<body[\s>]/i)) : html;
  const text = body
    .replace(/<(script|style|noscript|template|svg)[\s>][\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[#\w]+;/g, ' ');
  return text.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length;
}

/** `pages`: each path's raw HTML, null when it couldn't be read (that path isn't judged). */
export function jsFindings(pages: Array<{ path: string; html: string | null }>): CheckOutput {
  const found: Found[] = [];
  const judged = new Set<string>();
  for (const p of pages) {
    if (p.html == null) continue;
    judged.add(`ai:js:${p.path}`);
    const words = wordsWithoutJs(p.html);
    if (words >= MIN_WORDS || !/<script[\s>]/i.test(p.html)) continue;
    found.push({
      impact: 1,
      draft: draft({
        key: `ai:js:${p.path}`,
        severity: p.path === '/' ? 'high' : 'medium',
        path: p.path,
        title: `${p.path} shows next to no text without JavaScript`,
        evidence: `Fetched without running JavaScript, as the assistants’ crawlers read it, ${p.path} has ${plural(words, 'word')} of text; the rest is drawn by scripts.`,
        suggestion: 'Render the page’s main content on the server (server-side rendering or static generation), so crawlers that don’t run JavaScript can read and cite it.',
        refs: { responses: [], prompts: [], metrics: { words } },
      }),
    });
  }
  return { found, judged: (key) => judged.has(key) };
}

// ---------------------------------------------------------------- running them

interface Settings { brand: string | null; competitors: AiCompetitor[] | null }

async function answersOf(pid: string, w: { from: Date; to: Date }): Promise<AnswerRow[]> {
  return rawQuery<AnswerRow>(pid, w, `
    SELECT id, prompt_id, topic, provider, model, brand_mentioned, brand_cited, entities
      FROM (${latest('r.ts >= $1 AND r.ts < $2')}) WHERE status <> 'failed' AND analysis_version IS NOT NULL
     ORDER BY ts DESC, id`, [w.from, w.to]);
}

interface CiteRow { competitor_id: string | null; own: number | null; host: string; path: string; answers: string[]; prompts: string[] }

async function citedOf(pid: string, w: { from: Date; to: Date }): Promise<CiteRow[]> {
  return rawQuery<CiteRow>(pid, w, `
    SELECT competitor_id, max(own)::INTEGER AS own, host, path, list(DISTINCT response_id) AS answers, list(DISTINCT prompt_id) AS prompts
      FROM (${latestCitations('ci.ts >= $1 AND ci.ts < $2')}) WHERE own = 1 OR competitor_id IS NOT NULL
     GROUP BY competitor_id, host, path ORDER BY len(list(DISTINCT response_id)) DESC LIMIT 2000`, [w.from, w.to]);
}

/** Landing pages by conversions over the traffic window, human traffic; null without goals. */
async function landingsOf(pid: string, now: number): Promise<Landing[] | null> {
  const goals = (await listGoals(pid)).filter((g) => g.filters.length);
  if (!goals.length) return null;
  const w = trafficWindow(now);
  const params: unknown[] = [pid, w.from, w.to];
  const any = goals.map((g) => `(${filterSql(g.filters, 'events', params).slice(' AND '.length)})`).join(' OR ');
  return rawQuery<Landing>(pid, w, `
    WITH ev AS (
      SELECT session_id, ts, type, path, COALESCE(${any}, false) AS hit
        FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND session_id IS NOT NULL${flaggedSql({})}),
    s AS (SELECT (array_agg(path ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS landing, bool_or(hit) AS conv FROM ev GROUP BY session_id)
    SELECT landing AS path, count(*)::INTEGER AS sessions, (count(*) FILTER (WHERE conv))::INTEGER AS conversions
      FROM s WHERE landing IS NOT NULL GROUP BY landing ORDER BY conversions DESC, sessions DESC, landing LIMIT 20`, params);
}

/** robots.txt: '' when there's none, null when unreadable. */
export async function robotsTxt(origin: string, fetch: FetchText): Promise<string | null> {
  const r = await fetch(`${origin}/robots.txt`, { maxBytes: 200_000 });
  return r.status === 200 && !/html/i.test(r.contentType ?? '') ? (r.text ?? '').slice(0, 50_000) : r.status === 404 || r.status === 410 ? '' : null;
}

/** robots.txt ('' when there's none, null when unreadable) and the paths its sitemaps (or /sitemap.xml) list. */
export async function siteFiles(origin: string, fetch: FetchText): Promise<{ robots: string | null; sitemapPaths: string[] }> {
  const robots = await robotsTxt(origin, fetch);
  const pending = [...(robots ?? '').matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map((m) => m[1]);
  if (!pending.length) pending.push(`${origin}/sitemap.xml`);
  const paths = new Set<string>();
  for (let i = 0; i < 4 && pending.length; i++) {
    const res = await fetch(pending.shift()!, { maxBytes: 5_000_000 });
    if (res.status !== 200 || !res.text) continue;
    const locs = sitemapLocs(res.text);
    pending.push(...locs.sitemaps.slice(0, 3));
    for (const l of locs.pages.slice(0, 5000)) {
      const p = pagePath(l, origin);
      if (p) paths.add(p);
    }
  }
  return { robots, sitemapPaths: [...paths] };
}

/** Run every check for a project and record what they find; `checkId` is the run (or the manual check) they're for. */
export async function runOpportunityChecks(pid: string, checkId: string, o: { fetch?: FetchText; now?: number } = {}): Promise<Tally> {
  const now = o.now ?? Date.now();
  const fetch = o.fetch ?? liveFetch;
  const tally: Tally = { found: 0, stillOpen: 0, resolved: 0 };
  try {
    forgetFileLists(); // this function may be warm from before the run's answers were written
    const [[s], prompts, origin] = await Promise.all([
      query<Settings>('SELECT brand, competitors FROM ai_search_settings WHERE project_id = $1', [pid]),
      query<{ id: string; text: string }>('SELECT id, text FROM ai_search_prompts WHERE project_id = $1', [pid]),
      siteOrigin(pid),
    ]);
    const competitors = s?.competitors ?? [];
    const w = { from: new Date(now - WINDOW_DAYS * DAY), to: new Date(now) };
    const safely = async (name: string, f: () => Promise<CheckOutput>): Promise<CheckOutput> => {
      try {
        return await f();
      } catch (err) {
        console.warn(JSON.stringify({ msg: 'an ai search opportunity check failed', check: name, projectId: pid, error: redactSecrets(String(err)) }));
        return NONE;
      }
    };

    const [answers, cited, views] = await Promise.all([answersOf(pid, w), citedOf(pid, w), topPaths(pid, now, 500).catch(() => new Map<string, number>())]);
    const own = cited.filter((c) => c.own === 1);
    const ownPaths = new Set(own.map((c) => c.path));
    const citingOwn = new Set(own.flatMap((c) => c.answers)).size;
    const files = origin ? await siteFiles(origin, fetch) : null;
    const viewed = [...views.keys()].map((p) => p.split('?')[0]).filter((p) => !SIGN_IN_PATH.test(p));

    const outputs = await Promise.all([
      safely('coverage', async () => (s?.brand ? coverageGaps(answers, { brand: s.brand, competitors, prompts: new Map(prompts.map((p) => [p.id, p.text])) }) : NONE)),
      safely('page types', async () => (s?.brand
        ? pageTypeGaps(
          cited.filter((c): c is CiteRow & { competitor_id: string } => !!c.competitor_id),
          [...new Set([...viewed, ...(files?.sitemapPaths ?? []), ...ownPaths])], { brand: s.brand, competitors })
        : NONE)),
      safely('uncited', async () => uncitedPages(await landingsOf(pid, now), ownPaths, answers.length, citingOwn)),
      safely('robots', async () => (files ? robotsFindings(files.robots, viewed.slice(0, 5)) : NONE)),
      safely('javascript', async () => {
        if (!origin) return NONE;
        const paths = [...new Set(['/', ...viewed])].slice(0, 1 + JS_PATHS);
        const pages = await Promise.all(paths.map(async (path) => {
          const r = await fetch(origin.replace(/\/$/, '') + path, { maxBytes: 2_000_000 });
          const html = r.status === 200 && /html/i.test(r.contentType ?? '') && r.text != null ? r.text : null;
          // a redirect elsewhere on the site is judged where it lands, when that's one of these paths
          return { path, html: html && pagePath(r.finalUrl, origin) === path ? html : null };
        }));
        return jsFindings(pages);
      }),
    ]);

    const seen = new Set<string>();
    for (const out of outputs) {
      for (const f of out.found) {
        seen.add(f.draft.key);
        await recordFinding(pid, checkId, f.draft, f.impact, tally);
      }
    }
    const open = await query<{ id: string; key: string }>(
      `SELECT id, key FROM site_findings WHERE project_id = $1 AND source = 'ai_search' AND status = 'open' AND last_review_id <> $2`, [pid, checkId]);
    const gone = open.filter((f) => !seen.has(f.key) && outputs.some((out) => out.judged(f.key))).map((f) => f.id);
    if (gone.length) {
      tally.resolved += await execute(
        `UPDATE site_findings SET status = 'resolved', status_by = NULL, status_note = 'Not found by a later AI search check', status_at = now(), last_review_id = $3
          WHERE project_id = $1 AND id = ANY($2::uuid[]) AND status = 'open'`, [pid, gone, checkId]);
    }
    // deployed changes: their answers before and after, now with this run's
    await measureOutcomes(pid, now).catch((err) => console.warn(JSON.stringify({ msg: 'measuring ai search outcomes failed', projectId: pid, error: redactSecrets(String(err)) })));
    // automatic outreach (lib/outreachPosts.ts): posts about the findings, when the project turned it on; never throws
    await import('../outreachPosts').then((m) => m.afterAiSearchCheck(pid)).catch((err) => console.warn(JSON.stringify({ msg: 'automatic outreach failed', projectId: pid, error: redactSecrets(String(err)) })));
    return tally;
  } finally {
    await setJobState(doneKey(pid), new Date()).catch(() => undefined);
  }
}

