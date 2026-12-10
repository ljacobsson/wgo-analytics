import type { FixSummary, SiteCrawl, SiteCrawlPage, SiteFinding, SiteFindingCategory, SiteReview, SiteReviewSettings, SiteReviewSettingsInput, FixStep } from '../api/contract';
import { SITE_FINDING_CATEGORIES } from '../api/contract';
import { validGlobs } from '../lib/siteGlob';
import { aiFindingRefs } from './aiSearch';
import { mockSite } from './site';

/**
 * Site reviews in mock mode. The demo project's site is the storefront from mock/site.ts; other projects have no
 * public site yet. A crawl plays out over ~9 seconds and a review over ~14 seconds, then both are done.
 */

const KEY = 'wgo-mock-site-review-5';
const rate = (numerator: number, denominator: number) => ({ numerator, denominator, rate: denominator >= 5 ? Math.round((numerator / denominator) * 1e4) / 1e4 : null });
const DAY = 86400e3;
const CRAWL_MS = 9_000;
const REVIEW_MS = 14_000;

export class SiteMockError extends Error { constructor(public status: number, m: string) { super(m); } }

interface State {
  settings: SiteReviewSettingsInput & { updatedBy: string | null; updatedAt: string | null };
  crawl: { c: SiteCrawl; sim: boolean } | null;
  reviews: SiteReview[];
  findings: SiteFinding[];
  finalized: string[]; // review ids whose new findings were added already
}

/** What the route handlers need from the rest of the mock. */
export interface Ctx { enabled: boolean; fixAgent: boolean; runSummary: (id: string) => FixSummary | null }

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const tz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return 'UTC'; } };

// ---------------------------------------------------------------- the demo site

function page(path: string, title: string | null, views: number, status = 200, source: SiteCrawlPage['source'] = 'traffic', wall: Partial<Pick<SiteCrawlPage, 'redirect' | 'signIn'>> = {}): SiteCrawlPage {
  return { path, title, views, status, source, redirect: null, signIn: false, ...wall };
}
const POSTS: Array<[string, string, number]> = [
  ['how-we-cut-bundle-size', 'How we cut our bundle size by 40%', 410],
  ['glaze-chemistry-101', 'Glaze chemistry 101', 360],
  ['spring-sale-recap', 'Spring sale recap', 290],
  ['choosing-your-first-wheel', 'Choosing your first pottery wheel', 255],
  ['kiln-safety-checklist', 'A kiln safety checklist', 210],
  ['behind-the-studio', 'Behind the studio', 190],
  ['shipping-fragile-things', 'Shipping fragile things worldwide', 170],
  ['raku-firing-at-home', 'Raku firing at home', 150],
  ['clay-bodies-compared', 'Clay bodies compared', 128],
  ['our-sustainability-pledge', 'Our sustainability pledge', 96],
  ['care-for-your-mugs', 'How to care for your handmade mugs', 88],
  ['meet-the-makers-2024', 'Meet the makers, 2024', 64],
  ['studio-open-day', 'Studio open day', 41],
  ['holiday-gift-guide', 'Holiday gift guide', 37],
  ['wholesale-faq', 'Wholesale FAQ', 22],
];
const DOCS: Array<[string, string, number]> = [
  ['getting-started', 'Getting started', 240], ['install', 'Install the snippet', 190], ['events', 'Custom events', 120], ['api', 'API reference', 95],
  ['sourcemaps', 'Source maps', 52], ['privacy', 'Privacy and cookies', 40], ['changelog', 'Changelog', 31],
];
const TAGS = ['ceramics', 'glaze', 'kiln', 'gifts', 'news'];
function demoPages(): SiteCrawlPage[] {
  return [
    page('/', 'Acme Shop', 5200), page('/pricing', 'Pricing', 2100), page('/blog', 'Blog', 900), page('/about', 'About us', 640), page('/signup', 'Create an account', 560),
    page('/contact', 'Contact', 380), page('/docs', 'Documentation', 330), page('/login', 'Sign in', 300),
    ...POSTS.map(([s, t, v]) => page(`/blog/${s}`, t, v)),
    ...DOCS.map(([s, t, v]) => page(`/docs/${s}`, t, v)),
    ...TAGS.map((t, i) => page(`/tag/${t}`, `Posts tagged ${t}`, 60 - i * 9, 200, 'link')),
    page('/blog?page=2', 'Blog, page 2', 120, 200, 'link'),
    page('/legacy-landing', null, 12, 404, 'link'),
    // the signed-in app: signed-out visitors (and the crawler) are sent to sign in
    page('/app/orders', 'Sign in', 1800, 200, 'traffic', { redirect: '/login?next=%2Fapp%2Forders' }),
    page('/app/settings', 'Sign in', 420, 200, 'traffic', { redirect: '/login?next=%2Fapp%2Fsettings' }),
    page('/account', 'Sign in', 700, 200, 'traffic', { signIn: true }),
  ].sort((a, b) => b.views - a.views);
}

// ---------------------------------------------------------------- seed

