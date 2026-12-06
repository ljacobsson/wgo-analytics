/**
 * The AI search reports (GET …/ai-search/visibility, /citations, /responses) over answers written directly, with known
 * numbers: what each rate is a share of (failed and unanalysed answers aren't), a rate under five answers withheld, the
 * latest analysis of an answer winning, the breakdowns and the daily series, citation shares, paging, filters, and
 * that only the project's members see its answers.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSearchMetrics.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_search_metrics_test';

d('AI search reports (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { writeRows } = await import('../src/lib/store/write');
  const { forgetFileLists } = await import('../src/lib/store/cache');
  const IS = await import('../src/lib/installSettings');
  const api = (await import('../src/handlers/api')).handler;
  const { VISIBILITY_LIMITATIONS } = await import('../src/lib/aiSearch/metrics');

  const ADMIN = 'admin@example.com', MEMBER = 'member@example.com', STRANGER = 'stranger@example.com';
  const ev = (method: string, path: string, body: unknown, email: string, qs: Record<string, string> = {}) => ({
    rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: qs, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async (method: string, path: string, body?: unknown, email = ADMIN, qs?: Record<string, string>) => {
    IS.forgetSettings();
    const res = (await api(ev(method, path, body, email, qs) as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };
  const get = (what: string, qs: Record<string, string> = {}, email = MEMBER) => call('GET', `/api/projects/${pid}/ai-search/${what}`, undefined, email, qs);

  const DAY = 86_400_000, HOUR = 3_600_000;
  const today = Math.floor(Date.now() / DAY) * DAY;
  const dayA = today - 3 * DAY, dayB = today - DAY;
  let pid = '', other = '', rival = '', otherCo = '';
  const P1 = randomUUID(), P2 = randomUUID(), P3 = randomUUID();
  const prompts: Record<string, { text: string; topic: string | null; language: string; market: string | null }> = {
    [P1]: { text: 'Best ping pong club in Stockholm?', topic: 'clubs', language: 'sv', market: 'SE' },
    [P2]: { text: 'Which table tennis table should I buy?', topic: 'tables', language: 'sv', market: null },
    [P3]: { text: 'Where can I play table tennis?', topic: null, language: 'en', market: null },
  };
  const ids: Record<string, string> = {};

  type Facts = { v: number | null; m?: 0 | 1; c?: 0 | 1; rank?: number | null };
  type Cite = { url: string; inline: boolean; own: 0 | 1 | null; competitor?: () => string };
  const answer = (project: string, name: string, at: number, prompt: string, o: { model?: string; version?: string; status?: string; search?: number; facts: Facts }) => {
    ids[name] ??= randomUUID();
    const failed = o.status === 'failed';
    return {
      project_id: project, ts: new Date(at), id: ids[name], run_id: randomUUID(), prompt_id: prompt, prompt: prompts[prompt].text,
      topic: prompts[prompt].topic, language: prompts[prompt].language, market: prompts[prompt].market, provider: 'openai', model: o.model ?? 'gpt-5-mini',
      model_version: failed ? null : `${o.model ?? 'gpt-5-mini'}-${o.version ?? '2025-08-07'}`, status: o.status ?? 'ok', error_code: failed ? 'server' : null,
      text: failed ? null : `Answer ${name}`, search_config: null, input_tokens: failed ? null : 1000, output_tokens: failed ? null : 200,
      search_calls: failed ? null : o.search ?? 1, cost_usd: failed ? null : 0.01, latency_ms: 1000,
      analysis_version: o.facts.v, brand_mentioned: o.facts.m ?? null, brand_cited: o.facts.c ?? null, brand_rank: o.facts.rank ?? null,
      citation_count: null,
    };
  };
  const cites = (project: string, name: string, at: number, prompt: string, list: Cite[]) => list.map((c, i) => {
    const u = new URL(c.url);
    return {
      project_id: project, ts: new Date(at), id: randomUUID(), response_id: ids[name], prompt_id: prompt, topic: prompts[prompt].topic,
      provider: 'openai', model: 'gpt-5-mini', url: c.url, host: u.hostname.replace(/^www\./, ''), path: u.pathname, title: `Title ${i + 1}`,
      position: i + 1, inline: c.inline ? 1 : 0, own: c.own, competitor_id: c.competitor?.() ?? null,
    };
  });

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    process.env.ADMIN_EMAILS = ADMIN;

    pid = (await call('POST', '/api/projects', { name: 'Pingis' })).body.id;
    other = (await call('POST', '/api/projects', { name: 'Other' })).body.id;
    await call('POST', `/api/projects/${pid}/members`, { email: MEMBER, role: 'member' });
    await call('PATCH', '/api/install/ai-search', { enabled: true });
    const s = await call('PATCH', `/api/projects/${pid}/ai-search/settings`, {
      brand: 'Pingis', domains: ['pingis.net'], competitors: [{ name: 'Rival', domains: ['rival.io'] }, { name: 'Other Co', domains: ['other.co'] }],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    [rival, otherCo] = s.body.competitors.map((c: { id: string }) => c.id);

    const ownRanking = 'https://pingis.net/ranking', ownBlog = 'https://www.pingis.net/blog';
    await writeRows('ai_responses', [
      // day A: two answers to P1, both mention the brand (ranked 1st and 3rd); r1 cites the brand, r2 only lists its blog
      answer(pid, 'r1', dayA + 12 * HOUR, P1, { facts: { v: 1, m: 1, c: 1, rank: 1 } }),
      answer(pid, 'r2', dayA + 13 * HOUR, P1, { facts: { v: 1, m: 1, c: 0, rank: 3 } }),
      // day B: r3 didn't search or mention; r4 was analysed again (the newer analysis counts) and came from a new
      // version of the model; r5 failed
      answer(pid, 'r3', dayB + 10 * HOUR, P2, { search: 0, facts: { v: 1, m: 0, c: 0 } }),
      answer(pid, 'r4', dayB + 11 * HOUR, P2, { version: '2026-11-20', facts: { v: 1, m: 0, c: 0 } }),
      answer(pid, 'r4', dayB + 11 * HOUR, P2, { version: '2026-11-20', facts: { v: 2, m: 1, c: 0, rank: 2 } }),
      answer(pid, 'r5', dayB + 12 * HOUR, P1, { status: 'failed', facts: { v: null } }),
      // another model, first asked on day B: r6 cites the brand without naming it; r7 wasn't analysed
      answer(pid, 'r6', dayB + 13 * HOUR, P3, { model: 'gpt-4.1-mini', facts: { v: 1, m: 0, c: 1 } }),
      answer(pid, 'r7', dayB + 14 * HOUR, P3, { model: 'gpt-4.1-mini', facts: { v: null } }),
      // outside the default 30 days
      answer(pid, 'old', today - 40 * DAY, P1, { facts: { v: 1, m: 1, c: 1, rank: 1 } }),
      // another project's answer, mentioning everything
      answer(other, 'x', dayB + 12 * HOUR, P1, { facts: { v: 1, m: 1, c: 1, rank: 1 } }),
    ]);
    await writeRows('ai_citations', [
      ...cites(pid, 'r1', dayA + 12 * HOUR, P1, [{ url: ownRanking, inline: true, own: 1 }, { url: 'https://rival.io/', inline: true, own: 0, competitor: () => rival }]),
      ...cites(pid, 'r2', dayA + 13 * HOUR, P1, [{ url: 'https://example.com/guide', inline: true, own: 0 }, { url: ownBlog, inline: false, own: 1 }]),
      ...cites(pid, 'r4', dayB + 11 * HOUR, P2, [{ url: 'https://www.rival.io/tables', inline: false, own: 0, competitor: () => rival }]),
      ...cites(pid, 'r6', dayB + 13 * HOUR, P3, [{ url: ownRanking, inline: true, own: 1 }]),
      ...cites(pid, 'old', today - 40 * DAY, P1, [{ url: ownRanking, inline: true, own: 1 }]),
      ...cites(other, 'x', dayB + 12 * HOUR, P1, [{ url: ownRanking, inline: true, own: 1 }]),
    ]);
    forgetFileLists();
  });

  afterAll(async () => {
    delete process.env.ADMIN_EMAILS;
    await closeDb();
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  const r = (numerator: number, denominator: number, rate: number | null) => ({ numerator, denominator, rate });

  it('counts the analysed answers, each rate a share of them', async () => {
    const res = await get('visibility');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const v = res.body;
    // r1, r2, r3, r4 (its latest analysis), r6: the failed r5, unanalysed r7, old answer and other project's aren't counted
    expect(v).toMatchObject({
      responses: 5, failed: 1,
      mentioned: r(3, 5, 0.6), // r1, r2, r4
      cited: r(2, 5, 0.4), // r1, r6
      sourced: r(3, 5, 0.6), // an own page among the sources: r1, r2, r6
      searched: r(4, 5, 0.8), // all but r3
      rank: { average: 2, n: 3 }, // 1, 3, 2
      limitations: VISIBILITY_LIMITATIONS,
    });
    expect(v.byProvider).toEqual([expect.objectContaining({ provider: 'openai', responses: 5, mentioned: r(3, 5, 0.6) })]);
    // under five answers a rate is withheld, its counts aren't
    expect(v.byModel).toEqual([
      expect.objectContaining({ provider: 'openai', model: 'gpt-5-mini', responses: 4, mentioned: r(3, 4, null), cited: r(1, 4, null), rank: { average: 2, n: 3 } }),
      expect.objectContaining({ provider: 'openai', model: 'gpt-4.1-mini', responses: 1, mentioned: r(0, 1, null), cited: r(1, 1, null), rank: { average: null, n: 0 } }),
    ]);
    expect(v.byTopic.map((t: { topic: string | null; responses: number; mentioned: { numerator: number } }) => [t.topic, t.responses, t.mentioned.numerator]))
      .toEqual([['clubs', 2, 2], ['tables', 2, 1], [null, 1, 0]]);
    expect(v.byPrompt.map((p: { promptId: string; prompt: string; responses: number }) => [p.promptId, p.prompt, p.responses]))
      .toEqual(expect.arrayContaining([[P1, prompts[P1].text, 2], [P2, prompts[P2].text, 2], [P3, prompts[P3].text, 1]]));
    expect(v.byLanguage.map((t: { language: string | null; responses: number; mentioned: { numerator: number } }) => [t.language, t.responses, t.mentioned.numerator]))
      .toEqual([['sv', 4, 3], ['en', 1, 0]]);
    expect(v.byMarket.map((t: { market: string | null; responses: number; mentioned: { numerator: number } }) => [t.market, t.responses, t.mentioned.numerator]))
      .toEqual([[null, 3, 1], ['SE', 2, 2]]);
    const day = (t: number, responses: number, mentioned: number, cited: number) => ({ t: new Date(t).toISOString(), responses, mentioned, cited });
    expect(v.series).toEqual({
      bucketSeconds: 86400,
      points: [day(dayA, 2, 2, 1), day(dayB, 3, 1, 1)],
      byModel: [
        { provider: 'openai', model: 'gpt-5-mini', points: [day(dayA, 2, 2, 1), day(dayB, 2, 1, 0)] },
        { provider: 'openai', model: 'gpt-4.1-mini', points: [day(dayB, 1, 0, 1)] },
      ],
    });
    // r4 came from a new version; gpt-4.1-mini was first asked after the window's first day (the failed r5 reports no version)
    expect(v.modelChanges).toEqual([
      { at: new Date(dayB + 11 * HOUR).toISOString(), kind: 'version', provider: 'openai', model: 'gpt-5-mini', from: 'gpt-5-mini-2025-08-07', to: 'gpt-5-mini-2026-11-20' },
      { at: new Date(dayB + 13 * HOUR).toISOString(), kind: 'added', provider: 'openai', model: 'gpt-4.1-mini', from: null, to: 'gpt-4.1-mini-2025-08-07' },
    ]);
  });

  it('narrows to a model, topic, language, market, question or window', async () => {
    expect((await get('visibility', { model: 'gpt-5-mini' })).body).toMatchObject({ responses: 4, failed: 1, mentioned: r(3, 4, null) });
    // one model: its own changes only, and nothing was added
    expect((await get('visibility', { model: 'gpt-4.1-mini' })).body.modelChanges).toEqual([]);
    expect((await get('visibility', { language: 'EN' })).body).toMatchObject({ responses: 1, failed: 0, cited: r(1, 1, null) });
    expect((await get('visibility', { market: 'se' })).body).toMatchObject({ responses: 2, failed: 1, mentioned: r(2, 2, null) });
    expect((await get('visibility', { language: 'sv', market: 'SE', topic: 'tables' })).body).toMatchObject({ responses: 0 });
    expect((await get('visibility', { language: 'not a tag' })).status).toBe(400);
    expect((await get('visibility', { market: 'Sweden' })).status).toBe(400);
    expect((await get('visibility', { topic: 'clubs' })).body).toMatchObject({ responses: 2, failed: 1, rank: { average: 2, n: 2 } });
    expect((await get('visibility', { promptId: P2 })).body).toMatchObject({ responses: 2, failed: 0, mentioned: r(1, 2, null) });
    expect((await get('visibility', { provider: 'openai', from: new Date(dayB).toISOString() })).body).toMatchObject({ responses: 3, failed: 1 });
    // a longer window takes in the old answer
    const long = (await get('visibility', { from: new Date(today - 60 * DAY).toISOString() })).body;
    expect(long).toMatchObject({ responses: 6, mentioned: r(4, 6, 0.6667), cited: r(3, 6, 0.5) });
    expect((await get('visibility', { provider: 'nope' })).status).toBe(400);
    expect((await get('visibility', { promptId: 'nope' })).status).toBe(400);
    expect((await get('visibility', { from: new Date(today - 500 * DAY).toISOString() })).status).toBe(400);
    expect((await get('visibility', { from: new Date(today).toISOString(), to: new Date(today - DAY).toISOString() })).status).toBe(400);
  });

  it('shares the cited domains, the brand’s own pages and its competitors', async () => {
    const res = await get('citations');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const c = res.body;
    // every answer that didn't fail: r1, r2, r3, r4, r6, r7; four of them cite something
    expect(c).toMatchObject({ responses: 6, citing: 4 });
    expect(c.domains).toEqual([
      { host: 'pingis.net', own: true, competitorId: null, competitor: null, responses: 3, inline: 2, share: 0.5 },
      { host: 'rival.io', own: false, competitorId: rival, competitor: 'Rival', responses: 2, inline: 1, share: 0.3333 },
      { host: 'example.com', own: false, competitorId: null, competitor: null, responses: 1, inline: 1, share: 0.1667 },
    ]);
    expect(c.ownPages).toEqual([
      { url: 'https://pingis.net/ranking', path: '/ranking', title: 'Title 1', responses: 2, inline: 2 },
      { url: 'https://www.pingis.net/blog', path: '/blog', title: 'Title 2', responses: 1, inline: 0 },
    ]);
    expect(c.competitors).toEqual([
      { id: rival, name: 'Rival', responses: 2, inline: 1, share: 0.3333 },
      { id: otherCo, name: 'Other Co', responses: 0, inline: 0, share: 0 },
    ]);
    // under five answers, no shares
    const few = (await get('citations', { topic: 'clubs' })).body;
    expect(few).toMatchObject({ responses: 2, citing: 2 });
    expect(few.domains.map((x: { host: string; responses: number; share: number | null }) => [x.host, x.responses, x.share]))
      .toEqual([['pingis.net', 2, null], ['example.com', 1, null], ['rival.io', 1, null]]);
  });

  it('lists the answers newest first, a page at a time, with their facts and citations', async () => {
    const first = await get('responses', { limit: '3' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.map((a: { id: string }) => a.id)).toEqual([ids.r7, ids.r6, ids.r5]);
    const [r7, r6, r5] = first.body;
    expect(r7.facts).toBeNull();
    expect(r5).toMatchObject({ status: 'failed', errorCode: 'server', text: null, facts: null, citations: [] });
    expect(r6).toMatchObject({
      promptId: P3, prompt: prompts[P3].text, topic: null, provider: 'openai', model: 'gpt-4.1-mini', modelVersion: 'gpt-4.1-mini-2025-08-07', status: 'ok',
      at: new Date(dayB + 13 * HOUR).toISOString(), searchCalls: 1,
      facts: { brandMentioned: false, brandCited: true, brandRank: null, method: 'match', analysisVersion: 1, competitors: null },
      citations: [{ url: 'https://pingis.net/ranking', title: 'Title 1', position: 1, inline: true, own: true, competitorId: null }],
    });

    const next = await get('responses', { limit: '3', before: r5.at });
    // r4 once, with its latest analysis
    expect(next.body.map((a: { id: string }) => a.id)).toEqual([ids.r4, ids.r3, ids.r2]);
    expect(next.body[0].facts).toEqual({ brandMentioned: true, brandCited: false, brandRank: 2, method: 'match', analysisVersion: 2, competitors: null, classification: null });
    expect(next.body[0].citations).toEqual([{ url: 'https://www.rival.io/tables', title: 'Title 1', position: 1, inline: false, own: false, competitorId: rival }]);
    const last = await get('responses', { limit: '3', before: next.body[2].at });
    expect(last.body.map((a: { id: string }) => a.id)).toEqual([ids.r1]);
    expect(last.body[0].citations.map((x: { position: number; own: boolean; competitorId: string | null }) => [x.position, x.own, x.competitorId]))
      .toEqual([[1, true, null], [2, false, rival]]);

    expect((await get('responses', { promptId: P1 })).body.map((a: { id: string }) => a.id)).toEqual([ids.r5, ids.r2, ids.r1]);
    expect((await get('responses', { before: 'yesterday-ish' })).status).toBe(400);
    expect((await get('responses', { limit: '1000' })).body).toHaveLength(7);
  });

  it('shows a project’s answers to its members only', async () => {
    for (const what of ['visibility', 'citations', 'responses']) {
      expect((await get(what, {}, MEMBER)).status, what).toBe(200);
      expect([403, 404], what).toContain((await get(what, {}, STRANGER)).status);
    }
    // the other project's answer stays in the other project
    const o = await call('GET', `/api/projects/${other}/ai-search/responses`, undefined, ADMIN);
    expect(o.body.map((a: { id: string }) => a.id)).toEqual([ids.x]);
    expect((await call('GET', `/api/projects/${other}/ai-search/visibility`, undefined, ADMIN)).body).toMatchObject({ responses: 1, failed: 0 });
  });
});
