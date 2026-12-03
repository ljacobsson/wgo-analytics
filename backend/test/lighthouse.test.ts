import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LighthouseAudit } from '../src/contract';
import { redirectedAway, validateSettings } from '../src/lib/lighthouse';
import { summarize, type Lhr } from '../src/lib/lighthouse/audit';
import { lighthouseChecks, plainDescription, type LighthousePageReport } from '../src/lib/siteReview/lighthouse';

// a real Lighthouse 13 mobile report, trimmed (passing audits without details) and with its hosts replaced by example.com
const LHR = JSON.parse(readFileSync(new URL('./fixtures/lighthouse-lhr.json', import.meta.url), 'utf8')) as Lhr;

describe('summarize', () => {
  const o = summarize(LHR);

  it('keeps the category scores 0-100 and the lab metrics', () => {
    expect(o.error).toBeNull();
    expect(o.finalUrl).toBe('https://example.com/');
    expect(o.scores).toEqual({ performance: 87, accessibility: 90, bestPractices: 77, seo: 92 });
    expect(o.metrics).toEqual({ lcp: 2796, fcp: 2796, cls: 0, tbt: 217, si: 3560, ttfb: 364 });
  });

  it('keeps failing audits with what they would save, grouped by category, and leaves out metrics and no-savings ones', () => {
    const ids = o.audits.map((a) => a.id);
    expect(ids).toContain('render-blocking-insight');
    expect(ids).toContain('color-contrast');
    expect(ids).toContain('link-text');
    // metric audits are the scores, not findings; an insight with nothing to save isn't a failure
    expect(ids).not.toContain('largest-contentful-paint');
    expect(ids).not.toContain('network-dependency-tree-insight');
    expect(o.audits.map((a) => a.category)).toEqual([...o.audits.map((a) => a.category)].sort((a, b) =>
      ['performance', 'accessibility', 'best-practices', 'seo'].indexOf(a) - ['performance', 'accessibility', 'best-practices', 'seo'].indexOf(b)));
    const rb = o.audits.find((a) => a.id === 'render-blocking-insight')!;
    expect(rb).toMatchObject({ category: 'performance', savingsMs: 1550 });
    expect(rb.displayValue).toMatch(/^Est savings of 1,540\sms$/); // Lighthouse puts a narrow no-break space before the unit
    expect(rb.items[0].url).toMatch(/^https:\/\/example\.com\//);
    const contrast = o.audits.find((a) => a.id === 'color-contrast')!;
    expect(contrast).toMatchObject({ category: 'accessibility', weight: 7 });
    expect(contrast.items[0]).toMatchObject({ label: 'Start course' });
    expect(contrast.items[0].snippet).toContain('<a ');
    expect(o.audits.find((a) => a.id === 'link-text')!.items[0].label).toBe('Learn more');
    // small enough for a jsonb column (a full report is ~1 MB)
    expect(JSON.stringify(o).length).toBeLessThan(64 * 1024);
  });

  it('reports a page that failed to load as an error without scores', () => {
    const r = summarize({ ...LHR, runtimeError: { code: 'ERRORED_DOCUMENT_REQUEST', message: 'Lighthouse was unable to reliably load the page (Status code: 404)' } });
    expect(r.error).toContain('Status code: 404');
    expect(r.scores.performance).toBeNull();
    expect(r.audits).toEqual([]);
  });
});

describe('settings', () => {
  const cur = { enabled: false, topPages: 5, schedule: 'daily' as const, formFactors: ['mobile' as const], exclude: [] };

  it('lays a partial input over the current settings', () => {
    expect(validateSettings({ enabled: true, formFactors: ['desktop', 'mobile'], exclude: ['/app/**'] }, cur))
      .toEqual({ enabled: true, topPages: 5, schedule: 'daily', formFactors: ['mobile', 'desktop'], exclude: ['/app/**'] });
  });

  it('refuses what it cannot run', () => {
    expect(() => validateSettings({ topPages: 21 }, cur)).toThrow('0 to 20');
    expect(() => validateSettings({ topPages: 2.5 }, cur)).toThrow('whole number');
    expect(() => validateSettings({ schedule: 'hourly' as never }, cur)).toThrow('daily or weekly');
    expect(() => validateSettings({ formFactors: [] }, cur)).toThrow('mobile, desktop or both');
    expect(() => validateSettings({ formFactors: ['tablet' as never] }, cur)).toThrow('mobile, desktop or both');
    expect(() => validateSettings({ enabled: 'yes' as never }, cur)).toThrow('true or false');
  });
});

describe('redirectedAway', () => {
  it('flags a page that ended up on another path, not a trailing slash or another host', () => {
    expect(redirectedAway({ path: '/account' }, 'https://example.com/login?next=/account')).toBe('https://example.com/login?next=/account');
    expect(redirectedAway({ path: '/docs' }, 'https://example.com/docs/')).toBeNull();
    expect(redirectedAway({ path: '/' }, 'https://www.example.com/')).toBeNull();
    expect(redirectedAway({ path: '/pricing' }, null)).toBeNull();
  });
});

describe('site review findings', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  const audit = (a: Partial<LighthouseAudit>): LighthouseAudit => ({
    id: 'x', category: 'performance', title: 'X', description: 'Do this. [Learn more about X](https://developer.chrome.com/docs/x).', score: 0, displayValue: null,
    weight: 0, savingsMs: null, savingsBytes: null, items: [], ...a,
  });
  const report = (r: Partial<LighthousePageReport>): LighthousePageReport => ({
    formFactor: 'mobile', ranAt: '2026-12-02T06:00:00Z', finalUrl: null, url: 'https://shop.test/pricing', path: '/pricing',
    scores: { performance: 50, accessibility: 80, bestPractices: 90, seo: 90 }, metrics: { lcp: null, fcp: null, cls: null, tbt: null, si: null, ttfb: null },
    error: null, audits: [], ...r,
  });
  const all = ['performance', 'accessibility', 'seo_geo'] as const;

  it('turns failing audits of crawled pages into findings with evidence and a fix', () => {
    const { findings, paths } = lighthouseChecks([report({
      audits: [
        audit({ id: 'render-blocking-insight', title: 'Render-blocking requests', savingsMs: 1550, displayValue: 'Est savings of 1,540 ms', items: [{ label: null, url: 'https://shop.test/app.css', snippet: null, value: null }] }),
        audit({ id: 'color-contrast', category: 'accessibility', title: 'Low contrast', weight: 7 }),
        audit({ id: 'image-alt', category: 'accessibility', title: 'Images without alt', weight: 10 }), // the crawl checks this already
        audit({ id: 'errors-in-console', category: 'best-practices', title: 'Console errors' }), // WGO sees real errors
        audit({ id: 'link-text', category: 'seo', title: 'Links lack descriptive text' }),
      ],
    })], 'https://shop.test', ['/pricing'], [...all], now);
    expect(paths).toEqual(['/pricing']);
    expect(findings.map((f) => [f.key, f.category, f.severity])).toEqual([
      ['lh:render-blocking-insight:/pricing', 'performance', 'high'],
      ['lh:color-contrast:/pricing', 'accessibility', 'medium'],
      ['lh:link-text:/pricing', 'seo_geo', 'low'],
    ]);
    expect(findings[0].evidence).toContain('Est savings of 1,540 ms');
    expect(findings[0].evidence).toContain('performance score is 50');
    expect(findings[0].evidence).toContain('https://shop.test/app.css');
    expect(findings[0].suggestion).toBe('Do this. How to fix it: https://developer.chrome.com/docs/x');
  });

  it('skips stale, failed, other-site and uncrawled reports, fast pages and off categories; prefers mobile', () => {
    const perf = [audit({ id: 'unused-javascript', savingsBytes: 300_000 })];
    const run = (reports: LighthousePageReport[], categories = [...all]) => lighthouseChecks(reports, 'https://shop.test', ['/pricing'], categories, now);
    expect(run([report({ ranAt: '2026-11-20T00:00:00Z', audits: perf })]).paths).toEqual([]);
    expect(run([report({ error: 'timeout', audits: perf })]).paths).toEqual([]);
    expect(run([report({ url: 'https://other.test/pricing', audits: perf })]).paths).toEqual([]);
    expect(run([report({ path: '/blog', url: 'https://shop.test/blog', audits: perf })]).paths).toEqual([]);
    expect(run([report({ scores: { performance: 95, accessibility: 90, bestPractices: 90, seo: 90 }, audits: perf })]).findings).toEqual([]);
    expect(run([report({ audits: perf })], ['accessibility']).findings).toEqual([]);
    const both = run([report({ formFactor: 'desktop', audits: [] }), report({ audits: perf })]);
    expect(both.findings.map((f) => [f.key, f.severity])).toEqual([['lh:unused-javascript:/pricing', 'medium']]);
  });

  it('caps findings per page and category', () => {
    const audits = Array.from({ length: 6 }, (_, i) => audit({ id: `a${i}`, category: 'accessibility', weight: 3 }));
    expect(lighthouseChecks([report({ audits })], 'https://shop.test', ['/pricing'], [...all], now).findings).toHaveLength(3);
  });

  it('turns Lighthouse markdown into plain text and a link', () => {
    expect(plainDescription('Use `width` and `height`. [Learn more about image sizes](https://web.dev/x).'))
      .toEqual({ text: 'Use width and height.', link: 'https://web.dev/x' });
    expect(plainDescription('See the [axe rule](https://dequeuniversity.com/r) for details.'))
      .toEqual({ text: 'See the axe rule for details.', link: 'https://dequeuniversity.com/r' });
  });
});
