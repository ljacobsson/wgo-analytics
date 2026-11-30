import type { SiteCrawlPage } from '../../contract';
import { sameSite, type Extracted, type FetchText, type SiteBrowser } from './browser';
import { compileGlobs, excluded } from './glob';

/**
 * Crawling a project's site, without the model: what setup shows (SiteCrawl) and what a review reads (CrawlSnapshot).
 *
 * Pages come from three places, in this order: the paths visitors view most (WGO's own pageviews), the sitemap(s)
 * robots.txt names (or /sitemap.xml), then links found on rendered pages. Excluded paths are never rendered. Pages
 * render a few at a time until `maxPages` or the deadline; then internal links that point nowhere known are checked
 * without the browser, and llms.txt is fetched.
 */

export interface PageSnapshot {
  path: string;
  url: string;
  status: number;
  source: SiteCrawlPage['source'];
  views: number;
  finalPath: string | null; // where it ended up, when it redirected within the site (HTTP or JavaScript)
  signIn: boolean; // showed a sign-in form instead of its content (the crawler is never signed in)
  data: Extracted | null;
  consoleErrors: string[];
  failed: Array<{ url: string; status: number }>;
  loadMs: number;
  error: string | null;
  screenshots: { desktop?: string; mobile?: string }; // storage keys
}

export interface CrawlSnapshot {
  origin: string;
  createdAt: string;
  robots: string | null; // robots.txt, at most 20,000 characters
  sitemaps: string[]; // sitemap URLs that answered
  sitemapPaths: number; // paths listed in them (on this site)
  llmsTxt: string | null; // /llms.txt, at most 20,000 characters
  pages: PageSnapshot[];
  broken: Array<{ from: string; to: string; status: number }>; // internal links that don't work
}

export interface CrawlOptions {
  origin: string;
  exclude: string[];
  maxPages: number;
  traffic: Map<string, number>; // path -> pageviews (14 days)
  deadline: number;
  screenshots: number; // the N most viewed pages get desktop and mobile screenshots
  /** stores a screenshot, returns its key */
  saveImage?: (path: string, device: 'desktop' | 'mobile', bytes: Uint8Array) => Promise<string>;
  /** called after each page with everything found so far (setup shows it as it goes) */
  progress?: (pages: SiteCrawlPage[]) => Promise<void>;
  /** pages already rendered (a cached crawl): reused instead of rendered again */
  reuse?: Map<string, PageSnapshot>;
  concurrency?: number;
}

const TRACKING = /^(utm_\w+|gclid|gbraid|wbraid|fbclid|msclkid|mc_[ce]id|_ga|_gl|ref|igshid|yclid)$/i;
const MAX_SITEMAP_FILES = 6;
const MAX_SITEMAP_PATHS = 5000;
const MAX_LINK_CHECKS = 80;
const SKIP_EXT = /\.(pdf|zip|gz|dmg|exe|msi|apk|jpe?g|png|gif|webp|avif|svg|ico|mp4|webm|mov|mp3|wav|css|js|json|xml|txt|rss|atom|woff2?|ttf|eot|csv|xlsx?|docx?|pptx?)$/i;

/** A URL on the site as the path the crawl knows it by (query kept minus tracking params; no trailing slash); null when it's another site. */
export function pagePath(raw: string, origin: string): string | null {
  let u: URL;
  try {
    u = new URL(raw, origin);
  } catch {
    return null;
  }
  const o = new URL(origin);
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !sameSite(u.hostname, o.hostname) || (u.port || '') !== (o.port || '')) return null;
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k));
  const q = params.length ? '?' + new URLSearchParams(params).toString() : '';
  let p = u.pathname.replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return (p || '/') + q;
}

export function parseRobots(text: string | null): { sitemaps: string[]; disallow: string[] } {
  const sitemaps: string[] = [], disallow: string[] = [];
  let forAll = false;
  for (const line of (text ?? '').split(/\r?\n/)) {
    const m = /^\s*([\w-]+)\s*:\s*(.*?)\s*(#.*)?$/.exec(line);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2];
    if (k === 'sitemap' && v) sitemaps.push(v);
    else if (k === 'user-agent') forAll = v === '*';
    else if (k === 'disallow' && forAll && v) disallow.push(v);
  }
  return { sitemaps, disallow };
}

/** <loc> entries of a sitemap or sitemap index. */
export function sitemapLocs(xml: string | null): { pages: string[]; sitemaps: string[] } {
  if (!xml) return { pages: [], sitemaps: [] };
  const isIndex = /<sitemapindex[\s>]/i.test(xml);
  const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));
  return isIndex ? { pages: [], sitemaps: locs } : { pages: locs, sitemaps: [] };
}

