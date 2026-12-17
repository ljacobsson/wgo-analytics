import { randomUUID } from 'node:crypto';
import { MAX_DATASETS, type Dataset, type DatasetDetail, type DatasetInput, type DatasetListItem, type ImportResult, type SqlResult } from '../../contract';
import { collectionPaused } from '../budgets';
import { execute, query } from '../db';
import { HttpError } from '../http';
import * as SQL from '../sql';
import { location, type StoredFile } from '../store/files';
import { writtenAt } from '../store/maintain';
import {
  checkDatasetName, deleteKey, detectKeyFields, isRecord, mergeColumns, observe, parseKeyFields, recordKey, type ParsedImport, type Rec,
} from './infer';
import { datasetById, datasetByName, datasetRows, toDataset, type DatasetRow } from './rows';
import { compactDataset, datasetOfKey, datasetsPrefix, removeDatasetFiles, statsOf, writeVersions, type VersionRow } from './store';

/**
 * Datasets: data other systems send (a CRM, an ERP…), as named tables of the project that the SQL editor, SQL
 * dashboard tiles and executive summaries query. See contract.ts (datasets) for what a dataset is and how records
 * are keyed. Records arrive from the webhook (handlers/imports.ts, the project's import key), MCP (import_records) and
 * the dashboard; all three go through importRecords.
 */

const MAX_DESCRIPTION = 500;
const MAX_REJECTED = 20;
/** A dataset's files whose dataset is gone are deleted once the newest is this old (an import may still be writing). */
const ORPHAN_MS = 3600_000;

const describeKey = (keyFields: readonly string[]) => (keyFields.length ? keyFields.join(' + ') : 'their content (no key fields)');
const sameKey = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function cleanDescription(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new HttpError(400, 'description must be text');
  const d = raw.trim();
  if (d.length > MAX_DESCRIPTION) throw new HttpError(400, `description is at most ${MAX_DESCRIPTION} characters`);
  return d || null;
}

async function insertDataset(pid: string, name: string, description: string | null, keyFields: string[], by: string): Promise<{ row: DatasetRow; created: boolean }> {
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM datasets WHERE project_id = $1', [pid]);
  if (n >= MAX_DATASETS) throw new HttpError(400, `A project has at most ${MAX_DATASETS} datasets: delete one you no longer need`);
  const id = randomUUID();
  await query(
    `INSERT INTO datasets (project_id, id, name, description, key_fields, columns, created_by) VALUES ($1, $2, $3, $4, $5::jsonb, '[]'::jsonb, $6)
     ON CONFLICT DO NOTHING`,
    [pid, id, name, description, JSON.stringify(keyFields), by],
  );
  // two first imports at once: both read the one that got in
  const row = await datasetByName(pid, name);
  if (!row) throw new HttpError(503, 'Creating the dataset failed: try again');
  return { row, created: row.id === id };
}

// ---------------------------------------------------------------- reads

/** Every dataset with the size of its files (one listing of the project's dataset files). */
export async function listDatasets(pid: string): Promise<DatasetListItem[]> {
  const [rows, files] = await Promise.all([datasetRows(pid), location().list(datasetsPrefix(pid))]);
  const byId = new Map<string, StoredFile[]>();
  for (const f of files) {
    const id = datasetOfKey(f.key);
    if (id) byId.set(id, [...(byId.get(id) ?? []), f]);
  }
  return rows.map((r) => ({ ...toDataset(r), stats: statsOf(byId.get(r.id) ?? []) }));
}

async function rowOr404(pid: string, id: string): Promise<DatasetRow> {
  const row = await datasetById(pid, id);
  if (!row) throw new HttpError(404, 'Dataset not found');
  return row;
}

export async function getDataset(pid: string, id: string): Promise<DatasetDetail> {
  const row = await rowOr404(pid, id);
  const [files, count, sample] = await Promise.all([
    location().list(datasetsPrefix(pid) + `dataset=${row.id}/`),
    SQL.run(pid, { sql: `SELECT count(*) AS n FROM data.${row.name}` }),
    SQL.run(pid, { sql: `SELECT * FROM data.${row.name} ORDER BY _imported_at DESC, _key LIMIT 20`, limit: 20 }),
  ]);
  return { ...toDataset(row), stats: statsOf(files), rows: Number(count.rows[0]?.[0] ?? 0), sample: sample as SqlResult };
}

