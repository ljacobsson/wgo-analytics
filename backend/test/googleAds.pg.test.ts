/**
 * Google Ads end to end, without Google or Bedrock: connecting (the shared Google callback), picking an account
 * through a manager, settings, the campaign report with WGO's attribution over real raw events, a plan run with a
 * scripted model driving the real agent loop and tools, and applying, undoing and refusing changes against a stand-in
 * for the Google Ads API. Uses its own schema so it can run alongside the other *.pg tests.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/googleAds.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AdsChange, AdsPlan, AdsReport, AdsSetup, Filter } from '../src/contract';
import { adsError, type AdsApi, type AdsTarget } from '../src/lib/googleAds/api';

vi.mock('../src/lib/live', () => ({ fanOut: vi.fn(async () => {}) }));
const invoked: Array<{ FunctionName: string; Payload: { projectId: string; id: string } }> = [];
vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send(cmd: { input: { FunctionName: string; Payload: Uint8Array } }) { invoked.push({ FunctionName: cmd.input.FunctionName, Payload: JSON.parse(Buffer.from(cmd.input.Payload).toString()) }); return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));

type Turn = { tools?: Array<{ name: string; input: object }>; text?: string };
class ScriptedModel extends Model {
  seen: Message[][] = [];
  constructor(private readonly turns: Array<Turn | ((messages: Message[]) => Turn)>) { super(); }
  updateConfig() {}
  getConfig() { return { modelId: 'scripted' }; }
  async *stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    this.seen.push([...messages]);
    const next = this.turns.shift() ?? { text: 'Done.' };
    const t = typeof next === 'function' ? next(messages) : next;
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if (t.text) {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: t.text } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    for (const [i, call] of (t.tools ?? []).entries()) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: call.name, toolUseId: `t${this.seen.length}-${i}` } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(call.input) } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    yield { type: 'modelMessageStopEvent', stopReason: t.tools?.length ? 'toolUse' : 'endTurn' };
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 3000, outputTokens: 300, totalTokens: 3300 } };
  }
}
/** Tool results the model was sent last. */
const lastResults = (messages: Message[]): Array<{ status: string; text: string }> => {
  const last = messages[messages.length - 1];
  return (last?.content ?? []).filter((b) => b.type === 'toolResultBlock').map((b) => {
    const r = b as unknown as { status: string; content: Array<{ text?: string; json?: unknown }> };
    return { status: r.status, text: r.content.map((c) => c.text ?? JSON.stringify(c.json)).join('') };
  });
};

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'google_ads_test';

