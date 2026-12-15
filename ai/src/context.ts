/** The WGO trace context a call runs in: AI SDK spans started inside it become children of `spanId`. */
export interface WgoContext {
  traceId: string
  /** the span new spans nest under */
  spanId: string
  /** put on every span as `enduser.id` */
  user?: string
  /** put on every span as `session.id` */
  session?: string
}

const hex = (bytes: number): string => {
  const a = new Uint8Array(bytes)
  globalThis.crypto.getRandomValues(a)
  let s = ''
  for (const b of a) s += b.toString(16).padStart(2, '0')
  return s
}
const nonZero = (bytes: number): string => {
  for (;;) { const h = hex(bytes); if (/[1-9a-f]/.test(h)) return h }
}
export const newTraceId = (): string => nonZero(16)
export const newSpanId = (): string => nonZero(8)

const TP = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/

/** Parses a W3C `traceparent` header value; null when malformed or all zero. */
export function parseTraceparent(v: unknown): { traceId: string; spanId: string; flags: string } | null {
  if (typeof v !== 'string') return null
  const m = TP.exec(v.trim().toLowerCase())
  if (!m || m[1] === 'ff' || /^0+$/.test(m[2]) || /^0+$/.test(m[3])) return null
  return { traceId: m[2], spanId: m[3], flags: m[4] }
}
export const formatTraceparent = (traceId: string, spanId: string): string => `00-${traceId}-${spanId}-01`

interface Store {
  run<T>(ctx: WgoContext, fn: () => T): T
  get(): WgoContext | undefined
}

const KEY = Symbol.for('wgo-ai.context-store')
type G = { [KEY]?: Store; AsyncLocalStorage?: new () => AlsLike; process?: { getBuiltinModule?: (id: string) => { AsyncLocalStorage?: new () => AlsLike } | undefined } }
interface AlsLike { run<T>(v: WgoContext, fn: () => T): T; getStore(): WgoContext | undefined }

function alsStore(ALS: new () => AlsLike): Store {
  const als = new ALS()
  return { run: (c, fn) => als.run(c, fn), get: () => als.getStore() }
}

/** Without AsyncLocalStorage: one active context, restored when the function settles. Fine for one call at a time. */
function fallbackStore(): Store {
  let cur: WgoContext | undefined
  return {
    get: () => cur,
    run(c, fn) {
      const prev = cur
      cur = c
      let r: unknown
      try { r = fn() } catch (e) { cur = prev; throw e }
      if (r && typeof (r as Promise<unknown>).then === 'function') {
        const restore = () => { cur = prev }
        ;(r as Promise<unknown>).then(restore, restore)
      } else cur = prev
      return r as ReturnType<typeof fn>
    },
  }
}

function store(): Store {
  const g = globalThis as unknown as G
  if (g[KEY]) return g[KEY]
  let ALS: (new () => AlsLike) | undefined = g.AsyncLocalStorage
  if (!ALS) { try { ALS = g.process?.getBuiltinModule?.('node:async_hooks')?.AsyncLocalStorage } catch { /* not available */ } }
  return (g[KEY] = ALS ? alsStore(ALS) : fallbackStore())
}

/**
 * Uses this AsyncLocalStorage class for the context store, for runtimes that expose it only through an import:
 * `import { AsyncLocalStorage } from 'node:async_hooks'; setAsyncLocalStorage(AsyncLocalStorage)`.
 */
export function setAsyncLocalStorage(ALS: new () => unknown): void {
  ;(globalThis as unknown as G)[KEY] = alsStore(ALS as new () => AlsLike)
}

/** Runs `fn` with `ctx` as the current WGO context: AI SDK calls inside it nest under `ctx.spanId`. */
export function runWithWgoContext<T>(ctx: WgoContext, fn: () => T): T { return store().run(ctx, fn) }

/** The WGO context the caller runs in, if any. */
export function currentWgoContext(): WgoContext | undefined { return store().get() }
