import type {
  LighthouseAudit, LighthouseFormFactor, LighthouseMetrics, LighthouseOverview, LighthousePage, LighthousePageDetail, LighthouseResult, LighthouseRun,
  LighthouseScores, LighthouseSettings, LighthouseSettingsInput,
} from '../api/contract';
import { compileGlobs, excluded } from '../lib/siteGlob';
import { hash, hex, rnd } from './rng';

/**
 * Mock Lighthouse (contract.ts "Lighthouse"): the demo project audits its most viewed pages daily on both devices,
 * with 60 days of deterministic history (a /products regression 9 days ago) and a sign-in page that is skipped.
 * Run now finishes a few seconds later, so the polling UI shows.
 */

export class LighthouseMockError extends Error { constructor(public status: number, m: string) { super(m); } }

const ORIGIN = 'https://shop.acme.example';
const DAY = 86400e3;
const RUN_MS = 6_000;
const MAX_PINNED = 10;

interface MockPage { id: string; url: string; path: string; source: 'top' | 'pinned'; views: number | null; redirectTo: string | null; requestedAt: number | null; createdAt: number }
export interface MockLighthouse { settings: LighthouseSettingsInput & { updatedBy: string | null; updatedAt: string | null }; pages: MockPage[] }

const TOP: Array<[path: string, views: number]> = [['/', 18420], ['/products', 9310], ['/pricing', 4120], ['/blog/spring-collection', 2210], ['/cart', 1980], ['/account', 1650]];
const strHash = (s: string) => [...s].reduce((h, c) => hash(h, c.charCodeAt(0)), 7);

export function seed(pid: string, now: number): MockLighthouse {
  const demo = pid === 'prj_demo';
  return {
    settings: { enabled: demo, topPages: 5, schedule: 'daily', formFactors: ['mobile', 'desktop'], exclude: ['/checkout/**'], updatedBy: demo ? 'you@acme.dev' : null, updatedAt: demo ? new Date(now - 60 * DAY).toISOString() : null },
    pages: demo ? [
      { id: 'lhp_pinned_sale', url: `${ORIGIN}/landing/spring-sale`, path: '/landing/spring-sale', source: 'pinned', views: null, redirectTo: null, requestedAt: null, createdAt: now - 20 * DAY },
      ...TOP.map(([path, views]) => ({
        id: `lhp_${hex(8, strHash(path))}`, url: ORIGIN + path, path, source: 'top' as const, views,
        redirectTo: path === '/account' ? `${ORIGIN}/login?next=%2Faccount` : null, requestedAt: null, createdAt: now - 60 * DAY,
      })),
    ] : [],
  };
}

// ---------------------------------------------------------------- deterministic results

/** Each page's daily run time: 06:00 UTC plus a few minutes per page. */
const runAt = (p: MockPage, day: number) => day * DAY + 6 * 3600e3 + (strHash(p.path) % 40) * 60e3;

function scoresAt(p: MockPage, ff: LighthouseFormFactor, t: number): { scores: LighthouseScores; metrics: LighthouseMetrics } {
  const h = strHash(p.path), d = Math.floor(t / DAY);
  const jitter = (k: number, span: number) => (rnd(h, d, k, ff === 'mobile' ? 1 : 2) - 0.5) * span;
  let perf = (ff === 'desktop' ? 93 : 72) - (h % 17) + jitter(1, 8);
  // a regression on /products 9 days ago (a hero video went in)
  if (p.path === '/products' && t > Date.now() - 9 * DAY) perf -= ff === 'mobile' ? 31 : 14;
  if (p.path === '/landing/spring-sale') perf -= 12;
  const clamp = (v: number) => Math.max(1, Math.min(100, Math.round(v)));
  const performance = clamp(perf);
  const slow = (100 - performance) / 100;
  const m = ff === 'mobile' ? 1 : 0.38;
  return {
    scores: { performance, accessibility: clamp(91 - (h % 9) + jitter(2, 3)), bestPractices: clamp(p.path === '/blog/spring-collection' ? 78 : 96), seo: clamp(p.path === '/cart' ? 69 : 92 + (h % 8)) },
    metrics: {
      lcp: Math.round((1600 + 5200 * slow + jitter(3, 300)) * m), fcp: Math.round((1100 + 2000 * slow) * m), cls: Number((0.02 + 0.2 * slow * rnd(h, 9)).toFixed(3)),
      tbt: Math.round((60 + 900 * slow + jitter(4, 60)) * m), si: Math.round((1900 + 4000 * slow) * m), ttfb: Math.round(180 + 220 * rnd(h, 5)),
    },
  };
}

