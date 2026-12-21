import { randomBytes } from 'node:crypto';
import { parquetWriteBuffer } from 'hyparquet-writer';
import type { DatasetColumn } from '../../contract';
import { duckQuery } from '../store/duck';
import { location, type StoredFile } from '../store/files';
import { mergeBatches, SMALL_FILE, writtenAt } from '../store/maintain';
import { wellFormed } from '../store/write';

/**
 * Where a dataset's records live: Parquet files in the data bucket, one directory per dataset,
 *   datasets/project_id={pid}/dataset={id}/{ms}-{hex}.parquet
 * Every import writes a new file of its records. A file row is one version of one record:
 *   _key        the record's key (lib/datasets/infer.ts recordKey)
 *   _version    orders the versions of a key: the import's time in ms × 100,000 plus the record's position
 *   _imported_at when that version arrived
 *   _deleted    1: a tombstone (the record was deleted), 0: the record
 *   data        the record (JSON)
 * Readers keep each key's latest version and drop tombstones (relationSql), so a key sent again replaces the record
 * wherever its older versions are. The maintenance job merges small files (compactDatasets), keeping only latest
 * versions; it drops tombstones too when it merges all of a dataset's files.
 */

const VERSION_STEP = 100_000;

export const datasetsPrefix = (pid: string) => `datasets/project_id=${pid}/`;
export const datasetPrefix = (pid: string, id: string) => `${datasetsPrefix(pid)}dataset=${id}/`;
/** The dataset id of a file key under datasetsPrefix, or null. */
export const datasetOfKey = (key: string): string | null => /\/dataset=([0-9a-f-]{36})\/[^/]+\.parquet$/.exec(key)?.[1] ?? null;

export interface VersionRow {
  key: string;
  deleted: boolean;
  data: Record<string, unknown> | null;
}

const fileName = (ms: number, merged = false) => `${merged ? 'c' : ''}${ms}-${randomBytes(5).toString('hex')}.parquet`;

/** Writes one import's rows as a new file; returns its key. */
export async function writeVersions(pid: string, id: string, rows: readonly VersionRow[], now = Date.now()): Promise<string | null> {
  if (!rows.length) return null;
  const at = new Date(now);
  const buf = parquetWriteBuffer({
    columnData: [
      { name: '_key', type: 'STRING', data: rows.map((r) => r.key) },
      { name: '_version', type: 'INT64', data: rows.map((_, i) => BigInt(now) * BigInt(VERSION_STEP) + BigInt(i)) },
      { name: '_imported_at', type: 'TIMESTAMP', data: rows.map(() => at) },
      { name: '_deleted', type: 'INT32', data: rows.map((r) => (r.deleted ? 1 : 0)) },
      { name: 'data', type: 'JSON', data: rows.map((r) => wellFormed(r.data)) },
    ],
    codec: 'SNAPPY',
    rowGroupSize: 100_000,
    createdBy: 'wgo',
  });
  const key = datasetPrefix(pid, id) + fileName(now);
  await location().put(key, new Uint8Array(buf));
  return key;
}

export const listDatasetFiles = (pid: string, id: string) => location().list(datasetPrefix(pid, id));

export async function removeDatasetFiles(pid: string, id: string): Promise<number> {
  const files = await listDatasetFiles(pid, id);
  if (files.length) await location().remove(files.map((f) => f.key));
  return files.length;
}

export function statsOf(files: readonly StoredFile[]) {
  const times = files.map((f) => writtenAt(f.key)).filter((t): t is number => t != null);
  return {
    files: files.length,
    bytes: files.reduce((n, f) => n + f.size, 0),
    lastImportAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
  };
}

