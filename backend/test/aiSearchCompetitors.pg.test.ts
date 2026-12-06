/**
 * The competitors report (GET …/ai-search/competitors) and competitor facts on answers, over answers written directly
 * with known numbers: each entity's rates over the answers that looked for it, share of voice over the brand's and
 * the competitors' mentions, answers mentioning a competitor but not the brand, a deleted competitor left out, and
 * answers analysed before competitors were compared counted apart.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSearchCompetitors.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_search_competitors_test';

d('AI search competitors (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { writeRows } = await import('../src/lib/store/write');
  const { forgetFileLists } = await import('../src/lib/store/cache');
  const IS = await import('../src/lib/installSettings');
  const AIM = await import('../src/lib/aiSearch/metrics');
  const api = (await import('../src/handlers/api')).handler;

  const ADMIN = 'admin@example.com', MEMBER = 'member@example.com', STRANGER = 'stranger@example.com';
  const call = async (method: string, path: string, body?: unknown, email = ADMIN, qs: Record<string, string> = {}) => {
    IS.forgetSettings();
    const res = (await api({
      rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: qs, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };

  const DAY = 86_400_000, HOUR = 3_600_000;
  const today = Math.floor(Date.now() / DAY) * DAY;
  const dayA = today - 3 * DAY, dayB = today - DAY;
  const P1 = randomUUID(), P2 = randomUUID();
  let pid = '', rival = '', other = '';
  const ids: Record<string, string> = {};

  type E = [string, 0 | 1, 0 | 1, number | null]; // entity (brand, rival, other or gone), mentioned, cited, rank
  const answer = (name: string, at: number, prompt: string, version: number | null, entities: E[] | null, status = 'ok') => {
    ids[name] ??= randomUUID();
    const id = (e: string) => ({ brand: 'brand', rival, other, gone: '00000000-0000-4000-8000-000000000000' })[e]!;
    const brand = entities?.find((e) => e[0] === 'brand');
    return {
      project_id: pid, ts: new Date(at), id: ids[name], run_id: randomUUID(), prompt_id: prompt, prompt: prompt === P1 ? 'Best club?' : 'Best table?',
      topic: prompt === P1 ? 'clubs' : 'tables', language: null, market: null, provider: 'openai', model: 'gpt-5-mini', model_version: null,
      status, error_code: status === 'failed' ? 'server' : null, text: status === 'failed' ? null : `Answer ${name}`, search_config: null,
      input_tokens: 1, output_tokens: 1, search_calls: 1, cost_usd: 0.01, latency_ms: 1, analysis_version: version,
      brand_mentioned: version == null ? null : brand?.[1] ?? 0, brand_cited: version == null ? null : brand?.[2] ?? 0, brand_rank: brand?.[3] ?? null, citation_count: 0,
      entities: entities?.map(([e, m, c, r]) => ({ id: id(e), mentioned: !!m, cited: !!c, rank: r, method: 'match' })) ?? null,
    };
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    process.env.ADMIN_EMAILS = ADMIN;
    pid = (await call('POST', '/api/projects', { name: 'Pingis' })).body.id;
    await call('POST', `/api/projects/${pid}/members`, { email: MEMBER, role: 'member' });
    const s = await call('PATCH', `/api/projects/${pid}/ai-search/settings`, {
      brand: 'Pingis', domains: ['pingis.net'], competitors: [{ name: 'Rival', domains: ['rival.io'] }, { name: 'Other Co', domains: ['other.co'] }],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    [rival, other] = s.body.competitors.map((c: { id: string }) => c.id);

    await writeRows('ai_responses', [
      answer('a1', dayA + 10 * HOUR, P1, 2, [['brand', 1, 1, 1], ['rival', 1, 1, 2], ['other', 0, 0, null]]),
      answer('a2', dayA + 11 * HOUR, P1, 2, [['brand', 1, 0, 3], ['rival', 1, 0, 1], ['other', 1, 0, 2]]),
      answer('a3', dayB + 10 * HOUR, P2, 2, [['brand', 0, 0, null], ['rival', 1, 0, null], ['other', 0, 0, null]]),
      // analysed before Other Co was added, then again: the later analysis counts
      answer('a4', dayB + 11 * HOUR, P2, 1, null),
      answer('a4', dayB + 11 * HOUR, P2, 2, [['brand', 1, 0, 2], ['rival', 0, 0, null]]),
      // a competitor deleted since is left out
      answer('a5', dayB + 12 * HOUR, P1, 2, [['brand', 0, 0, null], ['rival', 0, 0, null], ['other', 0, 0, null], ['gone', 1, 0, null]]),
      // analysed before competitors were compared, and a failed one: in no rate
      answer('a6', dayB + 13 * HOUR, P1, 1, null),
      answer('a7', dayB + 14 * HOUR, P1, null, null, 'failed'),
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

  it('puts the brand next to each competitor, each over the answers that looked for it', async () => {
    const res = await call('GET', `/api/projects/${pid}/ai-search/competitors`, undefined, MEMBER);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const c = res.body;
    expect(c).toMatchObject({ responses: 5, unanalysed: 1 });
    expect(c.entities).toEqual([
      { id: 'brand', name: 'Pingis', brand: true, responses: 5, mentioned: r(3, 5, 0.6), cited: r(1, 5, 0.2), rank: { average: 2, n: 3 }, recommended: r(0, 0, null), shareOfVoice: 0.4286, mentionedWithoutBrand: 0 },
      { id: rival, name: 'Rival', brand: false, responses: 5, mentioned: r(3, 5, 0.6), cited: r(1, 5, 0.2), rank: { average: 1.5, n: 2 }, recommended: r(0, 0, null), shareOfVoice: 0.4286, mentionedWithoutBrand: 1 },
      // only in the answers analysed after it was added; under five, no share of voice
      { id: other, name: 'Other Co', brand: false, responses: 4, mentioned: r(1, 4, null), cited: r(0, 4, null), rank: { average: 2, n: 1 }, recommended: r(0, 0, null), shareOfVoice: null, mentionedWithoutBrand: 0 },
    ]);
    expect(c.byTopic).toEqual([
      { topic: 'clubs', responses: 3, mentioned: { brand: r(2, 3, null), [rival]: r(2, 3, null), [other]: r(1, 3, null) } },
      { topic: 'tables', responses: 2, mentioned: { brand: r(1, 2, null), [rival]: r(1, 2, null), [other]: r(0, 1, null) } },
    ]);
    expect(c.byModel).toEqual([{ provider: 'openai', model: 'gpt-5-mini', responses: 5, mentioned: { brand: r(3, 5, 0.6), [rival]: r(3, 5, 0.6), [other]: r(1, 4, null) } }]);
    expect(c.series.points).toEqual([
      { t: new Date(dayA).toISOString(), responses: 2, mentioned: { brand: 2, [rival]: 2, [other]: 1 } },
      { t: new Date(dayB).toISOString(), responses: 3, mentioned: { brand: 1, [rival]: 1, [other]: 0 } },
    ]);
    expect(c.limitations.length).toBeGreaterThan(0);
    // filters narrow it like the other reports
    expect((await AIM.competitors(pid, { topic: 'tables' })).entities.map((e) => [e.name, e.responses, e.mentioned.numerator])).toEqual([['Pingis', 2, 1], ['Rival', 2, 1], ['Other Co', 1, 0]]);
  });

  it('names each answer’s competitors as the settings name them now', async () => {
    const list = await AIM.responses(pid, { limit: '20' });
    const a1 = list.find((a) => a.id === ids.a1)!;
    expect(a1.facts?.competitors).toEqual([
      { id: rival, name: 'Rival', mentioned: true, cited: true, rank: 2, recommended: null, sentiment: null },
      { id: other, name: 'Other Co', mentioned: false, cited: false, rank: null, recommended: null, sentiment: null },
    ]);
    expect(list.find((a) => a.id === ids.a5)!.facts?.competitors?.find((x) => x.mentioned)).toEqual({ id: '00000000-0000-4000-8000-000000000000', name: null, mentioned: true, cited: false, rank: null, recommended: null, sentiment: null });
    // analysed before competitors were compared
    expect(list.find((a) => a.id === ids.a6)!.facts).toMatchObject({ analysisVersion: 1, competitors: null });
    const latest = await AIM.latestByPrompt(pid, {});
    expect(latest.find((l) => l.promptId === P2)!.facts?.competitorsMentioned).toEqual([]);
  });

  it('shows competitors to members only', async () => {
    expect((await call('GET', `/api/projects/${pid}/ai-search/competitors`, undefined, STRANGER)).status).toBe(404);
    expect((await call('GET', `/api/projects/${pid}/ai-search/competitors`, undefined, MEMBER, { from: new Date(today - 500 * DAY).toISOString() })).status).toBe(400);
  });
});