const A = (category: LighthouseAudit['category'], id: string, title: string, description: string, extra: Partial<LighthouseAudit> = {}): LighthouseAudit => ({
  id, category, title, description, score: 0, displayValue: null, weight: 0, savingsMs: null, savingsBytes: null, items: [], ...extra,
});

function auditsFor(p: MockPage, ff: LighthouseFormFactor, scores: LighthouseScores): LighthouseAudit[] {
  const out: LighthouseAudit[] = [];
  const slow = (100 - (scores.performance ?? 100)) / 100 * (ff === 'mobile' ? 1 : 0.5);
  if (scores.performance !== null && scores.performance < 90) {
    out.push(A('performance', 'lcp-discovery-insight', 'LCP request discovery', 'Optimize LCP by making the LCP image [discoverable](https://web.dev/articles/optimize-lcp#1_eliminate_resource_load_delay) from the HTML immediately, and [avoiding lazy-loading](https://web.dev/articles/lcp-lazy-loading).',
      { score: 0, savingsMs: Math.round(1800 * slow), items: [{ label: 'img.hero-image', url: null, snippet: '<img class="hero-image" loading="lazy" src="/media/hero-spring.webp" alt="Spring collection">', value: null }] }));
    out.push(A('performance', 'render-blocking-insight', 'Render blocking requests', 'Requests are blocking the page\'s initial render, which may delay LCP. [Deferring or inlining](https://web.dev/learn/performance/understanding-the-critical-path#render-blocking_resources) can move these network requests out of the critical path.',
      { score: 0, displayValue: `Est savings of ${Math.round(1300 * slow)} ms`, savingsMs: Math.round(1300 * slow), items: [{ label: null, url: `${ORIGIN}/assets/app-4f2a91.css`, snippet: null, value: '42 KiB' }, { label: null, url: 'https://fonts.googleapis.com/css2?family=Inter', snippet: null, value: '1 KiB' }] }));
    out.push(A('performance', 'unused-javascript', 'Reduce unused JavaScript', 'Reduce unused JavaScript and defer loading scripts until they are required to decrease bytes consumed by network activity. [Learn how to reduce unused JavaScript](https://developer.chrome.com/docs/lighthouse/performance/unused-javascript/).',
      { score: 0.5, displayValue: 'Est savings of 184 KiB', savingsBytes: 188_000, items: [{ label: null, url: `${ORIGIN}/assets/vendor-91bc.js`, snippet: null, value: '121 KiB to save' }, { label: null, url: 'https://www.googletagmanager.com/gtm.js?id=GTM-ACME', snippet: null, value: '63 KiB to save' }] }));
    if (p.path === '/products') {
      out.push(A('performance', 'image-delivery-insight', 'Improve image delivery', 'Reducing the download time of images can improve the perceived load time of the page and LCP. [Learn more about optimizing image size](https://developer.chrome.com/docs/performance/insights/image-delivery)',
        { score: 0, displayValue: 'Est savings of 2,310 KiB', savingsBytes: 2_365_000, savingsMs: 2100, items: [{ label: 'video.hero-loop', url: `${ORIGIN}/media/hero-loop.mp4`, snippet: '<video class="hero-loop" autoplay muted playsinline>', value: '1.9 MiB to save' }] }));
    }
  }
  if ((scores.accessibility ?? 100) < 100) {
    out.push(A('accessibility', 'color-contrast', 'Background and foreground colors do not have a sufficient contrast ratio.', 'Low-contrast text is difficult or impossible for many users to read. [Learn how to provide sufficient color contrast](https://dequeuniversity.com/rules/axe/4.11/color-contrast).',
      { weight: 7, items: [{ label: 'Free shipping over $50', url: null, snippet: '<p class="promo-banner__text">', value: null }, { label: 'View details', url: null, snippet: '<a class="link-muted" href="/shipping">', value: null }] }));
    out.push(A('accessibility', 'button-name', 'Buttons do not have an accessible name', 'When a button doesn\'t have an accessible name, screen readers announce it as "button", making it unusable for users who rely on screen readers. [Learn how to make buttons more accessible](https://dequeuniversity.com/rules/axe/4.11/button-name).',
      { weight: 10, items: [{ label: 'header > div.nav-actions > button.icon-btn', url: null, snippet: '<button class="icon-btn" data-action="search">', value: null }] }));
  }
  if ((scores.bestPractices ?? 100) < 90) {
    out.push(A('best-practices', 'errors-in-console', 'Browser errors were logged to the console', 'Errors logged to the console indicate unresolved problems. [Learn more about this errors in console diagnostic audit](https://developer.chrome.com/docs/lighthouse/best-practices/errors-in-console/)',
      { weight: 1, items: [{ label: "TypeError: Cannot read properties of undefined (reading 'price')", url: `${ORIGIN}/assets/app-4f2a91.js`, snippet: null, value: null }] }));
  }
  if ((scores.seo ?? 100) < 90) {
    out.push(A('seo', 'link-text', 'Links do not have descriptive text', 'Descriptive link text helps search engines understand your content. [Learn how to make links more accessible](https://developer.chrome.com/docs/lighthouse/seo/link-text/).',
      { weight: 1, displayValue: '3 links found', items: [{ label: 'click here', url: `${ORIGIN}/returns`, snippet: null, value: null }, { label: 'more', url: `${ORIGIN}/blog`, snippet: null, value: null }] }));
    out.push(A('seo', 'canonical', 'Document does not have a valid `rel=canonical`', 'Canonical links suggest which URL should be shown in search results. [Learn more about canonical links](https://developer.chrome.com/docs/lighthouse/seo/canonical/).',
      { weight: 1, displayValue: 'Points to another hreflang location', items: [] }));
  }
  return out;
}

