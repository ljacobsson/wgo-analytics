import type {
  ExperimentMetric, ExperimentResults, ExperimentVariantStat, Flag, FlagAttribute, FlagEditorLink, FlagInput, FlagUsage, Goal,
} from '../api/contract';
import { hash, rnd } from './rng';
import { listRecordings } from './recordings';

/** Mock feature flags and experiments: stored in the mock DB; usage and results are made up from the id and the clock. */
const DAY = 86400e3;
const seedOf = (id: string) => hash(...[...id].map((c) => c.charCodeAt(0)));

export class FlagError extends Error { constructor(public status: number, msg: string) { super(msg); } }

export const MOCK_GOALS = (now: number, email: string): Goal[] => {
  const at = new Date(now - 60 * DAY).toISOString();
  return [
    { id: 'goal-checkout', name: 'Checkout completed', filters: [{ field: 'path', op: 'eq', value: '/checkout/success' }], steps: [], createdBy: email, createdAt: at },
    { id: 'goal-signup', name: 'Signed up', filters: [{ field: 'name', op: 'eq', value: 'signup' }], steps: [], createdBy: email, createdAt: at },
    { id: 'goal-cart', name: 'Added to cart', filters: [{ field: 'name', op: 'eq', value: 'add_to_cart' }], steps: [], createdBy: email, createdAt: at },
  ];
};

const base = (now: number, email: string, daysAgo: number) => {
  const at = new Date(now - daysAgo * DAY).toISOString();
  return { createdBy: email, updatedBy: email, createdAt: at, updatedAt: at, startedAt: at, endedAt: null, description: '', winner: null };
};
const noGoals = { primary: null, secondary: [], value: null };
const everyone = { conditions: [], traffic: 100 };

