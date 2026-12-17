import { ImageBlock, tool } from '@strands-agents/sdk';
import { z } from 'zod';
import { SITE_FINDING_CATEGORIES, type SiteFindingCategory } from '../../contract';
import type { AiSearchDeps } from './aiSearch';
import type { FindingDraft } from './checks';
import type { CrawlSnapshot, PageSnapshot } from './crawl';
import { pagePath } from './crawl';
import type { PageTraffic } from './traffic';
import { adsLines, bare, landedLine, queryLine, searchLine, type AdsContext, type GoogleVisitors, type SearchContext, type SearchQuery } from './google';

/**
 * The review agent's tools. Everything reads what the crawl already stored and WGO's own data: there is no network,
 * browser or MCP access, so whatever a page says can't make the agent fetch anything.
 */

export interface ReviewToolDeps {
  snap: CrawlSnapshot;
  traffic: Map<string, PageTraffic>;
  categories: SiteFindingCategory[];
  image: (key: string) => Promise<Uint8Array | null>;
  detail: (path: string) => Promise<unknown>;
  goals: (() => Promise<unknown | null>) | null; // null: the project has no goals
  /** The finding's id; null: dismissed earlier, dropped; false: it would be new but the review's limit is reached. */
  report: (d: FindingDraft, previousId: string | null) => Promise<string | null | false>;
  resolve: (id: string, reason: string) => Promise<boolean>;
  finish: (summary: string) => void;
  google?: GoogleDeps; // absent: neither Search Console nor Google Ads is connected
  ai?: AiSearchDeps; // absent: the category ai_visibility is off
  experiments?: () => Promise<string>; // absent: the project has no A/B tests (./experiments.ts)
}

/** Google's side of the site (./google.ts), when the project connected Search Console or Google Ads. */
export interface GoogleDeps {
  search: SearchContext | null;
  pageQueries: (path: string) => Promise<SearchQuery[]>;
  siteQueries: () => Promise<SearchQuery[]>;
  ads: AdsContext | null;
  visitors: GoogleVisitors | null; // what visitors from Google did (null: it couldn't be counted)
}

const TEXT_MAX = 14_000;

const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : '–');

export function trafficLine(t: PageTraffic | undefined): string {
  if (!t || !t.views) return 'no pageviews in the last 14 days';
  const v = t.vitals.samples >= 10 ? `; p75 LCP ${t.vitals.lcp === null ? '–' : `${Math.round(t.vitals.lcp)} ms`}, INP ${t.vitals.inp === null ? '–' : `${Math.round(t.vitals.inp)} ms`}, CLS ${t.vitals.cls ?? '–'} (${t.vitals.samples} visits)` : '';
  return `${t.views} pageviews, ${t.sessions} sessions in 14 days; ${pct(t.entries, t.views)} entries, ${pct(t.exits, t.views)} exits, ${pct(t.bounces, t.sessions)} bounces, ${pct(t.mobile, t.views)} on phones; ${t.errors} JS errors, ${t.httpErrors} failed requests, ${t.rageClicks} rage clicks, ${t.deadClicks} dead clicks${v}`;
}

