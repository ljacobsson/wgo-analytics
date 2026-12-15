import { VERSION } from './version'

export type AttrValue = string | number | boolean | string[] | number[] | undefined | null

export interface SpanEvent { name: string; time: number; attributes: Record<string, AttrValue> }
export interface SpanData {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  /** OTLP SpanKind: 1 internal, 2 server, 3 client */
  kind: number
  /** ms since the epoch */
  start: number
  end: number
  attributes: Record<string, AttrValue>
  /** OTLP status code: 0 unset, 1 ok, 2 error */
  status?: { code: number; message?: string }
  events: SpanEvent[]
}

/** Attributes that are always doubles in OTLP, even when the value happens to be a whole number. */
const DOUBLES = new Set(['wgo.llm.cost_usd', 'gen_ai.client.operation.time_to_first_chunk', 'gen_ai.request.temperature', 'gen_ai.request.top_p', 'gen_ai.request.frequency_penalty', 'gen_ai.request.presence_penalty'])

type AnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean } | { arrayValue: { values: AnyValue[] } }

function anyValue(v: string | number | boolean, key?: string): AnyValue {
  if (typeof v === 'string') return { stringValue: v }
  if (typeof v === 'boolean') return { boolValue: v }
  return Number.isInteger(v) && !(key && DOUBLES.has(key)) ? { intValue: String(v) } : { doubleValue: Number.isFinite(v) ? v : 0 }
}

export function encodeAttributes(attrs: Record<string, AttrValue>): { key: string; value: AnyValue }[] {
  const out: { key: string; value: AnyValue }[] = []
  for (const [key, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue
    out.push({ key, value: Array.isArray(v) ? { arrayValue: { values: (v as (string | number)[]).map((x) => anyValue(x, key)) } } : anyValue(v, key) })
  }
  return out
}

const nano = (ms: number): string => `${Math.floor(ms)}${String(Math.round((ms % 1) * 1e6)).padStart(6, '0')}`

export function encodeSpan(s: SpanData): object {
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
    name: s.name,
    kind: s.kind,
    startTimeUnixNano: nano(s.start),
    endTimeUnixNano: nano(Math.max(s.end, s.start)),
    attributes: encodeAttributes(s.attributes),
    ...(s.events.length ? { events: s.events.map((e) => ({ timeUnixNano: nano(e.time), name: e.name, attributes: encodeAttributes(e.attributes) })) } : {}),
    ...(s.status ? { status: { code: s.status.code, ...(s.status.message ? { message: s.status.message } : {}) } } : {}),
  }
}

export interface ExporterOptions {
  url: string
  writeKey: string
  serviceName: string
  fetch: typeof fetch
  onError: (e: unknown) => void
  flushTimeoutMs: number
  batchDelayMs: number
  maxBodyBytes: number
}

const enc = new TextEncoder()

/** Batches ended spans and posts them as OTLP/JSON. Never throws. */
export class Exporter {
  private queue: SpanData[] = []
  private inflight = new Set<Promise<void>>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly head: string
  constructor(private o: ExporterOptions) {
    const resource = encodeAttributes({ 'service.name': o.serviceName, 'telemetry.sdk.name': 'wgo-ai', 'telemetry.sdk.version': VERSION, 'telemetry.sdk.language': 'nodejs' })
    this.head = `{"resourceSpans":[{"resource":{"attributes":${JSON.stringify(resource)}},"scopeSpans":[{"scope":{"name":"wgo-ai","version":"${VERSION}"},"spans":[`
  }

  add(span: SpanData): void {
    this.queue.push(span)
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.drain() }, this.o.batchDelayMs)
      ;(this.timer as { unref?: () => void }).unref?.()
    }
  }

  /** Splits the queue into request bodies under maxBodyBytes and starts sending them. */
  private drain(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    const spans = this.queue.splice(0)
    if (!spans.length) return
    const tail = ']}]}]}'
    const budget = this.o.maxBodyBytes - this.head.length - tail.length
    let parts: string[] = []
    let size = 0
    const send = () => { if (parts.length) this.post(this.head + parts.join(',') + tail); parts = []; size = 0 }
    for (const s of spans) {
      let json: string
      try { json = JSON.stringify(encodeSpan(s)) } catch (e) { this.o.onError(e); continue }
      const n = enc.encode(json).length + 1
      if (parts.length && size + n > budget) send()
      parts.push(json)
      size += n
    }
    send()
  }

  private post(body: string): void {
    const p: Promise<void> = this.send(body).catch((e) => this.o.onError(e)).finally(() => { this.inflight.delete(p) })
    this.inflight.add(p)
  }

  private async send(body: string): Promise<void> {
    let last: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.o.fetch(this.o.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wgo-key': this.o.writeKey }, body })
        if (res.status < 500) {
          if (!res.ok) this.o.onError(new Error(`WGO rejected spans: HTTP ${res.status}`))
          return
        }
        last = new Error(`WGO ingest failed: HTTP ${res.status}`)
      } catch (e) { last = e }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 100))
    }
    this.o.onError(last)
  }

  /** Sends what is queued and waits for in-flight requests, for at most flushTimeoutMs. */
  async flush(): Promise<void> {
    try {
      this.drain()
      if (!this.inflight.size) return
      let t: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<void>((r) => { t = setTimeout(r, this.o.flushTimeoutMs) })
      await Promise.race([Promise.all([...this.inflight]).then(() => undefined), timeout])
      clearTimeout(t)
    } catch (e) { this.o.onError(e) }
  }
}