d('Google Ads (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.GOOGLE_CLIENT_ID = '1234-test.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.GOOGLE_ADS_FUNCTION = 'wgo-GoogleAdsFunction-run';
  process.env.FIX_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';

  const { query, closeDb } = await import('../src/lib/db');
  const { writeRows } = await import('../src/lib/store/write');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { normalizeBatch } = await import('../src/lib/events');
  const P = await import('../src/lib/projects');
  const G = await import('../src/lib/goals');
  const api = (await import('../src/handlers/api')).handler;
  const callback = (await import('../src/handlers/google')).handler;
  const conn = await import('../src/lib/googleAds/connection');
  const { runPlan } = await import('../src/lib/googleAds/run');
  const { dayIn, monthOf } = await import('../src/lib/googleAds/report');
  const { forgetSettings } = await import('../src/lib/installSettings');

  const OWNER = 'owner@example.com';
  const MEMBER = 'member@example.com';
  const now = Date.now();
  const H = 3_600_000;
  let pid = '';
  const checkout: Filter[] = [{ field: 'type', op: 'eq', value: 'custom' }, { field: 'name', op: 'eq', value: 'checkout' }];

  // ---- a stand-in for Google Ads: a manager (999) over the client account (123), three campaigns, three budgets
  const MANAGER = '9990001111', CLIENT = '1230004567';
  const ads = {
    budgets: new Map([['201', 20_000_000], ['202', 60_000_000], ['203', 10_000_000]]),
    campaigns: [
      { id: '101', name: 'Brand', status: 'ENABLED', budget: '201', m: { cost: 200, clicks: 300, conv: 30, lost: 0 } },
      { id: '102', name: 'Generic Lamps', status: 'ENABLED', budget: '202', m: { cost: 900, clicks: 500, conv: 5, lost: 0.35 } },
      { id: '103', name: 'Old promo', status: 'PAUSED', budget: '203', m: { cost: 0, clicks: 0, conv: 0, lost: 0 } },
    ],
    monthSpent: 1000,
    suffix: '' as string,
    listingFails: false,
    searches: [] as Array<{ t: AdsTarget; gaql: string }>,
    writes: [] as string[],
  };
  const micros = (n: number) => String(Math.round(n * 1e6));
  const fake: AdsApi = {
    async accessible() { return [MANAGER]; },
    async search<T>(t: AdsTarget, gaql: string): Promise<T[]> {
      ads.searches.push({ t, gaql });
      const camp = (c: (typeof ads.campaigns)[number]) => ({ id: c.id, name: c.name, status: c.status, advertisingChannelType: 'SEARCH', biddingStrategyType: 'MAXIMIZE_CONVERSIONS' });
      const budget = (c: (typeof ads.campaigns)[number]) => ({ id: c.budget, amountMicros: String(ads.budgets.get(c.budget)), explicitlyShared: false, referenceCount: '1' });
      let rows: unknown[];
      if (gaql.includes('FROM customer_client')) {
        if (ads.listingFails) throw adsError(403, [{ error: { code: 403, message: 'x', details: [{ errors: [{ errorCode: { authorizationError: 'DEVELOPER_TOKEN_NOT_APPROVED' } }] }] } }]);
        rows = [
          { customerClient: { id: MANAGER, descriptiveName: 'Agency', manager: true, currencyCode: 'EUR', timeZone: 'UTC', level: '0' } },
          { customerClient: { id: CLIENT, descriptiveName: 'Acme Storefront', manager: false, currencyCode: 'EUR', timeZone: 'UTC', testAccount: true, level: '1' } },
        ];
      } else if (gaql.includes('metrics.search_impression_share')) {
        rows = ads.campaigns.map((c) => ({ campaign: { id: c.id }, metrics: { costMicros: micros(c.m.cost), impressions: String(c.m.clicks * 10), clicks: String(c.m.clicks), conversions: c.m.conv, conversionsValue: c.m.conv * 30, searchImpressionShare: 0.5, searchBudgetLostImpressionShare: c.m.lost, searchRankLostImpressionShare: 0.1 } }));
      } else if (gaql.includes('segments.date, metrics.cost_micros')) {
        const day = dayIn('UTC', now - 2 * 86400_000);
        rows = ads.campaigns.filter((c) => c.m.cost).map((c) => ({ campaign: { id: c.id }, segments: { date: day }, metrics: { costMicros: micros(c.m.cost), clicks: String(c.m.clicks), conversions: c.m.conv } }));
      } else if (gaql.includes('FROM customer WHERE segments.date')) {
        rows = [{ metrics: { costMicros: micros(ads.monthSpent) } }];
      } else if (gaql.includes('customer.final_url_suffix')) {
        rows = [{ customer: { finalUrlSuffix: ads.suffix } }];
      } else if (gaql.includes('FROM campaign')) {
        rows = ads.campaigns.map((c) => ({ campaign: camp(c), campaignBudget: budget(c) }));
      } else throw new Error(`unexpected GAQL ${gaql}`);
      return rows as T[];
    },
    async setBudget(_t, id, m) { ads.budgets.set(id, m); ads.writes.push(`budget ${id} ${m}`); },
    async setCampaignStatus(_t, id, status) { ads.campaigns.find((c) => c.id === id)!.status = status; ads.writes.push(`status ${id} ${status}`); },
    async setFinalUrlSuffix(_t, s) { ads.suffix = s; ads.writes.push(`suffix ${s}`); },
  };

  // Google's token endpoint, for the OAuth callback
  const idToken = `x.${Buffer.from(JSON.stringify({ email: 'ads@acme.test' })).toString('base64url')}.y`;
  let grantScope = 'openid email https://www.googleapis.com/auth/adwords';
  const fetchMock = vi.fn(async (input: string | URL) => {
    if (String(input) === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok', refresh_token: 'refresh-1', scope: grantScope, id_token: idToken, expires_in: 3600 }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${input}`);
  });

  const ev = (method: string, path: string, body?: string, q?: Record<string, string>, email = OWNER) => ({
    rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: q, body, isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async <T = unknown>(method: string, path: string, body?: object, q?: Record<string, string>, email = OWNER) => {
    const res = (await api(ev(method, path, body && JSON.stringify(body), q, email) as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) as T };
  };
  const ga = (p = '') => `/api/projects/${pid}/google-ads${p ? `/${p}` : ''}`;

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    forgetSettings();
    vi.stubGlobal('fetch', fetchMock);
    conn.seam.api = () => fake;
    pid = (await P.createProject(OWNER, 'Shop')).id;
    await P.addMember(OWNER, pid, MEMBER);
    await G.createGoal(pid, OWNER, { name: 'Checkout', filters: checkout });

    // raw events: Google Ads visits tagged by campaign id, by name, and only with a gclid; one converts two days later
    let n = 0;
    const e = (s: string, t: string, path: string, at: number, extra: object = {}) =>
      ({ id: randomUUID(), t, ts: at + (n++) * 1000, s, url: `https://shop.test${path}`, path, d: {}, ...extra });
    const batch = (a: string, evs: unknown[]) => normalizeBatch(pid, { k: 'k', a, sentAt: now, ctx: { ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36' }, e: evs } as never, now);
    const lp = (q: string) => `/lamps?${q}`;
    await writeRows('events', [
      // an old visit, so raw events reach back before the window starts
      ...batch('anon-0', [e('old', 'pageview', '/', now - 6 * 86400_000)]),
      // clicked a Brand ad (utm_campaign = its id), came back directly two days later and bought
      ...batch('anon-1', [e('a1', 'pageview', lp('utm_source=google&utm_medium=cpc&utm_campaign=101'), now - 3 * 86400_000)]),
      ...batch('anon-1', [e('a1b', 'pageview', '/', now - 1 * 86400_000), e('a1b', 'custom', '/checkout', now - 1 * 86400_000, { d: { name: 'checkout' } })]),
      // Generic Lamps by name (case differs), didn't buy
      ...batch('anon-2', [e('a2', 'pageview', lp('utm_source=google&utm_medium=cpc&utm_campaign=Generic%20lamps'), now - 2 * 86400_000)]),
      // an ad click with only a gclid: Google Ads, campaign unknown
      ...batch('anon-3', [e('a3', 'pageview', lp('gclid=abc123'), now - 2 * 86400_000)]),
      // Brand again, bought in the same visit
      ...batch('anon-4', [e('a4', 'pageview', lp('utm_source=google&utm_medium=cpc&utm_campaign=101'), now - 2 * H), e('a4', 'custom', '/checkout', now - 2 * H, { d: { name: 'checkout' } })]),
      // organic, bought: not Google Ads
      ...batch('anon-5', [e('o5', 'pageview', '/', now - 3 * H, { ref: 'https://www.google.com/' }), e('o5', 'custom', '/checkout', now - 3 * H, { d: { name: 'checkout' } })]),
    ]);
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await closeDb();
  });

  it('connects through the shared Google callback and picks an account through its manager', async () => {
    const s0 = await call<AdsSetup>('GET', ga());
    expect(s0.body).toMatchObject({ googleApp: true, developerToken: false, canManage: true, connection: null });
    // no developer token yet: connecting is refused
    expect((await call('GET', ga('install-url'))).status).toBe(409);
    // only admins set it (the owner of the oldest project is one)
    expect((await call('PUT', '/api/install/google-ads', { developerToken: 'short' })).status).toBe(400);
    expect((await call('PUT', '/api/install/google-ads', { developerToken: 'AbCdEfGhIjKlMnOpQrStUv' }, undefined, MEMBER)).status).toBe(403);
    expect((await call('PUT', '/api/install/google-ads', { developerToken: 'AbCdEfGhIjKlMnOpQrStUv' })).body).toEqual({ developerTokenSet: true, googleApp: true });
    expect((await call<{ features: { googleAds: boolean } }>('GET', '/api/me')).body.features.googleAds).toBe(true);

    expect((await call('GET', ga('install-url'), undefined, undefined, MEMBER)).status).toBe(403);
    const { url } = (await call<{ url: string }>('GET', ga('install-url'))).body;
    const u = new URL(url);
    expect(u.searchParams.get('scope')).toBe('openid email https://www.googleapis.com/auth/adwords');
    const state = u.searchParams.get('state')!;
    expect(state.startsWith('ads.')).toBe(true);

    // unticked Google Ads on the consent screen: back to Setup with "scopes"
    grantScope = 'openid email';
    const refused = await callback({ queryStringParameters: { code: 'c', state }, requestContext: { domainName: 'api.example.com' } } as never) as APIGatewayProxyStructuredResultV2;
    expect(refused.headers!.location).toBe(`https://wgo.example.com/#/p/${pid}/google-ads?tab=setup&googleads=scopes`);
    grantScope = 'openid email https://www.googleapis.com/auth/adwords';
    const ok = await callback({ queryStringParameters: { code: 'c', state }, requestContext: { domainName: 'api.example.com' } } as never) as APIGatewayProxyStructuredResultV2;
    expect(ok.headers!.location).toBe(`https://wgo.example.com/#/p/${pid}/google-ads?tab=setup&googleads=connected`);
    // a tampered state never reaches Google
    const bad = await callback({ queryStringParameters: { code: 'c', state: `${state}x` }, requestContext: { domainName: 'api.example.com' } } as never) as APIGatewayProxyStructuredResultV2;
    expect(bad.statusCode).toBe(400);

    // every account refused: Google's reason, not "no account with campaigns"
    ads.listingFails = true;
    const allRefused = await call<{ error: string }>('GET', ga('accounts'));
    ads.listingFails = false;
    expect(allRefused.status).toBe(400);
    expect(allRefused.body.error).toContain('test account access');
    const accounts = (await call<Array<{ customerId: string; loginCustomerId: string | null; name: string }>>('GET', ga('accounts'))).body;
    expect(accounts).toEqual([{ customerId: CLIENT, loginCustomerId: MANAGER, name: 'Acme Storefront', currency: 'EUR', timeZone: 'UTC', testAccount: true }]);
    expect((await call('PATCH', ga(), { customerId: '555' })).status).toBe(400);
    const s1 = (await call<AdsSetup>('PATCH', ga(), { customerId: CLIENT, loginCustomerId: MANAGER })).body;
    expect(s1.connection).toMatchObject({ account: 'ads@acme.test', customerId: CLIENT, loginCustomerId: MANAGER, accountName: 'Acme Storefront', currency: 'EUR', error: null });
    // the refresh token stays in the backend
    expect(JSON.stringify(s1)).not.toContain('refresh-1');
  });

  it('keeps settings, and plans need a monthly budget', async () => {
    expect((await call('POST', ga('plans'))).status).toBe(409);
    expect((await call('PATCH', ga('settings'), { monthlyBudget: -5 })).status).toBe(400);
    expect((await call('PATCH', ga('settings'), { goalIds: ['nope'] })).status).toBe(400);
    expect((await call('PATCH', ga('settings'), { monthlyBudget: 100 }, undefined, MEMBER)).status).toBe(403);
    const s = (await call<AdsSetup>('PATCH', ga('settings'), { monthlyBudget: 3000, instructions: '  Never pause Brand.  ' })).body;
    expect(s.settings).toMatchObject({ monthlyBudget: 3000, goalIds: [], instructions: 'Never pause Brand.', updatedBy: OWNER });
  });

  it('reports campaigns with the goal conversions their visits reached', async () => {
    const r = (await call<AdsReport>('GET', ga('report'), undefined, undefined, MEMBER)).body;
    expect(r.currency).toBe('EUR');
    expect(r.attribution).toEqual({ adVisits: 4, matched: 3 });
    expect(r.judgedBy).toBe('wgo');
    const by = Object.fromEntries(r.campaigns.map((c) => [c.name, c]));
    // Brand: two visits, both converted (one two days after the ad click); Generic Lamps matched by name
    expect(by.Brand).toMatchObject({ visits: 2, goalConversions: 2, rate: 1, conversions: 30 });
    expect(by['Generic Lamps']).toMatchObject({ visits: 1, goalConversions: 0 });
    expect(r.totals.goalConversions).toBe(2); // the organic purchase isn't Google Ads'
    expect(r.month).toMatchObject({ spent: 1000, budget: 3000, daily: 80 });
    expect(r.tagging).toEqual({ suffix: null, tagged: false, overriding: [] });
    // through the manager account
    expect(ads.searches.every((x) => x.t.customerId === CLIENT || x.gaql.includes('customer_client'))).toBe(true);
    expect(ads.searches.filter((x) => x.t.customerId === CLIENT).every((x) => x.t.loginCustomerId === MANAGER)).toBe(true);
  });

  it('outreach reads each campaign’s landing page from the raw events (lib/outreachTopics.ts)', async () => {
    const { seam } = await import('../src/lib/outreachTopics');
    const d = (await seam.ads(pid, now))!;
    expect(d.campaigns.map((c) => c.id).sort()).toEqual(['101', '102', '103']);
    // by id and by name; the gclid-only visit can't be matched to a campaign
    expect(d.landings.sort((a, b) => a.campaignId.localeCompare(b.campaignId))).toEqual([
      { campaignId: '101', path: '/lamps', visits: 2 }, { campaignId: '102', path: '/lamps', visits: 1 },
    ]);
  });

  it('adds campaign tags to the account\'s final URL suffix', async () => {
    ads.suffix = 'src=ads';
    await call('POST', ga('tagging'));
    expect(ads.suffix).toBe('src=ads&utm_source=google&utm_medium=cpc&utm_campaign={campaignid}');
    expect((await call<AdsReport>('GET', ga('report'))).body.tagging.tagged).toBe(true);
  });

  let plan: AdsPlan;
  it('runs a plan: the agent proposes within the monthly budget', async () => {
    // a budget that leaves exactly 66 a day for the rest of this month
    const { daysLeft } = monthOf(dayIn('UTC', Date.now()));
    await call('PATCH', ga('settings'), { monthlyBudget: ads.monthSpent + 66 * daysLeft });
    const started = await call<AdsPlan>('POST', ga('plans'), undefined, undefined, MEMBER);
    expect(started.body.status).toBe('queued');
    expect(invoked.at(-1)).toEqual({ FunctionName: 'wgo-GoogleAdsFunction-run', Payload: { projectId: pid, id: started.body.id } });
    // a second click returns the same plan
    expect((await call<AdsPlan>('POST', ga('plans'))).body.id).toBe(started.body.id);

    let rejected = '';
    const model = new ScriptedModel([
      // raising Brand first doesn't fit: 80 a day already exceeds the 66 left
      { tools: [{ name: 'propose_budget', input: { campaignId: '101', dailyBudget: 40, reason: 'Brand converts cheaply and has room to grow.' } }] },
      (m) => {
        rejected = lastResults(m)[0].text;
        return { tools: [
          { name: 'propose_budget', input: { campaignId: '102', dailyBudget: 30, reason: 'Generic Lamps costs far more per conversion than Brand.', expected: 'about 30 a day less spend' } },
          { name: 'propose_budget', input: { campaignId: '101', dailyBudget: 35, reason: 'Brand converts cheaply and loses no impressions yet.' } },
          { name: 'propose_status', input: { campaignId: '103', action: 'enable', reason: 'It used to convert well.' } },
        ] };
      },
      { tools: [{ name: 'finish', input: { summary: 'Brand works; Generic Lamps costs too much per conversion, so its budget moves to Brand.' } }] },
    ]);
    await runPlan(pid, started.body.id, { model: () => model });
    expect(rejected).toMatch(/leaves €66|leaves 66\.00 EUR a day/);
    expect(model.seen[0][0].content.map((c) => (c as { text?: string }).text).join('')).toContain('Never pause Brand.');

    plan = (await call<AdsPlan>('GET', ga(`plans/${started.body.id}`))).body;
    expect(plan.status).toBe('done');
    expect(plan.summary).toContain('Generic Lamps');
    expect(plan.month).toMatchObject({ spent: 1000, daily: 80 });
    // enabling Old promo (10 a day) didn't fit after 30 + 35
    expect(plan.changes.map((c) => [c.kind, c.campaigns[0].name, c.before, c.after, c.status])).toEqual([
      ['budget', 'Generic Lamps', 60, 30, 'proposed'],
      ['budget', 'Brand', 20, 35, 'proposed'],
    ]);
    expect(plan.dailyAfter).toBe(65);
    // one turn's tool calls run concurrently: steps are in the order they finished
    expect(plan.steps.map((s) => s.tool).sort()).toEqual(['finish', 'propose_budget', 'propose_budget', 'propose_budget', 'propose_status', 'read', 'read']);
    expect(plan.steps.filter((s) => s.error).map((s) => s.tool)).toEqual(['propose_budget', 'propose_status']);
    expect(plan.costUsd).toBeGreaterThan(0);
    expect(ads.writes).toEqual(['suffix src=ads&utm_source=google&utm_medium=cpc&utm_campaign={campaignid}']); // a plan changes nothing in Google Ads
    expect((await call<AdsPlan[]>('GET', ga('plans'))).body.map((p) => p.id)).toEqual([plan.id]);
  });

  it('applies, undoes and refuses changes against the account as it is now', async () => {
    const [cut, raise] = plan.changes;
    const act = (c: AdsChange, action: string, email = OWNER) => call<AdsChange & { error?: string }>('POST', ga(`changes/${c.id}/${action}`), undefined, undefined, email);
    expect((await act(cut, 'apply', MEMBER)).status).toBe(403);

    // raising Brand first: 20 → 35 with Generic still at 60 is 95 a day, over the 66 left
    const over = await act(raise, 'apply');
    expect(over.status).toBe(409);
    expect(over.body.error).toMatch(/leaves .*a day/);
    expect(ads.budgets.get('201')).toBe(20_000_000);

    expect((await act(cut, 'apply')).body).toMatchObject({ status: 'applied', appliedBy: OWNER });
    expect(ads.budgets.get('202')).toBe(30_000_000);
    expect((await act(raise, 'apply')).body.status).toBe('applied');
    expect(ads.budgets.get('201')).toBe(35_000_000);
    expect((await act(raise, 'apply')).status).toBe(409); // applied already

    // undo puts back what the plan saw
    expect((await act(raise, 'undo')).body).toMatchObject({ status: 'undone' });
    expect(ads.budgets.get('201')).toBe(20_000_000);

    // someone changed Generic Lamps in Google Ads since: undo doesn't overwrite it
    ads.budgets.set('202', 45_000_000);
    const stale = await act(cut, 'undo');
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain('changed there since');
    expect(ads.budgets.get('202')).toBe(45_000_000);

    const report = (await call<AdsReport>('GET', ga('report'))).body;
    expect(report.month.daily).toBe(65); // 20 + 45, read again after the writes
  });

  it('dismisses, and disconnecting keeps plans', async () => {
    const fresh = (await call<AdsPlan>('GET', ga(`plans/${plan.id}`))).body;
    const undone = fresh.changes.find((c) => c.status === 'undone')!;
    expect((await call('POST', ga(`changes/${undone.id}/dismiss`))).status).toBe(409);
    expect((await call('DELETE', ga(), undefined, undefined, MEMBER)).status).toBe(403);
    expect((await call('DELETE', ga())).body).toEqual({ ok: true });
    const s = (await call<AdsSetup>('GET', ga())).body;
    expect(s.connection).toBeNull();
    expect(s.settings.monthlyBudget).toBeGreaterThan(0);
    expect((await call<AdsPlan[]>('GET', ga('plans'))).body).toHaveLength(1);
    expect((await call('POST', ga('plans'))).status).toBe(409);
  });
});
