import { AppState, type AppStateStatus, type NativeEventSubscription } from 'react-native'
import { SDK_NAME, WgoClient, type HttpError, type TapInfo } from './client'
import type { WgoConfig } from './config'
import { deviceContext } from './device'
import { hookErrors } from './errors'
import { startHttp } from './http'
import { SESSION_KEYS } from './session'
import { Cache } from './storage'
import type { Sender } from './transport'

/** Calls made before `init` finished, replayed once it has (bounded, so a missing `init` costs nothing). */
const MAX_PENDING = 100

let client: WgoClient | null = null
let starting = false
let pending: ((c: WgoClient) => void)[] = []
let undo: (() => void)[] = []

const guard = (fn: () => void) => {
  try {
    fn()
  } catch { /* never throw into the app */ }
}

const run = (fn: (c: WgoClient) => void) => {
  if (client) return guard(() => fn(client!))
  if (pending.length < MAX_PENDING) pending.push(fn)
}

/**
 * The SDK's entry point.
 *
 * ```tsx
 * Wgo.init({ writeKey: 'wk_…', endpoint: 'https://wgo.example.com', storage: AsyncStorage })
 * export default function App() {
 *   return <WgoProvider>…</WgoProvider>
 * }
 * ```
 *
 * Every method is safe to call before `init` finishes (calls are replayed once it has) and never throws.
 */
export const Wgo = {
  /** The running client, or null before `init` and after `shutdown`. */
  get client(): WgoClient | null {
    return client
  },

  /**
   * Starts the SDK: reads its state from `storage`, then captures errors, failed requests and app state from here on.
   * Calling it again while it runs is ignored. `sender` replaces the HTTP client (tests).
   */
  async init(config: WgoConfig, options?: { sender?: Sender }): Promise<void> {
    if (client || starting) {
      // eslint-disable-next-line no-console
      if (config.debug) console.log('[wgo] init called twice; ignored')
      return
    }
    starting = true
    try {
      const store = config.memoryOnly || !config.storage
        ? Cache.memory()
        : await Cache.open(config.storage, [...SESSION_KEYS, WgoClient.queueKey(config.writeKey)])
      const c = new WgoClient(config, store, deviceContext(SDK_NAME), options?.sender)
      client = c
      if (!config.storage && !config.memoryOnly) c.log('no storage: nothing survives an app restart (pass storage: AsyncStorage)')
      if (c.cfg.captureErrors) undo.push(hookErrors(() => client))
      undo.push(startHttp(() => client))
      let state = AppState.currentState as AppStateStatus | null | undefined
      const sub: NativeEventSubscription = AppState.addEventListener('change', (next) => {
        guard(() => {
          if (next === state) return
          if (next === 'active') c.resumed()
          else if (next === 'background') c.paused()
          state = next
        })
      })
      undo.push(() => sub.remove())
      const replay = pending
      pending = []
      for (const fn of replay) guard(() => fn(c))
      c.log('initialised', c.endpoint)
    } catch (err) {
      // eslint-disable-next-line no-console
      if (config.debug) console.log('[wgo] init failed', err)
    } finally {
      starting = false
    }
  },

  /** A custom event. */
  track(name: string, properties?: Record<string, unknown>): void {
    run((c) => c.track(name, properties))
  },

  /** A screen view. `wgoNavigation` and `useWgoScreen` call this; call it yourself for screens they don't see. */
  screen(name: string, options?: { title?: string; properties?: Record<string, unknown> }): void {
    run((c) => c.screen(name, options))
  },

  /** Attaches `userId` to this and every later event, remembered in storage until `reset`. */
  identify(userId: string, traits?: Record<string, unknown>): void {
    run((c) => c.identify(userId, traits))
  },

  /** Logout: forget the user, continue as a new anonymous visitor with a new session. */
  reset(): void {
    run((c) => c.reset())
  },

  /** Reports a caught error. `extra` is stored with it. */
  captureException(error: unknown, extra?: Record<string, unknown>): void {
    run((c) => c.captureException(error, extra))
  },

  /** Reports a failed request the SDK didn't see (a native networking library). `status` 0 means no response. */
  captureHttpError(h: HttpError): void {
    run((c) => c.captureHttpError(h))
  },

  /**
   * A `traceparent` header value for a request to `url`, or null. `fetch` and `XMLHttpRequest` requests get one by
   * themselves; this is for other clients. Pass it to `captureHttpError` when the request fails.
   */
  traceparent(url: string): string | null {
    return client?.traceparent(url) ?? null
  },

  /** A tap you report yourself, for controls the tap capture can't see (a canvas, a game view). */
  tap(name: string, options?: Omit<TapInfo, 'name'>): void {
    run((c) => c.tap(name, { tag: 'custom', ...options, name }))
  },

  /** Merged into every batch's `ctx`. */
  setContext(values: Record<string, unknown>): void {
    run((c) => c.setContext(values))
  },

  /** Sends everything queued now. */
  flush(): Promise<void> {
    return client?.flush() ?? Promise.resolve()
  },

  /** `initialized`, `endpoint` and `queued` (events waiting to be sent), for troubleshooting. */
  status(): { initialized: boolean; endpoint: string | null; queued: number } {
    return { initialized: !!client, endpoint: client?.endpoint ?? null, queued: client?.queued ?? 0 }
  },

  /** Sends what's queued, removes the SDK's handlers and stops. `init` may be called again. */
  async shutdown(): Promise<void> {
    const c = client
    client = null
    pending = []
    const u = undo
    undo = []
    u.forEach(guard)
    await c?.shutdown()
  },
}
