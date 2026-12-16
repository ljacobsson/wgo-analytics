import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '../src/index'
import { serialize } from '../src/replay/serialize'
import { clickTrigger, eventTrigger, MIN_SESSION_MS, start } from '../src/replay/recorder'
import { unit } from '../src/replay/sample'
import type { ReplayHost, WireEvent } from '../src/types'
import { EP, INGEST, batchOf, cfg, mockFetch, setBeacon } from './helpers'

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); document.head.innerHTML = ''; document.body.innerHTML = '' })
afterEach(() => { A.shutdown(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

interface SnapPayload { html: string; css: string[] | null }
async function payloadOf(m: { z?: string; j?: SnapPayload }): Promise<SnapPayload> {
  if (m.j) return m.j
  return JSON.parse(await gunzip(Uint8Array.from(atob(m.z!), (c) => c.charCodeAt(0))))
}

const gunzip = (bin: Uint8Array<ArrayBuffer>) => new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
async function bodyOf(body: unknown): Promise<{ e: Array<{ d: { r: unknown[][] } }> }> {
  return JSON.parse(typeof body === 'string' ? body : await gunzip(body as Uint8Array<ArrayBuffer>))
}

/** happy-dom doesn't load stylesheets: give a <link> the sheet a browser would have parsed */
function setSheet(el: Element, href: string, rules: Array<string | object> | 'cross-origin') {
  const sheet = {
    href, disabled: false,
    get cssRules() {
      if (rules === 'cross-origin') throw new DOMException('Cannot access rules', 'SecurityError')
      return rules.map((r) => (typeof r === 'string' ? { cssText: r } : r))
    },
  }
  Object.defineProperty(el, 'sheet', { value: sheet, configurable: true })
}

describe('snapshot serializer', () => {
  it('never captures what was typed: text fields become bullets, textareas too', () => {
    document.body.innerHTML = '<input id="a" value="default"><input id="p" type="password"><textarea id="t"></textarea><input type="submit" value="Send">'
    ;(document.getElementById('a') as HTMLInputElement).value = 'hunter2'
    ;(document.getElementById('p') as HTMLInputElement).value = 'secret!'
    ;(document.getElementById('t') as HTMLTextAreaElement).value = 'my address'
    const { html } = serialize(document)
    expect(html).not.toMatch(/hunter2|secret!|my address|default/)
    expect(html).toContain('id="a" value="•••••••"')
    expect(html).toContain('id="p" type="password" value="•••••••"')
    expect(html).toContain('<textarea id="t">••••••••••</textarea>')
    expect(html).toContain('value="Send"') // a button caption is not user input
  })

  it('keeps checkbox and select state', () => {
    document.body.innerHTML = '<input type="checkbox" id="c"><select><option>a</option><option>b</option></select>'
    ;(document.getElementById('c') as HTMLInputElement).checked = true
    document.querySelector('select')!.selectedIndex = 1
    const { html } = serialize(document)
    expect(html).toContain('<input type="checkbox" id="c" checked="">')
    expect(html).toContain('<option>a</option><option selected="">b</option>')
  })

  it('drops scripts, inline handlers and javascript: URLs; blanks iframes', () => {
    document.body.innerHTML = '<script>alert(1)</script><a href="javascript:void(0)" onclick="x()">go</a><iframe src="https://x.test" class="f"></iframe><noscript>n</noscript>'
    const { html } = serialize(document)
    expect(html).not.toMatch(/<script|alert|onclick|javascript:|x\.test|<noscript/)
    expect(html).toContain('<a>go</a>')
    expect(html).toMatch(/<iframe class="f" style="[^"]*width:\d+px/)
  })

  it('masks [data-wgo-mask] text and blocks [data-wgo-block] elements', () => {
    document.body.innerHTML = '<p data-wgo-mask>Jane Doe <b>42</b></p><div data-wgo-block class="card">card 4242</div><p>visible</p>'
    const { html } = serialize(document)
    expect(html).toContain('<p data-wgo-mask="">**** *** <b>**</b></p>')
    expect(html).not.toContain('4242')
    expect(html).toContain('<div data-wgo-block="" class="card" style=')
    document.body.innerHTML = '<img data-wgo-block src="/face.jpg" srcset="/face@2x.jpg 2x">'
    expect(serialize(document).html).not.toContain('face')
    expect(html).toContain('<p>visible</p>')
  })

  it('maskText masks every text node', () => {
    document.body.innerHTML = '<h1>Hello world</h1>'
    expect(serialize(document, { maskText: true }).html).toContain('<h1>***** *****</h1>')
  })

  it('makes URLs absolute and adds a <base>', () => {
    document.head.innerHTML = '<link rel="stylesheet" href="/app.css"><link rel="preload" href="/x.js">'
    document.body.innerHTML = '<img src="/logo.png" srcset="/a.png 1x, /b.png 2x" loading="lazy">'
    const { html } = serialize(document)
    const origin = location.origin
    expect(html).toContain(`<base href="${location.href}">`)
    expect(html).toContain(`<link rel="stylesheet" href="${origin}/app.css">`)
    expect(html).not.toContain('preload')
    expect(html).toContain(`<img src="${origin}/logo.png" srcset="${origin}/a.png 1x, ${origin}/b.png 2x">`)
  })

  it('drops crossorigin: the replay loads assets from another origin, without CORS', () => {
    document.head.innerHTML = '<link rel="stylesheet" crossorigin href="/app.css"><link rel="stylesheet" crossorigin="use-credentials" href="/b.css">'
    document.body.innerHTML = '<img crossorigin="anonymous" src="/logo.png">'
    const { html } = serialize(document)
    expect(html).not.toContain('crossorigin')
    expect(html).toContain(`<link rel="stylesheet" href="${location.origin}/app.css">`)
  })

  it('inlines linked stylesheets it can read, with their URLs made absolute', () => {
    document.head.innerHTML = '<link rel="stylesheet" crossorigin href="/assets/index-abc.css" media="screen">'
    const o = location.origin
    setSheet(document.querySelector('link')!, `${o}/assets/index-abc.css`, [
      '@font-face { src: url("./font-x.woff2"); }',
      `.a { background: url(img/a.png), url('${o}/abs.png'), url("data:image/png;base64,AA"); }`,
    ])
    const { html, css } = serialize(document)
    // the replay no longer depends on the site still serving this build's CSS file
    expect(html).not.toContain('<link')
    expect(html).toContain('<style data-wgo-c="0" media="screen"></style>')
    expect(css[0]).toContain(`url("${o}/assets/font-x.woff2")`)
    expect(css[0]).toContain(`url(${o}/assets/img/a.png)`)
    expect(css[0]).toContain(`url('${o}/abs.png')`)
    expect(css[0]).toContain('url("data:image/png;base64,AA")')
  })

  it('inlines readable @imports (keeping their media and layer) and keeps the others first', () => {
    document.head.innerHTML = '<link rel="stylesheet" href="/css/main.css">'
    const o = location.origin
    const imported = { href: `${o}/css/print.css`, cssRules: [{ cssText: 'p { background: url("bg.png"); }' }] }
    setSheet(document.querySelector('link')!, `${o}/css/main.css`, [
      { cssText: '@import url("other.css");', href: 'other.css', styleSheet: { href: `${o}/css/other.css`, get cssRules() { throw new DOMException('x', 'SecurityError') } }, media: { mediaText: '' } },
      { cssText: '@import url("print.css") print;', href: 'print.css', styleSheet: imported, media: { mediaText: 'print' }, layerName: 'base' },
      'h1 { color: red; }',
    ])
    const { css } = serialize(document)
    expect(css[0].split('\n')[0]).toBe(`@import url("${o}/css/other.css");`)
    expect(css[0]).toContain(`@layer base {\n@media print {\np { background: url("${o}/css/bg.png"); }\n}\n}`)
    expect(css[0].indexOf('h1 { color: red; }')).toBeGreaterThan(css[0].indexOf('bg.png'))
  })

  it('keeps the link when its rules cannot be read, or when asked to', () => {
    document.head.innerHTML = '<link rel="stylesheet" href="https://cdn.example.com/x.css"><link rel="stylesheet" href="/late.css"><link rel="stylesheet" href="/own.css">'
    const [cdn, , own] = Array.from(document.querySelectorAll('link'))
    setSheet(cdn, 'https://cdn.example.com/x.css', 'cross-origin') // cross-origin without CORS
    setSheet(own, `${location.origin}/own.css`, ['p { color: red; }'])
    let { html, css } = serialize(document)
    expect(html).toContain('<link rel="stylesheet" href="https://cdn.example.com/x.css">')
    expect(html).toContain(`<link rel="stylesheet" href="${location.origin}/late.css">`) // not loaded yet
    expect(css).toEqual(['p { color: red; }'])
    ;({ html, css } = serialize(document, { keepLinks: true }))
    expect(html).toContain(`<link rel="stylesheet" href="${location.origin}/own.css">`)
    expect(css).toEqual([])
  })

  it('returns inline CSS separately, with placeholders in the HTML', () => {
    document.head.innerHTML = '<style>p { color: red; }</style>'
    const { html, css } = serialize(document)
    expect(html).toContain('<style data-wgo-c="0"></style>')
    expect(css[0]).toMatch(/p\s*{\s*color: red;\s*}/)
  })
})

describe('triggers', () => {
  it('match pages by glob, custom events by name and errors by text', () => {
    const trg = [{ type: 'page' as const, value: '/checkout*' }, { type: 'event' as const, value: 'signup' }, { type: 'error' as const, value: 'price' }]
    expect(eventTrigger(trg, { t: 'pageview', path: '/checkout/pay' })?.type).toBe('page')
    expect(eventTrigger(trg, { t: 'pageview', path: '/cart' })).toBeUndefined()
    expect(eventTrigger(trg, { t: 'custom', path: '/', d: { name: 'signup' } })?.type).toBe('event')
    expect(eventTrigger(trg, { t: 'error', path: '/', d: { msg: "Cannot read 'price'" } })?.type).toBe('error')
    expect(eventTrigger(trg, { t: 'error', path: '/', d: { msg: 'other' } })).toBeUndefined()
    expect(eventTrigger([{ type: 'error' }], { t: 'http_error', path: '/', d: { url: '/api' } })?.type).toBe('error')
  })

  it('match clicks on the element or inside it; a bad selector never matches', () => {
    document.body.innerHTML = '<button id="buy"><span>Buy</span></button>'
    const span = document.querySelector('span')!
    expect(clickTrigger([{ type: 'click', value: '#buy' }], span)?.value).toBe('#buy')
    expect(clickTrigger([{ type: 'click', value: '#nope' }, { type: 'click', value: '[[' }], span)).toBeUndefined()
  })
})

describe('loading the recorder', () => {
  const scripts = () => Array.from(document.querySelectorAll('script')).map((s) => s.getAttribute('src'))
  const settle = () => new Promise((r) => setTimeout(r, 0))

  it('does not load it when the project does not record', async () => {
    mockFetch(undefined, () => ({ ok: true, status: 200, json: async () => ({ on: false }) }))
    A.init(cfg())
    await settle()
    expect(scripts()).toEqual([])
  })

  it('loads it for a sampled-in session, and asks the right project', async () => {
    let asked = ''
    mockFetch(undefined, (url) => { asked = url; return { ok: true, status: 200, json: async () => ({ on: true, rate: 1 }) } })
    A.init(cfg())
    await settle()
    expect(asked).toBe(`${EP}/replay/config?k=wk_test`)
    expect(scripts()).toEqual([`${EP}/sdk/v1/wgo-replay.js`])
  })

  it('loads it when triggers are set even if the session is not sampled', async () => {
    mockFetch(undefined, () => ({ ok: true, status: 200, json: async () => ({ on: true, rate: 0, trg: [{ type: 'error' }] }) }))
    A.init(cfg())
    await settle()
    expect(scripts()).toHaveLength(1)
  })

  it('record: false never loads the recorder (the config is still asked for, for surveys)', async () => {
    const replay = vi.fn(() => ({ ok: true, status: 200, json: async () => ({ on: true, rate: 1 }) }))
    mockFetch(undefined, replay)
    A.init(cfg({ record: false }))
    await settle()
    expect(scripts()).toEqual([])
  })

  it('record, surveys and flags all off never asks', async () => {
    const replay = vi.fn(() => ({ ok: true, status: 200, json: async () => ({ on: true, rate: 1 }) }))
    mockFetch(undefined, replay)
    A.init(cfg({ record: false, surveys: false, flags: false }))
    await settle()
    expect(replay).not.toHaveBeenCalled()
    expect(scripts()).toEqual([])
  })
})

describe('recorder', () => {
  beforeEach(() => {
    setBeacon(undefined) // the last chunks go out by fetch, where the tests can see them
    Object.defineProperty(navigator, 'webdriver', { value: false, configurable: true }) // happy-dom says true
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  function host(over: Partial<ReplayHost> = {}, subs: ((e: WireEvent) => void)[] = []): ReplayHost {
    return {
      c: { on: true, rate: 1 }, k: 'wk_test', ep: EP, debug: false, mem: true, ctx: { sdk: 'wgo-js/0.1.0' },
      sid: () => 'sess-1', aid: () => 'anon-1', clean: (u) => u,
      on: (f) => { subs.push(f); return () => {} },
      ...over,
    }
  }
  const replayEvents = (f: ReturnType<typeof mockFetch>) =>
    f.mock.calls.filter((c) => String(c[0]) === INGEST).flatMap((c) => batchOf(c).e) as unknown as Array<{ t: string; s: string; d: { p: string; q: number; r: unknown[][] } }>

  it('asks for a slot, then sends the snapshot and what the visitor did', async () => {
    document.body.innerHTML = '<button id="b">Go</button><input id="i">'
    const f = mockFetch((url, init) => {
      if (url.endsWith('/replay/start')) {
        expect(JSON.parse(String(init.body))).toMatchObject({ k: 'wk_test', s: 'sess-1', a: 'anon-1', r: 'sample' })
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      return { ok: true, status: 200 }
    })
    const stop = start(host())
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS) // a sampled session asks after 3 s on the page
    await vi.waitFor(() => expect(replayEvents(f).length).toBeGreaterThan(0)) // granted: the buffer went out
    // never with keepalive: the page's 64 KB keepalive quota is left to the event queue
    expect(f.mock.calls.filter((c) => String(c[0]) === INGEST).map((c) => (c[1] as RequestInit).keepalive)).toEqual([false])
    document.getElementById('b')!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 20 }))
    const input = document.getElementById('i') as HTMLInputElement
    input.value = 'private'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    stop() // flushes by beacon / fetch
    await vi.waitFor(() => expect(replayEvents(f).flatMap((e) => e.d.r).some((r) => r[0] === 5)).toBe(true))
    const evs = replayEvents(f)
    expect(evs.every((e) => e.t === 'replay' && e.s === 'sess-1')).toBe(true)
    const recs = evs.flatMap((e) => e.d.r)
    expect(recs.find((r) => r[0] === 0)).toBeTruthy() // a snapshot
    expect(recs).toContainEqual([2, expect.any(Number), 10, 20])
    expect(recs).toContainEqual([5, expect.any(Number), '#i', 0, 7]) // the length only
    expect(JSON.stringify(evs)).not.toContain('private')
    expect(sessionStorage.length + localStorage.length).toBe(0) // mem: nothing stored on the device
  })

  it('records hovers on clickable elements that last long enough, with their label; never taps', async () => {
    document.body.innerHTML = '<p id="p">text</p><button id="b" data-track="buy"><span id="s">Buy now</span></button><a id="a" href="/x">Docs</a>'
    const f = mockFetch((url) => (url.endsWith('/replay/start') ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: true, status: 200 }))
    const stop = start(host())
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS)
    await vi.waitFor(() => expect(replayEvents(f).length).toBeGreaterThan(0))
    const over = (id: string, pointerType = 'mouse') => document.getElementById(id)!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType }))
    over('s') // inside the button: the button is what's hovered
    await vi.advanceTimersByTimeAsync(400)
    over('b') // still the same button
    await vi.advanceTimersByTimeAsync(100)
    over('a') // ends the button's hover (500 ms); the link is passed over too quickly
    await vi.advanceTimersByTimeAsync(100)
    over('p')
    over('b', 'touch')
    await vi.advanceTimersByTimeAsync(1000)
    over('p')
    stop()
    await vi.waitFor(() => expect(replayEvents(f).flatMap((e) => e.d.r).some((r) => r[0] === 7)).toBe(true))
    const hovers = replayEvents(f).flatMap((e) => e.d.r).filter((r) => r[0] === 7)
    expect(hovers).toEqual([[7, expect.any(Number), '#b', expect.any(Number), 'Buy now', 'buy']])
    expect(hovers[0][3]).toBeGreaterThanOrEqual(500)
    expect(hovers[0][3]).toBeLessThan(600)
  })

  it('leaves hover labels out when the project masks all text', async () => {
    document.body.innerHTML = '<a id="a" href="/x">Secret plan</a><p id="p">x</p>'
    const f = mockFetch((url) => (url.endsWith('/replay/start') ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: true, status: 200 }))
    const stop = start(host({ c: { on: true, rate: 1, mask: true } }))
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS)
    await vi.waitFor(() => expect(replayEvents(f).length).toBeGreaterThan(0))
    document.getElementById('a')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
    await vi.advanceTimersByTimeAsync(400)
    stop() // a hover in progress is recorded when the recording stops
    await vi.waitFor(() => expect(replayEvents(f).flatMap((e) => e.d.r).some((r) => r[0] === 7)).toBe(true))
    expect(replayEvents(f).flatMap((e) => e.d.r).filter((r) => r[0] === 7)).toEqual([[7, expect.any(Number), '#a', expect.any(Number)]])
    expect(JSON.stringify(replayEvents(f).flatMap((e) => e.d.r).filter((r) => r[0] !== 0))).not.toContain('Secret')
  })

  it('waits for a trigger without sending anything, then sends the lead-up', async () => {
    document.body.innerHTML = '<p>hi</p>'
    const f = mockFetch((url) => (url.endsWith('/replay/start') ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: true, status: 200 }))
    const subs: ((e: WireEvent) => void)[] = []
    const stop = start(host({ c: { on: true, rate: 0, trg: [{ type: 'event', value: 'checkout' }] } }, subs))
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 5, clientY: 6 }))
    await new Promise((r) => setTimeout(r, 20))
    expect(f).not.toHaveBeenCalled()
    subs.forEach((s) => s({ id: 'x', t: 'custom', ts: Date.now(), s: 'sess-1', url: '', path: '/', d: { name: 'checkout' } }))
    await vi.waitFor(() => expect(f.mock.calls.some((c) => String(c[0]).endsWith('/replay/start'))).toBe(true))
    expect(JSON.parse(String(f.mock.calls.find((c) => String(c[0]).endsWith('/replay/start'))![1]!.body)).r).toBe('trigger:event:checkout')
    await vi.waitFor(() => expect(replayEvents(f).length).toBeGreaterThan(0))
    stop()
    await vi.waitFor(() => expect(replayEvents(f).flatMap((e) => e.d.r)).toContainEqual([1, expect.any(Number), 5, 6]))
  })

  it('never records an automated browser', async () => {
    Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true })
    try {
      const f = mockFetch()
      start(host())()
      await new Promise((r) => setTimeout(r, 20))
      expect(f).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(navigator, 'webdriver', { value: false, configurable: true })
    }
  })

  it('records an automated browser that says it is a simulated visitor', async () => {
    Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true })
    try {
      const f = mockFetch((url) => (url.endsWith('/replay/start') ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: true, status: 200 }))
      const stop = start(host({ ctx: { sdk: 'wgo-js/0.1.0', syn: true } }))
      await vi.advanceTimersByTimeAsync(MIN_SESSION_MS + 100)
      expect(f.mock.calls.some((c) => String(c[0]).endsWith('/replay/start'))).toBe(true)
      stop()
    } finally {
      Object.defineProperty(navigator, 'webdriver', { value: false, configurable: true })
    }
  })

  it('sends nothing for a visitor who leaves within 3 seconds', async () => {
    const f = mockFetch()
    const stop = start(host())
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS - 500)
    stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(f).not.toHaveBeenCalled()
  })

  it('records nothing when the limit is reached', async () => {
    const f = mockFetch((url) => (url.endsWith('/replay/start') ? { ok: true, status: 200, json: async () => ({ ok: false }) } : { ok: true, status: 200 }))
    const stop = start(host())
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS)
    await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(1))
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    stop()
    await new Promise((r) => setTimeout(r, 20))
    expect(replayEvents(f)).toEqual([])
  })

  it('leaves inline CSS out of a snapshot only once the server has accepted it', async () => {
    document.head.innerHTML = '<style>p { color: red; }</style>'
    document.body.innerHTML = '<p>one</p>'
    // every snapshot the server sees, in order, and whether it accepted it: the first batch with one is rejected
    const seen: Array<{ ok: boolean; snap: SnapPayload }> = []
    mockFetch(async (url, init) => {
      if (url.endsWith('/replay/start')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
      const snaps = await Promise.all((await bodyOf(init.body)).e.flatMap((e) => e.d.r).filter((r) => r[0] === 0)
        .map((r) => payloadOf(r[2] as { z?: string; j?: SnapPayload })))
      const ok = !snaps.length || seen.length > 0
      seen.push(...snaps.map((snap) => ({ ok, snap })))
      return ok ? { ok: true, status: 200 } : { ok: false, status: 400 }
    })
    const stop = start(host())
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS)
    // snapshots compress in real time, then wait for fake timers (the next snapshot, the queue's flush): advance both
    const until = (n: number) => vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500)
      expect(seen).toHaveLength(n)
    }, { timeout: 4000, interval: 10 })
    await until(1)
    expect(seen[0].ok).toBe(false)
    expect(seen[0].snap.css).toHaveLength(1)

    document.body.innerHTML = '<p>two</p>'
    await until(2)
    expect(seen[1].snap.css).toHaveLength(1) // sent again: the server never got it
    expect(seen[1].ok).toBe(true)

    document.body.innerHTML = '<p>three</p>'
    await until(3)
    expect(seen[2].snap.html).toContain('three')
    expect(seen[2].snap.css).toBeNull() // the server has it from the second: the player takes it from there
    stop()
  }, 15_000)

  it('links stylesheets again when inlining them makes the snapshot too large', async () => {
    document.head.innerHTML = '<link rel="stylesheet" href="/huge.css">'
    // random class names barely compress
    const rules = Array.from({ length: 12_000 }, () => `.c${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)} { color: red; }`)
    setSheet(document.querySelector('link')!, `${location.origin}/huge.css`, rules)
    const snaps: SnapPayload[] = []
    const metas: Array<Record<string, unknown>> = []
    mockFetch(async (url, init) => {
      if (url.endsWith('/replay/start')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
      for (const r of (await bodyOf(init.body)).e.flatMap((e) => e.d.r).filter((r) => r[0] === 0)) {
        metas.push(r[2] as Record<string, unknown>)
        snaps.push(await payloadOf(r[2] as { z?: string; j?: SnapPayload }))
      }
      return { ok: true, status: 200 }
    })
    const stop = start(host())
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS)
    await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(500); expect(snaps.length).toBeGreaterThan(0) }, { timeout: 4000, interval: 10 })
    expect(metas[0].big).toBeUndefined()
    expect(snaps[0].html).toContain(`<link rel="stylesheet" href="${location.origin}/huge.css">`)
    expect(snaps[0].css).toEqual([])
    stop()
  }, 15_000)

  it('sends a page too large for one chunk in parts, each in a chunk of its own', async () => {
    // random text barely compresses: a few parts
    document.body.innerHTML = `<p>${Array.from({ length: 40_000 }, () => Math.random().toString(36).slice(2)).join(' ')}</p><p>the end</p>`
    const recs: unknown[][][] = []
    mockFetch(async (url, init) => {
      if (url.endsWith('/replay/start')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
      for (const e of (await bodyOf(init.body)).e) recs.push(e.d.r)
      return { ok: true, status: 200 }
    })
    const stop = start(host())
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS)
    const meta = () => recs.flat().find((r) => r[0] === 0)?.[2] as { zp?: number; zn?: number; z?: string; big?: 1 } | undefined
    const parts = () => recs.flat().filter((r) => r[0] === 8)
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500)
      expect(meta()?.zn).toBeGreaterThan(1)
      expect(parts()).toHaveLength(meta()!.zn!)
    }, { timeout: 4000, interval: 10 })
    const m = meta()!
    expect(m.big).toBeUndefined()
    expect(m.z).toBeUndefined()
    for (const chunk of recs) if (chunk.some((r) => r[0] === 0 || r[0] === 8)) expect(chunk).toHaveLength(1)
    for (const p of parts()) {
      expect(p[2]).toBe(m.zp)
      expect(JSON.stringify([p]).length).toBeLessThan(160_000) // the backend's MAX_CHUNK_CHARS
    }
    const z = parts().sort((a, b) => (a[3] as number) - (b[3] as number)).map((p) => p[4]).join('')
    expect((await payloadOf({ z })).html).toContain('<p>the end</p>')
    stop()
  }, 15_000)

  it('gives a snapshot a chunk of its own', async () => {
    const f = mockFetch((url) => (url.endsWith('/replay/start') ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: true, status: 200 }))
    const stop = start(host())
    await vi.advanceTimersByTimeAsync(MIN_SESSION_MS)
    await vi.waitFor(() => expect(replayEvents(f).some((e) => e.d.r.some((r) => r[0] === 0))).toBe(true))
    expect(replayEvents(f).flatMap((e) => e.d.r)).toContainEqual([4, expect.any(Number), expect.any(Number), expect.any(Number)]) // recorded before it
    for (const e of replayEvents(f)) if (e.d.r.some((r) => r[0] === 0)) expect(e.d.r).toHaveLength(1)
    stop()
  })

  it('records a session granted on an earlier page straight away', async () => {
    sessionStorage.setItem('wgo:rec:sess-1', '1')
    const f = mockFetch()
    const stop = start(host({ mem: false, c: { on: true, rate: 0, trg: [{ type: 'error' }] } }))
    stop()
    await vi.waitFor(() => expect(replayEvents(f).length).toBeGreaterThan(0))
    expect(f.mock.calls.some((c) => String(c[0]).endsWith('/replay/start'))).toBe(false)
  })
})

describe('sampling', () => {
  it('spreads sessions evenly and is stable', () => {
    const ids = Array.from({ length: 4000 }, (_, i) => crypto.randomUUID?.() ?? `id-${i}`)
    const hit = ids.filter((id) => unit(id) < 0.25).length / ids.length
    expect(hit).toBeGreaterThan(0.2)
    expect(hit).toBeLessThan(0.3)
    expect(unit('abc')).toBe(unit('abc'))
  })
})
