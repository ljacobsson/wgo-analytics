/**
 * Why competitors are cited (lib/aiSearch/competitorCrawl.ts) against PostgreSQL: owners start a crawl of one
 * competitor's cited pages and members only read it; a competitor that isn't in Setup, one no answer cited, one being
 * crawled already are refused; the crawl reads their cited pages and the brand's closest ones through fake fetch and
 * browser seams, a scripted model explains them through the real agent loop, and what's kept, the cost reserved and
 * settled, a cap that's reached, a model that fails and a crawl that never finished are checked.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSearchCompetitorCrawl.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Extracted, FetchText, SiteBrowser } from '../src/lib/siteReview/browser';

const invoked: unknown[] = [];
vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send(cmd: { input: { Payload: Uint8Array } }) { invoked.push(JSON.parse(Buffer.from(cmd.input.Payload).toString())); return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));

/** Submits `reply` (or throws it) on the first turn, then says it's done. */
class FnModel extends Model {
  first: string[] = [];
  constructor(private readonly reply: () => object | Error) { super(); }
  updateConfig() {}
  getConfig() { return { modelId: 'scripted' }; }
  async *stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    if (messages.length === 1) this.first.push(messages[0].content.map((b) => (b as { text?: string }).text ?? '').join('\n'));
    const done = messages.at(-1)!.content.some((b) => (b as { type?: string }).type === 'toolResultBlock');
    const t = done ? null : this.reply();
    if (t instanceof Error) throw t;
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if (t) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: 'submit_reasons', toolUseId: randomUUID() } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(t) } };
    } else {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Done.' } };
    }
    yield { type: 'modelContentBlockStopEvent' };
    yield { type: 'modelMessageStopEvent', stopReason: t ? 'toolUse' : 'endTurn' };
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 3000, outputTokens: 300, totalTokens: 3300 } };
  }
}

const RIVAL_PAGE = `<html><head><title>Rival vs Pingis: which table tennis club?</title>
<script type="application/ld+json">{"@type":"FAQPage","dateModified":"2026-11-30"}</script></head>
<body><h1>Rival vs Pingis</h1><h2>Which club is best for beginners?</h2><p>Rival has 12 tables and coaching every evening for 450 kr a month.</p>
<table><tr><td>Tables</td><td>12</td></tr></table></body></html>`;
const PINGIS_PAGE = '<html><head><title>Pingis</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';

/** Fake sites: rival.io has a cited comparison page and blocks OAI-SearchBot; pingis.net is drawn by scripts. */
const fetched: string[] = [];
const fakeFetch: FetchText = async (url) => {
  fetched.push(url);
  const ok = (text: string, contentType = 'text/html') => ({ status: 200, finalUrl: url, contentType, text });
  const missing = { status: 404, finalUrl: url, contentType: 'text/html', text: 'not found' };
  if (url === 'https://rival.io/robots.txt') return ok('User-agent: OAI-SearchBot\nDisallow: /\n', 'text/plain');
  if (url === 'https://rival.io/llms.txt') return ok('# Rival\n', 'text/plain');
  if (url.startsWith('https://rival.io/compare/rival-vs-pingis')) return ok(RIVAL_PAGE);
  if (url === 'https://pingis.net/sitemap.xml') return ok('<urlset><url><loc>https://pingis.net/beginners-table-tennis</loc></url><url><loc>https://pingis.net/about</loc></url></urlset>', 'application/xml');
  if (url === 'https://pingis.net/beginners-table-tennis') return ok(PINGIS_PAGE);
  return missing;
};
const extracted = (url: string, title: string, text: string): Extracted => ({
  title, description: null, canonical: null, robots: null, lang: 'en', viewport: null, og: {}, jsonLd: [], headings: [{ level: 1, text: title }],
  links: [], images: [], unlabeled: [], ctas: [], pageHeight: 1000, viewportHeight: 800, heavy: [], totalKb: 100, text, words: text.split(' ').length, href: url, passwordField: false,
});
const browsers: string[] = [];
const fakeBrowser = async (origin: string): Promise<SiteBrowser> => {
  browsers.push(origin);
  return {
    render: async (url) => {
      const page = url.startsWith('https://rival.io/compare/') ? extracted(url, 'Rival vs Pingis', 'Rival has 12 tables and coaching every evening for 450 kr a month.')
        : url === 'https://pingis.net/beginners-table-tennis' ? extracted(url, 'Table tennis for beginners', 'Our beginner group meets on Mondays.') : null;
      return { status: page ? 200 : 404, finalUrl: url, contentType: 'text/html', data: page, consoleErrors: [], failed: [], loadMs: 10, screenshot: null, error: null };
    },
    close: async () => undefined,
  };
};

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_search_competitor_crawl_test';

