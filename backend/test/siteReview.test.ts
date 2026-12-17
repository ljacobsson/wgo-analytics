import { describe, expect, it } from 'vitest';
import { isWgoRequest, sameSite, type Extracted, type FetchText, type RenderedPage, type SiteBrowser } from '../src/lib/siteReview/browser';
import { runChecks } from '../src/lib/siteReview/checks';
import { crawlSite, pagePath, parseRobots, sitemapLocs, type CrawlSnapshot, type PageSnapshot } from '../src/lib/siteReview/crawl';
import { compileGlobs, excluded, validGlobs } from '../src/lib/siteReview/glob';
import type { PageTraffic } from '../src/lib/siteReview/traffic';
import { lastSlot, nextSlot } from '../src/lib/siteReviews';
import { SITE_FINDING_CATEGORIES } from '../src/contract';

describe('exclude globs', () => {
  const ex = (pattern: string, path: string) => excluded(path, compileGlobs([pattern]));
  it('matches folders, segments and queries', () => {
    expect(ex('/blog/**', '/blog')).toBe(true);
    expect(ex('/blog/**', '/blog/2024/hello')).toBe(true);
    expect(ex('/blog/**', '/blogs')).toBe(false);
    expect(ex('/tag/*', '/tag/shoes')).toBe(true);
    expect(ex('/tag/*', '/tag/shoes/red')).toBe(false);
    expect(ex('*?page=*', '/blog?page=2')).toBe(true);
    expect(ex('*?page=*', '/blog')).toBe(false);
    expect(ex('/admin', '/admin')).toBe(true);
    expect(ex('/admin', '/admin/users')).toBe(false);
    expect(ex('/a.b', '/axb')).toBe(false);
  });
  it('refuses patterns that leave out everything', () => {
    expect(() => validGlobs(['/**'])).toThrow(/every page/);
    expect(() => validGlobs(['/a b'])).toThrow(/space/);
    expect(validGlobs([' /blog/** ', '/blog/**', ''])).toEqual(['/blog/**']);
  });
});

describe('page paths', () => {
  const o = 'https://www.example.com';
  it('normalizes URLs on the site', () => {
    expect(pagePath('https://www.example.com/pricing/', o)).toBe('/pricing');
    expect(pagePath('https://example.com/pricing#plans', o)).toBe('/pricing');
    expect(pagePath('/blog?utm_source=x&page=2&gclid=1', o)).toBe('/blog?page=2');
    expect(pagePath('https://www.example.com', o)).toBe('/');
    expect(pagePath('https://other.com/', o)).toBeNull();
    expect(pagePath('mailto:a@b.c', o)).toBeNull();
  });
  it('treats www and the bare host as one site', () => {
    expect(sameSite('example.com', 'www.example.com')).toBe(true);
    expect(sameSite('shop.example.com', 'www.example.com')).toBe(false);
  });
  it('recognizes WGO’s own script and beacons', () => {
    expect(isWgoRequest(new URL('https://d1.cloudfront.net/sdk/v1/wgo.js'), 'example.com')).toBe(true);
    expect(isWgoRequest(new URL('https://abc.execute-api.eu-west-1.amazonaws.com/ingest'), 'example.com')).toBe(true);
    expect(isWgoRequest(new URL('https://example.com/ingest'), 'example.com')).toBe(false);
    expect(isWgoRequest(new URL('https://example.com/app.js'), 'example.com')).toBe(false);
    // flags and experiments too: pages render as the site is, without them
    expect(isWgoRequest(new URL('https://d1.cloudfront.net/sdk/v1/wgo-flags.js'), 'example.com')).toBe(true);
    expect(isWgoRequest(new URL('https://d1.cloudfront.net/flags/config?k=wk_1'), 'example.com')).toBe(true);
  });
});

