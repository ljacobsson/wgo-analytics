import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { errorData, SDK_NAME } from '../src/client'
import { MemoryStorage } from '../src/storage'
import { elapse, ENDPOINT, FakeIngest, newClient, UUID } from './helpers'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_700_000_000_000)
})
afterEach(() => vi.useRealTimers())

describe('delivery', () => {
  it('sends a batch in the wire format after flushInterval, not before', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    c.track('signup', { plan: 'pro' })
    await elapse(4900)
    expect(ingest.requests).toHaveLength(0)
    await elapse(200)
    expect(ingest.requests).toHaveLength(1)
    const r = ingest.requests[0]
    expect(r.url).toBe(`${ENDPOINT}/ingest`)
    expect(r.type).toBe('text/plain;charset=UTF-8')
    expect(r.batch.k).toBe('wk_test')
    expect(r.batch.a).toMatch(UUID)
    expect(typeof r.batch.sentAt).toBe('number')
    expect(r.batch.ctx).toEqual({ ua: 'test', sdk: SDK_NAME, release: '1.2.3' })
    const e = r.batch.e[0]
    expect(e).toMatchObject({ t: 'custom', url: 'app:/', path: '/', d: { name: 'signup', props: { plan: 'pro' } } })
    expect(e.id).toMatch(UUID)
    expect(e.s).toMatch(UUID)
    expect(e).not.toHaveProperty('u')
  })

  it('an error pulls the deadline in; later normal events never push it out', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    c.track('a')
    await elapse(3000)
    c.captureException(new Error('boom'))
    await elapse(500)
    c.track('b')
    await elapse(600)
    expect(ingest.events.map((e) => e.t)).toEqual(['custom', 'error', 'custom'])
  })

  it('a full batch is sent at once and split at maxBatchSize', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest, { maxBatchSize: 10 })
    for (let i = 0; i < 25; i++) c.track(`e${i}`)
    await elapse(0)
    expect(ingest.requests.map((r) => r.batch.e.length)).toEqual([10, 10, 5])
    expect(ingest.events.map((e) => e.d.name)).toEqual(Array.from({ length: 25 }, (_, i) => `e${i}`))
  })

  it('retries 5xx, 429 and network errors with backoff; drops other 4xx', async () => {
    const codes = [503, 429, -1, 202, 400]
    const ingest = new FakeIngest((i) => codes[i] ?? 202)
    const c = await newClient(ingest)
    c.track('x')
    await elapse(5000)
    expect(ingest.requests).toHaveLength(1)
    await elapse(1300)
    expect(ingest.requests).toHaveLength(2)
    await elapse(2500)
    expect(ingest.requests).toHaveLength(3)
    await elapse(4900)
    expect(ingest.requests).toHaveLength(4)
    expect(new Set(ingest.requests.map((r) => r.batch.e[0].id)).size).toBe(1)
    c.track('y')
    await elapse(125_000)
    expect(ingest.requests).toHaveLength(5)
    expect(c.queued).toBe(0)
  })

  it('gives up on a batch after maxRetries', async () => {
    const ingest = new FakeIngest(() => 500)
    const c = await newClient(ingest, { maxRetries: 2 })
    c.track('x')
    await elapse(600_000)
    expect(ingest.requests).toHaveLength(3)
    expect(c.queued).toBe(0)
  })

  it('keeps unsent events in storage and sends them on the next start', async () => {
    const storage = new MemoryStorage()
    const c = await newClient(new FakeIngest(() => -1), {}, storage)
    c.track('offline')
    await elapse(6000)
    expect(storage.getItem('wgo:q:wk_test')).toBeTruthy()
    await c.shutdown()

    const later = new FakeIngest()
    await newClient(later, {}, storage)
    await elapse(0)
    expect(later.events.map((e) => e.d.name)).toEqual(['offline'])
    await elapse(2000)
    expect(storage.getItem('wgo:q:wk_test')).toBeNull()
  })

  it('memoryOnly writes nothing to storage', async () => {
    const storage = new MemoryStorage()
    const c = await newClient(new FakeIngest(() => -1), { memoryOnly: true }, storage)
    c.identify('u1')
    c.track('x')
    await elapse(10_000)
    c.paused()
    await elapse(10_000)
    expect(storage.items.size).toBe(0)
  })

  it('shutdown sends what is queued and stops', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    c.track('last')
    const done = c.shutdown()
    await elapse(0)
    await done
    expect(c.isStopped).toBe(true)
    c.track('after')
    await elapse(10_000)
    expect(ingest.events.map((e) => e.d.name)).toEqual(['last'])
  })

  it('saveNow writes the queue before the app dies', async () => {
    const storage = new MemoryStorage()
    const c = await newClient(new FakeIngest(() => -1), {}, storage)
    c.screen('/cart')
    c.reportError(new Error('fatal'))
    await c.saveNow()
    const saved = JSON.parse(storage.getItem('wgo:q:wk_test')!)
    expect(saved.map((x: any) => x.e.t)).toEqual(['pageview', 'error'])
  })
})

