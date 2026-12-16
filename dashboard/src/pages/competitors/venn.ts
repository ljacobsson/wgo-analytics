/**
 * Area-proportional Venn layouts: every circle's area is the number of topics in its set, and every overlap's area the
 * number the sets share. Two circles can always be drawn exactly; three only as close as circles allow, so their
 * places are searched for the layout whose seven regions come closest to the counts.
 *
 * A region is a key of bits, one per set in order: '10' is in the first set only, '011' in the second and third.
 */

export interface Circle { x: number; y: number; r: number }
export interface Spot { x: number; y: number; clear: number } // clear: how far it is from the nearest circle's edge

const radius = (n: number) => Math.sqrt(Math.max(0, n) / Math.PI);

/** The area two circles share with their centres d apart. */
export function lens(r1: number, r2: number, d: number): number {
  if (r1 <= 0 || r2 <= 0 || d >= r1 + r2) return 0;
  if (d <= Math.abs(r1 - r2)) return Math.PI * Math.min(r1, r2) ** 2;
  const a = r1 * r1 * Math.acos((d * d + r1 * r1 - r2 * r2) / (2 * d * r1));
  const b = r2 * r2 * Math.acos((d * d + r2 * r2 - r1 * r1) / (2 * d * r2));
  return a + b - 0.5 * Math.sqrt((-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2));
}

/**
 * How far apart two circles go for them to share the given area. Sharing nothing leaves a gap between them; one inside
 * the other sits off to a side, so the outer one's crescent has room for its count.
 */
export function distanceFor(r1: number, r2: number, shared: number): number {
  if (r1 <= 0 || r2 <= 0) return 0;
  const most = Math.PI * Math.min(r1, r2) ** 2;
  if (shared <= 0) return (r1 + r2) * 1.12;
  if (shared >= most - 1e-9) return Math.abs(r1 - r2) * 0.8;
  let lo = Math.abs(r1 - r2), hi = r1 + r2;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (lens(r1, r2, mid) > shared) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Two sets of sizes a and b sharing ab (a and b include ab). */
export function layout2(a: number, b: number, ab: number): Circle[] {
  const r1 = radius(a), r2 = radius(b);
  const d = distanceFor(r1, r2, Math.min(ab, a, b));
  return [{ x: 0, y: 0, r: r1 }, { x: d, y: 0, r: r2 }];
}

const keyAt = (cs: Circle[], x: number, y: number) => cs.map((c) => (c.r > 0 && (x - c.x) ** 2 + (y - c.y) ** 2 < c.r * c.r ? '1' : '0')).join('');

/**
 * Three sets, from the count in each of the seven regions (keys '100' … '111'). Starts from the triangle the pairwise
 * overlaps call for and moves the second and third circles while the regions' areas get closer to their counts.
 */
export function layout3(counts: Record<string, number>): Circle[] {
  const n = (k: string) => counts[k] ?? 0;
  const set = (i: number) => Object.keys(counts).filter((k) => k[i] === '1').reduce((s, k) => s + n(k), 0);
  const pair = (i: number, j: number) => Object.keys(counts).filter((k) => k[i] === '1' && k[j] === '1').reduce((s, k) => s + n(k), 0);
  const r = [radius(set(0)), radius(set(1)), radius(set(2))];
  const d01 = distanceFor(r[0], r[1], pair(0, 1)), d02 = distanceFor(r[0], r[2], pair(0, 2)), d12 = distanceFor(r[1], r[2], pair(1, 2));
  // circle 0 at the origin, circle 1 along x, circle 2 below them (the triangle, squeezed when the distances can't make one)
  let x2 = d01 > 1e-9 ? (d01 * d01 + d02 * d02 - d12 * d12) / (2 * d01) : 0;
  x2 = Math.max(-d02, Math.min(d02, x2));
  const start = [d01, x2, Math.sqrt(Math.max(0, d02 * d02 - x2 * x2)) || (d02 ? 0 : 0.001)];
  const total = set(0) + set(1) + set(2);
  if (!total) return r.map((rr) => ({ x: 0, y: 0, r: rr }));

  // the regions' areas, counted on a grid over a box every position can fit in
  const big = Math.max(...r), reach = r[0] + 2 * big * 1.2 + 0.5, N = 90, step = (2 * reach) / N;
  const circles = (p: number[]): Circle[] => [{ x: 0, y: 0, r: r[0] }, { x: p[0], y: 0, r: r[1] }, { x: p[1], y: p[2], r: r[2] }];
  const loss = (p: number[]) => {
    const cs = circles(p), area: Record<string, number> = {};
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
      const k = keyAt(cs, -reach + (i + 0.5) * step, -reach + (j + 0.5) * step);
      if (k !== '000') area[k] = (area[k] ?? 0) + step * step;
    }
    let e = 0;
    for (const k of ['100', '010', '001', '110', '101', '011', '111']) e += ((area[k] ?? 0) - n(k)) ** 2;
    return e;
  };
  // a pattern search: try a step each way on each coordinate, keep what helps, halve the step when nothing does
  let p = start, best = loss(p), s = big * 0.25;
  for (let it = 0; it < 400 && s > big * 0.004; it++) {
    let moved = false;
    for (let c = 0; c < 3; c++) for (const dir of [1, -1]) {
      const q = [...p]; q[c] += dir * s;
      const l = loss(q);
      if (l < best - 1e-12) { best = l; p = q; moved = true; }
    }
    if (!moved) s /= 2;
  }
  return circles(p);
}

