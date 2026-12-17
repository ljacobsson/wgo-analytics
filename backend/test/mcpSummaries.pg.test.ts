/**
 * MCP executive summary tools against PostgreSQL (own schema): list_summary_sections, create_, update_ and
 * delete_executive_summary save what the wizard saves, fill in defaults, validate like the API does, and only
 * answer for project members.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/mcpSummaries.pg.test.ts
 */
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'mcp_summaries_test';
const ORIGIN = 'http://localhost:8787';

d('MCP executive summary tools (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { createProject } = await import('../src/lib/projects');
  const { getSummary, listSummaries } = await import('../src/lib/summaries');
  const { mcpFetch } = await import('../src/lib/mcp/http');

  const callTool = async (name: string, args: Record<string, unknown>, email = 'owner@example.com') => {
    const res = await mcpFetch(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      { publicOrigin: ORIGIN, auth: null, devEmail: email },
    );
    const body = await res.text();
    const msg = JSON.parse(body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    const result = msg.result as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: !!result.isError, text: result.content[0].text };
  };

  let pid: string;
  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await createProject('owner@example.com', 'shop.example.com')).id;
  });
  afterAll(async () => closeDb());

  it('list_summary_sections has every section with its metrics, charts and availability', async () => {
    const r = await callTool('list_summary_sections', { projectId: pid });
    expect(r.isError).toBe(false);
    const o = JSON.parse(r.text);
    const traffic = o.sections.find((s: { id: string }) => s.id === 'traffic');
    expect(traffic.available).toBe(true);
    expect(traffic.metrics.some((m: { default: boolean }) => m.default)).toBe(true);
    const seo = o.sections.find((s: { id: string }) => s.id === 'seo');
    expect(seo.available).toBe(false); // no Search Console site
    expect(seo.reason).toBeTruthy();
    expect(o.sections.map((s: { id: string }) => s.id)).toContain('custom');
    expect(o.ranges.map((x: { id: string }) => x.id)).toContain('last_week');
  });

  let id: string;
  it('create_executive_summary saves a weekly report with defaults filled in', async () => {
    const r = await callTool('create_executive_summary', {
      projectId: pid, name: 'Weekly report', tz: 'Europe/Stockholm',
      sections: [
        { id: 'traffic' },
        { id: 'custom', title: 'Sales', items: [
          { title: 'Won revenue', viz: 'number', unit: 'money', currency: 'EUR', sql: { query: 'SELECT 1200 AS value' } },
          { id: 'by_stage', title: 'Deals by stage', viz: 'bars', sql: { query: "SELECT 'won' AS stage, 3 AS n" } },
        ] },
      ],
    });
    expect(r.isError, r.text).toBe(false);
    const s = JSON.parse(r.text);
    id = s.id;
    expect(s).toMatchObject({ name: 'Weekly report', schedule: 'weekly', weekday: 1, hour: 7, recipients: ['owner@example.com'] });
    expect(s.config.range).toBe('last_week');
    expect(s.config.tz).toBe('Europe/Stockholm');
    const saved = await getSummary(pid, id);
    expect(saved.config.sections[0].metrics.length).toBeGreaterThan(0); // the section's defaults
    expect(saved.config.sections[1]).toMatchObject({ id: 'custom', title: 'Sales', metrics: [], charts: [] });
    expect(saved.config.sections[1].items!.map((x) => x.id)).toEqual(['item1', 'by_stage']);
    expect(saved.nextRunAt).toBeTruthy();
  });

  it('create_executive_summary validates like the API', async () => {
    const bad = await callTool('create_executive_summary', { projectId: pid, name: 'Bad', sections: [{ id: 'traffic', metrics: ['nope'] }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/unknown metric "nope"/);
    const stranger = await callTool('create_executive_summary', { projectId: pid, name: 'X', recipients: ['someone@else.com'], sections: [{ id: 'traffic' }] });
    expect(stranger.isError).toBe(true);
    expect(await listSummaries(pid)).toHaveLength(1);
  });

  it('update_executive_summary changes only what it is given', async () => {
    const r = await callTool('update_executive_summary', { projectId: pid, summaryId: id, name: 'Monday report', hour: 8, range: 'last_7d' });
    expect(r.isError, r.text).toBe(false);
    const s = await getSummary(pid, id);
    expect(s).toMatchObject({ name: 'Monday report', hour: 8, schedule: 'weekly', weekday: 1 });
    expect(s.config.range).toBe('last_7d');
    expect(s.config.tz).toBe('Europe/Stockholm');
    expect(s.config.sections.map((x) => x.id)).toEqual(['traffic', 'custom']); // sections kept

    const r2 = await callTool('update_executive_summary', { projectId: pid, summaryId: id, sections: [{ id: 'reliability' }], schedule: 'off' });
    expect(r2.isError, r2.text).toBe(false);
    const s2 = await getSummary(pid, id);
    expect(s2.config.sections.map((x) => x.id)).toEqual(['reliability']);
    expect(s2.config.range).toBe('last_7d');
    expect(s2.nextRunAt).toBeNull();
  });

  it('only members see and change summaries; delete_executive_summary removes it', async () => {
    const other = await callTool('update_executive_summary', { projectId: pid, summaryId: id, name: 'Mine now' }, 'stranger@example.com');
    expect(other.isError).toBe(true);
    const del = await callTool('delete_executive_summary', { projectId: pid, summaryId: id });
    expect(del.isError, del.text).toBe(false);
    expect(JSON.parse(del.text)).toMatchObject({ deleted: true, name: 'Monday report' });
    expect(await listSummaries(pid)).toHaveLength(0);
  });
});
