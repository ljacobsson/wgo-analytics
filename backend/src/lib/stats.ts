/**
 * Statistics for experiment results (lib/flagStats.ts): pure functions, no dependencies.
 *
 * Rates (conversion, error share) use a two-proportion z-test, Wilson intervals, a delta-method interval on the
 * relative uplift and Beta(1 + conversions, 1 + misses) posteriors for the Bayesian chances. Means (pages per session,
 * value per user) use Welch's t-test. Sample ratio mismatch is a chi-square goodness-of-fit test.
 */

const Z95 = 1.959963984540054;
const Z80 = 0.8416212335729143;

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Wilson score interval of a rate. */
export function wilson(c: number, n: number): [number, number] | [null, null] {
  if (n <= 0) return [null, null];
  const p = c / n, z2 = Z95 * Z95;
  const mid = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (Z95 / (1 + z2 / n)) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

/** Two-sided p-value of a pooled two-proportion z-test. */
export function propTest(c1: number, n1: number, c0: number, n0: number): number | null {
  if (n1 <= 0 || n0 <= 0) return null;
  const p = (c1 + c0) / (n1 + n0);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n0));
  if (!se) return c1 / n1 === c0 / n0 ? 1 : 0;
  const z = (c1 / n1 - c0 / n0) / se;
  return 2 * (1 - normCdf(Math.abs(z)));
}

/** Relative uplift of rate 1 over rate 0 with a 95% interval (delta method on the log of the ratio). */
export function uplift(c1: number, n1: number, c0: number, n0: number): [number | null, number | null, number | null] {
  if (n1 <= 0 || n0 <= 0 || c0 <= 0) return [null, null, null];
  const p1 = c1 / n1, p0 = c0 / n0;
  const u = p1 / p0 - 1;
  if (c1 <= 0) return [u, null, null];
  const se = Math.sqrt((1 - p1) / c1 + (1 - p0) / c0);
  const l = Math.log(p1 / p0);
  return [u, Math.exp(l - Z95 * se) - 1, Math.exp(l + Z95 * se) - 1];
}

/** Seeded PRNG (mulberry32): results don't jitter between refreshes. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(r: () => number): number {
  let u = 0;
  while (!u) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

/** Gamma(shape, 1) draw (Marsaglia-Tsang). */
function gamma(k: number, r: () => number): number {
  if (k < 1) return gamma(k + 1, r) * Math.pow(r() || 1e-12, 1 / k);
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number, v: number;
    do { x = normal(r); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = r();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

const beta = (a: number, b: number, r: () => number) => { const x = gamma(a, r); return x / (x + gamma(b, r)); };

/**
 * Bayesian chances from Beta(1 + c, 1 + n - c) posteriors: of each variant beating the first (the control), and of
 * being the best of all. `higher`: whether a higher rate is better.
 */
export function chances(arms: Array<{ c: number; n: number }>, higher = true, draws = 20_000, seed = 42): { beat: (number | null)[]; best: number[] } {
  const r = rng(seed);
  const k = arms.length;
  const beat = new Array<number>(k).fill(0), best = new Array<number>(k).fill(0);
  for (let i = 0; i < draws; i++) {
    let top = 0, topV = -Infinity;
    const s = arms.map((a) => beta(1 + a.c, 1 + Math.max(0, a.n - a.c), r) * (higher ? 1 : -1));
    for (let j = 0; j < k; j++) {
      if (s[j] > topV) { topV = s[j]; top = j; }
      if (j > 0 && s[j] > s[0]) beat[j]++;
    }
    best[top]++;
  }
  return { beat: beat.map((b, j) => (j === 0 ? null : b / draws)), best: best.map((b) => b / draws) };
}

/** ln Γ(x) (Lanczos). */
function lnGamma(x: number): number {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  const t = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let s = 1.000000000190015;
  for (const c of g) s += c / ++y;
  return -t + Math.log((2.5066282746310005 * s) / x);
}

/** Regularized incomplete beta I_x(a, b) (Lentz's continued fraction, Numerical Recipes betacf). */
export function incBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x > (a + 1) / (a + b + 2)) return 1 - incBeta(1 - x, b, a);
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  const tiny = 1e-30, qab = a + b, qap = a + 1, qam = a - 1;
  const fix = (v: number) => (Math.abs(v) < tiny ? tiny : v);
  let c = 1, d = 1 / fix(1 - (qab * x) / qap), h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 / fix(1 + aa * d); c = fix(1 + aa / c); h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 / fix(1 + aa * d); c = fix(1 + aa / c);
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-12) break;
  }
  return (front * h) / a;
}