// ---------------------------------------------------------------- reading

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;
export const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** JSON pointer of a field path (RFC 6901), which DuckDB's json functions take. */
export const pointer = (path: readonly string[]) => '/' + path.map((p) => p.replace(/~/g, '~0').replace(/\//g, '~1')).join('/');

/** The SQL of one column, read from a record (`data`). Values that don't fit the type read as NULL. */
export function columnSql(c: Pick<DatasetColumn, 'path' | 'type'>): string {
  const ptr = sqlString(pointer(c.path));
  switch (c.type) {
    case 'VARCHAR': return `json_extract_string(data, ${ptr})`;
    case 'JSON': return `json_extract(data, ${ptr})`;
    // ISO 8601 with an offset or Z: TIMESTAMPTZ reads the offset; the sessions run in UTC, so the TIMESTAMP is UTC
    case 'TIMESTAMP': return `CAST(TRY_CAST(json_extract_string(data, ${ptr}) AS TIMESTAMPTZ) AS TIMESTAMP)`;
    default: return `TRY_CAST(json_extract_string(data, ${ptr}) AS ${c.type})`;
  }
}

const readFiles = (urls: readonly string[]) =>
  `read_parquet([${urls.map(sqlString).join(', ')}], hive_partitioning = false, union_by_name = true)`;

/**
 * The table of a dataset: each key's latest version, without deleted records, as _key, _imported_at, the columns and
 * _record. `urls` are its files as DuckDB reads them (location().url); none gives an empty table with the same columns.
 */
export function relationSql(columns: readonly DatasetColumn[], urls: readonly string[]): string {
  const cols = columns.map((c) => `${columnSql(c)} AS ${ident(c.name)}`);
  if (!urls.length) {
    const nulls = columns.map((c) => `CAST(NULL AS ${c.type}) AS ${ident(c.name)}`);
    return `SELECT ${['CAST(NULL AS VARCHAR) AS _key', 'CAST(NULL AS TIMESTAMP) AS _imported_at', ...nulls, 'CAST(NULL AS JSON) AS _record'].join(', ')} LIMIT 0`;
  }
  return `SELECT ${['_key', '_imported_at', ...cols, 'CAST(data AS JSON) AS _record'].join(', ')}
    FROM (SELECT _key, _imported_at, _deleted, data FROM ${readFiles(urls)} QUALIFY row_number() OVER (PARTITION BY _key ORDER BY _version DESC) = 1)
    WHERE _deleted = 0`;
}

// ---------------------------------------------------------------- compaction

/**
 * Merges one dataset's small files: each key's latest version only, sorted by key, ZSTD-compressed. A merge of all the
 * dataset's files drops the tombstones too (nothing older is left for them to hide). The new file is named after the
 * newest file it replaces, so the dataset's last import time stays what it was. Returns the files merged away.
 */
export async function compactDataset(pid: string, id: string): Promise<number> {
  const files = await listDatasetFiles(pid, id);
  const small = files.filter((f) => f.size < SMALL_FILE);
  let merged = 0;
  for (const batch of mergeBatches(small)) {
    if (batch.length < 2) continue;
    const all = batch.length === files.length;
    const loc = location();
    const newest = Math.max(...batch.map((f) => writtenAt(f.key) ?? 0)) || Date.now();
    const key = datasetPrefix(pid, id) + fileName(newest, true);
    const target = loc.url(key);
    if (!loc.s3) await (await import('node:fs/promises')).mkdir((await import('node:path')).dirname(target), { recursive: true });
    await duckQuery(
      `COPY (
         SELECT _key, _version, _imported_at, _deleted, data FROM (
           SELECT _key, _version, _imported_at, _deleted, data FROM ${readFiles(batch.map((f) => loc.url(f.key)))}
           QUALIFY row_number() OVER (PARTITION BY _key ORDER BY _version DESC) = 1
         ) ${all ? 'WHERE _deleted = 0' : ''}
         ORDER BY _key
       ) TO ${sqlString(target)} (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 100000)`,
    );
    await loc.remove(batch.map((f) => f.key));
    merged += batch.length;
  }
  return merged;
}