/** Scales and moves the circles to fill a w × h box, leaving pad around them. */
export function fit(cs: Circle[], w: number, h: number, pad: { x: number; y: number }): Circle[] {
  const on = cs.filter((c) => c.r > 0);
  if (!on.length) return cs.map(() => ({ x: w / 2, y: h / 2, r: 0 }));
  const x0 = Math.min(...on.map((c) => c.x - c.r)), x1 = Math.max(...on.map((c) => c.x + c.r));
  const y0 = Math.min(...on.map((c) => c.y - c.r)), y1 = Math.max(...on.map((c) => c.y + c.r));
  const s = Math.min((w - 2 * pad.x) / (x1 - x0), (h - 2 * pad.y) / (y1 - y0));
  const ox = (w - (x1 - x0) * s) / 2 - x0 * s, oy = (h - (y1 - y0) * s) / 2 - y0 * s;
  return cs.map((c) => ({ x: ox + c.x * s, y: oy + c.y * s, r: c.r * s }));
}

/** For each region drawn, the point in it furthest from any circle's edge: where its count goes. */
export function spots(cs: Circle[], w: number, h: number, grid = 2): Record<string, Spot> {
  const out: Record<string, Spot> = {};
  for (let x = grid / 2; x < w; x += grid) for (let y = grid / 2; y < h; y += grid) {
    const k = keyAt(cs, x, y);
    if (!k.includes('1')) continue;
    const clear = Math.min(...cs.filter((c) => c.r > 0).map((c) => Math.abs(Math.hypot(x - c.x, y - c.y) - c.r)));
    if (!out[k] || clear > out[k].clear) out[k] = { x, y, clear };
  }
  return out;
}

/** Where a set's name goes: just outside its circle, away from the middle, and clear of the other circles. */
export function nameSpot(cs: Circle[], i: number, prefer: number): { x: number; y: number; angle: number } {
  const c = cs[i], on = cs.filter((o) => o.r > 0);
  const mx = on.reduce((s, o) => s + o.x, 0) / on.length, my = on.reduce((s, o) => s + o.y, 0) / on.length;
  const away = Math.hypot(c.x - mx, c.y - my) > c.r * 0.15 ? Math.atan2(c.y - my, c.x - mx) : prefer;
  // between pointing away from the middle and the preferred side (up, for the circles on top)
  const base = Math.atan2(Math.sin(away) + Math.sin(prefer), Math.cos(away) + Math.cos(prefer));
  const outside = (a: number) => {
    const x = c.x + (c.r + 8) * Math.cos(a), y = c.y + (c.r + 8) * Math.sin(a);
    return cs.every((o, j) => j === i || o.r <= 0 || Math.hypot(x - o.x, y - o.y) > o.r + 6);
  };
  for (let k = 0; k <= 18; k++) for (const a of k ? [base + k * 0.17, base - k * 0.17] : [base]) {
    if (outside(a)) return { x: c.x + (c.r + 8) * Math.cos(a), y: c.y + (c.r + 8) * Math.sin(a), angle: a };
  }
  // inside another circle: just inside its own top
  return { x: c.x, y: c.y - c.r + 18, angle: -Math.PI / 2 };
}
