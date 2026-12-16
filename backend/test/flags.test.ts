import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Flag } from '../src/contract';
import { editorUrl, hashValue, parseChanges, parseConditions, parseInput, publicCondition, toPublic, validField } from '../src/lib/flags';
import { chances, incGamma, propTest, sampleSize, srm, tTwoSided, uplift, welch, wilson } from '../src/lib/stats';

describe('flag validation', () => {
  it('knows the targeting fields and prefixes', () => {
    for (const f of ['path', 'country', 'jwt.email', 'jwt.cognito:groups', 'header.x-tenant', 'cookie.plan', 'storage.theme', 'query.ref']) expect(validField(f)).toBe(true);
    for (const f of ['jwt.', 'nope', 'header.has space', 'props.x']) expect(validField(f)).toBe(false);
  });

  it('parses conditions per operator', () => {
    expect(parseConditions([
      { field: 'jwt.email', op: 'in', values: [' a@x.dev ', 'b@x.dev', 'a@x.dev'] },
      { field: 'path', op: 'starts_with', value: '/app' },
      { field: 'jwt.plan', op: 'set' },
    ])).toEqual([
      { field: 'jwt.email', op: 'in', values: ['a@x.dev', 'b@x.dev'] },
      { field: 'path', op: 'starts_with', value: '/app' },
      { field: 'jwt.plan', op: 'set' },
    ]);
    expect(() => parseConditions([{ field: 'jwt.email', op: 'in', values: [] }])).toThrow(/at least one value/);
    expect(() => parseConditions([{ field: 'path', op: 'eq' }])).toThrow(/needs a value/);
    expect(() => parseConditions([{ field: 'path', op: 'regex', value: '(' }])).toThrow(/regular expression/);
    expect(() => parseConditions([{ field: 'whatever', op: 'eq', value: '1' }])).toThrow(/unknown field/);
  });

  it('parses changes and refuses unsafe ones', () => {
    const c = parseChanges([
      { type: 'hide', selector: '#beta' },
      { type: 'text', selector: 'h1', value: 'Hello' },
      { type: 'attr', selector: 'a.buy', name: 'HREF', value: '/checkout?v=2' },
      { type: 'html', selector: '.hero', value: '<b>new</b>', position: 'append', pages: ['/'] },
      { type: 'redirect', value: '/pricing-b' },
    ]);
    expect(c.map((x) => x.type)).toEqual(['hide', 'text', 'attr', 'html', 'redirect']);
    expect(c[2]).toMatchObject({ name: 'href', value: '/checkout?v=2' });
    expect(c[3]).toMatchObject({ position: 'append', pages: ['/'] });
    expect(new Set(c.map((x) => x.id)).size).toBe(5);
    expect(() => parseChanges([{ type: 'hide' }])).toThrow(/selector is required/);
    expect(() => parseChanges([{ type: 'attr', selector: 'a', name: 'onclick', value: 'x()' }])).toThrow(/event handler/);
    expect(() => parseChanges([{ type: 'attr', selector: 'a', name: 'href', value: 'javascript:alert(1)' }])).toThrow(/javascript/);
    expect(() => parseChanges([{ type: 'redirect', value: 'evil.example' }])).toThrow(/must start with/);
    expect(() => parseChanges([{ type: 'move', selector: 'a' }])).toThrow(/unknown type/);
  });

  it('gives flags exactly off and on, and checks experiment weights and pinned variants', () => {
    const f = parseInput({ key: 'New-Nav', name: 'New nav', variants: [{ key: 'on', changes: [{ type: 'show', selector: '#nav2' }] }] });
    expect(f.key).toBe('new-nav');
    expect(f.variants.map((v) => [v.key, v.changes.length])).toEqual([['off', 0], ['on', 1]]);
    expect(f.status).toBe('draft');

    const x = parseInput({ kind: 'experiment', key: 'cta', name: 'CTA', variants: [{ key: 'control', weight: 30 }, { key: 'B', weight: 70 }],
      rules: [{ conditions: [{ field: 'header.x-tenant', op: 'eq', value: 'beta' }], variant: 'b' }] });
    expect(x.variants.map((v) => [v.key, v.weight])).toEqual([['control', 30], ['b', 70]]);
    expect(x.rules[0]).toMatchObject({ variant: 'b', rollout: 100 });
    expect(() => parseInput({ kind: 'experiment', key: 'x', name: 'x', variants: [{ key: 'a', weight: 50 }, { key: 'b', weight: 40 }] })).toThrow(/add up to 100/);
    expect(() => parseInput({ kind: 'experiment', key: 'x', name: 'x', rules: [{ conditions: [], variant: 'zzz' }] })).toThrow(/unknown variant/);
    expect(() => parseInput({ key: 'x', name: 'x', status: 'completed' })).toThrow(/can't be completed/);
    expect(() => parseInput({ key: 'bad key', name: 'x' })).toThrow(/key may only/);
  });

  it('keeps stored fields on update', () => {
    const cur = parseInput({ kind: 'experiment', key: 'cta', name: 'CTA', goals: { primary: '00000000-0000-4000-8000-000000000001', secondary: [] } });
    const next = parseInput({ name: 'Renamed' }, cur);
    expect(next).toMatchObject({ key: 'cta', name: 'Renamed', kind: 'experiment', goals: cur.goals, variants: cur.variants });
  });
});

describe('public config', () => {
  it('hashes exact values of private fields and leaves the rest readable', () => {
    const salt = 's4lt';
    expect(hashValue(salt, ' Lars@Example.com ')).toBe(createHash('sha256').update('s4lt\nlars@example.com').digest('hex'));
    expect(publicCondition({ field: 'jwt.email', op: 'in', values: ['a@x.dev'] }, salt)).toEqual({ f: 'jwt.email', o: 'in', vs: [hashValue(salt, 'a@x.dev')], h: 1 });
    expect(publicCondition({ field: 'jwt.email', op: 'ends_with', value: '@x.dev' }, salt)).toEqual({ f: 'jwt.email', o: 'ends_with', v: '@x.dev' });
    expect(publicCondition({ field: 'path', op: 'eq', value: '/a' }, salt)).toEqual({ f: 'path', o: 'eq', v: '/a' });
  });

  it('shortens a flag for the wire and ships a completed winner', () => {
    const x = parseInput({ kind: 'experiment', key: 'cta', name: 'CTA', unit: 'user', status: 'completed', winner: 'b',
      audience: { conditions: [{ field: 'country', op: 'eq', value: 'SE' }], traffic: 50 } });
    const p = toPublic({ ...x, id: 'id1' } as Flag, 'salt');
    expect(p).toMatchObject({ id: 'id1', key: 'cta', x: 1, u: 'u', s: 'salt', win: 'b', a: { c: [{ f: 'country', o: 'eq', v: 'SE' }], p: 50 } });
    expect(p.v.map((v) => v.k)).toEqual(['control', 'b']);
  });

  it('puts the editor token in the hash, after any hash route', () => {
    expect(editorUrl('https://shop.test/pricing', 'T.k')).toBe('https://shop.test/pricing#wgo-editor=T.k');
    expect(editorUrl('https://app.test/#/settings', 'T')).toBe('https://app.test/#/settings?wgo-editor=T');
    expect(editorUrl('https://app.test/#/s?tab=1', 'T')).toBe('https://app.test/#/s?tab=1&wgo-editor=T');
    expect(() => editorUrl('ftp://x.test/', 'T')).toThrow();
  });
});

describe('experiment statistics', () => {
  it('matches reference values', () => {
    expect(propTest(120, 1000, 100, 1000)).toBeCloseTo(0.1529, 3);
    const [lo, hi] = wilson(100, 1000);
    expect(lo).toBeCloseTo(0.0829, 3);
    expect(hi).toBeCloseTo(0.1202, 3);
    expect(uplift(120, 1000, 100, 1000)[0]).toBeCloseTo(0.2, 6);
    expect(tTwoSided(2, 10)).toBeCloseTo(0.0734, 3);
    expect(1 - incGamma(0.5, 3.841 / 2)).toBeCloseTo(0.05, 3);
    expect(sampleSize(0.1, 0.1)).toBe(14751);
    expect(srm([5000, 5000], [50, 50])).toBeCloseTo(1, 6);
    expect(srm([5000, 5300], [50, 50])).toBeLessThan(0.01);
    expect(srm([3000, 7000], [30, 70])).toBeCloseTo(1, 6);
  });

  it('gives sensible Bayesian chances, deterministic per seed', () => {
    const a = chances([{ c: 100, n: 1000 }, { c: 120, n: 1000 }]);
    expect(a.beat[0]).toBeNull();
    expect(a.beat[1]!).toBeGreaterThan(0.88);
    expect(a.beat[1]!).toBeLessThan(0.96);
    expect(a.best[0] + a.best[1]).toBeCloseTo(1, 6);
    expect(chances([{ c: 100, n: 1000 }, { c: 120, n: 1000 }])).toEqual(a);
    // lower is better (an error rate): the variant with more errors rarely wins
    expect(chances([{ c: 100, n: 1000 }, { c: 140, n: 1000 }], false).beat[1]!).toBeLessThan(0.01);
  });

  it('compares means with Welch', () => {
    const m = (xs: number[]) => ({ n: xs.length, sum: xs.reduce((a, b) => a + b, 0), sumSq: xs.reduce((a, b) => a + b * b, 0) });
    const t = welch(m([5, 6, 7, 8, 9, 5, 6, 7, 8, 9]), m([1, 2, 3, 4, 5, 1, 2, 3, 4, 5]));
    expect(t.p!).toBeLessThan(0.001);
    expect(welch(m([1, 2, 3]), m([1, 2, 3])).p).toBeCloseTo(1, 6);
  });
});
