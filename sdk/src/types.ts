export const SDK = 'wgo-js/0.1.0' as const

export type EventType = 'pageview' | 'click' | 'error' | 'http_error' | 'custom' | 'vitals' | 'identify' | 'scroll'

export interface WireEvent {
  id: string
  t: EventType
  ts: number
  s: string
  u?: string
  url: string
  path: string
  title?: string
  ref?: string
  d?: Record<string, unknown>
}

export interface Ctx {
  sdk: typeof SDK
  ua?: string
  lang?: string
  sw?: number
  sh?: number
  tz?: string
  release?: string
  env?: string
  /**
   * A simulated visitor, not a person: set with `WGO.setContext({ syn: true })` (WGO's Instant Demo does). The
   * backend labels its events bot = 'synthetic', and it is recorded although `navigator.webdriver` is set: an
   * automated browser that says what it is.
   */
  syn?: boolean
  /**
   * Sent in cookieless mode: every page load has new ids, and the backend joins the page loads of one visit
   * (backend/src/lib/cookieless.ts). Always set from the config; `setContext` can't change it.
   */
  ck?: boolean
  [k: string]: unknown
}

export interface Batch {
  k: string
  a: string
  sentAt: number
  ctx: Ctx
  e: WireEvent[]
}

export interface ClickData { sel: string; tag: string; text?: string; name?: string; href?: string; x: number; y: number; vw: number; vh: number; rage?: number; dead?: number }
export interface ErrorData { msg: string; stack?: string; src?: string; line?: number; col?: number; kind: 'error' | 'rejection' | 'resource' | 'manual'; count?: number; extra?: object }
/** `trace`/`span`: the W3C trace context the SDK sent with the request (see tracePropagation), linking it to the backend trace */
export interface HttpErrorData { method: string; url: string; status: number; statusText?: string; dur: number; kind: 'fetch' | 'xhr'; trace?: string; span?: string }
export interface VitalsData { ttfb?: number; fcp?: number; lcp?: number; cls?: number; inp?: number; load?: number }
/** How far down one pageview was seen: `pv` is the pageview's event id, `y` the lowest page coordinate (px) the window's bottom edge reached, `h` the page's height */
export interface ScrollData { pv: string; y: number; h: number; vw: number; vh: number }

export interface AutocaptureConfig { clicks?: boolean; errors?: boolean; http?: boolean; pageviews?: boolean; vitals?: boolean }

export interface Config {
  writeKey: string
  endpoint: string
  autocapture?: AutocaptureConfig
  flushInterval?: number
  priorityFlushDelay?: number
  maxBatchSize?: number
  maxBatchBytes?: number
  maxQueueSize?: number
  maxRetries?: number
  /** Keep ids, session and queue in memory only; nothing is stored on the device. Overrides `persist`. */
  cookieless?: boolean
  persist?: boolean
  sessionTimeout?: number
  sampleRate?: number
  httpIgnore?: (string | RegExp)[]
  /**
   * Send a W3C `traceparent` header with the page's own requests, so a failed request links to its backend trace.
   * Same-origin requests only, plus the origins in `traceOrigins`. Default true.
   */
  tracePropagation?: boolean
  /**
   * Other APIs that get the header too: strings (substring match, e.g. "https://api.example.com/") or RegExps of
   * URLs, like `httpIgnore`. Their CORS configuration must allow the `traceparent` request header.
   */
  traceOrigins?: (string | RegExp)[]
  captureQueryParams?: boolean
  compress?: boolean
  beforeSend?: (event: WireEvent) => WireEvent | null
  respectDoNotTrack?: boolean
  release?: string
  environment?: string
  debug?: boolean
  priorityClicks?: string[]
  /** Use the email (or username) in the app's JWT as the user id. Off by default: it's personal data. */
  autoIdentify?: boolean
  /**
   * Session recording follows the project's settings in the dashboard (off until a project owner turns it on).
   * `false` never records on this site, whatever the project says.
   */
  record?: boolean
  /**
   * Show the project's surveys (built in the dashboard) on this site. Default true; `false` never shows them.
   * `WGO.showSurvey(id)` opens an active survey from code.
   */
  surveys?: boolean
  /**
   * Apply the project's feature flags and experiments (built in the dashboard) to this site. Default true; `false`
   * never changes the page. Visitors are matched on the URL, device, country, JWT claims, request headers the page
   * sends, cookies and storage, in the browser.
   */
  flags?: boolean
}

/** What to record, from GET /replay/config (the project's recording settings). */
export interface ReplayTrigger { type: 'page' | 'click' | 'event' | 'error'; value?: string }
/** `sv`: the project has active surveys (the SDK then loads wgo-surveys.js); `ff`: feature flags or experiments (wgo-flags.js) */
export interface ReplayConfig { on: boolean; rate?: number; trg?: ReplayTrigger[]; mask?: boolean; sv?: boolean; ff?: boolean }

