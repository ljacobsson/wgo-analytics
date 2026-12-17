import { acceptCookies } from '../consent';
import { guardPage, launchBrowser, publicAddress, type Browser, type Page, type Viewport } from '../screenshot';

/**
 * The site crawler's view of headless Chromium (lib/screenshot.ts starts it and guards every request). A page is
 * rendered with JavaScript, then read in the page by EXTRACT. Seams for tests: crawl.ts only sees SiteBrowser and
 * FetchText.
 *
 * Two kinds of request never go out from a crawl, besides what guardPage refuses: navigations to another site (a
 * redirect off the site ends the page), and WGO's own script and beacons, so a crawl never shows up as traffic in
 * the project it reviews.
 */

/** What EXTRACT reads from a rendered page. */
export interface Extracted {
  title: string | null;
  description: string | null;
  canonical: string | null;
  robots: string | null;
  lang: string | null;
  viewport: string | null;
  og: Record<string, string>;
  jsonLd: string[]; // @type of each item; "(invalid JSON-LD)" for a block that doesn't parse
  headings: Array<{ level: number; text: string }>;
  links: Array<{ href: string; text: string }>;
  images: Array<{ src: string; alt: string | null; w: number; h: number; broken: boolean; visible: boolean }>;
  unlabeled: string[]; // form fields without a label
  ctas: Array<{ text: string; top: number }>; // buttons and button-like links, with their offset from the top in CSS pixels
  pageHeight: number;
  viewportHeight: number;
  heavy: Array<{ url: string; kb: number }>; // the largest resources, over 150 KB
  totalKb: number;
  text: string; // visible text, at most 20,000 characters
  words: number;
  href: string; // where the page ended up after its scripts ran (a JavaScript redirect changes it)
  passwordField: boolean; // a visible password field: a sign-in form
}

export interface RenderedPage {
  status: number; // 0 when it didn't load
  finalUrl: string;
  contentType: string | null;
  data: Extracted | null; // null when it isn't an HTML page or didn't load
  consoleErrors: string[];
  failed: Array<{ url: string; status: number }>; // the site's own requests that failed (4xx/5xx)
  loadMs: number;
  screenshot: Uint8Array | null;
  error: string | null;
}

export interface SiteBrowser {
  /** focus: text on the page to scroll to before the screenshot (the top of the page when it isn't found) */
  render(url: string, opts?: RenderOpts): Promise<RenderedPage>;
  close(): Promise<void>;
}

export interface RenderOpts { mobile?: boolean; screenshot?: boolean; extract?: boolean; focus?: string }

export type FetchText = (url: string, opts?: { method?: 'GET' | 'HEAD'; maxBytes?: number }) => Promise<{ status: number; finalUrl: string; contentType: string | null; text: string | null }>;

const NAV_TIMEOUT_MS = 20_000;
const SETTLE_MS = 1_500;
const DESKTOP: Viewport = { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: true };
const MOBILE: Viewport = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true, isLandscape: false };
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/** WGO's SDK script, and its beacons and config calls to a WGO host: pages render without WGO's surveys, flags and experiments. */
export function isWgoRequest(u: URL, siteHost: string): boolean {
  if (/\/sdk\/v\d+\/wgo[\w.-]*\.js$/.test(u.pathname)) return true;
  return u.hostname !== siteHost && (/\/ingest$/.test(u.pathname) || /\/(replay|surveys|flags)\/(config|respond|chunk)/.test(u.pathname));
}

/** The site's host and its www./bare twin count as the same site. */
export function sameSite(host: string, siteHost: string): boolean {
  const bare = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return bare(host) === bare(siteHost);
}

/**
 * Runs in the page, so it's plain JavaScript in a string (see ICON_CANDIDATES in lib/screenshot.ts for why).
 */