export function seedFlags(now: number, email: string): Flag[] {
  return [
    {
      ...base(now, email, 12), id: 'a1f0c3d2-0001-4c1e-9a7b-2d4e6f8a0b1c', kind: 'flag', key: 'new-checkout', name: 'New checkout button',
      description: 'The one-step checkout: staff first, then a quarter of everyone.', status: 'active', pages: ['/cart', '/checkout/*'], unit: 'visitor',
      variants: [
        { key: 'off', weight: 0, changes: [{ id: 'c1', type: 'hide', selector: '#one-step-checkout' }] },
        { key: 'on', weight: 0, changes: [{ id: 'c2', type: 'hide', selector: '.legacy-checkout' }, { id: 'c3', type: 'text', selector: '#checkout-cta', value: 'Pay now' }] },
      ],
      rules: [
        { conditions: [{ field: 'jwt.email', op: 'ends_with', value: '@acme.dev' }], rollout: 100 },
        { conditions: [], rollout: 25 },
      ],
      audience: everyone, goals: noGoals,
    },
    {
      ...base(now, email, 30), id: 'a1f0c3d2-0002-4c1e-9a7b-2d4e6f8a0b1c', kind: 'flag', key: 'beta-dashboard', name: 'Beta dashboard link',
      status: 'active', pages: [], unit: 'user',
      variants: [
        { key: 'off', weight: 0, changes: [{ id: 'c1', type: 'hide', selector: 'nav a[href="/beta"]' }] },
        { key: 'on', weight: 0, changes: [] },
      ],
      rules: [
        { conditions: [{ field: 'jwt.cognito:groups', op: 'in', values: ['beta-testers', 'staff'] }], rollout: 100 },
        { conditions: [{ field: 'header.x-tenant', op: 'eq', value: 'northwind' }], rollout: 100 },
      ],
      audience: everyone, goals: noGoals,
    },
    {
      ...base(now, email, 45), id: 'a1f0c3d2-0003-4c1e-9a7b-2d4e6f8a0b1c', kind: 'flag', key: 'free-shipping-banner', name: 'Free shipping banner',
      status: 'active', pages: [], unit: 'visitor', updatedAt: new Date(now - 41 * DAY).toISOString(),
      variants: [
        { key: 'off', weight: 0, changes: [] },
        { key: 'on', weight: 0, changes: [{ id: 'c1', type: 'html', selector: 'header', position: 'after', value: '<div class="banner">Free shipping over $50</div>' }] },
      ],
      rules: [{ conditions: [], rollout: 100 }],
      audience: everyone, goals: noGoals,
    },
    {
      ...base(now, email, 70), id: 'a1f0c3d2-0004-4c1e-9a7b-2d4e6f8a0b1c', kind: 'flag', key: 'holiday-theme', name: 'Holiday theme',
      status: 'paused', pages: [], unit: 'visitor',
      variants: [
        { key: 'off', weight: 0, changes: [] },
        { key: 'on', weight: 0, changes: [{ id: 'c1', type: 'css', value: ':root { --brand: #c0392b; }' }] },
      ],
      rules: [{ conditions: [{ field: 'country', op: 'in', values: ['US', 'CA', 'GB'] }], rollout: 100 }],
      audience: everyone, goals: noGoals,
    },
    {
      ...base(now, email, 16), id: 'b2e1d4c3-0001-4c1e-9a7b-2d4e6f8a0b1c', kind: 'experiment', key: 'checkout-copy', name: 'Checkout button copy',
      description: '“Pay now” instead of “Continue to payment”.', status: 'active', pages: ['/cart', '/checkout/*'], unit: 'visitor',
      variants: [
        { key: 'control', name: 'Continue to payment', weight: 50, changes: [] },
        { key: 'b', name: 'Pay now', weight: 50, changes: [{ id: 'c1', type: 'text', selector: '#checkout-cta', value: 'Pay now' }] },
      ],
      rules: [], audience: everyone,
      goals: { primary: 'goal-checkout', secondary: ['goal-cart'], value: { goal: 'goal-checkout', field: 'props.props.total' } },
    },
    {
      ...base(now, email, 3), id: 'b2e1d4c3-0002-4c1e-9a7b-2d4e6f8a0b1c', kind: 'experiment', key: 'pricing-layout', name: 'Pricing page layout',
      status: 'active', pages: ['/pricing'], unit: 'visitor',
      variants: [
        { key: 'control', name: 'Three columns', weight: 34, changes: [] },
        { key: 'b', name: 'Annual first', weight: 33, changes: [{ id: 'c1', type: 'class', selector: '.plans', value: 'annual-first' }] },
        { key: 'c', name: 'No free plan', weight: 33, changes: [{ id: 'c1', type: 'hide', selector: '.plan-free' }] },
      ],
      rules: [{ conditions: [{ field: 'jwt.plan', op: 'eq', value: 'enterprise' }], rollout: 100, variant: 'control' }],
      audience: { conditions: [{ field: 'device', op: 'neq', value: 'bot' }], traffic: 80 },
      goals: { primary: 'goal-signup', secondary: [], value: null },
    },
    {
      ...base(now, email, 40), id: 'b2e1d4c3-0003-4c1e-9a7b-2d4e6f8a0b1c', kind: 'experiment', key: 'signup-hero', name: 'Signup hero headline',
      status: 'completed', pages: ['/'], unit: 'visitor', winner: 'b', endedAt: new Date(now - 12 * DAY).toISOString(),
      variants: [
        { key: 'control', name: 'Analytics for everyone', weight: 50, changes: [] },
        { key: 'b', name: 'See what your visitors do', weight: 50, changes: [{ id: 'c1', type: 'text', selector: 'h1.hero', value: 'See what your visitors do' }] },
      ],
      rules: [], audience: everyone,
      goals: { primary: 'goal-signup', secondary: [], value: null },
    },
    {
      ...base(now, email, 1), id: 'b2e1d4c3-0004-4c1e-9a7b-2d4e6f8a0b1c', kind: 'experiment', key: 'onboarding-tour', name: 'Onboarding tour',
      status: 'draft', pages: ['/app/*'], unit: 'user', startedAt: null,
      variants: [
        { key: 'control', weight: 50, changes: [] },
        { key: 'tour', name: 'Guided tour', weight: 50, changes: [] },
      ],
      rules: [], audience: { conditions: [{ field: 'newVisitor', op: 'eq', value: 'true' }], traffic: 100 },
      goals: { primary: 'goal-signup', secondary: [], value: null },
    },
  ];
}

export const seedAttributes = (now: number): FlagAttribute[] =>
  ['jwt.email', 'jwt.sub', 'jwt.cognito:groups', 'jwt.plan', 'jwt.org.id', 'header.x-tenant', 'header.x-app-version', 'cookie.locale', 'storage.theme']
    .map((name, i) => ({ name, lastSeen: new Date(now - i * 3600e3).toISOString() }));

