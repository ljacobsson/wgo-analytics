/**
 * Competitor watch (lib/competitors/) against PostgreSQL: AI search's competitors are watched without asking, owners
 * add and remove others and members only read; a first report describes each competitor (a scripted model reads
 * fake sites through the real agent loop), a later one reports only what changed on pages whose text changed (prices,
 * new sitemap pages, items added, changed and removed, quotes checked), a report where nothing changed never asks the
 * model, the last check writes the digest and tells competitor_watch triggers, and suggestions keep only sites that load.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/competitors.pg.test.ts
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const invoked: Array<{ mode: string; projectId: string; id: string }> = [];
vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send(cmd: { input: { Payload: Uint8Array } }) { invoked.push(JSON.parse(Buffer.from(cmd.input.Payload).toString())); return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));
const notices: unknown[] = [];
vi.mock('../src/lib/triggers', async (orig) => ({ ...(await orig<object>()), notifyCompetitorReport: async (_pid: string, n: unknown) => { notices.push(n); } }));

/** Answers each call with `reply(first message)` through the tool it asks for, then says it's done. */
class Scripted extends Model {
  calls: string[] = [];
  constructor(private readonly reply: (msg: string) => object) { super(); }
  updateConfig() {}
  getConfig() { return { modelId: 'scripted' }; }
  async *stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    const first = messages[0].content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const done = messages.at(-1)!.content.some((b) => (b as { type?: string }).type === 'toolResultBlock');
    const tool = /Call (submit_\w+)\./.exec(first)?.[1] ?? 'submit_reading';
    if (!done) this.calls.push(first);
    const t = done ? null : this.reply(first);
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if (t) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: tool, toolUseId: randomUUID() } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(t) } };
    } else {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Done.' } };
    }
    yield { type: 'modelContentBlockStopEvent' };
    yield { type: 'modelMessageStopEvent', stopReason: t ? 'toolUse' : 'endTurn' };
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 5000, outputTokens: 500, totalTokens: 5500 } };
  }
}

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'competitor_watch_test';

