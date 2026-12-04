import { createHash } from 'node:crypto';
import type { SiteFindingCategory, SiteFindingRefs, SiteFindingSeverity } from '../../contract';
import { reviewable, type CrawlSnapshot, type PageSnapshot } from './crawl';
import type { PageTraffic } from './traffic';

/**
 * Fixed rules over a crawl and the traffic: findings that need no judgement, so they cost no model tokens and say
 * the same thing every time. Each has a stable key (rule:path) that matches it to the same finding in earlier
 * reviews. The agent is told what these found, so it doesn't report them again.
 */

export interface FindingDraft {
  key: string;
  category: SiteFindingCategory;
  severity: SiteFindingSeverity;
  path: string;
  title: string;
  evidence: string;
  suggestion: string;
  before: string | null;
  after: string | null;
  source: 'check' | 'agent' | 'ai_search';
  refs?: SiteFindingRefs | null; // ai_search: what it rests on
}

const TITLE_MAX = 65, DESC_MAX = 160, DESC_MIN = 50;
// Web Vitals thresholds (p75): [needs improvement, poor]
const LCP = [2500, 4000], INP = [200, 500], CLS = [0.1, 0.25];
const MIN_VITALS = 20;

const html = reviewable;
const list = (paths: string[], max = 8) => paths.slice(0, max).join(', ') + (paths.length > max ? ` and ${paths.length - max} more` : '');

