/**
 * Suggested competitors (lib/aiSearch/competitorScan.ts) against PostgreSQL: the monitor hands each finished run's scan
 * over once, a scripted model reads its answers through the real agent loop (what's kept, the cost reserved and
 * settled), owners accept (a competitor in Setup) or dismiss what's found and members only read it, nothing accepted or
 * dismissed is suggested again, a model that fails leaves no key behind, and with suggestions off nothing is scanned.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/aiSearchCompetitorScan.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: 'submit_competitors', toolUseId: randomUUID() } };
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

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'ai_search_competitor_scan_test';

d('AI search suggested competitors (PostgreSQL)', async () => {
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
  const AZ = await import('../src/lib/aiSearch/analyze');
  const CS = await import('../src/lib/aiSearch/competitorScan');
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
  const call = async (method: string, path: string, body?: unknown, email = OWNER) => {
    IS.forgetSettings();
    const res = (await api({
      rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: {}, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };
  let pid = '';
  const base = () => `/api/projects/${pid}/ai-search`;
  const spent = async () => Number((await query<{ month_spent_usd: number }>('SELECT month_spent_usd FROM ai_search_settings WHERE project_id = $1', [pid]))[0].month_spent_usd);
  const suggestions = async (email = MEMBER) => {
    forgetFileLists();
    const r = await call('GET', `${base()}/competitor-suggestions`, undefined, email);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const HOUR = 3_600_000;
  const usd = (turns: number) => estimateCost('global.anthropic.claude-sonnet-5-5', { inputTokens: 3000 * turns, outputTokens: 300 * turns })!;

  /** A finished run of one question: an answer per text (null: a failed one), each citing `cites[i]`. */
  async function run(finishedAgo: number, texts: Array<string | null>, cites: string[][] = []): Promise<string> {
    const runId = randomUUID(), promptId = randomUUID();
    const t0 = Date.now() - finishedAgo - 10 * 60_000;
    await execute(`INSERT INTO ai_search_runs (project_id, id, trigger, status, created_at, finished_at) VALUES ($1, $2, 'manual', 'done', $3, $4)`,
      [pid, runId, new Date(t0 - 60_000), new Date(Date.now() - finishedAgo)]);
    const settings = (await call('GET', `${base()}/settings`)).body;
    const subject = { brand: settings.brand, aliases: settings.aliases, domains: settings.domains, competitors: settings.competitors };
    const rows: object[] = [], citations: object[] = [];
    texts.forEach((text, i) => {
      const id = randomUUID(), ts = new Date(t0 + i * 60_000);
      const c = (cites[i] ?? []).map((u, j) => ({ url: u, title: 'x', position: j + 1, inline: true }));
      const entities = text == null ? null : AZ.analyzeEntities(text, c, subject);
      rows.push({
        project_id: pid, ts, id, run_id: runId, prompt_id: promptId, prompt: 'Best table tennis club in Malmö?', topic: 'clubs', language: 'en', market: null,
        provider: 'openai', model: 'gpt-5-mini', model_version: null, status: text == null ? 'failed' : 'ok', error_code: text == null ? 'server' : null, text,
        search_config: null, input_tokens: 100, output_tokens: 50, search_calls: 1, cost_usd: 0.01, latency_ms: 1, analysis_version: entities ? AZ.ANALYSIS_VERSION : null,
        brand_mentioned: entities ? +entities[0].mentioned : null, brand_cited: entities ? +entities[0].cited : null, brand_rank: null, citation_count: c.length, entities,
      });
      for (const x of c) {
        const u = new URL(x.url);
        citations.push({
          project_id: pid, ts, id: stableUuid(`${id}:${x.position}`), response_id: id, prompt_id: promptId, topic: 'clubs', provider: 'openai', model: 'gpt-5-mini',
          url: x.url, host: u.hostname.replace(/^www\./, ''), path: u.pathname, title: x.title, position: x.position, inline: 1, own: 0, competitor_id: null,
        });
      }
    });
    await writeRows('ai_responses', rows as never);
    if (citations.length) await writeRows('ai_citations', citations as never);
    forgetFileLists();
    return runId;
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
    const s = await call('PATCH', `${base()}/settings`, {
      enabled: true, brand: 'Pingis', domains: ['pingis.net'], competitors: [{ name: 'Rival', domains: ['rival.io'] }],
      providers: [{ provider: 'openai', model: 'gpt-5-mini', enabled: true }],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body).toMatchObject({ suggestCompetitors: true, analysisModel: { perRunScanUsd: expect.any(Number) } });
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

  it('hands the latest finished run to the function once', async () => {
    const older = await run(3 * HOUR, ['Pingis is fine.']);
    first = await run(HOUR, [
      '1. Pingis — great coaching.\n2. Newco — open late ([newco.se](https://newco.se/)).\n3. Rival — pricey.',
      'Newco is the best for beginners; Padel Plus has table tennis too.',
      'Try your local library.',
      null,
    ], [['https://newco.se/'], [], []]);
    expect(await suggestions()).toEqual({ suggestions: [], latest: null, scanning: true });
    invoked.length = 0;
    expect(await CS.dispatchScans()).toBe(1);
    expect(invoked).toEqual([{ mode: 'ai_competitors', projectId: pid, id: first }]);
    // the earlier run was claimed with it; nothing is handed over again
    expect(await CS.dispatchScans()).toBe(0);
    expect(invoked).toHaveLength(1);
    const claimed = await query<{ id: string; scanned_at: Date | null }>('SELECT id, scanned_at FROM ai_search_runs WHERE project_id = $1', [pid]);
    expect(claimed.find((r) => r.id === older)?.scanned_at).toBeTruthy();
    expect((await suggestions()).scanning).toBe(true);
  });

  it('keeps what the answers back up, and counts the cost towards the cap', async () => {
    const model = new FnModel(() => ({
      businesses: [
        { name: 'Newco', otherNames: ['New Co AB'], domains: ['newco.se', 'newco.com'], answers: ['a1'], quotes: ['Newco is the best for beginners'] },
        { name: 'Padel Plus', otherNames: [], domains: [], answers: ['a2'], quotes: [] },
        { name: 'Rival', otherNames: [], domains: [], answers: ['a1'], quotes: [] },
        { name: 'Ghost Club', otherNames: [], domains: [], answers: ['a3'], quotes: [] },
      ],
    }));
    const before = await spent();
    await CS.runCompetitorScan(pid, first, { model: () => model });
    expect(model.first).toHaveLength(1);
    expect(model.first[0]).toContain('<untrusted_data source="answers">');
    expect(model.first[0]).toContain('Newco is the best for beginners');
    expect(model.first[0]).toContain('"name": "Rival"');
    // the failed answer isn't read
    expect(model.first[0].match(/"ref": "a\d"/g)).toEqual(['"ref": "a1"', '"ref": "a2"', '"ref": "a3"']);

    const cost = Math.round(usd(2) * 1e6) / 1e6;
    const s = await suggestions();
    expect(s).toMatchObject({ scanning: false, latest: { runId: first, status: 'done', found: 2, costUsd: cost, error: null } });
    expect(s.suggestions).toEqual([
      expect.objectContaining({
        name: 'Newco', aliases: [], domains: ['newco.se'], answers: 2, of: 3, runId: first,
        evidence: [{ responseId: expect.any(String), quote: 'Newco is the best for beginners' }],
      }),
      expect.objectContaining({ name: 'Padel Plus', aliases: [], domains: [], answers: 1, of: 3, evidence: [] }),
    ]);
    expect(Math.round((await spent() - before) * 1e6) / 1e6).toBe(cost);

    // a run is scanned once
    await CS.runCompetitorScan(pid, first, { model: () => model });
    expect(model.first).toHaveLength(1);
  });

  it('lets owners accept or dismiss a suggestion, and members only read them', async () => {
    const [newco, padel] = (await suggestions()).suggestions;
    expect((await call('POST', `${base()}/competitor-suggestions/${newco.id}/accept`, undefined, MEMBER)).status).toBe(403);
    expect((await call('POST', `${base()}/competitor-suggestions/${randomUUID()}/dismiss`)).status).toBe(404);

    const dismissed = await call('POST', `${base()}/competitor-suggestions/${padel.id}/dismiss`);
    expect(dismissed.status).toBe(200);
    expect(dismissed.body.suggestions.map((x: { name: string }) => x.name)).toEqual(['Newco']);

    // a provider suspended since doesn't stop it
    await execute(`UPDATE ai_search_providers SET suspended_at = now(), suspended_reason = 'key_rejected'`);
    const accepted = await call('POST', `${base()}/competitor-suggestions/${newco.id}/accept`);
    await execute('UPDATE ai_search_providers SET suspended_at = NULL, suspended_reason = NULL');
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.competitors).toEqual([
      expect.objectContaining({ name: 'Rival', domains: ['rival.io'] }),
      { id: expect.any(String), name: 'Newco', aliases: [], domains: ['newco.se'] },
    ]);
    expect((await suggestions()).suggestions).toEqual([]);
    expect((await call('POST', `${base()}/competitor-suggestions/${newco.id}/accept`)).status).toBe(409);
  });

  it('doesn’t suggest an accepted or dismissed business again', async () => {
    const next = await run(30 * 60_000, ['Newco or Padel Plus, or Smash Hall.']);
    invoked.length = 0;
    await CS.dispatchScans();
    expect(invoked).toEqual([{ mode: 'ai_competitors', projectId: pid, id: next }]);
    const model = new FnModel(() => ({
      businesses: ['Newco', 'Padel Plus', 'Smash Hall'].map((name) => ({ name, otherNames: [], domains: [], answers: ['a1'], quotes: [] })),
    }));
    await CS.runCompetitorScan(pid, next, { model: () => model });
    // the model is told about them, and WGO drops them anyway
    expect(model.first[0]).toContain('"name": "Padel Plus"');
    const s = await suggestions();
    expect(s.latest).toMatchObject({ runId: next, status: 'done', found: 1 });
    expect(s.suggestions.map((x: { name: string; answers: number; of: number }) => [x.name, x.answers, x.of])).toEqual([['Smash Hall', 1, 1]]);
  });

  it('fails without keeping a key when the model can’t be used, and keeps showing the last suggestions', async () => {
    const next = await run(20 * 60_000, ['Newco.']);
    await CS.dispatchScans();
    const before = await spent();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await CS.runCompetitorScan(pid, next, { model: () => new FnModel(() => new Error('401 invalid x-api-key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789')) });
    const s = await suggestions();
    expect(s.latest).toMatchObject({ runId: next, status: 'failed', found: 0 });
    expect(s.latest.error).toContain('The model couldn’t be used');
    expect(s.latest.error).not.toContain('abcdefghijklmnop');
    expect(JSON.stringify(log.mock.calls)).not.toContain('abcdefghijklmnop');
    log.mockRestore();
    expect(s.suggestions.map((x: { name: string }) => x.name)).toEqual(['Smash Hall']);
    // the reservation was released
    expect(Math.round((await spent() - before) * 1e6) / 1e6).toBe(0);
  });

  it('scans nothing with suggestions off', async () => {
    const off = await call('PATCH', `${base()}/settings`, { suggestCompetitors: false });
    expect(off.body.suggestCompetitors).toBe(false);
    await run(10 * 60_000, ['Smash Hall.']);
    invoked.length = 0;
    expect(await CS.dispatchScans()).toBe(0);
    expect(invoked).toEqual([]);
    expect((await suggestions()).scanning).toBe(false);
    expect((await call('PATCH', `${base()}/settings`, { suggestCompetitors: 'yes' })).status).toBe(400);
  });
});
