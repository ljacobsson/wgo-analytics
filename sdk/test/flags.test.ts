import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '../src/index'
import type { Client } from '../src/client'
import { Applier, cssOf, sanitize } from '../src/flags/apply'
import { at, claims, reader, uaInfo, type Visitor } from '../src/flags/attrs'
import { bucket, decideExperiment, decideFlag, test as cond } from '../src/flags/eval'
import { editedFlag, previews, start } from '../src/flags/index'
import { sha256 } from '../src/flags/sha256'
import type { FlagCond, PublicFlag } from '../src/types'
import { cfg, eventsOf, mockFetch } from './helpers'

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); document.head.innerHTML = ''; document.body.innerHTML = ''
  document.cookie.split(';').forEach((c) => { document.cookie = c.split('=')[0] + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT' })
  history.replaceState(null, '', '/')
})
afterEach(() => { A.shutdown(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: object) => `eyJhbGciOiJIUzI1NiJ9.${b64(claims)}.sig`
const hash = (salt: string, v: string) => createHash('sha256').update(`${salt}\n${v.trim().toLowerCase()}`).digest('hex')
const visitor = (over: Partial<Visitor> = {}): Visitor => ({ headers: {}, newVisitor: false, ...over })
const flag = (over: Partial<PublicFlag> = {}): PublicFlag => ({ id: 'f1', key: 'beta', s: 'salt', pg: [], v: [{ k: 'off', w: 0, c: [] }, { k: 'on', w: 0, c: [] }], r: [], ...over })

describe('sha256', () => {
  it('matches node', () => {
    for (const s of ['', 'abc', 'salt\nada@shop.test', 'ü'.repeat(70)]) expect(sha256(s)).toBe(createHash('sha256').update(s).digest('hex'))
  })
})

describe('visitor attributes', () => {
  it('reads JWT claims from storage, cookies and the Authorization header', () => {
    localStorage.setItem('auth', JSON.stringify({ idToken: jwt({ email: 'ada@shop.test', 'cognito:groups': ['beta', 'staff'], org: { id: 'o1' } }) }))
    document.cookie = `t=${jwt({ plan: 'pro' })}`
    sessionStorage.setItem('old', jwt({ email: 'old@shop.test', exp: 1 })) // expired: ignored
    const c = claims(jwt({ role: 'admin' }))
    expect(c).toMatchObject({ email: 'ada@shop.test', plan: 'pro', role: 'admin' })
    const get = reader(visitor({ token: jwt({ username: 'ada' }) }))
    expect(get('jwt.email')).toBe('ada@shop.test')
    expect(get('jwt.username')).toBe('ada')
    expect(get('jwt.cognito:groups')).toEqual(['beta', 'staff'])
    expect(get('jwt.org.id')).toBe('o1')
  })

  it('walks paths with dotted keys', () => {
    expect(at({ 'https://x.dev/roles': ['a'] }, 'https://x.dev/roles')).toEqual(['a'])
    expect(at({ 'a.b': { c: 1 } }, 'a.b.c')).toBe(1)
    expect(at({ a: { b: 2 } }, 'a.b')).toBe(2)
    expect(at({ a: 1 }, 'a.b')).toBeUndefined()
  })

  it('reads headers, cookies, storage, the query and the device', () => {
    localStorage.setItem('prefs', JSON.stringify({ theme: 'dark' }))
    localStorage.setItem('plain', 'yes')
    document.cookie = 'plan=pro'
    history.replaceState(null, '', '/app?ref=mail&utm_source=news')
    const get = reader(visitor({ headers: { 'x-tenant': 'acme' }, country: 'SE' }))
    expect(get('header.X-Tenant')).toBe('acme')
    expect(get('cookie.plan')).toBe('pro')
    expect(get('storage.prefs.theme')).toBe('dark')
    expect(get('storage.plain')).toBe('yes')
    expect(get('query.ref')).toBe('mail')
    expect(get('utm_source')).toBe('news')
    expect(get('path')).toBe('/app')
    expect(get('country')).toBe('SE')
    expect(uaInfo('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Mobile/15E148 Safari/604.1')).toEqual({ browser: 'Safari', os: 'iOS', device: 'mobile' })
  })
})

describe('conditions', () => {
  const get = (m: Record<string, unknown>) => (f: string) => m[f]
  const t = (c: FlagCond, m: Record<string, unknown>) => cond(c, get(m), 'salt')
  it('implements every operator', () => {
    expect(t({ f: 'a', o: 'eq', v: 'x' }, { a: 'x' })).toBe(true)
    expect(t({ f: 'a', o: 'neq', v: 'x' }, { a: 'y' })).toBe(true)
    expect(t({ f: 'a', o: 'neq', v: 'x' }, {})).toBe(true)
    expect(t({ f: 'a', o: 'contains', v: 'EL' }, { a: 'hello' })).toBe(true)
    expect(t({ f: 'a', o: 'starts_with', v: '/app' }, { a: '/App/x' })).toBe(true)
    expect(t({ f: 'a', o: 'ends_with', v: '@shop.test' }, { a: 'ada@shop.test' })).toBe(true)
    expect(t({ f: 'a', o: 'set' }, { a: '' })).toBe(false)
    expect(t({ f: 'a', o: 'not_set' }, {})).toBe(true)
    expect(t({ f: 'a', o: 'gt', v: '10' }, { a: 11 })).toBe(true)
    expect(t({ f: 'a', o: 'lte', v: '10' }, { a: '9' })).toBe(true)
    expect(t({ f: 'a', o: 'gt', v: '10' }, { a: 'x' })).toBe(false)
    expect(t({ f: 'a', o: 'in', vs: ['a', 'b'] }, { a: 'b' })).toBe(true)
    expect(t({ f: 'a', o: 'not_in', vs: ['a', 'b'] }, { a: 'c' })).toBe(true)
    expect(t({ f: 'a', o: 'regex', v: '^ad[a-z]+$' }, { a: 'ADA' })).toBe(true)
    expect(t({ f: 'a', o: 'semver_gte', v: '1.2.9' }, { a: '1.2.10' })).toBe(true)
    expect(t({ f: 'a', o: 'semver_lt', v: 'v2.0' }, { a: '1.9.9' })).toBe(true)
  })
  it('matches any element of an array, and none for negated operators', () => {
    expect(t({ f: 'g', o: 'eq', v: 'beta' }, { g: ['staff', 'beta'] })).toBe(true)
    expect(t({ f: 'g', o: 'neq', v: 'beta' }, { g: ['staff', 'beta'] })).toBe(false)
    expect(t({ f: 'g', o: 'not_contains', v: 'bet' }, { g: ['staff'] })).toBe(true)
  })
  it('compares hashed values trimmed and lower-cased', () => {
    expect(t({ f: 'jwt.email', o: 'in', vs: [hash('salt', 'ada@shop.test')], h: 1 }, { 'jwt.email': ' Ada@Shop.test' })).toBe(true)
    expect(t({ f: 'jwt.email', o: 'eq', v: hash('salt', 'ada@shop.test'), h: 1 }, { 'jwt.email': 'bob@shop.test' })).toBe(false)
    expect(t({ f: 'jwt.email', o: 'not_in', vs: [hash('salt', 'ada@shop.test')], h: 1 }, { 'jwt.email': 'bob@shop.test' })).toBe(true)
  })
})

describe('deciding', () => {
  it('buckets uniformly and stably', () => {
    let on = 0
    for (let i = 0; i < 20_000; i++) if (bucket('f1', 'r', `anon-${i}`) < 0.3) on++
    expect(Math.abs(on / 20_000 - 0.3)).toBeLessThan(0.015)
    expect(bucket('f1', 'r', 'x')).toBe(bucket('f1', 'r', 'x'))
  })

  it('serves a flag by the first matching rule and its rollout', () => {
    const f = flag({ r: [{ c: [{ f: 'path', o: 'eq', v: '/never' }], p: 100 }, { c: [{ f: 'jwt.plan', o: 'eq', v: 'pro' }], p: 100 }, { c: [], p: 0 }] })
    expect(decideFlag(f, (k) => (k === 'jwt.plan' ? 'pro' : undefined), 'a')).toEqual({ variant: 'on', rule: 1 })
    expect(decideFlag(f, () => undefined, 'a')).toEqual({ variant: 'off', rule: 2 })
    expect(decideFlag(flag(), () => undefined, 'a')).toEqual({ variant: 'off', rule: -1 })
    expect(decideFlag(flag({ r: [{ c: [], p: 100 }] }), () => undefined, undefined)).toEqual({ variant: 'off', rule: 0 }) // user-bucketed, no user
    // a bigger rollout only adds visitors
    const at30 = Array.from({ length: 500 }, (_, i) => decideFlag(flag({ r: [{ c: [], p: 30 }] }), () => 1, `u${i}`).variant)
    const at60 = Array.from({ length: 500 }, (_, i) => decideFlag(flag({ r: [{ c: [], p: 60 }] }), () => 1, `u${i}`).variant)
    expect(at30.every((v, i) => v === 'off' || at60[i] === 'on')).toBe(true)
  })

  it('splits an experiment by weight, pins by rule, keeps the sticky variant and ships the winner', () => {
    const x = flag({ id: 'x1', x: 1, v: [{ k: 'control', w: 30, c: [] }, { k: 'b', w: 70, c: [] }], a: { c: [], p: 100 } })
    const n = { control: 0, b: 0 }
    for (let i = 0; i < 20_000; i++) n[decideExperiment(x, () => undefined, `a${i}`)!.variant as 'control' | 'b']++
    expect(Math.abs(n.b / 20_000 - 0.7)).toBeLessThan(0.015)
    const pinned = { ...x, r: [{ c: [{ f: 'header.x-tenant', o: 'eq' as const, v: 'beta' }], p: 100, v: 'b' }] }
    expect(decideExperiment(pinned, (k) => (k === 'header.x-tenant' ? 'beta' : undefined), 'a1')).toEqual({ variant: 'b', rule: 0 })
    expect(decideExperiment(x, () => undefined, 'a1', 'control')!.variant).toBe('control')
    expect(decideExperiment({ ...x, win: 'b' }, () => undefined, 'a1', 'control')!.variant).toBe('b')
    expect(decideExperiment({ ...x, a: { c: [{ f: 'country', o: 'eq', v: 'SE' }], p: 100 } }, () => 'NO', 'a1')).toBeNull()
    expect(decideExperiment(x, () => undefined, undefined)).toBeNull()
    let inTraffic = 0
    for (let i = 0; i < 5000; i++) if (decideExperiment({ ...x, a: { c: [], p: 20 } }, () => undefined, `t${i}`)) inTraffic++
    expect(Math.abs(inTraffic / 5000 - 0.2)).toBeLessThan(0.03)
  })

  it('reads editor tokens and preview links', () => {
    expect(editedFlag(`${b64({ p: 'p', f: 'flag-1', e: 'e', x: 1 })}.sig`)).toBe('flag-1')
    expect(editedFlag('garbage')).toBeUndefined()
    expect(previews('new-nav:on, cta:b')).toEqual({ 'new-nav': 'on', cta: 'b' })
  })
})

describe('applying changes', () => {
  it('writes CSS-only changes as rules', () => {
    expect(cssOf([
      { key: '1', c: { id: '1', type: 'hide', selector: '#a' } },
      { key: '2', c: { id: '2', type: 'style', selector: '.b', value: 'color: red; font-weight: 600 !important' } },
    ])).toBe('#a{display:none!important}\n.b{color: red !important;font-weight: 600 !important}')
  })

  it('removes scripts, handlers and javascript: URLs from markup', () => {
    const d = document.createElement('div')
    d.append(sanitize('<b onclick="x()">hi</b><script>bad()</script><a href="javascript:alert(1)">x</a><img src="data:image/png;base64,AA">'))
    expect(d.innerHTML).toBe('<b>hi</b><a>x</a><img src="data:image/png;base64,AA">')
  })

  it('changes text, html, attributes and classes, also on late elements, and undoes them', async () => {
    document.body.innerHTML = '<h1>Old</h1><a class="buy" href="/a">Buy</a><div class="hero"><p>x</p></div>'
    const ap = new Applier()
    ap.set([
      { key: 't', c: { id: 't', type: 'text', selector: 'h1', value: 'New' } },
      { key: 'a', c: { id: 'a', type: 'attr', selector: 'a.buy', name: 'href', value: '/b' } },
      { key: 'c', c: { id: 'c', type: 'class', selector: 'a.buy', value: 'big red' } },
      { key: 'h', c: { id: 'h', type: 'html', selector: '.hero', value: '<em>new</em>', position: 'append' } },
      { key: 'x', c: { id: 'x', type: 'hide', selector: '#later' } },
    ])
    expect(document.querySelector('h1')!.textContent).toBe('New')
    expect(document.querySelector('a')!.getAttribute('href')).toBe('/b')
    expect(document.querySelector('a')!.className).toBe('buy big red')
    expect(document.querySelector('.hero')!.innerHTML).toBe('<p>x</p><em>new</em>')
    expect(document.querySelector('style[data-wgo-flags]')!.textContent).toContain('#later{display:none!important}')

    const late = document.createElement('h1')
    late.textContent = 'Late old'
    document.body.appendChild(late)
    await new Promise((r) => setTimeout(r, 0))
    expect(late.textContent).toBe('New')

    // the app renders over it: made again
    late.textContent = 'Re-rendered'
    await new Promise((r) => setTimeout(r, 0))
    expect(late.textContent).toBe('New')

    ap.set([])
    expect(document.querySelector('h1')!.textContent).toBe('Old')
    expect(document.querySelector('a')!.getAttribute('href')).toBe('/a')
    expect(document.querySelector('a')!.className).toBe('buy')
    expect(document.querySelector('.hero')!.innerHTML).toBe('<p>x</p>')
    expect(document.querySelector('style[data-wgo-flags]')!.textContent).toBe('')
    ap.stop()
  })
})

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const client = () => (globalThis as unknown as { __wgo: { client: Client } }).__wgo.client
const scripts = () => [...document.querySelectorAll('script')].map((s) => s.getAttribute('src'))

describe('the flags engine on a page', () => {
  const banner = (over: Partial<PublicFlag> = {}): PublicFlag => flag({
    v: [{ k: 'off', w: 0, c: [{ id: 'h', type: 'hide', selector: '#beta' }] }, { k: 'on', w: 0, c: [{ id: 't', type: 'text', selector: '#beta', value: 'Welcome to the beta' }] }],
    r: [{ c: [{ f: 'jwt.email', o: 'in', vs: [hash('salt', 'ada@shop.test')], h: 1 }], p: 100 }],
    ...over,
  })
  const serve = (flags: PublicFlag[], extra: object = {}) => mockFetch((url) =>
    url.includes('/flags/config') ? { ok: true, json: async () => ({ f: flags, ...extra }) } as never : { ok: true, status: 200 })

  it('loads wgo-flags.js when the project has flags, and remembers that for the next page', async () => {
    mockFetch(undefined, () => ({ ok: true, json: async () => ({ on: false, ff: true }) }))
    A.init(cfg())
    await tick()
    expect(scripts()).toContain('https://api.test/sdk/v1/wgo-flags.js')
    expect(localStorage.getItem('wgo:ff')).toBe('1')
    A.shutdown()
    document.head.innerHTML = ''
    mockFetch(undefined, () => new Promise(() => {})) // config never answers: still loaded
    A.init(cfg())
    expect(scripts()).toContain('https://api.test/sdk/v1/wgo-flags.js')
  })

  it('keeps editor and preview links for the tab and takes them out of the URL', () => {
    mockFetch()
    history.replaceState(null, '', '/pricing#wgo-editor=abc.def')
    A.init(cfg())
    expect(sessionStorage.getItem('wgo:editor')).toBe('abc.def')
    expect(location.href).toBe('http://localhost:3000/pricing')
    expect(scripts()).toEqual(expect.arrayContaining(['https://api.test/sdk/v1/wgo-editor.js', 'https://api.test/sdk/v1/wgo-flags.js']))
    A.shutdown()
    history.replaceState(null, '', '/#/app?tab=1&wgo-preview=beta%3Aon')
    A.init(cfg())
    expect(sessionStorage.getItem('wgo:preview')).toBe('beta:on')
    expect(location.hash).toBe('#/app?tab=1')
  })

  it('shows the beta to the users in the rule and reports the exposure once per session', async () => {
    const f = serve([banner()])
    document.body.innerHTML = '<div id="beta">Beta</div>'
    localStorage.setItem('token', jwt({ email: 'Ada@shop.test' }))
    A.init(cfg({ flushInterval: 10 }))
    const stop = start(client())
    await tick(5)
    expect(document.querySelector('#beta')!.textContent).toBe('Welcome to the beta')
    expect(document.querySelector('style[data-wgo-flags]')?.textContent ?? '').toBe('')
    client().emit('pageview')
    await A.flush()
    const exp = eventsOf(f).filter((e) => (e.d as { name?: string })?.name === 'feature_flag')
    expect(exp).toHaveLength(1)
    expect((exp[0].d as { props: object }).props).toEqual({ flag_id: 'f1', flag_key: 'beta', value: 'on', rule: 0 })
    stop()
    expect(document.querySelector('#beta')!.textContent).toBe('Beta')
  })

  it('hides it from everyone else, and switches on when the page sends the header a rule asks for', async () => {
    serve([banner({ r: [{ c: [{ f: 'header.x-tenant', o: 'eq', v: 'beta', h: 1 }].map((c) => ({ ...c, v: hash('salt', c.v) })) as FlagCond[], p: 100 }] })])
    document.body.innerHTML = '<div id="beta">Beta</div>'
    A.init(cfg())
    const stop = start(client())
    await tick(5)
    expect(document.querySelector('style[data-wgo-flags]')!.textContent).toBe('#beta{display:none!important}')
    // the app calls its API with the header: the flag turns on
    const app = vi.fn(async () => ({ ok: true, status: 200 }))
    const sdkFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (u: string, i?: RequestInit) => (String(u).startsWith('https://app.test') ? app() : sdkFetch(u, i)))
    stop()
    A.shutdown()
    A.init(cfg())
    const stop2 = start(client())
    await tick(5)
    await fetch('https://app.test/api', { headers: { 'X-Tenant': 'beta' } })
    await tick(5)
    expect(document.querySelector('style[data-wgo-flags]')!.textContent).toBe('')
    expect(document.querySelector('#beta')!.textContent).toBe('Welcome to the beta')
    expect(JSON.parse(sessionStorage.getItem('wgo:hd')!)).toMatchObject({ 'x-tenant': 'beta' })
    stop2()
  })

  it('applies the cached config before the network answers and removes the anti-flicker class', async () => {
    document.documentElement.classList.add('wgo-af')
    localStorage.setItem('wgo:fc', JSON.stringify({ f: [banner()] }))
    mockFetch((url) => (url.includes('/flags/config') ? new Promise(() => {}) : { ok: true, status: 200 }) as never)
    document.body.innerHTML = '<div id="beta">Beta</div>'
    A.init(cfg())
    const stop = start(client())
    expect(document.querySelector('style[data-wgo-flags]')!.textContent).toBe('#beta{display:none!important}')
    expect(document.documentElement.classList.contains('wgo-af')).toBe(false)
    stop()
  })

  it('only reports exposure once the element is on the page, and never in a preview', async () => {
    const f = serve([banner()])
    A.init(cfg({ flushInterval: 10 }))
    const stop = start(client())
    await tick(5)
    await A.flush()
    expect(eventsOf(f).filter((e) => (e.d as { name?: string })?.name === 'feature_flag')).toHaveLength(0)
    const el = document.createElement('div')
    el.id = 'beta'
    document.body.appendChild(el)
    await tick(5)
    await A.flush()
    expect(eventsOf(f).filter((e) => (e.d as { name?: string })?.name === 'feature_flag')).toHaveLength(1)
    stop()

    A.shutdown()
    sessionStorage.setItem('wgo:preview', 'beta:on')
    localStorage.clear()
    const f2 = serve([banner()])
    A.init(cfg({ flushInterval: 10 }))
    const stop2 = start(client())
    await tick(5)
    await A.flush()
    expect(document.querySelector('#beta')!.textContent).toBe('Welcome to the beta')
    expect(eventsOf(f2).filter((e) => (e.d as { name?: string })?.name === 'feature_flag')).toHaveLength(0)
    stop2()
  })

  it('keeps an experiment variant for the browser and reports the exposure with it', async () => {
    const x = flag({ id: 'x1', key: 'cta', x: 1, a: { c: [], p: 100 },
      v: [{ k: 'control', w: 50, c: [] }, { k: 'b', w: 50, c: [{ id: 'c', type: 'text', selector: '.cta', value: 'Buy now' }] }] })
    const f = serve([x], { c: 'SE' })
    document.body.innerHTML = '<button class="cta">Buy</button>'
    A.init(cfg({ flushInterval: 10 }))
    const stop = start(client())
    await tick(5)
    const sticky = JSON.parse(localStorage.getItem('wgo:xa')!)
    const variant = sticky.x1[1]
    expect(['control', 'b']).toContain(variant)
    expect(document.querySelector('.cta')!.textContent).toBe(variant === 'b' ? 'Buy now' : 'Buy')
    await A.flush()
    const exp = eventsOf(f).filter((e) => (e.d as { name?: string })?.name === 'experiment_exposure')
    expect((exp[0].d as { props: object }).props).toEqual({ experiment_id: 'x1', experiment_key: 'cta', variant })
    stop()
  })
})
