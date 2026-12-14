import { describe, expect, it } from 'vitest';
import { continues, fingerprint, VISIT_MS, type Visit } from '../src/lib/cookieless';
import type { WireBatch } from '../src/lib/events';
import { NO_GEO } from '../src/lib/geo';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const visit = (extra: Partial<Visit> = {}): Visit => ({
  fingerprint: 'f', anon_id: 'a1', session_id: 's1', raw_anon: 'a1', pages: ['/', '/compare/'], last_seen: new Date(NOW - 60_000), ...extra,
});
const pv = (url: string, ref?: string) => ({ id: 'x', t: 'pageview' as const, ts: NOW, s: 's2', url, path: '/', ref });

describe('continues', () => {
  it('joins a page load reached by a link from a page of a recent visit', () => {
    expect(continues(visit(), pv('https://shop.test/compare/', 'https://shop.test/'), NOW)).toBe(true);
    expect(continues(visit(), pv('https://shop.test/', 'https://shop.test/compare/'), NOW)).toBe(true);
  });

  it('starts a new visit otherwise', () => {
    expect(continues(null, pv('https://shop.test/compare/', 'https://shop.test/'), NOW)).toBe(false);
    expect(continues(visit(), pv('https://shop.test/compare/'), NOW)).toBe(false); // typed in, bookmark
    expect(continues(visit(), pv('https://shop.test/compare/', 'https://www.google.com/'), NOW)).toBe(false); // search result
    expect(continues(visit(), pv('https://shop.test/compare/', 'https://shop.test/pricing/'), NOW)).toBe(false); // a page this visit didn't see
    expect(continues(visit({ last_seen: new Date(NOW - VISIT_MS - 1) }), pv('https://shop.test/compare/', 'https://shop.test/'), NOW)).toBe(false); // too long ago
    expect(continues(visit(), { ...pv('https://shop.test/'), t: 'click' as const }, NOW)).toBe(false); // not a page load's start
    expect(continues(visit(), undefined, NOW)).toBe(false);
  });
});

describe('fingerprint', () => {
  const batch = (ctx: WireBatch['ctx']): WireBatch => ({ k: 'k', a: 'a', sentAt: NOW, ctx, e: [] });
  const ctx = { ua: 'Mozilla/5.0 Chrome/131', lang: 'en-GB', sw: 1920, sh: 1080, tz: 'Europe/Stockholm' };
  const geo = { ...NO_GEO, country: 'SE', city: 'Lidingö' };

  it('is the same for one browser, and different per salt, project, browser or place', () => {
    const f = fingerprint('salt', 'p', batch(ctx), undefined, geo);
    expect(fingerprint('salt', 'p', batch({ ...ctx, ck: true, release: 'v2' }), undefined, geo)).toBe(f);
    expect(fingerprint('other', 'p', batch(ctx), undefined, geo)).not.toBe(f);
    expect(fingerprint('salt', 'q', batch(ctx), undefined, geo)).not.toBe(f);
    expect(fingerprint('salt', 'p', batch({ ...ctx, sw: 1280 }), undefined, geo)).not.toBe(f);
    expect(fingerprint('salt', 'p', batch(ctx), undefined, { ...geo, city: 'Stockholm' })).not.toBe(f);
  });

  it('falls back to the request\'s user agent', () => {
    const { ua, ...rest } = ctx;
    expect(fingerprint('salt', 'p', batch(rest), ua, geo)).toBe(fingerprint('salt', 'p', batch(ctx), undefined, geo));
  });
});
