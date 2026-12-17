/**
 * Feature flags and experiments against real SQL: CRUD, the SDK's config, editor tokens, flag usage and experiment
 * results. Uses its own schema.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/flags.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'flags_test';

d('feature flags and experiments (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.FLAG_EDITOR_KEY = 'test-editor-key';

  const { query, closeDb } = await import('../src/lib/db');
  const { writeRows } = await import('../src/lib/store/write');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { normalizeBatch } = await import('../src/lib/events');
  const { createProject } = await import('../src/lib/projects');
  const { createGoal } = await import('../src/lib/goals');
  const { publicConfig } = await import('../src/lib/recordings');
  const F = await import('../src/lib/flags');
  const FS = await import('../src/lib/flagStats');

  const email = 'owner@flags.test';
  const now = Date.now();
  const chrome = 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36';
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
  let pid = '';
  let key = '';

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    const p = await createProject(email, 'Flags');
    pid = p.id;
    key = p.writeKey;
  });

  afterAll(async () => {
    await closeDb();
  });

  let n = 0;
  const ev = (s: string, t: string, path: string, d: object = {}, at = now - 1800_000) =>
    ({ id: randomUUID(), t, ts: at + (n++) * 10, s, url: `https://shop.test${path}`, path, d });
  const batch = (a: string, ua: string, e: unknown[]) => normalizeBatch(pid, { k: key, a, sentAt: now, ctx: { ua }, e } as never, now);

  it('creates, validates, updates and deletes flags', async () => {
    const f = await F.createFlag(pid, email, { key: 'beta-banner', name: 'Beta banner',
      variants: [{ key: 'off', changes: [{ type: 'hide', selector: '#beta' }] }],
      rules: [{ conditions: [{ field: 'jwt.email', op: 'in', values: ['ada@shop.test'] }], rollout: 100 }] });
    expect(f).toMatchObject({ kind: 'flag', key: 'beta-banner', status: 'draft', startedAt: null, createdBy: email, updatedBy: email });
    await expect(F.createFlag(pid, email, { key: 'beta-banner', name: 'Again' })).rejects.toMatchObject({ status: 400 });
    await expect(F.updateFlag(pid, f.id, email, { kind: 'experiment' })).rejects.toMatchObject({ status: 400 });

    const on = await F.updateFlag(pid, f.id, 'other@flags.test', { status: 'active' });
    expect(on.startedAt).not.toBeNull();
    expect(on.updatedBy).toBe('other@flags.test');
    expect((await F.listFlags(pid, 'flag')).map((x) => x.key)).toEqual(['beta-banner']);
    expect(await F.listFlags(pid, 'experiment')).toEqual([]);
    await expect(F.getFlag(randomUUID(), f.id)).rejects.toMatchObject({ status: 404 });

    const tmp = await F.createFlag(pid, email, { key: 'tmp', name: 'Tmp' });
    await F.deleteFlag(pid, tmp.id);
    await expect(F.getFlag(pid, tmp.id)).rejects.toMatchObject({ status: 404 });
  });

  it('serves active flags to the SDK with private values hashed, and says so in the replay config', async () => {
    const cfg = await F.publicFlags(key, 'SE');
    expect(cfg.c).toBe('SE');
    expect(cfg.f).toHaveLength(1);
    const pf = cfg.f[0];
    expect(pf.r[0].c[0]).toMatchObject({ f: 'jwt.email', o: 'in', h: 1 });
    expect(JSON.stringify(cfg)).not.toContain('ada@shop.test');
    expect(pf.r[0].c[0].vs).toEqual([F.hashValue(pf.s, 'ada@shop.test')]);
    expect((await publicConfig(key)).ff).toBe(true);
    expect(await F.publicFlags('wk_nope', undefined)).toEqual({ f: [] });
  });

  it('lets the editor read and save one flag with a signed, expiring token', async () => {
    const [f] = await F.listFlags(pid, 'flag');
    const { token } = await F.editorToken(pid, f.id, email);
    const got = await F.editorGet(token);
    expect(got.flag.id).toBe(f.id);
    const saved = await F.editorSave(token, { variants: [{ key: 'on', changes: [{ type: 'text', selector: 'h1', value: 'Hi beta' }] }] });
    expect(saved.flag.variants.find((v) => v.key === 'on')!.changes[0]).toMatchObject({ type: 'text', value: 'Hi beta' });
    expect(saved.flag.variants.find((v) => v.key === 'off')!.changes).toHaveLength(1); // untouched
    await F.editorAttributes(token, { names: ['jwt.email', 'header.x-tenant', 'path', 'bogus', 'jwt.email'] });
    expect((await F.listAttributes(pid)).map((a) => a.name)).toEqual(['header.x-tenant', 'jwt.email']);

    await expect(F.editorGet(token.slice(0, -2) + 'xx')).rejects.toMatchObject({ status: 401 });
    const old = await F.editorToken(pid, f.id, email, now - 2 * 3600_000);
    await expect(F.editorGet(old.token)).rejects.toMatchObject({ status: 401 });
    const stranger = await F.editorToken(pid, f.id, 'stranger@flags.test');
    await expect(F.editorGet(stranger.token)).rejects.toMatchObject({ status: 403 });

    const link = await F.editorLink(pid, f.id, email, { url: 'shop.test/pricing' });
    expect(link.url).toMatch(/^https:\/\/shop\.test\/pricing#wgo-editor=/);
  });

  it('reports flag usage: values, rules, pages and errors after exposure', async () => {
    const [f] = await F.listFlags(pid, 'flag');
    const ff = (s: string, value: string, rule: number, path = '/') =>
      ev(s, 'custom', path, { name: 'feature_flag', props: { flag_id: f.id, flag_key: f.key, value, rule } });
    await writeRows('events', [
      ...batch('a1', chrome, [ev('s1', 'error', '/', { msg: 'before exposure' }), ff('s1', 'on', 0), ev('s1', 'error', '/', { msg: 'boom' })]),
      ...batch('a2', chrome, [ff('s2', 'on', 0, '/pricing')]),
      ...batch('a3', iphone, [ff('s3', 'off', -1), ff('s3', 'off', -1)]),
      ...batch('a4', iphone, [ff('s4', 'off', -1), ev('s4', 'http_error', '/', { method: 'GET', url: 'https://api.test/x', status: 500, dur: 10, kind: 'fetch' })]),
    ]);
    const u = await FS.flagUsage(pid, f.id, { from: new Date(now - 3600_000).toISOString(), to: new Date(now + 60_000).toISOString() });
    expect(u).toMatchObject({ sessions: 4, users: 4 });
    expect(u.values).toEqual([{ value: 'off', sessions: 2, users: 2 }, { value: 'on', sessions: 2, users: 2 }]);
    expect(u.rules).toEqual(expect.arrayContaining([{ rule: 0, sessions: 2 }, { rule: -1, sessions: 2 }]));
    expect(u.pages.map((p) => p.path).sort()).toEqual(['/', '/pricing']);
    expect(u.health).toEqual(expect.arrayContaining([
      { value: 'on', sessions: 2, errorSessions: 1, failedSessions: 0 },
      { value: 'off', sessions: 2, errorSessions: 0, failedSessions: 1 },
    ]));
    expect(u.series.reduce((a, b) => a + (b.values.on ?? 0), 0)).toBe(2);
    expect(u.breakdown.find((b) => b.dimension === 'device')!.rows.length).toBeGreaterThan(0);
    expect(u.lastExposureAt).not.toBeNull();
  });

  it('computes experiment results: conversions after exposure, statistics, guardrails and the sample size', async () => {
    const goal = await createGoal(pid, email, { name: 'Purchase', filters: [{ field: 'type', op: 'eq', value: 'custom' }, { field: 'name', op: 'eq', value: 'purchase' }] });
    const x = await F.createFlag(pid, email, { kind: 'experiment', key: 'cta', name: 'CTA', status: 'active',
      variants: [{ key: 'control', weight: 50 }, { key: 'b', weight: 50, changes: [{ type: 'text', selector: '.cta', value: 'Buy now' }] }],
      goals: { primary: goal.id, secondary: [], value: { goal: goal.id, field: 'props.props.total' } } });
    // started ten days ago, so it isn't too early to decide
    await query("UPDATE flags SET started_at = now() - interval '10 days' WHERE project_id = $1 AND id = $2", [pid, x.id]);

    const expo = (s: string, variant: string) => ev(s, 'custom', '/', { name: 'experiment_exposure', props: { experiment_id: x.id, experiment_key: 'cta', variant } });
    const buy = (s: string, total: number) => ev(s, 'custom', '/checkout', { name: 'purchase', props: { total } });
    const rows = [];
    for (let i = 0; i < 400; i++) {
      const variant = i < 200 ? 'control' : 'b';
      const j = i % 200;
      const converts = variant === 'control' ? j < 20 : j < 40; // 10% vs 20%
      const s = `x-${i}`;
      const e = [ev(s, 'pageview', '/'), expo(s, variant)];
      if (converts) e.push(buy(s, 50));
      if (variant === 'b' && j === 199) e.push(ev(s, 'error', '/', { msg: 'b broke' }));
      rows.push(...batch(`xa-${i}`, i % 2 ? chrome : iphone, e));
    }
    // converted before seeing the experiment: doesn't count
    rows.push(...batch('xa-early', chrome, [buy('x-early', 50), expo('x-early', 'control')]));
    // seen in both variants: left out
    rows.push(...batch('xa-both', chrome, [expo('x-both', 'control'), expo('x-both', 'b'), buy('x-both', 50)]));
    await writeRows('events', rows);

    const r = await FS.experimentResults(pid, x.id, {});
    expect(r.variants.map((v) => [v.key, v.users])).toEqual([['control', 201], ['b', 200]]);
    expect(r.excludedUsers).toBe(1);
    const [c, b] = r.primary!.variants;
    expect(c).toMatchObject({ key: 'control', n: 201 });
    expect(c.value).toBeCloseTo(20 / 201, 6);
    expect(b.value).toBeCloseTo(0.2, 6);
    expect(b.uplift!).toBeGreaterThan(0.9);
    expect(b.pValue!).toBeLessThan(0.01);
    expect(b.chanceToBeat!).toBeGreaterThan(0.99);
    expect(r.status).toBe('winner');
    expect(r.leader).toBe('b');
    expect(r.srm.mismatch).toBe(false);
    expect(r.value!.variants[1].value).toBeCloseTo((40 * 50) / 200, 6);
    expect(r.guardrails.find((g) => g.id === 'errors')!.variants[1]).toMatchObject({ n: 200 });
    expect(r.guardrails.find((g) => g.id === 'errors')!.variants[1].value).toBeCloseTo(1 / 200, 6);
    expect(r.guardrails.find((g) => g.id === 'bounce')!.variants[0].value).toBeGreaterThan(0.9);
    expect(r.series.reduce((a, d) => a + (d.variants.b?.converted ?? 0), 0)).toBe(40);
    expect(r.breakdown.find((d) => d.dimension === 'device')!.rows.length).toBe(2);
    expect(r.sampleSize.perVariant).toBeGreaterThan(1000);
    expect(r.clamped).toBe(false);

    // the site review sees it decided, with what to ship
    const { experimentsSide } = await import('../src/lib/siteReview/experiments');
    const side = (await experimentsSide(pid))!;
    expect(side.counts).toEqual({ running: 1, decided: 1, shipped: 0 });
    expect(side.brief[0]).toMatch(/^- cta "CTA" on every page: running since .* \(10 days\); decided: b beats the control on Purchase, \+\d/);
    expect(side.text).toContain('- b, 50%: .cta: text "Buy now"');

    const shipped = await F.shipExperiment(pid, x.id, email, { variant: 'b' });
    expect(shipped).toMatchObject({ status: 'completed', winner: 'b' });
    expect(shipped.endedAt).not.toBeNull();
    const cfg = await F.activeFlags(pid);
    expect(cfg.find((p) => p.id === x.id)?.win).toBe('b');
    // ...and afterwards shipped through the script, to build into the page
    const after = (await experimentsSide(pid))!;
    expect(after.counts).toMatchObject({ running: 0, shipped: 1 });
    expect(after.brief[0]).toContain('b is shipped to its whole audience through WGO\'s script');
  });
});