const STEP_TOOLS: Array<[string, string]> = [
  ['get_traffic', 'top pages, last 14 days'], ['render_page', '/ (200, 1.8 s)'], ['render_page', '/pricing (200, 1.2 s)'], ['get_scroll_depth', '/pricing'],
  ['get_frustration', '/pricing: 14 rage clicks'], ['render_page', '/about (200)'], ['check_spelling', '/pricing: 2 problems'], ['check_spelling', '/about: 1 problem'],
  ['render_page', '/blog (200)'], ['read_meta', '/: title "Home"'], ['read_meta', '/pricing: no description'], ['check_links', '/: 1 broken link'], ['check_alt_text', '/: 7 images without alt'],
  ['get_web_vitals', '/: LCP 4.1 s (p75, mobile)'], ['render_page', '/blog/how-we-cut-bundle-size (200)'], ['check_spelling', '/blog/how-we-cut-bundle-size: 1 problem'],
  ['render_page', '/docs/getting-started (200)'], ['check_spelling', '/docs/getting-started: 1 problem'], ['compare_previous', '1 earlier finding no longer applies'], ['submit_review', '6 new, 7 still open, 1 resolved'],
];
const stepsOf = (start: number, n = STEP_TOOLS.length): FixStep[] => STEP_TOOLS.slice(0, n).map(([tool, summary], i) => ({ ts: new Date(start + i * 7000).toISOString(), tool, summary }));

const SUMMARY = `Reviewed 24 pages of shop.acme.example: the most visited ones, leaving out the /tag pages you excluded.

**What stands out**

- The pricing page loses most visitors before the plans table. Only 31% scroll far enough to see it, and the disabled *Compare plans* button collects rage clicks (14 in two weeks).
- The home page has a broken *Spring sale* link (it goes to a 404), seven images without alt text and a 2.4 MB hero image that pushes Largest Contentful Paint to 4.1 s on mobile.
- Four pages have typos. Two of them are on /pricing, the second most visited page.
- The home page title is just "Home", which wastes the most visible line in search results.

**Fixed since the last review**

- The low-contrast *Most popular* label on /pricing is gone.

The blog and the docs are in good shape apart from one typo each.`;

