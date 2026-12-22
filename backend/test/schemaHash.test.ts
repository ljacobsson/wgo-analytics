import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SCHEMA_STATEMENTS } from '../src/lib/schema';

/**
 * The schema migration (handlers/migrate.ts) only re-runs when SchemaHash in template.yaml changes. A schema change
 * deployed without a bump leaves new tables and columns missing, and the API fails on them. This test fails until
 * both are updated together: bump SchemaHash in template.yaml, then record it here with the digest it prints.
 */
const RECORDED: Record<string, string> = {
  '2026-11-30-1': '06d994268f5c8d5d',
  '2026-12-02-1': '45a55a458370e47a',
  '2026-12-02-2': '2b3dfa2c584a70e6',
  '2026-12-02-3': '39b1e5da9cab595f',
  '2026-12-02-4': '4c561f41a73dc290',
  '2026-12-03-1': '966b292223809d10',
  '2026-12-03-2': 'af4e53cc9dba8595',
  '2026-12-04-1': '1bfcc3c5e1c1bc81',
  '2026-12-04-2': '9adf2e6ad82b3153',
  '2026-12-04-3': '98aaf465559fef3a',
  '2026-12-04-4': 'fdd1b655053da743',
  '2026-12-09-1': 'cbdc658bd1dc15a4',
  '2026-12-09-2': '878983333c9ef32c',
  '2026-12-09-3': 'e505e2d75c22d5f2',
  '2026-12-10-1': 'b008b60dd7184b8a',
  '2026-12-11-2': '3677058f4ea74435',
  '2026-12-11-3': 'b979a8209c103d96',
  '2026-12-11-4': '741a737677dadf69',
  '2026-12-11-5': 'f260a89d1bc81461',
  '2026-12-11-6': 'aa2aa9076882b445',
  '2026-12-11-7': 'f3900dfa842a4d87',
  '2026-12-11-8': '29914bc8e2cb2e76',
  '2026-12-11-9': '3bac1ff69f899aa5',
  '2026-12-11-10': 'a141db3b12b309c8',
  '2026-12-13-1': '99c2f4bcbcd23df4',
  '2026-12-14-1': 'b974d9138c4d7835',
  '2026-12-14-2': '16a3547aefc6fcd8',
  '2026-12-14-3': 'ab63146f649e4335',
  '2026-12-15-3': '049c50b86c512128',
  '2026-12-15-4': '97735ee42e2ba845',
  '2026-12-15-5': '8f0b616550b289d1',
  '2026-12-16-1': '66205ed0ace83e72',
  '2026-12-16-2': '5550e7f3cd2664d8',
  '2026-12-16-3': '052d51a80535ecdd',
  '2026-12-16-4': '0a79792092c4cd03',
  '2026-12-17-1': '10fd0e8348635a05',
  '2026-12-17-3': 'd230ca32f2a6c870',
  '2026-12-17-4': '6563f174ee7484ec',
  '2026-12-18-1': '62f19d1adc4eeaa6',
  '2026-12-18-2': '3a0cb60c2e2790bc',
  '2026-12-19-1': '73af370342ff93ab',
  '2026-12-22-1': '386e36ba81fdfa58',
  '2026-12-22-2': '40c2a1b2020466cb',
  '2026-12-22-3': '49a7a57e6fd222c7',
  '2026-12-22-4': '9f8f118888dcf7e7',
};

describe('schema migration', () => {
  it('has a new SchemaHash for every change to src/lib/schema.ts', () => {
    const digest = createHash('sha256').update(SCHEMA_STATEMENTS.join('\n;\n')).digest('hex').slice(0, 16);
    const hash = /SchemaHash: '([^']+)'/.exec(readFileSync(new URL('../template.yaml', import.meta.url), 'utf8'))?.[1];
    const hint = `src/lib/schema.ts is at digest ${digest} and template.yaml at SchemaHash ${hash}. After changing the schema, bump SchemaHash in template.yaml and set RECORDED in this test to { '<new SchemaHash>': '${digest}' }.`;
    expect(RECORDED[hash ?? ''], hint).toBe(digest);
  });
});