/** The last run before `now` (the daily schedule, or a finished Run now). */
function lastRun(p: MockPage, now: number): number | null {
  if (p.redirectTo) return runAt(p, Math.floor(now / DAY) - 1);
  const today = runAt(p, Math.floor(now / DAY));
  let t = today <= now ? today : runAt(p, Math.floor(now / DAY) - 1);
  if (t < p.createdAt) t = 0;
  if (p.requestedAt && p.requestedAt + RUN_MS <= now) t = Math.max(t, p.requestedAt + RUN_MS);
  return t || null;
}

function result(p: MockPage, ff: LighthouseFormFactor, t: number): LighthouseResult {
  const { scores, metrics } = scoresAt(p, ff, t);
  return { formFactor: ff, ranAt: new Date(t).toISOString(), finalUrl: p.url, scores, metrics, error: null };
}

function toPage(s: MockLighthouse, p: MockPage, ff: LighthouseFormFactor, now: number): LighthousePage {
  const last = lastRun(p, now);
  const pending = !p.redirectTo && !!p.requestedAt && p.requestedAt + RUN_MS > now;
  const today = Math.floor(now / DAY);
  return {
    id: p.id, url: p.url, path: p.path, source: p.source, views: p.views, redirectTo: p.redirectTo,
    requestedAt: p.requestedAt ? new Date(p.requestedAt).toISOString() : null, lastRunAt: last ? new Date(last).toISOString() : null, pending,
    results: p.redirectTo || !last ? [] : s.settings.formFactors.map((f) => result(p, f, last)),
    trend: Array.from({ length: 30 }, (_, i) => {
      const t = runAt(p, today - 29 + i);
      return p.redirectTo || t > now || t < p.createdAt ? null : scoresAt(p, ff, t).scores.performance;
    }),
  };
}

const settingsOut = (s: MockLighthouse, fixAgent: boolean): LighthouseSettings => ({ ...s.settings, origin: ORIGIN, maxPinned: MAX_PINNED, fixAgent });

// ---------------------------------------------------------------- the API