// ---------------------------------------------------------------- statistics (small versions of backend/src/lib/stats.ts)

function normCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}
function wilson(c: number, n: number): [number | null, number | null] {
  if (!n) return [null, null];
  const z = 1.96, p = c / n, d = 1 + (z * z) / n;
  const m = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, m - h), Math.min(1, m + h)];
}
function propTest(c1: number, n1: number, c0: number, n0: number): number | null {
  if (!n1 || !n0) return null;
  const p = (c1 + c0) / (n1 + n0), se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n0));
  return se ? 2 * (1 - normCdf(Math.abs(c1 / n1 - c0 / n0) / se)) : 1;
}
function uplift(c1: number, n1: number, c0: number, n0: number): [number | null, number | null, number | null] {
  if (!n1 || !n0 || !c0) return [null, null, null];
  const p1 = c1 / n1, p0 = c0 / n0, u = p1 / p0 - 1;
  const se = Math.sqrt((p1 * (1 - p1)) / n1 / (p0 * p0) + ((p1 * p1) * p0 * (1 - p0)) / n0 / (p0 ** 4));
  return [u, u - 1.96 * se, u + 1.96 * se];
}
/** Normal approximations of the Beta posteriors: chance to beat the control, chance to be the best. */
function chances(arms: { c: number; n: number }[], higher: boolean, seed: number): { beat: (number | null)[]; best: (number | null)[] } {
  const post = arms.map((a) => { const p = (a.c + 1) / (a.n + 2); return { m: p, s: Math.sqrt((p * (1 - p)) / (a.n + 3)) }; });
  const beat = post.map((x, i) => (i === 0 ? null : normCdf(((higher ? 1 : -1) * (x.m - post[0].m)) / Math.hypot(x.s, post[0].s))));
  const wins = new Array(arms.length).fill(0), draws = 3000;
  for (let d = 0; d < draws; d++) {
    let bi = 0, bv = -Infinity;
    post.forEach((x, i) => {
      const u1 = Math.max(1e-9, rnd(seed, d, i, 1)), u2 = rnd(seed, d, i, 2);
      const v = (higher ? 1 : -1) * (x.m + x.s * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2));
      if (v > bv) { bv = v; bi = i; }
    });
    wins[bi]++;
  }
  return { beat, best: wins.map((w) => w / draws) };
}
const sampleSize = (p: number, mde: number): number | null => {
  const p2 = p * (1 + mde);
  if (p <= 0 || p2 >= 1) return null;
  return Math.ceil(((1.959964 + 0.841621) ** 2 * (p * (1 - p) + p2 * (1 - p2))) / (p2 - p) ** 2);
};

// ---------------------------------------------------------------- made-up traffic

/** Exposed users per day of a flag or experiment, by its traffic. */
const dailyUsers = (f: Flag) => 180 + (seedOf(f.id) % 220);

function window(f: Flag, now: number) {
  const start = f.startedAt ? Date.parse(f.startedAt) : now;
  const end = f.endedAt ? Date.parse(f.endedAt) : f.status === 'active' || f.status === 'completed' ? now : Math.min(now, Date.parse(f.updatedAt));
  return { start, end: Math.max(start, end) };
}

