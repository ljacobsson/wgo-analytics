import { resolve, type ResolvedConfig, type WgoConfig } from './config'
import type { WgoEvent, WgoEventType } from './event'
import { Session } from './session'
import { Cache } from './storage'
import { fetchSender, Transport, type Sender } from './transport'
import { isError, matchesAny, truncate, uuid } from './util'

export const SDK_VERSION = '0.1.0'
export const SDK_NAME = `wgo-react-native/${SDK_VERSION}`

const STACK_MAX = 4000
const COALESCE_MS = 5000
const ERRORS_PER_MINUTE = 30

/**
 * The first stack frame with a location. Hermes and V8: `at fn (address at index.android.bundle:1:2345)`,
 * `at fn (http://10.0.2.2:8081/index.bundle?platform=android:12:3)` or `at http://…:12:3`; JavaScriptCore:
 * `fn@http://…:12:3`.
 */
const FRAME = /^\s*at (?:.*?\()?(?:address at )?(.+?):(\d+):(\d+)\)?\s*$|^[^@\s]*@(.+?):(\d+):(\d+)\s*$/m

export type ErrorKind = 'error' | 'rejection' | 'manual'

export interface TapInfo {
  name?: string
  label?: string
  tag?: string
  x?: number
  y?: number
  width?: number
  height?: number
  priority?: boolean
}

export interface HttpError {
  method: string
  url: string
  /** 0: no response (network failure, timeout). */
  status: number
  statusText?: string
  /** Milliseconds. */
  duration?: number
  /** The `traceparent` header the request was sent with, linking it to the backend trace. */
  traceparent?: string | null
  kind?: string
}

/** The SDK's state for one write key. Apps use the `Wgo` facade, which creates one of these in `Wgo.init`. */
export class WgoClient {
  readonly cfg: ResolvedConfig
  readonly endpoint: string
  readonly session: Session
  /** Merged into every batch (`ctx`): device and app details, plus whatever `setContext` adds. */
  readonly ctx: Record<string, unknown>
  private readonly transport: Transport
  private readonly store: Cache
  private stopped = false
  private path = '/'
  private url = 'app:/'
  private title: string | undefined
  private hasScreen = false
  private lastError: { key: string; ev: WgoEvent; at: number } | null = null
  private errorStamps: number[] = []
  private streak: { sel: string; times: number[]; ev: WgoEvent | null } | null = null

  constructor(config: WgoConfig, store: Cache, context: Record<string, unknown> = {}, send: Sender = fetchSender) {
    this.cfg = resolve(config)
    this.endpoint = this.cfg.endpoint.replace(/\/+$/, '')
    this.store = this.cfg.memoryOnly ? Cache.memory() : store
    this.session = new Session(this.cfg.sessionTimeout, this.cfg.sampleRate, this.store)
    this.ctx = { ...context, sdk: SDK_NAME }
    if (this.cfg.release) this.ctx.release = this.cfg.release
    if (this.cfg.environment) this.ctx.env = this.cfg.environment
    this.transport = new Transport(
      `${this.endpoint}/ingest`, this.cfg, send, this.store, WgoClient.queueKey(this.cfg.writeKey),
      () => ({ k: this.cfg.writeKey, ctx: this.ctx }), (m, d) => this.log(m, d),
    )
    this.transport.restore()
  }

  /** The storage key of the unsent events: read at start along with the session's. */
  static queueKey(writeKey: string): string {
    return `wgo:q:${writeKey}`
  }

  /** Events waiting to be sent. */
  get queued(): number {
    return this.transport.length
  }

  get isStopped(): boolean {
    return this.stopped
  }

  /** The current screen's name. */
  get currentScreen(): string {
    return this.path
  }

  log(msg: string, detail?: unknown): void {
    // eslint-disable-next-line no-console
    if (this.cfg.debug) console.log(`[wgo] ${msg}`, ...(detail !== undefined ? [detail] : []))
  }

