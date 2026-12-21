package tools.lars.wgo.sdk

import android.app.Application
import android.content.Context
import android.util.Log
import tools.lars.wgo.sdk.android.ActivityTracker
import tools.lars.wgo.sdk.android.AndroidStorage
import tools.lars.wgo.sdk.android.CrashHandler
import tools.lars.wgo.sdk.android.TapCapture
import tools.lars.wgo.sdk.android.appVersion
import tools.lars.wgo.sdk.android.deviceContext

/** Calls made before `init`, replayed once it has run (bounded, so a missing `init` costs nothing). */
private const val MAX_PENDING = 100

/**
 * The SDK's entry point.
 *
 * ```kotlin
 * class App : Application() {
 *     override fun onCreate() {
 *         super.onCreate()
 *         Wgo.init(this, WgoConfig(writeKey = "wk_…", endpoint = "https://wgo.example.com"))
 *     }
 * }
 * ```
 *
 * Every method may be called from any thread, is safe to call before `init` (calls are replayed once it has run),
 * and never throws.
 */
public object Wgo {
    @Volatile private var current: WgoClient? = null
    private val lock = Any()
    private val pending = ArrayList<(WgoClient) -> Unit>()
    private var app: Application? = null
    private var tracker: ActivityTracker? = null
    private var taps: TapCapture? = null
    private var crashes: CrashHandler? = null
    private var scheduler: Scheduler? = null

    /** The running client, or null before `init` and after `shutdown`. */
    @JvmStatic
    public val client: WgoClient? get() = current

    /**
     * Starts the SDK: screens, taps and crashes are captured from here on. Call it in `Application.onCreate`.
     * Calling it again while it runs is ignored.
     */
    @JvmStatic
    public fun init(context: Context, config: WgoConfig) {
        val replay: List<(WgoClient) -> Unit>
        val c: WgoClient
        synchronized(lock) {
            if (current != null) {
                if (config.debug) Log.d("wgo", "[wgo] init called twice; ignored")
                return
            }
            try {
                val appContext = context.applicationContext ?: context
                val cfg = if (config.release == null) config.copy(release = appVersion(appContext)) else config
                val sched = ThreadScheduler()
                c = WgoClient(
                    config = cfg,
                    storage = AndroidStorage(appContext),
                    context = deviceContext(appContext, WgoClient.SDK_NAME),
                    sched = sched,
                    sender = UrlConnectionSender,
                    printer = { Log.d("wgo", it) },
                )
                scheduler = sched
                current = c
                if (cfg.captureErrors) crashes = CrashHandler.forClient(c).also { it.install() }
                val application = appContext as? Application
                if (application != null) {
                    val t = TapCapture(c, cfg.captureTaps)
                    val tr = ActivityTracker(c, t)
                    application.registerActivityLifecycleCallbacks(tr)
                    app = application
                    taps = t
                    tracker = tr
                } else {
                    c.log("no Application context: screens and taps aren't captured")
                }
                replay = ArrayList(pending)
                pending.clear()
            } catch (err: Throwable) {
                if (config.debug) Log.d("wgo", "[wgo] init failed: $err")
                return
            }
        }
        for (fn in replay) guard { fn(c) }
        c.log("initialised", c.endpoint)
    }

    private inline fun guard(fn: () -> Unit) {
        try {
            fn()
        } catch (_: Throwable) { /* never throw into the app */ }
    }

    private fun run(fn: (WgoClient) -> Unit) {
        current?.let { return guard { fn(it) } }
        synchronized(lock) {
            val c = current
            if (c == null) {
                if (pending.size < MAX_PENDING) pending.add(fn)
                return
            }
            guard { fn(c) }
        }
    }

    /** A custom event. */
    @JvmStatic
    @JvmOverloads
    public fun track(name: String, properties: Map<String, Any?>? = null): Unit = run { it.track(name, properties) }

