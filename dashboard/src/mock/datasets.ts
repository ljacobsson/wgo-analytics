/**
 * Datasets in mock mode: two seeded CRM tables and whatever the page creates or imports, kept in the mock db. Records
 * are keyed like the backend's (lib/datasets/infer.ts, simplified): a key sent again replaces the record. Columns are
 * discovered from top-level fields and one level of nesting.
 */
import type { Dataset, DatasetColumn, DatasetColumnType, DatasetDetail, DatasetListItem, ImportResult, SqlResult } from '../api/contract';
import { DATASET_NAME_RE, MAX_DATASETS } from '../api/contract';
import { pick, rnd } from './rng';

export class DatasetMockError extends Error { constructor(public status: number, m: string) { super(m); } }

export interface MockDataset extends Dataset {
  records: Array<{ key: string; at: string; data: Record<string, unknown> }>;
  files: number;
}

const DAY = 86_400_000;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function typeOf(v: unknown): DatasetColumnType | null {
  if (v == null || v === '') return null;
  if (typeof v === 'boolean') return 'BOOLEAN';
  if (typeof v === 'number') return Number.isInteger(v) ? 'BIGINT' : 'DOUBLE';
  if (typeof v === 'string') {
    if (/^-?(0|[1-9]\d{0,14})$/.test(v)) return 'BIGINT';
    if (/^-?(0|[1-9]\d*)\.\d+$/.test(v)) return 'DOUBLE';
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return 'DATE';
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v)) return 'TIMESTAMP';
    return 'VARCHAR';
  }
  return 'JSON';
}
function widen(a: DatasetColumnType, b: DatasetColumnType | null): DatasetColumnType {
  if (!b || a === b) return a;
  const s = new Set([a, b]);
  if (s.has('BIGINT') && s.has('DOUBLE')) return 'DOUBLE';
  if (s.has('DATE') && s.has('TIMESTAMP')) return 'TIMESTAMP';
  return s.has('JSON') ? 'JSON' : 'VARCHAR';
}

/** Adds and widens columns; returns the names that changed. */
function discover(d: MockDataset, recs: Array<Record<string, unknown>>, now: string): string[] {
  const changed = new Set<string>();
  const visit = (path: string[], v: unknown) => {
    if (isRecord(v) && Object.keys(v).length && path.length < 2) { for (const [k, x] of Object.entries(v)) visit([...path, k], x); return; }
    const t = typeOf(v);
    if (!t) return;
    const cur = d.columns.find((c) => c.path.join('.') === path.join('.'));
    if (cur) { const w = widen(cur.type, t); if (w !== cur.type) { cur.type = w; changed.add(cur.name); } return; }
    const name = path.join('_').replace(/[^A-Za-z0-9_]+/g, '_');
    d.columns.push({ name, path, type: t, firstSeen: now });
    changed.add(name);
  };
  for (const r of recs) for (const [k, v] of Object.entries(r)) visit([k], v);
  return [...changed];
}

const valueAt = (r: Record<string, unknown>, field: string) => field.split('.').reduce<unknown>((o, k) => (isRecord(o) ? o[k] : undefined), r);
function keyOf(r: Record<string, unknown>, fields: string[]): string | null {
  if (!fields.length) return JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]));
  const parts = fields.map((f) => valueAt(r, f)).map((v) => (typeof v === 'string' && v.trim() ? v : typeof v === 'number' ? String(v) : null));
  if (parts.some((p) => p === null)) return null;
  return parts.length === 1 ? parts[0]! : JSON.stringify(parts);
}

// ---------------------------------------------------------------- seed

