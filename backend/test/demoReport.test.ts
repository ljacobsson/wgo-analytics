import { describe, expect, it } from 'vitest';
import type { DemoPublicReport } from '../src/contract';
import { findings, publicPath, publicReport, rate, runDetails } from '../src/lib/demo/report';
import { cardHtml, esc, missingPage, reportPage } from '../src/lib/demo/reportHtml';

const vit = (lcp: number | null, cls: number | null = 0.01, samples = 10) => ({ samples, lcp, fcp: lcp && lcp * 0.8, cls, inp: 90, ttfb: 150 });
const base = (over: Partial<DemoPublicReport> = {}): DemoPublicReport => ({
  host: 'shop.example.com', measuredAt: '2026-12-14T12:00:00.000Z', sessions: 14, pageviews: 40, pagesExplored: 12, clicks: 30,
  vitals: { all: vit(1200), desktop: vit(1000), mobile: vit(1500) },
  errors: 0, failedRequests: { total: 0, serverErrors: 0, clientErrors: 0, network: 0 }, brokenLinks: [], slowestPages: [], findings: [],
  visitors: [{ label: 'The explorer', device: 'desktop', pages: 8, left: 'Seen enough' }],
  ...over,
});

describe('paths in a public report', () => {
  it('drops the query and fragment', () => {
    expect(publicPath('/pricing?plan=pro&token=abc#faq')).toBe('/pricing');
    expect(publicPath('https://shop.example.com/a/b?x=1')).toBe('/a/b');
  });
  it('masks segments that look like ids, tokens or addresses', () => {
    expect(publicPath('/orders/123456/receipt')).toBe('/orders/…/receipt');
    expect(publicPath('/u/jane.doe@example.com')).toBe('/u/…');
    expect(publicPath('/s/550e8400-e29b-41d4-a716-446655440000')).toBe('/s/…');
    expect(publicPath('/reset/aB3dE5fG7hJ9kL1m')).toBe('/reset/…');
    expect(publicPath('/doc/deadbeefcafebabe')).toBe('/doc/…');
    expect(publicPath('/u/jane%40example.com')).toBe('/u/…');
  });
  it('keeps ordinary readable paths', () => {
    expect(publicPath('/blog/how-we-built-our-new-checkout')).toBe('/blog/how-we-built-our-new-checkout');
    expect(publicPath('/se/recipes/2026')).toBe('/se/recipes/2026');
    expect(publicPath('/')).toBe('/');
  });
  it('gives the same path when sanitized again', () => {
    for (const p of ['/orders/123456/receipt', '/se/products/aB3dE5fG7hJ9kL1m/', '/a b/ü']) expect(publicPath(publicPath(p))).toBe(publicPath(p));
    expect(publicPath(publicPath('/x/123456/'))).toBe('/x/…/');
  });
  it('is short', () => expect(publicPath('/' + 'abc-def/'.repeat(20)).length).toBeLessThanOrEqual(80));
});

describe('report findings', () => {
  it('rates with the Web Vitals thresholds', () => {
    expect(rate('lcp', 2500)).toBe('good');
    expect(rate('lcp', 2501)).toBe('needs-improvement');
    expect(rate('lcp', 4001)).toBe('poor');
    expect(rate('cls', 0.3)).toBe('poor');
    expect(rate('inp', null)).toBeNull();
  });
  it('says so when nothing is wrong', () => {
    expect(findings(base()).map((f) => f.id)).toEqual(['all-good']);
  });
  it('reports slow vitals, a slower phone, errors, failed requests and broken links', () => {
    const f = findings(base({
      vitals: { all: vit(4500, 0.3), desktop: vit(1500), mobile: vit(5200) },
      errors: 7, failedRequests: { total: 3, serverErrors: 1, clientErrors: 2, network: 0 },
      brokenLinks: [{ path: '/old', status: 404 }], slowestPages: [{ path: '/gallery', lcp: 6100, device: 'mobile' }],
    }));
    const ids = f.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining(['vital-lcp', 'vital-cls', 'mobile-slower', 'slowest-page', 'js-errors', 'failed-requests', 'broken-links']));
    expect(f.find((x) => x.id === 'vital-lcp')).toMatchObject({ severity: 'bad', title: expect.stringContaining('4.5 s') });
    expect(f.find((x) => x.id === 'broken-links')?.detail).toBe('/old (404)');
    expect(ids).not.toContain('all-good');
  });
  it('never comes from what the simulated visitors chose', () => {
    const a = findings(base({ visitors: [] }));
    const b = findings(base({ visitors: [{ label: 'The impatient visitor', device: 'desktop', pages: 1, left: 'A page was too slow' }] }));
    expect(a).toEqual(b);
  });
});

