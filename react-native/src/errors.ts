import type { WgoClient } from './client'
import { isError } from './util'

type GlobalHandler = (error: unknown, isFatal?: boolean) => void

interface ErrorUtilsLike {
  getGlobalHandler(): GlobalHandler
  setGlobalHandler(fn: GlobalHandler): void
}

interface HermesLike {
  enablePromiseRejectionTracker?: (opts: {
    allRejections: boolean
    onUnhandled: (id: number, rejection: unknown) => void
    onHandled: (id: number) => void
  }) => void
}

const g = globalThis as { ErrorUtils?: ErrorUtilsLike; HermesInternal?: HermesLike; __DEV__?: boolean }

/**
 * Reports uncaught errors (React Native's global handler) and unhandled promise rejections (Hermes). The handler that
 * was there before still runs; for a fatal error, after the queue is written to storage, so the crash is sent on the
 * next start. Returns the undo.
 */
export function hookErrors(getClient: () => WgoClient | null): () => void {
  let active = true
  const EU = g.ErrorUtils
  let ours: GlobalHandler | null = null
  let prev: GlobalHandler | null = null
  if (EU?.getGlobalHandler && EU.setGlobalHandler) {
    prev = EU.getGlobalHandler()
    ours = (error, isFatal) => {
      const c = active ? getClient() : null
      const pass = () => prev?.(error, isFatal)
      if (!c) return pass()
      try {
        c.reportError(error, 'error')
      } catch { /* never throw into the app */ }
      if (!isFatal) return pass()
      // the app is about to die: write the queue first (at most a second), then let the old handler crash it
      c.saveNow().then(pass, pass)
    }
    EU.setGlobalHandler(ours)
  }

  // Hermes only. In development React Native installs its own tracker (the "Possible unhandled promise rejection"
  // warning): replacing it, we warn the same way.
  try {
    g.HermesInternal?.enablePromiseRejectionTracker?.({
      allRejections: true,
      onUnhandled: (id, rejection) => {
        const c = active ? getClient() : null
        try {
          c?.reportError(rejection, 'rejection')
        } catch { /* never throw into the app */ }
        if (g.__DEV__) {
          const msg = isError(rejection) ? rejection.message : String(rejection)
          // eslint-disable-next-line no-console
          console.warn(`Possible unhandled promise rejection (id: ${id}):\n${msg}`)
        }
      },
      onHandled: () => {},
    })
  } catch { /* not Hermes */ }

  return () => {
    active = false
    // only when nobody replaced ours since; theirs may be chaining to ours
    if (EU && ours && EU.getGlobalHandler() === ours && prev) EU.setGlobalHandler(prev)
  }
}
