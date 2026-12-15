import { createHash } from 'node:crypto';
import type { CompetitorPage, CompetitorPageRole } from '../../contract';
import { pagePath, parseRobots, SIGN_IN_PATH } from '../siteReview/crawl';

/**
 * The parts of a competitor check that don't need the network or the model (check.ts runs them): which pages to read,
 * a page's text as segments (sentences and blocks), what changed between two reads of a page, and the prices a page
 * shows. Deterministic, so a page that didn't change reads as unchanged and costs nothing.
 */

/** A page's kind, from its path; the order is the order pages are picked in. */
const ROLES: Array<[CompetitorPageRole, RegExp]> = [
  ['pricing', /(^|[/_-])(pric(e|es|ing)|plans?|priser|preise|tarif(s|e)?|precios|abonnemang|subscriptions?|buy)([/_.-]|$)/i],
  ['features', /(^|[/_-])(features?|products?|solutions?|platform|how-it-works|tour|capabilit(y|ies)|services?|tjanster|funktion(er|en)?|collections?|shop|store|catalog(ue)?|use-cases?|workshops?|courses?)([/_.-]|$)/i],
  ['integrations', /(^|[/_-])(integrations?|apps|marketplace|partners?|plugins?|extensions?|connect(ors)?|ecosystem)([/_.-]|$)/i],
  ['news', /(^|[/_-])(blog|news|changelog|releases?|release-notes|updates|whats-new|what-s-new|press|announcements?|nyheter|journal)([/_.-]|$)/i],
  ['customers', /(^|[/_-])(customers?|case-stud(y|ies)|stories|testimonials?|reviews|kunder|clients|showcase|success)([/_.-]|$)/i],
  ['compare', /(^|[/_-])(vs|versus|compare|comparison|alternatives?)([/_.-]|$)/i],
  ['about', /(^|[/_-])(about(-us)?|company|om-oss|uber-uns|who-we-are|mission|security|trust|sustainability|hallbarhet)([/_.-]|$)/i],
];
/** Paths that are never about the business: legal text, accounts, carts, feeds and search. */
const SKIP = /(^|\/)(privacy|cookies?|terms|legal|imprint|impressum|gdpr|careers?|jobs|cart|checkout|basket|account|my-account|wp-admin|wp-json|feed|rss|search|tag|tags|category|author|page\/\d+)(\/|$)/i;
const ASSET = /\.(pdf|zip|jpe?g|png|gif|webp|avif|svg|ico|mp4|webm|mp3|css|js|json|xml|txt|rss|atom|woff2?)$/i;

export function roleOf(path: string): CompetitorPageRole {
  if (path === '/' || path === '') return 'home';
  const p = path.split('?')[0].toLowerCase();
  // a localized home page ("/en", "/sv-se")
  if (/^\/[a-z]{2}(-[a-z]{2})?$/.test(p)) return 'home';
  return ROLES.find(([, re]) => re.test(p))?.[0] ?? 'other';
}

/** Index pages (one segment deep) say more about a business than a single post; within a role, shorter paths first. */
const depth = (p: string) => p.split('?')[0].split('/').filter(Boolean).length;
const ROLE_ORDER: CompetitorPageRole[] = ['pricing', 'features', 'integrations', 'news', 'customers', 'compare', 'about'];
/** At most this many pages of each role, so a shop's 300 product pages don't crowd out its pricing. */
const PER_ROLE: Partial<Record<CompetitorPageRole, number>> = { pricing: 2, features: 3, integrations: 2, news: 2, customers: 2, compare: 2, about: 1 };

export function readable(path: string, disallow: string[] = []): boolean {
  const p = path.split('?')[0];
  return !SKIP.test(p) && !ASSET.test(p) && !SIGN_IN_PATH.test(p) && !disallow.some((d) => d !== '/' && p.startsWith(d)) && path.length <= 300;
}

/** The pages of a role-ordered pick from `candidates`, at most PER_ROLE of each role, besides those `taken`. */
function byRole(candidates: string[], taken: Set<string>, limit: number): string[] {
  const out: string[] = [];
  const count = new Map<CompetitorPageRole, number>();
  for (const role of ROLE_ORDER) {
    const of = candidates.filter((p) => !taken.has(p) && roleOf(p) === role).sort((a, b) => depth(a) - depth(b) || a.length - b.length || a.localeCompare(b));
    for (const p of of) {
      if (out.length >= limit || (count.get(role) ?? 0) >= (PER_ROLE[role] ?? 1)) break;
      out.push(p);
      taken.add(p);
      count.set(role, (count.get(role) ?? 0) + 1);
    }
  }
  return out;
}

