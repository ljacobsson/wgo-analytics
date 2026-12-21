package tools.lars.wgo.sdk

import android.app.Activity
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** SDK configuration. Only [writeKey] and [endpoint] are required. */
public data class WgoConfig(
    /** The project's write key (`wk_…`). */
    val writeKey: String,

    /** API base URL; events are POSTed to `<endpoint>/ingest`. A trailing slash is ignored. */
    val endpoint: String,

    /**
     * Report a screen view whenever an Activity comes to the front, named by [screenName]. Turn it off when the app
     * names its own screens with [Wgo.screen] (a single-Activity Compose app with Navigation, for example).
     */
    val captureScreens: Boolean = true,

    /**
     * The screen name of an Activity, or null to skip it. Defaults to its class name without `Activity`:
     * `CheckoutActivity` → `/Checkout`.
     */
    val screenName: ((Activity) -> String?)? = null,

    /**
     * Report taps on any clickable View or Compose element (buttons, list rows, text fields …) as `click` events,
     * with no changes to your layouts. Off: only elements marked with `wgoTrack` report taps.
     */
    val captureTaps: Boolean = true,

    /** Report uncaught exceptions (crashes). The handler that was there before still runs. */
    val captureErrors: Boolean = true,

    /** Report failed requests (status >= 400 or no response) made through [WgoOkHttpInterceptor]. */
    val captureHttpErrors: Boolean = true,

    /** Max latency for normal events, measured from the oldest unsent event. */
    val flushInterval: Duration = 5.seconds,

    /** Max latency once an error, failed request or priority tap is queued. */
    val priorityFlushDelay: Duration = 1.seconds,

    /** Events per batch; reaching it sends at once. */
    val maxBatchSize: Int = 50,

    /** Max serialized batch size in bytes; about 80% queued sends at once. */
    val maxBatchBytes: Int = 60_000,

    /** Queue cap; the oldest events are dropped first. */
    val maxQueueSize: Int = 1000,

    /** Retries before a batch is dropped (backoff 1 s, 2 s, 4 s … capped at 60 s, with jitter). */
    val maxRetries: Int = 6,

    /** Keep unsent events on the device, so they survive the app being closed, killed or offline. */
    val persist: Boolean = true,

    /**
     * Store nothing on the device: the anonymous id, session, user id and queue live in memory (the web SDK's
     * `cookieless`). Every app start is a new visitor and session; call `identify` on each start. Forces [persist]
     * off.
     */
    val memoryOnly: Boolean = false,

    /** Inactivity after which a new session starts. */
    val sessionTimeout: Duration = 30.minutes,

    /** 0..1, share of sessions recorded, decided once per session. */
    val sampleRate: Double = 1.0,

    /** URLs never reported as failed requests: any URL a pattern is found in (`Regex.containsMatchIn`). */
    val httpIgnore: List<Regex> = emptyList(),

    /**
     * Send a W3C `traceparent` header with requests made through [WgoOkHttpInterceptor], so a failed request links
     * to its backend trace.
     */
    val tracePropagation: Boolean = true,

    /** When not empty, only requests to URLs a pattern is found in get the `traceparent` header. */
    val traceOrigins: List<Regex> = emptyList(),

    /** Keep query strings in screen and request URLs (privacy default: stripped). */
    val captureQueryParams: Boolean = false,

    /** gzip batches over 1 KB. */
    val compress: Boolean = true,

    /** Change or drop (return null) events before they are queued. Runs on the SDK's thread. */
    val beforeSend: ((WgoEvent) -> WgoEvent?)? = null,

    /** Attached to every batch (`ctx.release`): the app version, e.g. `1.4.0+12`. */
    val release: String? = null,

    /** Attached to every batch (`ctx.env`). */
    val environment: String? = null,

    /** Log SDK diagnostics to Logcat (tag `wgo`). */
    val debug: Boolean = false,
)