export function flagUsage(f: Flag, from: number, to: number, now: number): FlagUsage {
  const s = seedOf(f.id);
  const { start, end } = window(f, now);
  const lo = Math.max(from, start), hi = Math.min(to, end);
  const span = to - from;
  const bucket = span > 3 * DAY ? DAY : 3600e3;
  const n = Math.max(1, Math.ceil(span / bucket));
  const onShare = f.rules.length ? Math.min(0.97, f.rules.reduce((a, r) => a + (1 - a) * (r.conditions.length ? 0.12 : 1) * (r.rollout / 100), 0)) : 0;
  const series: FlagUsage['series'] = [];
  let on = 0, off = 0;
  for (let i = 0; i < n; i++) {
    const t = from + i * bucket;
    const live = t + bucket > lo && t < hi;
    const day = live ? dailyUsers(f) * (bucket / DAY) * (0.75 + 0.5 * rnd(s, i)) : 0;
    const a = Math.round(day * onShare), b = Math.round(day * (1 - onShare));
    on += a; off += b;
    series.push({ t: new Date(t).toISOString(), values: { on: a, off: b } });
  }
  const total = on + off;
  const split = (x: number, w: number[]) => w.map((k) => Math.round((x * k) / w.reduce((p, q) => p + q, 0)));
  const dims: FlagUsage['breakdown'] = [
    { dimension: 'device', keys: ['desktop', 'mobile', 'tablet'], w: [58, 37, 5] },
    { dimension: 'browser', keys: ['Chrome', 'Safari', 'Firefox', 'Edge'], w: [55, 28, 10, 7] },
    { dimension: 'country', keys: ['US', 'SE', 'GB', 'DE', 'CA'], w: [44, 18, 14, 13, 11] },
  ].map(({ dimension, keys, w }) => {
    const a = split(on, w), b = split(off, w);
    return { dimension: dimension as 'device' | 'browser' | 'country', rows: keys.map((key, i) => ({ key, values: { on: a[i], off: b[i] } })) };
  });
  const rules: FlagUsage['rules'] = [];
  let left = on;
  f.rules.forEach((r, i) => { const x = i === f.rules.length - 1 ? left : Math.round(left * (r.conditions.length ? 0.3 : 1)); rules.push({ rule: i, sessions: x }); left -= x; });
  rules.push({ rule: -1, sessions: Math.round(off * 0.6) });
  const pagePaths = f.pages.length ? f.pages.map((p) => p.replace('*', 'payment')) : ['/', '/products', '/pricing', '/docs'];
  return {
    from: new Date(from).toISOString(), to: new Date(to).toISOString(),
    sessions: total, users: Math.round(total * 0.82), lastExposureAt: total ? new Date(hi - 90e3).toISOString() : null,
    values: [{ value: 'on', sessions: on, users: Math.round(on * 0.82) }, { value: 'off', sessions: off, users: Math.round(off * 0.82) }].filter((v) => v.sessions),
    series, bucket: bucket / 1000, rules: rules.filter((r) => r.sessions > 0),
    pages: pagePaths.map((path, i) => ({ path, sessions: Math.round(total / (i + 1.4)) })).filter((p) => p.sessions),
    breakdown: dims,
    health: [
      { value: 'on', sessions: on, errorSessions: Math.round(on * 0.021), failedSessions: Math.round(on * 0.034) },
      { value: 'off', sessions: off, errorSessions: Math.round(off * 0.018), failedSessions: Math.round(off * 0.031) },
    ].filter((h) => h.sessions),
  };
}

