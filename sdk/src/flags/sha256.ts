/**
 * SHA-256 of a string (UTF-8), as hex. Synchronous: crypto.subtle is async and missing on http pages, and flags must
 * be decided before the page paints. Used for hashed rule values (backend/src/lib/flags.ts hashValue) and bucketing.
 */
const K = Array.from({ length: 64 }, (_, i) => {
  // the first 32 bits of the fractional parts of the cube roots of the first 64 primes
  let n = 2, c = 0
  for (;;) { let p = true; for (let d = 2; d * d <= n; d++) if (n % d === 0) { p = false; break } if (p && c++ === i) break; n++ }
  return (Math.cbrt(n) % 1) * 2 ** 32 | 0
})

export function sha256(s: string): string {
  const b = new TextEncoder().encode(s)
  const l = b.length
  const n = ((l + 9 + 63) >> 6) << 6
  const m = new Uint8Array(n)
  m.set(b)
  m[l] = 0x80
  const dv = new DataView(m.buffer)
  dv.setUint32(n - 4, l * 8)
  dv.setUint32(n - 8, Math.floor(l / 2 ** 29))
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const w = new Array<number>(64)
  const r = (x: number, k: number) => (x >>> k) | (x << (32 - k))
  for (let o = 0; o < n; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4)
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], c = w[i - 2]
      w[i] = (w[i - 16] + (r(a, 7) ^ r(a, 18) ^ (a >>> 3)) + w[i - 7] + (r(c, 17) ^ r(c, 19) ^ (c >>> 10))) | 0
    }
    let [a, bb, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) | 0
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + bb) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0
  }
  return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('')
}
