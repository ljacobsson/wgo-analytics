/**
 * The menu's indicators against PostgreSQL (own schema): what arrived on each page since its ?since, what was dealt
 * with already, uptime checks that are down, and that only members can read them.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/navBadges.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NavBadges } from '../src/contract';

// which open competitor suggestions AI search shows (it also needs settings and a scanned run): the test sets them
const shown = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('../src/lib/aiSearch/competitorScan', () => ({
  getCompetitorSuggestions: vi.fn(async () => ({ suggestions: shown.ids.map((id) => ({ id })), latest: null, scanning: false })),
}));

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'nav_badges_test';

d('nav badges (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.USER_POOL_ID ??= 'eu-west-1_test';
  process.env.USER_POOL_CLIENT_ID ??= 'test';

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { createProject } = await import('../src/lib/projects');
  const { navBadges } = await import('../src/lib/navBadges');
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com';
  const now = Date.parse('2026-12-14T12:00:00Z');
  const ago = (h: number) => new Date(now - h * 3600e3);
  const iso = (h: number) => ago(h).toISOString();
  let pid = '';

  const call = async (path: string, q: Record<string, string>, email = OWNER) => {
    const r = (await api({
      rawPath: path, headers: {}, queryStringParameters: q, isBase64Encoded: false,
      requestContext: { http: { method: 'GET' }, authorizer: { jwt: { claims: { email } } } },
    } as unknown as APIGatewayProxyEventV2 as never)) as APIGatewayProxyStructuredResultV2;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) as NavBadges };
  };

  const review = (status: string, finishedHoursAgo: number | null) => query(
    `INSERT INTO site_reviews (project_id, id, trigger, status, origin, model_id, created_at, finished_at) VALUES ($1, $2, 'schedule', $3, 'https://shop.example', 'm', $4, $5)`,
    [pid, randomUUID(), status, ago(48), finishedHoursAgo == null ? null : ago(finishedHoursAgo)]);
  const response = (hoursAgo: number) => query(
    `INSERT INTO survey_responses (project_id, survey_id, id, created_at, answers) VALUES ($1, $2, $3, $4, '{}'::jsonb)`, [pid, randomUUID(), randomUUID(), ago(hoursAgo)]);
  const post = (status: string, hoursAgo: number) => query(
    `INSERT INTO outreach_posts (project_id, id, batch_id, suggestion_id, angle, rationale, channel_id, channel_name, service, text, status, created_at)
     VALUES ($1, $2, $3, $3, 'Lamps', 'Why', 'ch', 'Acme', 'linkedin', 'Warm light.', $4, $5)`, [pid, randomUUID(), randomUUID(), status, ago(hoursAgo)]);
  const plan = async (status: string, finishedHoursAgo: number, changes: string[]) => {
    const id = randomUUID();
    await query(`INSERT INTO google_ads_plans (project_id, id, status, trigger, requested_by, model_id, finished_at) VALUES ($1, $2, $3, 'manual', $4, 'm', $5)`,
      [pid, id, status, OWNER, ago(finishedHoursAgo)]);
    for (const [seq, c] of changes.entries()) {
      await query(`INSERT INTO google_ads_changes (project_id, id, plan_id, seq, kind, target, campaigns, reason, status) VALUES ($1, $2, $3, $4, 'pause', 'c1', '[]'::jsonb, 'Why', $5)`,
        [pid, randomUUID(), id, seq, c]);
    }
  };
  const suggestion = async (status: string, hoursAgo: number) => {
    const id = randomUUID();
    await query(`INSERT INTO ai_search_competitor_suggestions (project_id, id, name, answers, total, run_id, status, created_at, seen_at) VALUES ($1, $2, $3, 1, 2, $4, $5, $6, $6)`,
      [pid, id, `Rival ${id.slice(0, 4)}`, randomUUID(), status, ago(hoursAgo)]);
    return id;
  };
  const check = (state: string | null, enabled = true) => query(
    `INSERT INTO uptime_checks (project_id, id, name, url, method, expect, interval_seconds, timeout_ms, enabled, state, created_by) VALUES ($1, $2, 'Home', 'https://shop.example', 'GET', '2xx', 60, 5000, $3, $4, $5)`,
    [pid, randomUUID(), enabled, state, OWNER]);

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await createProject(OWNER, 'Shop')).id;
  });
  afterAll(async () => closeDb());

  it('is all zero for a new project', async () => {
    expect(await navBadges(pid, {}, now)).toEqual({ new: { 'site-review': 0, surveys: 0, outreach: 0, 'google-ads': 0, 'ai-search': 0, competitors: 0, 'agent-workspace': 0 }, uptimeDown: 0 });
  });

  it('counts what arrived since each page was opened, and only what still waits', async () => {
    await review('done', 1); await review('done', 30); await review('failed', 1); await review('running', null);
    await response(1); await response(2); await response(30);
    await post('open', 1); await post('sent', 1); await post('dismissed', 1); await post('open', 30);
    await plan('done', 1, ['proposed', 'proposed', 'applied']); await plan('done', 30, ['proposed']); await plan('failed', 1, ['proposed']);
    const a = await suggestion('open', 1); await suggestion('open', 30); await suggestion('dismissed', 1);
    await suggestion('open', 1); // named in Setup since, so AI search doesn't show it
    shown.ids = [a];
    await check('down'); await check('down', false); await check('up'); await check(null);

    const since = iso(24);
    const b = await navBadges(pid, { 'site-review': since, surveys: since, outreach: since, 'google-ads': since, 'ai-search': since }, now);
    expect(b).toEqual({ new: { 'site-review': 1, surveys: 2, outreach: 1, 'google-ads': 2, 'ai-search': 1, competitors: 0, 'agent-workspace': 0 }, uptimeDown: 1 });

    // never opened (or a garbled time): the last week
    expect((await navBadges(pid, { surveys: 'yesterday-ish' }, now)).new).toEqual({ 'site-review': 2, surveys: 3, outreach: 2, 'google-ads': 3, 'ai-search': 1, competitors: 0, 'agent-workspace': 0 });
    // opened just now
    expect((await navBadges(pid, { surveys: iso(0) }, now)).new.surveys).toBe(0);
  });

  it('stops counting at 100', async () => {
    for (let i = 0; i < 105; i++) await response(0.5);
    expect((await navBadges(pid, { surveys: iso(1) }, now)).new.surveys).toBe(100);
  });

  it('is for members only', async () => {
    const ok = await call(`/api/projects/${pid}/nav-badges`, { surveys: iso(1) });
    expect(ok.status).toBe(200);
    expect(ok.body.uptimeDown).toBe(1);
    expect((await call(`/api/projects/${pid}/nav-badges`, {}, 'stranger@example.com')).status).toBeGreaterThanOrEqual(403);
  });
});
