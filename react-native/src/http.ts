import type { WgoClient } from './client'

const TP = 'traceparent'

interface Meta {
  method: string
  url: string
}

type XhrLike = {
  status: number
  statusText?: string
  addEventListener(type: string, fn: () => void): void
  removeEventListener(type: string, fn: () => void): void
}

/**
 * Wraps `XMLHttpRequest`, which React Native's `fetch` is built on, so both are covered: failed requests are
 * reported (status >= 400, or no response) and the app's requests get a `traceparent` header. Returns the undo.
 */
export function startHttp(getClient: () => WgoClient | null): () => void {
  const X = (globalThis as { XMLHttpRequest?: { prototype: XMLHttpRequest } }).XMLHttpRequest
  if (!X || !X.prototype) return () => {}
  const proto = X.prototype
  const origOpen = proto.open
  const origSend = proto.send
  const origSet = proto.setRequestHeader
  const meta = new WeakMap<object, Meta>()
  const ownTrace = new WeakSet<object>() // the app set its own traceparent
  let active = true

  const open = function (this: XMLHttpRequest, method: string, url: string | URL) {
    try {
      meta.set(this, { method: String(method).toUpperCase(), url: String(url) })
    } catch { /* ignore */ }
    return (origOpen as (...a: unknown[]) => void).apply(this, arguments as unknown as unknown[])
  }

  const send = function (this: XMLHttpRequest) {
    try {
      const c = active ? getClient() : null
      const m = meta.get(this)
      if (c && !c.isStopped && m && c.reportsUrl(m.url)) {
        const tp = ownTrace.has(this) ? null : c.traceparent(m.url)
        if (tp) {
          try {
            origSet.call(this, TP, tp)
          } catch { /* not opened: send throws for the app anyway */ }
        }
        if (c.cfg.captureHttpErrors) watch(this as unknown as XhrLike, c, m, tp)
      }
    } catch { /* ignore */ }
    return (origSend as (...a: unknown[]) => void).apply(this, arguments as unknown as unknown[])
  }

  const setHeader = function (this: XMLHttpRequest, name: string, value: string) {
    if (String(name).toLowerCase() === TP) ownTrace.add(this)
    return origSet.call(this, name, value)
  }

  proto.open = open as typeof proto.open
  proto.send = send as typeof proto.send
  proto.setRequestHeader = setHeader
  return () => {
    active = false
    if (proto.open === open) proto.open = origOpen
    if (proto.send === send) proto.send = origSend
    if (proto.setRequestHeader === setHeader) proto.setRequestHeader = origSet
  }
}

function watch(x: XhrLike, c: WgoClient, m: Meta, tp: string | null): void {
  const start = Date.now()
  let aborted = false
  const onAbort = () => {
    aborted = true // the app cancelled it (fetch with an AbortSignal, xhr.abort()): not a failure
  }
  const onEnd = () => {
    x.removeEventListener('abort', onAbort)
    x.removeEventListener('loadend', onEnd)
    try {
      if (aborted || (x.status > 0 && x.status < 400)) return
      c.captureHttpError({ method: m.method, url: m.url, status: x.status, statusText: x.statusText, duration: Date.now() - start, traceparent: tp, kind: 'xhr' })
    } catch { /* never throw into the app */ }
  }
  x.addEventListener('abort', onAbort)
  x.addEventListener('loadend', onEnd)
}
