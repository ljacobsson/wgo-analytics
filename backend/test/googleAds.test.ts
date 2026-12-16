import { describe, expect, it } from 'vitest';
import type { Goal } from '../src/contract';
import { adsError, AdsAuthError, budgetMicros } from '../src/lib/googleAds/api';
import { setsCampaign, withTags } from '../src/lib/googleAds/connection';
import { dailyRoom, guard, withChanges } from '../src/lib/googleAds/plans';
import { assemble, campaignMatcher, dailyTotal, dayIn, judge, monthOf, windowOf, type AdsData, type CampaignInfo } from '../src/lib/googleAds/report';
import { campaignTable, planTools } from '../src/lib/googleAds/tools';

const camp = (id: string, name: string, budget: CampaignInfo['budget'], status = 'ENABLED', suffix: string | null = null): CampaignInfo =>
  ({ id, name, status, channel: 'SEARCH', bidding: 'MAXIMIZE_CONVERSIONS', suffix, budget });
const goal: Goal = { id: 'g1', name: 'Checkout', filters: [], steps: [], createdBy: 'x', createdAt: '' };

describe('verdicts', () => {
  const j = (cost: number, clicks: number, conversions: number, lostToBudget: number | null = null, status = 'ENABLED') =>
    judge({ status, cost, clicks, conversions, lostToBudget }, 40, 'EUR').verdict;
  it('judges against the account cost per conversion', () => {
    expect(j(400, 200, 10)).toBe('working'); // 40 each
    expect(j(400, 200, 10, 0.25)).toBe('limited'); // working, loses a quarter of impressions to budget
    expect(j(700, 200, 10)).toBe('weak'); // 70 each, 1.75×
    expect(j(90, 100, 0)).toBe('not_converting'); // over 2× 40 without one
    expect(j(50, 40, 0)).toBe('little_data'); // not yet 2×
    expect(j(60, 10, 1)).toBe('little_data'); // one conversion, few clicks
    expect(j(0, 0, 0, null, 'PAUSED')).toBe('little_data');
  });
  it('says why, with money in the account currency', () => {
    expect(judge({ status: 'ENABLED', cost: 700, clicks: 200, conversions: 10, lostToBudget: null }, 40, 'EUR').reason).toBe('€70.00 per conversion, 1.8× the account\'s €40.00.');
  });
  it('without conversions in the account, only a big spender is called out', () => {
    expect(judge({ status: 'ENABLED', cost: 500, clicks: 400, conversions: 0, lostToBudget: null }, null, 'USD').verdict).toBe('not_converting');
    expect(judge({ status: 'ENABLED', cost: 50, clicks: 40, conversions: 0, lostToBudget: null }, null, 'USD').verdict).toBe('little_data');
  });
});

describe('campaign matching', () => {
  it('matches utm_campaign by id, then by name, ignoring case', () => {
    const m = campaignMatcher([{ id: '111', name: 'Brand' }, { id: '222', name: 'Generic Lamps' }, { id: '333', name: '111' }]);
    expect(m('111')).toBe('111'); // an id wins over a campaign named like it
    expect(m('generic lamps')).toBe('222');
    expect(m('brand')).toBe('111');
    expect(m('')).toBeNull();
    expect(m('unknown')).toBeNull();
  });
});

