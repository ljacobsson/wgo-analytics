import { describe, expect, it } from 'vitest';
import type { AdsCampaign } from '../src/contract';
import { adsTopicsFrom, interleave, searchTopicsFrom, wordPattern, type QueryRow } from '../src/lib/outreachTopics';

const q = (query: string, path: string, recent: boolean, impressions: number, pos: number | null = 8, clicks = 1): QueryRow => ({ query, path, recent, impressions, clicks, pos });

describe('Google Search topics', () => {
  it('rising queries and queries shown often near the top, one topic per page', () => {
    const t = searchTopicsFrom([
      q('reading lamps', '/lamps', true, 300), q('reading lamps', '/lamps', false, 50),
      q('warm reading light', '/lamps', true, 120), // the same page: a question, not another topic
      q('floor lamps', '/floor', true, 600, 6.5, 12), q('floor lamps', '/floor', false, 580),
      q('steady query', '/steady', true, 150, 2), q('steady query', '/steady', false, 140, 2), // neither rising nor near the top
    ], null);
    expect(t.map((x) => [x.kind, x.path])).toEqual([['rising_query', '/lamps'], ['close_to_top', '/floor']]);
    expect(t[0]).toMatchObject({ key: 'search:rising_query:/lamps', source: 'google_search', questions: ['reading lamps', 'warm reading light'] });
    expect(t[0].suggestion).toContain('300 times');
    expect(t[1].suggestion).toContain('position 6.5');
  });

  it('weights position by impressions across pages and days', () => {
    const t = searchTopicsFrom([q('lamp shades', '/shades', true, 100, 2), q('lamp shades', '/shades', true, 300, 12), q('lamp shades', '/shades', false, 400)], null);
    expect(t[0].suggestion).toContain('position 9.5');
  });

  it('leaves out brand, competitor and personal queries, and private pages', () => {
    const ex = wordPattern(['Acme', 'Lumen']);
    expect(searchTopicsFrom([
      q('acme lamps', '/lamps', true, 900), q('lumen vs others', '/vs', true, 900), q('call 070 123 45 67', '/c', true, 900),
      q('my orders', '/account/orders/123456789', true, 900),
    ], ex)).toEqual([]);
  });
});

const camp = (id: string, verdict: AdsCampaign['verdict'], extra: Partial<AdsCampaign> = {}) => ({
  id, name: `Campaign ${id}`, verdict, conversions: 0, goalConversions: 0, lostToBudget: null, ...extra,
}) as AdsCampaign;

describe('Google Ads topics', () => {
  it('converting and budget-limited campaigns with a known landing page', () => {
    const t = adsTopicsFrom(
      [camp('a', 'working', { goalConversions: 3 }), camp('b', 'working', { goalConversions: 8 }), camp('c', 'limited', { lostToBudget: 0.25 }), camp('d', 'weak'), camp('e', 'working')],
      [{ campaignId: 'a', path: '/a', visits: 20 }, { campaignId: 'a', path: '/a2', visits: 5 }, { campaignId: 'b', path: '/b', visits: 9 },
        { campaignId: 'c', path: '/c', visits: 4 }, { campaignId: 'd', path: '/d', visits: 90 }, { campaignId: 'e', path: '/e', visits: 2 }],
    );
    expect(t.map((x) => [x.kind, x.key, x.path])).toEqual([
      ['paid_converts', 'ads:paid_converts:b', '/b'], ['paid_converts', 'ads:paid_converts:a', '/a'], ['budget_limited', 'ads:budget_limited:c', '/c'],
    ]);
    expect(t[2].suggestion).toContain('25%');
  });
});

describe('interleave', () => {
  it('takes each source in turn up to the maximum', () => {
    expect(interleave<number | string>([[1, 2, 3, 4], ['a'], ['x', 'y']], 5)).toEqual([1, 'a', 'x', 2, 'y']);
    expect(interleave([[], [], []], 6)).toEqual([]);
  });
});
