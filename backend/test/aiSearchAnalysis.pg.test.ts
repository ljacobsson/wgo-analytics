/**
 * Analysing AI search answers again and classifying them (lib/aiSearch/analysis.ts), end to end over answers written
 * as a run would: a range read again from the stored raw responses with a competitor added since (new analysis
 * versions, their citations, the earlier ones left alone), a run's answers classified by a scripted model through the
 * real agent loop (the cost reserved and settled, what's kept and what isn't), the project's cap stopping it, a model
 * that can't be used, one job at a time per project, and a job resuming where it stopped.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSearchAnalysis.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const invoked: Array<{ mode: string; projectId: string; id: string }> = [];
vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send(cmd: { input: { Payload: Uint8Array } }) { invoked.push(JSON.parse(Buffer.from(cmd.input.Payload).toString())); return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));

/** Answers each conversation from what it's about: `reply` sees the first message and how many turns came before. */
type Reply = { tool?: object; text?: string } | Error;
class FnModel extends Model {
  first: string[] = [];
  constructor(private readonly reply: (first: string, turn: number) => Reply) { super(); }
  updateConfig() {}
  getConfig() { return { modelId: 'scripted' }; }
  async *stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    const first = messages[0].content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    if (messages.length === 1) this.first.push(first);
    const t = messages.length === 1 ? this.reply(first, 0) : messages.at(-1)!.content.some((b) => (b as { type?: string }).type === 'toolResultBlock') ? { text: 'Done.' } : this.reply(first, messages.length);
    if (t instanceof Error) throw t;
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if (t.text) {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: t.text } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    if (t.tool) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: 'submit_classification', toolUseId: randomUUID() } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(t.tool) } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    yield { type: 'modelMessageStopEvent', stopReason: t.tool ? 'toolUse' : 'endTurn' };
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 3000, outputTokens: 300, totalTokens: 3300 } };
  }
}

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_search_analysis_test';

