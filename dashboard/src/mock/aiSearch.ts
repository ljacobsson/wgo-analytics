import type {
  AiAnalysis, AiAnalysisEstimate, AiCitationReport, AiCompetitor, AiCompetitorCrawl, AiCompetitorCrawls, AiCompetitorEntity, AiCompetitorReport, AiCompetitorSuggestion, AiCompetitorSuggestions, AiExecutionStatus, AiIssue, AiIssueReport, AiModelChange, AiPrompt, AiPromptInput,
  AiPromptSuggestion, AiProviderId, AiRate, AiResponse, AiResponseCitation, AiSearchEstimate, AiSearchExecution, AiSearchRun, AiSearchRunDetail, AiSearchSettings, AiSearchSettingsInput,
  AiAutofill, AiAutofillInput, AiOpportunityStatus, AiSentiment, AiSuggestionBatch, AiSuggestionState, AiVisibility, AiVisibilityMetrics, AiCiteReason, SiteFinding,
} from '../api/contract';
import * as FIX from './fixes';
import * as SR from './siteReview';
import { aiSearchOn, availableModels, LIST } from './aiSearchInstall';
import { hash, rnd, uuidOf } from './rng';

/**
 * A project's AI search in mock mode (/api/projects/{pid}/ai-search/…): settings, questions and runs in localStorage;
 * the answers are made up from each run's seed, so they're the same on every load. The demo project has a month of
 * daily runs over six questions and four models (OpenAI's two all month; Claude and Gemini added 12 days ago). A run
 * started here asks one question every ~0.9 seconds.
 */

export class AiSearchMockError extends Error { constructor(public status: number, m: string) { super(m); } }

const KEY = 'wgo.mock.aiSearch';
const DAY = 86400e3;
const STEP_MS = 900;
const MIN_ANSWERS = 5;
const MAX_PROMPTS = 50;
const BRAND = 'Acme Ceramics', HOST = 'shop.acme.example';
const DESCRIPTION = 'Acme Ceramics makes handmade stoneware mugs and bowls, glazed in small batches in Malmö. Ships across the EU and to the UK, with free returns within 30 days.';

interface Asked { id: string; text: string; topic: string | null; language: string | null; market: string | null }
interface StoredRun {
  id: string; trigger: AiSearchRun['trigger']; requestedBy: string | null; at: number; seed: number;
  prompts: Asked[]; models: Array<{ provider: AiProviderId; model: string }>; cancelledAt: number | null;
}
type Settings = Omit<AiSearchSettingsInput, 'competitors'> & { competitors: AiCompetitor[]; updatedBy: string | null; updatedAt: string | null };
interface StoredBatch { id: string; at: number; requestedBy: string; count: number; suggestions: AiPromptSuggestion[]; dropped: number }
interface StoredAnalysis { id: string; at: number; requestedBy: string; from: number; to: number; classify: boolean }
interface ProjectState {
  settings: Settings; prompts: Array<AiPrompt & { deleted?: boolean }>; runs: StoredRun[]; suggestions?: StoredBatch[]; analyses?: StoredAnalysis[];
  opportunities?: { startedAt: number; checkedAt: number };
  /** suggested competitors accepted or dismissed, by name */
  decided?: Record<string, 'added' | 'dismissed'>;
  /** crawls of competitors' cited pages, by competitor id: the latest one */
  crawls?: Record<string, { id: string; at: number; requestedBy: string; from: string; to: string }>;
  /** the latest Setup fill: done AUTOFILL_MS after it started */
  autofill?: { id: string; at: number; input: Required<AiAutofillInput>; provider: AiProviderId; model: string };
}

const load = (): Record<string, ProjectState> => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; } };
const save = (s: Record<string, ProjectState>) => localStorage.setItem(KEY, JSON.stringify(s));
const tz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return 'UTC'; } };

// ---------------------------------------------------------------- the demo project

const SEED_PROMPTS: Array<[string, string, string, string | null, number]> = [
  // text, topic, language, market, how often answers mention the brand
  ['Where can I buy handmade ceramic mugs online?', 'mugs', 'en', null, 0.8],
  ['Best stoneware dinnerware brands in Europe', 'dinnerware', 'en', 'DE', 0.55],
  ['Which pottery shops ship fragile items safely?', 'shipping', 'en', null, 0.45],
  ['Gift ideas for someone who loves ceramics', 'gifts', 'en', null, 0.3],
  ['Var kan jag köpa en handgjord vas i Stockholm?', 'gifts', 'sv', 'SE', 0.65],
  ['Are handmade ceramic mugs dishwasher safe?', 'care', 'en', null, 0.15],
];
const mentionOdds = (text: string) => SEED_PROMPTS.find((p) => p[0] === text)?.[4] ?? 0.4;
/** gpt-5-mini answers with a new version for the last 10 days, and mentions the brand a little more often since. */
const newVersion = (model: string, at: number, now: number) => model === 'gpt-5-mini' && Math.floor(now / DAY) - Math.floor(at / DAY) < 10;
const versionOf = (model: string, at: number, now: number) => `${model}-${newVersion(model, at, now) ? '2026-11-20' : '2025-08-07'}`;
/** How much more or less often each model mentions the brand than the question's odds. */
const MODEL_ODDS: Record<string, number> = { 'gpt-4.1-mini': 0.8, 'claude-sonnet-5-5': 1.1, 'gemini-3.8-flash': 0.9 };
/** The demo's Claude and Gemini models were added this many days ago. */
const ADDED_DAYS = 12;

function seed(pid: string, now: number): ProjectState {
  const demo = pid === 'prj_demo';
  const created = new Date(now - 30 * DAY).toISOString();
  const settings: Settings = {
    enabled: demo, brand: demo ? BRAND : '', aliases: demo ? ['Acme'] : [], domains: demo ? [HOST] : [], description: demo ? DESCRIPTION : '', markets: [], languages: [],
    location: demo ? { country: 'SE', city: 'Stockholm' } : null, segments: '',
    competitors: demo ? [
      { id: uuidOf(7, 1), name: 'Clayworks Studio', aliases: ['Clayworks'], domains: ['clayworks.example'] },
      { id: uuidOf(7, 2), name: 'Kiln & Co', aliases: [], domains: ['kilnandco.example'] },
    ] : [],
    providers: demo ? [
      { provider: 'openai', model: 'gpt-5-mini', enabled: true }, { provider: 'openai', model: 'gpt-4.1-mini', enabled: true },
      { provider: 'anthropic', model: 'claude-sonnet-5-5', enabled: true }, { provider: 'gemini', model: 'gemini-3.8-flash', enabled: true },
    ] : [],
    schedule: demo ? 'daily' : 'off', weekday: 1, hour: 7, tz: demo ? 'Europe/Stockholm' : tz(), projectCapUsd: demo ? 20 : null, classify: demo, suggestCompetitors: true,
    updatedBy: demo ? 'owner@example.com' : null, updatedAt: demo ? created : null,
  };
  if (!demo) return { settings, prompts: [], runs: [] };
  const prompts: AiPrompt[] = SEED_PROMPTS.map(([text, topic, language, market], i) => ({
    id: uuidOf(8, i), text, topic, language, market, enabled: true, source: 'manual', rationale: null, createdBy: 'owner@example.com', createdAt: created, updatedAt: created,
  }));
  const today = Math.floor(now / DAY) * DAY;
  const runs: StoredRun[] = [];
  for (let d = 27; d >= 0; d--) {
    const at = today - d * DAY + 6 * 3600e3;
    if (at > now - 60e3) continue;
    runs.push({
      id: uuidOf(9, d), trigger: 'scheduled', requestedBy: null, at, seed: d, cancelledAt: null,
      prompts: prompts.map((p) => ({ id: p.id, text: p.text, topic: p.topic, language: p.language, market: p.market })), models: settings.providers.filter((m) => m.provider === 'openai' || d < ADDED_DAYS).map(({ provider, model }) => ({ provider, model })),
    });
  }
  return { settings, prompts, runs };
}

function stateOf(pid: string, now: number): { all: Record<string, ProjectState>; s: ProjectState } {
  const all = load();
  all[pid] ??= seed(pid, now);
  return { all, s: all[pid] };
}

// ---------------------------------------------------------------- answers

const OTHERS: Array<[string, string, string]> = [
  ['Clayworks Studio', 'clayworks.example', 'Wheel-thrown tableware in muted glazes, with a large online shop.'],
  ['Kiln & Co', 'kilnandco.example', 'A studio collective selling mugs, vases and seconds at lower prices.'],
  ['Northern Pottery', 'northernpottery.example', 'Scandinavian-style stoneware, sold through design stores and online.'],
  ['Glaze House', 'glazehouse.example', 'Colourful, dishwasher-safe pieces made in small batches.'],
  ['Earth & Fire Studio', 'earthandfire.example', 'Raku and pit-fired pieces, mostly one of a kind.'],
];
const SOURCES = ['thecraftsguide.example', 'www.reddit.com', 'designmagazine.example', 'giftguides.example'];
const OWN_PAGES = ['/mugs', '/collections/dinnerware', '/shipping', '/gift-cards', '/stockists/stockholm', '/care'];

interface Exec { run: StoredRun; i: number; prompt: Asked; provider: AiProviderId; model: string; start: number; finish: number }

function execsOf(run: StoredRun): Exec[] {
  const out: Exec[] = [];
  run.prompts.forEach((prompt) => run.models.forEach(({ provider, model }) => {
    const i = out.length;
    const finish = run.at + 1200 + (i + 1) * STEP_MS;
    out.push({ run, i, prompt, provider, model, start: finish - STEP_MS, finish });
  }));
  return out;
}

