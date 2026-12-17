/**
 * Datasets end to end against PostgreSQL (own schema): the import webhook and its key, keying and duplicates,
 * discovered and widened columns, deletes, the tables in the SQL editor, the dashboard API and compaction.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/datasets.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { gzipSync } from 'node:zlib';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatasetDetail, DatasetListItem, ImportResult, SqlResult, SqlSchema } from '../src/contract';

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'datasets_test';

d('datasets (PostgreSQL)', async () => {
  const url = new URL(BASE ?? 'postgres://x');
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();

  const { query, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const { createProject, addMember, getImportKey } = await import('../src/lib/projects');
  const { location } = await import('../src/lib/store/files');
  const DS = await import('../src/lib/datasets');
  const { datasetPrefix } = await import('../src/lib/datasets/store');
  const SQL = await import('../src/lib/sql');
  const imports = (await import('../src/handlers/imports')).handler;
  const api = (await import('../src/handlers/api')).handler;

  const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
  let pid = '', other = '', key = '', otherKey = '';

  type Res = APIGatewayProxyStructuredResultV2;
  const send = async <T = ImportResult>(dataset: string, body: unknown, opts: { key?: string; query?: Record<string, string>; headers?: Record<string, string>; raw?: string | Buffer } = {}) => {
    const raw = opts.raw ?? (typeof body === 'string' ? body : JSON.stringify(body));
    const buf = typeof raw === 'string' ? Buffer.from(raw) : raw;
    const r = (await imports({
      rawPath: `/import/v1/${dataset}`, queryStringParameters: opts.query,
      headers: { 'x-wgo-import-key': opts.key ?? key, ...opts.headers },
      body: buf.toString('base64'), isBase64Encoded: true, requestContext: { http: { method: 'POST' } },
    } as unknown as APIGatewayProxyEventV2)) as Res;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) as T & { error?: string } };
  };
  const call = async <T = any>(method: string, path: string, opts: { body?: unknown; email?: string } = {}) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = (await api({
      rawPath: path, headers: {}, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), isBase64Encoded: false,
      requestContext: { http: { method }, authorizer: { jwt: { claims: { email: opts.email ?? OWNER } } } },
    } as never)) as Res;
    return { status: r.statusCode!, body: JSON.parse(r.body as string) as T };
  };
  const sql = async (q: string, p = pid) => {
    const r: SqlResult = await SQL.run(p, { sql: q });
    return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c.name, row[i]])));
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const s of SCHEMA_STATEMENTS) await query(s.replace(' ASYNC ', ' '));
    pid = (await createProject(OWNER, 'Shop')).id;
    other = (await createProject(OWNER, 'Other')).id;
    await addMember(OWNER, pid, MEMBER);
    key = (await getImportKey(OWNER, pid)).importKey;
    otherKey = (await getImportKey(OWNER, other)).importKey;
  });
  afterAll(async () => { await closeDb(); });

  it('needs the project’s import key, which only owners see', async () => {
    expect((await send('contacts', { id: 1 }, { key: 'ik_nope' })).status).toBe(401);
    expect(key).toMatch(/^ik_[A-Za-z0-9]{32}$/);
    expect((await call('GET', `/api/projects/${pid}/import-key`, { email: MEMBER })).status).toBe(403);
    expect((await call('GET', `/api/projects/${pid}/import-key`)).body).toEqual({ importKey: key });
  });

  it('creates a dataset with its first request, detects the key and discovers columns', async () => {
    const r = await send('contacts', [
      { id: 'c1', name: 'Ada', company: { name: 'Acme', size: '120' }, created_at: '2026-12-01T09:00:00Z', score: 10, tags: ['vip'] },
      { id: 'c2', name: 'Bob', company: { name: 'Beta', size: '8' }, created_at: '2026-12-02T09:00:00+01:00', score: 7 },
    ]);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dataset: 'contacts', created: true, keyFields: ['id'], received: 2, stored: 2, deleted: 0, rejectedCount: 0 });
    expect(r.body.newColumns).toEqual(['id', 'name', 'company_name', 'company_size', 'created_at', 'score', 'tags']);
    const rows = await sql('SELECT id, name, company_name, company_size, created_at, score, tags FROM contacts ORDER BY id');
    expect(rows).toEqual([
      { id: 'c1', name: 'Ada', company_name: 'Acme', company_size: 120, created_at: '2026-12-01 09:00:00', score: 10, tags: ['vip'] },
      { id: 'c2', name: 'Bob', company_name: 'Beta', company_size: 8, created_at: '2026-12-02 08:00:00', score: 7, tags: null },
    ]);
  });

  it('never duplicates: a key sent again replaces the record, also within one request', async () => {
    // the same export again, plus an update of c1 and a new record sent twice in one request
    const r = await send('contacts', [
      { id: 'c1', name: 'Ada Lovelace', company: { name: 'Acme', size: '120' }, created_at: '2026-12-01T09:00:00Z', score: 10.5 },
      { id: 'c2', name: 'Bob', company: { name: 'Beta', size: '8' }, created_at: '2026-12-02T09:00:00+01:00', score: 7 },
      { id: 'c3', name: 'first version' },
      { id: 'c3', name: 'Cy' },
    ]);
    expect(r.body).toMatchObject({ created: false, received: 4, stored: 3 });
    expect(r.body.newColumns).toEqual(['score']); // widened to DOUBLE
    expect(await sql('SELECT id, name, score FROM contacts ORDER BY id')).toEqual([
      { id: 'c1', name: 'Ada Lovelace', score: 10.5 }, { id: 'c2', name: 'Bob', score: 7 }, { id: 'c3', name: 'Cy', score: null },
    ]);
    expect(await sql('SELECT count(*) AS n, count(DISTINCT _key) AS keys FROM contacts')).toEqual([{ n: 3, keys: 3 }]);
  });

  it('rejects records without their key one by one, and a request with nothing left', async () => {
    const r = await send('contacts', { records: [{ id: 'c4', name: 'Di' }, { name: 'no id' }, 'text'] });
    expect(r.body).toMatchObject({ stored: 1, rejectedCount: 2 });
    expect(r.body.rejected).toEqual([{ index: 1, reason: expect.stringMatching(/no id/) }, { index: 2, reason: 'not a JSON object' }]);
    const bad = await send('contacts', [{ name: 'no id' }]);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/every record was rejected.*no id/);
    // a different key than the dataset's
    expect((await send('contacts', { id: 'x' }, { query: { key: 'email' } })).body.error).toMatch(/matches records on id, not email/);
  });

  it('deletes records by key', async () => {
    const r = await send('contacts', { delete: ['c4', { id: 'c3' }, 'never-existed'] });
    expect(r.body).toMatchObject({ stored: 0, deleted: 3 });
    expect((await sql('SELECT id FROM contacts ORDER BY id')).map((x) => x.id)).toEqual(['c1', 'c2']);
    // sending it again brings it back
    await send('contacts', { id: 'c3', name: 'Cy again' });
    expect((await sql('SELECT id FROM contacts ORDER BY id')).map((x) => x.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('keys by content when there is no key field: identical records are kept once', async () => {
    const line = { sku: 'A-1', qty: 2, at: '2026-12-10' };
    const r = await send('order_lines', `${JSON.stringify(line)}\n${JSON.stringify({ sku: 'B-2', qty: 1, at: '2026-12-11' })}\n`, { headers: { 'content-type': 'application/x-ndjson' } });
    expect(r.body).toMatchObject({ created: true, keyFields: [], stored: 2 });
    await send('order_lines', [{ qty: 2, at: '2026-12-10', sku: 'A-1' }]); // the same record, fields in another order
    // "at" is an SQL keyword: the column keeps the field's name, quoted
    expect(await sql('SELECT sku, qty, "at" FROM order_lines ORDER BY sku')).toEqual([
      { sku: 'A-1', qty: 2, at: '2026-12-10' }, { sku: 'B-2', qty: 1, at: '2026-12-11' },
    ]);
    // the DATE column compares with the range macros
    expect((await sql(`SELECT typeof("at") AS t, typeof(range_start()) AS r FROM order_lines LIMIT 1`))[0]).toEqual({ t: 'DATE', r: 'TIMESTAMP' });
  });

  it('takes the key from ?key= on create, composite and nested', async () => {
    const r = await send('invoice_lines', [
      { invoice: { no: 'I-1' }, line: 1, amount: '100.00' }, { invoice: { no: 'I-1' }, line: 2, amount: '50' },
    ], { query: { key: 'invoice.no,line' } });
    expect(r.body).toMatchObject({ keyFields: ['invoice.no', 'line'], stored: 2 });
    await send('invoice_lines', { invoice: { no: 'I-1' }, line: 2, amount: '55.5' });
    expect(await sql('SELECT invoice_no, line, amount, _key FROM invoice_lines ORDER BY line')).toEqual([
      { invoice_no: 'I-1', line: 1, amount: 100, _key: '["I-1","1"]' }, { invoice_no: 'I-1', line: 2, amount: 55.5, _key: '["I-1","2"]' },
    ]);
  });

  it('accepts gzip, Authorization: Bearer and ?token=', async () => {
    const gz = gzipSync(Buffer.from(JSON.stringify([{ id: 't1' }])));
    expect((await send('tickets', null, { raw: gz })).body).toMatchObject({ stored: 1 });
    expect((await send('tickets', { id: 't2' }, { key: '', headers: { authorization: `Bearer ${key}` } })).body).toMatchObject({ stored: 1 });
    expect((await send('tickets', { id: 't3' }, { key: '', query: { token: key } })).body).toMatchObject({ stored: 1 });
    expect((await send('Bad-Name', { id: 1 })).body.error).toMatch(/lowercase/);
  });

  it('keeps projects apart', async () => {
    await send('contacts', { id: 'secret', name: 'Other project' }, { key: otherKey });
    expect((await sql('SELECT id FROM contacts ORDER BY id')).map((x) => x.id)).toEqual(['c1', 'c2', 'c3']);
    expect((await sql('SELECT id FROM contacts', other)).map((x) => x.id)).toEqual(['secret']);
    await expect(sql('SELECT * FROM order_lines', other)).rejects.toThrow(/order_lines/);
  });

  it('shows datasets in the SQL editor’s schema and as data.<name>', async () => {
    const s: SqlSchema = (await call('GET', `/api/projects/${pid}/sql/schema`)).body;
    const t = s.tables.find((x) => x.name === 'contacts')!;
    expect(t).toMatchObject({ kind: 'dataset', timeColumn: '' });
    expect(t.columns.map((c) => c.name)).toEqual(['_key', '_imported_at', 'id', 'name', 'company_name', 'company_size', 'created_at', 'score', 'tags', '_record']);
    expect(t.columns.find((c) => c.name === 'company_size')).toMatchObject({ type: 'BIGINT', description: 'From company.size' });
    expect(s.tables.find((x) => x.name === 'events')).toMatchObject({ kind: 'raw' });
    expect(await sql(`SELECT _record->>'name' AS n FROM data.contacts WHERE id = 'c1'`)).toEqual([{ n: 'Ada Lovelace' }]);
    // joins with raw tables work like any table
    expect(await sql(`SELECT count(*) AS n FROM contacts c LEFT JOIN events e ON e.user_id = c.id`)).toEqual([{ n: 3 }]);
  });

  it('lists, shows, renames and (owners only) deletes datasets in the dashboard API', async () => {
    const list: DatasetListItem[] = (await call('GET', `/api/projects/${pid}/datasets`, { email: MEMBER })).body;
    expect(list.map((x) => x.name)).toEqual(['contacts', 'invoice_lines', 'order_lines', 'tickets']);
    const contacts = list.find((x) => x.name === 'contacts')!;
    expect(contacts.stats.files).toBeGreaterThanOrEqual(5);
    expect(contacts.stats.lastImportAt).not.toBeNull();
    const detail: DatasetDetail = (await call('GET', `/api/projects/${pid}/datasets/${contacts.id}`)).body;
    expect(detail.rows).toBe(3);
    expect(detail.sample.rows).toHaveLength(3);

    const records = await call<ImportResult>('POST', `/api/projects/${pid}/datasets/${contacts.id}/records`, { email: MEMBER, body: [{ id: 'c5', name: 'From the dashboard' }] });
    expect(records.body).toMatchObject({ stored: 1 });

    const created = await call('POST', `/api/projects/${pid}/datasets`, { email: MEMBER, body: { name: 'deals', keyFields: ['deal_id'], description: 'HubSpot deals' } });
    expect(created.body).toMatchObject({ name: 'deals', keyFields: ['deal_id'], columns: [] });
    expect((await call('POST', `/api/projects/${pid}/datasets`, { body: { name: 'deals' } })).status).toBe(409);
    expect(await sql('SELECT count(*) AS n FROM deals')).toEqual([{ n: 0 }]); // empty, but a table already
    expect((await send('deals', { id: 1 })).body.error).toMatch(/no deal_id/);

    const renamed = await call('PATCH', `/api/projects/${pid}/datasets/${created.body.id}`, { email: MEMBER, body: { name: 'hubspot_deals' } });
    expect(renamed.body.name).toBe('hubspot_deals');
    expect((await call('PATCH', `/api/projects/${pid}/datasets/${created.body.id}`, { body: { keyFields: ['x'] } })).status).toBe(400);

    expect((await call('DELETE', `/api/projects/${pid}/datasets/${contacts.id}`, { email: MEMBER })).status).toBe(403);
    expect((await call('DELETE', `/api/projects/${pid}/datasets/${contacts.id}`)).status).toBe(200);
    expect(await location().list(datasetPrefix(pid, contacts.id))).toEqual([]);
    await expect(sql('SELECT * FROM contacts')).rejects.toThrow();
  });

  it('merges small files, keeping each record’s latest version and dropping tombstones', async () => {
    const [ds] = await query<{ id: string }>(`SELECT id FROM datasets WHERE project_id = $1 AND name = 'tickets'`, [pid]);
    await send('tickets', [{ id: 't1', status: 'open' }, { id: 't4', status: 'open' }]);
    await send('tickets', [{ id: 't1', status: 'closed' }]);
    await send('tickets', { delete: ['t2'] });
    const before = await sql('SELECT id, status FROM tickets ORDER BY id');
    expect((await location().list(datasetPrefix(pid, ds.id))).length).toBe(6);

    const res = await DS.compactAllDatasets(Date.now() + 60_000);
    expect(res.failed).toBe(0);
    const files = await location().list(datasetPrefix(pid, ds.id));
    expect(files).toHaveLength(1);
    expect(files[0].key).toMatch(/\/c\d{13}-[0-9a-f]+\.parquet$/);
    expect(await sql('SELECT id, status FROM tickets ORDER BY id')).toEqual(before);
    expect(before).toEqual([{ id: 't1', status: 'closed' }, { id: 't3', status: null }, { id: 't4', status: 'open' }]);
    expect(await sql('SELECT count(*) AS n FROM read_parquet(\'x\')').catch((e: Error) => e.message)).toMatch(/disabled|not allowed|Permission/i);
    // a merged file holds one row per live key: no versions or tombstones left
    const { duckQuery } = await import('../src/lib/store/duck');
    expect(await duckQuery(`SELECT count(*)::int AS n, sum(_deleted)::int AS dead FROM read_parquet('${location().url(files[0].key)}')`)).toEqual([{ n: 3, dead: 0 }]);
  });

  it('puts custom numbers and charts over a dataset on an executive summary', async () => {
    const { buildReport } = await import('../src/lib/summaries/build');
    const { sanitizeConfig } = await import('../src/lib/summaries');
    const now = Date.parse('2026-12-17T12:00:00Z');
    const day = (d: number) => new Date(now - d * 86_400_000).toISOString();
    // last_7d covers 10-16 Dec, the previous period 3-9 Dec
    await send('won_deals', [
      { id: 'd1', amount: '1000', stage: 'Enterprise', closed_at: day(2) },
      { id: 'd2', amount: '500', stage: 'SMB', closed_at: day(3) },
      { id: 'd3', amount: '250', stage: 'SMB', closed_at: day(3) },
      { id: 'd4', amount: '400', stage: 'SMB', closed_at: day(9) },
    ]);
    const where = 'WHERE closed_at >= range_start() AND closed_at < range_end()';
    const config = sanitizeConfig({
      range: 'last_7d', tz: 'UTC',
      sections: [{
        id: 'custom', title: 'Sales', metrics: [], charts: [], items: [
          { id: 'won', title: 'Won revenue', viz: 'number', unit: 'money', currency: 'EUR', sql: { query: `SELECT sum(amount) AS revenue FROM won_deals ${where}` } },
          { id: 'daily', title: 'Revenue per day', viz: 'line', unit: 'money', currency: 'EUR', sql: { query: `SELECT date_trunc('day', closed_at) AS day, sum(amount) AS revenue FROM won_deals ${where} GROUP BY 1 ORDER BY 1` } },
          { id: 'segments', title: 'Revenue per segment', viz: 'bars', sql: { query: `SELECT stage, sum(amount) AS revenue FROM won_deals ${where} GROUP BY 1` } },
          { id: 'broken', title: 'Broken', viz: 'number', sql: { query: 'SELECT nope FROM won_deals' } },
        ],
      }],
    });
    const report = await buildReport(pid, config, now);
    const sec = report.sections[0];
    expect(sec).toMatchObject({ id: 'custom', title: 'Sales', status: 'ok' });
    expect(sec.note).toMatch(/Couldn’t compute Broken: .*nope/);
    expect(sec.kpis).toEqual([expect.objectContaining({ id: 'won', label: 'Won revenue', unit: 'money', currency: 'EUR', value: 1750, previous: 400, trend: 'up', verdict: 'good' })]);
    const [line, bars] = sec.charts as [import('../src/contract').SummaryLineChart, import('../src/contract').SummaryBarChart];
    expect(line).toMatchObject({ kind: 'line', t: [day(3).slice(0, 10) + 'T00:00:00.000Z', day(2).slice(0, 10) + 'T00:00:00.000Z'] });
    expect(line.series).toEqual([
      { label: 'This period', values: [750, 1000] },
      // 8 Dec is as far into the previous period (from 3 Dec) as 15 Dec is into this one (from 10 Dec)
      { label: 'Previous period', values: [null, 400], previous: true },
    ]);
    expect(bars.rows).toEqual([
      { label: 'Enterprise', value: 1000, previous: 0, change: null },
      { label: 'SMB', value: 750, previous: 400, change: 0.875 },
    ]);
    expect(report.highlights.some((h) => h.section === 'custom' && /Won revenue/.test(h.text))).toBe(true);
    expect(() => sanitizeConfig({ range: 'last_7d', tz: 'UTC', sections: [{ id: 'custom', metrics: [], charts: [], items: [] }] })).toThrow(/at least one/);
  });

  it('removes the files of a dataset that is gone', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const { writeVersions } = await import('../src/lib/datasets/store');
    await writeVersions(pid, id, [{ key: 'k', deleted: false, data: { a: 1 } }], Date.now() - 2 * 3600_000);
    const res = await DS.compactAllDatasets(Date.now() + 60_000);
    expect(res.orphans).toBe(1);
    expect(await location().list(datasetPrefix(pid, id))).toEqual([]);
  });
});