describe('the public version', () => {
  it('keeps only public fields, whatever else the report holds', () => {
    const r = base({ brokenLinks: [{ path: '/orders/99999?k=v', status: 404 }], slowestPages: [{ path: '/u/me@x.io', lcp: 3000, device: 'desktop' }] });
    const leaky = { ...r, errorsList: ['TypeError at https://shop.example.com/api?key=SECRET'], token: 'ks_secret', recordings: ['sess-1'] } as unknown as DemoPublicReport;
    const p = publicReport(leaky);
    const json = JSON.stringify(p);
    expect(json).not.toMatch(/SECRET|ks_secret|sess-1|errorsList|recordings|\?k=|me@x/);
    expect(p.brokenLinks).toEqual([{ path: '/orders/…', status: 404 }]);
    expect(Object.keys(p).sort()).toEqual(['brokenLinks', 'clicks', 'errors', 'failedRequests', 'findings', 'host', 'measuredAt', 'pagesExplored', 'pageviews', 'sessions', 'slowestPages', 'visitors', 'vitals']);
  });
  it('keeps what the run saw: each visitor’s pages and the broken ones, sanitized', () => {
    const d = runDetails({ visitors: [
      { visitor: 'explorer', pages: [{ path: '/', status: 200 }, { path: '/old?x=1', status: 404 }] },
      { visitor: 'explorer', pages: [{ path: '/about', status: 200 }] },
      { visitor: 'intruder', pages: [{ path: '/x', status: 500 }] },
    ] });
    expect(d).toEqual({ paths: { explorer: ['/', '/old', '/about'] }, broken: [{ path: '/old', status: 404 }] });
    expect(runDetails(null)).toEqual({ paths: {}, broken: [] });
  });
});

describe('the public page and card', () => {
  const evil = base({ host: '<script>alert(1)</script>.example', brokenLinks: [{ path: '/"><img src=x onerror=alert(1)>', status: 404 }] });
  const page = reportPage(publicReport(evil), { url: 'https://try.example/r/abc', imageUrl: 'https://try.example/r/abc/card.png', tryUrl: 'https://wgo-analytics.com/try/' });
  it('escapes everything it shows', () => {
    expect(page).not.toContain('<script>');
    expect(page).not.toMatch(/<img src=x/);
    expect(cardHtml(publicReport(evil))).not.toContain('<script>');
    expect(esc(`<a href="x">'&`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
  });
  it('has Open Graph tags, is not indexed, and links back to the demo', () => {
    expect(page).toContain('<meta property="og:image" content="https://try.example/r/abc/card.png">');
    expect(page).toContain('name="twitter:card" content="summary_large_image"');
    expect(page).toContain('<meta name="robots" content="noindex">');
    expect(page.match(/Try this on your own website/g)!.length).toBeGreaterThanOrEqual(2);
    expect(page).toContain('href="https://wgo-analytics.com/try/?ref=report"');
    expect(page).not.toMatch(/<script/i);
  });
  it('keeps observed and simulated apart', () => {
    expect(page.indexOf('Findings')).toBeLessThan(page.indexOf('What the simulated visitors did'));
    expect(page).toContain('not what real visitors prefer or how they convert');
  });
  it('has a page for missing reports', () => expect(missingPage('https://wgo-analytics.com/try/')).toContain('?ref=report'));
});