/** A survey from GET /surveys/config (same shapes as the dashboard's contract, see backend/src/contract.ts). */
export interface SurveyQuestion {
  id: string
  type: 'single' | 'multi' | 'text' | 'yesno' | 'rating' | 'nps'
  title: string
  description?: string
  required: boolean
  options?: string[]
  long?: boolean
  placeholder?: string
  scale?: 5 | 10
  lowLabel?: string
  highLabel?: string
}
export interface SurveyDisplay {
  mode: 'popover' | 'inline'
  selector?: string
  position?: 'bottom-right' | 'bottom-left'
  collapse?: 'mobile' | 'always' | 'never'
  layout: 'steps' | 'form'
  theme: 'auto' | 'light' | 'dark'
  accent?: string
  submitLabel?: string
  thankYou?: string
}
export interface SurveyTargeting {
  paths: string[]
  delaySec?: number
  scrollPct?: number
  /** an event on the page matching all of these (see surveys/match.ts) */
  trigger?: SurveyFilter[]
  frequency: 'once' | 'until_answered' | 'always'
}
export interface SurveyFilter { field: string; op: 'eq' | 'neq' | 'contains' | 'not_contains' | 'starts_with' | 'ends_with' | 'gt' | 'gte' | 'lt' | 'lte' | 'set' | 'not_set'; value?: string }
export interface PublicSurvey { id: string; name: string; questions: SurveyQuestion[]; display: SurveyDisplay; targeting: SurveyTargeting }
export type SurveyAnswer = string | string[] | number | boolean

/** Feature flags and experiments from GET /flags/config (backend/src/lib/flags.ts PublicFlag; short keys). */
export type FlagOp = SurveyFilter['op'] | 'in' | 'not_in' | 'regex' | 'semver_gt' | 'semver_gte' | 'semver_lt' | 'semver_lte'
/** `h`: the values are sha256(salt \n lower(trim(value))), hex */
export interface FlagCond { f: string; o: FlagOp; v?: string; vs?: string[]; h?: 1 }
export interface FlagChange {
  id: string
  type: 'hide' | 'show' | 'text' | 'html' | 'attr' | 'style' | 'class' | 'css' | 'redirect'
  selector?: string
  value?: string
  name?: string
  position?: 'replace' | 'before' | 'after' | 'prepend' | 'append'
  remove?: boolean
  pages?: string[]
}
export interface PublicFlag {
  id: string
  key: string
  /** an experiment */
  x?: 1
  /** salt of hashed values */
  s: string
  /** path globs where it applies */
  pg: string[]
  /** bucketed by user id */
  u?: 'u'
  /** variants: key, weight, changes */
  v: { k: string; w: number; c: FlagChange[] }[]
  /** rules: conditions, rollout %, pinned variant (experiments) */
  r: { c: FlagCond[]; p: number; v?: string }[]
  /** experiments: audience conditions and traffic % */
  a?: { c: FlagCond[]; p: number }
  /** a completed experiment's winner: served to the audience, no exposures */
  win?: string
}
export interface FlagsConfig { f: PublicFlag[]; c?: string }

/** @internal what the recorder (sdk/src/replay, its own script) needs from the main SDK */
export interface ReplayHost {
  c: ReplayConfig
  k: string
  ep: string
  debug: boolean
  /** cookieless: nothing may be stored on the device */
  mem: boolean
  ctx: Ctx
  /** the current session id (without marking activity), and the anonymous id */
  sid(): string
  aid(): string
  clean(url: string): string
  /** every event the SDK sends (pageviews, custom events, errors): triggers watch them */
  on(fn: (e: WireEvent) => void): () => void
}

export type ResolvedConfig = Required<Omit<Config, 'beforeSend' | 'release' | 'environment' | 'autocapture'>> &
  Pick<Config, 'beforeSend' | 'release' | 'environment'> & { autocapture: Required<AutocaptureConfig> }

/** @internal what capture modules may use from the client */
/** `of`: the event describes this earlier event's page: it gets its session, user, URL, path and title, and doesn't mark the session active */
export interface EmitOpts { priority?: boolean; ref?: string; of?: WireEvent }
export interface Hooks {
  cfg: ResolvedConfig
  emit(t: EventType, d?: object, o?: EmitOpts): WireEvent | null
  queued(e: WireEvent): boolean
  /** true for our own ingest URL and anything in httpIgnore (absolute URL expected) */
  skipUrl(absUrl: string): boolean
  clean(url: string): string
  log(...a: unknown[]): void
  /** [trace id, span id] for a request's traceparent header, or null (cross-origin, turned off) */
  traceparent(absUrl: string): [string, string] | null
  /** an outgoing request's Authorization header (only set with autoIdentify) */
  onAuth?(value: string): void
  /** every request header the page sets on its own fetch / XHR calls (lower-cased name): feature flag targeting */
  onHeader?(name: string, value: string): void
}
