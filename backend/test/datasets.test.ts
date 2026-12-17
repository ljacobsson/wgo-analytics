/** Datasets, the pure part (lib/datasets/infer.ts): reading import bodies, keying records, discovering columns. */
import { describe, expect, it } from 'vitest';
import {
  canonicalJson, columnName, datasetNameProblem, deleteKey, detectKeyFields, mergeColumns, observe, parseImportBody, parseKeyFields,
  recordKey, valueType, widen,
} from '../src/lib/datasets/infer';
import { columnSql, pointer, relationSql } from '../src/lib/datasets/store';

const NOW = '2026-12-17T10:00:00.000Z';

describe('import bodies', () => {
  it('reads one record, a list, NDJSON and the envelope', () => {
    expect(parseImportBody('{"id": 1, "name": "Acme"}').records).toEqual([{ id: 1, name: 'Acme' }]);
    expect(parseImportBody('[{"id": 1}, {"id": 2}]').records).toHaveLength(2);
    expect(parseImportBody('{"id": 1}\n{"id": 2}\n\n{"id": 3}\n').records).toHaveLength(3);
    expect(parseImportBody('{"id": 1}', 'application/x-ndjson').records).toEqual([{ id: 1 }]);
    const env = parseImportBody('{"records": [{"id": 1}], "delete": [2], "key": "id"}');
    expect(env).toEqual({ records: [{ id: 1 }], deletes: [2], key: ['id'] });
  });

  it('takes an object with other fields than the envelope’s as a record', () => {
    // a CRM record that happens to have a "records" field is still a record
    expect(parseImportBody('{"records": [1], "owner": "x"}').records).toEqual([{ records: [1], owner: 'x' }]);
    expect(parseImportBody('{"key": "abc"}').records).toEqual([{ key: 'abc' }]);
  });

  it('rejects what isn’t records', () => {
    expect(() => parseImportBody('')).toThrow(/at least one record/);
    expect(() => parseImportBody('[]')).toThrow(/at least one record/);
    expect(() => parseImportBody('"text"')).toThrow(/JSON object/);
    expect(() => parseImportBody('{nope')).toThrow(/Invalid JSON/);
    expect(() => parseImportBody('{"id": 1}\n{nope}')).toThrow(/Line 2/);
    expect(() => parseImportBody(JSON.stringify(Array.from({ length: 10_001 }, (_, i) => ({ i }))))).toThrow(/At most 10,000/);
  });

  it('parses key fields', () => {
    expect(parseKeyFields('account_id, line')).toEqual(['account_id', 'line']);
    expect(parseKeyFields(['properties.hs_object_id'])).toEqual(['properties.hs_object_id']);
    expect(parseKeyFields(undefined)).toBeNull();
    expect(() => parseKeyFields('a..b')).toThrow(/Not a field name/);
    expect(() => parseKeyFields('a,a')).toThrow(/twice/);
  });
});

describe('names', () => {
  it('accepts lowercase SQL names that aren’t taken', () => {
    expect(datasetNameProblem('crm_contacts')).toBeNull();
    expect(datasetNameProblem('Contacts')).toMatch(/lowercase/);
    expect(datasetNameProblem('1x')).toMatch(/lowercase/);
    expect(datasetNameProblem('select')).toMatch(/keyword/);
    expect(datasetNameProblem('events')).toMatch(/built-in/);
    expect(datasetNameProblem('identities')).toMatch(/built-in/);
  });
});

describe('keys', () => {
  it('keys records by their key fields, nested and composite', () => {
    expect(recordKey({ id: 42 }, ['id'])).toEqual({ key: '42' });
    expect(recordKey({ properties: { hs_object_id: '9' } }, ['properties.hs_object_id'])).toEqual({ key: '9' });
    expect(recordKey({ order: 'A', line: 2 }, ['order', 'line'])).toEqual({ key: '["A","2"]' });
    expect(recordKey({ name: 'x' }, ['id'])).toEqual({ error: expect.stringMatching(/no id/) });
    expect(recordKey({ id: '' }, ['id'])).toEqual({ error: expect.stringMatching(/no id/) });
    expect(recordKey({ id: { nested: 1 } }, ['id'])).toEqual({ error: expect.stringMatching(/no id/) });
  });

  it('keys records without key fields by their content, whatever the field order', () => {
    const a = recordKey({ a: 1, b: { c: 2, d: 3 } }, []);
    const b = recordKey({ b: { d: 3, c: 2 }, a: 1 }, []);
    expect(a).toEqual(b);
    expect(recordKey({ a: 2 }, [])).not.toEqual(a);
    expect(canonicalJson({ b: 1, a: [{ y: 1, x: 2 }] })).toBe('{"a":[{"x":2,"y":1}],"b":1}');
  });

  it('reads delete entries like records', () => {
    expect(deleteKey('42', ['id'])).toEqual({ key: '42' });
    expect(deleteKey(42, ['id'])).toEqual({ key: '42' });
    expect(deleteKey({ id: 42, other: 'x' }, ['id'])).toEqual({ key: '42' });
    expect(deleteKey(['A', 2], ['order', 'line'])).toEqual({ key: '["A","2"]' });
    expect(deleteKey('A', ['order', 'line'])).toEqual({ error: expect.stringMatching(/order, line/) });
    expect(deleteKey('42', [])).toEqual({ error: expect.stringMatching(/content/) });
    expect(deleteKey({ a: 1 }, [])).toEqual(recordKey({ a: 1 }, []));
  });

  it('detects the key of a new dataset', () => {
    expect(detectKeyFields([{ id: 1 }, { id: 2 }], 'contacts')).toEqual(['id']);
    expect(detectKeyFields([{ _id: 'a' }], 'x')).toEqual(['_id']);
    expect(detectKeyFields([{ contact_id: 'a', name: 'n' }], 'contacts')).toEqual(['contact_id']);
    expect(detectKeyFields([{ company_id: 1 }], 'companies')).toEqual(['company_id']);
    // one record without it: no key, so nothing is silently merged
    expect(detectKeyFields([{ id: 1 }, { name: 'x' }], 'contacts')).toEqual([]);
    expect(detectKeyFields([{ name: 'x' }], 'contacts')).toEqual([]);
  });
});

