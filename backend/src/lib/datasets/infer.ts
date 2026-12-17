import { createHash } from 'node:crypto';
import { DATASET_NAME_RE, MAX_DATASET_COLUMNS, MAX_IMPORT_RECORDS, type DatasetColumn, type DatasetColumnType } from '../../contract';
import { HttpError } from '../http';
import { RAW_TABLES } from '../store/tables';

/**
 * The pure part of datasets (lib/datasets/index.ts): reading an import request, keying records, and discovering and
 * widening the columns of a dataset from the records that arrive.
 */

export type Rec = Record<string, unknown>;

/** Nested objects are flattened into columns this deep; an object deeper down is one JSON column. */
const MAX_DEPTH = 4;
const MAX_KEY_FIELDS = 5;
const MAX_PATH_CHARS = 200;
/** Columns every dataset table has besides the discovered ones (lib/datasets/store.ts). */
export const SYSTEM_COLUMNS = ['_key', '_imported_at', '_record'] as const;
/** DuckDB's reserved words: a dataset can't be named like one, so its name never needs quoting. */
const RESERVED = new Set(`all analyse analyze and anti any array as asc asof asymmetric at authorization binary both by case cast check collate
collation column columns concurrently constraint create cross default deferrable desc describe distinct do else end except false fetch for
foreign freeze from full generated glob group having ilike in initially inner intersect into is isnull join lambda lateral leading left like
limit map natural not notnull null offset on only or order outer overlaps pivot pivot_longer pivot_wider placing positional primary qualify
references returning right select semi show similar some struct summarize symmetric table tablesample then to trailing true try_cast tuple
union unique unpack unpivot using variadic verbose when where window with`.split(/\s+/));

const isRecord = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------- names

/** A dataset name, or why it can't be one. */
export function datasetNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !DATASET_NAME_RE.test(name)) {
    return 'A dataset name is 1-63 characters: lowercase letters, digits and _, starting with a letter (e.g. crm_contacts)';
  }
  if (RESERVED.has(name)) return `"${name}" is an SQL keyword: pick another name`;
  if ((RAW_TABLES as readonly string[]).includes(name) || name === 'identities' || name === 'data') return `"${name}" is a built-in table: pick another name`;
  return null;
}

export function checkDatasetName(name: unknown): string {
  const problem = datasetNameProblem(name);
  if (problem) throw new HttpError(400, problem);
  return name as string;
}

/** Key fields from `?key=a,b`, an envelope's "key" or the dashboard: dotted paths, at most 5. */
export function parseKeyFields(raw: unknown): string[] | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const list = typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? raw : null;
  if (!list) throw new HttpError(400, 'key must be a field name, comma-separated names, or a list of them');
  const out = list.map((x) => (typeof x === 'string' ? x.trim() : ''));
  if (out.length > MAX_KEY_FIELDS) throw new HttpError(400, `A key has at most ${MAX_KEY_FIELDS} fields`);
  for (const f of out) {
    if (!f || f.length > MAX_PATH_CHARS || f.split('.').some((s) => !s)) throw new HttpError(400, `Not a field name: "${f}" (use dots for nested fields, e.g. properties.id)`);
  }
  if (new Set(out).size !== out.length) throw new HttpError(400, 'A key field is listed twice');
  return out;
}

// ---------------------------------------------------------------- the request

export interface ParsedImport {
  records: unknown[];
  deletes: unknown[];
  key: string[] | null;
}

const ENVELOPE_KEYS = new Set(['records', 'delete', 'key']);

/** An envelope is { records?, delete?, key? } with at least one list: anything else is a record. */
function isEnvelope(v: Rec): boolean {
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => ENVELOPE_KEYS.has(k)) && (Array.isArray(v.records) || Array.isArray(v.delete));
}

/** Reads an already parsed body: an object (a record or an envelope) or an array of records. */
export function parseImportValue(v: unknown): ParsedImport {
  if (Array.isArray(v)) return { records: v, deletes: [], key: null };
  if (!isRecord(v)) throw new HttpError(400, 'Send a JSON object (a record), a list of records, NDJSON or {"records": [...]}');
  if (!isEnvelope(v)) return { records: [v], deletes: [], key: null };
  if (v.records !== undefined && !Array.isArray(v.records)) throw new HttpError(400, 'records must be a list');
  if (v.delete !== undefined && !Array.isArray(v.delete)) throw new HttpError(400, 'delete must be a list of keys');
  return { records: (v.records as unknown[]) ?? [], deletes: (v.delete as unknown[]) ?? [], key: parseKeyFields(v.key) };
}