function seed(origin: string | null, pid: string): State {
  const settings: State['settings'] = { schedule: 'weekly', weekday: 1, monthday: 1, hour: 6, tz: tz(), exclude: ['/tag/**'], maxPages: 30, categories: [...SITE_FINDING_CATEGORIES], maxFindings: null, instructions: 'Use British English. The shop is called "Acme Shop", never "ACME".', updatedBy: null, updatedAt: null };
  if (!origin) return { settings, crawl: null, reviews: [], findings: [], finalized: [] };
  const o = origin;
  const rev = (id: string, p: Partial<SiteReview>): SiteReview => ({
    id, status: 'done', trigger: 'manual', requestedBy: 'demo@wgo.dev', origin: o, pages: 0, found: 0, stillOpen: 0, resolved: 0, costUsd: null, createdAt: ago(DAY), finishedAt: ago(DAY - 150_000),
    summary: null, steps: [], error: null, modelId: 'global.anthropic.claude-opus-5-5', inputTokens: 0, outputTokens: 0, startedAt: ago(DAY - 2000), ...p,
  });
  const t3 = Date.now() - 3 * 3600e3;
  const reviews: SiteReview[] = [
    rev('rev_3', { trigger: 'scheduled', requestedBy: null, pages: 24, found: 6, stillOpen: 7, resolved: 1, costUsd: 0.84, createdAt: new Date(t3).toISOString(), startedAt: new Date(t3 + 2000).toISOString(), finishedAt: new Date(t3 + 160_000).toISOString(), summary: SUMMARY, steps: stepsOf(t3 + 3000), inputTokens: 188_000, outputTokens: 7_400 }),
    rev('rev_2', { pages: 22, found: 9, stillOpen: 0, resolved: 0, costUsd: 0.71, createdAt: ago(9 * DAY), startedAt: ago(9 * DAY - 2000), finishedAt: ago(9 * DAY - 140_000), summary: 'Reviewed 22 pages. Nine things to improve, mostly typos and search titles.', steps: stepsOf(Date.now() - 9 * DAY, 14), inputTokens: 160_000, outputTokens: 6_100 }),
    rev('rev_1', { status: 'failed', requestedBy: 'demo@wgo.dev', pages: 0, createdAt: ago(16 * DAY), startedAt: ago(16 * DAY - 2000), finishedAt: ago(16 * DAY - 40_000), error: 'The site returned 503 for every page, so there was nothing to review. Try again when it is back up.', steps: stepsOf(Date.now() - 16 * DAY, 2).map((s, i) => (i ? { ...s, error: true, summary: '/ (503)' } : s)) }),
  ];
  const f = (id: string, category: SiteFindingCategory, severity: SiteFinding['severity'], path: string, title: string, evidence: string, suggestion: string, impact: number, p: Partial<SiteFinding> = {}): SiteFinding => ({
    id, category, severity, path, url: o + path, title, evidence, suggestion, before: null, after: null, impact, source: 'agent', status: 'open', statusBy: null, statusNote: null, statusAt: null,
    refs: null, outcome: null, reviewId: 'rev_3', lastReviewId: 'rev_3', fix: null, createdAt: ago(3 * 3600e3), lastSeenAt: ago(3 * 3600e3), ...p,
  });
  const old = { reviewId: 'rev_2', createdAt: ago(9 * DAY) };
  const pr: FixSummary = { runId: 'demo-sr-1', status: 'pr_opened', prUrl: 'https://github.com/acme/storefront/pull/52', prNumber: 52, prState: 'open' };
  const findings: SiteFinding[] = [
    f('fnd_01', 'broken', 'high', '/', 'The "Spring sale" banner links to a page that returns 404', 'The banner link goes to /legacy-landing, which responds 404 Not Found. 5,200 visitors saw the banner in the last 14 days.', 'Point the banner at the current sale page, or remove it. Search the templates for `/legacy-landing`; it is also linked from the footer.', 5200, { source: 'check', ...old }),
    f('fnd_02', 'seo_geo', 'high', '/', 'The home page title is just "Home"', 'The `<title>` is "Home". Search results and AI answers use it as the headline for the shop.', 'Say what the shop sells and where it is: a title of about 50 to 60 characters.', 5200, {
      source: 'check', before: 'Home', after: 'Acme Shop: handmade ceramics, shipped worldwide', ...old }),
    f('fnd_03', 'performance', 'medium', '/', 'The hero image is a 2.4 MB PNG and slows the first screen', 'Largest Contentful Paint is 4.1 s at p75 on mobile (good is under 2.5 s). The LCP element is `img.hero`, a 2.4 MB PNG shown at 800 px wide.', 'Serve the hero as AVIF or WebP at 800 px (about 90 KB), add `fetchpriority="high"` and explicit width and height.', 5200),
    f('fnd_04', 'accessibility', 'medium', '/', '7 images have no alt text', 'The hero and the six product tiles have no `alt` attribute, so screen readers read out the file names.', 'Describe what each image shows in a few words, e.g. alt="Speckled stoneware mug on a wooden shelf". Use an empty alt only for decoration.', 5200, { source: 'check', ...old }),
    f('fnd_05', 'conversion', 'high', '/pricing', 'Most visitors never reach the plans table, and the Compare plans button looks clickable but is not', 'Only 31% of visitors scroll far enough to see the plans table. The grey "Compare plans" button got 14 rage clicks from 9 sessions in 14 days and does nothing.', 'Move the plans table above the long feature list, and either make "Compare plans" scroll to the table or remove it.', 2100),
    f('fnd_06', 'language', 'medium', '/pricing', 'Two typos in the plans table and trial banner', 'The table says "Unlimted projects" and the banner says "14-day trail".', 'Fix both words.', 2100, {
      source: 'agent', before: 'Unlimted projects, 14-day trail', after: 'Unlimited projects, 14-day trial', ...old, fix: pr }),
    f('fnd_07', 'seo_geo', 'medium', '/pricing', 'The page has no meta description', 'There is no `<meta name="description">`, so search engines pick a random sentence from the page.', 'Write 140 to 160 characters that name the plans and the free trial.', 2100, {
      source: 'agent', after: 'Simple pricing for Acme Shop: start with a free 14-day trial, then pick Studio or Workshop. Cancel any time.', ...old }),
    f('fnd_08', 'language', 'low', '/about', 'Grammar slip in the first paragraph', 'The first paragraph reads "proud to of served over 4,000 teams".', 'Replace "to of served" with "to have served".', 640, {
      source: 'agent', before: 'we\'re proud to of served over 4,000 teams', after: 'we\'re proud to have served over 4,000 teams', ...old, fix: pr }),
    f('fnd_09', 'seo_geo', 'medium', '/blog', 'Blog posts have no structured data, so AI answers can not cite author or date', 'None of the 15 posts has `Article` JSON-LD, and 3 posts show no publish date at all.', 'Add `Article` structured data (headline, datePublished, author) to the post template and show the date under the title.', 900, {
      ...old, status: 'done', statusNote: 'Its pull request was merged', statusAt: ago(5 * 3600e3),
      fix: { runId: 'demo-sr-0', status: 'pr_opened', prUrl: 'https://github.com/acme/storefront/pull/49', prNumber: 49, prState: 'merged' },
      outcome: { runId: 'demo-sr-0', prNumber: 49, prUrl: 'https://github.com/acme/storefront/pull/49', mergedAt: ago(5 * 3600e3), deployedAt: null, release: null, basis: null } }),
    f('fnd_10', 'language', 'low', '/blog/how-we-cut-bundle-size', 'Their / there in the second paragraph', 'The post says "Their are three things that made the difference".', 'Replace "Their" with "There".', 410, {
      source: 'agent', before: 'Their are three things that made the difference.', after: 'There are three things that made the difference.' }),
    f('fnd_11', 'language', 'low', '/docs/getting-started', 'Spelling mistake in the introduction', 'The introduction says "Recieve events in real time".', 'Fix the spelling.', 240, { source: 'agent', before: 'Recieve events in real time', after: 'Receive events in real time' }),
    f('fnd_12', 'content', 'low', '/about', 'The page has no names or photos of the team', 'The page is 180 words and mentions "our team" 6 times without naming anyone.', 'Add a short line and photo for each of the makers.', 640, { status: 'dismissed', statusBy: 'demo@wgo.dev', statusNote: 'We keep it short on purpose.', statusAt: ago(2 * DAY), ...old }),
    f('fnd_13', 'conversion', 'high', '/signup', 'The form asks for a phone number, and most visitors who reach that field leave', 'Of 560 visitors, 62% who started the form left at the phone field (scroll depth and recordings agree).', 'Make the phone number optional or remove it.', 560, { status: 'done', statusBy: 'demo@wgo.dev', statusNote: 'Removed the field in a1b2c3d.', statusAt: ago(5 * DAY), ...old }),
    f('fnd_14', 'accessibility', 'low', '/pricing', 'The "Most popular" label has low contrast', 'White text on light orange (contrast 2.3:1, AA needs 4.5:1).', 'Use the darker orange from the brand palette for the label background.', 2100, { source: 'agent', status: 'resolved', statusAt: ago(3 * 3600e3), ...old }),
    f('fnd_15', 'content', 'medium', '/blog', 'The blog index has no way to find posts by topic', 'The /tag pages get traffic but the index does not link to them, and 40% of visitors leave the index without opening a post.', 'Show the tags above the list and link each post card to its tags.', 900),
    f('fnd_16', 'ai_visibility', 'high', '/pricing', 'AI answers about mug care send people to Clayworks Studio, and /pricing never mentions care',
      'Clayworks Studio is in 38 of 54 answers about “care” (70%), Acme Ceramics in 15 (28%). The 12 visits ChatGPT sent to /pricing in 14 days bounced 9 times; 2 converted. LCP on /pricing is 4.1 s on phones.',
      'Add a short “Dishwasher and microwave safe?” section to /pricing with what the glaze allows (from your care sheet), link it to a full care page, and serve a smaller hero image so the page loads faster on phones.', 2100),
    ...aiFindings(pid, f),
  ];
  return { settings, crawl: { c: { id: 'crawl_seed', status: 'done', origin: o, pages: demoPages(), error: null, createdAt: ago(12 * 60e3), finishedAt: ago(12 * 60e3 - CRAWL_MS), expiresAt: new Date(Date.now() - 12 * 60e3 + 3 * 3600e3).toISOString() }, sim: false }, reviews, findings, finalized: ['rev_3', 'rev_2'] };
}

