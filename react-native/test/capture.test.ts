import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hookErrors } from '../src/errors'
import { startHttp } from '../src/http'
import { elapse, FakeIngest, newClient } from './helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

/** Enough of React Native's XMLHttpRequest: open, send, headers and the events it dispatches. */
class FakeXHR {
  static last: FakeXHR
  method = ''
  url = ''
  headers: Record<string, string> = {}
  status = 0
  statusText = ''
  private listeners: Record<string, (() => void)[]> = {}
  open(method: string, url: string) {
    this.method = method
    this.url = url
  }
  setRequestHeader(n: string, v: string) {
    this.headers[n.toLowerCase()] = v
  }
  send() {
    FakeXHR.last = this
  }
  addEventListener(t: string, fn: () => void) {
    ;(this.listeners[t] ??= []).push(fn)
  }
  removeEventListener(t: string, fn: () => void) {
    this.listeners[t] = (this.listeners[t] ?? []).filter((f) => f !== fn)
  }
  finish(status: number, text = '', abort = false) {
    this.status = status
    this.statusText = text
    if (abort) this.listeners.abort?.forEach((f) => f())
    ;[...(this.listeners.loadend ?? [])].forEach((f) => f())
  }
}

describe('requests (XMLHttpRequest, under fetch)', () => {
  const g = globalThis as { XMLHttpRequest?: unknown }
  beforeEach(() => {
    g.XMLHttpRequest = FakeXHR
  })
  afterEach(() => {
    delete g.XMLHttpRequest
  })

  const request = (method: string, url: string, headers: Record<string, string> = {}) => {
    const x = new (g.XMLHttpRequest as typeof FakeXHR)()
    x.open(method, url)
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v)
    x.send()
    return x
  }

  it('adds traceparent and reports failures with their trace, not successes or aborts', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    const stop = startHttp(() => c)
    const ok = request('GET', 'https://api.example.com/ok')
    ok.finish(200)
    const bad = request('post', 'https://api.example.com/orders?token=1')
    const tp = bad.headers.traceparent
    expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    bad.finish(503, 'Service Unavailable')
    request('GET', 'https://api.example.com/gone').finish(0)
    request('GET', 'https://api.example.com/cancelled').finish(0, '', true)
    const own = request('GET', 'https://api.example.com/own', { traceparent: '00-a-b-01' })
    expect(own.headers.traceparent).toBe('00-a-b-01')
    request('POST', 'https://wgo.test/ingest').finish(500)
    await elapse(2000)
    const d = ingest.ofType('http_error').map((e) => e.d)
    expect(d).toHaveLength(2)
    expect(d[0]).toMatchObject({ method: 'POST', url: 'https://api.example.com/orders', status: 503, kind: 'xhr', trace: tp.split('-')[1] })
    expect(d[1]).toMatchObject({ url: 'https://api.example.com/gone', status: 0 })
    stop()
    expect(request('GET', 'https://api.example.com/after').headers.traceparent).toBeUndefined()
  })

  it('captureHttpErrors off still propagates the trace', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest, { captureHttpErrors: false })
    const stop = startHttp(() => c)
    const x = request('GET', 'https://api.example.com/x')
    expect(x.headers.traceparent).toBeTruthy()
    x.finish(500)
    await elapse(2000)
    expect(ingest.ofType('http_error')).toHaveLength(0)
    stop()
  })
})

describe('errors (ErrorUtils, Hermes)', () => {
  const g = globalThis as { ErrorUtils?: unknown; HermesInternal?: unknown }
  afterEach(() => {
    delete g.ErrorUtils
    delete g.HermesInternal
  })

  it('reports uncaught errors, then hands them on; a fatal one only after the queue is saved', async () => {
    const ingest = new FakeIngest(() => -1)
    const c = await newClient(ingest)
    const prev = vi.fn()
    let handler = prev as (e: unknown, fatal?: boolean) => void
    g.ErrorUtils = { getGlobalHandler: () => handler, setGlobalHandler: (h: typeof handler) => (handler = h) }
    const stop = hookErrors(() => c)
    expect(handler).not.toBe(prev)
    handler(new Error('soft'), false)
    expect(prev).toHaveBeenCalledTimes(1)
    const saved = vi.spyOn(c, 'saveNow')
    handler(new Error('fatal'), true)
    expect(saved).toHaveBeenCalled()
    await elapse(0)
    expect(prev).toHaveBeenCalledTimes(2)
    expect(prev).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'fatal' }), true)
    stop()
    expect(handler).toBe(prev)
  })

  it('reports unhandled promise rejections through Hermes', async () => {
    const ingest = new FakeIngest()
    const c = await newClient(ingest)
    let opts: { onUnhandled: (id: number, r: unknown) => void } | undefined
    g.HermesInternal = { enablePromiseRejectionTracker: (o: typeof opts) => (opts = o) }
    hookErrors(() => c)
    opts!.onUnhandled(1, new Error('nope'))
    await elapse(2000)
    expect(ingest.ofType('error')[0].d).toMatchObject({ msg: 'Error: nope', kind: 'rejection' })
  })
})