d('AI search analyses (PostgreSQL)', async () => {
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
  const { location } = await import('../src/lib/store/files');
  const { stableUuid } = await import('../src/lib/events');
  const IS = await import('../src/lib/installSettings');
  const AZ = await import('../src/lib/aiSearch/analyze');
  const AA = await import('../src/lib/aiSearch/analysis');
  const { rawKeyOf } = await import('../src/lib/aiSearch/execute');
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
  const call = async (method: string, path: string, body?: unknown, email = OWNER, qs: Record<string, string> = {}) => {
    IS.forgetSettings();
    const res = (await api({
      rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: qs, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };
  let pid = '', rival = '', newco = '';
  const base = () => `/api/projects/${pid}/ai-search`;
  const spent = async () => Number((await query<{ month_spent_usd: number }>('SELECT month_spent_usd FROM ai_search_settings WHERE project_id = $1', [pid]))[0].month_spent_usd);
  const job = async (id: string) => (await call('GET', `${base()}/analyses`)).body.find((a: { id: string }) => a.id === id);
  const responses = async () => {
    forgetFileLists();
    const r = await call('GET', `${base()}/responses`, undefined, MEMBER, { limit: '50' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return new Map<string, { facts: Record<string, any>; citations: Array<{ url: string; competitorId: string | null }>; text: string }>(r.body.map((x: { id: string }) => [x.id, x]));
  };

  const HOUR = 3_600_000;
  const t0 = Date.now() - 48 * HOUR;
  const runId = randomUUID(), promptId = randomUUID();
  const ids = { a1: randomUUID(), a2: randomUUID(), a3: randomUUID(), a4: randomUUID(), a5: randomUUID() };
  const TEXT = {
    a1: '1. Pingis — great coaching and open late.\n2. Rival — pricey.\n\nSee Newco too.',
    a2: 'Rival is the best option for beginners.',
    a3: 'Try your local library.',
    a4: 'Pingis is ok.',
  };
  const CITES: Record<string, Array<{ url: string; title: string }>> = {
    a1: [{ url: 'https://pingis.net/ranking', title: 'Ranking' }, { url: 'https://newco.se/', title: 'Newco' }],
    a2: [{ url: 'https://rival.io/', title: 'Rival' }],
    a3: [], a4: [],
  };
  /** an OpenAI Responses API body, as stored */
  const rawOf = (text: string, cites: Array<{ url: string; title: string }>) => ({
    status: 'completed', model: 'gpt-5-mini-2026-01-01', usage: { input_tokens: 100, output_tokens: 50 },
    output: [{ type: 'message', role: 'assistant', content: [{
      type: 'output_text', text,
      annotations: cites.map((c) => ({ type: 'url_citation', url: c.url, title: c.title, start_index: 0, end_index: 1 })),
    }] }],
  });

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
    const s = await call('PATCH', `${base()}/settings`, {
      brand: 'Pingis', domains: ['pingis.net'], competitors: [{ name: 'Rival', domains: ['rival.io'] }],
      description: 'Pingis is a table tennis club in Malmö with expert coaching. Courts are open until 23 every day.',
    });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    rival = s.body.competitors[0].id;

    // a run that asked one question five times: four answers (one without its raw response) and a failure
    await execute(`INSERT INTO ai_search_runs (project_id, id, trigger, status, created_at, finished_at) VALUES ($1, $2, 'manual', 'done', $3, $4)`,
      [pid, runId, new Date(t0 - 60_000), new Date(t0 + 10 * 60_000)]);
    const subject = { brand: 'Pingis', aliases: [], domains: ['pingis.net'], competitors: s.body.competitors };
    const rows: object[] = [], cites: object[] = [];
    for (const [i, name] of (['a1', 'a2', 'a3', 'a4', 'a5'] as const).entries()) {
      const ts = t0 + i * 60_000, id = ids[name];
      const failed = name === 'a5';
      const text = failed ? null : TEXT[name];
      const c = failed ? [] : CITES[name].map((x, j) => ({ ...x, position: j + 1, inline: true }));
      const rawKey = failed || name === 'a4' ? null : rawKeyOf(pid, ts, id);
      if (rawKey) await location().put(rawKey, gzipSync(Buffer.from(JSON.stringify(rawOf(text!, CITES[name])))));
      await execute(
        `INSERT INTO ai_search_executions (project_id, id, run_id, prompt_id, provider, model, status, attempts, raw_key, started_at, finished_at)
         VALUES ($1, $2, $3, $4, 'openai', 'gpt-5-mini', $5, 1, $6, $7, $7)`, [pid, id, runId, promptId, failed ? 'failed' : 'done', rawKey, new Date(ts)]);
      const entities = text == null ? null : AZ.analyzeEntities(text, c, subject);
      rows.push({
        project_id: pid, ts: new Date(ts), id, run_id: runId, prompt_id: promptId, prompt: 'Best table tennis club in Malmö?', topic: 'clubs', language: 'en', market: null,
        provider: 'openai', model: 'gpt-5-mini', model_version: 'gpt-5-mini-2026-01-01', status: failed ? 'failed' : 'ok', error_code: failed ? 'server' : null, text,
        search_config: null, input_tokens: 100, output_tokens: 50, search_calls: 1, cost_usd: 0.01, latency_ms: 1, analysis_version: entities ? AZ.ANALYSIS_VERSION : null,
        brand_mentioned: entities ? +entities[0].mentioned : null, brand_cited: entities ? +entities[0].cited : null, brand_rank: entities?.[0].rank ?? null,
        citation_count: c.length, entities,
      });
      for (const x of c) {
        const u = new URL(x.url);
        const whose = AZ.classifyCitation(x.url, subject);
        cites.push({
          project_id: pid, ts: new Date(ts), id: stableUuid(`${id}:${x.position}`), response_id: id, prompt_id: promptId, topic: 'clubs', provider: 'openai', model: 'gpt-5-mini',
          url: x.url, host: u.hostname, path: u.pathname, title: x.title, position: x.position, inline: 1, own: whose.own ? 1 : 0, competitor_id: whose.competitorId,
        });
      }
    }
    await writeRows('ai_responses', rows as never);
    await writeRows('ai_citations', cites as never);
    forgetFileLists();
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

  const range = () => ({ from: new Date(t0 - HOUR).toISOString(), to: new Date().toISOString() });
  const noModel = { model: () => { throw new Error('no model needed'); } };

  it('estimates an analysis, and only owners start one', async () => {
    const e = await call('GET', `${base()}/analyses/estimate`, undefined, MEMBER, { ...range(), classify: '1' });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    // four answered, one without a raw response; three mention the brand or a competitor: Sonnet 5.5, 3,500 in and 800 out each
    expect(e.body).toMatchObject({ answers: 4, unavailable: 1, toClassify: 3, estimateUsd: 0.045 });
    expect(e.body.model).toContain('Amazon Bedrock');
    expect((await call('GET', `${base()}/analyses/estimate`, undefined, MEMBER, range())).body).toMatchObject({ toClassify: 0, estimateUsd: 0 });
    expect((await call('POST', `${base()}/analyses`, range(), MEMBER)).status).toBe(403);
    expect((await call('POST', `${base()}/analyses`, { ...range(), classify: 'yes' })).status).toBe(400);
    expect((await call('POST', `${base()}/analyses`, { from: '2026-01-01', to: '2025-01-01' })).status).toBe(400);
  });

  it('reads a range again from the raw responses, finding a competitor added since', async () => {
    const s = await call('PATCH', `${base()}/settings`, { competitors: [{ id: rival, name: 'Rival', domains: ['rival.io'] }, { name: 'Newco', domains: ['newco.se'] }] });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    newco = s.body.competitors[1].id;
    const before = await responses();
    expect(before.get(ids.a1)!.facts.competitors.map((c: { id: string }) => c.id)).toEqual([rival]);

    const started = await call('POST', `${base()}/analyses`, range());
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body).toMatchObject({ kind: 'range', status: 'queued', classify: false, requestedBy: OWNER, model: null });
    expect(invoked.at(-1)).toEqual({ mode: 'ai_analyze', projectId: pid, id: started.body.id });
    expect((await call('POST', `${base()}/analyses`, range())).status).toBe(409);

    await AA.runAnalysis(pid, started.body.id, noModel);
    expect(await job(started.body.id)).toMatchObject({ status: 'done', counts: { total: 4, done: 3, skipped: 1, classified: 0, failed: 0 }, error: null });

    const after = await responses();
    const a1 = after.get(ids.a1)!;
    expect(a1.facts.analysisVersion).toBe(3);
    expect(a1.facts.competitors).toEqual([
      { id: rival, name: 'Rival', mentioned: true, cited: false, rank: 2, recommended: null, sentiment: null },
      { id: newco, name: 'Newco', mentioned: true, cited: true, rank: null, recommended: null, sentiment: null },
    ]);
    // its citations of the new analysis only, the cited domain now Newco's
    expect(a1.citations.map((c) => [c.url, c.competitorId])).toEqual([['https://pingis.net/ranking', null], ['https://newco.se/', newco]]);
    // without its raw response, an answer keeps its analysis
    expect(after.get(ids.a4)!.facts.analysisVersion).toBe(2);
    expect(after.get(ids.a4)!.facts.competitors.map((c: { id: string }) => c.id)).toEqual([rival]);

    const cites = (await call('GET', `${base()}/citations`, undefined, MEMBER, range())).body;
    expect(cites.domains.find((x: { host: string }) => x.host === 'newco.se')).toMatchObject({ competitorId: newco, responses: 1 });
    expect(cites.domains.find((x: { host: string }) => x.host === 'pingis.net')).toMatchObject({ own: true, responses: 1 });
    const comp = (await call('GET', `${base()}/competitors`, undefined, MEMBER, range())).body;
    expect(comp.entities.find((x: { id: string }) => x.id === newco)).toMatchObject({ responses: 3, mentioned: { numerator: 1, denominator: 3 } });
  });

  it('classifies a finished run’s answers, keeping only what its quotes support', async () => {
    expect((await call('PATCH', `${base()}/settings`, { classify: true, projectCapUsd: 5 })).status).toBe(200);
    const settings = (await call('GET', `${base()}/settings`, undefined, MEMBER)).body;
    expect(settings).toMatchObject({ classify: true, analysisModel: { perAnswerUsd: 0.015 } });
    await AA.enqueueRunClassification(pid, runId);
    await AA.enqueueRunClassification(pid, runId);
    const jobs = (await call('GET', `${base()}/analyses`)).body.filter((a: { kind: string }) => a.kind === 'run');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ runId, status: 'queued', classify: true });

    const model = new FnModel((m) => {
      if (m.includes('great coaching')) {
        return { tool: {
          entities: [
            { id: 'brand', recommended: true, sentiment: 'positive', evidence: ['Pingis — great coaching'], confidence: 0.9 },
            { id: rival, recommended: false, sentiment: 'negative', evidence: ['Rival — pricey'], confidence: 0.8 },
            { id: newco, recommended: true, sentiment: 'neutral', evidence: ['Newco is excellent'], confidence: 0.5 }, // not in the answer
          ],
          issues: [
            { kind: 'outdated', claim: 'The answer only says open late.', answerQuote: 'open late', sourceQuote: 'Courts are open until 23 every day', confidence: 0.6 },
            { kind: 'inaccurate', claim: 'Made up.', answerQuote: 'great coaching', sourceQuote: 'Pingis has no coaches', confidence: 0.9 },
          ],
        } };
      }
      if (m.includes('Rival is the best option')) {
        return { tool: { entities: [{ id: rival, recommended: true, sentiment: 'positive', evidence: ['Rival is the best option'], confidence: 0.9 }], issues: [] } };
      }
      return { text: 'I would rather not.' }; // a4: never submits
    });
    const before = await spent();
    await AA.runAnalysis(pid, jobs[0].id, { model: () => model });
    // a3 mentions nobody: no call; a4's calls submit nothing
    expect(model.first).toHaveLength(3);
    expect(model.first.every((m) => m.includes('<untrusted_data source="answer">') && m.includes('Courts are open until 23'))).toBe(true);
    // six model turns of 3,000 in and 300 out on Sonnet 5.5: $0.054, reserved per answer and settled
    expect(await job(jobs[0].id)).toMatchObject({ status: 'done', counts: { total: 4, done: 3, classified: 3, failed: 1, skipped: 0 }, costUsd: 0.054, model: expect.stringContaining('Sonnet') });
    expect(Math.round((await spent() - before) * 1e6) / 1e6).toBe(0.054);

    const r = await responses();
    const a1 = r.get(ids.a1)!.facts;
    expect(a1.analysisVersion).toBe(4);
    expect(a1.classification).toEqual({
      recommended: true, sentiment: 'positive', confidence: 0.9, evidence: ['Pingis — great coaching'],
      issues: [{ kind: 'outdated', claim: 'The answer only says open late.', answerQuote: 'open late', sourceQuote: 'Courts are open until 23 every day', confidence: 0.6 }],
    });
    expect(a1.competitors).toEqual([
      { id: rival, name: 'Rival', mentioned: true, cited: false, rank: 2, recommended: false, sentiment: 'negative' },
      { id: newco, name: 'Newco', mentioned: true, cited: true, rank: null, recommended: null, sentiment: null },
    ]);
    expect(r.get(ids.a2)!.facts.classification).toMatchObject({ recommended: false, sentiment: null, issues: [] });
    expect(r.get(ids.a3)!.facts.classification).toEqual({ recommended: false, sentiment: null, confidence: null, evidence: [], issues: [] });
    expect(r.get(ids.a4)!.facts.classification).toBeNull();

    const v = (await call('GET', `${base()}/visibility`, undefined, MEMBER, range())).body;
    expect(v).toMatchObject({ classified: 3, recommended: { numerator: 1, denominator: 3, rate: null }, sentiment: { positive: 1, neutral: 0, negative: 0, mixed: 0 } });
    expect(v.issues).toEqual([expect.objectContaining({ kind: 'outdated', responseId: ids.a1, promptId, provider: 'openai', model: 'gpt-5-mini' })]);
    const comp = (await call('GET', `${base()}/competitors`, undefined, MEMBER, range())).body;
    expect(comp.entities.find((x: { id: string }) => x.id === 'brand').recommended).toEqual({ numerator: 1, denominator: 3, rate: null });
    expect(comp.entities.find((x: { id: string }) => x.id === rival).recommended).toEqual({ numerator: 1, denominator: 3, rate: null });

    // a run's job is made once: run again, it has nothing new to do
    await AA.runAnalysis(pid, jobs[0].id, { model: () => model });
    expect(model.first).toHaveLength(3);
  });

  it('stops classifying at the project’s cap, keeping earlier classifications', async () => {
    // room for one answer's reservation only
    const cap = Math.round((await spent() + 0.02) * 1e4) / 1e4;
    expect((await call('PATCH', `${base()}/settings`, { projectCapUsd: cap })).status).toBe(200);
    const started = await call('POST', `${base()}/analyses`, { ...range(), classify: true });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    const model = new FnModel(() => ({ tool: { entities: [], issues: [] } }));
    await AA.runAnalysis(pid, started.body.id, { model: () => model, chunk: 1 });
    const j = await job(started.body.id);
    expect(j).toMatchObject({ status: 'partial', counts: { total: 4, done: 3, skipped: 1, failed: 0 } });
    expect(j.error).toContain('cap');
    expect(model.first).toHaveLength(1);
    expect(await spent()).toBeLessThanOrEqual(cap);
    // a2 wasn't classified again: its earlier classification stays
    const r = await responses();
    expect(r.get(ids.a2)!.facts.analysisVersion).toBe(5);
    expect(r.get(ids.a2)!.facts.classification).toMatchObject({ recommended: false, issues: [] });
    expect(r.get(ids.a2)!.facts.competitors.find((c: { id: string }) => c.id === rival)).toMatchObject({ recommended: true, sentiment: 'positive' });
  });

  it('fails when the model can’t be used, without the key in what’s stored or logged', async () => {
    expect((await call('PATCH', `${base()}/settings`, { projectCapUsd: null })).status).toBe(200);
    const started = await call('POST', `${base()}/analyses`, { ...range(), classify: true });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await spent();
    await AA.runAnalysis(pid, started.body.id, { model: () => new FnModel(() => new Error('401 invalid x-api-key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789')) });
    const j = await job(started.body.id);
    expect(j.status).toBe('failed');
    expect(j.error).toContain('The model couldn’t be used');
    expect(j.error).not.toContain('abcdefghijklmnop');
    expect(JSON.stringify(log.mock.calls)).not.toContain('abcdefghijklmnop');
    log.mockRestore();
    // the reservations were released
    expect(Math.round((await spent() - before) * 1e6) / 1e6).toBe(0);
  });

  it('runs one job at a time per project, and resumes one that ran out of time', async () => {
    const first = (await call('POST', `${base()}/analyses`, range())).body;
    const later = randomUUID();
    await execute(`INSERT INTO ai_search_analyses (project_id, id, kind, status, run_id, classify, created_at) VALUES ($1, $2, 'run', 'queued', $3, true, $4)`,
      [pid, later, runId, new Date(Date.now() + 1000)]);
    // the later job waits for the first
    await AA.runAnalysis(pid, later, noModel);
    expect((await job(later)).status).toBe('queued');

    // the clock passes the function's time after the first chunk of two
    let calls = 0;
    const now = Date.now();
    await AA.runAnalysis(pid, first.id, { ...noModel, chunk: 2, now: () => (++calls >= 4 ? now + 13 * 60_000 : now) });
    expect(await job(first.id)).toMatchObject({ status: 'queued', counts: { total: 4, done: 2 } });

    // the monitor hands it over again once it has waited
    invoked.length = 0;
    await AA.dispatchAnalyses(now + 13 * 60_000 + 5000);
    expect(invoked).toEqual([]);
    await AA.dispatchAnalyses(now + 14 * 60_000);
    expect(invoked).toEqual([{ mode: 'ai_analyze', projectId: pid, id: first.id }]);
    await AA.runAnalysis(pid, first.id, { ...noModel, chunk: 2 });
    expect(await job(first.id)).toMatchObject({ status: 'done', counts: { total: 4, done: 3, skipped: 1 } });

    // then the later one; a job that can't finish within a day is given up
    invoked.length = 0;
    await AA.dispatchAnalyses(Date.now() + 60_000);
    expect(invoked).toEqual([{ mode: 'ai_analyze', projectId: pid, id: later }]);
    await AA.dispatchAnalyses(Date.now() + 2 * 86_400_000);
    expect((await job(later))).toMatchObject({ status: 'failed', error: 'It didn’t finish within a day' });
  });
});