/** Reads a request body: JSON (see parseImportValue) or NDJSON, one record per line. */
export function parseImportBody(text: string, contentType = ''): ParsedImport {
  const body = text.replace(/^\uFEFF/, '').trim();
  if (!body) throw new HttpError(400, 'Send at least one record');
  const ndjson = /ndjson|jsonl|json-seq/i.test(contentType);
  if (!ndjson) {
    try {
      return checkCounts(parseImportValue(JSON.parse(body)));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      // not one JSON value: NDJSON when there are several lines
      if (!body.includes('\n')) throw new HttpError(400, 'Invalid JSON body');
    }
  }
  const records: unknown[] = [];
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      throw new HttpError(400, `Line ${i + 1} is not JSON`);
    }
  }
  return checkCounts({ records, deletes: [], key: null });
}

function checkCounts(p: ParsedImport): ParsedImport {
  if (!p.records.length && !p.deletes.length) throw new HttpError(400, 'Send at least one record');
  if (p.records.length + p.deletes.length > MAX_IMPORT_RECORDS) {
    throw new HttpError(413, `At most ${MAX_IMPORT_RECORDS.toLocaleString('en-US')} records per request: split it up`);
  }
  return p;
}

// ---------------------------------------------------------------- keys

const pathOf = (field: string) => field.split('.');

