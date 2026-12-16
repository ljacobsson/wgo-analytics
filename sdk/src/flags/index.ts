import type { Client } from '../client'
import type { FlagChange, FlagsConfig, PublicFlag, WireEvent } from '../types'
import { ls, memoryStore, on, pagePath } from '../util'
import { pathMatches } from '../glob'
import { Applier, type Keyed } from './apply'
import { reader, type Visitor } from './attrs'
import { decideExperiment, decideFlag, type Decision } from './eval'

/**
 * Entry of wgo-flags.js: feature flags and experiments, applied to the page with no code on the site. The main SDK
 * loads it when GET /replay/config says the project has some (`ff`), at once when the last page had some, or with a
 * visual editor / preview link (client.ts flagsEarly).
 *
 * The last config is kept (localStorage, unless cookieless), so a page applies its flags before it paints; the fresh
 * one from GET /flags/config replaces it. Every navigation, login (a token in storage, an Authorization header) and
 * request header the page sends decides again. A visitor exposed to a flag or experiment (the page matches and an
 * element its changes target is there) is reported once per session and value: `feature_flag` and
 * `experiment_exposure` custom events, which the dashboard's usage and results are computed from.
 */

type G = { __wgo?: { client: Client | null; fl?: FlagsApi; fs?: () => void } }

/** What the visual editor (sdk/src/editor) uses. */
export interface FlagsApi {
  flags(): PublicFlag[]
  visitor: Visitor
  /** what this visitor gets of a flag (null: not on this page, or not taking part) */
  decide(f: PublicFlag): Decision | null
  /** decide and apply everything again */
  refresh(): void
}

const CACHE = 'wgo:fc'
const STICKY = 'wgo:xa'
const SEEN = 'wgo:xs'
const FIRST = 'wgo:fv'
const HEADERS = 'wgo:hd'

const ss = {
  get: (k: string) => { try { return sessionStorage.getItem(k) } catch { return null } },
  set: (k: string, v: string) => { try { sessionStorage.setItem(k, v) } catch { /* disabled */ } },
}
const json = <T>(s: string | null, d: T): T => { try { return (s && JSON.parse(s)) || d } catch { return d } }
// only when it's there: a needless class mutation would look like the page reacting to a click (dead clicks)
const unhide = () => { try { const c = document.documentElement.classList; if (c.contains('wgo-af')) c.remove('wgo-af') } catch { /* no DOM */ } }

/** The flag a visual editor token is for (its payload is readable; the signature is checked by the backend). */
export function editedFlag(token: string | null): string | undefined {
  try { return token ? JSON.parse(atob(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))).f : undefined } catch { return undefined }
}

/** `key:variant` pairs of a preview link (#wgo-preview=new-nav:on,cta:b). */
export function previews(s: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  for (const p of (s ?? '').split(',')) {
    const i = p.lastIndexOf(':')
    if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim()
  }
  return out
}

/** The changes of a variant that apply on `path`. */
export const changesOn = (f: PublicFlag, variant: string, path: string): FlagChange[] =>
  f.v.find((v) => v.k === variant)?.c.filter((c) => !c.pages?.length || pathMatches(c.pages, path)) ?? []