export interface Planned { path: string; role: CompetitorPageRole; chosenBy: CompetitorPage['chosenBy'] }

export interface PlanInput {
  pinned: string[]; // the owner's paths
  kept: string[]; // the paths the competitor's last check read successfully, in its order
  sitemap: string[]; // paths in their sitemap now
  previousSitemap: string[] | null; // in their sitemap at the last check (null: no last check, or it had none)
  links: string[]; // paths the home page links to
  robots: string | null;
  maxPages: number;
}

/** Paths new in the sitemap since the last check that say something about the business, the most telling first. */
export function newPaths(sitemap: string[], previous: string[] | null, disallow: string[] = []): string[] {
  if (!previous?.length) return [];
  const before = new Set(previous);
  const fresh = sitemap.filter((p) => !before.has(p) && readable(p, disallow));
  // a sitemap that was rebuilt (most of it new) says nothing about what the business added
  if (fresh.length > Math.max(50, sitemap.length / 2)) return [];
  const rank = (p: string) => { const r = roleOf(p); return r === 'other' ? ROLE_ORDER.length : ROLE_ORDER.indexOf(r); };
  return fresh.sort((a, b) => rank(a) - rank(b) || depth(a) - depth(b) || a.localeCompare(b));
}

/**
 * Which pages to read, at most maxPages: the owner's, the home page, the pages the last check read (so each check
 * compares the same pages), up to 3 pages new in the sitemap, then pages of each role from the sitemap, else from the
 * home page's links.
 */
export function planPages(i: PlanInput): Planned[] {
  const { disallow } = parseRobots(i.robots);
  const out: Planned[] = [];
  const taken = new Set<string>();
  const add = (path: string, chosenBy: Planned['chosenBy']) => {
    if (out.length >= i.maxPages || taken.has(path)) return;
    taken.add(path);
    out.push({ path, role: roleOf(path), chosenBy });
  };
  for (const p of i.pinned) add(p, 'pinned');
  add('/', 'home');
  for (const p of i.kept) if (readable(p, disallow) || p === '/') add(p, 'kept');
  for (const p of newPaths(i.sitemap, i.previousSitemap, disallow).slice(0, 3)) add(p, 'new');
  const room = () => i.maxPages - out.length;
  if (room() > 0) for (const p of byRole(i.sitemap.filter((p) => readable(p, disallow)), new Set(taken), room())) add(p, 'sitemap');
  if (room() > 0) for (const p of byRole(i.links.filter((p) => readable(p, disallow)), new Set(taken), room())) add(p, 'link');
  return out;
}

// ---------------------------------------------------------------- a page's text

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', euro: '€', pound: '£', copy: '©', reg: '®', trade: '™', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
export function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export interface PageText {
  title: string | null;
  description: string | null;
  headings: string[];
  text: string; // blocks on their own lines, at most MAX_TEXT characters
  links: string[]; // absolute URLs
}
export const MAX_TEXT = 20_000;

const one = (s: string | undefined | null) => (s ? decode(s).replace(/\s+/g, ' ').trim() || null : null);