describe('report', () => {
  const data: AdsData = {
    campaigns: [camp('1', 'Brand', { id: 'b1', daily: 20, shared: false, campaigns: 1 }), camp('2', 'Generic', { id: 'b2', daily: 50, shared: false, campaigns: 1 }),
      camp('3', 'Untagged', { id: 'b3', daily: 30, shared: false, campaigns: 1 }, 'ENABLED', 'utm_source=google'), camp('4', 'Old', { id: 'b4', daily: 10, shared: false, campaigns: 1 }, 'PAUSED')],
    metrics: new Map([
      ['1', { cost: 200, impressions: 1000, clicks: 300, conversions: 30, conversionValue: 900, impressionShare: 0.9, lostToBudget: 0, lostToRank: 0.1 }],
      ['2', { cost: 600, impressions: 5000, clicks: 400, conversions: 6, conversionValue: 300, impressionShare: 0.4, lostToBudget: 0.3, lostToRank: 0.3 }],
      ['3', { cost: 300, impressions: 2000, clicks: 100, conversions: 0, conversionValue: 0, impressionShare: 0.5, lostToBudget: 0.1, lostToRank: 0.4 }],
    ]),
    // WGO covers from 11-20: Brand spent 100 and Generic 300 then
    days: [
      { id: '1', day: '2026-11-10', cost: 100, clicks: 150, conversions: 15 }, { id: '1', day: '2026-11-25', cost: 100, clicks: 150, conversions: 15 },
      { id: '2', day: '2026-11-10', cost: 300, clicks: 200, conversions: 3 }, { id: '2', day: '2026-11-25', cost: 300, clicks: 200, conversions: 3 },
      { id: '3', day: '2026-11-25', cost: 300, clicks: 100, conversions: 0 },
    ],
    monthSpent: 50, suffix: null,
  };
  const h = (iso: string) => Date.parse(iso) / 3_600_000;
  const base = { data, goals: [goal], tz: 'UTC', currency: 'EUR', w: { fromDay: '2026-11-03', toDay: '2026-12-02' }, visitsFrom: '2026-11-20', monthlyBudget: 3000, today: '2026-12-02' };

  it('judges by WGO goal conversions when most ad visits match a campaign', () => {
    const r = assemble({ ...base, att: [
      { k: 'v', camp: '1', h: h('2026-11-25T10:00Z'), n: 100 }, { k: 'v', camp: 'generic', h: h('2026-11-25T11:00Z'), n: 150 },
      { k: 'v', camp: '', h: h('2026-11-25T11:00Z'), n: 20 },
      { k: 'c', camp: '1', h: h('2026-11-25T12:00Z'), n: 10 }, { k: 'c', camp: 'generic', h: h('2026-11-26T12:00Z'), n: 2 },
    ] });
    expect(r.judgedBy).toBe('wgo');
    expect(r.attribution).toEqual({ adVisits: 270, matched: 250 });
    const by = Object.fromEntries(r.campaigns.map((c) => [c.name, c]));
    // cost per WGO conversion over the days WGO covers only: 100 / 10 and 300 / 2
    expect(by.Brand.costPerConversion).toBe(10);
    expect(by.Generic.costPerConversion).toBe(150);
    expect(r.totals.costPerConversion).toBeCloseTo(400 / 12);
    expect(by.Brand.verdict).toBe('working');
    expect(by.Generic.verdict).toBe('weak');
    expect(by.Brand.rate).toBe(0.1);
    expect(by.Brand.rateLow).toBeLessThan(0.1);
    // WGO saw no visits from it: judged on Google's conversions, and the reason says so
    expect(by.Untagged.verdict).toBe('not_converting');
    expect(by.Untagged.reason).toContain('WGO saw no visits tagged with this campaign');
    expect(r.campaigns.map((c) => c.name)).toEqual(['Generic', 'Untagged', 'Brand', 'Old']); // by cost
    expect(r.series.find((d) => d.day === '2026-11-25')).toMatchObject({ cost: 700, visits: 270, goalConversions: 10 });
    expect(r.series.find((d) => d.day === '2026-11-10')).toMatchObject({ cost: 400, visits: null });
    // the paused campaign's budget isn't counted; a campaign with its own suffix overrides the tagging
    expect(r.month).toMatchObject({ month: '2026-12', spent: 50, daily: 100, daysLeft: 30, projected: 3050, budget: 3000 });
    expect(r.tagging).toEqual({ suffix: null, tagged: false, overriding: ['Untagged'] });
  });

  it('falls back to Google Ads conversions when visits can\'t be matched', () => {
    const r = assemble({ ...base, att: [{ k: 'v', camp: '', h: h('2026-11-25T10:00Z'), n: 100 }, { k: 'v', camp: '1', h: h('2026-11-25T10:00Z'), n: 10 }] });
    expect(r.judgedBy).toBe('google');
    expect(r.totals.costPerConversion).toBeCloseTo(1100 / 36);
    expect(r.campaigns.find((c) => c.name === 'Untagged')!.reason).not.toContain('WGO saw');
    expect(assemble({ ...base, goals: [], att: [{ k: 'v', camp: '1', h: h('2026-11-25T10:00Z'), n: 100 }] }).judgedBy).toBe('google');
  });

  it('campaign table lines carry what the agent needs', () => {
    const r = assemble({ ...base, att: [] });
    const t = campaignTable(r, data.campaigns);
    expect(t).toContain('campaign 2 "Generic" ENABLED SEARCH');
    expect(t).toContain('budget b2: €50.00/day');
    expect(t).toContain('lost to budget 30%');
  });
});