function seed(now: number): MockDataset[] {
  const at = new Date(now - 21 * DAY).toISOString();
  const owners = ['Maja Lind', 'Oskar Berg', 'Priya Shah', 'Tom Ek'];
  const companies = ['Northwind', 'Contoso', 'Fabrikam', 'Tailspin', 'Woodgrove', 'Litware', 'Adventure Works', 'Proseware', 'Lucerne', 'Wingtip'];
  const stages = ['qualified', 'proposal', 'negotiation', 'closed_won', 'closed_lost'];
  const deals = Array.from({ length: 60 }, (_, i) => {
    const closed = now - Math.floor(rnd(7, i) * 60) * DAY - Math.floor(rnd(8, i) * 20) * 3600_000;
    return {
      id: `deal_${1000 + i}`, name: `${pick(companies, 3, i)} ${pick(['renewal', 'expansion', 'pilot', 'new seats'], 4, i)}`,
      stage: pick(stages, 5, i), amount: String(Math.round(2 + rnd(6, i) * 48) * 500), owner: pick(owners, 9, i),
      company: { name: pick(companies, 3, i), segment: pick(['Enterprise', 'Mid-market', 'SMB'], 10, i) }, closed_at: new Date(closed).toISOString(),
    };
  });
  const contacts = Array.from({ length: 120 }, (_, i) => {
    const first = pick(['Ada', 'Bo', 'Cleo', 'Dan', 'Eva', 'Finn', 'Gus', 'Hana', 'Ivo', 'Jo'], 11, i), co = pick(companies, 12, i);
    return {
      id: 5000 + i, email: `${first.toLowerCase()}.${i}@${co.toLowerCase().replace(/\s+/g, '')}.example`, first_name: first, company: co,
      lifecycle_stage: pick(['lead', 'mql', 'sql', 'customer'], 13, i), created_at: new Date(now - Math.floor(rnd(14, i) * 90) * DAY).toISOString(),
    };
  });
  const make = (name: string, description: string, keyFields: string[], recs: Array<Record<string, unknown>>, files: number): MockDataset => {
    const d: MockDataset = { id: crypto.randomUUID(), name, description, keyFields, columns: [], createdBy: 'import key', createdAt: at, updatedAt: at, records: [], files };
    discover(d, recs, at);
    d.records = recs.map((r, i) => ({ key: keyOf(r, keyFields)!, at: new Date(now - (recs.length - i) * 600_000).toISOString(), data: r }));
    return d;
  };
  return [
    make('crm_deals', 'Deals from the CRM, sent by its webhook on every change.', ['id'], deals, 14),
    make('crm_contacts', 'Contacts from the CRM, a nightly export.', ['id'], contacts, 3),
  ];
}

// ---------------------------------------------------------------- reads

const stats = (d: MockDataset) => ({ files: d.files, bytes: d.files * 18_000 + JSON.stringify(d.records).length, lastImportAt: d.records.at(-1)?.at ?? null });
const plain = ({ records: _r, files: _f, ...d }: MockDataset): Dataset => d;

function cell(c: DatasetColumn, r: Record<string, unknown>): unknown {
  const v = valueAt(r, c.path.join('.'));
  if (v == null) return null;
  if (c.type === 'BIGINT' || c.type === 'DOUBLE') return Number.isFinite(Number(v)) ? Number(v) : null;
  if (c.type === 'TIMESTAMP') { const t = Date.parse(String(v)); return Number.isNaN(t) ? null : new Date(t).toISOString().replace('T', ' ').replace('Z', ''); }
  return v;
}

/** A dataset as an SQL result: _key, _imported_at, the columns, _record (newest first). */
export function datasetRows(d: MockDataset, limit = 1000): SqlResult {
  const cols = [{ name: '_key', type: 'VARCHAR' }, { name: '_imported_at', type: 'TIMESTAMP' }, ...d.columns.map((c) => ({ name: c.name, type: c.type })), { name: '_record', type: 'JSON' }];
  const recs = [...d.records].reverse().slice(0, limit);
  return {
    columns: cols,
    rows: recs.map((r) => [r.key, r.at.replace('T', ' ').replace('Z', ''), ...d.columns.map((c) => cell(c, r.data)), r.data]),
    truncated: d.records.length > limit, elapsedMs: 4, scanned: { files: d.files, bytes: stats(d).bytes },
  };
}

// ---------------------------------------------------------------- API

const nameProblem = (name: unknown, list: MockDataset[], self?: string) => {
  if (typeof name !== 'string' || !DATASET_NAME_RE.test(name)) return 'A dataset name is 1-63 characters: lowercase letters, digits and _, starting with a letter (e.g. crm_contacts)';
  if (['events', 'logs', 'spans', 'select', 'from', 'order', 'group', 'table', 'identities', 'data'].includes(name)) return `"${name}" is taken: pick another name`;
  if (list.some((d) => d.name === name && d.id !== self)) return `There is a dataset called ${name} already`;
  return null;
};