describe('robots and sitemaps', () => {
  it('reads sitemaps and the disallow rules for every crawler', () => {
    const r = parseRobots('User-agent: Googlebot\nDisallow: /g\n\nUser-agent: *\nDisallow: /admin # private\nSitemap: https://x.com/s.xml');
    expect(r).toEqual({ sitemaps: ['https://x.com/s.xml'], disallow: ['/admin'] });
  });
  it('reads urlsets and sitemap indexes', () => {
    expect(sitemapLocs('<urlset><url><loc>https://x.com/a?b=1&amp;c=2</loc></url><url><loc><![CDATA[https://x.com/b]]></loc></url></urlset>').pages)
      .toEqual(['https://x.com/a?b=1&c=2', 'https://x.com/b']);
    expect(sitemapLocs('<sitemapindex><sitemap><loc>https://x.com/s1.xml</loc></sitemap></sitemapindex>')).toEqual({ pages: [], sitemaps: ['https://x.com/s1.xml'] });
  });
});

const data = (o: Partial<Extracted> = {}): Extracted => ({
  title: 'A page title that is fine', description: 'A description of the page that is long enough to pass the minimum length.', canonical: null,
  robots: null, lang: 'en', viewport: 'width=device-width', og: {}, jsonLd: ['Organization'], headings: [{ level: 1, text: 'Hello' }], links: [],
  images: [], unlabeled: [], ctas: [], pageHeight: 2000, viewportHeight: 800, heavy: [], totalKb: 500, text: 'Hello world', words: 2, href: '', passwordField: false, ...o,
});

