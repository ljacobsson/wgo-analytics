/** A random v4 UUID: `crypto.getRandomValues` when the app has it (a polyfill), else `Math.random`. */
export function uuid(): string {
  const b = new Uint8Array(16)
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto
  try {
    if (c?.getRandomValues) c.getRandomValues(b)
    else for (let i = 0; i < 16; i++) b[i] = (Math.random() * 256) | 0
  } catch {
    for (let i = 0; i < 16; i++) b[i] = (Math.random() * 256) | 0
  }
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  let h = ''
  for (let i = 0; i < 16; i++) h += (b[i] + 0x100).toString(16).slice(1)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** True when `s` contains one of the strings or matches one of the RegExps. */
export const matchesAny = (list: readonly (string | RegExp)[], s: string): boolean =>
  list.some((p) => (typeof p === 'string' ? s.includes(p) : (p.lastIndex = 0, p.test(s))))

/** UTF-8 length, without TextEncoder (not in every Hermes). */
export function byteLen(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xdc00 && d < 0xe000) {
        n += 4
        i++
      } else n += 3
    } else n += 3
  }
  return n
}

/** JSON that copes with what JSON can't hold: NaN, infinities and bigints become strings. Throws on cycles. */
export const encodeJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (typeof x === 'number' && !isFinite(x)) || typeof x === 'bigint' ? String(x) : x)

export const truncate = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s)

export const isError = (x: unknown): x is Error =>
  !!x && typeof x === 'object' && typeof (x as Error).message === 'string'