d('AI search competitor crawls (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.SITE_REVIEW_FUNCTION = 'wgo-SiteReviewFunction-run';
  process.env.FIX_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';

  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { writeRows } = await import('../src/lib/store/write');
  const { forgetFileLists } = await import('../src/lib/store/cache');
  const { stableUuid } = await import('../src/lib/events');
  const { estimateCost } = await import('../src/lib/fixAgent/agent');
  const IS = await import('../src/lib/installSettings');
  const CC = await import('../src/lib/aiSearch/competitorCrawl');
  const { CRAWL_ESTIMATE } = await import('../src/lib/aiSearch/citeReasons');
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
  const call = async (method: string, path: string, body?: unknown, email = OWNER) => {
    IS.forgetSettings();
    forgetFileLists();
    const res = (await api({
      rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: {}, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };
  let pid = '', rivalId = '', otherId = '';
  const base = () => `/api/projects/${pid}/ai-search`;
  const spent = async () => Number((await query<{ month_spent_usd: number }>('SELECT month_spent_usd FROM ai_search_settings WHERE project_id = $1', [pid]))[0].month_spent_usd);
  const crawls = async (email = MEMBER) => {
    const r = await call('GET', `${base()}/competitor-crawls`, undefined, email);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const deps = (model: Model) => ({ model: () => model, fetch: fakeFetch, browser: fakeBrowser });
  const PROMPT = randomUUID();

  /** Answers to one question an hour ago, each citing its urls (own: the brand's, else the competitor's). */
  async function answers(cites: Array<Array<{ url: string; competitorId?: string; own?: boolean }>>) {
    const rows: object[] = [], citations: object[] = [];
    cites.forEach((list, i) => {
      const id = randomUUID(), ts = new Date(Date.now() - 3_600_000 + i * 1000);
      rows.push({
        project_id: pid, ts, id, run_id: randomUUID(), prompt_id: PROMPT, prompt: 'Which table tennis club is best for beginners?', topic: 'clubs', language: 'en', market: null,
        provider: 'openai', model: 'gpt-5-mini', model_version: null, status: 'ok', error_code: null, text: 'Rival and Pingis are both good.',
        search_config: null, input_tokens: 100, output_tokens: 50, search_calls: 1, cost_usd: 0.01, latency_ms: 1, analysis_version: 2,
        brand_mentioned: 1, brand_cited: 0, brand_rank: null, citation_count: list.length, entities: [],
      });
      list.forEach((c, j) => {
        const u = new URL(c.url);
        citations.push({
          project_id: pid, ts, id: stableUuid(`${id}:${j}`), response_id: id, prompt_id: PROMPT, topic: 'clubs', provider: 'openai', model: 'gpt-5-mini',
          url: c.url, host: u.hostname, path: u.pathname, title: 'x', position: j + 1, inline: 1, own: c.own ? 1 : 0, competitor_id: c.competitorId ?? null, analysis_version: 2,
        });
      });
    });
    await writeRows('ai_responses', rows as never);
    await writeRows('ai_citations', citations as never);
    forgetFileLists();
  }

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    process.env.ADMIN_EMAILS = OWNER;
    pid = (await call('POST', '/api/projects', { name: 'Pingis' })).body.id;
    await call('POST', `/api/projects/${pid}/members`, { email: MEMBER, role: 'member' });
    await call('PATCH', '/api/install/ai-search', { enabled: true });
    await execute(`INSERT INTO ai_search_providers (provider, models, budget_unit, budget_limit) VALUES ('openai', '[{"id": "gpt-5-mini"}]', 'usd', 10)`);
    await execute(`INSERT INTO project_sites (project_id, origin) VALUES ($1, 'https://pingis.net') ON CONFLICT (project_id) DO UPDATE SET origin = EXCLUDED.origin`, [pid]);
    const s = await call('PATCH', `${base()}/settings`, {
      enabled: true, brand: 'Pingis', domains: ['pingis.net'], competitors: [{ name: 'Rival', domains: ['rival.io'] }, { name: 'Quiet', domains: ['quiet.io'] }],
      providers: [{ provider: 'openai', model: 'gpt-5-mini', enabled: true }],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    rivalId = s.body.competitors.find((c: { name: string }) => c.name === 'Rival').id;
    otherId = s.body.competitors.find((c: { name: string }) => c.name === 'Quiet').id;
    const cited = { url: 'https://rival.io/compare/rival-vs-pingis?utm_source=openai', competitorId: rivalId };
    await answers([[cited], [cited], [{ url: 'https://rival.io/gone', competitorId: rivalId }]]);
  });

  afterAll(async () => {
    delete process.env.ADMIN_EMAILS;
    delete process.env.SITE_REVIEW_FUNCTION;
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  let first = '';

  it('lets owners start a crawl of a cited competitor, and hands it to the function', async () => {
    expect((await call('POST', `${base()}/competitor-crawls`, { competitorId: rivalId }, MEMBER)).status).toBe(403);
    expect((await call('POST', `${base()}/competitor-crawls`, { competitorId: randomUUID() })).status).toBe(404);
    const quiet = await call('POST', `${base()}/competitor-crawls`, { competitorId: otherId });
    expect(quiet.status).toBe(409);
    expect(quiet.body.error).toMatch(/No answer in this range cited Quiet/);

    invoked.length = 0;
    const r = await call('POST', `${base()}/competitor-crawls`, { competitorId: rivalId });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ competitorId: rivalId, status: 'queued', requestedBy: OWNER, reasons: null });
    first = r.body.id;
    expect(invoked).toEqual([{ mode: 'ai_competitor_crawl', projectId: pid, id: first }]);
    expect((await call('POST', `${base()}/competitor-crawls`, { competitorId: rivalId })).status).toBe(409);
    expect(await crawls()).toMatchObject({ crawls: [{ id: first, status: 'queued' }], estimateUsd: expect.any(Number), model: expect.any(String) });
  });

  it('reads their pages and the brand’s, keeps what the pages back up, and counts the cost towards the cap', async () => {
    const model = new FnModel(() => ({
      reasons: [
        {
          title: 'A comparison page for the exact question', detail: 'It compares the two clubs.', pages: ['p1'],
          quote: { page: 'p1', text: 'coaching every evening for 450 kr a month' }, brand: 'no', brandPages: ['b1'], brandNote: 'No comparison.', suggestion: 'Publish a fair comparison.',
        },
        { title: 'About a page that wasn’t read', detail: 'x', pages: ['p7'], quote: null, brand: 'unknown', brandPages: [], brandNote: null, suggestion: null },
        {
          title: 'Prices on the page', detail: 'It states prices.', pages: ['p1'], quote: { page: 'p1', text: 'free coffee for members' },
          brand: 'partly', brandPages: ['b1', 'b4'], brandNote: null, suggestion: 'State prices.',
        },
      ],
    }));
    fetched.length = 0; browsers.length = 0;
    const before = await spent();
    await CC.runCompetitorCrawl(pid, first, deps(model));
    // the page is fetched without its tracking parameters
    expect(fetched).toContain('https://rival.io/compare/rival-vs-pingis');
    expect(fetched.some((u) => u.includes('utm_source'))).toBe(false);
    expect(browsers).toEqual(['https://rival.io', 'https://pingis.net']);
    expect(model.first).toHaveLength(1);
    expect(model.first[0]).toContain('<untrusted_data source="competitor_pages">');
    expect(model.first[0]).toContain('Which table tennis club is best for beginners?');

    const { crawls: [c] } = await crawls();
    expect(c).toMatchObject({ id: first, status: 'done', error: null, questions: [{ promptId: PROMPT, text: 'Which table tennis club is best for beginners?' }] });
    expect(c.pages).toEqual([
      expect.objectContaining({ ref: 'p1', url: 'https://rival.io/compare/rival-vs-pingis', answers: 2, chosenBy: 'cited', status: 200, error: null }),
      expect.objectContaining({ ref: 'p2', url: 'https://rival.io/gone', answers: 1, status: 404, signals: null }),
      expect.objectContaining({ ref: 'b1', url: 'https://pingis.net/beginners-table-tennis', chosenBy: 'sitemap', status: 200 }),
    ]);
    expect(c.pages[0].signals).toMatchObject({ structuredData: ['FAQPage'], modifiedAt: '2026-11-30', pageType: 'comparison', tables: 1, questionHeadings: 0, namesBrand: false });
    expect(c.pages[2].signals).toMatchObject({ wordsWithoutJs: 0, namesBrand: null });
    expect(c.sites).toEqual([
      { origin: 'https://rival.io', brand: false, blockedCrawlers: ['OAI-SearchBot'], llmsTxt: true },
      { origin: 'https://pingis.net', brand: true, blockedCrawlers: [], llmsTxt: false },
    ]);
    expect(c.reasons).toEqual([
      expect.objectContaining({ title: 'A comparison page for the exact question', quote: { page: 'p1', text: 'coaching every evening for 450 kr a month' }, brand: 'no', brandPages: ['b1'] }),
      expect.objectContaining({ title: 'Prices on the page', quote: null, brand: 'partly', brandPages: ['b1'] }),
    ]);
    const cost = Math.round(estimateCost('global.anthropic.claude-sonnet-5-5', { inputTokens: 6000, outputTokens: 600 })! * 1e6) / 1e6;
    expect(c.costUsd).toBe(cost);
    expect(await spent()).toBeCloseTo(before + cost, 6);
    // run once only
    await CC.runCompetitorCrawl(pid, first, deps(new FnModel(() => new Error('not again'))));
    expect((await crawls()).crawls[0].status).toBe('done');
  });

  it('turns a reason into an AI visibility finding once, for the GitHub Agent', async () => {
    const CF = await import('../src/lib/aiSearch/citeFindings');
    const reasons = async () => (await crawls()).crawls[0].reasons;
    expect((await reasons()).map((r: { fixable: boolean; finding: unknown }) => [r.fixable, r.finding])).toEqual([[true, null], [true, null]]);
    // with the GitHub Agent off, refused before anything is made
    const off = await call('POST', `/api/projects/${pid}/fixes`, { kind: 'cite_reason', crawlId: first, reason: 0 }, MEMBER);
    expect(off.status).toBe(409);
    expect((await reasons())[0].finding).toBeNull();

    await expect(CF.citeReasonFinding(pid, first, 5)).rejects.toThrow(/doesn’t exist/);
    await expect(CF.citeReasonFinding(pid, 'nope', 0)).rejects.toThrow(/crawlId/);
    const id = await CF.citeReasonFinding(pid, first, 0);
    expect(await CF.citeReasonFinding(pid, first, 0)).toBe(id);
    const [r0, r1] = await reasons();
    expect(r1.finding).toBeNull();
    expect(r0.finding).toMatchObject({
      id, category: 'ai_visibility', source: 'ai_search', status: 'open', severity: 'medium', path: '/beginners-table-tennis', impact: 2, fix: null,
      title: 'Answers cite Rival for this: A comparison page for the exact question', suggestion: 'Publish a fair comparison.',
      refs: { responses: [], prompts: [PROMPT], metrics: { competitorCitations: 2 } },
    });
    expect(r0.finding.evidence).toContain('“coaching every evening for 450 kr a month”');
    expect(r0.finding.evidence).toContain('https://rival.io/compare/rival-vs-pingis (cited in 2 answers)');

    await execute(`UPDATE site_findings SET status = 'dismissed' WHERE project_id = $1 AND id = $2`, [pid, id]);
    await expect(CF.citeReasonFinding(pid, first, 0)).rejects.toThrow(/dismissed/);
    expect((await reasons())[0].finding).toMatchObject({ id, status: 'dismissed' });
  });

  it('keeps WGO’s own readings when the cap is reached', async () => {
    const r = await call('POST', `${base()}/competitor-crawls`, { competitorId: rivalId });
    expect(r.status).toBe(200);
    await execute('UPDATE ai_search_settings SET project_cap_usd = 0.000001 WHERE project_id = $1', [pid]);
    const model = new FnModel(() => ({ reasons: [] }));
    await CC.runCompetitorCrawl(pid, r.body.id, deps(model));
    await execute('UPDATE ai_search_settings SET project_cap_usd = NULL WHERE project_id = $1', [pid]);
    expect(model.first).toHaveLength(0);
    const { crawls: [c] } = await crawls();
    expect(c).toMatchObject({ id: r.body.id, status: 'done', reasons: null, costUsd: null, error: expect.stringMatching(/monthly cap/) });
    expect(c.pages[0].signals).toMatchObject({ pageType: 'comparison' });
  });

  it('ends a crawl whose model fails as failed, with nothing reserved left behind and the key redacted', async () => {
    const r = await call('POST', `${base()}/competitor-crawls`, { competitorId: rivalId });
    const before = await spent();
    await CC.runCompetitorCrawl(pid, r.body.id, deps(new FnModel(() => new Error('401 invalid x-api-key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'))));
    const { crawls: [c] } = await crawls();
    expect(c).toMatchObject({ id: r.body.id, status: 'failed', reasons: null });
    expect(c.error).toMatch(/The model couldn’t be used/);
    expect(c.error).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(await spent()).toBeCloseTo(before, 6);
    expect(estimateCost('global.anthropic.claude-sonnet-5-5', CRAWL_ESTIMATE)).toBeGreaterThan(0);
  });

  it('reports a crawl that never finished as failed, and lets owners start another', async () => {
    const r = await call('POST', `${base()}/competitor-crawls`, { competitorId: rivalId });
    await execute(`UPDATE ai_search_competitor_crawls SET status = 'running', started_at = now() - interval '20 minutes' WHERE project_id = $1 AND id = $2`, [pid, r.body.id]);
    expect((await crawls()).crawls[0]).toMatchObject({ id: r.body.id, status: 'failed', error: 'The crawl didn’t finish' });
    expect((await call('POST', `${base()}/competitor-crawls`, { competitorId: rivalId })).status).toBe(200);
  });
});