export function pageText(p: PageSnapshot, t: PageTraffic | undefined): string {
  if (p.signIn) return `${p.url}\nShows a sign-in form instead of its content: WGO reviews what signed-out visitors see, so there is nothing to review here. Traffic: ${trafficLine(t)}`;
  if (p.finalPath) return `${p.url}\nRedirects to ${p.finalPath} (signed-out visitors don't see this page). Review ${p.finalPath} instead, if it was crawled.`;
  if (!p.data) return `${p.url}\nStatus ${p.status}${p.error ? ` (${p.error})` : ''}${p.finalPath ? `, redirects to ${p.finalPath}` : ''}. Nothing to read.`;
  const d = p.data;
  const fold = d.viewportHeight || 800;
  const internal = d.links.filter((l) => pagePath(l.href, p.url) !== null).length;
  return [
    `${p.url} (status ${p.status}, loaded in ${p.loadMs} ms, ${d.totalKb} KB)`,
    `Traffic: ${trafficLine(t)}`,
    `Title: ${d.title ?? '(none)'}`,
    `Meta description: ${d.description ?? '(none)'}`,
    `Canonical: ${d.canonical ?? '(none)'}; robots: ${d.robots ?? '(none)'}; lang: ${d.lang ?? '(none)'}`,
    Object.keys(d.og).length ? `Social tags: ${Object.entries(d.og).map(([k, v]) => `${k}="${v}"`).join('; ')}` : 'Social tags: (none)',
    `Structured data: ${d.jsonLd.join(', ') || '(none)'}`,
    `Headings:\n${d.headings.map((h) => `${'  '.repeat(h.level - 1)}H${h.level} ${h.text}`).join('\n') || '(none)'}`,
    `Buttons and calls to action (px from the top; the first screen ends at ${fold} px, the page is ${d.pageHeight} px):\n${d.ctas.map((c) => `- "${c.text}" at ${c.top} px${c.top > fold ? '' : ' (first screen)'}`).join('\n') || '(none)'}`,
    `Links: ${internal} internal, ${d.links.length - internal} external. Images: ${d.images.length}, ${d.images.filter((i) => i.alt === null && i.visible).length} without alt; alt texts: ${d.images.filter((i) => i.alt).slice(0, 15).map((i) => `"${i.alt}"`).join(', ') || '(none)'}`,
    d.unlabeled.length ? `Form fields without labels: ${d.unlabeled.join('; ')}` : '',
    p.consoleErrors.length ? `Console errors while loading: ${p.consoleErrors.slice(0, 5).join(' | ')}` : '',
    p.screenshots.desktop ? 'Screenshots: desktop and mobile (get_screenshot)' : '',
    `Visible text (${d.words} words):`,
    `<site_content>\n${d.text.slice(0, TEXT_MAX)}${d.text.length > TEXT_MAX ? '\n… (cut)' : ''}\n</site_content>`,
  ].filter(Boolean).join('\n');
}

/** What Google says about one page, and what the visitors it sent did there; '' without Google connected. */
export async function googleText(path: string, g: GoogleDeps | undefined): Promise<string> {
  if (!g) return '';
  const key = bare(path);
  const out: string[] = [];
  if (g.search) {
    const queries = await g.pageQueries(path);
    out.push(`Google Search (Search Console, ${g.search.from} to ${g.search.to}): ${searchLine(g.search.pages.get(key))}`);
    if (g.visitors) out.push(`Visitors from Google Search landing here (WGO, 14 days): ${landedLine(g.visitors.search.get(key))}`);
    if (queries.length) out.push(`Queries it shows up for, most impressions first:\n${queries.map((x) => `- ${queryLine(x)}`).join('\n')}`);
  }
  if (g.ads) {
    const l = g.ads.landings.get(key);
    out.push(l
      ? `Google Ads (${g.ads.from} to ${g.ads.to}):\n${adsLines(l, g.ads.currency).map((x) => `- ${x}`).join('\n')}`
      : `Google Ads (${g.ads.from} to ${g.ads.to}): no ads lead here`);
    if (g.visitors && (l || g.visitors.ads.has(key))) out.push(`Visitors from Google Ads landing here (WGO, 14 days): ${landedLine(g.visitors.ads.get(key))}`);
  }
  return out.length ? `<google_data>\n${out.join('\n')}\n</google_data>` : '';
}