type MakeFinding = (id: string, category: SiteFindingCategory, severity: SiteFinding['severity'], path: string, title: string, evidence: string, suggestion: string, impact: number, p?: Partial<SiteFinding>) => SiteFinding;

/** AI search's opportunity checks (lib/aiSearch/opportunityChecks.ts) for the demo project, resting on its made-up answers. */
function aiFindings(pid: string, f: MakeFinding): SiteFinding[] {
  const refs = aiFindingRefs(pid);
  if (!refs) return [];
  const { care } = refs;
  const rival = Math.max(Math.round(care.n * 0.7), 1);
  const pctOf = (n: number, d: number) => `${Math.round((n / Math.max(d, 1)) * 100)}%`;
  const run = { source: 'ai_search' as const, reviewId: 'airun_1', lastReviewId: 'airun_1', createdAt: ago(2 * DAY), lastSeenAt: ago(5 * 3600e3) };
  return [
    f('fnd_ai_1', 'ai_visibility', 'high', '/', 'AI answers about “care” name Clayworks Studio, not Acme Ceramics',
      `In the last 30 days, Acme Ceramics was in ${care.present} of ${care.n} answers about “care” (${pctOf(care.present, care.n)}); Clayworks Studio was mentioned or cited in ${rival} (${pctOf(rival, care.n)}), Kiln & Co in ${Math.round(care.n * 0.3)}.\nModels: gpt-5-mini, gpt-4.1-mini.\nQuestion: “Are handmade ceramic mugs dishwasher safe?”.`,
      'Give assistants a page of your own to cite about “care”: one that answers these questions directly, with facts they can quote (what Acme Ceramics offers, for whom, prices, how it compares), clear headings and structured data, linked from the main pages. The Citations view shows which pages the answers rely on now.',
      care.n, { ...run, refs: { responses: care.ids, prompts: [care.promptId], metrics: { answers: care.n, brandAnswers: care.present, competitorAnswers: rival } } }),
    f('fnd_ai_2', 'ai_visibility', 'medium', '/', 'Answers cite competitors’ comparison pages; the site has none',
      'In the last 30 days, 9 answers cited competitors’ comparison pages:\n- clayworks.example/compare/stoneware-vs-porcelain (Clayworks Studio, 6 answers)\n- kilnandco.example/blog/kiln-and-co-vs-acme (Kiln & Co, 3 answers)\nNone of the site’s pages WGO knows of (the most viewed, the sitemap’s and those the answers cite) looks like one.',
      'Publish a fair comparison of Acme Ceramics with the alternatives people ask about (for example Acme Ceramics vs Clayworks Studio), with facts that can be checked, and link it from the product and pricing pages. Don’t make claims about competitors that you can’t back up.',
      9, { ...run, refs: { responses: refs.cited, prompts: [], metrics: { answers: 9, pages: 2 } } }),
    f('fnd_ai_3', 'ai_visibility', 'high', '/robots.txt', 'robots.txt keeps OAI-SearchBot, PerplexityBot off the site',
      'These crawlers fetch pages so the assistants can answer from them and cite them:\n- OAI-SearchBot (ChatGPT search): the whole site\n- PerplexityBot (Perplexity search): the whole site',
      'Let these crawlers in (robots.txt: their own User-agent group with Allow: /, or take them out of the rule that blocks them), unless keeping them out is intended. They aren’t the training crawlers (GPTBot, ClaudeBot): those can stay blocked.',
      2, {
        ...run, status: 'done', statusNote: 'Its pull request was merged', statusAt: ago(31 * DAY), refs: { responses: [], prompts: [], metrics: { crawlers: 2, wholeSite: 2 } },
        fix: { runId: 'demo-ai-1', status: 'pr_opened', prUrl: 'https://github.com/acme/storefront/pull/57', prNumber: 57, prState: 'merged' },
        outcome: {
          runId: 'demo-ai-1', prNumber: 57, prUrl: 'https://github.com/acme/storefront/pull/57', mergedAt: ago(31 * DAY), deployedAt: ago(30 * DAY), release: '2026.11.04-1', basis: 'release',
          measurement: {
            measuredAt: ago(2 * 3600e3), final: true, days: 28, before: { from: ago(58 * DAY), to: ago(30 * DAY) }, after: { from: ago(30 * DAY), to: ago(2 * DAY) },
            metric: 'sourced', scope: 'all', target: { questions: 12, before: rate(41, 268), after: rate(83, 274) }, control: null, verdict: 'improved', z: 4.12,
            confounders: {
              modelChanges: [{ at: ago(19 * DAY), kind: 'version', provider: 'openai', model: 'gpt-5-mini', from: '2026-08-07', to: '2026-11-12' }],
              questionEdits: { added: 1, removed: 0, edited: 0, target: 0 },
            },
            visits: {
              goal: { id: 'g_signup', name: 'Signed up' }, page: null,
              before: { days: 14, sessions: 96, conversions: 4, pageSessions: null, pageConversions: null, allSessions: 15_120 },
              after: { days: 14, sessions: 171, conversions: 9, pageSessions: null, pageConversions: null, allSessions: 15_480 },
            },
          },
        },
      }),
    f('fnd_ai_4', 'ai_visibility', 'medium', '/pricing', '/pricing converts, but AI answers never cite it',
      '46 visits that started on /pricing in the last 14 days converted (any goal), of 610. Of 312 answers in the last 30 days, 118 cited the site’s pages, none this one.',
      'Make the page easy to cite for the questions it answers: say what it offers in its opening text, add facts and prices that can be quoted, structured data, and links to it from the site’s pages that answers do cite (the Citations view lists them).',
      46, { ...run, refs: { responses: [], prompts: [], metrics: { conversions: 46, sessions: 610, answers: 312, citingOwn: 118 } } }),
    f('fnd_ai_5', 'ai_visibility', 'medium', '/blog', '/blog shows next to no text without JavaScript',
      'Fetched without running JavaScript, as the assistants’ crawlers read it, /blog has 4 words of text; the rest is drawn by scripts.',
      'Render the page’s main content on the server (server-side rendering or static generation), so crawlers that don’t run JavaScript can read and cite it.',
      1, {
        ...run, status: 'resolved', statusNote: 'Not found by a later AI search check', statusAt: ago(5 * 3600e3), refs: { responses: [], prompts: [], metrics: { words: 4 } },
        fix: { runId: 'demo-ai-2', status: 'pr_opened', prUrl: 'https://github.com/acme/storefront/pull/61', prNumber: 61, prState: 'merged' },
        outcome: {
          runId: 'demo-ai-2', prNumber: 61, prUrl: 'https://github.com/acme/storefront/pull/61', mergedAt: ago(7 * DAY), deployedAt: ago(6 * DAY + 3 * 3600e3), release: '2026.11.28-2', basis: 'release',
          measurement: {
            measuredAt: ago(5 * 3600e3), final: false, days: 6, before: { from: ago(12 * DAY), to: ago(6 * DAY) }, after: { from: ago(6 * DAY), to: ago(0) },
            metric: 'page', scope: 'all', target: { questions: 12, before: rate(0, 58), after: rate(2, 61) }, control: null, verdict: 'too_early', z: null,
            confounders: { modelChanges: [], questionEdits: { added: 0, removed: 0, edited: 0, target: 0 } }, visits: null,
          },
        },
      }),
  ];
}

