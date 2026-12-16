import type { FlagCond, PublicFlag } from '../types'
import { sha256 } from './sha256'

/**
 * Deciding which variant of a flag or experiment a visitor gets (backend/src/contract.ts describes the rules).
 *
 * Conditions use the dashboard's filter operators plus in / not_in / regex / semver_*. An array value (a JWT's
 * `groups`) matches when any element does; negated operators when none does. Hashed conditions (`h`, private fields)
 * compare sha256(salt \n lower(trim(value))). Bucketing hashes the flag id with the visitor's unit (anon id or user
 * id), so a visitor keeps their bucket, and a bigger rollout only adds visitors.
 */

const NUM = /^\s*-?\d+(\.\d+)?\s*$/
const NEGATED = new Set(['neq', 'not_contains', 'not_in', 'not_set'])

function semver(a: string, b: string): number {
  const p = (s: string) => s.replace(/^v/i, '').split(/[.+-]/).map((x) => (NUM.test(x) ? Number(x) : 0))
  const x = p(a), y = p(b)
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

/** One value against a positive form of the operator. */
function one(op: string, text: string, c: FlagCond, salt: string): boolean {
  const lower = text.toLowerCase()
  const v = c.v ?? ''
  const cmp = c.h ? sha256(`${salt}\n${text.trim().toLowerCase()}`) : text
  switch (op) {
    case 'eq': return cmp === v
    case 'in': return !!c.vs?.includes(cmp)
    case 'contains': return lower.includes(v.toLowerCase())
    case 'starts_with': return lower.startsWith(v.toLowerCase())
    case 'ends_with': return lower.endsWith(v.toLowerCase())
    case 'set': return text !== ''
    case 'regex': try { return new RegExp(v, 'i').test(text) } catch { return false }
    case 'semver_gt': return semver(text, v) > 0
    case 'semver_gte': return semver(text, v) >= 0
    case 'semver_lt': return semver(text, v) < 0
    case 'semver_lte': return semver(text, v) <= 0
    default: {
      // gt / gte / lt / lte: numbers when the rule's value is one, else text order (ISO dates work)
      const numeric = NUM.test(v)
      const a: number | string = numeric ? (NUM.test(text) ? Number(text) : NaN) : text
      const b: number | string = numeric ? Number(v) : v
      if (typeof a === 'number' && Number.isNaN(a)) return false
      return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b
    }
  }
}

const POSITIVE: Record<string, string> = { neq: 'eq', not_contains: 'contains', not_in: 'in', not_set: 'set' }

export function test(c: FlagCond, get: (field: string) => unknown, salt: string): boolean {
  const raw = get(c.f)
  const list = (Array.isArray(raw) ? raw : [raw])
    .filter((x) => x !== undefined && x !== null)
    .map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x)))
  const neg = NEGATED.has(c.o)
  const op = neg ? POSITIVE[c.o] : c.o
  const any = list.some((t) => one(op, t, c, salt))
  return neg ? !any : any
}

export const all = (cs: FlagCond[], get: (field: string) => unknown, salt: string) => cs.every((c) => test(c, get, salt))

/** A stable number in [0, 1) for this flag, purpose and unit. */
export const bucket = (flag: string, what: string, unit: string) => parseInt(sha256(`${flag}:${what}:${unit}`).slice(0, 8), 16) / 2 ** 32

/** What a visitor gets: a variant key and the rule that decided (-1: none), or null when they don't take part. */
export interface Decision { variant: string; rule: number }

/**
 * A flag: the first rule whose conditions match decides; `rollout` % of those visitors get `on`, the rest `off`.
 * No rule matches: `off`. A user-bucketed flag without a user id: `off`.
 */
export function decideFlag(f: PublicFlag, get: (field: string) => unknown, unit: string | undefined): Decision {
  for (let i = 0; i < f.r.length; i++) {
    const r = f.r[i]
    if (!all(r.c, get, f.s)) continue
    return { variant: unit && bucket(f.id, 'r', unit) < r.p / 100 ? 'on' : 'off', rule: i }
  }
  return { variant: 'off', rule: -1 }
}

/**
 * An experiment: visitors matching the audience, within its traffic %, take part. A completed one serves its winner.
 * Then a sticky earlier assignment (if the variant still exists), a rule that pins a variant (to its rollout % of the
 * matching visitors), else the weights.
 */
export function decideExperiment(f: PublicFlag, get: (field: string) => unknown, unit: string | undefined, sticky?: string): Decision | null {
  if (!unit || !f.a || !all(f.a.c, get, f.s) || bucket(f.id, 'a', unit) >= f.a.p / 100) return null
  if (f.win) return { variant: f.win, rule: -1 }
  if (sticky && f.v.some((v) => v.k === sticky)) return { variant: sticky, rule: -1 }
  for (let i = 0; i < f.r.length; i++) {
    const r = f.r[i]
    if (r.v && all(r.c, get, f.s) && bucket(f.id, 'r' + i, unit) < r.p / 100) return { variant: r.v, rule: i }
  }
  const x = bucket(f.id, 'v', unit) * 100
  let acc = 0
  for (const v of f.v) {
    acc += v.w
    if (x < acc) return { variant: v.k, rule: -1 }
  }
  return { variant: f.v[f.v.length - 1].k, rule: -1 }
}