describe('budget guard', () => {
  const cs = [camp('1', 'A', { id: 'b1', daily: 40, shared: true, campaigns: 2 }), camp('2', 'B', { id: 'b1', daily: 40, shared: true, campaigns: 2 }),
    camp('3', 'C', { id: 'b3', daily: 60, shared: false, campaigns: 1 }), camp('4', 'D', { id: 'b4', daily: 25, shared: false, campaigns: 1 }, 'PAUSED')];
  const room = { monthlyBudget: 3000, spent: 1200, daysLeft: 18 }; // 100 a day left

  it('counts a shared budget once and paused campaigns not at all', () => {
    expect(dailyTotal(cs)).toBe(100);
    expect(dailyTotal(withChanges(cs, [{ kind: 'enable', target: '4', after: null }]))).toBe(125);
    expect(dailyTotal(withChanges(cs, [{ kind: 'pause', target: '3', after: null }, { kind: 'budget', target: 'b1', after: 30 }]))).toBe(30);
  });
  it('allows cuts always, raises within the room', () => {
    expect(dailyRoom(room)).toBe(100);
    expect(guard(100, 90, room, 'EUR')).toBeNull();
    expect(guard(100, 100, room, 'EUR')).toBeNull();
    expect(guard(90, 100, room, 'EUR')).toBeNull();
    expect(guard(100, 110, room, 'EUR')).toContain('leaves 100.00 EUR a day');
    // already over: still only cuts
    expect(guard(150, 140, room, 'EUR')).toBeNull();
    expect(guard(140, 141, room, 'EUR')).not.toBeNull();
  });

  it('the propose tools enforce it and replace earlier proposals', async () => {
    const saved: Array<{ kind: string; target: string; after: number | null; campaigns: unknown[] }> = [];
    const report = assemble({ data: { campaigns: cs, metrics: new Map(), days: [], monthSpent: 1200, suffix: null }, att: [], goals: [], tz: 'UTC', currency: 'EUR', w: { fromDay: '2026-11-01', toDay: '2026-11-30' }, visitsFrom: null, monthlyBudget: 3000, today: '2026-12-13' });
    let summary = '';
    const tools = planTools({
      currency: 'EUR', campaigns: cs, report, days: [], room,
      save: async (p) => { saved.push(p); return `c${saved.length}`; },
      withdraw: async () => true, finish: (s) => { summary = s; },
    });
    const call = (name: string, input: object) => (tools.find((x) => x.name === name) as unknown as { invoke: (i: object) => Promise<string> }).invoke(input);
    await expect(call('propose_budget', { campaignId: '3', dailyBudget: 80, reason: 'converts cheaply' })).rejects.toThrow(/leaves €|leaves 100.00 EUR a day/);
    expect(await call('propose_budget', { campaignId: '1', dailyBudget: 20, reason: 'costs too much per conversion' })).toContain('€80.00'); // 20 + 60
    expect(saved[0]).toMatchObject({ kind: 'budget', target: 'b1', after: 20, campaigns: [{ id: '1', name: 'A' }, { id: '2', name: 'B' }] });
    expect(await call('propose_budget', { campaignId: '3', dailyBudget: 80, reason: 'converts cheaply now there is room' })).toContain('add up to €100;');
    await expect(call('propose_status', { campaignId: '4', action: 'enable', reason: 'it used to convert' })).rejects.toThrow(/a day/);
    await expect(call('withdraw', { campaignId: '1' })).rejects.toThrow(/doesn't fit/); // taking back the cut would go over
    await expect(call('propose_status', { campaignId: '4', action: 'pause', reason: 'not running anyway' })).rejects.toThrow(/paused, not enabled/);
    await call('finish', { summary: 'Moved money from A and B to C.' });
    expect(summary).toBe('Moved money from A and B to C.');
  });
});

describe('tagging', () => {
  it('adds only the tags the suffix lacks', () => {
    expect(withTags(null)).toBe('utm_source=google&utm_medium=cpc&utm_campaign={campaignid}');
    expect(withTags('utm_source=adwords&foo=1')).toBe('utm_source=adwords&foo=1&utm_medium=cpc&utm_campaign={campaignid}');
    expect(withTags('?utm_campaign={campaignid}')).toBe('utm_campaign={campaignid}&utm_source=google&utm_medium=cpc');
    expect(setsCampaign('a=1&utm_campaign=x')).toBe(true);
    expect(setsCampaign('my_utm_campaign=x')).toBe(false);
    expect(setsCampaign(null)).toBe(false);
  });
});

describe('Google Ads API', () => {
  it('turns Google\'s error codes into what an owner can act on', () => {
    const body = (code: Record<string, string>) => ({ error: { code: 403, message: 'x', details: [{ errors: [{ errorCode: code, message: 'raw' }] }] } });
    const notApproved = adsError(403, body({ authorizationError: 'DEVELOPER_TOKEN_NOT_APPROVED' }));
    expect(notApproved.message).toContain('test account access');
    expect(notApproved).not.toBeInstanceOf(AdsAuthError);
    // a code WGO doesn't know, with Google's test-only words
    const cloudProject = adsError(403, { error: { code: 403, message: 'x', details: [{ errors: [{ errorCode: { authorizationError: 'SOMETHING_NEW' },
      message: 'The Google Cloud project is only approved for use with test accounts. To access non-test accounts, apply for Explorer, Basic or Standard access.' }] }] } });
    expect(cloudProject.message).toContain('test account access');
    expect(adsError(403, body({ authorizationError: 'USER_PERMISSION_DENIED' }))).toBeInstanceOf(AdsAuthError);
    expect(adsError(401, {})).toBeInstanceOf(AdsAuthError);
    expect(adsError(400, body({ queryError: 'BAD_FIELD' })).message).toBe('Google Ads: raw');
    expect(adsError(500, {}).status).toBe(502);
  });
  it('reads searchStream errors, which come as an array of one', () => {
    const streamed = [{ error: { code: 403, message: 'x', details: [{ errors: [{ errorCode: { authorizationError: 'DEVELOPER_TOKEN_NOT_APPROVED' }, message: 'raw' }] }] } }];
    expect(adsError(403, streamed).message).toContain('test account access');
    expect(adsError(403, [{ error: { code: 403, message: 'Google Ads API has not been used in project 1 before' } }])).toBeInstanceOf(AdsAuthError);
    expect(adsError(403, []).message).toBe('Google Ads: HTTP 403');
  });
  it('rounds budgets to whole cents in micros', () => {
    expect(budgetMicros(12.345)).toBe(12_350_000);
    expect(budgetMicros(20)).toBe(20_000_000);
  });
});

describe('days', () => {
  it('counts days and months in the account time zone', () => {
    const t = Date.parse('2026-12-01T02:00:00Z');
    expect(dayIn('America/Los_Angeles', t)).toBe('2026-11-30');
    expect(dayIn('Europe/Stockholm', t)).toBe('2026-12-01');
    expect(dayIn('Not/AZone', t)).toBe('2026-12-01'); // falls back to UTC
    expect(monthOf('2026-02-10')).toEqual({ month: '2026-02', start: '2026-02-01', daysInMonth: 28, daysLeft: 19 });
    expect(windowOf('UTC', {}, t)).toEqual({ fromDay: '2026-11-02', toDay: '2026-12-01' });
  });
});