interface Queued { path: string; source: SiteCrawlPage['source']; views: number; from?: string }

export async function crawlSite(browser: () => Promise<SiteBrowser>, fetchText: FetchText, o: CrawlOptions): Promise<CrawlSnapshot> {
  const origin = o.origin.replace(/\/$/, '');
  const globs = compileGlobs(o.exclude);
  const known = new Map<string, Queued>();
  const queue: Queued[] = [];
  const add = (path: string | null, source: Queued['source'], from?: string) => {
    if (!path || known.has(path) || excluded(path, globs) || SKIP_EXT.test(path.split('?')[0])) return;
    const q = { path, source, views: o.traffic.get(path) ?? 0, from };
    known.set(path, q);
    queue.push(q);
  };

  // the most viewed paths first, then the home page, then the sitemap
  for (const [path, views] of [...o.traffic].sort((a, b) => b[1] - a[1])) if (views > 0) add(pagePath(path, origin), 'traffic');
  add('/', 'link');
  const robotsRes = await fetchText(`${origin}/robots.txt`, { maxBytes: 200_000 });
  const robots = robotsRes.status === 200 && !/html/i.test(robotsRes.contentType ?? '') ? (robotsRes.text ?? '').slice(0, 20_000) : null;
  const pending = parseRobots(robots).sitemaps;
  if (!pending.length) pending.push(`${origin}/sitemap.xml`);
  const sitemaps: string[] = [];
  let sitemapPaths = 0;
  for (let i = 0; i < pending.length && i < MAX_SITEMAP_FILES && Date.now() < o.deadline; i++) {
    const r = await fetchText(pending[i], { maxBytes: 5_000_000 });
    if (r.status !== 200 || !r.text || !/<(urlset|sitemapindex)[\s>]/i.test(r.text)) continue;
    sitemaps.push(pending[i]);
    const locs = sitemapLocs(r.text);
    pending.push(...locs.sitemaps);
    for (const loc of locs.pages.slice(0, MAX_SITEMAP_PATHS)) {
      const p = pagePath(loc, origin);
      if (!p) continue;
      sitemapPaths++;
      add(p, 'sitemap');
    }
  }
  // keep the home page right after the most viewed paths
  queue.sort((a, b) => rank(a) - rank(b) || b.views - a.views);

  const pages: PageSnapshot[] = [];
  const shotsFor = new Set([...o.traffic].sort((a, b) => b[1] - a[1]).slice(0, o.screenshots).map(([p]) => pagePath(p, origin)));
  if (o.screenshots > 0) shotsFor.add('/');
  // one browser for the whole crawl, started when the first page needs it. The workers share the promise: launching
  // it once per worker would also unpack Chromium to /tmp several times at once on Lambda (spawn ETXTBSY).
  let launched: Promise<SiteBrowser> | null = null;
  const progress = async () => {
    await o.progress?.(pages.map(crawlPage)
      .sort(byViews)).catch(() => undefined);
  };
  try {
    const worker = async () => {
      // pages behind a sign-in or redirecting elsewhere don't use up the budget
      const used = () => pages.filter((p) => !p.finalPath && !p.signIn).length;
      while (queue.length && used() < o.maxPages && pages.length < o.maxPages * 3 && Date.now() < o.deadline) {
        const q = queue.shift()!;
        const cached = o.reuse?.get(q.path);
        let snap: PageSnapshot;
        if (cached && (!shotsFor.has(q.path) || cached.screenshots.desktop)) {
          snap = { ...cached, views: q.views, source: q.source };
        } else {
          const b = await (launched ??= browser());
          const shoot = shotsFor.has(q.path) && !!o.saveImage;
          const r = await b.render(origin + q.path, { screenshot: shoot });
          const finalPath = pagePath(r.finalUrl, origin);
          snap = {
            path: q.path, url: origin + q.path, status: r.status, source: q.source, views: q.views,
            finalPath: finalPath && finalPath !== q.path ? finalPath : null,
            data: r.data, consoleErrors: r.consoleErrors, failed: r.failed, loadMs: r.loadMs, error: r.error, screenshots: {},
            signIn: !!r.data?.passwordField && !SIGN_IN_PATH.test(q.path) && !(finalPath && finalPath !== q.path),
          };
          if (shoot && r.screenshot && o.saveImage) {
            snap.screenshots.desktop = await o.saveImage(q.path, 'desktop', r.screenshot);
            const m = await b.render(origin + q.path, { mobile: true, screenshot: true, extract: false });
            if (m.screenshot) snap.screenshots.mobile = await o.saveImage(q.path, 'mobile', m.screenshot);
          }
        }
        if (used() >= o.maxPages) break;
        pages.push(snap);
        if (snap.finalPath) known.set(snap.finalPath, known.get(snap.finalPath) ?? { path: snap.finalPath, source: 'link', views: 0 });
        for (const l of snap.data?.links ?? []) add(pagePath(l.href, origin), 'link', q.path);
        await progress();
      }
    };
    await Promise.all(Array.from({ length: o.concurrency ?? 3 }, worker));
  } finally {
    const started = launched as Promise<SiteBrowser> | null; // assigned in the workers
    if (started) await started.then((b) => b.close()).catch(() => undefined);
  }

  // internal links: rendered pages that failed, and a sample of links nobody rendered
  const status = new Map(pages.map((p) => [p.path, p.status]));
  const targets = new Map<string, string>(); // to -> first page linking to it
  for (const p of pages) {
    for (const l of p.data?.links ?? []) {
      const to = pagePath(l.href, origin);
      // links into excluded paths aren't checked either: the owners left those pages out
      if (to && to !== p.path && !targets.has(to) && !SKIP_EXT.test(to.split('?')[0]) && !excluded(to, globs)) targets.set(to, p.path);
    }
  }
  const unchecked = [...targets.keys()].filter((t) => !status.has(t)).slice(0, MAX_LINK_CHECKS);
  for (let i = 0; i < unchecked.length && Date.now() < o.deadline; i += 8) {
    await Promise.all(unchecked.slice(i, i + 8).map(async (t) => {
      let r = await fetchText(origin + t, { method: 'HEAD' });
      if (r.status === 405 || r.status === 403 || r.status === 0) r = await fetchText(origin + t, { maxBytes: 1000 });
      status.set(t, r.status);
    }));
  }
  const broken = [...targets].filter(([to]) => {
    const s = status.get(to);
    return s !== undefined && (s >= 400 || s === 0);
  }).map(([to, from]) => ({ from, to, status: status.get(to)! })).slice(0, 100);

  const llms = await fetchText(`${origin}/llms.txt`, { maxBytes: 100_000 });
  const llmsTxt = llms.status === 200 && llms.text && !/html/i.test(llms.contentType ?? '') ? llms.text.slice(0, 20_000) : null;
  await progress();
  return { origin, createdAt: new Date().toISOString(), robots, sitemaps, sitemapPaths, llmsTxt, pages, broken };
}

/** A snapshot as setup lists it. */
export const crawlPage = (p: PageSnapshot): SiteCrawlPage => ({
  path: p.path, title: p.data?.title ?? null, status: p.status, views: p.views, source: p.source, redirect: p.finalPath, signIn: !!p.signIn,
});

/** Most viewed first, then by path, so lists don't change order between crawls. */
export const byViews = (a: { path: string; views: number }, b: { path: string; views: number }) =>
  b.views - a.views || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** Paths that are sign-in pages themselves: their form is the content, so they're reviewed like any page. */
export const SIGN_IN_PATH = /(^|\/)(log-?in|sign-?in|signin|login|auth|sso|session\/new|users?\/sign_in)(\/|$|\?)/i;

/** Pages a review reads: rendered HTML that neither redirected nor stood behind a sign-in. */
export const reviewable = (p: PageSnapshot) => !!p.data && !p.finalPath && !p.signIn && p.status >= 200 && p.status < 300;

const rank = (q: Queued) => (q.source === 'traffic' ? 0 : q.path === '/' ? 1 : q.source === 'sitemap' ? 2 : 3);
