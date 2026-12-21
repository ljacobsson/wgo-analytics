/**
 * The widget overview with the data layer mocked: a project that hangs or fails comes back with an error, and
 * the others still load, instead of the whole request running into the function's timeout.
 */
import { describe, expect, it, vi } from 'vitest';

const SLOW = 'slow-project';
const BROKEN = 'broken-project';

vi.mock('../src/lib/retention', () => ({ projectRetention: async () => 90 }));
vi.mock('../src/lib/suppressions', () => ({ suppressedSql: async () => '' }));
vi.mock('../src/lib/store/duck', () => ({
  rawQuery: vi.fn(async (pid: string) => {
    if (pid === SLOW) return new Promise(() => {}); // never answers
    if (pid === BROKEN) throw new Error('Invalid Input Error: Invalid JSON found in Parquet file');
    return [];
  }),
}));

const { overview } = await import('../src/lib/widget');

describe('widget overview', () => {
  it('reports projects that fail or run out of time, and still returns the others', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const projects = [SLOW, BROKEN, 'a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: id }));
    const start = Date.now();
    const res = await overview(projects, { range: '24h', stats: 'pageviews' }, 300);
    expect(Date.now() - start).toBeLessThan(2000);
    const byId = Object.fromEntries(res.projects.map((r) => [r.project.id, r]));
    expect(byId[SLOW].error).toBe('Timed out');
    expect(byId[BROKEN].error).toBe('Failed to load');
    for (const id of ['a', 'b', 'c', 'd', 'e']) expect(byId[id]).toMatchObject({ error: null, stats: [{ key: 'pageviews' }] });
    expect(warn).toHaveBeenCalledWith('widget overview: project timed out', SLOW);
    err.mockRestore();
    warn.mockRestore();
  });
});