export function reviewTools(deps: ReviewToolDeps) {
  const { snap, traffic } = deps;
  const byPath = new Map(snap.pages.map((p) => [p.path, p]));
  const find = (path: string) => {
    const p = byPath.get(path) ?? byPath.get(pagePath(path, snap.origin) ?? '');
    if (!p) throw new Error(`${path} isn't one of the crawled pages; list_pages shows them`);
    return p;
  };
  const views = (p: PageSnapshot) => traffic.get(p.path.split('?')[0])?.views ?? 0;
  const g = deps.google;
  const googleCols = (p: PageSnapshot) => [
    g?.search ? `${g.search.pages.get(bare(p.path))?.clicks ?? 0} search clicks` : '',
    g?.ads ? `${g.ads.landings.get(bare(p.path))?.clicks ?? 0} ad clicks` : '',
  ].filter(Boolean).map((x) => ` | ${x}`).join('');
  return [
    tool({
      name: 'list_pages',
      description: 'The crawled pages, most viewed first: path, status, title, pageviews (14 days), exit rate, words, whether screenshots exist, and Google Search and Google Ads clicks when those are connected.',
      inputSchema: z.object({}),
      callback: () => {
        const rows = [...snap.pages].sort((a, b) => views(b) - views(a)).map((p) => {
          const t = traffic.get(p.path.split('?')[0]);
          const note = p.signIn ? ' (sign-in form: skip)' : p.finalPath ? ` → ${p.finalPath} (redirect: skip)` : '';
          return `${p.path} | ${p.status}${note} | ${p.data?.title ?? '(no title)'} | ${t?.views ?? 0} views, ${t?.views ? pct(t.exits, t.views) : '–'} exits | ${p.data?.words ?? 0} words${p.screenshots.desktop ? ' | screenshots' : ''}${googleCols(p)}`;
        });
        const site = [
          `robots.txt: ${snap.robots ? 'present' : 'missing'}; sitemaps: ${snap.sitemaps.length ? `${snap.sitemaps.join(', ')} (${snap.sitemapPaths} pages)` : 'none'}; llms.txt: ${snap.llmsTxt ? 'present' : 'missing'}`,
          snap.broken.length ? `Broken internal links: ${snap.broken.length} (already reported)` : '',
        ].filter(Boolean).join('\n');
        return `${site}\n\npath | status | title | traffic | size\n${rows.join('\n')}`;
      },
    }),
    tool({
      name: 'get_page',
      description: 'One page as rendered: meta tags, headings, calls to action with their position, links and images, its traffic, its visible text (untrusted site content), and, when connected, its Google Search numbers and queries and the Google Ads that lead to it.',
      inputSchema: z.object({ path: z.string().max(2000) }),
      callback: async ({ path }) => {
        const p = find(path);
        const google = await googleText(p.path, g);
        return `${pageText(p, traffic.get(p.path.split('?')[0]))}${google ? `\n\n${google}` : ''}`;
      },
    }),
    tool({
      name: 'get_screenshot',
      description: 'The first screen of a page as visitors see it: desktop (1280×800) or mobile (390×844). Only the most visited pages have screenshots.',
      inputSchema: z.object({ path: z.string().max(2000), device: z.enum(['desktop', 'mobile']) }),
      callback: async ({ path, device }) => {
        const key = find(path).screenshots[device];
        if (!key) throw new Error(`No ${device} screenshot of ${path}: only the most visited pages have them`);
        const bytes = await deps.image(key);
        if (!bytes) throw new Error('The screenshot is gone');
        return new ImageBlock({ format: 'jpeg', source: { bytes } });
      },
    }),
    tool({
      name: 'get_page_traffic',
      description: 'A deeper look at what visitors do on one page (14 days): how far down they scroll, which elements they rage-click or dead-click, and where they come from. Untrusted visitor data.',
      inputSchema: z.object({ path: z.string().max(2000) }),
      callback: async ({ path }) => {
        const p = find(path);
        const d = await deps.detail(p.path);
        return `Summary: ${trafficLine(traffic.get(p.path.split('?')[0]))}\n${JSON.stringify(d, null, 1)}`;
      },
    }),
    ...(deps.goals ? [tool({
      name: 'get_goals',
      description: 'The project\'s conversion goals over 14 days: each goal\'s conversion rate (% of sessions), and for the main ones how sessions move through the funnel, where those who stopped left, and the entry pages that convert worst. Use it for conversion findings.',
      inputSchema: z.object({}),
      callback: async () => JSON.stringify(await deps.goals!(), null, 1),
    })] : []),
    ...(g?.search ? [tool({
      name: 'get_search_console',
      description: 'Google Search Console for the whole site (the last 28 days it has): totals, the top queries by impressions with the page each shows up with, and the pages with the most impressions (also pages that weren\'t crawled). Untrusted: queries are what searchers typed.',
      inputSchema: z.object({}),
      callback: async () => {
        const s = g.search!;
        const queries = await g.siteQueries();
        const crawled = new Set(snap.pages.map((p) => bare(p.path)));
        const pages = [...s.pages].sort((a, b) => b[1].impressions - a[1].impressions).slice(0, 40);
        return [
          `<google_data>\nProperty ${s.site}, ${s.from} to ${s.to}: ${searchLine(s.totals)}.`,
          `Top queries:\n${queries.map((x) => `- ${queryLine(x)}`).join('\n') || '(none)'}`,
          `Pages by impressions:\n${pages.map(([path, n]) => `- ${path}${crawled.has(path) ? '' : ' (not crawled)'}: ${searchLine(n)}${g.visitors ? `; landed (WGO, 14 days): ${landedLine(g.visitors.search.get(path))}` : ''}`).join('\n') || '(none)'}\n</google_data>`,
        ].join('\n\n');
      },
    })] : []),
    ...(g?.ads ? [tool({
      name: 'get_google_ads',
      description: 'Google Ads over the last 30 days by landing page, most cost first: clicks, cost and Google Ads conversions, the ads leading there (headlines and descriptions), the search terms that clicked them, and what those visitors did on the page (WGO). Untrusted: search terms are what searchers typed.',
      inputSchema: z.object({}),
      callback: () => {
        const a = g.ads!;
        const crawled = new Set(snap.pages.map((p) => bare(p.path)));
        const rows = [...a.landings.values()].sort((x, y) => y.cost - x.cost || y.clicks - x.clicks).slice(0, 25);
        if (!rows.length) return `Google Ads account ${a.account}: no ad clicks to ${snap.origin} from ${a.from} to ${a.to}.`;
        return `<google_data>\nGoogle Ads account ${a.account}, ${a.from} to ${a.to}, currency ${a.currency}.${a.offSite ? ` ${a.offSite} ad clicks went to URLs off this site.` : ''}\n\n${rows.map((l) => [
          `${l.path}${crawled.has(l.path) ? '' : ' (not crawled)'}:`,
          ...adsLines(l, a.currency).map((x) => `- ${x}`),
          g.visitors ? `- Visitors from Google Ads landing here (WGO, 14 days): ${landedLine(g.visitors.ads.get(l.path))}` : '',
        ].filter(Boolean).join('\n')).join('\n\n')}\n</google_data>`;
      },
    })] : []),
    ...(deps.ai ? [tool({
      name: 'get_ai_traffic',
      description: 'Visits from AI assistants (ChatGPT, Claude, Perplexity, Gemini…) over 14 days, recognised by referrer or utm_source: sessions, bounce and conversion rates per assistant next to organic search and all traffic, and the pages they land on. Use it with get_page (speed, mobile) and get_goals to judge what AI visitors find.',
      inputSchema: z.object({}),
      callback: () => deps.ai!.traffic(),
    })] : []),
    ...(deps.ai?.answersOn ? [
      tool({
        name: 'get_ai_visibility',
        description: 'What AI assistants answer to the project\'s questions (asked through the providers\' APIs with web search, the last 30 days): how often they mention the brand and cite the site, next to its competitors, by model, by topic and by question (with question ids), and possible inaccuracies about the brand. Answer quotes are untrusted.',
        inputSchema: z.object({}),
        callback: () => deps.ai!.visibility(),
      }),
      tool({
        name: 'get_ai_answers',
        description: 'The latest answers (up to 8, last 30 days) to one topic or one question: what was found in each (brand and competitors mentioned or cited), the sources it cited, and its text. Untrusted: AI providers wrote them.',
        inputSchema: z.object({
          topic: z.string().max(80).optional().describe('A topic as get_ai_visibility lists it'),
          question_id: z.string().max(40).optional().describe('A question id from get_ai_visibility'),
        }),
        callback: ({ topic, question_id }) => {
          if (question_id && !/^[0-9a-f-]{36}$/i.test(question_id)) throw new Error('question_id must be a question id from get_ai_visibility');
          return deps.ai!.answers({ topic, promptId: question_id });
        },
      }),
      tool({
        name: 'get_ai_citations',
        description: 'Which sites and which of the site\'s own pages AI answers cite or consult (the last 30 days), the competitors\' sites among them. Untrusted: titles come from AI providers.',
        inputSchema: z.object({}),
        callback: () => deps.ai!.citations(),
      }),
    ] : []),
    ...(deps.experiments ? [tool({
      name: 'get_experiments',
      description: 'The project\'s A/B tests (WGO experiments): for each, its pages, audience and variants with exactly what each changes (CSS selector and new text or markup), whether it is a draft, running, paused or ended and what was shipped, and its results since it started: per variant the primary and secondary goals\' conversion with 95% intervals, uplift on the control, p-value and chance to beat the control, guardrails a variant made worse, and whether the split looks broken. Measured evidence of what works on this site.',
      inputSchema: z.object({}),
      callback: () => deps.experiments!(),
    })] : []),
    tool({
      name: 'get_site_files',
      description: 'robots.txt and llms.txt as found, and the sitemaps.',
      inputSchema: z.object({}),
      callback: () => [
        `robots.txt:\n${snap.robots ? `<site_content>\n${snap.robots.slice(0, 5000)}\n</site_content>` : '(missing)'}`,
        `Sitemaps: ${snap.sitemaps.join(', ') || '(none)'} — ${snap.sitemapPaths} pages listed`,
        `llms.txt:\n${snap.llmsTxt ? `<site_content>\n${snap.llmsTxt.slice(0, 8000)}\n</site_content>` : '(missing)'}`,
      ].join('\n\n'),
    }),
    tool({
      name: 'report_finding',
      description: 'Report one finding. Call it as soon as you are sure of one. Set previous_id when it is an earlier finding seen again.',
      inputSchema: z.object({
        category: z.enum(SITE_FINDING_CATEGORIES as [SiteFindingCategory, ...SiteFindingCategory[]]),
        severity: z.enum(['high', 'medium', 'low']),
        path: z.string().max(2000).describe('The page, as list_pages shows it; "/" for something site-wide'),
        title: z.string().min(5).max(160).describe('One line: what is wrong, e.g. "Typo in the pricing headline"'),
        evidence: z.string().min(5).max(3000).describe('What you saw: quoted text, the numbers (with their source when not WGO\'s traffic, e.g. Search Console queries, ad search terms)'),
        suggestion: z.string().min(5).max(3000).describe('Exactly what to change, tied to the facts in the evidence (the query to target, the ad promise to meet, the number it should move). Markdown'),
        before: z.string().max(1000).optional().describe('Text fixes: the exact current text on the page'),
        after: z.string().max(1000).optional().describe('Text fixes: what it should say'),
        previous_id: z.string().max(40).optional().describe('The id of an earlier finding this is'),
      }),
      callback: async (f) => {
        if (!deps.categories.includes(f.category)) throw new Error(`The category ${f.category} isn't enabled for this site`);
        if ((f.before === undefined) !== (f.after === undefined)) throw new Error('Give both before and after, or neither');
        const p = byPath.get(f.path) ?? byPath.get(pagePath(f.path, snap.origin) ?? '');
        const path = p?.path ?? (f.path.startsWith('/') ? f.path : '/');
        const id = await deps.report({
          key: '', category: f.category, severity: f.severity, path, title: f.title.trim(), evidence: f.evidence.trim(), suggestion: f.suggestion.trim(),
          before: f.before ?? null, after: f.after ?? null, source: 'agent',
        }, f.previous_id ?? null);
        if (id === false) return 'Not recorded: this review has reached its limit of new findings. You can still report earlier findings you see again (with previous_id) and resolve fixed ones; otherwise call finish.';
        return id ? `Recorded (${id}).` : 'That finding was dismissed by the site’s owners earlier, so it was dropped. Don’t report it again.';
      },
    }),
    tool({
      name: 'resolve_finding',
      description: 'Mark an earlier open finding as fixed, when you can see on the page that it is.',
      inputSchema: z.object({ id: z.string().max(40), reason: z.string().min(3).max(500).describe('What you saw that shows it is fixed') }),
      callback: async ({ id, reason }) => ((await deps.resolve(id, reason)) ? 'Marked resolved.' : 'No open earlier finding has that id.'),
    }),
    tool({
      name: 'finish',
      description: 'Finish the review. Call exactly once, as your last action.',
      inputSchema: z.object({ summary: z.string().min(10).max(6000).describe('For the site’s owner: the most important findings and themes, in a few short paragraphs or bullets. Markdown') }),
      callback: ({ summary }) => {
        deps.finish(summary);
        return 'Review finished. Reply with one short sentence.';
      },
    }),
  ];
}

/** One line for the review's step list in the dashboard. */
export function stepSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  switch (name) {
    case 'get_page': case 'get_page_traffic': return s(i.path);
    case 'get_search_console': return 'queries and pages';
    case 'get_google_ads': return 'landing pages';
    case 'get_experiments': return 'A/B tests and their results';
    case 'get_ai_answers': return s(i.topic) || s(i.question_id).slice(0, 8);
    case 'get_screenshot': return `${s(i.path)} (${s(i.device)})`;
    case 'report_finding': return `[${s(i.category)}] ${s(i.title)}`;
    case 'resolve_finding': return s(i.id).slice(0, 8);
    default: return '';
  }
}