// ---------------------------------------------------------------- changes

/** An empty dataset (the dashboard), to send records to later. */
export async function createDataset(pid: string, by: string, body: Partial<DatasetInput>): Promise<Dataset> {
  const name = checkDatasetName(body?.name);
  const keyFields = parseKeyFields(body?.keyFields) ?? [];
  if (await datasetByName(pid, name)) throw new HttpError(409, `There is a dataset called ${name} already`);
  const { row, created } = await insertDataset(pid, name, cleanDescription(body?.description), keyFields, by);
  if (!created) throw new HttpError(409, `There is a dataset called ${name} already`);
  return toDataset(row);
}

export async function updateDataset(pid: string, id: string, body: Partial<DatasetInput>): Promise<Dataset> {
  const row = await rowOr404(pid, id);
  if (body?.keyFields !== undefined && !sameKey(parseKeyFields(body.keyFields) ?? [], row.key_fields)) {
    throw new HttpError(400, 'The key fields can’t change: they decide which records are the same. Create a new dataset instead.');
  }
  const name = body?.name !== undefined ? checkDatasetName(body.name) : row.name;
  const description = body?.description !== undefined ? cleanDescription(body.description) : row.description;
  if (name !== row.name && (await datasetByName(pid, name))) throw new HttpError(409, `There is a dataset called ${name} already`);
  await query('UPDATE datasets SET name = $3, description = $4, updated_at = now() WHERE project_id = $1 AND id = $2', [pid, id, name, description]);
  return toDataset(await rowOr404(pid, id));
}

/** Deletes a dataset and all its records. */
export async function deleteDataset(pid: string, id: string): Promise<void> {
  const row = await rowOr404(pid, id);
  // the row first: the table is gone for every query at once, and files left by a failure are swept later (compactAllDatasets)
  await execute('DELETE FROM datasets WHERE project_id = $1 AND id = $2', [pid, row.id]);
  await removeDatasetFiles(pid, row.id);
}

/** The dataset's columns with the records' fields merged in, saved unless a concurrent import changed them first. */
async function saveColumns(pid: string, row: DatasetRow, records: Rec[], now: string): Promise<string[]> {
  const observed = observe(records);
  let cur = row;
  for (let attempt = 0; attempt < 6; attempt++) {
    const { columns, changed } = mergeColumns(cur.columns ?? [], observed, now);
    if (!changed.length) return [];
    const n = await execute(
      'UPDATE datasets SET columns = $3::jsonb, schema_version = schema_version + 1, updated_at = now() WHERE project_id = $1 AND id = $2 AND schema_version = $4',
      [pid, cur.id, JSON.stringify(columns), cur.schema_version],
    );
    if (n) return changed;
    const fresh = await datasetById(pid, cur.id);
    if (!fresh) throw new HttpError(404, 'The dataset was deleted');
    cur = fresh;
  }
  throw new HttpError(503, 'The dataset’s columns are changing fast: send the request again');
}

export interface ImportTarget {
  /** a dataset's name: created when it doesn't exist and `create` is set */
  name?: string;
  id?: string;
}

/**
 * Stores records in a dataset: each one keyed (a key seen before is replaced, and within one request the last
 * record of a key wins), new fields added to the columns, and `parsed.deletes` written as tombstones.
 * `key`: the key fields for a dataset this request creates (`?key=`); the envelope's `key` wins over it.
 */