export function runChecks(snap: CrawlSnapshot, traffic: Map<string, PageTraffic>, categories: SiteFindingCategory[], year = new Date().getUTCFullYear()): FindingDraft[] {
  const out: FindingDraft[] = [];
  const on = new Set(categories);
  const push = (f: Omit<FindingDraft, 'source' | 'before' | 'after'> & Partial<Pick<FindingDraft, 'before' | 'after'>>) => {
    if (on.has(f.category)) out.push({ before: null, after: null, ...f, source: 'check' });
  };
  const views = (p: string) => traffic.get(p.split('?')[0])?.views ?? 0;
  // most viewed first, then by path: the crawl's order varies (pages render in parallel), findings mustn't
  const pages = snap.pages.filter(html).sort((a, b) => views(b.path) - views(a.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // pages whose robots meta says noindex aren't meant for search: their titles and descriptions don't matter for SEO
  const indexable = pages.filter((p) => !/noindex/i.test(p.data!.robots ?? ''));

  // ---- pages visitors reach that don't work
  for (const p of snap.pages) {
    if (p.status >= 400 && p.status !== 401 && p.status !== 403 && views(p.path) > 0) {
      push({
        key: `page-status:${p.path}`, category: 'broken', severity: 'high', path: p.path,
        title: `${p.path} answers ${p.status} but visitors still go there`,
        evidence: `${views(p.path)} pageviews in the last 14 days; the page answered HTTP ${p.status} when crawled.`,
        suggestion: 'Restore the page, or redirect it (301) to the page that replaced it, and update links that point to it.',
      });
    }
  }
  for (const b of snap.broken) {
    push({
      key: `broken-link:${b.to}`, category: 'broken', severity: views(b.from) > 0 ? 'high' : 'medium', path: b.from,
      title: `Broken link to ${b.to}`,
      evidence: `${b.from} links to ${b.to}, which ${b.status ? `answers HTTP ${b.status}` : 'doesn’t load'}.`,
      suggestion: `Point the link at the right page, or redirect ${b.to}.`,
    });
  }
  for (const p of pages) {
    const broken = p.data!.images.filter((i) => i.broken && i.visible).map((i) => i.src);
    if (broken.length) {
      push({
        key: `broken-image:${p.path}`, category: 'broken', severity: views(p.path) > 0 ? 'medium' : 'low', path: p.path,
        title: `${broken.length} image${broken.length === 1 ? '' : 's'} on ${p.path} don’t load`, evidence: list(broken, 5),
        suggestion: 'Fix the image URLs or remove the images.',
      });
    }
    const failed = p.failed.filter((f) => f.status >= 400);
    if (failed.length) {
      push({
        key: `failed-requests:${p.path}`, category: 'broken', severity: 'low', path: p.path,
        title: `${failed.length} request${failed.length === 1 ? '' : 's'} from ${p.path} fail`,
        evidence: failed.slice(0, 5).map((f) => `${f.status} ${f.url}`).join('\n'),
        suggestion: 'Remove references to files that no longer exist, or fix the endpoints.',
      });
    }
  }

  // ---- SEO / GEO
  const dupes = (pick: (p: PageSnapshot) => string | null) => {
    const by = new Map<string, string[]>();
    for (const p of indexable) {
      const v = pick(p);
      if (v) by.set(v, [...(by.get(v) ?? []), p.path]);
    }
    return [...by].filter(([, ps]) => ps.length > 1);
  };
  for (const p of indexable) {
    const d = p.data!;
    if (!d.title) {
      push({ key: `title-missing:${p.path}`, category: 'seo_geo', severity: views(p.path) > 0 ? 'high' : 'medium', path: p.path, title: `${p.path} has no title`, evidence: 'The page has no <title>.', suggestion: 'Add a specific title (50–60 characters) that says what the page is about.' });
    } else if (d.title.length > TITLE_MAX) {
      push({ key: `title-long:${p.path}`, category: 'seo_geo', severity: 'low', path: p.path, title: `Title of ${p.path} is ${d.title.length} characters`, evidence: `"${d.title}"`, suggestion: `Search results cut titles off at about ${TITLE_MAX - 5} characters. Put the important words first and shorten it.`, before: d.title });
    }
    if (!d.description) {
      push({ key: `description-missing:${p.path}`, category: 'seo_geo', severity: views(p.path) > 0 ? 'medium' : 'low', path: p.path, title: `${p.path} has no meta description`, evidence: 'No <meta name="description">: search engines and AI answers pick a snippet themselves.', suggestion: `Add a description of ${DESC_MIN}–${DESC_MAX} characters that answers what a visitor gets on this page.` });
    } else if (d.description.length > DESC_MAX || d.description.length < DESC_MIN) {
      push({ key: `description-length:${p.path}`, category: 'seo_geo', severity: 'low', path: p.path, title: `Meta description of ${p.path} is ${d.description.length} characters`, evidence: `"${d.description}"`, suggestion: `Aim for ${DESC_MIN}–${DESC_MAX} characters.`, before: d.description });
    }
    const h1 = d.headings.filter((h) => h.level === 1);
    if (!h1.length) push({ key: `h1-missing:${p.path}`, category: 'seo_geo', severity: 'low', path: p.path, title: `${p.path} has no H1 heading`, evidence: d.headings.length ? `First heading: H${d.headings[0].level} "${d.headings[0].text}"` : 'The page has no headings.', suggestion: 'Give the page one H1 that names its topic.' });
    else if (h1.length > 1) push({ key: `h1-multiple:${p.path}`, category: 'seo_geo', severity: 'low', path: p.path, title: `${p.path} has ${h1.length} H1 headings`, evidence: h1.slice(0, 4).map((h) => `"${h.text}"`).join(', '), suggestion: 'Keep one H1 and make the others H2.' });
    if (!d.viewport) push({ key: `viewport-missing:${p.path}`, category: 'seo_geo', severity: 'medium', path: p.path, title: `${p.path} has no viewport meta tag`, evidence: 'Without <meta name="viewport">, phones show the desktop layout zoomed out.', suggestion: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.' });
  }
  // keyed by the shared text, so the same duplicate is the same finding whichever pages share it
  const hash = (v: string) => createHash('sha1').update(v).digest('hex').slice(0, 12);
  for (const [t, ps] of dupes((p) => p.data!.title)) {
    push({ key: `title-duplicate:${hash(t)}`, category: 'seo_geo', severity: 'medium', path: ps[0], title: `${ps.length} pages share the title "${t.slice(0, 60)}"`, evidence: list(ps), suggestion: 'Give each page its own title, so search engines can tell them apart.' });
  }
  for (const [desc, ps] of dupes((p) => p.data!.description)) {
    push({ key: `description-duplicate:${hash(desc)}`, category: 'seo_geo', severity: 'low', path: ps[0], title: `${ps.length} pages share one meta description`, evidence: list(ps), suggestion: 'Write a description for each page.' });
  }
  for (const p of pages) {
    if (/noindex/i.test(p.data!.robots ?? '') && views(p.path) >= 20) {
      push({ key: `noindex:${p.path}`, category: 'seo_geo', severity: 'medium', path: p.path, title: `${p.path} gets traffic but tells search engines not to index it`, evidence: `robots meta "${p.data!.robots}"; ${views(p.path)} pageviews in 14 days.`, suggestion: 'If the page should be found in search, remove noindex. If it shouldn’t (an account page, a thank-you page), dismiss this.' });
    }
  }
  if (!snap.sitemaps.length && pages.length > 3) {
    push({ key: 'sitemap-missing:/', category: 'seo_geo', severity: 'medium', path: '/', title: 'The site has no sitemap', evidence: 'robots.txt names no sitemap and /sitemap.xml doesn’t answer with one.', suggestion: 'Publish /sitemap.xml with every page you want found, and name it in robots.txt.' });
  }
  if (!snap.llmsTxt && pages.length > 3) {
    push({ key: 'llms-txt-missing:/', category: 'seo_geo', severity: 'low', path: '/', title: 'The site has no llms.txt', evidence: '/llms.txt doesn’t exist.', suggestion: 'Add /llms.txt: a short Markdown summary of the site with links to its key pages, which AI assistants use to understand and cite it.' });
  }
  const home = pages.find((p) => p.path === '/');
  if (home && !home.data!.jsonLd.length) {
    push({ key: 'structured-data-missing:/', category: 'seo_geo', severity: 'low', path: '/', title: 'The home page has no structured data', evidence: 'No JSON-LD on /.', suggestion: 'Add Organization (or Product / SoftwareApplication) JSON-LD with name, logo, URL and social profiles, so search and AI engines describe the site correctly.' });
  }
  const invalidLd = pages.filter((p) => p.data!.jsonLd.includes('(invalid JSON-LD)')).map((p) => p.path);
  if (invalidLd.length) push({ key: `structured-data-invalid:${invalidLd[0]}`, category: 'seo_geo', severity: 'medium', path: invalidLd[0], title: `Structured data on ${invalidLd.length} page${invalidLd.length === 1 ? '' : 's'} doesn’t parse`, evidence: list(invalidLd), suggestion: 'Fix the JSON in the application/ld+json blocks (check them with a validator).' });

  // ---- accessibility
  const noLang = pages.filter((p) => !p.data!.lang).map((p) => p.path);
  if (noLang.length) push({ key: 'lang-missing:/', category: 'accessibility', severity: 'medium', path: noLang.includes('/') ? '/' : noLang[0], title: `${noLang.length === pages.length ? 'No page' : `${noLang.length} pages`} set the page language`, evidence: `<html> has no lang attribute on ${list(noLang)}.`, suggestion: 'Set <html lang="…"> so screen readers pronounce the text correctly and translation tools know the language.' });
  for (const p of pages) {
    const noAlt = p.data!.images.filter((i) => i.alt === null && i.visible && i.w > 32);
    if (noAlt.length) push({ key: `alt-missing:${p.path}`, category: 'accessibility', severity: noAlt.length >= 5 && views(p.path) > 0 ? 'medium' : 'low', path: p.path, title: `${noAlt.length} image${noAlt.length === 1 ? '' : 's'} on ${p.path} have no alt text`, evidence: list(noAlt.map((i) => i.src.split('/').pop() || i.src), 5), suggestion: 'Describe what each image shows in its alt attribute, or use alt="" for decorative images.' });
    if (p.data!.unlabeled.length) push({ key: `label-missing:${p.path}`, category: 'accessibility', severity: 'medium', path: p.path, title: `${p.data!.unlabeled.length} form field${p.data!.unlabeled.length === 1 ? '' : 's'} on ${p.path} have no label`, evidence: p.data!.unlabeled.slice(0, 5).join('\n'), suggestion: 'Give each field a <label> (or aria-label). A placeholder disappears when typing and isn’t read reliably.' });
  }

  // ---- performance: what real visitors get (WGO's Web Vitals), and heavy pages from the crawl
  const shared = new Map<string, { kb: number; paths: string[] }>();
  for (const p of pages) for (const h of p.data!.heavy) if (h.kb >= 500) {
    const e = shared.get(h.url) ?? { kb: h.kb, paths: [] };
    e.paths.push(p.path);
    shared.set(h.url, e);
  }
  for (const [url, e] of shared) if (e.paths.length < 2) shared.delete(url);
  for (const p of pages) {
    const t = traffic.get(p.path.split('?')[0]);
    const v = t?.vitals;
    if (v && v.samples >= MIN_VITALS) {
      const bad: string[] = [];
      let sev: SiteFindingSeverity | null = null;
      const rate = (val: number | null, [ni, poor]: number[], name: string, unit: string) => {
        if (val === null || val <= ni) return;
        bad.push(`${name} ${unit === 'ms' ? `${Math.round(val)} ms` : val.toFixed(2)} (${val > poor ? 'poor' : 'needs improvement'}, good is ≤ ${ni}${unit === 'ms' ? ' ms' : ''})`);
        sev = val > poor ? 'high' : sev ?? 'medium';
      };
      rate(v.lcp, LCP, 'LCP', 'ms');
      rate(v.inp, INP, 'INP', 'ms');
      rate(v.cls, CLS, 'CLS', '');
      if (sev && bad.length) push({ key: `vitals:${p.path}`, category: 'performance', severity: sev, path: p.path, title: `Slow for real visitors: ${p.path}`, evidence: `p75 over ${v.samples} visits: ${bad.join('; ')}.`, suggestion: 'LCP: make the largest image or heading load sooner (size and preload the hero image, cut render-blocking scripts). INP: break up long JavaScript tasks on click. CLS: reserve space for images, embeds and late content.' });
    }
    const own = p.data!.heavy.filter((h) => h.kb >= 500 && !shared.has(h.url));
    if (p.data!.totalKb > 5000 || own.length) {
      push({ key: `heavy:${p.path}`, category: 'performance', severity: p.data!.totalKb > 8000 && views(p.path) > 0 ? 'medium' : 'low', path: p.path, title: `${p.path} downloads ${(p.data!.totalKb / 1024).toFixed(1)} MB`, evidence: own.length ? own.map((h) => `${h.kb} KB ${h.url}`).join('\n') : 'Many resources add up.', suggestion: 'Serve images in WebP/AVIF at the size they’re shown, lazy-load images below the fold, and drop unused scripts.' });
    }
  }
  // a large file every page loads (a font, a script bundle) is one finding, not one per page
  for (const [url, { kb, paths }] of shared) {
    const font = /\.(ttf|otf|woff2?)(\?|$)/i.test(url);
    push({
      key: `heavy-shared:${hash(url)}`, category: 'performance', severity: paths.some((x) => views(x) > 0) && kb >= 1000 ? 'medium' : 'low', path: paths[0],
      title: `${kb} KB ${font ? 'font' : 'file'} loaded on ${paths.length} pages`, evidence: `${url}\non ${list(paths)}`,
      suggestion: font ? 'Serve the font as WOFF2 and subset it to the characters the site uses; a .ttf is several times larger.' : 'Split or shrink the file (minify, compress, remove unused code), or load it only on the pages that need it.',
    });
  }

  // ---- content: a copyright year that's behind (usually one footer on every page)
  for (const p of [home, ...pages].filter(Boolean) as PageSnapshot[]) {
    const m = /(?:©|\(c\)|copyright)\s*(?:\d{4}\s*[-–]\s*)?(\d{4})/i.exec(p.data!.text);
    if (m && Number(m[1]) < year && Number(m[1]) > 1990) {
      const before = m[0];
      push({ key: 'copyright-year:/', category: 'content', severity: 'low', path: p.path, title: `The copyright notice says ${m[1]}`, evidence: `"${before}" on ${p.path}${p.path === '/' ? ' (and probably every page)' : ''}.`, suggestion: 'Update the year, or have the site fill it in so it never goes stale.', before, after: before.replace(/\d{4}$/, String(year)) });
      break;
    }
  }
  return out;
}
