/** The model changes marked on the AI search trends (metrics.ts modelChanges), from each version's first answer. */
import { describe, expect, it } from 'vitest';
import { modelChanges } from '../src/lib/aiSearch/metrics';

const DAY = 86_400_000;
const t0 = Date.UTC(2026, 10, 1);
const v = (model: string, version: string | null, t: number, provider = 'openai') => ({ k1: provider, k2: model, k3: version, t });
const at = (t: number) => new Date(t).toISOString();

describe('modelChanges', () => {
  it('marks nothing when every model answered from the first day with one version', () => {
    expect(modelChanges([])).toEqual([]);
    expect(modelChanges([v('gpt-5-mini', 'a', t0 + 3600e3), v('gpt-5', 'b', t0 + 7200e3)])).toEqual([]);
  });

  it('marks each version first seen after another, once, even when the provider switches back', () => {
    // one row per version, at its first answer: switching back to a later adds no row, so only a → b
    expect(modelChanges([v('m', 'b', t0 + 2 * DAY), v('m', 'a', t0)])).toEqual([
      { at: at(t0 + 2 * DAY), kind: 'version', provider: 'openai', model: 'm', from: 'a', to: 'b' },
    ]);
    expect(modelChanges([v('m', 'a', t0), v('m', 'b', t0 + DAY), v('m', 'c', t0 + 2 * DAY)]).map((c) => [c.from, c.to])).toEqual([['a', 'b'], ['b', 'c']]);
  });

  it('ignores versions the provider didn’t report', () => {
    expect(modelChanges([v('m', null, t0), v('m', 'a', t0 + DAY)])).toEqual([]);
    expect(modelChanges([v('m', 'a', t0), v('m', null, t0 + DAY), v('m', 'b', t0 + 2 * DAY)]).map((c) => [c.from, c.to])).toEqual([['a', 'b']]);
  });

  it('marks a model first asked after the window’s first day as added', () => {
    expect(modelChanges([v('old', 'a', t0 + 20 * 3600e3), v('new', 'n', t0 + DAY + 3600e3, 'anthropic')])).toEqual([
      { at: at(t0 + DAY + 3600e3), kind: 'added', provider: 'anthropic', model: 'new', from: null, to: 'n' },
    ]);
    // later the same day isn't added
    expect(modelChanges([v('old', 'a', t0), v('new', 'n', t0 + 23 * 3600e3)])).toEqual([]);
  });

  it('keeps the latest 20, oldest first', () => {
    const list = modelChanges([v('m', 'v0', t0), ...Array.from({ length: 30 }, (_, i) => v('m', `v${i + 1}`, t0 + (i + 1) * 3600e3))]);
    expect(list).toHaveLength(20);
    expect([list[0].to, list[19].to]).toEqual(['v11', 'v30']);
  });
});
