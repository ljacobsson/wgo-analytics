/**
 * Outreach settings end to end against a stand-in for Buffer: connecting with an API key (refused and accepted), the
 * channel list, picking channels and the post mode, switching organizations, a key revoked in Buffer, owner-only
 * changes, disconnecting and deleting the project. Uses its own schema so it can run alongside the other *.pg tests.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/outreach.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BufferChannel, OutreachSetup } from '../src/contract';
import { BufferAuthError, type BufferApi, type BufferChannelRow } from '../src/lib/buffer/api';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'outreach_test';

d('Outreach (PostgreSQL)', async () => {
  if (!BASE) { it.skip('needs DATABASE_URL'); return; }
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  delete process.env.SECRET_PREFIX; // secrets go to install_settings

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const P = await import('../src/lib/projects');
  const api = (await import('../src/handlers/api')).handler;
  const OUT = await import('../src/lib/outreach');
  const { forgetSettings, getSecret } = await import('../src/lib/installSettings');

  const OWNER = 'owner@example.com';
  const MEMBER = 'member@example.com';
  let pid = '';

  // ---- a stand-in for Buffer: one account, two organizations, one valid key at a time
  const ch = (id: string, service: string, extra: Partial<BufferChannelRow> = {}): BufferChannelRow =>
    ({ id, name: id, displayName: null, service, descriptor: null, avatar: null, externalLink: null, isDisconnected: false, isLocked: false, isQueuePaused: false, ...extra });
  const buffer = {
    validKey: 'buf_live_key_1234',
    orgs: [{ id: 'org1', name: 'Acme' }, { id: 'org2', name: 'Acme Labs' }],
    channels: { org1: [ch('li1', 'linkedin'), ch('x1', 'twitter', { isLocked: true })], org2: [ch('bs2', 'bluesky')] } as Record<string, BufferChannelRow[]>,
    calls: [] as string[],
    busy: false, // Buffer refuses channel lists (e.g. the account's request limit)
  };
  OUT.seam.api = (key): BufferApi => ({
    async account() {
      buffer.calls.push('account');
      if (key !== buffer.validKey) throw new BufferAuthError('Buffer didn’t accept the API key.');
      return { id: 'acc1', email: 'social@acme.test', name: 'Acme Social', organizations: buffer.orgs };
    },
    async channels(org) {
      buffer.calls.push(`channels ${org}`);
      if (buffer.busy) throw new Error('Buffer answered 429: too many requests');
      if (key !== buffer.validKey) throw new BufferAuthError('Buffer didn’t accept the API key.');
      return buffer.channels[org] ?? [];
    },
    async createPost() { throw new Error('not used here'); },
    async uploadImage() { return { id: 'asset_1' }; },
  });

  const ev = (method: string, path: string, body?: string, q?: Record<string, string>, email = OWNER) => ({
    rawPath: path, headers: {}, queryStringParameters: q, body, isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
  }) as unknown as APIGatewayProxyEventV2;
  const call = async <T = unknown>(method: string, path: string, body?: object, q?: Record<string, string>, email = OWNER) => {
    const res = (await api(ev(method, path, body && JSON.stringify(body), q, email) as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) as T & { error?: string } };
  };
  const out = (p = '') => `/api/projects/${pid}/outreach${p ? `/${p}` : ''}`;

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    forgetSettings();
    pid = (await P.createProject(OWNER, 'Shop')).id;
    await P.addMember(OWNER, pid, MEMBER);
  });
  afterAll(async () => { await closeDb(); });

  it('starts unconnected, with drafts as the default', async () => {
    const r = await call<OutreachSetup>('GET', out());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ canManage: true, connection: null, settings: { postMode: 'draft', channelIds: [], networks: [] } });
    expect(r.body.keyUrl).toBe('https://publish.buffer.com/settings/api');
    expect((await call('GET', out('channels'))).body).toEqual([]); // no networks chosen to stand in for channels
    expect((await call('GET', out('channels'), undefined, { refresh: '1' })).status).toBe(409);
  });

  it('refuses a key Buffer doesn’t accept, and saves nothing', async () => {
    expect((await call('PUT', out('buffer'), { apiKey: '' })).status).toBe(400);
    expect((await call('PUT', out('buffer'), { apiKey: 'has space in it' })).status).toBe(400);
    const r = await call('PUT', out('buffer'), { apiKey: 'buf_wrong_key_0000' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/didn’t accept that API key/);
    expect(await getSecret(OUT.secretName(pid))).toBeNull();
    expect((await call<OutreachSetup>('GET', out())).body.connection).toBeNull();
  });

  it('members can’t connect or change settings', async () => {
    expect((await call('PUT', out('buffer'), { apiKey: buffer.validKey }, undefined, MEMBER)).status).toBe(403);
    expect((await call('PATCH', out(), { postMode: 'queue' }, undefined, MEMBER)).status).toBe(403);
    expect((await call<OutreachSetup>('GET', out(), undefined, undefined, MEMBER)).body.canManage).toBe(false);
  });

  it('connects with a valid key: the key is a secret, the first organization is picked', async () => {
    const r = await call<OutreachSetup>('PUT', out('buffer'), { apiKey: `  ${buffer.validKey}  ` });
    expect(r.status).toBe(200);
    expect(r.body.connection).toMatchObject({ keyHint: '1234', accountEmail: 'social@acme.test', accountName: 'Acme Social', organizationId: 'org1', connectedBy: OWNER, error: null });
    expect(r.body.connection!.organizations).toEqual(buffer.orgs);
    expect(await getSecret(OUT.secretName(pid))).toBe(buffer.validKey);
    expect(JSON.stringify(r.body)).not.toContain(buffer.validKey);
  });

  it('lists the organization’s channels (members too) and keeps them for an hour, so pages don’t spend Buffer API requests', async () => {
    buffer.calls = [];
    expect((await call<OutreachSetup>('GET', out())).body.connection!.channelsAt).toBeNull();
    const r = await call<BufferChannel[]>('GET', out('channels'), undefined, undefined, MEMBER);
    expect(r.status).toBe(200);
    expect(r.body.map((c) => [c.id, c.service, c.locked, c.selected])).toEqual([['li1', 'linkedin', false, false], ['x1', 'twitter', true, false]]);
    expect(Date.now() - Date.parse((await call<OutreachSetup>('GET', out())).body.connection!.channelsAt!)).toBeLessThan(60_000);
    // stored in the database, so every Lambda reads the same list
    await call('GET', out('channels'));
    await call('GET', out('channels'));
    expect(buffer.calls).toEqual(['channels org1']);
    // after an hour Buffer is asked again
    const age = () => query(`UPDATE buffer_connections SET channels_at = now() - interval '61 minutes' WHERE project_id = $1`, [pid]);
    await age();
    await call('GET', out('channels'));
    expect(buffer.calls).toEqual(['channels org1', 'channels org1']);
    // when Buffer can't answer the hourly check, the stored list is used; a refresh says why
    await age();
    buffer.busy = true;
    const stale = await call<BufferChannel[]>('GET', out('channels'));
    expect(stale.status).toBe(200);
    expect(stale.body.map((c) => c.id)).toEqual(['li1', 'x1']);
    expect((await call('GET', out('channels'), undefined, { refresh: '1' })).status).toBeGreaterThanOrEqual(500);
    buffer.busy = false;
    buffer.calls = [];
    await call('GET', out('channels'), undefined, { refresh: '1' });
    expect(buffer.calls).toEqual(['account', 'channels org1']);
  });

  it('saves channels and the post mode; unknown channels and modes are refused', async () => {
    expect((await call('PATCH', out(), { channelIds: ['nope'] })).status).toBe(400);
    expect((await call('PATCH', out(), { postMode: 'blast' })).status).toBe(400);
    const r = await call<OutreachSetup>('PATCH', out(), { channelIds: ['li1', 'li1'], postMode: 'queue' });
    expect(r.status).toBe(200);
    expect(r.body.settings).toMatchObject({ channelIds: ['li1'], postMode: 'queue', updatedBy: OWNER });
    const chans = (await call<BufferChannel[]>('GET', out('channels'))).body;
    expect(chans.find((c) => c.id === 'li1')!.selected).toBe(true);
  });

  it('another organization has other channels: the choice is cleared', async () => {
    expect((await call('PATCH', out(), { organizationId: 'org9' })).status).toBe(400);
    const r = await call<OutreachSetup>('PATCH', out(), { organizationId: 'org2' });
    expect(r.body.connection!.organizationId).toBe('org2');
    expect(r.body.settings.channelIds).toEqual([]);
    expect((await call<BufferChannel[]>('GET', out('channels'))).body.map((c) => c.id)).toEqual(['bs2']);
    // reconnecting with the same account keeps the organization and the channels
    await call('PATCH', out(), { channelIds: ['bs2'] });
    const again = await call<OutreachSetup>('PUT', out('buffer'), { apiKey: buffer.validKey });
    expect(again.body.connection!.organizationId).toBe('org2');
    expect(again.body.settings.channelIds).toEqual(['bs2']);
  });

  it('a key revoked in Buffer is shown on the connection until a call works again', async () => {
    buffer.validKey = 'buf_live_key_5678';
    const r = await call('GET', out('channels'), undefined, { refresh: '1' });
    expect(r.status).toBe(409);
    expect((await call<OutreachSetup>('GET', out())).body.connection!.error).toMatch(/didn’t accept/);
    const fixed = await call<OutreachSetup>('PUT', out('buffer'), { apiKey: buffer.validKey });
    expect(fixed.body.connection).toMatchObject({ keyHint: '5678', error: null });
  });

  it('disconnecting forgets the key and keeps the settings', async () => {
    const r = await call<OutreachSetup>('DELETE', out('buffer'));
    expect(r.status).toBe(200);
    expect(r.body.connection).toBeNull();
    expect(r.body.settings.postMode).toBe('queue');
    expect(await getSecret(OUT.secretName(pid))).toBeNull();
  });

  it('deleting the project removes the connection, the settings and the key', async () => {
    await call('PUT', out('buffer'), { apiKey: buffer.validKey });
    await P.deleteProject(OWNER, pid);
    expect(await query('SELECT 1 FROM buffer_connections WHERE project_id = $1 UNION ALL SELECT 1 FROM outreach_settings WHERE project_id = $1', [pid])).toEqual([]);
    expect(await getSecret(OUT.secretName(pid))).toBeNull();
  });
});