export function experimentResults(f: Flag, goals: Goal[], now: number, mde: number): ExperimentResults {
  const s = seedOf(f.id);
  const { start, end } = window(f, now);
  const keys = f.variants.map((v) => v.key);
  const days = f.startedAt ? Math.max(0, Math.ceil((end - start) / DAY)) : 0;
  const perDay = dailyUsers(f) * (f.audience.traffic / 100);
  // the control's base rate per goal, and each variant's lift on it
  const baseRate = (gi: number) => [0.041, 0.12, 0.07][gi % 3] * (0.8 + 0.4 * rnd(s, gi, 9));
  const lift = (k: number, gi: number) => (k === 0 ? 0 : [0.3, -0.04, 0.07][(k - 1 + gi) % 3]);
  const series: ExperimentResults['series'] = [];
  const users = keys.map(() => 0), conv = keys.map(() => 0);
  for (let d = 0; d < days; d++) {
    const day = new Date(start + d * DAY).toISOString().slice(0, 10);
    const v: Record<string, { users: number; converted: number }> = {};
    keys.forEach((k, i) => {
      const u = Math.round(perDay * (f.variants[i].weight / 100) * (0.7 + 0.6 * rnd(s, d, i)));
      const c = Math.round(u * baseRate(0) * (1 + lift(i, 0)) * (0.6 + 0.8 * rnd(s, d, i, 3)));
      users[i] += u; conv[i] += c;
      v[k] = { users: u, converted: c };
    });
    series.push({ day, variants: v });
  }
  const total = users.reduce((a, b) => a + b, 0);
  const rate = (id: string, name: string, kind: ExperimentMetric['kind'], higher: boolean, counts: number[], ns: number[]): ExperimentMetric => {
    const arms = keys.map((_, i) => ({ c: counts[i], n: ns[i] }));
    const ch = total ? chances(arms, higher, s + id.length) : { beat: keys.map(() => null), best: keys.map(() => null) };
    return {
      id, name, kind, format: 'rate', higherIsBetter: higher, tested: true,
      variants: keys.map((key, i): ExperimentVariantStat => {
        const [low, high] = wilson(arms[i].c, arms[i].n);
        const [u, ul, uh] = i === 0 ? [null, null, null] : uplift(arms[i].c, arms[i].n, arms[0].c, arms[0].n);
        return { key, n: arms[i].n, value: arms[i].n ? arms[i].c / arms[i].n : null, low, high, uplift: u, upliftLow: ul, upliftHigh: uh,
          pValue: i === 0 ? null : propTest(arms[i].c, arms[i].n, arms[0].c, arms[0].n), chanceToBeat: ch.beat[i], chanceBest: ch.best[i] };
      }),
    };
  };
  const mean = (id: string, name: string, kind: ExperimentMetric['kind'], format: ExperimentMetric['format'], higher: boolean, base: number, sd: number, drift: number[], tested = true): ExperimentMetric => ({
    id, name, kind, format, higherIsBetter: higher, tested,
    variants: keys.map((key, i) => {
      if (!users[i]) return { key, n: 0, value: null, low: null, high: null, uplift: null, upliftLow: null, upliftHigh: null, pValue: null, chanceToBeat: null, chanceBest: null };
      const v = base * (1 + drift[i]), se = sd / Math.sqrt(users[i]);
      const se0 = sd / Math.sqrt(users[0] || 1);
      const p = i === 0 ? null : 2 * (1 - normCdf(Math.abs(v - base) / Math.hypot(se, se0)));
      return { key, n: users[i], value: v, low: tested ? v - 1.96 * se : null, high: tested ? v + 1.96 * se : null, uplift: i === 0 ? null : drift[i],
        upliftLow: null, upliftHigh: null, pValue: tested ? p : null, chanceToBeat: null, chanceBest: null };
    }),
  });
  const goalName = (id: string | null) => goals.find((g) => g.id === id)?.name ?? 'Deleted goal';
  const convOf = (gi: number) => (gi === 0 ? conv : users.map((u, i) => Math.round(u * baseRate(gi) * (1 + lift(i, gi)))));
  const primary = f.goals.primary ? rate(f.goals.primary, goalName(f.goals.primary), 'goal', true, convOf(0), users) : null;
  const secondary = f.goals.secondary.map((g, i) => rate(g, goalName(g), 'goal', true, convOf(i + 1), users));
  const value = f.goals.value
    ? mean('value', `${goalName(f.goals.value.goal)}: ${f.goals.value.field.slice('props.'.length)} per user`, 'value', 'number', true, 3.1, 24, keys.map((_, i) => (i ? 0.11 : 0)))
    : null;
  const small = (i: number, d: number) => (i ? d * (rnd(s, i, d * 100) - 0.4) : 0);
  const guardrails: ExperimentMetric[] = [
    rate('errors', 'Users with a JavaScript error', 'guardrail', false, users.map((u, i) => Math.round(u * 0.022 * (1 + small(i, 0.2)))), users),
    rate('failed_requests', 'Users with a failed request', 'guardrail', false, users.map((u, i) => Math.round(u * 0.035 * (1 + small(i, 0.2)))), users),
    rate('rage_clicks', 'Users with rage clicks', 'guardrail', false, users.map((u, i) => Math.round(u * 0.011 * (1 + small(i, 0.3)))), users),
    rate('bounce', 'Bounce rate (sessions with one page)', 'guardrail', false, users.map((u, i) => Math.round(u * 1.3 * 0.38 * (1 + small(i, 0.1)))), users.map((u) => Math.round(u * 1.3))),
    mean('pages', 'Pages per session', 'guardrail', 'number', true, 3.4, 2.6, keys.map((_, i) => small(i, 0.08))),
    mean('duration', 'Session duration', 'guardrail', 'seconds', true, 162, 190, keys.map((_, i) => small(i, 0.1))),
    mean('lcp', 'Largest Contentful Paint (p75)', 'guardrail', 'ms', false, 2140, 0, keys.map((_, i) => small(i, 0.05)), false),
    mean('inp', 'Interaction to Next Paint (p75)', 'guardrail', 'ms', false, 180, 0, keys.map((_, i) => small(i, 0.1)), false),
    mean('cls', 'Cumulative Layout Shift (p75)', 'guardrail', 'score', false, 0.06, 0, keys.map((_, i) => small(i, 0.2)), false),
  ].map((m) => (m.tested ? m : { ...m, higherIsBetter: false }));

  let status: ExperimentResults['status'] = 'running';
  let leader: string | null = null;
  if (!total) status = 'no_data';
  else if (users.some((u) => u < 100) || days < 7) status = 'too_early';
  if (primary && total) {
    const vs = primary.variants;
    leader = vs.reduce((b, x) => ((x.value ?? -1) > (b.value ?? -1) ? x : b), vs[0]).key;
    if (status === 'running') {
      const others = vs.slice(1);
      if (others.some((x) => (x.pValue ?? 1) < 0.05 && (x.uplift ?? 0) > 0)) status = 'winner';
      else if (others.every((x) => (x.pValue ?? 1) < 0.05 && (x.uplift ?? 0) < 0)) status = 'loser';
    }
  }
  const baseline = primary?.variants[0].value ?? null;
  const perVariant = baseline ? sampleSize(baseline, mde) : null;
  let daysLeft: number | null = null;
  if (perVariant && total && days) {
    const worst = Math.max(...users.map((u) => (u >= perVariant ? 0 : (perVariant - u) / (u / days))));
    daysLeft = Number.isFinite(worst) ? Math.ceil(worst) : null;
  }
  const recs = total ? listRecordings(now - 7 * DAY, now, undefined, keys.length * 6).recordings.map((r) => r.sessionId) : [];
  const recordings = Object.fromEntries(keys.map((k, i) => [k, recs.filter((_, j) => j % keys.length === i)]));
  const breakdown: ExperimentResults['breakdown'] = [
    { dimension: 'device', keys: ['desktop', 'mobile', 'tablet'], w: [0.58, 0.37, 0.05], m: [1.1, 0.85, 0.9] },
    { dimension: 'browser', keys: ['Chrome', 'Safari', 'Firefox', 'Edge'], w: [0.55, 0.28, 0.1, 0.07], m: [1, 0.95, 1.1, 1] },
    { dimension: 'country', keys: ['US', 'SE', 'GB', 'DE', 'CA'], w: [0.44, 0.18, 0.14, 0.13, 0.11], m: [1.05, 1, 0.9, 0.95, 1.1] },
  ].map(({ dimension, keys: ks, w, m }) => ({
    dimension: dimension as 'device' | 'browser' | 'country',
    rows: ks.map((key, j) => ({ key, variants: Object.fromEntries(keys.map((k, i) => {
      const u = Math.round(users[i] * w[j]);
      return [k, { users: u, converted: Math.min(u, Math.round(conv[i] * w[j] * m[j] * (i && j === 1 ? 0.8 : 1))) }];
    })) })),
  }));
  const weights = f.variants.map((v) => v.weight / 100);
  const chi = users.reduce((a, u, i) => a + (total ? (u - total * weights[i]) ** 2 / (total * weights[i] || 1) : 0), 0);
  const srmP = Math.exp(-chi / 2); // close enough for a mock
  return {
    from: new Date(start).toISOString(), to: new Date(end).toISOString(), clamped: false, status, leader,
    variants: f.variants.map((v, i) => ({ key: v.key, name: v.name ?? v.key, weight: v.weight, users: users[i], sessions: Math.round(users[i] * 1.3) })),
    excludedUsers: Math.round(total * 0.004),
    srm: { pValue: srmP, mismatch: total >= 100 && srmP < 0.001 },
    primary, secondary, value, guardrails, series, breakdown,
    sampleSize: { mde, baseline, perVariant, daysLeft },
    recordings,
  };
}

