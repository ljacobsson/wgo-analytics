import type { ResolvedConfig } from './config'
import { eventFrom, type WgoEvent } from './event'
import type { Cache } from './storage'
import { byteLen, encodeJson } from './util'

/** POSTs a batch body; resolves with the HTTP status, rejects when there was no response. */
export type Sender = (url: string, body: string, contentType: string) => Promise<number>

const REQUEST_TIMEOUT = 30_000

/** The app's `fetch`, with a timeout. The SDK's own requests are never reported (they go to its endpoint). */
export const fetchSender: Sender = async (url, body, contentType) => {
  const Ctl = (globalThis as { AbortController?: typeof AbortController }).AbortController
  const ctl = Ctl ? new Ctl() : undefined
  const timer = setTimeout(() => ctl?.abort(), REQUEST_TIMEOUT)
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': contentType }, body, signal: ctl?.signal })
    return res.status
  } finally {
    clearTimeout(timer)
  }
}

interface Item {
  e: WgoEvent
  /** The anonymous id the event was recorded under: a batch carries one (`a`), so `reset` mustn't relabel queued events. */
  aid: string
  n: number
}

type Result = 'ok' | 'retry' | 'drop'

/**
 * Batches events and POSTs them to `/ingest`: one request in flight, max-latency deadlines, retries with backoff,
 * and a copy of the queue in storage. Mirrors the web SDK's transport (sdk/src/transport.ts) and the Flutter and
 * Kotlin SDKs'.
 */
export class Transport {
  private q: Item[] = []
  private inflight: Item[] = []
  private bytes = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private deadline = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private blockedUntil = 0
  private attempt = 0
  private busy = false
  private closed = false
  private running: Promise<void> = Promise.resolve()

  constructor(
    private readonly url: string,
    private readonly cfg: ResolvedConfig,
    private readonly send: Sender,
    private readonly store: Cache,
    private readonly key: string,
    /** Batch fields besides `a`, `sentAt` and `e`: the write key and context, read at send time. */
    private readonly meta: () => Record<string, unknown>,
    private readonly log: (msg: string, detail?: unknown) => void,
  ) {}

  private get persist(): boolean {
    return this.cfg.persist && !this.cfg.memoryOnly
  }

  get length(): number {
    return this.q.length
  }

  has(e: WgoEvent): boolean {
    return this.q.some((i) => i.e === e)
  }

  push(e: WgoEvent, aid: string, priority = false): void {
    if (this.closed) return
    let n: number
    try {
      n = byteLen(encodeJson(e)) + 1
    } catch (err) {
      return this.log('event not serializable, dropped', err)
    }
    if (n >= this.cfg.maxBatchBytes) return this.log('event too large, dropped', e.t)
    this.q.push({ e, aid, n })
    this.bytes += n
    this.trim()
    this.persistSoon()
    if (this.q.length >= this.cfg.maxBatchSize || this.bytes >= this.cfg.maxBatchBytes * 0.8) this.schedule(0)
    else this.schedule(priority ? this.cfg.priorityFlushDelay : this.cfg.flushInterval)
  }

  /** Loads events left over from an earlier run (closed while offline, or killed before sending) and sends them. */
  restore(): void {
    if (!this.persist) return
    const raw = this.store.get(this.key)
    if (raw == null) return
    this.store.remove(this.key) // ours now; persistSoon() rewrites them while they stay queued
    try {
      const arr = JSON.parse(raw)
      if (!Array.isArray(arr)) return
      const old: Item[] = []
      for (const x of arr) {
        const e = x && typeof x.a === 'string' ? eventFrom(x.e) : null
        if (e) old.push({ e, aid: x.a, n: byteLen(encodeJson(e)) + 1 })
      }
      this.q.unshift(...old)
      this.bytes += old.reduce((a, i) => a + i.n, 0)
      this.trim()
      if (this.q.length) {
        this.persistSoon()
        this.schedule(0)
      }
    } catch { /* corrupt, ignore */ }
  }

  /** Max-latency deadline: an earlier deadline is never pushed later. */
  private schedule(delay: number): void {
    const at = Date.now() + delay
    if (this.timer && this.deadline <= at) return
    if (this.timer) clearTimeout(this.timer)
    this.deadline = at
    this.timer = setTimeout(() => {
      this.timer = null
      this.deadline = 0
      void this.flush()
    }, delay)
  }