    /**
     * A screen view. Activities are reported by themselves (`captureScreens`); call this for screens that aren't
     * Activities: Fragments, Compose destinations, tabs.
     */
    @JvmStatic
    @JvmOverloads
    public fun screen(name: String, title: String? = null, properties: Map<String, Any?>? = null): Unit =
        run { it.screen(name, title, properties) }

    /** Attaches [userId] to this and every later event, remembered on the device until [reset]. */
    @JvmStatic
    @JvmOverloads
    public fun identify(userId: String, traits: Map<String, Any?>? = null): Unit = run { it.identify(userId, traits) }

    /** Logout: forget the user, continue as a new anonymous visitor with a new session. */
    @JvmStatic
    public fun reset(): Unit = run { it.reset() }

    /** Reports a caught exception. [extra] is stored with it. */
    @JvmStatic
    @JvmOverloads
    public fun captureException(error: Throwable, extra: Map<String, Any?>? = null): Unit =
        run { it.captureException(error, extra) }

    /** Reports an error by message, for failures that aren't exceptions. */
    @JvmStatic
    @JvmOverloads
    public fun captureMessage(message: String, stack: String? = null, extra: Map<String, Any?>? = null): Unit =
        run { it.captureMessage(message, stack, extra) }

    /**
     * Reports a failed request made without [WgoOkHttpInterceptor] (Ktor, `HttpURLConnection` …). [status] 0 means
     * no response. [traceparent] is the header from [traceparent] the request was sent with.
     */
    @JvmStatic
    @JvmOverloads
    public fun captureHttpError(
        method: String,
        url: String,
        status: Int,
        statusText: String? = null,
        durationMs: Long = 0,
        traceparent: String? = null,
    ): Unit = run { it.captureHttpError(method, url, status, statusText, durationMs, traceparent) }

    /**
     * A `traceparent` header value for a request to [url], or null (turned off, not in `traceOrigins`, or before
     * `init`). Send it with the request and pass it to [captureHttpError] when it fails.
     */
    @JvmStatic
    public fun traceparent(url: String): String? = current?.traceparent(url)

    /**
     * A tap you report yourself, for controls the automatic capture can't see (a custom-drawn View, a game
     * surface). [name] is the target's name on the dashboard.
     */
    @JvmStatic
    @JvmOverloads
    public fun tap(name: String, label: String? = null, priority: Boolean = false): Unit =
        run { it.tap(name, name = name, label = label, tag = "custom", priority = priority) }

    /** Merged into every batch's `ctx`. */
    @JvmStatic
    public fun setContext(values: Map<String, Any?>): Unit = run { it.setContext(values) }

    /** Sends everything queued now. [done] runs on the SDK's thread when it's sent or has to wait (offline). */
    @JvmStatic
    @JvmOverloads
    public fun flush(done: (() -> Unit)? = null) {
        val c = current
        if (c == null) done?.invoke() else c.flush(done)
    }

    /** `initialized`, `endpoint` and `queued` (events waiting to be sent), for troubleshooting. */
    @JvmStatic
    public fun status(): Map<String, Any?> {
        val c = current
        return mapOf("initialized" to (c != null), "endpoint" to c?.endpoint, "queued" to (c?.queued ?: 0))
    }

    /**
     * Sends what's queued (waiting at most [timeoutMs]), removes the crash handler and Activity callbacks, and stops.
     * `init` may be called again. Blocks the calling thread, so call it off the main thread.
     */
    @JvmStatic
    @JvmOverloads
    public fun shutdown(timeoutMs: Long = 2000) {
        val c: WgoClient?
        val s: Scheduler?
        synchronized(lock) {
            c = current
            s = scheduler
            current = null
            scheduler = null
            pending.clear()
            crashes?.uninstall()
            crashes = null
            taps?.enabled = false // its window callbacks stay in place, passing touches through
            taps = null
            tracker?.let { app?.unregisterActivityLifecycleCallbacks(it) }
            tracker = null
            app = null
        }
        guard { c?.shutdown(timeoutMs) }
        s?.close()
    }
}