export function valueAt(rec: Rec, path: readonly string[]): unknown {
  let cur: unknown = rec;
  for (const seg of path) {
    if (!isRecord(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/** A key field's value as text, or null when it can't key a record (missing, empty, an object or a list). */
function keyPart(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() ? v : null;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
  if (typeof v === 'boolean') return String(v);
  return null;
}

/** JSON with object keys sorted, so the same record always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isRecord(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

const contentKey = (rec: Rec) => createHash('sha256').update(canonicalJson(rec)).digest('hex').slice(0, 32);

/**
 * The key of a record: its key field's value, a JSON list of the values for several key fields, or (no key fields)
 * a hash of its content. An error says which key field is missing.
 */
export function recordKey(rec: Rec, keyFields: readonly string[]): { key: string } | { error: string } {
  if (!keyFields.length) return { key: contentKey(rec) };
  const parts: string[] = [];
  for (const f of keyFields) {
    const p = keyPart(valueAt(rec, pathOf(f)));
    if (p === null) return { error: `no ${f} (the key${keyFields.length > 1 ? ' fields are' : ' is'} ${keyFields.join(', ')})` };
    parts.push(p);
  }
  return { key: parts.length === 1 ? parts[0] : JSON.stringify(parts) };
}

/** The key a delete entry names: the key value, a list of the values (several key fields) or a record. */
export function deleteKey(entry: unknown, keyFields: readonly string[]): { key: string } | { error: string } {
  if (isRecord(entry)) return recordKey(entry, keyFields);
  if (!keyFields.length) return { error: 'this dataset is keyed by content: send the whole record to delete' };
  if (Array.isArray(entry)) {
    if (entry.length !== keyFields.length) return { error: `send ${keyFields.length} values: ${keyFields.join(', ')}` };
    const parts = entry.map(keyPart);
    if (parts.some((p) => p === null)) return { error: 'every key value must be text or a number' };
    return { key: parts.length === 1 ? parts[0]! : JSON.stringify(parts) };
  }
  if (keyFields.length > 1) return { error: `send the values of ${keyFields.join(', ')} as a list or an object` };
  const p = keyPart(entry);
  return p === null ? { error: 'a key must be text or a number' } : { key: p };
}

/** Fields tried, in order, as the key of a new dataset that wasn't given one. */
function keyCandidates(dataset: string): string[] {
  const singular = dataset.replace(/ies$/, 'y').replace(/s$/, '');
  return [...new Set(['id', '_id', 'uuid', 'key', 'Id', 'ID', `${singular}_id`, `${dataset}_id`, `${singular}Id`])];
}

/** The first candidate every record has a usable value for; [] (keyed by content) when none does. */
export function detectKeyFields(records: readonly unknown[], dataset: string): string[] {
  const recs = records.filter(isRecord);
  if (!recs.length) return [];
  const found = keyCandidates(dataset).find((f) => recs.every((r) => keyPart(r[f]) !== null));
  return found ? [found] : [];
}

// ---------------------------------------------------------------- columns

const INT_RE = /^-?(0|[1-9]\d{0,14})$/; // up to 15 digits: longer digit strings are ids, not numbers
const DEC_RE = /^-?(0|[1-9]\d*)\.\d+$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}(:?\d{2})?)?$/i;

/** The type a value suggests; null for null, empty text and empty objects, which say nothing. */
export function valueType(v: unknown): DatasetColumnType | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return 'BOOLEAN';
  if (typeof v === 'number') return Number.isSafeInteger(v) ? 'BIGINT' : 'DOUBLE';
  if (typeof v === 'string') {
    if (!v.trim()) return null;
    if (INT_RE.test(v)) return 'BIGINT';
    if (DEC_RE.test(v)) return 'DOUBLE';
    if (DATE_RE.test(v)) return 'DATE';
    if (TS_RE.test(v) && !Number.isNaN(Date.parse(v.replace(' ', 'T')))) return 'TIMESTAMP';
    return 'VARCHAR';
  }
  if (Array.isArray(v)) return v.length ? 'JSON' : null;
  return isRecord(v) && !Object.keys(v).length ? null : 'JSON';
}

/** The narrowest type that holds values of both types. */
export function widen(a: DatasetColumnType | null, b: DatasetColumnType | null): DatasetColumnType | null {
  if (!a) return b;
  if (!b || a === b) return a;
  const pair = new Set([a, b]);
  if (pair.has('BIGINT') && pair.has('DOUBLE')) return 'DOUBLE';
  if (pair.has('DATE') && pair.has('TIMESTAMP')) return 'TIMESTAMP';
  if (pair.has('JSON')) return 'JSON';
  return 'VARCHAR';
}

const pathKey = (path: readonly string[]) => path.join('\u0000');

export interface Observed {
  path: string[];
  type: DatasetColumnType | null;
}

/** The fields of records, flattened (nested objects become fields of their own), with the type their values suggest. */
export function observe(records: readonly Rec[]): Observed[] {
  const seen = new Map<string, Observed>();
  const walk = (obj: Rec, prefix: string[]) => {
    for (const [k, v] of Object.entries(obj)) {
      const path = [...prefix, k];
      if (isRecord(v) && Object.keys(v).length && path.length < MAX_DEPTH) {
        walk(v, path);
        continue;
      }
      const pk = pathKey(path);
      const t = valueType(v);
      const cur = seen.get(pk);
      if (cur) cur.type = widen(cur.type, t);
      else seen.set(pk, { path, type: t });
    }
  };
  for (const r of records) walk(r, []);
  return [...seen.values()];
}

/** An SQL column name for a field path: its parts joined with _, other characters replaced, unique (any case). */
export function columnName(path: readonly string[], taken: Set<string>): string {
  let base = path.join('_').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+(?=[^_])/, (m) => (path[0].startsWith('_') ? m : '')).replace(/_+$/, '');
  if (!base || /^\d/.test(base)) base = `c_${base}`;
  base = base.slice(0, 60);
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}_${n}`;
  taken.add(name.toLowerCase());
  return name;
}

/**
 * The dataset's columns with what the records showed merged in: new fields become columns (at most
 * MAX_DATASET_COLUMNS; fields past that are still in _record), and a column whose values need a wider type gets it.
 * `changed` names the columns added or widened, in the order seen.
 */
export function mergeColumns(existing: readonly DatasetColumn[], observed: readonly Observed[], now: string): { columns: DatasetColumn[]; changed: string[] } {
  const columns = existing.map((c) => ({ ...c }));
  const byPath = new Map(columns.map((c) => [pathKey(c.path), c]));
  const taken = new Set<string>([...SYSTEM_COLUMNS, ...columns.map((c) => c.name.toLowerCase())]);
  const changed: string[] = [];
  for (const o of observed) {
    if (!o.type) continue; // only nulls so far
    const cur = byPath.get(pathKey(o.path));
    if (cur) {
      const t = widen(cur.type, o.type)!;
      if (t !== cur.type) {
        cur.type = t;
        changed.push(cur.name);
      }
      continue;
    }
    if (columns.length >= MAX_DATASET_COLUMNS) continue;
    const col: DatasetColumn = { name: columnName(o.path, taken), path: o.path, type: o.type, firstSeen: now };
    columns.push(col);
    byPath.set(pathKey(o.path), col);
    changed.push(col.name);
  }
  return { columns, changed };
}

export { isRecord };
