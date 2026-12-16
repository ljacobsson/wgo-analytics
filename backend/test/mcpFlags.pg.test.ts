/**
 * MCP feature flag and experiment tools against PostgreSQL (own schema): they act on the same flags as the dashboard,
 * validate like the API does, keep flags and experiments apart, and only answer for project members.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55433/postgres STORE_URL=/tmp/wgo-mcp-flags-store npx vitest run test/mcpFlags.pg.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'mcp_flags_test';
const ORIGIN = 'http://localhost:8787';

d('MCP feature flag and experiment tools (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.FLAG_EDITOR_KEY ??= 'test-editor-key';

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { createProject } = await import('../src/lib/projects');
  const { createGoal } = await import('../src/lib/goals');
  const { listFlags, publicFlags } = await import('../src/lib/flags');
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
  const ok = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(name, args);
    expect(r.isError, r.text).toBe(false);
    return JSON.parse(r.text);
  };

  let pid: string, writeKey: string, goalId: string;
  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    const project = await createProject('owner@example.com', 'shop.example.com');
    pid = project.id;
    writeKey = project.writeKey;
    goalId = (await createGoal(pid, 'owner@example.com', { name: 'Checkout', filters: [{ field: 'path', op: 'eq', value: '/thanks' }] })).id;
  });
  afterAll(async () => closeDb());

  let flagId: string;
  it('creates a flag from on / off changes and rules, and lists it', async () => {
    const f = await ok('create_flag', {
      projectId: pid, name: 'New checkout', key: 'new-checkout', status: 'active',
      off: [{ type: 'hide', selector: '#new-checkout' }],
      rules: [{ conditions: [{ field: 'jwt.email', op: 'in', values: ['Ann@Example.com'] }], rollout: 100 }, { conditions: [], rollout: 10 }],
    });
    flagId = f.id;
    expect(f).toMatchObject({ key: 'new-checkout', status: 'active', on: [], off: [{ type: 'hide', selector: '#new-checkout' }] });
    expect(f.rules).toHaveLength(2);
    const list = await ok('list_flags', { projectId: pid });
    expect(list.map((x: { id: string }) => x.id)).toEqual([flagId]);
    // the site's config has it, with the email hashed
    const cfg = JSON.stringify(await publicFlags(writeKey, undefined));
    expect(cfg).toContain('new-checkout');
    expect(cfg.toLowerCase()).not.toContain('ann@example.com');
  });

  it('changes only what was given, and validates like the API', async () => {
    const f = await ok('update_flag', { projectId: pid, flagId, on: [{ type: 'text', selector: '#cta', value: 'Pay now' }] });
    expect(f.on).toMatchObject([{ type: 'text', selector: '#cta', value: 'Pay now' }]);
    expect(f.off).toMatchObject([{ type: 'hide', selector: '#new-checkout' }]); // kept
    expect(f.rules).toHaveLength(2);
    const bad = await callTool('update_flag', { projectId: pid, flagId, rules: [{ conditions: [{ field: 'nonsense', op: 'eq', value: 'x' }], rollout: 50 }] });
    expect(bad.isError).toBe(true);
    const dup = await callTool('create_flag', { projectId: pid, name: 'Again', key: 'new-checkout' });
    expect(dup.isError).toBe(true);
  });

  it('gives an editor link for the project site', async () => {
    const l = await ok('flag_editor_link', { projectId: pid, flagId, url: 'https://shop.example.com/cart' });
    expect(l.url).toMatch(/^https:\/\/shop\.example\.com\/cart#wgo-editor=/);
  });

  let expId: string;
  it('creates an experiment with weights, an assignment and a goal', async () => {
    const e = await ok('create_experiment', {
      projectId: pid, name: 'CTA copy', key: 'cta-copy',
      variants: [{ key: 'control', weight: 30 }, { key: 'b', name: 'Pay now', weight: 70, changes: [{ type: 'text', selector: '#cta', value: 'Pay now' }] }],
      assignments: [{ conditions: [{ field: 'header.x-tenant', op: 'eq', value: 'beta' }], variant: 'b' }],
      goals: { primary: goalId },
    });
    expId = e.id;
    expect(e).toMatchObject({ status: 'draft', variants: [{ key: 'control', weight: 30 }, { key: 'b', weight: 70 }], assignments: [{ variant: 'b' }], goals: { primary: goalId, secondary: [] } });
    const bad = await callTool('create_experiment', { projectId: pid, name: 'Bad', key: 'bad', variants: [{ key: 'a', weight: 60 }, { key: 'b', weight: 60 }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/add up to 100/);
    expect((await ok('list_experiments', { projectId: pid })).map((x: { id: string }) => x.id)).toEqual([expId]);
    // flags and experiments stay apart
    expect(await callTool('update_flag', { projectId: pid, flagId: expId, name: 'x' })).toMatchObject({ isError: true });
    expect(await callTool('experiment_results', { projectId: pid, experimentId: flagId })).toMatchObject({ isError: true });
  });

  it('reports results and ships a variant', async () => {
    await ok('update_experiment', { projectId: pid, experimentId: expId, status: 'active' });
    const r = await ok('experiment_results', { projectId: pid, experimentId: expId, mde: 0.2 });
    expect(r).toMatchObject({ status: 'no_data', sampleSize: { mde: 0.2 } });
    expect(r.primary).toMatchObject({ id: goalId, name: 'Checkout' });
    expect(r).toHaveProperty('recordingSessionIds');
    const s = await ok('ship_experiment', { projectId: pid, experimentId: expId, variant: 'b' });
    expect(s).toMatchObject({ status: 'completed', winner: 'b' });
    expect(s.endedAt).toBeTruthy();
  });

  it('only answers for project members', async () => {
    expect(await callTool('list_flags', { projectId: pid }, 'stranger@example.com')).toEqual({ isError: true, text: 'Project not found' });
    expect(await callTool('delete_flag', { projectId: pid, flagId }, 'stranger@example.com')).toEqual({ isError: true, text: 'Project not found' });
    expect(await listFlags(pid)).toHaveLength(2);
  });

  it('deletes them', async () => {
    expect(await ok('delete_flag', { projectId: pid, flagId })).toEqual({ deleted: flagId });
    expect(await ok('delete_experiment', { projectId: pid, experimentId: expId })).toEqual({ deleted: expId });
    expect(await listFlags(pid)).toEqual([]);
  });
});