export function importInto(d: MockDataset, body: unknown, now = Date.now()): ImportResult {
  const env = isRecord(body) && Object.keys(body).every((k) => ['records', 'delete', 'key'].includes(k)) && (Array.isArray(body.records) || Array.isArray(body.delete));
  const records: unknown[] = Array.isArray(body) ? body : env ? ((body as { records?: unknown[] }).records ?? []) : [body];
  const deletes: unknown[] = env ? ((body as { delete?: unknown[] }).delete ?? []) : [];
  const rejected: ImportResult['rejected'] = [];
  const at = new Date(now).toISOString();
  const kept: Array<Record<string, unknown>> = [];
  const latest = new Map<string, Record<string, unknown> | null>();
  records.forEach((r, i) => {
    if (!isRecord(r)) { rejected.push({ index: i, reason: 'not a JSON object' }); return; }
    const k = keyOf(r, d.keyFields);
    if (k === null) { rejected.push({ index: i, reason: `no ${d.keyFields.join(', ')} (the key is ${d.keyFields.join(', ')})` }); return; }
    latest.delete(k); latest.set(k, r);
  });
  deletes.forEach((e, i) => {
    const k = isRecord(e) ? keyOf(e, d.keyFields) : typeof e === 'string' || typeof e === 'number' ? String(e) : null;
    if (k === null) { rejected.push({ index: i, delete: true, reason: 'not a key' }); return; }
    latest.delete(k); latest.set(k, null);
  });
  if (!latest.size) throw new DatasetMockError(400, `Nothing to store: every record was rejected${rejected[0] ? ` (record ${rejected[0].index}: ${rejected[0].reason})` : ''}`);
  for (const [k, r] of latest) {
    d.records = d.records.filter((x) => x.key !== k);
    if (r) { d.records.push({ key: k, at, data: r }); kept.push(r); }
  }
  const newColumns = discover(d, kept, at);
  if (newColumns.length) d.updatedAt = at;
  d.files++;
  return { dataset: d.name, created: false, keyFields: d.keyFields, received: records.length + deletes.length, stored: kept.length, deleted: latest.size - kept.length, rejected: rejected.slice(0, 20), rejectedCount: rejected.length, newColumns };
}

/** /api/projects/{pid}/datasets[/{id}[/records]]; `list` is the project's datasets (changed in place). */
export function datasetsApi(store: { list?: MockDataset[] }, method: string, parts: string[], body: unknown, email: string, owner: boolean): { result: unknown; changed: boolean } {
  const list = (store.list ??= seed(Date.now()));
  const [id, action] = parts;
  const input = (body ?? {}) as { name?: unknown; description?: unknown; keyFields?: unknown };
  if (!id && method === 'GET') return { result: [...list].sort((a, b) => a.name.localeCompare(b.name)).map((d): DatasetListItem => ({ ...plain(d), stats: stats(d) })), changed: false };
  if (!id && method === 'POST') {
    const problem = nameProblem(input.name, list);
    if (problem) throw new DatasetMockError(problem.startsWith('There is') ? 409 : 400, problem);
    if (list.length >= MAX_DATASETS) throw new DatasetMockError(400, `A project has at most ${MAX_DATASETS} datasets`);
    const keyFields = typeof input.keyFields === 'string' ? input.keyFields.split(',').map((x) => x.trim()).filter(Boolean) : Array.isArray(input.keyFields) ? (input.keyFields as string[]) : [];
    const now = new Date().toISOString();
    const d: MockDataset = { id: crypto.randomUUID(), name: input.name as string, description: typeof input.description === 'string' && input.description.trim() ? input.description.trim() : null, keyFields, columns: [], createdBy: email, createdAt: now, updatedAt: now, records: [], files: 0 };
    list.push(d);
    return { result: plain(d), changed: true };
  }
  const d = list.find((x) => x.id === id);
  if (!d) throw new DatasetMockError(404, 'Dataset not found');
  if (!action && method === 'GET') {
    const sample = datasetRows(d, 20);
    return { result: { ...plain(d), stats: stats(d), rows: d.records.length, sample } satisfies DatasetDetail, changed: false };
  }
  if (!action && method === 'PATCH') {
    if (input.name !== undefined) {
      const problem = nameProblem(input.name, list, d.id);
      if (problem) throw new DatasetMockError(problem.startsWith('There is') ? 409 : 400, problem);
      d.name = input.name as string;
    }
    if (input.description !== undefined) d.description = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : null;
    d.updatedAt = new Date().toISOString();
    return { result: plain(d), changed: true };
  }
  if (!action && method === 'DELETE') {
    if (!owner) throw new DatasetMockError(403, 'Only project owners can delete a dataset');
    store.list = list.filter((x) => x.id !== d.id);
    return { result: { ok: true }, changed: true };
  }
  if (action === 'records' && method === 'POST') return { result: importInto(d, body), changed: true };
  throw new DatasetMockError(405, 'Method not allowed');
}

export const seedDatasets = seed;