describe('crawlSite', () => {
  const site: Record<string, { status: number; data?: Extracted }> = {
    '/': { status: 200, data: data({ links: [{ href: 'https://ex.com/about', text: 'About' }, { href: 'https://ex.com/blog/1', text: 'Post' }, { href: 'https://ex.com/gone', text: 'Old' }] }) },
    '/pricing': { status: 200, data: data({ title: 'Pricing' }) },
    '/about': { status: 200, data: data({ title: 'About' }) },
    '/blog/1': { status: 200, data: data({ title: 'Post' }) },
  };
  const rendered: string[] = [];
  const browser = async (): Promise<SiteBrowser> => ({
    async render(url, opts) {
      const path = new URL(url).pathname;
      if (!opts?.mobile) rendered.push(path);
      const p = site[path];
      return { status: p?.status ?? 404, finalUrl: url, contentType: 'text/html', data: p?.data ?? null, consoleErrors: [], failed: [], loadMs: 10, screenshot: opts?.screenshot ? new Uint8Array([1]) : null, error: null } satisfies RenderedPage;
    },
    async close() {},
  });
  const fetchText: FetchText = async (url) => {
    if (url.endsWith('/robots.txt')) return { status: 200, finalUrl: url, contentType: 'text/plain', text: 'Sitemap: https://ex.com/sm.xml' };
    if (url.endsWith('/sm.xml')) return { status: 200, finalUrl: url, contentType: 'application/xml', text: '<urlset><url><loc>https://ex.com/pricing</loc></url><url><loc>https://ex.com/admin/x</loc></url></urlset>' };
    if (url.endsWith('/gone')) return { status: 404, finalUrl: url, contentType: 'text/html', text: null };
    return { status: 404, finalUrl: url, contentType: 'text/html', text: null };
  };

  it('renders traffic first, then sitemap and links, skipping exclusions, and finds broken links', async () => {
    rendered.length = 0;
    const shots: string[] = [];
    const snap = await crawlSite(browser, fetchText, {
      origin: 'https://ex.com', exclude: ['/admin/**', '/blog/**'], maxPages: 10, traffic: new Map([['/pricing', 50], ['/', 20]]),
      deadline: Date.now() + 10_000, screenshots: 1, concurrency: 1,
      saveImage: async (path, device) => { shots.push(`${path}:${device}`); return `k/${path}/${device}`; },
    });
    expect(rendered).toEqual(['/pricing', '/', '/about', '/gone']); // /blog/1 and /admin/x are excluded
    expect(snap.sitemaps).toEqual(['https://ex.com/sm.xml']);
    expect(snap.broken).toEqual([{ from: '/', to: '/gone', status: 404 }]);
    expect(shots.sort()).toEqual(['/:desktop', '/:mobile', '/pricing:desktop', '/pricing:mobile']);
    expect(snap.pages.find((p) => p.path === '/pricing')!.views).toBe(50);
  });

  it('marks pages behind a sign-in, which use none of the page budget and get no checks', async () => {
    const pages: Record<string, { finalUrl?: string; data: Extracted }> = {
      '/': { data: data({ links: ['/app/projects', '/account', '/login', '/pricing'].map((p) => ({ href: `https://ex.com${p}`, text: p })) }) },
      '/app/projects': { finalUrl: 'https://ex.com/login?next=%2Fapp%2Fprojects', data: data({ title: 'Sign in', passwordField: true, description: null }) }, // a JavaScript redirect
      '/account': { data: data({ title: 'Sign in', passwordField: true, description: null }) }, // a sign-in form in place
      '/login': { data: data({ title: 'Sign in', passwordField: true }) },
      '/pricing': { data: data({ title: 'Pricing' }) },
    };
    const b = async (): Promise<SiteBrowser> => ({
      async render(url) {
        const p = pages[new URL(url).pathname];
        return { status: p ? 200 : 404, finalUrl: p?.finalUrl ?? url, contentType: 'text/html', data: p?.data ?? null, consoleErrors: [], failed: [], loadMs: 1, screenshot: null, error: null };
      },
      async close() {},
    });
    const snap = await crawlSite(b, fetchText, { origin: 'https://ex.com', exclude: ['/admin/**'], maxPages: 3, traffic: new Map([['/app/projects', 900], ['/account', 500], ['/', 100]]), deadline: Date.now() + 10_000, screenshots: 0, concurrency: 1 });
    const by = Object.fromEntries(snap.pages.map((p) => [p.path, p]));
    expect(by['/app/projects']).toMatchObject({ finalPath: '/login?next=%2Fapp%2Fprojects', signIn: false });
    expect(by['/account'].signIn).toBe(true);
    // the two walled pages didn't count: three real pages were still read
    expect(snap.pages.filter((p) => !p.finalPath && !p.signIn).map((p) => p.path).sort()).toEqual(['/', '/login', '/pricing']);
    expect(by['/login'].signIn).toBe(false); // the sign-in page itself is a page like any other
    const keys = runChecks(snap, new Map(), SITE_FINDING_CATEGORIES).map((f) => f.path);
    expect(keys).not.toContain('/account');
    expect(keys).not.toContain('/app/projects');
  });

  it('starts one browser however many pages render at once', async () => {
    let launches = 0, closes = 0;
    const slow = async (): Promise<SiteBrowser> => {
      launches++;
      await new Promise((r) => setTimeout(r, 20)); // a cold start: the other workers ask meanwhile
      const real = await browser();
      return { render: real.render, close: async () => { closes++; } };
    };
    const snap = await crawlSite(slow, fetchText, { origin: 'https://ex.com', exclude: [], maxPages: 10, traffic: new Map([['/pricing', 50], ['/', 20], ['/about', 5]]), deadline: Date.now() + 10_000, screenshots: 0, concurrency: 3 });
    expect(snap.pages.length).toBeGreaterThan(2);
    expect([launches, closes]).toEqual([1, 1]);
  });

  it('reuses pages from a cached crawl', async () => {
    rendered.length = 0;
    const cached = new Map<string, PageSnapshot>([['/pricing', { path: '/pricing', url: 'https://ex.com/pricing', status: 200, source: 'traffic', views: 1, finalPath: null, data: data(), consoleErrors: [], failed: [], loadMs: 1, error: null, screenshots: {}, signIn: false }]]);
    await crawlSite(browser, fetchText, { origin: 'https://ex.com', exclude: [], maxPages: 2, traffic: new Map([['/pricing', 50]]), deadline: Date.now() + 10_000, screenshots: 0, reuse: cached, concurrency: 1 });
    expect(rendered).toEqual(['/']);
  });
});