export async function importRecords(pid: string, target: ImportTarget, parsed: ParsedImport, by: string, opts: { create?: boolean; key?: string[] | null } = {}): Promise<ImportResult> {
  if (await collectionPaused(pid)) throw new HttpError(503, 'Collection is paused for this project by a cost budget');
  const requested = parsed.key ?? opts.key ?? null;
  let row = target.id ? await datasetById(pid, target.id) : await datasetByName(pid, checkDatasetName(target.name));
  let created = false;
  if (!row) {
    if (target.id || !opts.create) throw new HttpError(404, 'Dataset not found');
    ({ row, created } = await insertDataset(pid, target.name!, null, requested ?? detectKeyFields(parsed.records, target.name!), by));
  }
  if (requested && !created && !sameKey(requested, row.key_fields)) {
    throw new HttpError(400, `${row.name} matches records on ${describeKey(row.key_fields)}, not ${requested.join(' + ')}: leave key out, or send to a new dataset`);
  }

  const keyFields = row.key_fields ?? [];
  const rejected: ImportResult['rejected'] = [];
  let rejectedCount = 0;
  const reject = (index: number, reason: string, del = false) => {
    rejectedCount++;
    if (rejected.length < MAX_REJECTED) rejected.push({ index, reason, ...(del ? { delete: true as const } : {}) });
  };
  // one row per key: the request's last word on it
  const versions = new Map<string, VersionRow>();
  parsed.records.forEach((r, i) => {
    if (!isRecord(r)) return reject(i, 'not a JSON object');
    const k = recordKey(r, keyFields);
    if ('error' in k) return reject(i, k.error);
    versions.delete(k.key);
    versions.set(k.key, { key: k.key, deleted: false, data: r });
  });
  parsed.deletes.forEach((e, i) => {
    const k = deleteKey(e, keyFields);
    if ('error' in k) return reject(i, k.error, true);
    versions.delete(k.key);
    versions.set(k.key, { key: k.key, deleted: true, data: null });
  });
  if (!versions.size) {
    const first = rejected[0];
    throw new HttpError(400, `Nothing to store: every record was rejected${first ? ` (${first.delete ? 'delete' : 'record'} ${first.index}: ${first.reason})` : ''}`);
  }

  const rows = [...versions.values()];
  const kept = rows.filter((v) => !v.deleted).map((v) => v.data!);
  const now = Date.now();
  // columns first: once the records can be read, their columns are there
  const newColumns = kept.length ? await saveColumns(pid, row, kept, new Date(now).toISOString()) : [];
  await writeVersions(pid, row.id, rows, now);
  return {
    dataset: row.name, created, keyFields, received: parsed.records.length + parsed.deletes.length,
    stored: kept.length, deleted: rows.length - kept.length, rejected, rejectedCount, newColumns,
  };
}

// ---------------------------------------------------------------- maintenance

/**
 * Merges the small files of every dataset (store.ts compactDataset) and deletes files whose dataset is gone. Runs in
 * the maintenance job; returns done: false when the deadline came first.
 */
export async function compactAllDatasets(deadline: number, now = Date.now()): Promise<{ done: boolean; merged: number; orphans: number; failed: number }> {
  const out = { done: true, merged: 0, orphans: 0, failed: 0 };
  // every project, not only those with datasets: a project's last dataset may have left files behind
  const projects = await query<{ id: string }>('SELECT id FROM projects');
  for (const { id: pid } of projects) {
    if (Date.now() > deadline) return { ...out, done: false };
    const files = await location().list(datasetsPrefix(pid));
    if (!files.length) continue;
    const known = new Set((await datasetRows(pid)).map((r) => r.id));
    const byId = new Map<string, StoredFile[]>();
    for (const f of files) {
      const id = datasetOfKey(f.key);
      if (id) byId.set(id, [...(byId.get(id) ?? []), f]);
    }
    for (const [id, list] of byId) {
      if (Date.now() > deadline) return { ...out, done: false };
      if (!known.has(id)) {
        const newest = Math.max(...list.map((f) => writtenAt(f.key) ?? now));
        if (now - newest > ORPHAN_MS) {
          await location().remove(list.map((f) => f.key));
          out.orphans += list.length;
        }
        continue;
      }
      if (list.length < 2) continue;
      try {
        out.merged += await compactDataset(pid, id);
      } catch (err) {
        out.failed++;
        console.error(JSON.stringify({ msg: 'dataset merge failed', project: pid, dataset: id, files: list.length, error: String((err as Error)?.message ?? err).slice(0, 500) }));
      }
    }
  }
  return out;
}

export { parseImportBody, parseImportValue, parseKeyFields } from './infer';