describe('users and sessions', () => {
  it('identify attaches u from then on and survives a restart; reset starts a new visitor', async () => {
    const storage = new MemoryStorage()
    const ingest = new FakeIngest()
    const c = await newClient(ingest, {}, storage)
    c.track('before')
    c.identify('user_42', { plan: 'pro' })
    c.track('after')
    await elapse(5000)
    const e = ingest.events
    expect(e[0].u).toBeUndefined()
    expect(e[1]).toMatchObject({ t: 'identify', u: 'user_42', d: { traits: { plan: 'pro' } } })
    expect(e[2].u).toBe('user_42')
    const aid = ingest.requests[0].batch.a
    await c.shutdown()

    const again = new FakeIngest()
    const c2 = await newClient(again, {}, storage)
    c2.track('restart')
    await elapse(5000)
    expect(again.events[0].u).toBe('user_42')
    expect(again.requests[0].batch.a).toBe(aid)
    expect(again.events[0].s).toBe(e[2].s) // the session continues across the restart

    c2.track('queued before logout')
    c2.reset()
    c2.track('anonymous')
    await elapse(5000)
    const ev = again.events
    expect(ev[1].u).toBe('user_42')
    expect(ev[2].u).toBeUndefined()
    expect(ev[2].s).not.toBe(ev[1].s)
    expect(again.requests[1].batch.a).toBe(aid) // queued events keep the visitor they were recorded for
    expect(again.requests[again.requests.length - 1].batch.a).not.toBe(aid)
  })

  it('a new session starts after sessionTimeout of inactivity', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    c.track('a')
    await elapse(29 * 60_000)
    c.track('b')
    await elapse(31 * 60_000)
    c.track('c')
    await elapse(5000)
    const s = ingest.events.map((e) => e.s)
    expect(s[0]).toBe(s[1])
    expect(s[2]).not.toBe(s[1])
  })

  it('coming back after the timeout views the current screen again in the new session', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    c.screen('/inbox')
    c.paused()
    await elapse(10 * 60_000)
    c.resumed()
    await elapse(5000)
    expect(ingest.ofType('pageview')).toHaveLength(1)
    c.paused()
    await elapse(40 * 60_000)
    c.resumed()
    await elapse(5000)
    const views = ingest.ofType('pageview')
    expect(views.map((v) => v.path)).toEqual(['/inbox', '/inbox'])
    expect(views[1].s).not.toBe(views[0].s)
  })

  it('sampleRate 0 sends nothing', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest, { sampleRate: 0 })
    c.screen('/a')
    c.track('x')
    c.captureException(new Error('e'))
    await elapse(10_000)
    expect(ingest.requests).toHaveLength(0)
  })
})

describe('events', () => {
  it('screens set path, url and ref; query strings are stripped by default', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    c.screen('settings')
    c.screen('/search?q=shoes#top', { title: 'Search', properties: { tab: 2 } })
    c.track('x')
    await elapse(5000)
    const e = ingest.events
    expect(e[0]).toMatchObject({ path: '/settings', url: 'app:/settings' })
    expect(e[0]).not.toHaveProperty('ref')
    expect(e[1]).toMatchObject({ path: '/search', url: 'app:/search#top', ref: 'app:/settings', title: 'Search', d: { tab: 2 } })
    expect(e[2].path).toBe('/search')
    expect(c.currentScreen).toBe('/search')
  })

  it('captureQueryParams keeps them', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest, { captureQueryParams: true })
    c.screen('/search?q=shoes')
    await elapse(5000)
    expect(ingest.events[0].url).toBe('app:/search?q=shoes')
  })

  it('beforeSend can change and drop events; a throwing hook keeps the event', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest, {
      beforeSend: (e) => {
        if (e.d?.name === 'drop') return null
        if (e.d?.name === 'boom') throw new Error()
        return { ...e, path: '/redacted' }
      },
    })
    c.track('keep')
    c.track('drop')
    c.track('boom')
    await elapse(5000)
    expect(ingest.events.map((e) => e.d.name)).toEqual(['keep', 'boom'])
    expect(ingest.events[0].path).toBe('/redacted')
  })

  it('values JSON cannot hold are sent as strings', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    c.track('x', { nan: NaN, inf: Infinity, big: BigInt(7), list: [1, 2.5, null] })
    await elapse(5000)
    expect(ingest.events[0].d.props).toEqual({ nan: 'NaN', inf: 'Infinity', big: '7', list: [1, 2.5, null] })
  })
})