const load = (pid: string): State => {
  try {
    const s = JSON.parse(localStorage.getItem(`${KEY}:${pid}`) ?? '') as State;
    if (s && Array.isArray(s.findings)) return s;
  } catch { /* fall through */ }
  const s = seed(mockSite(pid).origin, pid);
  save(pid, s);
  return s;
};
const save = (pid: string, s: State) => localStorage.setItem(`${KEY}:${pid}`, JSON.stringify(s));

// ---------------------------------------------------------------- how crawls and reviews progress

function crawlView(c: SiteCrawl, sim: boolean, now = Date.now()): SiteCrawl {
  if (!sim || c.status === 'done' || c.status === 'failed') return c;
  const t = now - Date.parse(c.createdAt);
  const all = demoPages();
  if (t < 1000) return { ...c, status: 'queued', pages: [] };
  if (t < CRAWL_MS) return { ...c, status: 'running', pages: all.slice(0, Math.floor(((t - 1000) / (CRAWL_MS - 1000)) * all.length)) };
  return { ...c, status: 'done', pages: all, finishedAt: new Date(Date.parse(c.createdAt) + CRAWL_MS).toISOString() };
}

/** Moves a live review along, and when it finishes adds what it found. */
function advance(st: State, now = Date.now()): boolean {
  let changed = false;
  for (const r of st.reviews) {
    if (r.status !== 'queued' && r.status !== 'running') continue;
    const t = now - Date.parse(r.createdAt);
    if (t < 2000) continue;
    if (t < REVIEW_MS) {
      const n = Math.floor((t / REVIEW_MS) * STEP_TOOLS.length);
      Object.assign(r, { status: 'running', startedAt: new Date(Date.parse(r.createdAt) + 2000).toISOString(), steps: stepsOf(Date.parse(r.createdAt) + 2000, n), pages: Math.round((t / REVIEW_MS) * 24), inputTokens: Math.round(t * 12), outputTokens: Math.round(t * 0.5) });
      changed = true;
      continue;
    }
    const finishedAt = new Date(Date.parse(r.createdAt) + REVIEW_MS).toISOString();
    const reviewed = st.findings.filter((f) => f.status === 'open' && f.source !== 'ai_search');
    const stillOpen = reviewed.length;
    for (const f of reviewed) f.lastReviewId = r.id;
    const fresh: SiteFinding[] = st.finalized.includes(r.id) ? [] : [
      { id: `fnd_${r.id}_a`, category: 'content', severity: 'low', path: '/docs', url: r.origin + '/docs', title: 'The docs index has no search', evidence: '40% of visitors to /docs leave without opening a page.', suggestion: 'Add a search box at the top of the docs index.', before: null, after: null, impact: 330, source: 'agent', refs: null, outcome: null, status: 'open', statusBy: null, statusNote: null, statusAt: null, reviewId: r.id, lastReviewId: r.id, fix: null, createdAt: finishedAt, lastSeenAt: finishedAt },
      { id: `fnd_${r.id}_b`, category: 'language', severity: 'low', path: '/contact', url: r.origin + '/contact', title: 'Missing apostrophe', evidence: 'The page says "Were happy to help".', suggestion: 'Use "We\'re".', before: 'Were happy to help', after: 'We\'re happy to help', impact: 380, source: 'agent', refs: null, outcome: null, status: 'open', statusBy: null, statusNote: null, statusAt: null, reviewId: r.id, lastReviewId: r.id, fix: null, createdAt: finishedAt, lastSeenAt: finishedAt },
    ];
    fresh.splice(st.settings.maxFindings ?? fresh.length); // the review's limit
    st.findings.push(...fresh);
    st.finalized.push(r.id);
    Object.assign(r, {
      status: 'done', finishedAt, pages: 24, found: fresh.length, stillOpen, resolved: 0, costUsd: 0.79, inputTokens: 171_000, outputTokens: 6_800, steps: stepsOf(Date.parse(r.createdAt) + 2000),
      summary: `Reviewed 24 pages. ${fresh.length} new findings, ${stillOpen} earlier ones still open.`,
    });
    changed = true;
  }
  return changed;
}