describe('columns', () => {
  it('infers types from JSON values and from text that holds numbers, dates and times', () => {
    expect(valueType(true)).toBe('BOOLEAN');
    expect(valueType(3)).toBe('BIGINT');
    expect(valueType(3.5)).toBe('DOUBLE');
    expect(valueType('1200')).toBe('BIGINT');
    expect(valueType('1200.50')).toBe('DOUBLE');
    expect(valueType('02134')).toBe('VARCHAR'); // a zip code keeps its zero
    expect(valueType('1234567890123456789')).toBe('VARCHAR'); // an id, not a number
    expect(valueType('2026-12-17')).toBe('DATE');
    expect(valueType('2026-12-17T10:00:00Z')).toBe('TIMESTAMP');
    expect(valueType('2026-12-17 10:00:00.123+02:00')).toBe('TIMESTAMP');
    expect(valueType('2026-13-45')).toBe('VARCHAR');
    expect(valueType('hello')).toBe('VARCHAR');
    expect(valueType([1, 2])).toBe('JSON');
    expect(valueType(null)).toBeNull();
    expect(valueType('')).toBeNull();
    expect(valueType([])).toBeNull();
  });

  it('widens types', () => {
    expect(widen('BIGINT', 'DOUBLE')).toBe('DOUBLE');
    expect(widen('DATE', 'TIMESTAMP')).toBe('TIMESTAMP');
    expect(widen('BIGINT', 'VARCHAR')).toBe('VARCHAR');
    expect(widen('BOOLEAN', 'BIGINT')).toBe('VARCHAR');
    expect(widen('JSON', 'VARCHAR')).toBe('JSON');
    expect(widen(null, 'DATE')).toBe('DATE');
    expect(widen('DATE', null)).toBe('DATE');
  });

  it('flattens nested objects into columns and keeps lists as JSON', () => {
    const seen = observe([
      { id: 1, properties: { email: 'a@x.com', score: '10' }, tags: ['a'] },
      { id: 2, properties: { email: null, score: '10.5' }, extra: { a: { b: { c: { d: 1 } } } } },
    ]);
    expect(seen).toEqual(expect.arrayContaining([
      { path: ['id'], type: 'BIGINT' },
      { path: ['properties', 'email'], type: 'VARCHAR' },
      { path: ['properties', 'score'], type: 'DOUBLE' },
      { path: ['tags'], type: 'JSON' },
      { path: ['extra', 'a', 'b', 'c'], type: 'JSON' }, // at the depth limit: one JSON column
    ]));
  });

  it('adds new columns and widens existing ones, with unique SQL names', () => {
    const first = mergeColumns([], observe([{ id: 1, 'First Name': 'Ada', amount: 3 }]), NOW);
    expect(first.columns.map((c) => [c.name, c.type])).toEqual([['id', 'BIGINT'], ['First_Name', 'VARCHAR'], ['amount', 'BIGINT']]);
    expect(first.changed).toEqual(['id', 'First_Name', 'amount']);
    const second = mergeColumns(first.columns, observe([{ id: 2, amount: 3.25, first_name: 'x', _key: 'k', owner: null }]), '2026-12-18T00:00:00.000Z');
    expect(second.changed).toEqual(['amount', 'first_name_2', '_key_2']);
    expect(second.columns.find((c) => c.name === 'amount')).toMatchObject({ type: 'DOUBLE', firstSeen: NOW });
    // only nulls so far: no column yet
    expect(second.columns.some((c) => c.name === 'owner')).toBe(false);
    expect(mergeColumns(second.columns, observe([{ id: 3, amount: 1 }]), NOW).changed).toEqual([]);
  });

  it('makes names SQL can use', () => {
    const taken = new Set<string>();
    expect(columnName(['$type'], taken)).toBe('type');
    expect(columnName(['_id'], taken)).toBe('_id');
    expect(columnName(['2fa'], taken)).toBe('c_2fa');
    expect(columnName(['Amount (EUR)'], taken)).toBe('Amount_EUR');
    expect(columnName(['a', 'b'], taken)).toBe('a_b');
    expect(columnName(['a_b'], taken)).toBe('a_b_2');
  });
});

describe('dataset SQL', () => {
  it('reads columns from the record by JSON pointer', () => {
    expect(pointer(['a/b', 'c~d'])).toBe('/a~1b/c~0d');
    expect(columnSql({ path: ['name'], type: 'VARCHAR' })).toBe("json_extract_string(data, '/name')");
    expect(columnSql({ path: ["o'k"], type: 'BIGINT' })).toBe("TRY_CAST(json_extract_string(data, '/o''k') AS BIGINT)");
    expect(columnSql({ path: ['at'], type: 'TIMESTAMP' })).toMatch(/TIMESTAMPTZ/);
  });

  it('is an empty table with the same columns without files', () => {
    expect(relationSql([{ name: 'n', path: ['n'], type: 'BIGINT', firstSeen: NOW }], [])).toMatch(/CAST\(NULL AS BIGINT\) AS "n".*LIMIT 0/);
  });
});
