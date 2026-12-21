import type { WgoEvent } from './event'
import type { WgoStorage } from './storage'

/** SDK configuration. Only `writeKey` and `endpoint` are required. Durations are milliseconds. */
export interface WgoConfig {
  /** The project's write key (`wk_…`). */
  writeKey: string
  /** API base URL; events are POSTed to `<endpoint>/ingest`. A trailing slash is ignored. */
  endpoint: string
  /**
   * Where the anonymous id, session, user id and unsent events are kept: `AsyncStorage` from
   * `@react-native-async-storage/async-storage`, or anything with its `getItem`/`setItem`/`removeItem` (sync or
   * async: an MMKV adapter works too). Without one nothing is stored: every app start is a new visitor.
   */
  storage?: WgoStorage
  /**
   * Report taps on every pressable element (buttons, `Pressable`, `Touchable*`, text inputs, switches …) inside
   * `WgoProvider`, with no changes to your components. Off: only `WgoTrack` reports taps.
   */
  captureTaps?: boolean
  /** Report uncaught errors and unhandled promise rejections. The handlers that were there before still run. */
  captureErrors?: boolean
  /** Report failed requests (status >= 400 or no response) made with `fetch` or `XMLHttpRequest`. */
  captureHttpErrors?: boolean
  /** Max latency for normal events, measured from the oldest unsent event. Default 5000. */
  flushInterval?: number
  /** Max latency once an error, failed request or priority tap is queued. Default 1000. */
  priorityFlushDelay?: number
  /** Events per batch; reaching it sends at once. Default 50. */
  maxBatchSize?: number
  /** Max serialized batch size in bytes; about 80% queued sends at once. Default 60000. */
  maxBatchBytes?: number
  /** Queue cap; the oldest events are dropped first. Default 1000. */
  maxQueueSize?: number
  /** Retries before a batch is dropped (backoff 1 s, 2 s, 4 s … capped at 60 s, with jitter). Default 6. */
  maxRetries?: number
  /** Keep unsent events in `storage`, so they survive the app being closed, killed or offline. Default true. */
  persist?: boolean
  /**
   * Store nothing (the web SDK's `cookieless`): the anonymous id, session, user id and queue live in memory. Every
   * app start is a new visitor and session; call `identify` on each start. Forces `persist` off.
   */
  memoryOnly?: boolean
  /** Inactivity after which a new session starts. Default 30 minutes. */
  sessionTimeout?: number
  /** 0..1, share of sessions recorded, decided once per session. Default 1. */
  sampleRate?: number
  /** URLs never reported as failed requests: strings (substring match) or RegExps. */
  httpIgnore?: (string | RegExp)[]
  /** Send a W3C `traceparent` header with the app's requests, so a failed request links to its backend trace. */
  tracePropagation?: boolean
  /** When not empty, only requests to matching URLs (substring or RegExp) get the `traceparent` header. */
  traceOrigins?: (string | RegExp)[]
  /** Keep query strings in screen and request URLs (privacy default: stripped). */
  captureQueryParams?: boolean
  /** Change or drop (return null) events before they are queued. */
  beforeSend?: (event: WgoEvent) => WgoEvent | null
  /** Attached to every batch (`ctx.release`): the app version, e.g. `1.4.0+12`. */
  release?: string
  /** Attached to every batch (`ctx.env`). */
  environment?: string
  /** Log SDK diagnostics with `console.log`. */
  debug?: boolean
}

export type ResolvedConfig = Required<Omit<WgoConfig, 'storage' | 'beforeSend' | 'release' | 'environment'>> &
  Pick<WgoConfig, 'storage' | 'beforeSend' | 'release' | 'environment'>

export function resolve(c: WgoConfig): ResolvedConfig {
  return {
    captureTaps: true,
    captureErrors: true,
    captureHttpErrors: true,
    flushInterval: 5000,
    priorityFlushDelay: 1000,
    maxBatchSize: 50,
    maxBatchBytes: 60000,
    maxQueueSize: 1000,
    maxRetries: 6,
    persist: true,
    memoryOnly: false,
    sessionTimeout: 30 * 60_000,
    sampleRate: 1,
    httpIgnore: [],
    tracePropagation: true,
    traceOrigins: [],
    captureQueryParams: false,
    debug: false,
    ...Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)),
  } as unknown as ResolvedConfig
}
