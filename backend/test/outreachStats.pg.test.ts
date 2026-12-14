/**
 * How sent outreach posts did (lib/outreachStats.ts), against real SQL and DuckDB. Its own schema and store, so it runs
 * alongside the other *.pg tests.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/outreachStats.pg.test.ts
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'outreach_stats_test';

d('outreach post performance (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.STORE_URL = mkdtempSync(`${tmpdir()}/wgo-outreach-stats-`);

  const { query, closeDb } = await import('../src/lib/db');
  const { writeRows } = await import('../src/lib/store/write');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { normalizeBatch } = await import('../src/lib/events');
  const G = await import('../src/lib/goals');
  const OUTP = await import('../src/lib/outreachPosts');
  const S = await import('../src/lib/outreachStats');

  const pid = randomUUID();
  const now = Date.now();
  const H = 3600_000;
  const chrome = 'Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36';
  const ORIGIN = 'https://shop.test';
  // A: Facebook, its own tag; B and C: LinkedIn, sent before links had a tag, to the same page; D: Instagram, no link
  const A = 'aaaa1111-0000-4000-8000-000000000001';
  const B = randomUUID();
  const C = randomUUID();
  const D = randomUUID();
  const E = randomUUID(); // open, not sent: left out

  const post = (id: string, service: string, link: string | null, sentAgo: number | null, status = 'sent') => query(
    `INSERT INTO outreach_posts (project_id, id, batch_id, suggestion_id, angle, rationale, channel_id, channel_name, service, text, link, status, sent_as, sent_by, sent_at)
     VALUES ($1, $2, $3, $3, 'Reading lamps', 'Why', $4, 'Acme', $5, 'Warm light for long evenings.', $6, $7, 'queue', 'owner@example.com', $8)`,
    [pid, id, randomUUID(), `ch-${service}`, service, link, status, sentAgo == null ? null : new Date(now - sentAgo)]);

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));

    await post(A, 'facebook', OUTP.tagLink(OUTP.withUtm(ORIGIN, '/lamps', 'facebook'), A), 2 * H);
    // links as they were before the tag
    const legacy = (service: string) => `${ORIGIN}/lamps/?utm_source=${service}&utm_medium=social&utm_campaign=wgo-outreach`;
    await post(B, 'linkedin', legacy('linkedin'), 3 * H);
    await post(C, 'linkedin', legacy('linkedin'), 1 * H);
    await post(D, 'instagram', null, 2.5 * H);
    await post(E, 'facebook', OUTP.withUtm(ORIGIN, '/lamps', 'facebook'), null, 'open');
    await G.createGoal(pid, 'owner@example.com', { name: 'Signed up', filters: [{ field: 'trackName', op: 'eq', value: 'signup' }] });

    const utm = (source: string, content?: string) => ({ utm: { source, medium: 'social', campaign: 'wgo-outreach', ...(content ? { content } : {}) } });
    const visit = (s: string, ago: number, events: Array<[string, string, object?]>) => normalizeBatch(pid, {
      k: 'k', a: `anon-${s}`, sentAt: now, ctx: { ua: chrome },
      e: events.map(([t, path, dd = {}], i) => ({ id: randomUUID(), t, ts: now - ago + i * 1000, s, url: `${ORIGIN}${path}`, path, d: dd })),
    } as never, now);
    await writeRows('events', [
      // A's tag: one visit reads two pages and signs up, one leaves after the first
      ...visit('s1', 90 * 60_000, [['pageview', '/lamps', utm('facebook', 'aaaa1111')], ['pageview', '/signup'],
        ['click', '/signup', { sel: 'button', tag: 'button', text: 'Sign up', name: 'signup' }]]),
      ...visit('s2', 80 * 60_000, [['pageview', '/lamps', utm('facebook', 'aaaa1111')]]),
      // untagged LinkedIn visits to /lamps: the latest post sent before each
      ...visit('s3', 150 * 60_000, [['pageview', '/lamps', utm('linkedin')]]),
      ...visit('s4', 30 * 60_000, [['pageview', '/lamps', utm('linkedin')], ['pageview', '/about']]),
      // before any LinkedIn post was sent, a tag no post has, and a visit from elsewhere: nobody's
      ...visit('s5', 5 * H, [['pageview', '/lamps', utm('linkedin')]]),
      ...visit('s6', 20 * 60_000, [['pageview', '/lamps', utm('linkedin', 'zzzz9999')]]),
      ...visit('s7', 20 * 60_000, [['pageview', '/lamps']]),
    ]);
  });

  afterAll(async () => {
    await closeDb();
  });

  it('links carry the post\'s own tag, as long as the placeholder', () => {
    const before = OUTP.withUtm(ORIGIN, '/lamps', 'linkedin');
    expect(before).toBe(`${ORIGIN}/lamps?utm_source=linkedin&utm_medium=social&utm_campaign=wgo-outreach&utm_content=00000000`);
    const after = OUTP.tagLink(before, A)!;
    expect(after).toContain('utm_content=aaaa1111');
    expect(after.length).toBe(before.length);
    expect(OUTP.tagLink(null, A)).toBeNull();
    expect(S.matchedBy(after)).toBe('link');
    expect(S.matchedBy(before)).toBe('page'); // a placeholder is no tag
    expect(S.matchedBy(null)).toBeNull();
  });

  it('counts each post\'s visits, one-page visits and goals: by tag, else by network and page', async () => {
    const r = await S.performance(pid, now);
    expect(r.goals).toBe(1);
    expect(r.posts.map((p) => p.post.id)).toEqual([C, A, D, B]); // newest first, sent only
    const of = (id: string) => r.posts.find((p) => p.post.id === id)!;
    expect(of(A)).toMatchObject({ visits: 2, bounced: 1, matched: 'link', goals: [{ name: 'Signed up', sessions: 1 }] });
    expect(of(B)).toMatchObject({ visits: 1, bounced: 1, matched: 'page', goals: [{ sessions: 0 }] });
    expect(of(C)).toMatchObject({ visits: 1, bounced: 0, matched: 'page' });
    expect(of(D)).toMatchObject({ visits: 0, bounced: 0, matched: null });
    expect(of(A).post).toMatchObject({ service: 'facebook', sentAs: 'queue', status: 'sent' });
  });

  it('keeps the highest counts seen, so they outlive raw data', async () => {
    await query(`UPDATE outreach_posts SET site = $3::jsonb WHERE project_id = $1 AND id = $2`,
      [pid, A, JSON.stringify({ visits: 9, bounced: 4, goals: {} })]);
    const r = await S.performance(pid, now);
    expect(r.posts.find((p) => p.post.id === A)).toMatchObject({ visits: 9, bounced: 4, goals: [{ sessions: 1 }] });
    const [row] = await query<{ site: unknown }>('SELECT site FROM outreach_posts WHERE project_id = $1 AND id = $2', [pid, A]);
    expect(row.site).toMatchObject({ visits: 9, bounced: 4 });

    // a post sent long before the retention keeps what it had (nothing newer comes in for it)
    await query(`UPDATE outreach_posts SET sent_at = $3, site = $4::jsonb WHERE project_id = $1 AND id = $2`,
      [pid, B, new Date(now - 60 * 24 * H), JSON.stringify({ visits: 7, bounced: 2, goals: {} })]);
    const later = await S.performance(pid, now);
    expect(later.posts.find((p) => p.post.id === B)).toMatchObject({ visits: 7, bounced: 2 });
  });

  it('attributes untagged visits to the latest post sent before them', () => {
    const posts = [
      { id: 'old', service: 'linkedin', link: `${ORIGIN}/x?utm_source=linkedin`, sent_at: new Date(now - 3 * H) },
      { id: 'new', service: 'LinkedIn', link: `${ORIGIN}/x/?utm_source=linkedin`, sent_at: new Date(now - H) },
      { id: 'other', service: 'linkedin', link: `${ORIGIN}/y?utm_source=linkedin`, sent_at: new Date(now - 2 * H) },
    ];
    const v = (session_id: string, ago: number, path: string, source = 'linkedin') => ({ session_id, start: new Date(now - ago), source, tag: null, path, pages: 1 });
    const m = S.attribute(posts, [v('a', 2 * H, '/x'), v('b', 30 * 60_000, '/x'), v('c', 30 * 60_000, '/y'), v('d', 30 * 60_000, '/x', 'facebook'), v('e', 4 * H, '/x')]);
    expect(Object.fromEntries(m)).toEqual({ old: ['a'], new: ['b'], other: ['c'] });
  });
});