// ---------------------------------------------------------------- helpers for the GitHub Agent mock

const LABEL: Record<SiteFindingCategory, string> = { language: 'language', seo_geo: 'search and AI-answer', content: 'content', conversion: 'conversion', accessibility: 'accessibility', performance: 'performance', broken: 'broken page', ai_visibility: 'AI visibility' };
/** "Site review: 3 language fixes" */
export function siteRunMessage(fs: SiteFinding[]): string {
  const cats = new Set(fs.map((f) => f.category));
  if (fs.every((f) => f.category === 'ai_visibility')) return fs.length === 1 ? `AI search: ${fs[0].title}` : `AI search: ${fs.length} AI visibility fixes`;
  return cats.size === 1 ? `Site review: ${fs.length} ${LABEL[fs[0].category]} fix${fs.length === 1 ? '' : 'es'}` : `Site review: ${fs.length} fixes`;
}
/** The open findings a GitHub Agent run would fix (throws like the API when they're not all open). */
export function openFindings(pid: string, ids: unknown): SiteFinding[] {
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 || ids.some((x) => typeof x !== 'string')) throw new SiteMockError(400, 'findingIds must be 1-20 finding ids');
  const st = load(pid);
  const fs = (ids as string[]).map((id) => st.findings.find((f) => f.id === id));
  if (fs.some((f) => !f)) throw new SiteMockError(404, 'Finding not found');
  const bad = (fs as SiteFinding[]).find((f) => f.status !== 'open');
  if (bad) throw new SiteMockError(409, `"${bad.title}" is not open any more`);
  const busy = (fs as SiteFinding[]).find((f) => f.fix && (f.fix.status === 'queued' || f.fix.status === 'running' || f.fix.prState === 'open'));
  if (busy) throw new SiteMockError(409, `"${busy.title}" already has a GitHub Agent run`);
  return fs as SiteFinding[];
}
export function linkFix(pid: string, ids: string[], fix: FixSummary): void {
  const st = load(pid);
  for (const f of st.findings) if (ids.includes(f.id)) f.fix = fix;
  save(pid, st);
}
/** The findings with these ids (any status), with their runs' current state. */
export function findingsById(pid: string, ids: string[], runSummary: Ctx['runSummary']): SiteFinding[] {
  return load(pid).findings.filter((f) => ids.includes(f.id)).map((f) => withFix(f, { enabled: true, fixAgent: true, runSummary }));
}
/** A finding made elsewhere (a reason why answers cite a competitor); one with its id already there is kept. */
export function addFinding(pid: string, f: SiteFinding): void {
  const st = load(pid);
  if (st.findings.some((x) => x.id === f.id)) return;
  st.findings.unshift(f);
  save(pid, st);
}
/** This month's reviews and what they cost, across projects. */
export function usage(pids: string[]): { reviews: number; costUsd: number } {
  const since = new Date(); since.setUTCDate(1); since.setUTCHours(0, 0, 0, 0);
  const rs = pids.flatMap((p) => load(p).reviews).filter((r) => Date.parse(r.createdAt) >= since.getTime());
  return { reviews: rs.length, costUsd: Math.round(rs.reduce((a, r) => a + (r.costUsd ?? 0), 0) * 100) / 100 };
}