  /** Sends everything queued. Resolves when the queue is empty, or sending has to wait (backoff, closed). */
  flush(): Promise<void> {
    if (this.busy) return this.running
    this.busy = true
    return (this.running = this.drain())
  }

  /** The app came back to the foreground: skip any pending backoff and send. */
  resume(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.blockedUntil = 0
    void this.flush()
  }

  /** The app is going to the background and may be suspended or killed: write the queue now and start sending. */
  pause(): void {
    this.persistNow()
    void this.flush()
  }

  private async drain(): Promise<void> {
    try {
      while (this.q.length && !this.closed && Date.now() >= this.blockedUntil) {
        const items = this.take()
        this.inflight = items
        const r = await this.sendBatch(items)
        this.inflight = []
        if (r !== 'retry') {
          this.attempt = 0
          this.persistSoon()
          continue
        }
        if (this.closed) {
          this.requeue(items)
          this.persistNow()
          break
        }
        if (++this.attempt > this.cfg.maxRetries) {
          this.log(`giving up on batch after ${this.cfg.maxRetries} retries`)
          this.attempt = 0
          this.persistSoon()
          continue
        }
        this.requeue(items)
        const delay = Math.round(Math.min(60_000, 1000 * 2 ** (this.attempt - 1) * (1 + Math.random() * 0.2)))
        this.blockedUntil = Date.now() + delay
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null
          this.blockedUntil = 0
          void this.flush()
        }, delay)
        break
      }
    } finally {
      this.busy = false
    }
  }

  /** The next batch: up to `maxBatchSize` events and `maxBatchBytes`, all of one anonymous id. */
  private take(): Item[] {
    let size = byteLen(encodeJson({ ...this.meta(), a: this.q[0].aid, sentAt: Date.now(), e: [] }))
    const out: Item[] = []
    while (this.q.length && out.length < this.cfg.maxBatchSize) {
      const it = this.q[0]
      if (out.length && (size + it.n > this.cfg.maxBatchBytes || it.aid !== out[0].aid)) break
      this.q.shift()
      this.bytes -= it.n
      size += it.n
      out.push(it)
    }
    return out
  }

  private async sendBatch(items: Item[]): Promise<Result> {
    let body: string
    try {
      body = encodeJson({ ...this.meta(), a: items[0].aid, sentAt: Date.now(), e: items.map((i) => i.e) })
    } catch (err) {
      this.log('batch not serializable, dropped', err)
      return 'drop'
    }
    try {
      // text/plain, as from the web SDK; gzip isn't available in React Native without a native module
      const status = await this.send(this.url, body, 'text/plain;charset=UTF-8')
      if (status >= 200 && status < 300) {
        this.log(`sent ${items.length} events`)
        return 'ok'
      }
      if (status === 429 || status >= 500) return 'retry'
      this.log(`batch rejected with ${status}, dropped`)
      return 'drop'
    } catch (err) {
      this.log('send failed', err)
      return 'retry'
    }
  }

  private requeue(items: Item[]): void {
    this.q.unshift(...items)
    this.bytes += items.reduce((a, i) => a + i.n, 0)
    this.trim()
    this.persistSoon()
  }

  private trim(): void {
    while (this.q.length > this.cfg.maxQueueSize) this.bytes -= this.q.shift()!.n
  }

  private persistSoon(): void {
    if (!this.persist || this.persistTimer) return
    if (this.closed) return this.persistNow()
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistNow()
    }, 1000)
  }

  persistNow(): void {
    if (!this.persist) return
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = null
    const all = [...this.inflight, ...this.q]
    const keep = all.length > this.cfg.maxQueueSize ? all.slice(all.length - this.cfg.maxQueueSize) : all
    if (!keep.length) return this.store.remove(this.key)
    try {
      this.store.set(this.key, encodeJson(keep.map((i) => ({ a: i.aid, e: i.e }))))
    } catch { /* not serializable: nothing to keep */ }
  }

  /** Stops sending: writes the queue to storage and cancels timers. A request in flight still completes. */
  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.timer = this.retryTimer = null
    this.persistNow()
  }
}