describe('runChecks', () => {
  const page = (path: string, d: Partial<Extracted> | null, status = 200): PageSnapshot => ({
    path, url: `https://ex.com${path}`, status, source: 'link', views: 0, finalPath: null, data: d ? data(d) : null, consoleErrors: [], failed: [], loadMs: 1, error: null, screenshots: {}, signIn: false,
  });
  const snap = (pages: PageSnapshot[], o: Partial<CrawlSnapshot> = {}): CrawlSnapshot => ({ origin: 'https://ex.com', createdAt: '', robots: null, sitemaps: ['s'], sitemapPaths: 1, llmsTxt: 'x', pages, broken: [], ...o });
  const t = (path: string, views: number, vitals: Partial<PageTraffic['vitals']> = {}): [string, PageTraffic] => [path, {
    path, views, sessions: views, entries: 0, exits: 0, bounces: 0, mobile: 0, vitals: { samples: 0, lcp: null, inp: null, cls: null, ...vitals }, errors: 0, httpErrors: 0, rageClicks: 0, deadClicks: 0,
  }];

  it('reports missing and duplicate meta, language, alt text and a stale copyright year', () => {
    const out = runChecks(snap([
      page('/', { title: 'Same', lang: null, text: '© 2019-2023 Example AB', images: [{ src: 'https://ex.com/hero.png', alt: null, w: 800, h: 400, broken: false, visible: true }] }),
      page('/b', { title: 'Same', description: null }),
    ]), new Map([t('/', 100)]), SITE_FINDING_CATEGORIES, 2026);
    const keys = out.map((f) => f.key.replace(/^(title-duplicate:)\w+$/, '$1…')).sort();
    expect(keys).toEqual(['alt-missing:/', 'copyright-year:/', 'description-missing:/b', 'lang-missing:/', 'title-duplicate:…']);
    expect(out.find((f) => f.key.startsWith('title-duplicate:'))!.path).toBe('/'); // the most viewed of them
    const c = out.find((f) => f.key === 'copyright-year:/')!;
    expect([c.before, c.after]).toEqual(['© 2019-2023', '© 2019-2026']);
  });

  it('flags pages visitors reach that fail, broken links and slow vitals, only in enabled categories', () => {
    const s = snap([page('/', {}), page('/old', null, 404)], { broken: [{ from: '/', to: '/x', status: 404 }] });
    const traffic = new Map([t('/', 500, { samples: 100, lcp: 5200, inp: 150, cls: 0.02 }), t('/old', 30)]);
    const out = runChecks(s, traffic, SITE_FINDING_CATEGORIES);
    expect(out.find((f) => f.key === 'page-status:/old')?.severity).toBe('high');
    expect(out.find((f) => f.key === 'broken-link:/x')?.severity).toBe('high');
    expect(out.find((f) => f.key === 'vitals:/')?.severity).toBe('high');
    expect(runChecks(s, traffic, ['language']).length).toBe(0);
  });
});

describe('schedule slots', () => {
  const weekly = { schedule: 'weekly' as const, weekday: 1, monthday: 1, hour: 6, tz: 'Europe/Stockholm' };
  it('finds the next and last Monday 06:00 in the schedule’s time zone', () => {
    const now = Date.parse('2026-11-30T12:00:00Z'); // a Monday, 13:00 in Stockholm
    expect(new Date(nextSlot(weekly, now)!).toISOString()).toBe('2026-12-07T05:00:00.000Z');
    expect(new Date(lastSlot(weekly, now)!).toISOString()).toBe('2026-11-30T05:00:00.000Z');
    expect(lastSlot(weekly, now, 3600_000)).toBeNull();
  });
  it('handles monthly schedules and zones with odd offsets', () => {
    const now = Date.parse('2026-11-30T12:00:00Z');
    expect(new Date(nextSlot({ ...weekly, schedule: 'monthly', monthday: 3, tz: 'Asia/Kathmandu' }, now)!).toISOString()).toBe('2026-12-03T00:15:00.000Z');
    expect(nextSlot({ ...weekly, schedule: 'off' }, now)).toBeNull();
  });
  it('runs daily schedules every day at the hour', () => {
    const now = Date.parse('2026-11-30T12:00:00Z'); // 13:00 in Stockholm
    const daily = { ...weekly, schedule: 'daily' as const, hour: 3 };
    expect(new Date(nextSlot(daily, now)!).toISOString()).toBe('2026-12-01T02:00:00.000Z');
    expect(new Date(lastSlot(daily, now)!).toISOString()).toBe('2026-11-30T02:00:00.000Z');
    expect(new Date(nextSlot({ ...daily, hour: 14 }, now)!).toISOString()).toBe('2026-11-30T13:00:00.000Z');
  });
});