describe('errors', () => {
  const hermes = 'TypeError: Cannot read property \'total\' of undefined\n    at checkout (address at index.android.bundle:1:23456)\n    at onPress (address at index.android.bundle:1:9876)'

  it('reports name, message, the Hermes stack and its first frame', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    const err = new TypeError("Cannot read property 'total' of undefined")
    err.stack = hermes
    c.captureException(err, { orderId: 7 })
    await elapse(1000)
    expect(ingest.ofType('error')[0].d).toEqual({
      msg: "TypeError: Cannot read property 'total' of undefined",
      kind: 'manual',
      stack: hermes,
      src: 'index.android.bundle',
      line: 1,
      col: 23456,
      extra: { orderId: 7 },
    })
  })

  it('reads development bundle frames, without their query string, and JavaScriptCore frames', () => {
    const dev = 'Error: x\n    at Cart (http://10.0.2.2:8081/index.bundle//&platform=android&dev=true?x=1:120:33)'
    expect(errorData(Object.assign(new Error('x'), { stack: dev }), 'error', (u) => u.replace(/\?[^#]*/, ''))).toMatchObject({
      src: 'http://10.0.2.2:8081/index.bundle//&platform=android&dev=true', line: 120, col: 33,
    })
    const jsc = 'checkout@http://localhost:8081/index.bundle:12:7\nonPress@http://localhost:8081/index.bundle:40:2'
    expect(errorData(Object.assign(new Error('x'), { stack: jsc }), 'error')).toMatchObject({ src: 'http://localhost:8081/index.bundle', line: 12, col: 7 })
    expect(errorData('plain string', 'rejection')).toEqual({ msg: 'plain string', kind: 'rejection' })
    expect(errorData({ code: 42 }, 'rejection')).toEqual({ msg: '{"code":42}', kind: 'rejection' })
  })

  it('identical errors within 5 s become one event with a count; at most 30 a minute', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    for (let i = 0; i < 3; i++) c.reportError(new Error('same'))
    for (let i = 0; i < 40; i++) c.reportError(new Error(`distinct ${i}`))
    await elapse(2000)
    const errors = ingest.ofType('error')
    expect(errors[0].d.count).toBe(3)
    expect(errors).toHaveLength(30)
  })
})

describe('taps and requests', () => {
  it('three taps within a second are one rage click', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    c.screen('/checkout')
    c.tap('pay', { name: 'pay', label: 'Pay now', tag: 'Pressable', x: 10.4, y: 20.6, width: 400, height: 800 })
    await elapse(200)
    c.tap('pay')
    await elapse(200)
    c.tap('pay')
    c.tap('pay')
    await elapse(5000)
    const clicks = ingest.ofType('click')
    expect(clicks).toHaveLength(3)
    expect(clicks[0].d).toEqual({ sel: 'pay', tag: 'Pressable', name: 'pay', text: 'Pay now', x: 10, y: 21, vw: 400, vh: 800 })
    expect(clicks[2].d.rage).toBe(4)
    expect(clicks[0].path).toBe('/checkout')
  })

  it('traceparent is a sampled W3C header, limited by traceOrigins and never for the SDK itself', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    expect(c.traceparent('https://api.example.com/orders')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(c.traceparent(`${ENDPOINT}/ingest`)).toBeNull()
    const limited = await newClient(ingest, { traceOrigins: ['https://api.example.com/'] })
    expect(limited.traceparent('https://api.example.com/x')).not.toBeNull()
    expect(limited.traceparent('https://cdn.example.com/x')).toBeNull()
    expect((await newClient(ingest, { tracePropagation: false })).traceparent('https://api.example.com/x')).toBeNull()
  })

  it('captureHttpError reports method, clean url, status, duration and trace; ignores httpIgnore', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest, { httpIgnore: [/\/health/] })
    const tp = c.traceparent('https://api.example.com/orders')!
    c.captureHttpError({ method: 'post', url: 'https://api.example.com/orders?token=secret', status: 503, statusText: 'Service Unavailable', duration: 120.4, traceparent: tp, kind: 'xhr' })
    c.captureHttpError({ method: 'get', url: 'https://api.example.com/health', status: 500 })
    c.captureHttpError({ method: 'get', url: `${ENDPOINT}/ingest`, status: 500 })
    await elapse(2000)
    const [, trace, span] = tp.split('-')
    expect(ingest.ofType('http_error').map((e) => e.d)).toEqual([
      { method: 'POST', url: 'https://api.example.com/orders', status: 503, statusText: 'Service Unavailable', dur: 120, kind: 'xhr', trace, span },
    ])
  })
})