export function lighthouseApi(s: MockLighthouse, owner: boolean, email: string, method: string, parts: string[], body: unknown, qp: (k: string) => string | undefined, now = Date.now(), fixAgent = false): unknown {
  const [, , , what, id] = parts;
  const ff = (qp('formFactor') === 'desktop' ? 'desktop' : 'mobile') as LighthouseFormFactor;
  const needOwner = () => { if (!owner) throw new LighthouseMockError(403, 'Only project owners can do that'); };
  const find = () => { const p = s.pages.find((x) => x.id === id); if (!p) throw new LighthouseMockError(404, 'Page not found'); return p; };

  if (!what && method === 'GET') {
    const pages = [...s.pages].sort((a, b) => Number(!!a.redirectTo) - Number(!!b.redirectTo) || (a.source === b.source ? 0 : a.source === 'pinned' ? -1 : 1) || (b.views ?? 0) - (a.views ?? 0));
    const next = s.settings.enabled && pages.length ? Math.min(...pages.filter((p) => !p.redirectTo).map((p) => runAt(p, Math.floor(now / DAY) + (runAt(p, Math.floor(now / DAY)) <= now ? 1 : 0)))) : null;
    return { settings: settingsOut(s, fixAgent), pages: pages.map((p) => toPage(s, p, ff, now)), nextRunAt: next ? new Date(next).toISOString() : null } satisfies LighthouseOverview;
  }
  if (what === 'settings' && method === 'PATCH') {
    needOwner();
    const b = (body ?? {}) as Partial<LighthouseSettingsInput>;
    if (b.topPages !== undefined && (!Number.isInteger(b.topPages) || b.topPages < 0 || b.topPages > 20)) throw new LighthouseMockError(400, 'topPages must be a whole number from 0 to 20');
    if (b.formFactors !== undefined && !b.formFactors.length) throw new LighthouseMockError(400, 'formFactors must be mobile, desktop or both');
    Object.assign(s.settings, b, { updatedBy: email, updatedAt: new Date(now).toISOString() });
    // the top pages again: the first topPages of TOP that aren't excluded (/account redirects, so it doesn't count)
    const globs = compileGlobs(s.settings.exclude);
    const want: string[] = [];
    for (const [path] of TOP) {
      if (want.filter((x) => x !== '/account').length >= s.settings.topPages) break;
      if (!excluded(path, globs)) want.push(path);
    }
    const keep = s.pages.filter((p) => p.source === 'pinned' || want.includes(p.path));
    for (const path of want) {
      if (keep.some((p) => p.source === 'top' && p.path === path)) continue;
      const fresh = seed('prj_demo', now).pages.find((p) => p.path === path)!;
      keep.push({ ...fresh, createdAt: now, requestedAt: now });
    }
    s.pages = keep;
    return settingsOut(s, fixAgent);
  }
  if (what === 'pages' && !id && method === 'POST') {
    needOwner();
    const url = String((body as { url?: string })?.url ?? '').trim();
    if (!/^https?:\/\/[^/]+\.[^/]+/i.test(url)) throw new LighthouseMockError(400, 'URL must be a public http or https address');
    if (s.pages.some((p) => p.source === 'pinned' && p.url === url)) throw new LighthouseMockError(409, 'That URL is already pinned');
    if (s.pages.filter((p) => p.source === 'pinned').length >= MAX_PINNED) throw new LighthouseMockError(400, `A project can pin at most ${MAX_PINNED} URLs`);
    const p: MockPage = { id: 'lhp_' + hex(8, now), url, path: new URL(url).pathname.replace(/\/+$/, '') || '/', source: 'pinned', views: null, redirectTo: null, requestedAt: now, createdAt: now };
    s.pages.push(p);
    return toPage(s, p, ff, now);
  }
  if (what === 'pages' && id && method === 'DELETE') {
    needOwner();
    const p = find();
    if (p.source !== 'pinned') throw new LighthouseMockError(400, 'Top pages follow traffic: leave one out with an exclude pattern instead');
    s.pages = s.pages.filter((x) => x.id !== id);
    return { ok: true };
  }
  if (what === 'pages' && id && method === 'GET') {
    const p = find();
    const page = toPage(s, p, ff, now);
    const latest = page.results.find((r) => r.formFactor === ff);
    const history: LighthouseRun[] = [];
    if (!p.redirectTo) {
      for (let d = Math.floor(now / DAY) - 89; d <= Math.floor(now / DAY); d++) {
        const t = runAt(p, d);
        if (t > now || t < p.createdAt) continue;
        const { scores, metrics } = scoresAt(p, ff, t);
        history.push({ t: new Date(t).toISOString(), scores, metrics, error: null });
      }
    }
    return { page, report: latest ? { ...latest, audits: auditsFor(p, ff, latest.scores) } : null, history } satisfies LighthousePageDetail;
  }
  if (what === 'run' && method === 'POST') {
    if (!s.settings.enabled) throw new LighthouseMockError(409, 'Lighthouse is off for this project');
    const pageId = (body as { pageId?: string })?.pageId;
    const one = pageId ? s.pages.find((p) => p.id === pageId) : null;
    if (pageId && !one) throw new LighthouseMockError(404, 'Page not found');
    const targets = (one ? [one] : s.pages).filter((p) => !p.redirectTo && !(p.requestedAt && p.requestedAt + RUN_MS > now));
    for (const p of targets) p.requestedAt = now;
    return { queued: targets.length };
  }
  throw new LighthouseMockError(405, 'Method not allowed');
}