const EXTRACT = `(() => {
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const meta = (sel) => { const el = document.querySelector(sel); return el ? clean(el.getAttribute('content')) || null : null; };
  const og = {};
  document.querySelectorAll('meta[property^="og:"],meta[name^="twitter:"]').forEach((m) => {
    const k = m.getAttribute('property') || m.getAttribute('name');
    if (k && Object.keys(og).length < 20) og[k] = clean(m.getAttribute('content')).slice(0, 300);
  });
  const jsonLd = [];
  document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
    try {
      const j = JSON.parse(s.textContent || '');
      const items = Array.isArray(j) ? j : (j && j['@graph']) || [j];
      items.forEach((i) => { if (i && i['@type']) jsonLd.push(String(i['@type'])); });
    } catch (e) { jsonLd.push('(invalid JSON-LD)'); }
  });
  const headings = [...document.querySelectorAll('h1,h2,h3,h4')].slice(0, 80)
    .map((h) => ({ level: Number(h.tagName[1]), text: clean(h.innerText || h.textContent).slice(0, 200) }));
  const links = []; const seen = new Set();
  for (const a of document.querySelectorAll('a[href]')) {
    let u; try { u = new URL(a.getAttribute('href'), location.href); } catch (e) { continue; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    u.hash = '';
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    links.push({ href: u.href, text: clean(a.innerText || a.getAttribute('aria-label') || a.title).slice(0, 100) });
    if (links.length >= 400) break;
  }
  const images = [...document.images].slice(0, 300).map((i) => ({
    src: (i.currentSrc || i.src || '').slice(0, 500), alt: i.hasAttribute('alt') ? i.getAttribute('alt') : null,
    w: i.naturalWidth, h: i.naturalHeight, broken: i.complete && i.naturalWidth === 0 && !!(i.currentSrc || i.src), visible: i.offsetWidth > 1 && i.offsetHeight > 1,
  }));
  const unlabeled = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]),select,textarea')]
    .filter((el) => el.offsetWidth > 1 && !(el.labels && el.labels.length) && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') && !el.title)
    .slice(0, 30).map((el) => el.tagName.toLowerCase() + (el.name ? '[name=' + el.name + ']' : '') + (el.placeholder ? ' placeholder="' + String(el.placeholder).slice(0, 60) + '"' : ''));
  const ctas = [...document.querySelectorAll('button,[role=button],input[type=submit],a[class*=btn],a[class*=button],a[class*=cta]')]
    .filter((e) => e.offsetWidth > 1 && e.offsetHeight > 1).slice(0, 40)
    .map((e) => ({ text: clean(e.innerText || e.value || e.getAttribute('aria-label')).slice(0, 80), top: Math.round(e.getBoundingClientRect().top + scrollY) }))
    .filter((c) => c.text);
  let totalKb = 0; const heavy = [];
  for (const r of performance.getEntriesByType('resource')) {
    const kb = Math.round((r.transferSize || r.encodedBodySize || 0) / 1024);
    totalKb += kb;
    if (kb > 150) heavy.push({ url: r.name.slice(0, 300), kb });
  }
  heavy.sort((a, b) => b.kb - a.kb);
  const text = clean(document.body ? document.body.innerText : '');
  return {
    title: clean(document.title) || null, description: meta('meta[name="description"]'),
    canonical: (document.querySelector('link[rel="canonical"]') || {}).href || null, robots: meta('meta[name="robots"]'),
    lang: document.documentElement.getAttribute('lang'), viewport: meta('meta[name="viewport"]'), og, jsonLd: jsonLd.slice(0, 20),
    headings, links, images, unlabeled, ctas, pageHeight: document.documentElement.scrollHeight, viewportHeight: innerHeight,
    heavy: heavy.slice(0, 5), totalKb, text: text.slice(0, 20000), words: text ? text.split(' ').length : 0,
    href: location.href, passwordField: [...document.querySelectorAll('input[type=password]')].some((i) => i.offsetWidth > 1 && i.offsetHeight > 1),
  };
})()`;

export async function openSiteBrowser(origin: string): Promise<SiteBrowser> {
  const siteHost = new URL(origin).hostname;
  const { browser, ua } = await launchBrowser(DESKTOP);
  const dns = new Map<string, Promise<boolean>>();
  const consent = { accepted: false }; // the browser accepted the site's cookie banner (its pages share the cookie)
  return {
    render: (url, opts = {}) => renderPage(browser, ua, dns, siteHost, url, opts, consent),
    close: () => browser.close(),
  };
}