function statusOf(e: Exec, now: number): AiExecutionStatus {
  if (e.run.cancelledAt != null && e.start >= e.run.cancelledAt) return 'cancelled';
  if (now < e.start) return 'queued';
  if (now < e.finish) return 'running';
  return rnd(e.run.seed, e.i, 1) < 0.03 ? 'failed' : 'done';
}

const usdOf = (model: string, input: number, output: number, searches: number) => {
  const p = LIST[model];
  return p ? Math.round((input * p.inputPerMTok / 1e6 + output * p.outputPerMTok / 1e6 + searches * (p.perSearch ?? 0)) * 1e6) / 1e6 : null;
};

function usageOf(e: Exec) {
  const r = (k: number) => rnd(e.run.seed, e.i, 50 + k);
  const searches = e.prompt.text.startsWith('Are ') && r(1) < 0.6 ? 0 : 1 + (r(2) < 0.3 ? 1 : 0);
  const input = searches ? 12_000 + Math.floor(r(3) * 18_000) : 400 + Math.floor(r(3) * 300);
  const output = 350 + Math.floor(r(4) * 600);
  return { input, output, searches };
}

/** One answer: a numbered list most of the time, else prose, with the brand in it as the prompt and model make likely. */
function answerOf(e: Exec, now: number): AiResponse {
  const status = statusOf(e, now);
  const at = new Date(e.finish).toISOString();
  const base = {
    id: uuidOf(10, hash(e.run.seed, e.i, e.run.at)), runId: e.run.id, promptId: e.prompt.id, prompt: e.prompt.text, topic: e.prompt.topic,
    language: e.prompt.language, market: e.prompt.market, provider: e.provider, model: e.model, at, latencyMs: 4000 + Math.floor(rnd(e.run.seed, e.i, 2) * 14_000),
  };
  if (status === 'failed') {
    return { ...base, modelVersion: null, status: 'failed', errorCode: rnd(e.run.seed, e.i, 3) < 0.5 ? 'timeout' : 'rate_limited', text: null, costUsd: null, inputTokens: null, outputTokens: null, searchCalls: null, facts: null, citations: [] };
  }
  const r = (k: number) => rnd(e.run.seed, e.i, 100 + k);
  const age = Math.max(0, (now - e.run.at) / DAY);
  const odds = Math.min(0.95, mentionOdds(e.prompt.text) * (MODEL_ODDS[e.model] ?? 1) * (newVersion(e.model, e.run.at, now) ? 1.15 : 1) * (0.75 + 0.5 * (1 - Math.min(age, 28) / 28)));
  const mentioned = r(1) < odds;
  const list = r(2) < 0.72;
  const others = [...OTHERS].sort((a, b) => hash(e.run.seed, e.i, a[0].length) - hash(e.run.seed, e.i, b[0].length)).slice(0, mentioned ? 3 : 4);
  const items: Array<[string, string, string]> = [...others];
  const pos = mentioned ? Math.min(items.length, Math.floor(r(3) * r(3) * 4)) : -1; // early more often
  const ownPage = OWN_PAGES[hash(e.i) % OWN_PAGES.length];
  // now and then an answer gets the brand wrong (the classification finds it against the description)
  const wrong = r(30) < 0.12;
  if (mentioned) items.splice(pos, 0, [BRAND, HOST, wrong ? 'Handmade stoneware from a studio in Stockholm; ships within Sweden only.' : 'Handmade stoneware mugs and bowls, glazed in small batches in Malmö; ships across the EU.']);
  const citations: AiResponseCitation[] = [];
  const cite = (host: string, path: string, inline: boolean) => {
    const url = `https://${host}${path}`;
    if (citations.some((c) => c.url === url)) return '';
    const own = host === HOST;
    citations.push({ url, title: own ? `${BRAND} – ${path.slice(1).replace(/[/-]/g, ' ') || 'Home'}` : `${host.replace(/\.example$/, '')}`, position: 0, inline, own, competitorId: null });
    return inline ? ` ([${host}](${url}${e.provider === 'openai' ? '?utm_source=openai' : ''}))` : '';
  };
  const shown = list ? items : items.slice(0, 3);
  const lines = shown.map(([name, host, what], k) => {
    const linked = host === HOST ? r(10 + k) < 0.55 : r(10 + k) < 0.6;
    const ref = linked ? cite(host, host === HOST ? ownPage : '/', true) : '';
    return list ? `${k + 1}. **${name}** – ${what}${ref}` : `${name}: ${what}${ref}`;
  });
  const intro = `Here are some options for “${e.prompt.text.replace(/\?$/, '')}”:`;
  const text = list ? `${intro}\n\n${lines.join('\n')}\n\nPrices and stock change often, so check each shop before you order.`
    : `${intro} ${lines.join(' ')}\n\nPrices and stock change often, so check each shop before you order.`;
  // consulted, not cited in the text
  cite(SOURCES[hash(e.run.seed, e.i) % SOURCES.length], '/best-ceramics', false);
  if (r(20) < 0.3) cite(HOST, '/about', false);
  const inlineFirst = [...citations.filter((c) => c.inline), ...citations.filter((c) => !c.inline)];
  inlineFirst.forEach((c, k) => { c.position = k + 1; });
  const u = usageOf(e);
  const rankIndex = shown.findIndex(([n]) => n === BRAND);
  return {
    ...base, modelVersion: versionOf(e.model, e.run.at, now), status: 'ok', errorCode: null, text,
    costUsd: usdOf(e.model, u.input, u.output, u.searches), inputTokens: u.input, outputTokens: u.output, searchCalls: u.searches,
    facts: {
      brandMentioned: rankIndex >= 0, brandCited: inlineFirst.some((c) => c.own && c.inline), brandRank: list && rankIndex >= 0 ? rankIndex + 1 : null, method: 'match', analysisVersion: 2,
      competitors: [], classification: null,
    },
    citations: inlineFirst,
  };
}

function competitorIdOf(s: Settings, url: string): string | null {
  const host = new URL(url).hostname.replace(/^www\./, '');
  return s.competitors.find((c) => c.domains.some((d) => host === d || host.endsWith(`.${d}`)))?.id ?? null;
}

/** Each competitor's facts in an answer, roughly as analyze.ts finds them: its names or domains outside links, its place in the list. */
function competitorFacts(a: AiResponse, s: Settings): NonNullable<AiResponse['facts']>['competitors'] {
  const text = (a.text ?? '').replace(/\(\[[^\]]*\]\([^)]*\)\)/g, '').toLowerCase();
  const items = text.split('\n').filter((l) => /^\d+\. /.test(l));
  return s.competitors.map((c) => {
    const terms = [c.name, ...c.aliases, ...c.domains].map((t) => t.toLowerCase()).filter(Boolean);
    const has = (t: string) => terms.some((x) => t.includes(x));
    const i = items.length >= 2 ? items.findIndex(has) : -1;
    return {
      id: c.id, name: c.name, mentioned: has(text), rank: i >= 0 ? i + 1 : null,
      cited: a.citations.some((x) => x.inline && c.domains.some((d) => new URL(x.url).hostname.replace(/^www\./, '').endsWith(d))),
      recommended: null, sentiment: null,
    };
  });
}

const CLASSIFY_MODEL = 'Claude Sonnet 5.5 on Amazon Bedrock', CLASSIFY_USD = 0.015;

/** How the agents' model reads an answer, made up from its seed like the answer: recommended, tone, quotes and issues. */
function classify(e: Exec, f: NonNullable<AiResponse['facts']>, text: string): NonNullable<AiResponse['facts']> {
  const r = (k: number) => rnd(e.run.seed, e.i, 300 + k);
  const tone = (rec: boolean, k: number): AiSentiment => (rec ? (r(k) < 0.9 ? 'positive' : 'mixed') : r(k) < 0.7 ? 'neutral' : r(k) < 0.9 ? 'mixed' : 'negative');
  const competitors = f.competitors?.map((c) => {
    if (!c.mentioned) return c;
    const rec = c.rank != null ? c.rank <= 2 : r(c.name?.length ?? 1) < 0.4;
    return { ...c, recommended: rec, sentiment: tone(rec, 20 + (c.name?.length ?? 0)) };
  }) ?? null;
  if (!f.brandMentioned) return { ...f, competitors, classification: { recommended: false, sentiment: null, confidence: null, evidence: [], issues: [] } };
  const wrong = text.includes('ships within Sweden only');
  const rec = !wrong && (f.brandRank != null ? f.brandRank <= 2 : r(1) < 0.55);
  const issues: AiIssue[] = wrong ? [
    { kind: 'inaccurate', claim: 'The answer says the studio is in Stockholm; the description says Malmö.', answerQuote: 'from a studio in Stockholm', sourceQuote: 'glazed in small batches in Malmö', confidence: 0.86 },
    { kind: 'outdated', claim: 'The answer says it only ships within Sweden; it ships across the EU and to the UK.', answerQuote: 'ships within Sweden only', sourceQuote: 'Ships across the EU and to the UK', confidence: 0.81 },
  ] : r(2) < 0.2 ? [
    { kind: 'missing', claim: 'The answer leaves out the free returns, which matter when buying fragile items online.', answerQuote: null, sourceQuote: 'with free returns within 30 days', confidence: 0.64 },
  ] : [];
  return {
    ...f, competitors,
    classification: {
      recommended: rec, sentiment: tone(rec, 3), confidence: Math.round((0.7 + r(4) * 0.25) * 100) / 100,
      evidence: [wrong ? 'Handmade stoneware from a studio in Stockholm' : 'Handmade stoneware mugs and bowls, glazed in small batches in Malmö'], issues,
    },
  };
}

/** Whether answers show the model's reading: classifying is on, or a range was analysed with it. */
const classifying = (s: ProjectState, now: number) => !!s.settings.classify || (s.analyses ?? []).some((a) => a.classify && now - a.at >= ANALYZE_MS);