/** Two-sided p-value of Student's t with `df` degrees of freedom. */
export const tTwoSided = (t: number, df: number) => incBeta(df / (df + t * t), df / 2, 0.5);

export interface Moments { n: number; sum: number; sumSq: number }
export const mean = (m: Moments) => (m.n ? m.sum / m.n : null);
const variance = (m: Moments) => (m.n > 1 ? Math.max(0, (m.sumSq - (m.sum * m.sum) / m.n) / (m.n - 1)) : 0);

/** Welch's t-test of mean 1 vs mean 0: p-value and the 95% interval of each mean (normal approximation). */
export function welch(a: Moments, b: Moments): { p: number | null; ci: (m: Moments) => [number | null, number | null] } {
  const ci = (m: Moments): [number | null, number | null] => {
    const mu = mean(m);
    if (mu === null) return [null, null];
    const h = Z95 * Math.sqrt(variance(m) / m.n);
    return [mu - h, mu + h];
  };
  if (a.n < 2 || b.n < 2) return { p: null, ci };
  const va = variance(a) / a.n, vb = variance(b) / b.n;
  const se = Math.sqrt(va + vb);
  if (!se) return { p: mean(a) === mean(b) ? 1 : 0, ci };
  const t = (mean(a)! - mean(b)!) / se;
  const df = (va + vb) ** 2 / ((va * va) / (a.n - 1) + (vb * vb) / (b.n - 1));
  return { p: tTwoSided(t, df), ci };
}

/** Regularized lower incomplete gamma P(s, x) (series / continued fraction). */
export function incGamma(s: number, x: number): number {
  if (x <= 0) return 0;
  const gln = lnGamma(s);
  if (x < s + 1) {
    let sum = 1 / s, del = sum, ap = s;
    for (let i = 0; i < 500; i++) { ap++; del *= x / ap; sum += del; if (Math.abs(del) < Math.abs(sum) * 1e-12) break; }
    return sum * Math.exp(-x + s * Math.log(x) - gln);
  }
  let b = x + 1 - s, c = 1e30, d = 1 / b, h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - s);
    b += 2;
    d = an * d + b; if (Math.abs(d) < 1e-30) d = 1e-30;
    c = b + an / c; if (Math.abs(c) < 1e-30) c = 1e-30;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  return 1 - Math.exp(-x + s * Math.log(x) - gln) * h;
}

/** Chi-square goodness of fit of observed counts to expected shares (weights): the p-value. */
export function srm(observed: number[], weights: number[]): number {
  const total = observed.reduce((a, b) => a + b, 0);
  const wsum = weights.reduce((a, b) => a + b, 0);
  if (!total || !wsum || observed.length < 2) return 1;
  let x2 = 0, df = -1;
  observed.forEach((o, i) => {
    const e = (total * weights[i]) / wsum;
    if (e > 0) { x2 += (o - e) ** 2 / e; df++; }
  });
  return df > 0 ? 1 - incGamma(df / 2, x2 / 2) : 1;
}

/** Users per variant to detect a relative change `mde` of a baseline rate (two-sided 5%, 80% power). */
export function sampleSize(baseline: number, mde: number): number | null {
  if (!(baseline > 0 && baseline < 1) || !(mde > 0)) return null;
  const p2 = Math.min(0.9999, baseline * (1 + mde));
  const pbar = (baseline + p2) / 2;
  const n = (Z95 * Math.sqrt(2 * pbar * (1 - pbar)) + Z80 * Math.sqrt(baseline * (1 - baseline) + p2 * (1 - p2))) ** 2 / (p2 - baseline) ** 2;
  return Math.ceil(n);
}