  /** Queues an event of `type` on the current screen. Returns it, or null when it was dropped. */
  emit(type: WgoEventType, d?: Record<string, unknown>, priority = false, ref?: string): WgoEvent | null {
    try {
      if (this.stopped) return null
      const s = this.session.touch()
      if (!s.sampled) return null
      let e: WgoEvent = { id: uuid(), t: type, ts: Date.now(), s: s.id, url: this.url, path: this.path }
      if (this.session.uid) e.u = this.session.uid
      if (this.title !== undefined) e.title = this.title
      if (ref !== undefined) e.ref = ref
      if (d !== undefined) e.d = d
      const bs = this.cfg.beforeSend
      if (bs) {
        let r: WgoEvent | null = e
        try {
          r = bs(e)
        } catch { /* a throwing hook must not lose the event */ }
        if (!r) return null
        e = r
      }
      this.transport.push(e, this.session.aid, priority || type === 'error' || type === 'http_error')
      return e
    } catch (err) {
      this.log('emit failed', err)
      return null
    }
  }

  clean(url: string): string {
    return this.cfg.captureQueryParams ? url : url.replace(/\?[^#]*/, '')
  }

  /** A screen view (a `pageview` event). `name` is the screen name, e.g. `/settings`; a leading `/` is added. */
  screen(name: string, options?: { title?: string; properties?: Record<string, unknown> }): void {
    if (this.stopped) return
    let n = String(name).trim() || '/'
    if (!n.startsWith('/')) n = `/${n}`
    const cut = n.search(/[?#]/)
    const prev = this.hasScreen ? this.url : undefined
    this.path = cut < 0 ? n : n.slice(0, cut)
    this.url = this.clean(`app:${n}`)
    this.title = options?.title
    this.hasScreen = true
    this.emit('pageview', options?.properties ? { ...options.properties } : undefined, false, prev)
  }

  track(name: string, properties?: Record<string, unknown>): void {
    this.emit('custom', properties ? { name, props: { ...properties } } : { name })
  }

  /** Attaches `userId` (`u`) to this and every later event, until `reset`. */
  identify(userId: string, traits?: Record<string, unknown>): void {
    if (this.stopped) return
    this.session.identify(String(userId))
    this.emit('identify', traits ? { traits: { ...traits } } : {})
  }

  /** Logout: forget the user and continue as a new anonymous visitor with a new session. Queued events keep theirs. */
  reset(): void {
    this.session.reset()
    void this.transport.flush()
  }

  /** Merged into every batch's `ctx`. */
  setContext(values: Record<string, unknown>): void {
    Object.assign(this.ctx, values, { sdk: SDK_NAME })
  }

  /** Reports a caught error (kind `manual`). `extra` is stored with it. */
  captureException(error: unknown, extra?: Record<string, unknown>): void {
    this.reportError(error, 'manual', extra)
  }

  /** Reports an error. Identical errors within 5 seconds are counted on one event; at most 30 per minute. */
  reportError(error: unknown, kind: ErrorKind = 'error', extra?: Record<string, unknown>): void {
    try {
      if (this.stopped) return
      const now = Date.now()
      const d = errorData(error, kind, (u) => this.clean(u))
      if (extra) d.extra = { ...extra }
      const key = `${d.msg}|${d.src ?? ''}|${d.line ?? ''}`
      const l = this.lastError
      if (l && l.key === key && now - l.at < COALESCE_MS && this.transport.has(l.ev) && l.ev.d) {
        l.ev.d.count = ((l.ev.d.count as number | undefined) ?? 1) + 1
        l.at = now
        return
      }
      this.errorStamps = this.errorStamps.filter((t) => now - t < 60_000)
      if (this.errorStamps.length >= ERRORS_PER_MINUTE) return
      this.errorStamps.push(now)
      const ev = this.emit('error', d, true)
      if (ev) this.lastError = { key, ev, at: now }
    } catch (err) {
      this.log('error report failed', err)
    }
  }

  /** A tap (a `click` event) on the control `sel` identifies. Coordinates and sizes are dp (logical pixels). */
  tap(sel: string, t: TapInfo = {}): void {
    if (this.stopped) return
    const now = Date.now()
    const s = this.streak
    if (s && s.sel === sel) {
      s.times = [...s.times.filter((x) => now - x <= 1000), now]
    } else {
      this.streak = { sel, times: [now], ev: null }
    }
    const st = this.streak!
    const rage = st.times.length
    if (rage < 3) {
      st.ev = null
    } else if (st.ev) {
      // already reported this rage burst: only bump the count while it's still queued
      if (this.transport.has(st.ev) && st.ev.d) st.ev.d.rage = rage
      return
    }
    const d: Record<string, unknown> = { sel: truncate(sel, 200), tag: t.tag ?? 'View' }
    if (t.name !== undefined) d.name = t.name
    if (t.label) d.text = truncate(t.label, 80)
    d.x = Math.round(t.x ?? 0)
    d.y = Math.round(t.y ?? 0)
    d.vw = Math.round(t.width ?? 0)
    d.vh = Math.round(t.height ?? 0)
    if (rage >= 3) d.rage = rage
    const ev = this.emit('click', d, t.priority ?? false)
    if (rage >= 3) st.ev = ev
  }

  /** False for the SDK's own requests and URLs matching `httpIgnore`: those are never reported. */
  reportsUrl(url: string): boolean {
    return !url.startsWith(`${this.endpoint}/`) && !matchesAny(this.cfg.httpIgnore, url)
  }

  /** The W3C `traceparent` header value for a request to `url`, or null (turned off, or not in `traceOrigins`). */
  traceparent(url: string): string | null {
    if (!this.cfg.tracePropagation || this.stopped || url.startsWith(`${this.endpoint}/`)) return null
    if (this.cfg.traceOrigins.length && !matchesAny(this.cfg.traceOrigins, url)) return null
    // random v4 uuids: never all zeros, as W3C requires
    return `00-${uuid().replace(/-/g, '')}-${uuid().replace(/-/g, '').slice(16)}-01`
  }

  /** Reports a failed request (an `http_error` event). */
  captureHttpError(h: HttpError): void {
    if (this.stopped || !this.reportsUrl(h.url)) return
    const d: Record<string, unknown> = { method: String(h.method || 'GET').toUpperCase(), url: this.clean(h.url), status: h.status }
    if (h.statusText) d.statusText = h.statusText
    d.dur = Math.round(h.duration ?? 0)
    d.kind = h.kind ?? 'manual'
    const parts = h.traceparent?.split('-')
    if (parts && parts.length === 4) {
      d.trace = parts[1]
      d.span = parts[2]
    }
    this.emit('http_error', d)
  }

  /** The app went to the background: save the session and start sending, keeping the queue in storage. */
  paused(): void {
    if (this.stopped) return
    this.session.save()
    this.transport.pause()
  }

  /** The app came back. After the session timed out, the current screen is viewed again in the new session. */
  resumed(): void {
    if (this.stopped) return
    if (this.hasScreen && this.session.expired) this.emit('pageview')
    this.transport.resume()
  }

  /** Writes the queue to storage now and resolves once it's written (at most `timeout` ms): the app is dying. */
  saveNow(timeout = 1000): Promise<void> {
    try {
      this.session.save()
      this.transport.persistNow()
    } catch { /* dying anyway */ }
    return Promise.race([this.store.settled(), new Promise<void>((r) => setTimeout(r, timeout))])
  }

  /** Sends everything queued. */
  flush(): Promise<void> {
    return this.transport.flush()
  }

  /** Sends what's queued (waiting at most `timeout` ms), then stops. Unsent events stay in storage. */
  async shutdown(timeout = 2000): Promise<void> {
    if (this.stopped) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([this.transport.flush(), new Promise<void>((r) => (timer = setTimeout(r, timeout)))])
    clearTimeout(timer)
    this.stopped = true
    this.transport.close()
  }
}

/** The `error` event payload for anything thrown: an Error's `Name: message` and stack, or the value as a string. */
export function errorData(error: unknown, kind: ErrorKind, clean: (url: string) => string = (u) => u): Record<string, unknown> {
  let msg: string
  let stack: string | undefined
  if (isError(error)) {
    msg = error.message ? `${error.name || 'Error'}: ${error.message}` : error.name || 'Error'
    stack = typeof error.stack === 'string' ? error.stack : undefined
  } else {
    try {
      msg = typeof error === 'string' ? error : JSON.stringify(error) ?? String(error)
    } catch {
      msg = String(error)
    }
  }
  const d: Record<string, unknown> = { msg: truncate(msg || 'Unknown error', 1000), kind }
  if (stack && stack.trim()) {
    d.stack = truncate(stack, STACK_MAX)
    const m = FRAME.exec(stack)
    if (m) {
      d.src = clean(m[1] ?? m[4])
      d.line = Number(m[2] ?? m[5])
      d.col = Number(m[3] ?? m[6])
    }
  }
  return d
}