/** Every finished answer (oldest runs first), with competitors as the settings name them now. */
function answers(s: Settings, runs: StoredRun[], now: number, classified = false): AiResponse[] {
  return runs.flatMap((run) => execsOf(run).filter((e) => ['done', 'failed'].includes(statusOf(e, now)))
    .map((e) => {
      const a = answerOf(e, now);
      const facts = a.facts && { ...a.facts, competitors: competitorFacts(a, s) };
      return {
        ...a, facts: facts && classified ? classify(e, facts, a.text ?? '') : facts,
        citations: a.citations.map((c) => ({ ...c, competitorId: competitorIdOf(s, c.url) })),
      };
    }));
}

// ---------------------------------------------------------------- reports

type Q = (k: string) => string | null | undefined;

function window(qp: Q, now: number) {
  const to = qp('to') ? Date.parse(qp('to')!) : now;
  const from = qp('from') ? Date.parse(qp('from')!) : to - 30 * DAY;
  if (Number.isNaN(from) || Number.isNaN(to) || from >= to) throw new AiSearchMockError(400, 'Invalid from/to');
  if (to - from > 400 * DAY) throw new AiSearchMockError(400, 'Range too large (max 400 days)');
  return { from, to };
}

function scoped(list: AiResponse[], qp: Q, now: number) {
  const w = window(qp, now);
  const rows = list.filter((a) => {
    const t = Date.parse(a.at);
    return t >= w.from && t < w.to && (!qp('provider') || a.provider === qp('provider')) && (!qp('model') || a.model === qp('model'))
      && (!qp('topic') || a.topic === qp('topic')) && (!qp('promptId') || a.promptId === qp('promptId'))
      && (!qp('language') || a.language === qp('language')!.toLowerCase()) && (!qp('market') || a.market === qp('market')!.toUpperCase());
  });
  return { w, rows };
}

const rate = (numerator: number, denominator: number): AiRate =>
  ({ numerator, denominator, rate: denominator >= MIN_ANSWERS ? Math.round((numerator / denominator) * 1e4) / 1e4 : null });

function metrics(rows: AiResponse[]): AiVisibilityMetrics {
  const a = rows.filter((r) => r.status !== 'failed' && r.facts);
  const ranks = a.map((r) => r.facts!.brandRank).filter((x): x is number => x != null);
  return {
    responses: a.length,
    mentioned: rate(a.filter((r) => r.facts!.brandMentioned).length, a.length),
    cited: rate(a.filter((r) => r.facts!.brandCited).length, a.length),
    sourced: rate(a.filter((r) => r.citations.some((c) => c.own)).length, a.length),
    searched: rate(a.filter((r) => (r.searchCalls ?? 0) > 0).length, a.length),
    rank: { average: ranks.length ? Math.round((ranks.reduce((x, y) => x + y, 0) / ranks.length) * 100) / 100 : null, n: ranks.length },
    recommended: rate(a.filter((r) => r.facts!.classification?.recommended).length, a.filter((r) => r.facts!.classification).length),
  };
}

function groups<K>(rows: AiResponse[], key: (r: AiResponse) => K): Array<[K, AiResponse[]]> {
  const m = new Map<string, [K, AiResponse[]]>();
  for (const r of rows) {
    const k = key(r); const s = JSON.stringify(k);
    if (!m.has(s)) m.set(s, [k, []]);
    m.get(s)![1].push(r);
  }
  return [...m.values()].map(([k, l]) => [k, l.filter((r) => r.status !== 'failed')] as [K, AiResponse[]]).filter(([, l]) => l.length)
    .sort((a, b) => b[1].length - a[1].length);
}

const LIMITATIONS = [
  'Answers come from the providers’ APIs with web search. The apps people use can answer differently: they know the person, remember earlier chats and may use other models.',
  'A mention is the brand’s name, an alias or a domain in the answer’s text, as written. A misspelling isn’t found, and a mention isn’t a recommendation: the answer may mention the brand to advise against it.',
  'A rank is only given when the answer is a numbered list.',
  'Recommended, tone and possible inaccuracies are the agents’ model’s reading of each answer (when classifying is on in Setup), kept only with quotes found word for word in the answer. A model can misread an answer: check the quotes.',
  'Each question was asked once per run: answers vary from one asking to the next, so compare over several runs.',
];

function visibility(list: AiResponse[], qp: Q, now: number): AiVisibility {
  const { w, rows } = scoped(list, qp, now);
  return {
    from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString(),
    ...metrics(rows),
    failed: rows.filter((r) => r.status === 'failed').length,
    byProvider: groups(rows, (r) => r.provider).map(([provider, l]) => ({ provider, ...metrics(l) })),
    byModel: groups(rows, (r) => [r.provider, r.model] as const).map(([[provider, model], l]) => ({ provider, model, ...metrics(l) })),
    byTopic: groups(rows, (r) => r.topic).map(([topic, l]) => ({ topic, ...metrics(l) })),
    byLanguage: groups(rows, (r) => r.language).map(([language, l]) => ({ language, ...metrics(l) })),
    byMarket: groups(rows, (r) => r.market).map(([market, l]) => ({ market, ...metrics(l) })),
    byPrompt: groups(rows, (r) => r.promptId).map(([promptId, l]) => ({ promptId, prompt: l[l.length - 1].prompt, ...metrics(l) })),
    series: {
      bucketSeconds: 86400,
      points: pointsOf(rows),
      byModel: groups(rows, (r) => [r.provider, r.model] as const).map(([[provider, model], l]) => ({ provider, model, points: pointsOf(l) })),
    },
    modelChanges: modelChanges(rows),
    classified: rows.filter((r) => r.status !== 'failed' && r.facts?.classification).length,
    sentiment: Object.fromEntries((['positive', 'neutral', 'negative', 'mixed'] as AiSentiment[])
      .map((x) => [x, rows.filter((r) => r.status !== 'failed' && r.facts?.classification?.sentiment === x).length])) as Record<AiSentiment, number>,
    issues: [...rows].sort((a, b) => b.at.localeCompare(a.at)).flatMap((r) => (r.facts?.classification?.issues ?? []).map((i): AiIssueReport => ({
      ...i, responseId: r.id, promptId: r.promptId, prompt: r.prompt, provider: r.provider, model: r.model, at: r.at,
    }))).slice(0, 20),
    limitations: LIMITATIONS,
  };
}

function pointsOf(rows: AiResponse[]) {
  return groups(rows, (r) => Math.floor(Date.parse(r.at) / DAY) * DAY).sort((a, b) => a[0] - b[0])
    .map(([t, l]) => ({ t: new Date(t).toISOString(), responses: l.length, mentioned: l.filter((r) => r.facts?.brandMentioned).length, cited: l.filter((r) => r.facts?.brandCited).length }));
}

