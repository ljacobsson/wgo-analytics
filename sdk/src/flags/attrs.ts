import { jwtClaims } from '../identity'
import { pagePath } from '../util'

/**
 * What flag rules can ask about the visitor, all read in the browser (backend/src/contract.ts FLAG_FIELDS):
 * the page (url, path, query.<name>, referrer, utm_*), the device (device, browser, os, language, timezone,
 * screenWidth), the country (from GET /flags/config), who they are (userId, jwt.<claim path>: the claims of the JWTs
 * the app keeps in storage or a readable cookie, or sends as Authorization), the request headers the page sends to its
 * APIs (header.<name>), cookie.<name>, storage.<key> and newVisitor / release / environment.
 */

export interface Visitor {
  /** request headers the page sent (lower-cased), kept for the tab so later pages have them before their first call */
  headers: Record<string, string>
  /** the bearer token the page last sent */
  token?: string
  country?: string
  userId?: string
  newVisitor: boolean
  release?: string
  environment?: string
}

/** The same classes as the backend's (backend/src/lib/ua.ts), so rules use the dashboard's names. */
export function uaInfo(ua: string): { browser: string; os: string; device: string } {
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Other'
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'Other'
  const device = /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua)) ? 'tablet' : /Mobi|iPhone|iPod/.test(ua) ? 'mobile' : 'desktop'
  return { browser, os, device }
}

const JWT = /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]*/g
const MAX_VALUE = 65536

/**
 * The claims of every unexpired JWT the page holds: in localStorage, sessionStorage, readable cookies and the
 * Authorization header it sends (that one wins: it's the token the app actually uses).
 */
export function claims(token?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const look = (s: string | null) => {
    if (!s || s.length > MAX_VALUE) return
    for (const m of s.match(JWT) || []) Object.assign(out, jwtClaims(m))
  }
  for (const k of ['localStorage', 'sessionStorage'] as const) {
    try {
      const st = window[k]
      for (let i = 0; i < st.length; i++) look(st.getItem(st.key(i)!))
    } catch { /* storage disabled */ }
  }
  try { look(document.cookie) } catch { /* sandboxed */ }
  if (token) Object.assign(out, jwtClaims(token))
  return out
}

/** A value at a path: the whole key first (claims like "cognito:groups" or "https://x.dev/roles"), then the longest
 * key that is a prefix of it, and so on down ({ "a.b": { c } } for "a.b.c"). */
export function at(o: unknown, path: string): unknown {
  if (o == null || typeof o !== 'object') return undefined
  const r = o as Record<string, unknown>
  if (path in r) return r[path]
  for (let i = path.lastIndexOf('.'); i > 0; i = path.lastIndexOf('.', i - 1)) {
    const k = path.slice(0, i)
    if (k in r) return at(r[k], path.slice(i + 1))
  }
  return undefined
}

const parse = (s: string | null): unknown => {
  if (s == null) return undefined
  try { return JSON.parse(s) } catch { return s }
}

function cookie(name: string): string | undefined {
  try {
    for (const p of document.cookie.split(';')) {
      const i = p.indexOf('=')
      if (i > 0 && p.slice(0, i).trim() === name) return decodeURIComponent(p.slice(i + 1).trim())
    }
  } catch { /* sandboxed */ }
  return undefined
}

function storage(key: string): unknown {
  for (const k of ['localStorage', 'sessionStorage'] as const) {
    try {
      const st = window[k]
      const whole = st.getItem(key)
      if (whole !== null) return whole
      // storage.<key>.<json path>
      for (let i = key.indexOf('.'); i > 0; i = key.indexOf('.', i + 1)) {
        const v = st.getItem(key.slice(0, i))
        if (v !== null) return at(parse(v), key.slice(i + 1))
      }
    } catch { /* storage disabled */ }
  }
  return undefined
}

function query(name: string): string | undefined {
  try {
    const q = new URLSearchParams(location.search).get(name)
    if (q !== null) return q
    const h = location.hash.indexOf('?')
    return h >= 0 ? new URLSearchParams(location.hash.slice(h + 1)).get(name) ?? undefined : undefined
  } catch { return undefined }
}

/** Reads fields for the current page; JWT claims are read once per call of `reader` (they change on login). */
export function reader(v: Visitor): (field: string) => unknown {
  let jwt: Record<string, unknown> | undefined
  let ua: ReturnType<typeof uaInfo> | undefined
  const nav = () => (ua ??= uaInfo(navigator.userAgent))
  return (field) => {
    const dot = field.indexOf('.')
    const pre = dot > 0 ? field.slice(0, dot) : ''
    const rest = field.slice(dot + 1)
    switch (pre) {
      case 'jwt': return at((jwt ??= claims(v.token)), rest)
      case 'header': return v.headers[rest.toLowerCase()]
      case 'cookie': return cookie(rest)
      case 'storage': return storage(rest)
      case 'query': return query(rest)
    }
    switch (field) {
      case 'url': return location.href
      case 'path': return pagePath()
      case 'referrer': return document.referrer || undefined
      case 'device': return nav().device
      case 'browser': return nav().browser
      case 'os': return nav().os
      case 'language': return navigator.language
      case 'timezone': try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined }
      case 'screenWidth': return screen.width
      case 'country': return v.country
      case 'userId': return v.userId
      case 'newVisitor': return v.newVisitor ? 'true' : 'false'
      case 'release': return v.release
      case 'environment': return v.environment
    }
    if (field.startsWith('utm_')) return query(field)
    return undefined
  }
}