// ---------------------------------------------------------------- routes

const SEV = { high: 0, medium: 1, low: 2 };

function nextRun(s: State['settings']): string | null {
  if (s.schedule === 'off') return null;
  const d = new Date();
  d.setHours(s.hour, 0, 0, 0);
  for (let i = 0; i < 62; i++) {
    const ok = s.schedule === 'daily' ? true : s.schedule === 'weekly' ? d.getDay() === s.weekday : d.getDate() === s.monthday;
    if (ok && d.getTime() > Date.now()) return d.toISOString();
    d.setDate(d.getDate() + 1);
  }
  return null;
}

function settingsOf(pid: string, st: State, ctx: Ctx): SiteReviewSettings {
  const { updatedBy, updatedAt, ...s } = st.settings;
  return { ...s, origin: mockSite(pid).origin, enabled: ctx.enabled, model: { provider: 'bedrock', modelId: 'global.anthropic.claude-opus-5-5', label: 'Claude Opus 5.5 on Amazon Bedrock' }, fixAgent: ctx.fixAgent, nextRunAt: nextRun(st.settings), updatedBy, updatedAt };
}

const summaryOf = (r: SiteReview) => { const { summary: _s, steps: _t, error: _e, modelId: _m, inputTokens: _i, outputTokens: _o, startedAt: _a, ...rest } = r; return rest; };