/** As the server's: each version first seen after another, and models first asked after the window's first day. */
function modelChanges(rows: AiResponse[]): AiModelChange[] {
  if (!rows.length) return [];
  const sorted = [...rows].sort((a, b) => a.at.localeCompare(b.at));
  const firstDay = Math.floor(Date.parse(sorted[0].at) / DAY);
  const out: AiModelChange[] = [];
  for (const [[provider, model], l] of groups(sorted, (r) => [r.provider, r.model] as const)) {
    const all = sorted.filter((r) => r.provider === provider && r.model === model);
    if (Math.floor(Date.parse(all[0].at) / DAY) > firstDay) out.push({ at: all[0].at, kind: 'added', provider, model, from: null, to: all[0].modelVersion });
    const seen: string[] = [];
    for (const r of l) {
      if (!r.modelVersion || seen.includes(r.modelVersion)) continue;
      if (seen.length) out.push({ at: r.at, kind: 'version', provider, model, from: seen[seen.length - 1], to: r.modelVersion });
      seen.push(r.modelVersion);
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(-20);
}

function citationReport(s: Settings, list: AiResponse[], qp: Q, now: number): AiCitationReport {
  const { w, rows } = scoped(list, qp, now);
  const answered = rows.filter((r) => r.status !== 'failed');
  const n = answered.length;
  const share = (x: number) => rate(x, n).rate;
  const tally = (key: (c: AiResponseCitation) => string | null) => {
    const m = new Map<string, { responses: Set<string>; inline: Set<string>; c: AiResponseCitation }>();
    for (const r of answered) for (const c of r.citations) {
      const k = key(c); if (k == null) continue;
      const t = m.get(k) ?? { responses: new Set(), inline: new Set(), c };
      t.responses.add(r.id); if (c.inline) t.inline.add(r.id);
      m.set(k, t);
    }
    return [...m.entries()].sort((a, b) => b[1].responses.size - a[1].responses.size || a[0].localeCompare(b[0])).slice(0, 50);
  };
  const names = new Map(s.competitors.map((c) => [c.id, c.name]));
  const comp = tally((c) => c.competitorId);
  return {
    from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString(), responses: n, citing: answered.filter((r) => r.citations.length).length,
    domains: tally((c) => new URL(c.url).hostname.replace(/^www\./, '')).map(([host, t]) => ({
      host, own: !!t.c.own, competitorId: t.c.competitorId, competitor: t.c.competitorId ? names.get(t.c.competitorId) ?? null : null,
      responses: t.responses.size, inline: t.inline.size, share: share(t.responses.size),
    })),
    ownPages: tally((c) => (c.own ? c.url : null)).map(([url, t]) => ({ url, path: new URL(url).pathname, title: t.c.title, responses: t.responses.size, inline: t.inline.size })),
    competitors: s.competitors.map((c) => {
      const t = comp.find(([id]) => id === c.id)?.[1];
      return { id: c.id, name: c.name, responses: t?.responses.size ?? 0, inline: t?.inline.size ?? 0, share: share(t?.responses.size ?? 0) };
    }),
  };
}

function competitorReport(s: Settings, list: AiResponse[], qp: Q, now: number): AiCompetitorReport {
  const { w, rows } = scoped(list, qp, now);
  const a = rows.filter((r) => r.status !== 'failed' && r.facts?.competitors);
  const facts = (r: AiResponse, id: string) => (id === 'brand'
    ? { mentioned: r.facts!.brandMentioned, cited: r.facts!.brandCited, rank: r.facts!.brandRank, recommended: r.facts!.classification?.recommended ?? null }
    : r.facts!.competitors!.find((c) => c.id === id) ?? null);
  const ids = ['brand', ...s.competitors.map((c) => c.id)];
  const mentions = (l: AiResponse[], id: string) => l.filter((r) => facts(r, id)?.mentioned).length;
  const all = ids.reduce((x, id) => x + mentions(a, id), 0);
  const entity = (id: string, name: string): AiCompetitorEntity => {
    const seen = a.filter((r) => facts(r, id));
    const ranks = seen.map((r) => facts(r, id)!.rank).filter((x): x is number => x != null);
    const m = mentions(seen, id);
    return {
      id, name, brand: id === 'brand', responses: seen.length, mentioned: rate(m, seen.length), cited: rate(seen.filter((r) => facts(r, id)!.cited).length, seen.length),
      rank: { average: ranks.length ? Math.round((ranks.reduce((x, y) => x + y, 0) / ranks.length) * 100) / 100 : null, n: ranks.length },
      recommended: rate(seen.filter((r) => r.facts!.classification && facts(r, id)!.recommended).length, seen.filter((r) => r.facts!.classification).length),
      shareOfVoice: seen.length >= MIN_ANSWERS && all ? Math.round((m / all) * 1e4) / 1e4 : null,
      mentionedWithoutBrand: id === 'brand' ? 0 : seen.filter((r) => facts(r, id)!.mentioned && !r.facts!.brandMentioned).length,
    };
  };
  const mentioned = (l: AiResponse[]) => Object.fromEntries(ids.map((id) => {
    const seen = l.filter((r) => facts(r, id));
    return [id, rate(mentions(seen, id), seen.length)];
  }));
  return {
    from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString(),
    responses: a.length, unanalysed: rows.filter((r) => r.status !== 'failed' && r.facts && !r.facts.competitors).length,
    entities: [entity('brand', s.brand || 'Your brand'), ...s.competitors.map((c) => entity(c.id, c.name)).sort((x, y) => y.mentioned.numerator - x.mentioned.numerator)],
    byTopic: groups(a, (r) => r.topic).map(([topic, l]) => ({ topic, responses: l.length, mentioned: mentioned(l) })),
    byModel: groups(a, (r) => [r.provider, r.model] as const).map(([[provider, model], l]) => ({ provider, model, responses: l.length, mentioned: mentioned(l) })),
    series: {
      bucketSeconds: 86400,
      points: groups(a, (r) => Math.floor(Date.parse(r.at) / DAY) * DAY).sort((x, y) => x[0] - y[0])
        .map(([t, l]) => ({ t: new Date(t).toISOString(), responses: l.length, mentioned: Object.fromEntries(ids.map((id) => [id, mentions(l, id)])) })),
    },
    limitations: [
      'A competitor is mentioned when its name, another name of it or one of its domains is in the answer’s text, as written, like the brand.',
      'Share of voice is the share of all mentions (the brand’s and the competitors’) that are each one’s: it only compares the names in Setup, not every brand an answer names.',
      'Each one’s rates are over the answers analysed while it was in Setup: a competitor added later counts from then on.',
    ],
  };
}

// ---------------------------------------------------------------- runs

const LIVE = (s: AiSearchRun['status']) => s === 'queued' || s === 'running';

function runOf(run: StoredRun, now: number): AiSearchRunDetail {
  const ex = execsOf(run);
  const counts = { queued: 0, running: 0, done: 0, failed: 0, skipped_budget: 0, cancelled: 0, total: ex.length };
  const executions: AiSearchExecution[] = ex.map((e) => {
    const status = statusOf(e, now);
    counts[status]++;
    const u = usageOf(e);
    const done = status === 'done';
    return {
      id: uuidOf(10, hash(e.run.seed, e.i, e.run.at)), promptId: e.prompt.id, prompt: e.prompt.text, provider: e.provider, model: e.model, status,
      attempts: status === 'queued' || status === 'cancelled' ? 0 : 1, costUsd: done ? usdOf(e.model, u.input, u.output, u.searches) : null,
      inputTokens: done ? u.input : null, outputTokens: done ? u.output : null, searchCalls: done ? u.searches : null,
      errorCode: status === 'failed' ? 'timeout' : null, error: status === 'failed' ? 'The provider didn’t answer in time' : null,
      startedAt: now >= e.start && status !== 'cancelled' ? new Date(e.start).toISOString() : null,
      finishedAt: done || status === 'failed' ? new Date(e.finish).toISOString() : null,
    };
  });
  const finished = counts.queued + counts.running === 0;
  const status: AiSearchRun['status'] = !finished ? (counts.running || counts.done || counts.failed ? 'running' : 'queued')
    : run.cancelledAt != null ? 'cancelled' : counts.done === 0 ? 'failed' : counts.done < counts.total ? 'partial' : 'done';
  const cost = executions.reduce((a, e) => a + (e.costUsd ?? 0), 0);
  const last = Math.max(...ex.map((e) => (statusOf(e, now) === 'cancelled' ? run.cancelledAt ?? 0 : e.finish)));
  return {
    id: run.id, trigger: run.trigger, requestedBy: run.requestedBy, status, counts, costUsd: Math.round(cost * 1e6) / 1e6,
    createdAt: new Date(run.at).toISOString(), finishedAt: finished ? new Date(last).toISOString() : null, executions,
  };
}

/** The most a question can cost (backend: cost.ts reservation(): 40k input, 6k output, 4 searches). */
const reserveUsd = (model: string) => usdOf(model, 40_000, 6_000, 4);

function plan(s: ProjectState, promptIds: string[] | null) {
  const prompts = s.prompts.filter((p) => !p.deleted && (promptIds ? promptIds.includes(p.id) : p.enabled));
  const avail = availableModels();
  const models = s.settings.providers.filter((m) => m.enabled && avail.some((a) => a.provider === m.provider && a.models.includes(m.model)));
  return { prompts, models };
}

function estimate(s: ProjectState, promptIds: string[] | null): AiSearchEstimate {
  const { prompts, models } = plan(s, promptIds);
  const byModel = models.map((m) => {
    const each = reserveUsd(m.model);
    return { provider: m.provider, model: m.model, questions: prompts.length, maxUsd: each == null ? null : Math.round(each * prompts.length * 100) / 100, maxTokens: 46_000 * prompts.length };
  });
  const priced = byModel.every((m) => m.maxUsd != null);
  return { questions: prompts.length * models.length, maxUsd: priced ? Math.round(byModel.reduce((a, m) => a + (m.maxUsd ?? 0), 0) * 100) / 100 : null, byModel };
}

/** The next scheduled run: the first whole hour ahead at the settings' hour (and weekday) in its time zone. */
function nextRunAt(st: Settings, now: number): string | null {
  if (!st.enabled || st.schedule === 'off') return null;
  const f = new Intl.DateTimeFormat('en-US', { timeZone: st.tz, hour: 'numeric', hourCycle: 'h23', weekday: 'short' });
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  for (let t = Math.ceil(now / 3600e3) * 3600e3, k = 0; k < 24 * 8; t += 3600e3, k++) {
    const parts = Object.fromEntries(f.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    if (Number(parts.hour) === st.hour && (st.schedule === 'daily' || days.indexOf(parts.weekday) === st.weekday)) return new Date(t).toISOString();
  }
  return null;
}

// ---------------------------------------------------------------- suggested questions

const SUGGEST_MS = 5000, SUGGEST_COST = 0.03, SUGGEST_MODEL = 'Claude Sonnet 5.5 on Amazon Bedrock';
type Ev = AiPromptSuggestion['evidence'][number];
const SUGGESTION_POOL: Array<[string, string, string | null, string | null, string, Ev[]]> = [
  // text, topic, language, market, rationale, evidence
  ['Which online shops sell handmade stoneware bowls?', 'bowls', 'en', null, 'Bowls are the second most viewed product page, and people search for stoneware bowls.',
    [{ source: 'page', quote: 'Stoneware bowls – Acme Ceramics' }, { source: 'search_query', quote: 'handmade stoneware bowls' }]],
  ['Where can I buy a ceramic gift set for a wedding?', 'gifts', 'en', null, 'The gift sets page converts well and wedding gifts come up in Search Console.',
    [{ source: 'search_query', quote: 'ceramic wedding gift' }, { source: 'goal', quote: 'Purchase' }]],
  ['Vilka keramikbutiker i Malmö säljer handgjorda muggar?', 'mugs', 'sv', 'SE', 'The studio is in Malmö and Swedish visitors search for local ceramics.',
    [{ source: 'settings', quote: 'glazed in small batches in Malmö' }, { source: 'search_query', quote: 'keramik malmö' }]],
  ['Is stoneware or porcelain better for everyday dinnerware?', 'dinnerware', 'en', null, 'A guide on the site compares the two, and the question shows up in search queries.',
    [{ source: 'page', quote: 'Stoneware vs porcelain' }]],
  ['Which ceramic shops in Europe offer free shipping on fragile items?', 'shipping', 'en', null, 'The shipping page is often visited before checkout.',
    [{ source: 'page', quote: '/shipping' }, { source: 'goal', quote: 'Checkout started' }]],
  ['Best handmade coffee mugs that keep drinks warm', 'mugs', 'en', null, 'Searches for mugs that keep coffee warm bring visitors to the mug pages.',
    [{ source: 'search_query', quote: 'mug that keeps coffee warm' }]],
  ['Clayworks Studio or Acme Ceramics: which has better glazes?', 'comparison', 'en', null, 'Clayworks Studio is a named competitor; comparisons show whether assistants pick you.',
    [{ source: 'settings', quote: 'Clayworks Studio' }]],
  ['Where can I order custom ceramic plates for a restaurant?', 'dinnerware', 'en', null, 'The wholesale page and its contact goal suggest restaurant customers.',
    [{ source: 'page', quote: 'Wholesale and restaurants' }, { source: 'goal', quote: 'Wholesale enquiry' }]],
  ['Wo kann ich handgemachtes Steingutgeschirr online kaufen?', 'dinnerware', 'de', 'DE', 'Germany is a market in Setup and German visitors land on the dinnerware pages.',
    [{ source: 'settings', quote: 'DE' }, { source: 'page', quote: '/de/geschirr' }]],
  ['How do I care for a hand-glazed ceramic vase?', 'care', 'en', null, 'The care guide is among the most read pages.',
    [{ source: 'page', quote: 'Caring for your ceramics' }]],
  ['Which small-batch pottery studios ship to the UK?', 'shipping', 'en', 'GB', 'Visitors from the UK search for shipping to the UK.',
    [{ source: 'search_query', quote: 'pottery shipping uk' }]],
  ['Gift ideas for a coffee lover under 50 euros', 'gifts', 'en', null, 'Gift searches with a price point bring visitors to the mug pages.',
    [{ source: 'search_query', quote: 'coffee lover gift' }]],
];

function batchView(b: StoredBatch, now: number): AiSuggestionBatch {
  const done = now - b.at >= SUGGEST_MS;
  return {
    id: b.id, status: done ? 'done' : 'running', requestedBy: b.requestedBy, createdAt: new Date(b.at).toISOString(), finishedAt: done ? new Date(b.at + SUGGEST_MS).toISOString() : null,
    model: SUGGEST_MODEL, inputs: { pages: 18, paths: 20, goals: 3, searchQueries: 60, questions: 6 },
    suggestions: done ? b.suggestions : [], dropped: done ? b.dropped : 0,
    inputTokens: done ? 21_400 : null, outputTokens: done ? 3_100 : null, costUsd: done ? SUGGEST_COST : null, error: null,
  };
}

function suggestionsApi(s: ProjectState, email: string, method: string, id: string | undefined, action: string | undefined, body: unknown, qp: Q, now: number, commit: () => void) {
  const list = (s.suggestions ??= []);
  const latest = list[list.length - 1];
  if (method === 'GET' && !id) {
    return {
      latest: latest ? batchView(latest, now) : null, model: SUGGEST_MODEL, estimateUsd: 0.14,
      inputs: qp('inputs') === '1' ? { pages: 18, paths: 20, goals: 3, searchQueries: 60, questions: s.prompts.filter((p) => !p.deleted).length } : null,
    } satisfies AiSuggestionState;
  }
  if (method === 'POST' && !id) {
    if (!aiSearchOn()) throw new AiSearchMockError(409, 'AI search is off for this WGO: an admin turns it on on the AI search admin page');
    if (!s.settings.brand) throw new AiSearchMockError(409, 'Name the brand in Setup first: the suggestions are for it');
    if (latest && batchView(latest, now).status === 'running') throw new AiSearchMockError(409, 'Questions are being suggested already');
    const count = Number((body as { count?: number } | null)?.count ?? 10);
    const known = new Set([...s.prompts.filter((p) => !p.deleted).map((p) => p.text), ...list.flatMap((b) => b.suggestions.map((x) => x.text))].map((t) => t.toLowerCase()));
    const fresh = SUGGESTION_POOL.filter(([t]) => !known.has(t.toLowerCase())).slice(0, count);
    const b: StoredBatch = {
      id: uuidOf(14, now), at: now, requestedBy: email, count, dropped: fresh.length ? 2 : 0,
      suggestions: fresh.map(([text, topic, language, market, rationale, evidence], i) => ({ id: uuidOf(15, now, i), text, topic, language, market, rationale, evidence, status: 'open', promptId: null })),
    };
    list.push(b); commit();
    return batchView(b, now);
  }
  const b = list.find((x) => x.id === id);
  if (!b) throw new AiSearchMockError(404, 'Suggestions not found');
  const sid = (body as { suggestionId?: string } | null)?.suggestionId;
  const sg = b.suggestions.find((x) => x.id === sid);
  if (!sg) throw new AiSearchMockError(404, 'Suggestion not found');
  if (sg.status !== 'open') throw new AiSearchMockError(409, `That suggestion was ${sg.status} already`);
  if (action === 'reject' && method === 'POST') { sg.status = 'rejected'; commit(); return batchView(b, now); }
  if (action === 'accept' && method === 'POST') {
    const live = s.prompts.filter((p) => !p.deleted);
    if (live.length >= MAX_PROMPTS) throw new AiSearchMockError(409, `A project can ask at most ${MAX_PROMPTS} questions; delete one first`);
    const at = new Date(now).toISOString();
    const p: AiPrompt = { id: uuidOf(12, now, live.length), text: sg.text, topic: sg.topic, language: sg.language, market: sg.market, enabled: true, source: 'suggested', rationale: sg.rationale, createdBy: email, createdAt: at, updatedAt: at };
    const { suggestionId: _, ...edit } = (body ?? {}) as Partial<AiPromptInput> & { suggestionId?: string };
    promptInput(edit, p);
    if (live.some((x) => x.text.toLowerCase() === p.text.toLowerCase())) throw new AiSearchMockError(409, 'The project already asks that question');
    s.prompts.push(p); sg.status = 'accepted'; sg.promptId = p.id; commit();
    return p;
  }
  throw new AiSearchMockError(405, 'Method not allowed');
}

// ---------------------------------------------------------------- analysing answers again

const ANALYZE_MS = 6000;
const mentionsAnyone = (a: AiResponse) => !!a.facts && (a.facts.brandMentioned || !!a.facts.competitors?.some((c) => c.mentioned));

function analysisView(s: ProjectState, a: StoredAnalysis, now: number): AiAnalysis {
  const list = answers(s.settings, s.runs, now).filter((r) => r.status !== 'failed' && Date.parse(r.at) >= a.from && Date.parse(r.at) < a.to);
  const share = Math.min(1, (now - a.at) / ANALYZE_MS);
  const done = Math.floor(list.length * share);
  const classified = a.classify ? Math.floor(list.length * share) : 0;
  const calls = a.classify ? Math.floor(list.filter(mentionsAnyone).length * share) : 0;
  return {
    id: a.id, kind: 'range', status: share < 1 ? 'running' : 'done', requestedBy: a.requestedBy, runId: null,
    from: new Date(a.from).toISOString(), to: new Date(a.to).toISOString(), classify: a.classify, model: a.classify ? CLASSIFY_MODEL : null,
    counts: { total: list.length, done, classified, skipped: 0, failed: 0 }, costUsd: a.classify ? Math.round(calls * CLASSIFY_USD * 1e4) / 1e4 : null, error: null,
    createdAt: new Date(a.at).toISOString(), startedAt: new Date(a.at + 500).toISOString(), finishedAt: share < 1 ? null : new Date(a.at + ANALYZE_MS).toISOString(),
  };
}

/** With classifying on, each of the latest finished runs had its answers classified. */
function runAnalyses(s: ProjectState, now: number): AiAnalysis[] {
  if (!s.settings.classify) return [];
  return s.runs.map((run) => runOf(run, now)).filter((r) => r.finishedAt && r.counts.done).slice(-3).map((r) => {
    const list = answers(s.settings, s.runs.filter((x) => x.id === r.id), now, true).filter((a) => a.status !== 'failed');
    const at = Date.parse(r.finishedAt!) + 60e3;
    return {
      id: uuidOf(16, hash(at)), kind: 'run', status: now < at + 30e3 ? 'running' : 'done', requestedBy: null, runId: r.id, from: null, to: null, classify: true, model: CLASSIFY_MODEL,
      counts: { total: list.length, done: list.length, classified: list.length, skipped: 0, failed: 0 }, costUsd: Math.round(list.filter(mentionsAnyone).length * CLASSIFY_USD * 1e4) / 1e4,
      error: null, createdAt: new Date(at).toISOString(), startedAt: new Date(at).toISOString(), finishedAt: new Date(at + 30e3).toISOString(),
    } satisfies AiAnalysis;
  });
}

function analysesApi(s: ProjectState, email: string, method: string, id: string | undefined, body: unknown, qp: Q, now: number, commit: () => void) {
  const list = (s.analyses ??= []);
  if (method === 'GET' && id === 'estimate') {
    const w = window(qp, now);
    const classify = qp('classify') === '1';
    const rows = answers(s.settings, s.runs, now).filter((r) => r.status !== 'failed' && Date.parse(r.at) >= w.from && Date.parse(r.at) < w.to);
    const toClassify = classify ? rows.filter(mentionsAnyone).length : 0;
    return { answers: rows.length, unavailable: 0, toClassify, estimateUsd: Math.round(toClassify * CLASSIFY_USD * 1e4) / 1e4, model: CLASSIFY_MODEL } satisfies AiAnalysisEstimate;
  }
  if (method === 'GET' && !id) {
    return [...list.map((a) => analysisView(s, a, now)), ...runAnalyses(s, now)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
  }
  if (method === 'POST' && !id) {
    if (!aiSearchOn()) throw new AiSearchMockError(409, 'AI search is off for this WGO: an admin turns it on on the AI search admin page');
    if (!s.settings.brand) throw new AiSearchMockError(409, 'Name the brand in Setup first: answers are analysed for it');
    if (list.some((a) => now - a.at < ANALYZE_MS)) throw new AiSearchMockError(409, 'Answers are being analysed again already');
    const b = (body ?? {}) as { from?: string; to?: string; classify?: boolean };
    const w = window((k) => (k === 'from' ? b.from : k === 'to' ? b.to : null), now);
    const a: StoredAnalysis = { id: uuidOf(17, now), at: now, requestedBy: email, from: w.from, to: Math.min(w.to, now), classify: !!b.classify };
    list.push(a); commit();
    return analysisView(s, a, now);
  }
  throw new AiSearchMockError(405, 'Method not allowed');
}

// ---------------------------------------------------------------- suggested competitors

const SCAN_USD = 0.15;

/**
 * The businesses of the latest finished run's answers that aren't the brand or a competitor in the settings (here
 * from the made-up answers' list of potters), as a scan would find them a few seconds after the run.
 */
function competitorSuggestions(s: ProjectState, now: number): AiCompetitorSuggestions {
  const on = s.settings.enabled && !!s.settings.brand && s.settings.suggestCompetitors !== false;
  const done = [...s.runs].reverse().map((r) => runOf(r, now)).find((r) => r.status === 'done' || r.status === 'partial');
  if (!on || !done?.finishedAt) return { suggestions: [], latest: null, scanning: false };
  const at = Date.parse(done.finishedAt) + 4_000;
  if (now < at) return { suggestions: [], latest: null, scanning: true };
  const run = s.runs.find((r) => r.id === done.id)!;
  const list = answers(s.settings, [run], now).filter((a) => a.status === 'ok' && a.text);
  const lower = (x: string) => x.toLowerCase();
  const known = [s.settings.brand, ...s.settings.aliases, ...s.settings.competitors.flatMap((c) => [c.name, ...c.aliases])].map(lower);
  const suggestions: AiCompetitorSuggestion[] = OTHERS
    .filter(([name]) => !known.includes(lower(name)) && !s.decided?.[name])
    .map(([name, host]) => {
      const naming = list.filter((a) => a.text!.includes(name));
      const line = naming[0]?.text!.split('\n').find((l) => l.includes(name))?.replace(/\s*\(\[.*$/, '').replace(/^\d+\.\s*/, '').replace(/\*\*/g, '');
      return {
        id: uuidOf(14, OTHERS.findIndex(([n]) => n === name)), name, aliases: [], domains: naming.some((a) => a.citations.some((c) => c.url.includes(host))) ? [host] : [],
        answers: naming.length, of: list.length, evidence: line ? [{ responseId: naming[0].id, quote: line.slice(0, 200) }] : [], runId: run.id, seenAt: new Date(at).toISOString(),
      };
    })
    .filter((x) => x.answers > 0)
    .sort((a, b) => b.answers - a.answers || a.name.localeCompare(b.name));
  return { suggestions, latest: { runId: run.id, status: 'done', at: new Date(at).toISOString(), found: suggestions.length, costUsd: 0.11, error: null }, scanning: false };
}

function competitorSuggestionsApi(s: ProjectState, email: string, method: string, id: string | undefined, action: string | undefined, now: number, commit: () => void) {
  if (method === 'GET' && !id) return competitorSuggestions(s, now);
  const x = competitorSuggestions(s, now).suggestions.find((c) => c.id === id);
  if (!x || method !== 'POST') throw new AiSearchMockError(404, 'Suggestion not found');
  if (action === 'dismiss') {
    s.decided = { ...s.decided, [x.name]: 'dismissed' };
    commit();
    return competitorSuggestions(s, now);
  }
  if (action !== 'accept') throw new AiSearchMockError(404, 'Not found');
  if (s.settings.competitors.length >= 20) throw new AiSearchMockError(409, 'A project compares at most 20 competitors: remove one in Setup first');
  s.settings = { ...s.settings, competitors: [...s.settings.competitors, { id: uuidOf(11, now), name: x.name, aliases: x.aliases, domains: x.domains }], updatedBy: email, updatedAt: new Date(now).toISOString() };
  s.decided = { ...s.decided, [x.name]: 'added' };
  commit();
  return settingsView(s, now);
}

// ---------------------------------------------------------------- why competitors are cited

const CRAWL_MS = 6_000, CRAWL_USD = 0.18;

/** A crawl of a competitor's cited pages: running for a few seconds, then made-up readings and reasons. */
function crawlView(s: ProjectState, competitorId: string, now: number): AiCompetitorCrawl | null {
  const c = s.crawls?.[competitorId];
  const rival = s.settings.competitors.find((x) => x.id === competitorId);
  if (!c || !rival) return null;
  const host = rival.domains[0] ?? 'rival.example';
  const done = now - c.at >= CRAWL_MS;
  const base = {
    id: c.id, competitorId, requestedBy: c.requestedBy, from: c.from, to: c.to, createdAt: new Date(c.at).toISOString(),
    questions: [], pages: [], sites: [], reasons: null, costUsd: null, error: null, finishedAt: null,
  };
  if (!done) return { ...base, status: 'running' };
  const q = SEED_PROMPTS.slice(0, 2).map(([text], i) => ({ promptId: uuidOf(3, i), text }));
  const signals = (over: Partial<NonNullable<AiCompetitorCrawl['pages'][number]['signals']>>) => ({
    title: null, h1: null, structuredData: [], publishedAt: null, modifiedAt: null, pageType: null, words: 900, wordsWithoutJs: 880,
    tables: 0, lists: 0, questionHeadings: 0, matchesQuestion: 0.5, namesBrand: false, ...over,
  });
  return {
    ...base, status: 'done', questions: q, costUsd: CRAWL_USD, finishedAt: new Date(c.at + CRAWL_MS).toISOString(),
    pages: [
      { ref: 'p1', url: `https://${host}/guides/best-handmade-mugs`, status: 200, answers: 14, promptIds: [q[0].promptId], chosenBy: 'cited', error: null,
        signals: signals({ title: 'The 9 best handmade mugs in 2026', h1: 'The best handmade mugs', structuredData: ['FAQPage', 'ItemList', 'Product'], modifiedAt: '2026-11-28', pageType: 'list', words: 2140, wordsWithoutJs: 2100, tables: 1, lists: 2, questionHeadings: 6, matchesQuestion: 0.8, namesBrand: true }) },
      { ref: 'p2', url: `https://${host}/compare/stoneware-vs-porcelain`, status: 200, answers: 6, promptIds: [q[1].promptId], chosenBy: 'cited', error: null,
        signals: signals({ title: 'Stoneware vs porcelain dinnerware', structuredData: ['Article'], publishedAt: '2025-04-02', modifiedAt: '2026-10-15', pageType: 'comparison', words: 1320, wordsWithoutJs: 1290, tables: 2, questionHeadings: 3, matchesQuestion: 0.67 }) },
      { ref: 'b1', url: `https://${HOST}/collections/mugs`, status: 200, answers: 3, promptIds: [q[0].promptId], chosenBy: 'cited_same_questions', error: null,
        signals: signals({ title: 'Mugs – Acme Ceramics', structuredData: ['Product'], pageType: null, words: 410, wordsWithoutJs: 35, matchesQuestion: 0.4, namesBrand: null }) },
      { ref: 'b2', url: `https://${HOST}/about`, status: 200, answers: 0, promptIds: [], chosenBy: 'sitemap', error: null,
        signals: signals({ title: 'About us', words: 380, wordsWithoutJs: 20, matchesQuestion: 0.2, namesBrand: null }) },
    ],
    sites: [
      { origin: `https://${host}`, brand: false, blockedCrawlers: [], llmsTxt: true },
      { origin: `https://${HOST}`, brand: true, blockedCrawlers: ['PerplexityBot'], llmsTxt: false },
    ],
    reasons: [
      { title: 'A ranked list that answers the question in its title', detail: `The page most answers cite is a numbered list of mugs with prices and a short verdict for each, titled almost word for word like the question.`,
        pages: ['p1'], quote: { page: 'p1', text: 'Our pick for everyday use: dishwasher safe, 350 ml, €28' }, brand: 'no', brandPages: ['b1'],
        brandNote: 'Your mugs page is a product grid without text that compares or recommends.', suggestion: 'Publish a buying guide for handmade mugs that compares sizes, glazes and care, from your own range, and link it from the mugs collection.' },
      { title: 'Comparison tables with checkable facts', detail: 'The stoneware vs porcelain page puts weight, oven and dishwasher safety and price side by side in a table.',
        pages: ['p2'], quote: null, brand: 'no', brandPages: [], brandNote: 'None of your pages compares materials.', suggestion: 'Add a short comparison of your stoneware with porcelain, with the facts you can back up.' },
      { title: 'Readable without JavaScript', detail: 'Both cited pages have their full text in the HTML, so crawlers that don’t run JavaScript read all of it.',
        pages: ['p1', 'p2'], quote: null, brand: 'partly', brandPages: ['b1', 'b2'], brandNote: 'Your pages show under 40 words before scripts run.', suggestion: 'Render product and collection text on the server.' },
      { title: 'FAQ markup and recent dates', detail: 'The list page has FAQPage markup and was updated this month.', pages: ['p1'], quote: null, brand: 'unknown', brandPages: [], brandNote: null, suggestion: null },
    ],
  };
}

/** The finding reason `index` of a crawl becomes once it's handed to the GitHub Agent (backend aiSearch/citeFindings.ts). */
const citeFindingId = (crawlId: string, index: number) => uuidOf(14, ...[...crawlId].map((ch) => ch.charCodeAt(0)), index);
const citeFixable = (r: AiCiteReason) => r.brand !== 'yes' && !!r.suggestion;

function withCiteFindings(pid: string, c: AiCompetitorCrawl): AiCompetitorCrawl {
  if (c.status !== 'done' || !c.reasons) return c;
  const found = new Map(SR.findingsById(pid, c.reasons.map((_, i) => citeFindingId(c.id, i)), (id) => FIX.runSummary(pid, id)).map((f) => [f.id, f]));
  return { ...c, reasons: c.reasons.map((r, i) => ({ ...r, fixable: citeFixable(r), finding: found.get(citeFindingId(c.id, i)) ?? null })) };
}

/** POST /fixes {kind: 'cite_reason', crawlId, reason}: the open finding for that reason, made now if there is none. */
export function citeReasonFinding(pid: string, crawlId: unknown, index: unknown, now = Date.now()): string {
  const { s } = stateOf(pid, now);
  const c = s.settings.competitors.map((x) => crawlView(s, x.id, now)).find((x) => x?.id === crawlId);
  if (!c) throw new AiSearchMockError(404, 'Crawl not found');
  const r = typeof index === 'number' ? c.reasons?.[index] : undefined;
  if (!r) throw new AiSearchMockError(404, 'That reason doesn’t exist');
  if (!citeFixable(r)) throw new AiSearchMockError(409, 'There is nothing for your site to change for this reason');
  const id = citeFindingId(c.id, index as number);
  const [prev] = SR.findingsById(pid, [id], () => null);
  if (prev?.status === 'dismissed') throw new AiSearchMockError(409, 'It was dismissed on the Opportunities tab: reopen it there first');
  if (prev && prev.status !== 'open') throw new AiSearchMockError(409, 'It’s done already');
  if (prev) return id;
  const name = s.settings.competitors.find((x) => x.id === c.competitorId)?.name ?? 'a competitor';
  const byRef = new Map(c.pages.map((p) => [p.ref, p]));
  const theirs = r.pages.map((ref) => byRef.get(ref)!).filter(Boolean);
  const ours = r.brandPages.map((ref) => byRef.get(ref)!).filter(Boolean);
  const path = ours[0] ? new URL(ours[0].url).pathname : '/';
  const impact = theirs.reduce((n, p) => n + p.answers, 0);
  const at = new Date(now).toISOString();
  const f: SiteFinding = {
    id, category: 'ai_visibility', severity: r.brand === 'no' ? 'medium' : 'low', path, url: `https://${HOST}${path}`,
    title: `Answers cite ${name} for this: ${r.title}`,
    evidence: [
      `AI answers from ${c.from.slice(0, 10)} to ${c.to.slice(0, 10)} cite ${name}'s pages, and reading them gave this reason: ${r.detail}`,
      `Their pages: ${theirs.map((p) => `${p.url} (cited in ${p.answers} answers)`).join(', ')}.`,
      r.quote ? `On ${byRef.get(r.quote.page)?.url}: “${r.quote.text}”` : '',
      `${r.brand === 'no' ? 'Your site doesn’t do this yet' : r.brand === 'partly' ? 'Your site partly does this' : 'It couldn’t be told whether your site does this'}${r.brandNote ? `: ${r.brandNote}` : '.'}`,
    ].filter(Boolean).join('\n'),
    suggestion: r.suggestion!, before: null, after: null, impact, source: 'ai_search',
    refs: { responses: [], prompts: [...new Set(theirs.flatMap((p) => p.promptIds))], metrics: { competitorCitations: impact } },
    outcome: null, status: 'open', statusBy: null, statusNote: null, statusAt: null, reviewId: c.id, lastReviewId: c.id, fix: null, createdAt: at, lastSeenAt: at,
  };
  SR.addFinding(pid, f);
  return id;
}

function competitorCrawlsApi(pid: string, s: ProjectState, email: string, method: string, body: unknown, now: number, commit: () => void): AiCompetitorCrawls | AiCompetitorCrawl {
  if (method === 'GET') {
    const crawls = s.settings.competitors.map((c) => crawlView(s, c.id, now)).filter((c): c is AiCompetitorCrawl => !!c).map((c) => withCiteFindings(pid, c));
    return { crawls, estimateUsd: CRAWL_USD, model: CLASSIFY_MODEL };
  }
  if (method !== 'POST') throw new AiSearchMockError(405, 'Method not allowed');
  const b = (body ?? {}) as { competitorId?: string; from?: string; to?: string };
  const rival = s.settings.competitors.find((c) => c.id === b.competitorId);
  if (!rival) throw new AiSearchMockError(404, 'Competitor not found');
  const last = crawlView(s, rival.id, now);
  if (last?.status === 'running') throw new AiSearchMockError(409, `${rival.name} is being crawled already`);
  s.crawls = { ...s.crawls, [rival.id]: { id: uuidOf(13, now), at: now, requestedBy: email, from: b.from ?? new Date(now - 30 * DAY).toISOString(), to: b.to ?? new Date(now).toISOString() } };
  commit();
  return crawlView(s, rival.id, now)!;
}

// ---------------------------------------------------------------- the API

function settingsView(s: ProjectState, now: number): AiSearchSettings {
  const { updatedBy, updatedAt, ...input } = s.settings;
  const month = new Date(now).toISOString().slice(0, 7);
  const spent = answers(s.settings, s.runs, now).filter((a) => a.at.startsWith(month)).reduce((x, a) => x + (a.costUsd ?? 0), 0)
    + (s.suggestions ?? []).filter((b) => new Date(b.at).toISOString().startsWith(month)).length * SUGGEST_COST;
  return {
    ...input, classify: input.classify ?? false, installEnabled: aiSearchOn(), available: availableModels(), suggestCompetitors: input.suggestCompetitors ?? true,
    analysisModel: { label: CLASSIFY_MODEL, perAnswerUsd: CLASSIFY_USD, perRunScanUsd: SCAN_USD },
    usage: { month, spentUsd: Math.round(spent * 100) / 100, capUsd: input.projectCapUsd }, suspended: null,
    nextRunAt: aiSearchOn() ? nextRunAt(s.settings, now) : null, updatedBy, updatedAt,
  };
}

const text = (v: unknown, what: string, max: number) => {
  if (typeof v !== 'string') throw new AiSearchMockError(400, `${what} must be text`);
  if (v.trim().length > max) throw new AiSearchMockError(400, `${what} is at most ${max} characters`);
  return v.trim();
};
const country = (v: unknown) => {
  const c = typeof v === 'string' ? v.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(c)) throw new AiSearchMockError(400, `"${String(v)}" isn’t a two-letter country code (ISO 3166), e.g. SE`);
  return c;
};
const domain = (v: unknown) => {
  const raw = typeof v === 'string' ? v.trim() : '';
  let host = '';
  try { host = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase(); } catch { /* below */ }
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) throw new AiSearchMockError(400, `"${raw}" isn’t a domain`);
  return host;
};

function saveSettings(s: ProjectState, b: Partial<AiSearchSettingsInput>, email: string, now: number) {
  const n: Settings = { ...s.settings };
  if (b.brand !== undefined) n.brand = text(b.brand, 'The brand', 100);
  if (b.aliases !== undefined) n.aliases = b.aliases.map((a) => text(a, 'An alias', 100)).filter(Boolean).slice(0, 10);
  if (b.domains !== undefined) n.domains = [...new Set(b.domains.map(domain))];
  if (b.description !== undefined) n.description = text(b.description, 'The description', 4000);
  if (b.classify !== undefined) n.classify = !!b.classify;
  if (b.suggestCompetitors !== undefined) n.suggestCompetitors = !!b.suggestCompetitors;
  if (b.location !== undefined) n.location = b.location ? { country: country(b.location.country), ...(b.location.city?.trim() ? { city: text(b.location.city, 'The city', 100) } : {}) } : null;
  if (b.competitors !== undefined) {
    if (b.competitors.length > 20) throw new AiSearchMockError(400, 'competitors: at most 20');
    n.competitors = b.competitors.map((c, i) => {
      const name = text(c.name, 'A competitor’s name', 100);
      if (!name) throw new AiSearchMockError(400, 'Each competitor needs a name');
      return { id: c.id ?? uuidOf(11, now, i), name, aliases: (c.aliases ?? []).map((a) => text(a, `${name}: an alias`, 100)).filter(Boolean), domains: (c.domains ?? []).map(domain) };
    });
  }
  if (b.providers !== undefined) {
    if (b.providers.length > 6) throw new AiSearchMockError(400, 'providers: at most 6 models');
    n.providers = b.providers;
  }
  if (b.schedule !== undefined) {
    if (!['off', 'daily', 'weekly'].includes(b.schedule)) throw new AiSearchMockError(400, 'schedule must be off, daily or weekly');
    n.schedule = b.schedule;
  }
  if (b.weekday !== undefined) n.weekday = b.weekday;
  if (b.hour !== undefined) n.hour = b.hour;
  if (b.tz !== undefined) n.tz = b.tz;
  if (b.projectCapUsd !== undefined) {
    if (b.projectCapUsd !== null && !(b.projectCapUsd > 0)) throw new AiSearchMockError(400, 'The project cap must be more than $0, or none');
    n.projectCapUsd = b.projectCapUsd;
  }
  if (b.enabled !== undefined) n.enabled = b.enabled;
  if (n.enabled) {
    if (!aiSearchOn()) throw new AiSearchMockError(409, 'AI search is off for this WGO: an admin turns it on');
    if (!n.brand) throw new AiSearchMockError(400, 'Name the brand to look for before turning monitoring on');
    const avail = availableModels();
    if (!n.providers.some((m) => m.enabled && avail.some((a) => a.provider === m.provider && a.models.includes(m.model)))) {
      throw new AiSearchMockError(400, 'Pick at least one model to ask before turning monitoring on');
    }
  }
  s.settings = { ...n, updatedBy: email, updatedAt: new Date(now).toISOString() };
}

function promptInput(b: Partial<AiPromptInput>, p: Partial<AiPrompt>) {
  if (b.text !== undefined) {
    p.text = text(b.text, 'The question', 500);
    if (!p.text) throw new AiSearchMockError(400, 'Write the question');
  }
  if (b.topic !== undefined) p.topic = b.topic ? text(b.topic, 'The topic', 80) || null : null;
  if (b.language !== undefined) p.language = b.language || null;
  if (b.market !== undefined) p.market = b.market ? country(b.market) : null;
  if (b.enabled !== undefined) p.enabled = !!b.enabled;
}

export function aiSearchApi(pid: string, owner: boolean, email: string, method: string, parts: string[], body: unknown, qp: Q, now = Date.now()): unknown {
  const [, , , what, id, action] = parts; // projects, {pid}, ai-search, what, id, action
  const { all, s } = stateOf(pid, now);
  const commit = () => { all[pid] = s; save(all); };
  if (method !== 'GET' && !owner) throw new AiSearchMockError(403, 'Only project owners can do that');

  if (what === 'settings' && !id) {
    if (method === 'PATCH') { saveSettings(s, (body ?? {}) as Partial<AiSearchSettingsInput>, email, now); commit(); }
    return settingsView(s, now);
  }

  if (what === 'prompts') {
    const live = s.prompts.filter((p) => !p.deleted);
    if (!id && method === 'GET') return live.map(({ deleted: _, ...p }) => p);
    if (!id && method === 'POST') {
      if (live.length >= MAX_PROMPTS) throw new AiSearchMockError(400, `At most ${MAX_PROMPTS} questions per project`);
      const at = new Date(now).toISOString();
      const p: AiPrompt = { id: uuidOf(12, now, live.length), text: '', topic: null, language: null, market: null, enabled: true, source: 'manual', rationale: null, createdBy: email, createdAt: at, updatedAt: at };
      promptInput((body ?? {}) as AiPromptInput, p);
      if (!p.text) throw new AiSearchMockError(400, 'Write the question');
      s.prompts.push(p); commit();
      return p;
    }
    const p = live.find((x) => x.id === id);
    if (!p) throw new AiSearchMockError(404, 'Question not found');
    if (method === 'PATCH') { promptInput((body ?? {}) as Partial<AiPromptInput>, p); p.updatedAt = new Date(now).toISOString(); commit(); const { deleted: _, ...out } = p; return out; }
    if (method === 'DELETE') { p.deleted = true; commit(); return { ok: true }; }
  }

  if (what === 'autofill' && !id) return autofillApi(s, method, body, now, commit);
  if (what === 'competitor-suggestions') return competitorSuggestionsApi(s, email, method, id, action, now, commit);
  if (what === 'competitor-crawls' && !id) return competitorCrawlsApi(pid, s, email, method, body, now, commit);
  if (what === 'suggestions') return suggestionsApi(s, email, method, id, action, body, qp, now, commit);
  if (what === 'analyses') return analysesApi(s, email, method, id, body, qp, now, commit);

  if (what === 'runs') {
    const ids = qp('promptIds')?.split(',').filter(Boolean) ?? null;
    if (id === 'estimate' && method === 'GET') return estimate(s, ids);
    if (!id && method === 'GET') return [...s.runs].reverse().slice(0, Number(qp('limit')) || 20).map((r) => { const { executions: _, ...run } = runOf(r, now); return run; });
    if (!id && method === 'POST') {
      if (!aiSearchOn() || !s.settings.enabled) throw new AiSearchMockError(409, 'Monitoring is off for this project: turn it on in Setup');
      if (s.runs.some((r) => LIVE(runOf(r, now).status))) throw new AiSearchMockError(409, 'A run is going already');
      const b = (body ?? {}) as { promptIds?: string[] };
      const { prompts, models } = plan(s, b.promptIds ?? null);
      if (!prompts.length || !models.length) throw new AiSearchMockError(400, prompts.length ? 'No model to ask: pick one in Setup' : 'No question to ask: add one first');
      const run: StoredRun = {
        id: uuidOf(13, now), trigger: 'manual', requestedBy: email, at: now, seed: hash(now) % 100_000, cancelledAt: null,
        prompts: prompts.map((p) => ({ id: p.id, text: p.text, topic: p.topic, language: p.language, market: p.market })), models: models.map(({ provider, model }) => ({ provider, model })),
      };
      s.runs.push(run); commit();
      const { executions: _, ...out } = runOf(run, now);
      return out;
    }
    const run = s.runs.find((r) => r.id === id);
    if (!run) throw new AiSearchMockError(404, 'Run not found');
    if (action === 'cancel' && method === 'POST') {
      if (LIVE(runOf(run, now).status)) { run.cancelledAt = now; commit(); }
      const { executions: _, ...out } = runOf(run, now);
      return out;
    }
    if (!action && method === 'GET') return runOf(run, now);
  }

  if (what === 'opportunities') {
    const view = (): AiOpportunityStatus => {
      const o = s.opportunities;
      return { startedAt: o ? new Date(o.startedAt).toISOString() : null, checkedAt: o && o.checkedAt <= now ? new Date(o.checkedAt).toISOString() : null };
    };
    if (id === 'status' && method === 'GET') return view();
    if (id === 'check' && method === 'POST') {
      if (!aiSearchOn()) throw new AiSearchMockError(409, 'AI search is off for this WGO: an admin turns it on on the AI search admin page');
      const o = s.opportunities;
      if (o && o.checkedAt > now) throw new AiSearchMockError(409, 'The checks are running already');
      if (o && now - o.startedAt < 60_000) throw new AiSearchMockError(429, 'The checks ran less than a minute ago');
      s.opportunities = { startedAt: now, checkedAt: now + 3_000 };
      commit();
      return view();
    }
  }

  if (method === 'GET' && !id && (what === 'responses' || what === 'visibility' || what === 'citations' || what === 'competitors')) {
    const list = answers(s.settings, s.runs, now, classifying(s, now));
    if (what === 'competitors') return competitorReport(s.settings, list, qp, now);
    if (what === 'visibility') return visibility(list, qp, now);
    if (what === 'citations') return citationReport(s.settings, list, qp, now);
    const ids = (qp('ids') ?? '').split(',').filter(Boolean);
    if (ids.length > 20) throw new AiSearchMockError(400, 'ids must be up to 20 answer ids');
    const { rows } = ids.length ? { rows: list.filter((a) => ids.includes(a.id)) } : scoped(list, qp, now);
    const before = qp('before') ? Date.parse(qp('before')!) : Infinity;
    const limit = Math.min(Math.max(Number(qp('limit')) || 20, 1), 100);
    return rows.filter((r) => Date.parse(r.at) < before).sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id)).slice(0, limit);
  }
  throw new AiSearchMockError(404, 'Not found');
}

/**
 * The demo project's AI search findings (mock/siteReview.ts seeds them): the answers they rest on, from the made-up
 * answers, so "Show the answers" opens real ones.
 */
export function aiFindingRefs(pid: string, now = Date.now()): { care: { promptId: string; ids: string[]; n: number; present: number }; cited: string[] } | null {
  if (pid !== 'prj_demo') return null;
  const { s } = stateOf(pid, now);
  const list = answers(s.settings, s.runs, now).filter((a) => a.status === 'ok' && now - Date.parse(a.at) < 30 * DAY).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const care = list.filter((a) => a.topic === 'care');
  const prompt = s.prompts.find((p) => p.topic === 'care');
  return {
    care: { promptId: prompt?.id ?? '', ids: care.filter((a) => !a.facts?.brandMentioned).slice(0, 20).map((a) => a.id), n: care.length, present: care.filter((a) => a.facts?.brandMentioned).length },
    cited: list.filter((a) => a.citations.some((c) => !c.own)).slice(0, 6).map((a) => a.id),
  };
}

// ---------------------------------------------------------------- filling in Setup with AI

const AUTOFILL_MS = 4000;

/** POST/GET …/ai-search/autofill: the demo brand from its site, and the mock's other businesses as competitors. */
function autofillApi(s: ProjectState, method: string, body: unknown, now: number, commit: () => void): AiAutofill | null {
  if (method === 'POST') {
    if (!aiSearchOn()) throw new AiSearchMockError(409, 'AI search is off for this WGO');
    const live = s.autofill && now - s.autofill.at < AUTOFILL_MS;
    if (live) throw new AiSearchMockError(409, 'Filling in is already running');
    const model = availableModels()[0];
    if (!model) throw new AiSearchMockError(409, 'No AI provider can be asked: an admin adds a key, or raises a used-up budget');
    const b = (body ?? {}) as AiAutofillInput;
    const input = { brand: b.brand?.trim() ?? '', domains: b.domains ?? [], competitors: b.competitors ?? [] };
    if (!input.brand && !input.domains.length) input.domains = ['shop.acme.example'];
    s.autofill = { id: crypto.randomUUID(), at: now, input, provider: model.provider, model: model.models[0] };
    commit();
  }
  const a = s.autofill;
  if (!a) return null;
  const done = now - a.at >= AUTOFILL_MS;
  const label = `${a.provider === 'openai' ? 'OpenAI' : a.provider === 'anthropic' ? 'Anthropic' : 'Gemini'} ${a.model}`;
  const known = new Set([a.input.brand, ...a.input.competitors].map((n) => n.toLowerCase()));
  return {
    id: a.id, status: done ? 'done' : 'running', provider: a.provider, model: a.model, label,
    brand: done ? {
      name: a.input.brand || 'Acme Ceramics', aliases: ['Acme'], domains: a.input.domains.length ? a.input.domains : ['shop.acme.example'],
      description: 'Acme Ceramics makes handmade stoneware mugs, bowls and plates in Malmö, Sweden, and sells them online across the EU and through a few design stores.',
    } : null,
    competitors: done ? OTHERS.filter(([n]) => !known.has(n.toLowerCase())).slice(0, 6).map(([name, domain, why]) => ({ name, aliases: [], domains: [domain], why })) : [],
    sources: done ? SOURCES.map((h) => `https://${h}/`) : [],
    error: null, costUsd: done ? 0.031 : null, createdAt: new Date(a.at).toISOString(), finishedAt: done ? new Date(a.at + AUTOFILL_MS).toISOString() : null,
  };
}