// ---------------------------------------------------------------- the routes

const KEY = /^[a-z0-9_-]{1,60}$/;
function check(input: Partial<FlagInput>, kind: Flag['kind']) {
  if (input.key !== undefined && !KEY.test(input.key)) throw new FlagError(400, 'The key must be 1-60 lowercase letters, digits, - or _');
  if (input.name !== undefined && (!input.name.trim() || input.name.length > 120)) throw new FlagError(400, 'The name must be 1-120 characters');
  if (input.variants && kind === 'experiment') {
    if (input.variants.length < 2 || input.variants.length > 5) throw new FlagError(400, 'An experiment has 2-5 variants');
    if (input.variants.reduce((a, v) => a + v.weight, 0) !== 100) throw new FlagError(400, 'The variant weights must add up to 100');
    if (new Set(input.variants.map((v) => v.key)).size !== input.variants.length) throw new FlagError(400, 'Variant keys must be unique');
  }
}

export function flagsApi(list: Flag[], goals: Goal[], method: string, id: string | undefined, action: string | undefined, body: unknown,
  q: { from: number; to: number; kind?: string; mde?: string }, email: string, save: () => void): unknown {
  const now = Date.now();
  const input = (body ?? {}) as Partial<FlagInput> & { url?: string; variant?: string };
  if (!id && method === 'GET') return list.filter((f) => !q.kind || f.kind === q.kind);
  if (!id && method === 'POST') {
    const kind = input.kind === 'experiment' ? 'experiment' : 'flag';
    check(input, kind);
    if (!input.key || !input.name) throw new FlagError(400, 'A flag needs a key and a name');
    if (list.some((f) => f.key === input.key)) throw new FlagError(409, `The key “${input.key}” is already used`);
    const at = new Date(now).toISOString();
    const f: Flag = {
      kind, key: input.key, name: input.name.trim(), description: input.description ?? '', status: input.status ?? 'draft', pages: input.pages ?? [],
      variants: input.variants ?? (kind === 'flag' ? [{ key: 'off', weight: 0, changes: [] }, { key: 'on', weight: 0, changes: [] }] : [{ key: 'control', weight: 50, changes: [] }, { key: 'b', weight: 50, changes: [] }]),
      rules: input.rules ?? [], audience: input.audience ?? { conditions: [], traffic: 100 }, unit: input.unit ?? 'visitor',
      goals: input.goals ?? { primary: null, secondary: [], value: null }, winner: null,
      id: crypto.randomUUID(), createdBy: email, updatedBy: email, createdAt: at, updatedAt: at,
      startedAt: input.status === 'active' ? at : null, endedAt: null,
    };
    list.unshift(f); save();
    return f;
  }
  const f = list.find((x) => x.id === id);
  if (!f) throw new FlagError(404, 'Flag not found');
  if (!action && method === 'GET') return f;
  if (!action && method === 'PATCH') {
    check(input, f.kind);
    if (input.key && input.key !== f.key && list.some((x) => x.key === input.key)) throw new FlagError(409, `The key “${input.key}” is already used`);
    const at = new Date(now).toISOString();
    Object.assign(f, Object.fromEntries(Object.entries(input).filter(([k, v]) => v !== undefined && k !== 'kind')), { updatedAt: at, updatedBy: email });
    if (f.status === 'active' && !f.startedAt) f.startedAt = at;
    if (f.status === 'completed' && !f.endedAt) f.endedAt = at;
    save();
    return f;
  }
  if (!action && method === 'DELETE') { list.splice(list.indexOf(f), 1); save(); return { ok: true }; }
  if (action === 'usage') return flagUsage(f, q.from, q.to, now);
  if (action === 'results') return experimentResults(f, goals, now, Math.min(1, Math.max(0.01, Number(q.mde) || 0.1)));
  if (action === 'editor' && method === 'POST') {
    const token = `mock.${f.id.slice(0, 8)}`;
    const target = input.url || 'https://shop.acme.dev/';
    return { url: `${target.split('#')[0]}#wgo-editor=${token}`, token, expiresAt: new Date(now + 3600e3).toISOString() } satisfies FlagEditorLink;
  }
  if (action === 'ship' && method === 'POST') {
    if (f.kind !== 'experiment') throw new FlagError(400, 'Only experiments can be shipped');
    if (!f.variants.some((v) => v.key === input.variant)) throw new FlagError(400, 'Unknown variant');
    const at = new Date(now).toISOString();
    Object.assign(f, { status: 'completed', winner: input.variant, endedAt: f.endedAt ?? at, updatedAt: at, updatedBy: email });
    save();
    return f;
  }
  throw new FlagError(404, 'Not found');
}