export function start(cl: Client): () => void {
  const g = globalThis as G
  const { endpoint: ep, writeKey: k, debug } = cl.cfg
  const log = (...a: unknown[]) => { if (debug) console.debug('[wgo flags]', ...a) }
  const store = cl.cfg.cookieless ? memoryStore() : ls
  const applier = new Applier()
  const editing = editedFlag(ss.get('wgo:editor'))
  const preview = previews(ss.get('wgo:preview'))
  // a QA or editor tab: nothing it sees is a real visitor's exposure
  const quiet = !!editing || Object.keys(preview).length > 0
  let list: PublicFlag[] = json<FlagsConfig>(store.get(CACHE), { f: [] }).f
  let stopped = false
  const stops: (() => void)[] = []

  // first sight of this browser: new visitor for the rest of that session
  const sid = cl.session.peek()
  if (!store.get(FIRST)) store.set(FIRST, sid)
  const visitor: Visitor = {
    headers: { ...json<Record<string, string>>(cl.cfg.cookieless ? null : ss.get(HEADERS), {}), ...cl.hd },
    token: cl.tok,
    country: json<FlagsConfig>(store.get(CACHE), { f: [] }).c,
    newVisitor: store.get(FIRST) === sid,
    release: cl.cfg.release,
    environment: cl.cfg.environment,
  }

  /** this page's decisions, by flag id */
  let decided = new Map<string, { f: PublicFlag; d: Decision; selectors: string[] }>()
  let redirected = false

  const decide = (f: PublicFlag, get: (field: string) => unknown): Decision | null => {
    if (preview[f.key] && f.v.some((v) => v.k === preview[f.key])) return { variant: preview[f.key], rule: -1 }
    if (f.pg.length && !pathMatches(f.pg, pagePath())) return null
    const unit = f.u ? cl.session.uid : cl.session.aid
    if (!f.x) return decideFlag(f, get, unit)
    const st = json<Record<string, [string, string]>>(store.get(STICKY), {})
    const prev = st[f.id]?.[0] === unit ? st[f.id][1] : undefined
    const d = decideExperiment(f, get, unit, prev)
    if (d && !f.win && d.variant !== prev && unit) { st[f.id] = [unit, d.variant]; store.set(STICKY, JSON.stringify(st)) }
    return d
  }

  /** Reports the visitors who saw a flag's element on this page: once per session and value. */
  const expose = () => {
    if (quiet || stopped) return
    const s = cl.session.peek()
    const seen = json<Record<string, string>>(store.get(SEEN), {})
    let changed = false
    for (const [id, x] of decided) {
      const mark = `${s}|${x.d.variant}`
      if (x.f.win || seen[id] === mark) continue
      let there = !x.selectors.length
      for (const sel of x.selectors) { try { if (document.querySelector(sel)) { there = true; break } } catch { /* invalid */ } }
      if (!there) continue
      const props = x.f.x
        ? { experiment_id: id, experiment_key: x.f.key, variant: x.d.variant }
        : { flag_id: id, flag_key: x.f.key, value: x.d.variant, rule: x.d.rule }
      if (cl.emit('custom', { name: x.f.x ? 'experiment_exposure' : 'feature_flag', props })) { seen[id] = mark; changed = true }
    }
    if (changed) store.set(SEEN, JSON.stringify(seen))
  }
  applier.after = expose

  const evaluate = () => {
    if (stopped) return
    visitor.userId = cl.session.uid
    visitor.token = cl.tok
    const get = reader(visitor)
    const path = pagePath()
    const next = new Map<string, { f: PublicFlag; d: Decision; selectors: string[] }>()
    const changes: Keyed[] = []
    let go: string | undefined
    for (const f of list) {
      if (f.id === editing) continue // the editor shows that one
      let d: Decision | null = null
      try { d = decide(f, get) } catch (e) { log('could not decide', f.key, e) }
      if (!d) continue
      // exposure: an element any variant changes is on the page (the control's visitors are counted the same way)
      const selectors = [...new Set(f.v.flatMap((v) => changesOn(f, v.k, path)).map((c) => c.selector).filter((s): s is string => !!s))]
      next.set(f.id, { f, d, selectors })
      for (const c of changesOn(f, d.variant, path)) {
        if (c.type === 'redirect') go ??= c.value
        else changes.push({ key: `${f.id}/${c.id}`, c })
      }
    }
    decided = next
    log('decided', [...next.values()].map((x) => `${x.f.key}=${x.d.variant}`).join(', ') || 'nothing')
    applier.set(changes)
    unhide()
    if (go && !redirected) redirect(go)
  }

  /** A split-URL test: report the exposure, then go to the variant's page (same site, the query string kept). */
  const redirect = (to: string) => {
    let u: URL
    try { u = new URL(to, location.href) } catch { return }
    if (u.origin !== location.origin || u.pathname === location.pathname) return
    if (!u.search && location.search) u.search = location.search
    redirected = true
    expose()
    const goTo = () => location.replace(u.href)
    cl.flush().then(goTo, goTo)
    setTimeout(goTo, 300)
  }

  // visitors move, log in and start sending headers: decide again (debounced: an app sends many requests)
  let pending = 0
  const later = () => { if (!pending) pending = setTimeout(() => { pending = 0; evaluate() }, 0) as unknown as number }
  cl.onHd = () => {
    Object.assign(visitor.headers, cl.hd)
    if (!cl.cfg.cookieless) ss.set(HEADERS, JSON.stringify(visitor.headers))
    later()
  }
  let lastPath = pagePath()
  const onEvent = (e: WireEvent) => {
    if (e.t === 'pageview' && pagePath() !== lastPath) { lastPath = pagePath(); redirected = false; evaluate() }
    else if (e.t === 'identify') later()
  }
  cl.subs.push(onEvent)
  stops.push(
    on(window, 'popstate', () => setTimeout(() => { if (pagePath() !== lastPath) { lastPath = pagePath(); evaluate() } }, 0)),
    on(window, 'storage', later),
  )

  if (list.length) evaluate()
  fetch(`${ep}/flags/config?k=${encodeURIComponent(k)}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((c: FlagsConfig | null) => {
      if (stopped || !c) return unhide()
      list = c.f ?? []
      visitor.country = c.c
      store.set(CACHE, JSON.stringify(c))
      log(list.length, 'active flags and experiments')
      evaluate()
    })
    .catch(unhide)

  g.__wgo!.fl = { flags: () => list, visitor, decide: (f) => decide(f, reader(visitor)), refresh: evaluate }

  return () => {
    stopped = true
    applier.stop()
    stops.forEach((f) => f())
    cl.subs = cl.subs.filter((f) => f !== onEvent)
    cl.onHd = undefined
  }
}

const g = (globalThis as G).__wgo
const cl = g?.client
if (g && cl && !g.fs) {
  try {
    const stop = start(cl)
    g.fs = () => { g.fs = g.fl = undefined; stop() }
  } catch (e) {
    unhide()
    if (cl.cfg.debug) console.debug('[wgo flags] failed to start', e)
  }
}
