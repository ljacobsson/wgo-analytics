/**
 * Executive summaries end to end against PostgreSQL (own schema): sources, a preview computed from raw events with
 * trends against the previous period, CRUD and its validation, a run, the schedule (sweep), the executive_summary
 * trigger and the recipients' email, the deck download and cleanup when a project is deleted.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/summaries.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import JSZip from 'jszip';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Summary, SummaryDeck, SummaryReport, SummaryRun, SummaryRunSummary, SummarySources, TriggerWebhookPayload } from '../src/contract';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'summaries_test';
const DAY = 86_400_000;

d('executive summaries (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { writeRows } = await import('../src/lib/store/write');
  const { normalizeBatch } = await import('../src/lib/events');
  const P = await import('../src/lib/projects');
  const G = await import('../src/lib/goals');
  const T = await import('../src/lib/triggers');
  const S = await import('../src/lib/summaries');
  const { setEmailSender } = await import('../src/lib/email');
  const { purgeDeletedProjects } = await import('../src/lib/purge');
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
  let pid = '', goalId = '';

  type Res = APIGatewayProxyStructuredResultV2;
  const call = async <T = any>(method: string, path: string, body?: unknown, email = OWNER) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = (await api({
      rawPath: path, headers: { origin: 'https://wgo.example.com' }, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
      requestContext: { http: { method }, authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as Res;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) as T };
  };

  // today's UTC midnight: last_7d in UTC is [today - 7 days, today), compared with the 7 days before
  const now = Date.now();
  const today = Math.floor(now / DAY) * DAY;
  type E = { t: string; at: number; path: string; d?: object };
  const visit = (a: string, s: string, events: E[]) => normalizeBatch(pid, {
    k: 'k', a, sentAt: events[0].at, ctx: { ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36' },
    e: events.map(({ t, at, path, d: data }) => ({ id: randomUUID(), t, ts: at, s, path, url: `https://acme.test${path}`, ...(data ? { d: data } : {}) })),
  } as never, events[0].at);
  const pv = (at: number, path: string): E => ({ t: 'pageview', at, path });
  const signup = (at: number): E => ({ t: 'click', at, path: '/pricing', d: { sel: 'a.signup', name: 'signup' } });

  const config = (over: object = {}) => ({
    range: 'last_7d', tz: 'UTC',
    sections: [
      { id: 'traffic', metrics: ['visitors', 'sessions', 'pageviews', 'bounce_rate'], charts: ['daily', 'pages'] },
      { id: 'conversions', metrics: ['conversions', 'conversion_rate'], charts: ['goals'] },
      { id: 'seo', metrics: ['clicks'], charts: [] },
    ],
    ...over,
  });

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await P.createProject(OWNER, 'Acme')).id;
    await P.addMember(OWNER, pid, MEMBER);
    goalId = (await G.createGoal(pid, OWNER, { name: 'Signup', filters: [{ field: 'trackName', op: 'eq', value: 'signup' }] })).id;
    const cur = today - 3 * DAY, prev = today - 10 * DAY;
    await writeRows('events', [
      // this period: 3 visitors, 4 sessions, one signup, one bounce
      ...visit('v1', 's1', [pv(cur, '/'), pv(cur + 1000, '/pricing'), signup(cur + 2000)]),
      ...visit('v2', 's2', [pv(cur + 60_000, '/')]),
      ...visit('v3', 's3', [pv(cur + 120_000, '/blog'), pv(cur + 130_000, '/')]),
      ...visit('v3', 's4', [pv(cur + DAY, '/blog'), pv(cur + DAY + 5000, '/pricing')]),
      // the previous period: 2 visitors, both bounce
      ...visit('v4', 's5', [pv(prev, '/')]),
      ...visit('v5', 's6', [pv(prev + 60_000, '/blog')]),
    ]);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    setEmailSender(null);
    await closeDb();
  });

  it('says which sections have data', async () => {
    const r = await call<SummarySources>('GET', `/api/projects/${pid}/summaries/sources`);
    expect(r.status).toBe(200);
    expect(r.body.sections.traffic).toEqual({ available: true, reason: null });
    expect(r.body.sections.conversions.available).toBe(true);
    expect(r.body.sections.seo).toEqual({ available: false, reason: expect.stringMatching(/Search Console/) });
    expect(r.body.sections.paid.available).toBe(false);
    expect(r.body.sections.competitors).toEqual({ available: false, reason: expect.stringMatching(/Competitors page/) });
    expect(r.body.goals).toEqual([{ id: goalId, name: 'Signup' }]);
  });

  it('previews a report with trends against the previous period', async () => {
    const r = await call<SummaryReport>('POST', `/api/projects/${pid}/summaries/preview`, { config: config() });
    expect(r.status).toBe(200);
    const rep = r.body;
    expect(rep.period).toEqual({ from: new Date(today - 7 * DAY).toISOString(), to: new Date(today).toISOString() });
    expect(rep.previous).toEqual({ from: new Date(today - 14 * DAY).toISOString(), to: new Date(today - 7 * DAY).toISOString() });
    const [traffic, conv, seo] = rep.sections;
    expect(traffic.status).toBe('ok');
    const k = Object.fromEntries(traffic.kpis.map((x) => [x.id, x]));
    expect(k.visitors).toMatchObject({ value: 3, previous: 2, trend: 'flat' }); // small counts don't trend
    expect(k.pageviews).toMatchObject({ value: 7, previous: 2, change: 2.5, trend: 'up', verdict: 'good' });
    expect(k.pageviews.series).toHaveLength(7);
    expect(k.pageviews.series).toEqual([0, 0, 0, 0, 5, 2, 0]); // 3 days before today is the 5th day of the period
    expect(k.bounce_rate).toMatchObject({ value: 0.25, previous: 1, trend: 'down', verdict: 'good' });
    expect(traffic.charts.map((c) => c.id)).toEqual(['daily', 'pages']);
    const pages = traffic.charts[1];
    expect(pages.kind === 'bars' && pages.rows[0]).toMatchObject({ label: '/', value: 3, previous: 1 });
    expect(traffic.bullets.map((b) => b.text)).toContain('Pageviews grew 4× to 7');
    expect(conv.kpis[0]).toMatchObject({ id: 'conversions', label: 'Conversions: Signup', value: 1, previous: 0 });
    expect(conv.kpis[1].value).toBeCloseTo(0.25);
    expect(seo).toMatchObject({ status: 'not_connected', kpis: [], note: expect.stringMatching(/Search Console/) });
    expect(rep.highlights.length).toBeGreaterThan(0);
  });

  it('compares the competitors: their changes, where you stand, the spider, the matrix and the latest report', async () => {
    const competitorsOnly = { sections: [{ id: 'competitors', metrics: ['changes', 'important', 'covered', 'gaps', 'new_pages'], charts: ['report', 'spider', 'matrix'] }] };
    const none = await call<SummaryReport>('POST', `/api/projects/${pid}/summaries/preview`, { config: config(competitorsOnly) });
    expect(none.body.sections[0]).toMatchObject({ status: 'not_connected', note: expect.stringMatching(/No competitors/) });

    const [c1, c2, c3] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [id, name] of [[c1, 'Clayworks'], [c2, 'Glaze House'], [c3, 'Kiln Co']]) {
      await query(`INSERT INTO competitors (project_id, id, name, origin, source) VALUES ($1, $2, $3, $4, 'manual')`, [pid, id, name, `https://${id}.test`]);
    }
    const [t1, t2, t3, t4] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const [i, [id, name]] of ([[t1, 'Pricing'], [t2, 'Shipping'], [t3, 'Gifts'], [t4, 'Workshops']] as const).entries()) {
      await query(`INSERT INTO competitor_topics (project_id, id, name, source, position) VALUES ($1, $2, $3, 'manual', $4)`, [pid, id, name, i]);
    }
    const reportId = randomUUID(), oldReport = randomUUID(); // the latest, and one before it
    await query(`INSERT INTO competitor_reports (project_id, id, trigger, status, digest, finished_at) VALUES ($1, $2, 'manual', 'done', $3, $4), ($1, $5, 'manual', 'done', $6, $7)`, [
      pid, reportId, JSON.stringify({
        headline: 'Clayworks cut its prices', summary: '**Clayworks** cut prices.\n\nGlaze House is quiet.',
        moves: [{ title: 'Answer on price', why: 'Buyers compare', competitorIds: [c1, c2, randomUUID()] }],
        shots: [{ after: 0, checkId: 'k1', competitorId: c1, url: 'https://c1.test/pricing', path: '/pricing', caption: 'Their pricing' }],
      }), new Date(today - 2 * DAY),
      oldReport, JSON.stringify({ headline: 'Old news', summary: '', moves: [] }), new Date(today - 20 * DAY),
    ]);
    const change = (importance: string) => ({ type: 'added', key: randomUUID(), kind: 'offer', before: null, after: 'x', quote: null, url: 'https://x.test', importance, why: '', you: 'unknown' });
    const check = (competitor: string, at: number, baseline: boolean, changes: object) => query(
      `INSERT INTO competitor_checks (project_id, id, report_id, competitor_id, status, baseline, changes, finished_at) VALUES ($1, $2, $3, $4, 'done', $5, $6, $7)`,
      [pid, randomUUID(), reportId, competitor, baseline, JSON.stringify(changes), new Date(at)]);
    // this period: 3 changes, 2 of them high, a new page; a first look counts nothing. The previous period: one change.
    await check(c1, today - 2 * DAY, false, { changes: [change('high'), change('medium')], newPages: [{ url: 'https://c1.test/gifts' }] });
    await check(c2, today - 2 * DAY, false, { changes: [change('high')] });
    await check(c3, today - 2 * DAY, true, { changes: [change('high')], newPages: [{}] });
    await check(c1, today - 10 * DAY, false, { changes: [change('medium')] });
    await query(`INSERT INTO competitor_checks (project_id, id, report_id, competitor_id, status, changes, finished_at) VALUES ($1, $2, $3, $4, 'failed', $5, $6)`,
      [pid, randomUUID(), reportId, c2, JSON.stringify({ changes: [change('high')] }), new Date(today - 2 * DAY)]);

    type Cov = 'yes' | 'partly' | 'no' | 'unknown';
    const standing = (topicId: string, you: Cov, them: Cov[]) => ({
      topicId, you: { coverage: you, note: null }, competitors: them.map((coverage, i) => ({ competitorId: [c1, c2][i], coverage, note: null, itemKeys: [] })),
    });
    const comparison = (at: number, standings: object[]) => query(
      `INSERT INTO competitor_comparisons (project_id, id, trigger, status, ledgers, standings, finished_at) VALUES ($1, $2, 'manual', 'done', $3, $4, $5)`,
      [pid, randomUUID(), JSON.stringify({ [c1]: 'k1', [c2]: 'k2' }), JSON.stringify(standings), new Date(at)]);
    // before the period: you cover 1 of 4, with gaps on Shipping and Gifts
    await comparison(today - 9 * DAY, [standing(t1, 'yes', ['yes', 'no']), standing(t2, 'no', ['yes', 'no']), standing(t3, 'no', ['yes', 'no']), standing(t4, 'unknown', ['no', 'no'])]);
    // now: 2 of 4, one gap (Gifts), Shipping only you; and a topic that was deleted since
    await comparison(today - 2 * DAY, [
      standing(t1, 'yes', ['yes', 'partly']), standing(t2, 'partly', ['no', 'no']), standing(t3, 'no', ['yes', 'no']), standing(t4, 'no', ['no', 'no']),
      standing(randomUUID(), 'yes', ['yes', 'yes']),
    ]);
    // a comparison after the period doesn't count
    await comparison(now + DAY, [standing(t1, 'no', ['yes', 'yes'])]);

    const src = await call<SummarySources>('GET', `/api/projects/${pid}/summaries/sources`);
    expect(src.body.sections.competitors).toEqual({ available: true, reason: null });

    const r = await call<SummaryReport>('POST', `/api/projects/${pid}/summaries/preview`, { config: config(competitorsOnly) });
    expect(r.status).toBe(200);
    const [s] = r.body.sections;
    expect(s.status).toBe('ok');
    const k = Object.fromEntries(s.kpis.map((x) => [x.id, x]));
    expect(k.changes).toMatchObject({ value: 3, previous: 1 });
    expect(k.important).toMatchObject({ value: 2, previous: 0 });
    expect(k.new_pages).toMatchObject({ value: 1, previous: 0 });
    expect(k.covered).toMatchObject({ value: 0.5, previous: 0.25 });
    expect(k.gaps).toMatchObject({ value: 1, previous: 2 });

    const spider = s.charts.find((c) => c.id === 'spider');
    expect(spider).toEqual({
      id: 'spider', title: expect.any(String), kind: 'radar', axes: ['Pricing', 'Shipping', 'Gifts', 'Workshops'],
      series: [
        { label: 'You', role: 'you', values: [1, 0.5, 0, 0] },
        { label: 'Competitors’ average', role: 'average', values: [0.75, 0, 0.5, 0] },
        { label: 'Glaze House', role: 'competitor', values: [0.5, 0, 0, 0] }, // all you cover too: the closest
        { label: 'Clayworks', role: 'competitor', values: [1, 0, 1, 0] },
      ],
    });
    const matrix = s.charts.find((c) => c.id === 'matrix');
    expect(matrix).toMatchObject({ kind: 'matrix', columns: ['You', 'Clayworks', 'Glaze House'] });
    expect(matrix?.kind === 'matrix' && matrix.rows).toEqual([
      { label: 'Pricing', cells: ['yes', 'yes', 'partly'], mark: null },
      { label: 'Shipping', cells: ['partly', 'no', 'no'], mark: 'lead' },
      { label: 'Gifts', cells: ['no', 'yes', 'no'], mark: 'gap' },
      { label: 'Workshops', cells: ['no', 'no', 'no'], mark: null },
    ]);

    expect(s.brief).toEqual({
      reportId, at: new Date(today - 2 * DAY).toISOString(), current: true, headline: 'Clayworks cut its prices', summary: expect.stringContaining('**Clayworks**'),
      moves: [{ title: 'Answer on price', why: 'Buyers compare', competitors: ['Clayworks', 'Glaze House'] }],
      shots: [expect.objectContaining({ checkId: 'k1', path: '/pricing', competitor: 'Clayworks' })],
    });
    expect(s.note).toMatch(/^Topics compared /);
    expect(s.bullets.map((b) => b.text)).toContain('Clayworks cut its prices');

    // without the report chart there's no brief; a report from before the period is earlier news, and no highlight
    const noReport = await call<SummaryReport>('POST', `/api/projects/${pid}/summaries/preview`, {
      config: config({ sections: [{ id: 'competitors', metrics: ['changes'], charts: ['spider'] }] }),
    });
    expect(noReport.body.sections[0].brief).toBeUndefined();
    await query('UPDATE competitor_reports SET finished_at = $3 WHERE project_id = $1 AND id = $2', [pid, reportId, new Date(today - 8 * DAY)]);
    const earlier = await call<SummaryReport>('POST', `/api/projects/${pid}/summaries/preview`, { config: config(competitorsOnly) });
    const e = earlier.body.sections[0];
    expect(e.brief).toMatchObject({ reportId, current: false });
    expect(e.note).toMatch(/latest competitor report is from .* · Topics compared/);
    expect(e.bullets.map((b) => b.text)).not.toContain('Clayworks cut its prices');
  });

  it('rejects broken configs and recipients who aren’t members', async () => {
    const bad = async (body: object, match: RegExp) => {
      const r = await call<{ error: string }>('POST', `/api/projects/${pid}/summaries`, { name: 'x', config: config(), ...body });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(match);
    };
    await bad({ config: config({ sections: [] }) }, /at least one section/);
    await bad({ config: config({ sections: [{ id: 'traffic', metrics: ['nope'] }] }) }, /unknown metric "nope"/);
    await bad({ config: config({ sections: [{ id: 'traffic', metrics: [], charts: [] }] }) }, /at least one metric or chart/);
    await bad({ config: config({ sections: [{ id: 'traffic', metrics: ['visitors'] }, { id: 'traffic', metrics: ['sessions'] }] }) }, /once/);
    await bad({ config: config({ range: 'last_year' }) }, /range must be/);
    await bad({ config: config({ tz: 'Mars/Olympus' }) }, /time zone/);
    await bad({ name: '' }, /Name/);
    await bad({ recipients: ['stranger@example.com'] }, /isn’t a member/);
    await bad({ schedule: 'hourly' }, /schedule/);
  });

  let summary: Summary;

  it('creates, lists, updates and deletes summaries; any member can', async () => {
    const r = await call<Summary>('POST', `/api/projects/${pid}/summaries`, { name: ' Weekly ', config: config(), schedule: 'weekly', weekday: 1, hour: 7, recipients: [MEMBER.toUpperCase()] });
    expect(r.status).toBe(200);
    summary = r.body;
    expect(summary).toMatchObject({ name: 'Weekly', schedule: 'weekly', weekday: 1, hour: 7, recipients: [MEMBER], lastRun: null, createdBy: OWNER });
    expect(Date.parse(summary.nextRunAt!)).toBeGreaterThan(now);
    expect(new Date(summary.nextRunAt!).getUTCDay()).toBe(1);

    const list = await call<Summary[]>('GET', `/api/projects/${pid}/summaries`, undefined, MEMBER);
    expect(list.body.map((s) => s.id)).toEqual([summary.id]);
    const upd = await call<Summary>('PATCH', `/api/projects/${pid}/summaries/${summary.id}`, { schedule: 'off' }, MEMBER);
    expect(upd.body).toMatchObject({ schedule: 'off', nextRunAt: null, name: 'Weekly' });
    expect((await call('GET', `/api/projects/${pid}/summaries/${summary.id}`, undefined, 'stranger@example.com')).status).toBe(404);

    const extra = await call<Summary>('POST', `/api/projects/${pid}/summaries`, { name: 'Gone', config: config() });
    expect((await call('DELETE', `/api/projects/${pid}/summaries/${extra.body.id}`)).status).toBe(200);
    expect((await call('GET', `/api/projects/${pid}/summaries/${extra.body.id}`)).status).toBe(404);
  });

  const waitDone = async (runId: string): Promise<SummaryRun> => {
    for (let i = 0; i < 100; i++) {
      const r = await call<SummaryRun>('GET', `/api/projects/${pid}/summaries/${summary.id}/runs/${runId}`);
      if (r.body.status !== 'running') return r.body;
      await new Promise((res) => setTimeout(res, 50));
    }
    throw new Error('the run never finished');
  };

  it('runs a summary, keeps the report, notifies the trigger and downloads the deck', async () => {
    const sent: TriggerWebhookPayload[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string | URL, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return new Response('ok', { status: 200 }); }));
    await T.createTrigger(pid, OWNER, { name: 'Summaries', kind: 'executive_summary', filters: [], destination: { type: 'webhook', url: 'https://example.com/hook' }, cooldownSeconds: 0 }, 'https://wgo.example.com');
    await T.createTrigger(pid, OWNER, { name: 'Only failures', kind: 'executive_summary', filters: [], condition: { summaries: 'failed' }, destination: { type: 'webhook', url: 'https://example.com/failed' }, cooldownSeconds: 0 }, 'https://wgo.example.com');

    const start = await call<SummaryRun>('POST', `/api/projects/${pid}/summaries/${summary.id}/runs`);
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ status: 'running', trigger: 'manual', requestedBy: OWNER });
    const run = await waitDone(start.body.id);
    expect(run.status).toBe('done');
    expect(run.report!.sections[0].kpis[0]).toMatchObject({ id: 'visitors', value: 3 });
    expect(run.headline.map((k) => k.id)).toEqual(['visitors', 'sessions', 'pageviews']);

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      kind: 'executive_summary', url: `https://wgo.example.com/#/p/${pid}/summaries/${summary.id}?run=${run.id}`,
      executiveSummary: { name: 'Weekly', status: 'done', runId: run.id, kpis: expect.arrayContaining([expect.objectContaining({ id: 'visitors', value: 3 })]) },
    });

    const runs = await call<SummaryRunSummary[]>('GET', `/api/projects/${pid}/summaries/${summary.id}/runs`);
    expect(runs.body).toEqual([expect.objectContaining({ id: run.id, status: 'done', headline: run.headline })]);
    expect((await call<Summary>('GET', `/api/projects/${pid}/summaries/${summary.id}`)).body.lastRun).toMatchObject({ id: run.id, status: 'done' });

    // locally (no S3) the deck comes back in the response
    const deck = await call<SummaryDeck>('POST', `/api/projects/${pid}/summaries/${summary.id}/runs/${run.id}/pptx`, undefined, MEMBER);
    expect(deck.status).toBe(200);
    expect(deck.body.filename).toMatch(/^acme-weekly-\d{4}-\d{2}-\d{2}\.pptx$/);
    const zip = await JSZip.loadAsync(Buffer.from(deck.body.content!, 'base64'));
    expect(Object.keys(zip.files).some((f) => f.startsWith('ppt/charts/'))).toBe(true);

    // the PDF needs Chromium: SummaryFunction, or locally CHROME_PATH (neither here)
    const pdf = await call<{ error: string }>('POST', `/api/projects/${pid}/summaries/${summary.id}/runs/${run.id}/pdf`, undefined, MEMBER);
    expect(pdf.status).toBe(501);
    expect((await call('POST', `/api/projects/${pid}/summaries/${summary.id}/runs/nope/pdf`, undefined, MEMBER)).status).toBe(404);
  });

  it('runs on its schedule once per slot, and emails the recipients who are still members', async () => {
    const mail: Array<{ to: string | string[]; subject: string; text: string }> = [];
    process.env.EMAIL_FROM = 'wgo@example.com';
    setEmailSender(async (_from, m) => { mail.push(m); });
    // daily at the current UTC hour; the slot of this hour hasn't run yet
    const hour = new Date(now).getUTCHours();
    await call('PATCH', `/api/projects/${pid}/summaries/${summary.id}`, { schedule: 'daily', hour, config: config({ tz: 'UTC' }), recipients: [MEMBER, OWNER] });
    await query('UPDATE summaries SET last_slot = NULL WHERE project_id = $1 AND id = $2', [pid, summary.id]);
    await query(`DELETE FROM job_state WHERE name = 'summary_sweep'`).catch(() => undefined);
    const at = Math.floor(now / 3600_000) * 3600_000 + 60_000;
    expect(await S.sweep(at)).toEqual({ started: 1 });
    // the next sweep finds the slot taken
    expect(await S.sweep(at + 16 * 60_000)).toEqual({ started: 0 });
    // the member left before the email went out
    await query('DELETE FROM project_members WHERE project_id = $1 AND email = $2', [pid, MEMBER]);

    const runs = await call<SummaryRunSummary[]>('GET', `/api/projects/${pid}/summaries/${summary.id}/runs`);
    const scheduled = runs.body.find((r) => r.trigger === 'scheduled')!;
    expect(scheduled).toBeDefined();
    await waitDone(scheduled.id);
    await vi.waitFor(() => expect(mail).toHaveLength(1));
    expect(mail[0].to).toEqual([OWNER]);
    expect(mail[0].subject).toMatch(/^Weekly · Acme · \d/);
    expect(mail[0].text).toContain('Daily executive summary for Acme');
    expect(mail[0].text).toContain('Pageviews: 7 ▲ +250%');
    expect(mail[0].text).toContain(`https://wgo.example.com/#/p/${pid}/summaries/${summary.id}?run=${scheduled.id}&download=pptx`);
    expect(mail[0].text).toContain(`Download the PDF: https://wgo.example.com/#/p/${pid}/summaries/${summary.id}?run=${scheduled.id}&download=pdf`);
    delete process.env.EMAIL_FROM;
  });

  it('fails runs that died, and is cleaned up with its project', async () => {
    const id = randomUUID();
    await query(`INSERT INTO summary_runs (project_id, id, summary_id, trigger, status, period_from, period_to, created_at) VALUES ($1, $2, $3, 'manual', 'running', now(), now(), $4)`,
      [pid, id, summary.id, new Date(now - 2 * 3600_000)]);
    await query(`DELETE FROM job_state WHERE name = 'summary_sweep'`).catch(() => undefined);
    await S.sweep(now + 2 * 3600_000);
    const [row] = await query<{ status: string; error: string }>('SELECT status, error FROM summary_runs WHERE project_id = $1 AND id = $2', [pid, id]);
    expect(row).toEqual({ status: 'failed', error: 'The run stopped before it finished' });

    await P.deleteProject(OWNER, pid);
    expect(await query('SELECT 1 FROM summaries WHERE project_id = $1', [pid])).toHaveLength(0);
    await purgeDeletedProjects(Date.now() + 60_000);
    expect(await query('SELECT 1 FROM summary_runs WHERE project_id = $1', [pid])).toHaveLength(0);
  });
});