d('Competitor watch (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.SITE_REVIEW_FUNCTION = 'wgo-SiteReviewFunction-run';
  process.env.FIX_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';
  process.env.STORE_URL = mkdtempSync(`${tmpdir()}/wgo-competitors-`);

  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const IS = await import('../src/lib/installSettings');
  const CW = await import('../src/lib/competitors');
  const CK = await import('../src/lib/competitors/check');
  const SG = await import('../src/lib/competitors/suggest');
  const CC = await import('../src/lib/competitors/compare');
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
  const call = async (method: string, path: string, body?: unknown, email = OWNER) => {
    IS.forgetSettings();
    const res = (await api({
      rawPath: path.split('?')[0], headers: { origin: 'https://wgo.example.com' }, queryStringParameters: Object.fromEntries(new URLSearchParams(path.split('?')[1] ?? '')), body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
      requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };
  let pid = '';
  const base = () => `/api/projects/${pid}/competitors`;

  // ---------------------------------------------------------------- the fake web
  const sites: Record<string, Record<string, string>> = {};
  const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
  const fetched: string[] = [];
  const fetch = async (u: string) => {
    fetched.push(u);
    const url = new URL(u);
    const site = sites[url.hostname.replace(/^www\./, '')];
    const path = url.pathname.replace(/(.)\/$/, '$1');
    if (path === '/robots.txt') return { status: 200, finalUrl: u, contentType: 'text/plain', text: 'User-agent: *\nDisallow: /private\nSitemap: ' + url.origin + '/sitemap.xml' };
    if (path === '/sitemap.xml' && site) {
      return { status: 200, finalUrl: u, contentType: 'application/xml', text: `<urlset>${Object.keys(site).map((p) => `<url><loc>${url.origin}${p}</loc></url>`).join('')}</urlset>` };
    }
    const html = site?.[path];
    return html ? { status: 200, finalUrl: u, contentType: 'text/html', text: html } : { status: site ? 404 : 0, finalUrl: u, contentType: 'text/html', text: site ? 'Not found' : null };
  };
  // the browser only takes screenshots here: rendered with JavaScript, a page says no more than its HTML
  const shots: Array<{ url: string; focus?: string }> = [];
  const browser = async () => ({
    render: async (url: string, o: { screenshot?: boolean; focus?: string } = {}) => {
      if (o.screenshot) shots.push({ url, focus: o.focus });
      return { status: 200, finalUrl: url, contentType: 'text/html', data: null, consoleErrors: [], failed: [], loadMs: 1, screenshot: o.screenshot ? new TextEncoder().encode(`jpeg of ${url}`) : null, error: null };
    },
    close: async () => undefined,
  });
  const long = (s: string) => `${s} ${'Lorem ipsum dolor sit amet. '.repeat(30)}`;

  /** Run every check handed to SiteReviewFunction since `from` (then the report ends). */
  const runAll = async (model: Scripted, from: number) => {
    for (const x of invoked.slice(from).filter((i) => i.mode === 'competitor_check')) await CK.runCheck(x.projectId, x.id, { model: () => model, fetch, browser });
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    process.env.ADMIN_EMAILS = OWNER;
    pid = (await call('POST', '/api/projects', { name: 'Lamps' })).body.id;
    await call('POST', `/api/projects/${pid}/members`, { email: MEMBER, role: 'member' });
    await IS.setSetting('site_review', { enabled: true }, OWNER);
    // AI search names two competitors, one without a domain
    await execute(`INSERT INTO ai_search_settings (project_id, enabled, brand, description, competitors) VALUES ($1, false, 'Lamps', 'Handmade lamps from Malmö', $2::jsonb)`,
      [pid, JSON.stringify([{ id: 'ai-1', name: 'Acme', aliases: [], domains: ['acme.example'] }, { id: 'ai-2', name: 'Nameless', aliases: [], domains: [] }])]);
    sites['acme.example'] = {
      '/': page('Acme lamps', `<p>${long('Lamps for every room.')}</p>`),
      '/pricing': page('Pricing', '<p>Desk lamp costs $29.</p><p>Free shipping over $50.</p><p>Trusted by 2,000 homes.</p>'),
      '/features': page('Features', `<p>${long('Dimmable LEDs in every lamp.')}</p>`),
      '/privacy': page('Privacy', '<p>We keep your data.</p>'),
    };
  });
  afterAll(async () => {
    await closeDb();
  });

  it('watches AI search’s competitors with a website; owners add and remove others, members only read', async () => {
    const s = await call('GET', base(), undefined, MEMBER);
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(s.body).toMatchObject({ canManage: false, ready: null, latest: null, aiSearchWithoutSite: [{ id: 'ai-2', name: 'Nameless' }] });
    expect(s.body.competitors).toEqual([expect.objectContaining({ name: 'Acme', origin: 'https://acme.example', source: 'ai_search', aiCompetitorId: 'ai-1', items: 0 })]);
    expect(s.body.settings.nextRunAt).toBeNull(); // nothing is scheduled before the first report

    expect((await call('POST', base(), { name: 'Beta', url: 'beta.example' }, MEMBER)).status).toBe(403);
    expect((await call('POST', base(), { name: 'Beta', url: 'not a url' })).status).toBe(400);
    expect((await call('POST', base(), { name: 'Acme again', url: 'https://www.acme.example/x' })).status).toBe(409);
    const added = await call('POST', base(), { name: 'Beta', url: 'beta.example', focus: 'their prices' });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const beta = added.body.competitors.find((c: { name: string }) => c.name === 'Beta');
    expect(beta).toMatchObject({ source: 'manual', origin: 'https://beta.example', focus: 'their prices', addedBy: OWNER });
    // removed, and AI search's sync doesn't bring a removed one back
    const acme = added.body.competitors.find((c: { name: string }) => c.name === 'Acme');
    expect((await call('DELETE', `${base()}/${acme.id}`)).body.competitors.map((c: { name: string }) => c.name)).toEqual(['Beta']);
    expect((await call('GET', base())).body.competitors.map((c: { name: string }) => c.name)).toEqual(['Beta']);
    // added again by hand: the same row comes back
    const again = await call('POST', base(), { name: 'Acme', url: 'acme.example' });
    expect(again.body.competitors.find((c: { name: string }) => c.name === 'Acme').id).toBe(acme.id);
    await call('DELETE', `${base()}/${beta.id}`);
  });

  let firstReport = '';
  it('a first report describes each competitor, keeping only items whose quote is on their page', async () => {
    const from = invoked.length;
    const r = await call('POST', `${base()}/reports`, { tz: 'Europe/Stockholm' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    firstReport = r.body.id;
    expect(r.body).toMatchObject({ status: 'running', trigger: 'manual', checks: [expect.objectContaining({ name: 'Acme', status: 'queued', baseline: true })] });
    expect((await call('POST', `${base()}/reports`)).status).toBe(409); // one at a time
    const model = new Scripted((msg) => msg.includes('submit_digest')
      ? { headline: 'Acme (c1) leads on free shipping.', summary: 'Acme sells lamps.\n\nThey ship free over $50.\n[[s2]] [[s7]]', moves: [{ title: 'Show your shipping terms', why: 'Acme does.', competitors: ['c1', 'c9'] }] }
      : {
        summary: 'Acme sells lamps for every room.',
        items: [
          { key: 'pricing-desk-lamp', kind: 'pricing', text: 'The desk lamp is $29.', quote: 'Desk lamp costs $29', page: 'p2', importance: 'medium', why: 'Cheaper than yours.', you: 'have' },
          { key: 'offer-free-shipping', kind: 'offer', text: 'Free shipping over $50.', quote: 'Free shipping over $50', page: 'p2', importance: 'high', why: 'You charge.', you: 'lack' },
          { key: 'made-up', kind: 'claim', text: 'Best lamps in Europe.', quote: 'The best lamps in Europe', page: 'p2', importance: 'high', why: 'x', you: 'unknown' },
        ],
      });
    await runAll(model, from);
    expect(model.calls).toHaveLength(2); // the check, then the digest
    expect(model.calls[0]).toContain('<untrusted_data source="competitor_pages">');
    expect(fetched.some((u) => u.endsWith('/privacy'))).toBe(false); // legal pages aren't read
    const rep = await call('GET', `${base()}/reports/${firstReport}`, undefined, MEMBER);
    expect(rep.body).toMatchObject({ status: 'done', baseline: true, changes: 0, digest: { headline: 'Acme leads on free shipping.' } }); // without the ref
    expect(rep.body.digest.moves[0].competitorIds).toEqual([rep.body.checks[0].competitorId]); // c9 isn't a competitor in it
    const c = rep.body.checks[0];
    expect(c.items.map((i: { key: string }) => i.key)).toEqual(['pricing-desk-lamp', 'offer-free-shipping']);
    expect(c.summary).toBe('Acme sells lamps for every room.');
    expect(c.pages.map((p: { path: string }) => p.path)).toEqual(expect.arrayContaining(['/', '/pricing', '/features']));
    expect(c.costUsd).toBeGreaterThan(0);
    // screenshots of the home, pricing and product pages, offered to the digest, which placed one of them
    expect(shots.map((x) => [new URL(x.url).pathname, x.focus])).toEqual([['/', undefined], ['/pricing', undefined], ['/features', undefined]]);
    expect(c.pages.filter((p: { shot?: unknown }) => p.shot).map((p: { path: string }) => p.path)).toEqual(['/', '/pricing', '/features']);
    expect(model.calls[1]).toContain('"ref": "s2"');
    expect(rep.body.digest.summary).toBe('Acme sells lamps.\n\nThey ship free over $50.');
    expect(rep.body.digest.shots).toEqual([{ after: 1, checkId: c.id, competitorId: c.competitorId, url: 'https://acme.example/pricing', path: '/pricing', caption: 'Pricing' }]);
    const img = await call('GET', `${base()}/checks/${c.id}/shot?path=%2Fpricing`, undefined, MEMBER);
    expect(img.status, JSON.stringify(img.body)).toBe(200);
    expect(Buffer.from(img.body.image.replace('data:image/jpeg;base64,', ''), 'base64').toString()).toBe('jpeg of https://acme.example/pricing');
    expect((await call('GET', `${base()}/checks/${c.id}/shot?path=%2Fprivacy`)).status).toBe(404);
    expect(notices).toEqual([expect.objectContaining({ id: firstReport, status: 'done', baseline: true, headline: 'Acme leads on free shipping.' })]);
    // the first report started the schedule, in the owner's time zone
    const s = (await call('GET', base())).body;
    expect(s.settings).toMatchObject({ schedule: 'weekly', tz: 'Europe/Stockholm', nextRunAt: expect.any(String) });
    expect(s.usage.spentUsd).toBeGreaterThan(0);
  });

  it('after the first report, a comparison proposes topics for the market and judges everyone on them', async () => {
    const job = invoked.filter((i) => i.mode === 'competitor_compare').at(-1)!;
    expect(job).toBeTruthy();
    const s0 = (await call('GET', base(), undefined, MEMBER)).body;
    expect(s0.comparison).toMatchObject({ status: 'queued', trigger: 'report', suggested: true });
    expect(s0.standing).toBeNull();
    const model = new Scripted(() => ({
      newTopics: [
        { ref: 'n1', name: 'Free delivery', description: 'Shipping without a fee' },
        { ref: 'n2', name: 'Dimmable lighting', description: 'Lamps that dim' },
        { ref: 'n3', name: 'free delivery', description: 'The same one again' },
      ],
      standings: [
        { topic: 'n1', you: { coverage: 'no', note: 'You charge for shipping.' }, competitors: [{ competitor: 'c1', coverage: 'yes', note: 'Free over $50.', items: ['offer-free-shipping', 'made-up-key'] }] },
        { topic: 'n2', you: { coverage: 'yes', note: 'All lamps dim.' }, competitors: [{ competitor: 'c1', coverage: 'yes', note: 'Says so.', items: [] }] },
      ],
    }));
    await CC.runComparison(job.projectId, job.id, { model: () => model });
    expect(model.calls[0]).toContain('<untrusted_data source="competitors">');
    expect(model.calls[0]).toContain('Propose up to');
    const s = (await call('GET', base(), undefined, MEMBER)).body;
    // the duplicate is dropped
    expect(s.topics).toEqual([expect.objectContaining({ name: 'Free delivery', source: 'suggested' }), expect.objectContaining({ name: 'Dimmable lighting', source: 'suggested' })]);
    const acmeId = s.competitors[0].id;
    expect(s.standing).toMatchObject({ id: job.id, status: 'done', stale: false, suggested: true, competitorIds: [acmeId] });
    expect(s.standing.costUsd).toBeGreaterThan(0);
    const [free, dim] = s.standing.standings;
    // only items of the competitor's ledger count, and a yes needs one behind it
    expect(free).toEqual({ topicId: s.topics[0].id, you: { coverage: 'no', note: 'You charge for shipping.' }, competitors: [{ competitorId: acmeId, coverage: 'yes', note: 'Free over $50.', itemKeys: ['offer-free-shipping'] }] });
    expect(dim.competitors[0]).toMatchObject({ coverage: 'unknown', itemKeys: [] });
  });

  it('owners edit the topics, which compares again; members only read', async () => {
    const s0 = (await call('GET', base())).body;
    const topics = [{ id: s0.topics[1].id, name: 'Dimmable lighting', description: 'Lamps that dim' }, { name: 'Handmade in Sweden' }];
    expect((await call('PUT', `${base()}/topics`, { topics }, MEMBER)).status).toBe(403);
    expect((await call('PUT', `${base()}/topics`, { topics: [{ name: 'x' }] })).status).toBe(400);
    expect((await call('PUT', `${base()}/topics`, { topics: [{ name: 'Same' }, { name: 'same' }] })).status).toBe(400);
    const from = invoked.length;
    const r = await call('PUT', `${base()}/topics`, { topics });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.topics).toEqual([
      expect.objectContaining({ id: s0.topics[1].id, source: 'suggested' }), expect.objectContaining({ name: 'Handmade in Sweden', source: 'manual', description: null }),
    ]);
    expect(r.body.standing.stale).toBe(true);
    expect(r.body.comparison).toMatchObject({ status: 'queued', trigger: 'topics', suggested: false });
    expect((await call('POST', `${base()}/comparisons`, {})).status).toBe(409); // one at a time
    const job = invoked.slice(from).find((i) => i.mode === 'competitor_compare')!;
    const model = new Scripted(() => ({ standings: [{ topic: 't2', you: { coverage: 'yes', note: 'Made in Malmö.' }, competitors: [] }] }));
    await CC.runComparison(job.projectId, job.id, { model: () => model });
    expect(model.calls[0]).not.toContain('Propose up to');
    const s = (await call('GET', base())).body;
    expect(s.standing).toMatchObject({ id: job.id, stale: false });
    // every topic is judged: one the model skipped is unknown for everyone, and so is a competitor it left out
    expect(s.standing.standings.map((x: { you: { coverage: string }; competitors: Array<{ coverage: string }> }) => [x.you.coverage, x.competitors[0].coverage]))
      .toEqual([['unknown', 'unknown'], ['yes', 'unknown']]);
    // reordering needs no new comparison
    const re = await call('PUT', `${base()}/topics`, { topics: [...s.topics].reverse() });
    expect(re.body.standing.stale).toBe(false);
    expect(re.body.comparison.id).toBe(job.id);
  });

  it('a report where nothing changed never asks the model', async () => {
    const from = invoked.length;
    // an hour later: only the copyright year changed
    sites['acme.example']['/'] = sites['acme.example']['/'].replace('</body>', '<footer>© 2027 Acme</footer></body>');
    await execute('UPDATE competitor_reports SET created_at = created_at - interval \'1 hour\' WHERE project_id = $1', [pid]);
    const r = await call('POST', `${base()}/reports`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const model = new Scripted(() => { throw new Error('not asked'); });
    const shot = shots.length;
    await runAll(model, from);
    expect(model.calls).toHaveLength(0);
    expect(shots.length).toBe(shot); // nothing to show
    const rep = (await call('GET', `${base()}/reports/${r.body.id}`)).body;
    expect(rep).toMatchObject({ status: 'done', baseline: false, changes: 0, digest: null });
    expect(rep.checks[0]).toMatchObject({ skipped: 'unchanged', changes: [], costUsd: null, baseline: false });
  });

  it('a later report says what changed, and the ledger follows', async () => {
    const from = invoked.length;
    sites['acme.example']['/pricing'] = page('Pricing', '<p>Desk lamp costs $35.</p><p>Trusted by 2,000 homes.</p><p>Floor lamp costs $89.</p>');
    sites['acme.example']['/integrations'] = page('Integrations', `<p>${long('Works with HomeKit.')}</p>`);
    await execute('UPDATE competitor_reports SET created_at = created_at - interval \'1 hour\' WHERE project_id = $1', [pid]);
    const r = await call('POST', `${base()}/reports`);
    const model = new Scripted((msg) => {
      if (msg.includes('submit_digest')) return { headline: 'Acme raised prices and dropped free shipping.', summary: 'Prices went up.', moves: [] };
      // only the changed lines of /pricing are sent, and the new page whole
      expect(msg).toContain('"removedText"');
      expect(msg).toContain('Free shipping over $50.');
      expect(msg).not.toContain('Dimmable LEDs');
      return {
        summary: null,
        items: [
          { change: 'changed', key: 'pricing-desk-lamp', kind: 'pricing', text: 'The desk lamp is $35.', quote: 'Desk lamp costs $35', page: 'p1', importance: 'high', why: 'Up $6.', you: 'have' },
          { change: 'removed', key: 'offer-free-shipping', kind: 'offer', text: 'Free shipping over $50.', quote: null, page: 'p1', importance: 'high', why: 'Your free shipping stands out now.', you: 'have' },
          { change: 'added', key: 'pricing-floor-lamp', kind: 'pricing', text: 'A floor lamp for $89.', quote: 'Floor lamp costs $89', page: 'p1', importance: 'medium', why: 'New product.', you: 'lack' },
          { change: 'added', key: 'integration-homekit', kind: 'integration', text: 'Works with HomeKit.', quote: 'Works with HomeKit', page: 'p2', importance: 'medium', why: 'Smart homes.', you: 'lack' },
        ],
      };
    });
    const shot = shots.length;
    await runAll(model, from);
    // the pages of the most important changes, scrolled to their quotes
    expect(shots.slice(shot).map((x) => [new URL(x.url).pathname, x.focus])).toEqual([['/pricing', 'Desk lamp costs $35'], ['/integrations', 'Works with HomeKit']]);
    const rep = (await call('GET', `${base()}/reports/${r.body.id}`)).body;
    expect(rep).toMatchObject({ status: 'done', baseline: false, changes: 4, digest: { headline: 'Acme raised prices and dropped free shipping.' } });
    const c = rep.checks[0];
    expect(c.changes.map((x: { type: string; key: string }) => `${x.type}:${x.key}`)).toEqual(
      ['changed:pricing-desk-lamp', 'removed:offer-free-shipping', 'added:pricing-floor-lamp', 'added:integration-homekit']);
    expect(c.changes[0]).toMatchObject({ before: 'The desk lamp is $29.', after: 'The desk lamp is $35.' });
    expect(c.prices).toEqual([{ url: 'https://acme.example/pricing', before: ['$29', '$50'], after: ['$35', '$89'] }]); // $50: the free shipping threshold, gone
    expect(c.newPages).toEqual([{ url: 'https://acme.example/integrations', title: 'Integrations' }]);
    expect(c.pages.find((p: { path: string }) => p.path === '/integrations')).toMatchObject({ chosenBy: 'new', changed: null });
    expect(c.pages.find((p: { path: string }) => p.path === '/features')).toMatchObject({ chosenBy: 'kept', changed: false });

    const detail = (await call('GET', `${base()}/${c.competitorId}`, undefined, MEMBER)).body;
    expect(detail.items.map((i: { key: string }) => i.key).sort()).toEqual(['integration-homekit', 'pricing-desk-lamp', 'pricing-floor-lamp']);
    const desk = detail.items.find((i: { key: string }) => i.key === 'pricing-desk-lamp');
    expect(Date.parse(desk.firstSeen)).toBeLessThan(Date.parse(desk.lastSeen)); // the same thing, since the first look
    expect(detail.history.map((h: { baseline: boolean; changes: unknown[] }) => [h.baseline, h.changes.length])).toEqual([[false, 4], [false, 0], [true, 0]]);
    expect(notices.at(-1)).toMatchObject({ changes: 4, top: expect.arrayContaining([expect.objectContaining({ competitor: 'Acme', type: 'removed', importance: 'high' })]) });
    // the nav badge counts reports with something to read
    const { navBadges } = await import('../src/lib/navBadges');
    const badges = await navBadges(pid, { competitors: new Date(Date.now() - 3600e3).toISOString() });
    expect(badges.new.competitors).toBe(2);
  });

  it('at the cap, checks keep WGO’s own findings without the model', async () => {
    expect((await call('PATCH', `${base()}/settings`, { capUsd: 0.01, schedule: 'daily', hour: 6 })).body.settings).toMatchObject({ capUsd: 0.01, schedule: 'daily' });
    expect((await call('PATCH', `${base()}/settings`, { maxPages: 99 })).status).toBe(400);
    // a manual report is refused once the cap is reached
    expect((await call('POST', `${base()}/reports`)).status).toBe(409);
    await execute(`UPDATE competitor_watch_settings SET cap_usd = $2 WHERE project_id = $1`, [pid, (await CW.monthSpent(pid)) + 0.001]);
    await execute('UPDATE competitor_reports SET created_at = created_at - interval \'1 hour\' WHERE project_id = $1', [pid]);
    sites['acme.example']['/pricing'] = page('Pricing', '<p>Desk lamp costs $39.</p><p>Trusted by 2,000 homes.</p><p>Floor lamp costs $89.</p>');
    const from = invoked.length;
    const r = await call('POST', `${base()}/reports`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const model = new Scripted(() => { throw new Error('not asked'); });
    const shot = shots.length;
    await runAll(model, from);
    expect(model.calls).toHaveLength(0);
    expect(shots.slice(shot).map((x) => new URL(x.url).pathname)).toEqual(['/pricing']); // its prices changed
    const c = (await call('GET', `${base()}/reports/${r.body.id}`)).body.checks[0];
    expect(c).toMatchObject({ skipped: 'cap', changes: [], prices: [{ url: 'https://acme.example/pricing', before: ['$35'], after: ['$39'] }] });
    await call('PATCH', `${base()}/settings`, { capUsd: null });
  });

  it('suggests competitors whose site loads, and not the known ones', async () => {
    sites['gamma.example'] = { '/': page('Gamma lights', '<p>Lights.</p>') };
    const r = await call('POST', `${base()}/suggestions`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const job = invoked.filter((i) => i.mode === 'competitor_suggest').at(-1)!;
    const model = new Scripted(() => ({ competitors: [
      { name: 'Gamma', website: 'gamma.example', why: 'Also sells lamps.' },
      { name: 'Ghost', website: 'ghost.example', why: 'Its site doesn’t load.' },
      { name: 'Acme', website: 'acme.example', why: 'Known already.' },
    ] }));
    await SG.runSuggestions(job.projectId, job.id, { model: () => model, fetch });
    const s = (await call('GET', base())).body;
    expect(s.suggestions).toMatchObject({ status: 'done', dropped: 2, suggestions: [expect.objectContaining({ name: 'Gamma', origin: 'https://gamma.example', title: 'Gamma lights', source: 'model', status: 'open' })] });
    const sid = s.suggestions.suggestions[0].id;
    expect((await call('POST', `${base()}/suggestions/${sid}/accept`, undefined, MEMBER)).status).toBe(403);
    const after = (await call('POST', `${base()}/suggestions/${sid}/accept`)).body;
    expect(after.competitors.map((c: { name: string; source: string }) => `${c.name}:${c.source}`)).toEqual(['Acme:ai_search', 'Gamma:suggested']);
    expect((await call('POST', `${base()}/suggestions/${sid}/dismiss`)).status).toBe(409);
  });

  it('the sweep starts scheduled reports once per slot, and ends checks that lost their function', async () => {
    const before = invoked.length;
    await execute('UPDATE competitor_reports SET created_at = created_at - interval \'1 day\' WHERE project_id = $1', [pid]);
    await execute(`UPDATE competitor_watch_settings SET schedule = 'daily', hour = 6, tz = 'UTC', last_slot = NULL WHERE project_id = $1`, [pid]);
    const at = Date.UTC(2026, 11, 16, 6, 20);
    await execute(`DELETE FROM job_state WHERE name = 'competitor_watch_sweep'`);
    expect((await CW.sweep(at)).started).toBe(1);
    expect(invoked.slice(before).filter((i) => i.mode === 'competitor_check')).toHaveLength(2);
    await execute(`DELETE FROM job_state WHERE name = 'competitor_watch_sweep'`);
    expect((await CW.sweep(at + 60_000)).started).toBe(0); // the same slot doesn't run twice
    // nobody ran the checks: 15 minutes later they're ended, and so is the report
    await execute(`UPDATE competitor_checks SET created_at = created_at - interval '20 minutes' WHERE project_id = $1 AND status = 'queued'`, [pid]);
    await execute(`DELETE FROM job_state WHERE name = 'competitor_watch_sweep'`);
    expect((await CW.sweep(at + 20 * 60_000)).ended).toBe(2);
    const s = (await call('GET', base())).body;
    expect(s.latest).toMatchObject({ trigger: 'scheduled', status: 'failed', error: 'No competitor could be checked' });
  });
});