/** What a page's HTML says, without running its scripts: blocks (paragraphs, list items, headings, cells) on their own lines. */
export function htmlText(html: string, url: string): PageText {
  const title = one(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]);
  const description = one(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1]
    ?? /<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i.exec(html)?.[1]);
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|iframe)[\s>][\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(head)[\s>][\s\S]*?<\/head\s*>/i, ' ');
  const headings = [...body.matchAll(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1\s*>/gi)].map((m) => one(m[2].replace(/<[^>]+>/g, ' '))).filter((h): h is string => !!h).slice(0, 80);
  const links: string[] = [];
  for (const m of body.matchAll(/<a\s[^>]*href=["']([^"'#]+)/gi)) {
    try {
      links.push(new URL(decode(m[1]), url).href);
    } catch { /* not a URL */ }
    if (links.length >= 400) break;
  }
  const text = decode(body
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/?(p|div|li|ul|ol|h[1-6]|tr|td|th|section|article|header|footer|nav|main|aside|blockquote|dd|dt|figcaption|button|label|option|summary|details|table)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .split('\n').map((l) => l.replace(/[ \t\f\v ]+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, MAX_TEXT);
  return { title, description, headings, text, links };
}

/** Pieces of text a diff compares: blocks, split into sentences; whitespace and case of quotes don't matter. */
export function segments(text: string): string[] {
  const out: string[] = [];
  for (const block of text.split('\n')) {
    for (const s of block.split(/(?<=[.!?])\s+(?=[\p{Lu}\d"“])/u)) {
      const t = s.replace(/\s+/g, ' ').trim();
      if (t.length >= 2 && out[out.length - 1] !== t) out.push(t.slice(0, 600));
    }
  }
  return out;
}

/** Text that changes on every visit without anything changing: dates, times, counters, copyright years, cookie banners. */
const NOISE = /^(©|copyright\b|\(c\)\s*\d{4})|\b(cookies?|consent)\b|^\d{1,2}[:.]\d{2}\b|^(updated|posted|published)\b|^\d+\s*(min(ute)?s?|hours?|days?)\s+(ago|read)\b|^\d{1,3}([ ,.]\d{3})*\+?$/i;
const isNoise = (s: string) => s.length < 4 || NOISE.test(s);

/** The fingerprint of a page's text: equal when nothing but noise changed. */
export function textHash(text: string): string {
  return createHash('sha1').update(segments(text).filter((s) => !isNoise(s)).join('\n')).digest('hex').slice(0, 20);
}

export interface TextDiff { removed: string[]; added: string[] }

/**
 * What differs between two reads of a page, by segment (longest common subsequence), leaving out noise. A long page
 * is cut to its first MAX_SEGMENTS segments either side.
 */
const MAX_SEGMENTS = 1500;
export function diffText(before: string, after: string): TextDiff {
  const a = segments(before).filter((s) => !isNoise(s)).slice(0, MAX_SEGMENTS);
  const b = segments(after).filter((s) => !isNoise(s)).slice(0, MAX_SEGMENTS);
  // trim the common start and end, then LCS over what's left
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const x = a.slice(start, endA), y = b.slice(start, endB);
  const n = x.length, m = y.length;
  if (!n || !m) return { removed: x, added: y };
  // too large for an LCS table: compare as sets
  if (n * m > 4_000_000) {
    const sa = new Set(x), sb = new Set(y);
    return { removed: x.filter((s) => !sb.has(s)), added: y.filter((s) => !sa.has(s)) };
  }
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const removed: string[] = [], added: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) removed.push(x[i++]); else added.push(y[j++]);
  }
  removed.push(...x.slice(i));
  added.push(...y.slice(j));
  // a segment that only moved isn't a change
  const ra = new Set(removed), aa = new Set(added);
  return { removed: removed.filter((s) => !aa.has(s)), added: added.filter((s) => !ra.has(s)) };
}

// ---------------------------------------------------------------- prices

const CUR = String.raw`(?:[$€£¥₹]|US\$|USD|EUR|GBP|SEK|NOK|DKK|CHF|AUD|CAD|kr\.?)`;
const NUM = String.raw`\d{1,3}(?:[  .,']\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const PER = String.raw`(?:\s?(?:\/|per\s|a\s|each\s)\s?(?:mo(?:nth)?|yr|year|år|månad|mån|user|seat|person|week|day|class|session|hour|h)\b)?`;
const PRICE = new RegExp(String.raw`(?:${CUR}\s?(?:${NUM})|(?:${NUM})\s?(?:${CUR}|:-))${PER}`, 'giu');

/** The prices a page shows, as written (whitespace evened out), each once, in page order; at most 40. */
export function prices(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PRICE)) {
    const p = m[0].replace(/[\s ]+/g, ' ').trim().replace(/\.$/, '');
    if (!/\d/.test(p) || out.includes(p)) continue;
    out.push(p);
    if (out.length >= 40) break;
  }
  return out;
}

/** Prices on a page that weren't there before, and ones that are gone; null when they're the same. */
export function priceChange(before: string[], after: string[]): { before: string[]; after: string[] } | null {
  const b = new Set(before), a = new Set(after);
  const gone = before.filter((p) => !a.has(p)), fresh = after.filter((p) => !b.has(p));
  return gone.length || fresh.length ? { before: gone, after: fresh } : null;
}

// ---------------------------------------------------------------- quotes

export const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[’‘`]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
const words = (s: string) => norm(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);

/**
 * Whether a quote is on the page: word for word (whitespace, case and quote marks aside), or nearly (at least 85% of
 * its words, in a quote of 6 words or more, are in one segment of the page).
 */
export function quoteOn(quote: string, text: string): boolean {
  const q = norm(quote);
  if (q.length < 4) return false;
  const t = norm(text);
  if (t.includes(q)) return true;
  const qw = words(quote);
  if (qw.length < 6) return false;
  return segments(text).some((s) => {
    const sw = new Set(words(s));
    return qw.filter((w) => sw.has(w)).length / qw.length >= 0.85;
  });
}

/** A URL's path on `origin`, or null when it's another site's. */
export const pathOn = (url: string, origin: string) => pagePath(url, origin);