async function renderPage(browser: Browser, ua: string, dns: Map<string, Promise<boolean>>, siteHost: string, url: string,
  opts: RenderOpts, consent: { accepted: boolean } = { accepted: false }): Promise<RenderedPage> {
  const started = Date.now();
  const out: RenderedPage = { status: 0, finalUrl: url, contentType: null, data: null, consoleErrors: [], failed: [], loadMs: 0, screenshot: null, error: null };
  let page: Page | null = null;
  try {
    page = await browser.newPage();
    if (opts.mobile) await page.setViewport(MOBILE);
    await page.setUserAgent(opts.mobile ? MOBILE_UA : ua);
    await guardPage(page, dns, (u, req) => !isWgoRequest(u, siteHost) && (!req.isNavigationRequest() || sameSite(u.hostname, siteHost)));
    page.on('console', (m) => { if (m.type() === 'error' && out.consoleErrors.length < 10) out.consoleErrors.push(m.text().slice(0, 300)); });
    page.on('pageerror', (e) => { if (out.consoleErrors.length < 10) out.consoleErrors.push(String(e?.message ?? e).slice(0, 300)); });
    page.on('response', (r) => {
      try {
        if (r.status() >= 400 && out.failed.length < 20 && sameSite(new URL(r.url()).hostname, siteHost)) out.failed.push({ url: r.url().slice(0, 300), status: r.status() });
      } catch { /* ignore */ }
    });
    const res = await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    if (!res) throw new Error('no response');
    out.status = res.status();
    out.finalUrl = res.url();
    out.contentType = res.headers()['content-type'] ?? null;
    // the page itself failing isn't one of its requests failing
    out.failed = out.failed.filter((f) => f.url !== out.finalUrl.slice(0, 300));
    if (!/text\/html|xhtml/i.test(out.contentType ?? '') || out.status >= 400) return out;
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    if (opts.extract !== false) {
      out.data = await page.evaluate<Extracted>(EXTRACT);
      // a single-page app that sends signed-out visitors to /login does it in the page, not with an HTTP redirect
      if (out.data.href) out.finalUrl = out.data.href;
    }
    // a screenshot shows the page, not its cookie banner
    if (opts.screenshot && await acceptCookies(page, { tries: consent.accepted ? 1 : 2 })) consent.accepted = true;
    if (opts.screenshot && opts.focus) await page.evaluate<boolean>(focusScript(opts.focus)).catch(() => false);
    if (opts.screenshot) out.screenshot = await page.screenshot({ type: 'jpeg', quality: 55 });
  } catch (err) {
    out.error = String((err as Error)?.message ?? err).slice(0, 300);
  } finally {
    out.loadMs = Date.now() - started;
    await page?.close().catch(() => undefined);
  }
  return out;
}

/**
 * Scrolls the innermost element whose text contains `want` (its first 80 characters, spaces and case aside) to a
 * quarter of the way down the window; whether it found one. Plain JavaScript in a string, like EXTRACT.
 */
export const focusScript = (want: string) => `((want) => {
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const w = norm(want).slice(0, 80);
  const has = (el) => !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) && norm(el.innerText || el.textContent).includes(w);
  if (!w || !document.body || !has(document.body)) return false;
  let el = document.body;
  for (let next; (next = [...el.children].find(has)); ) el = next;
  window.scrollTo(0, Math.max(0, el.getBoundingClientRect().top + window.scrollY - window.innerHeight / 4));
  return true;
})(${JSON.stringify(want)})`;

const MAX_REDIRECTS = 5;

/**
 * Fetches a URL without the browser (robots.txt, sitemaps, llms.txt, checking links), following redirects itself so
 * every hop is checked to be public. Text bodies only, cut at `maxBytes`. Never throws: status 0 when it failed.
 */
export const fetchText: FetchText = async (url, opts = {}) => {
  const dns = new Map<string, Promise<boolean>>();
  const maxBytes = opts.maxBytes ?? 2_000_000;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { status: 0, finalUrl: url, contentType: null, text: null };
  }
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || !(await publicAddress(u.hostname, dns))) break;
      const res = await fetch(u, {
        method: opts.method ?? 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; WGO-SiteReview/1.0)', accept: 'text/html,application/xml,text/plain,*/*' },
      });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        u = new URL(loc, u);
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
      const contentType = res.headers.get('content-type');
      let text: string | null = null;
      if (opts.method !== 'HEAD' && res.body) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let n = 0;
        while (n < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          n += value.byteLength;
        }
        await reader.cancel().catch(() => undefined);
        text = Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
      }
      return { status: res.status, finalUrl: u.href, contentType, text };
    }
  } catch { /* falls through */ }
  return { status: 0, finalUrl: u.href, contentType: null, text: null };
};