/** parts: [api, projects, pid, 'site-review', what, id, action] */
export function siteReviewApi(pid: string, owner: boolean, email: string, method: string, parts: string[], body: unknown, qp: (k: string) => string | undefined, ctx: Ctx): unknown {
  const st = load(pid);
  if (advance(st)) save(pid, st);
  const [, , , what, id, action] = parts; // projects, {pid}, site-review, …
  const origin = mockSite(pid).origin;
  const needOn = () => {
    if (!ctx.enabled) throw new SiteMockError(409, 'Site reviews are off. An admin turns them on on the GitHub Agent page.');
    if (!origin) throw new SiteMockError(409, 'WGO hasn’t found a public website for this project yet. It picks the address with the most pageviews each day.');
  };

  if (what === 'settings') {
    if (method === 'GET') return settingsOf(pid, st, ctx);
    if (!owner) throw new SiteMockError(403, 'Only project owners can do that');
    const b = (body ?? {}) as Partial<SiteReviewSettingsInput>;
    const n = { ...st.settings };
    if (b.schedule !== undefined) { if (!['off', 'daily', 'weekly', 'monthly'].includes(b.schedule)) throw new SiteMockError(400, 'schedule must be off, daily, weekly or monthly'); n.schedule = b.schedule; }
    if (b.maxFindings !== undefined) {
      if (b.maxFindings !== null && (!Number.isInteger(b.maxFindings) || b.maxFindings < 1 || b.maxFindings > 100)) throw new SiteMockError(400, 'maxFindings must be a whole number from 1 to 100');
      n.maxFindings = b.maxFindings;
    }
    for (const [k, lo, hi] of [['weekday', 0, 6], ['monthday', 1, 28], ['hour', 0, 23], ['maxPages', 5, 100]] as const) {
      const v = b[k];
      if (v === undefined) continue;
      if (!Number.isInteger(v) || v < lo || v > hi) throw new SiteMockError(400, `${k} must be a whole number from ${lo} to ${hi}`);
      n[k] = v;
    }
    if (b.tz !== undefined) n.tz = String(b.tz);
    if (b.exclude !== undefined) { try { n.exclude = validGlobs(b.exclude); } catch (e) { throw new SiteMockError(400, (e as Error).message); } }
    if (b.categories !== undefined) {
      if (!Array.isArray(b.categories) || !b.categories.length || b.categories.some((c) => !SITE_FINDING_CATEGORIES.includes(c))) throw new SiteMockError(400, 'Pick at least one category');
      n.categories = b.categories;
    }
    if (b.instructions !== undefined) {
      if (b.instructions && b.instructions.length > 4000) throw new SiteMockError(400, 'Instructions are at most 4000 characters');
      n.instructions = b.instructions?.trim() || null;
    }
    st.settings = { ...n, updatedBy: email, updatedAt: new Date().toISOString() };
    save(pid, st);
    return settingsOf(pid, st, ctx);
  }

  if (what === 'crawl') {
    const cur = st.crawl && Date.parse(st.crawl.c.expiresAt) > Date.now() ? crawlView(st.crawl.c, st.crawl.sim) : null;
    if (method === 'GET') return cur;
    needOn();
    if (cur && cur.status !== 'failed' && !(body as { force?: boolean } | null)?.force) return cur;
    const now = Date.now();
    const c: SiteCrawl = { id: `crawl_${now}`, status: 'queued', origin: origin!, pages: [], error: null, createdAt: new Date(now).toISOString(), finishedAt: null, expiresAt: new Date(now + 3 * 3600e3).toISOString() };
    st.crawl = { c, sim: true };
    save(pid, st);
    return c;
  }

  if (what === 'reviews') {
    if (!id && method === 'GET') return st.reviews.slice(0, Number(qp('limit') ?? 20)).map(summaryOf);
    if (!id && method === 'POST') {
      needOn();
      if (st.reviews.some((r) => r.status === 'queued' || r.status === 'running')) throw new SiteMockError(409, 'A review of this site is already running');
      const r: SiteReview = {
        id: `rev_${Date.now()}`, status: 'queued', trigger: 'manual', requestedBy: email, origin: origin!, pages: 0, found: 0, stillOpen: 0, resolved: 0, costUsd: null, createdAt: new Date().toISOString(), finishedAt: null,
        summary: null, steps: [], error: null, modelId: 'global.anthropic.claude-opus-5-5', inputTokens: 0, outputTokens: 0, startedAt: null,
      };
      st.reviews.unshift(r);
      save(pid, st);
      return r;
    }
    const r = st.reviews.find((x) => x.id === id);
    if (!r) throw new SiteMockError(404, 'Review not found');
    if (action === 'cancel' && method === 'POST') {
      if (r.status === 'queued' || r.status === 'running') Object.assign(r, { status: 'cancelled', finishedAt: new Date().toISOString() });
      save(pid, st);
    }
    return r;
  }

  if (what === 'findings') {
    if (method === 'PATCH') {
      const b = (body ?? {}) as { ids?: string[]; status?: string; note?: string };
      if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 100) throw new SiteMockError(400, 'ids must be 1-100 finding ids');
      if (!['open', 'dismissed', 'done'].includes(b.status ?? '')) throw new SiteMockError(400, 'status must be open, dismissed or done');
      if (b.note && b.note.length > 500) throw new SiteMockError(400, 'The note is at most 500 characters');
      const hit = st.findings.filter((f) => b.ids!.includes(f.id));
      if (hit.length !== new Set(b.ids).size) throw new SiteMockError(404, 'Finding not found');
      const at = new Date().toISOString();
      for (const f of hit) {
        if (b.status === 'open') Object.assign(f, { status: 'open', statusBy: null, statusNote: null, statusAt: null });
        else Object.assign(f, { status: b.status, statusBy: email, statusNote: b.note?.trim() || null, statusAt: at });
      }
      save(pid, st);
      return hit.map((f) => withFix(f, ctx));
    }
    const status = qp('status') ?? 'open';
    const cats = (qp('category') ?? '').split(',').filter(Boolean);
    const ids = (qp('ids') ?? '').split(',').filter(Boolean);
    const rid = qp('reviewId');
    return st.findings
      .filter((f) => (status === 'all' || f.status === status) && (!cats.length || cats.includes(f.category)) && (!ids.length || ids.includes(f.id)) && (!rid || f.reviewId === rid || f.lastReviewId === rid))
      .sort((a, b) => SEV[a.severity] - SEV[b.severity] || b.impact - a.impact)
      .map((f) => withFix(f, ctx));
  }
  throw new SiteMockError(405, 'Method not allowed');
}

const withFix = (f: SiteFinding, ctx: Ctx): SiteFinding => (f.fix ? { ...f, fix: ctx.runSummary(f.fix.runId) ?? f.fix } : f);

