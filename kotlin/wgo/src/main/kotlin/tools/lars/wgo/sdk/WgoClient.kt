package tools.lars.wgo.sdk

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

private const val STACK_MAX = 4000
private const val COALESCE_MS = 5000L
private const val ERRORS_PER_MINUTE = 30

/**
 * The SDK's state for one write key. Apps normally use the [Wgo] facade, which creates one of these in `Wgo.init`.
 *
 * Every method may be called from any thread and never throws. Calls are recorded in the order they are made and
 * processed on the SDK's own thread.
 */
public class WgoClient internal constructor(
    public val config: WgoConfig,
    storage: WgoStorage,
    context: Map<String, Any?>,
    private val sched: Scheduler,
    sender: Sender,
    private val printer: ((String) -> Unit)? = null,
) {
    /** The API base URL, without a trailing slash. */
    public val endpoint: String = config.endpoint.trimEnd('/')

    private val store: WgoStorage = if (config.memoryOnly) MemoryStorage() else storage
    /** Created on the SDK's thread: reading it from storage may touch the disk. */
    internal lateinit var session: Session
    private val ctx = LinkedHashMap<String, Any?>(context).apply {
        put("sdk", SDK_NAME)
        config.release?.let { put("release", it) }
        config.environment?.let { put("env", it) }
    }
    private val transport = Transport(
        url = "$endpoint/ingest",
        cfg = config,
        sender = sender,
        store = store,
        storageKey = "wgo:q:${config.writeKey}",
        sched = sched,
        meta = { mapOf("k" to config.writeKey, "ctx" to ctx) },
        log = ::log,
    )

    @Volatile private var stopped = false
    private var path = "/"
    private var url = "app:/"
    private var title: String? = null
    private var hasScreen = false

    // error coalescing and rate limit
    private var lastErrorKey: String? = null
    private var lastErrorEv: WgoEvent? = null
    private var lastErrorAt = 0L
    private val errorStamps = ArrayDeque<Long>()

    // rage taps: the same target three or more times within a second
    private var streakSel: String? = null
    private var streakTimes = ArrayList<Long>()
    private var streakEv: WgoEvent? = null

    init {
        sched.post {
            session = Session(config.sessionTimeout.inWholeMilliseconds, config.sampleRate, store, sched::now)
            transport.restore()
        }
    }

    /** Events waiting to be sent (approximate when read off the SDK's thread). */
    public val queued: Int get() = transport.length

    public val isStopped: Boolean get() = stopped

    internal fun log(msg: String, detail: Any? = null) {
        if (!config.debug) return
        val line = "[wgo] $msg" + if (detail != null) " $detail" else ""
        try {
            (printer ?: ::println)(line)
        } catch (_: Throwable) { /* no logging available */ }
    }

    private inline fun run(crossinline fn: () -> Unit) {
        if (stopped) return
        sched.post {
            if (stopped) return@post
            try {
                fn()
            } catch (err: Throwable) {
                log("failed", err)
            }
        }
    }

    /** Queues an event of [type] on the current screen. Returns it, or null when it was dropped. State thread only. */
    private fun emit(type: String, data: MutableMap<String, Any?>?, ts: Long, priority: Boolean = false, ref: String? = null): WgoEvent? {
        if (stopped) return null
        val s = session.touch()
        if (!s.sampled) return null
        var e = WgoEvent(
            id = uuid(), type = type, ts = ts, session = s.id, user = session.uid,
            url = url, path = path, title = title, ref = ref, data = data,
        )
        config.beforeSend?.let { bs ->
            val r = try {
                bs(e)
            } catch (_: Throwable) {
                e // a throwing hook must not lose the event
            }
            e = r ?: return null
        }
        transport.push(e, session.aid, priority || type == WgoEventType.ERROR || type == WgoEventType.HTTP_ERROR)
        return e
    }

    internal fun clean(u: String): String = if (config.captureQueryParams) u else u.replaceFirst(Regex("\\?[^#]*"), "")

    /** A screen view (a `pageview` event). [name] is the screen name, e.g. `/settings`; a leading `/` is added. */
    public fun screen(name: String, title: String? = null, properties: Map<String, Any?>? = null) {
        val ts = sched.now()
        val props = properties?.let { LinkedHashMap(it) }
        run {
            var n = name.trim()
            if (n.isEmpty()) n = "/"
            if (!n.startsWith("/")) n = "/$n"
            val cut = n.indexOfFirst { it == '?' || it == '#' }
            val prev = if (hasScreen) url else null
            path = if (cut < 0) n else n.substring(0, cut)
            url = clean("app:$n")
            this.title = title
            hasScreen = true
            emit(WgoEventType.PAGEVIEW, props, ts, ref = prev)
        }
    }

    /** The current screen's name. */
    public val currentScreen: String get() = path

    /** A custom event. */
    public fun track(name: String, properties: Map<String, Any?>? = null) {
        val ts = sched.now()
        val d = linkedMapOf<String, Any?>("name" to name)
        properties?.let { d["props"] = LinkedHashMap(it) }
        run { emit(WgoEventType.CUSTOM, d, ts) }
    }

    /** Attaches [userId] (`u`) to this and every later event, remembered on the device until [reset]. */
    public fun identify(userId: String, traits: Map<String, Any?>? = null) {
        val ts = sched.now()
        val d = linkedMapOf<String, Any?>()
        traits?.let { d["traits"] = LinkedHashMap(it) }
        run {
            session.identify(userId)
            emit(WgoEventType.IDENTIFY, d, ts)
        }
    }

    /** Logout: forget the user and continue as a new anonymous visitor with a new session. Queued events keep theirs. */
    public fun reset() {
        run {
            session.reset()
            transport.flush()
        }
    }

    /** Merged into every batch's `ctx`. */
    public fun setContext(values: Map<String, Any?>) {
        val v = LinkedHashMap(values)
        run {
            ctx.putAll(v)
            ctx["sdk"] = SDK_NAME
        }
    }

    /** Reports a caught exception (kind `manual`). [extra] is stored with it. */
    public fun captureException(error: Throwable, extra: Map<String, Any?>? = null) {
        val ts = sched.now()
        val d = errorData(error, "manual", extra)
        run { reportError(d, ts) }
    }

    /** Reports an error by message, with an optional [stack] trace text. */
    public fun captureMessage(message: String, stack: String? = null, extra: Map<String, Any?>? = null) {
        val ts = sched.now()
        val d = linkedMapOf<String, Any?>("msg" to truncate(message.ifEmpty { "Unknown error" }, 1000), "kind" to "manual")
        if (stack != null && stack.isNotBlank()) d["stack"] = truncate(stack, STACK_MAX)
        extra?.let { d["extra"] = LinkedHashMap(it) }
        run { reportError(d, ts) }
    }

    /**
     * An uncaught exception: reported and the queue written to the device before returning (waiting at most
     * [waitMs]), as the process is about to die. Called on the crashing thread.
     */
    internal fun crash(error: Throwable, waitMs: Long = 1500) {
        if (stopped) return
        val ts = sched.now()
        val d = try {
            errorData(error, "error", null)
        } catch (_: Throwable) {
            return
        }
        val work = {
            try {
                reportError(d, ts)
                session.save()
                transport.persistNow()
                store.commit()
            } catch (_: Throwable) { /* dying anyway */ }
        }
        if (sched.onThread()) return work()
        val latch = CountDownLatch(1)
        sched.post {
            try {
                work()
            } finally {
                latch.countDown()
            }
        }
        try {
            latch.await(waitMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) { /* dying anyway */ }
    }

    private fun errorData(error: Throwable, kind: String, extra: Map<String, Any?>?): MutableMap<String, Any?> {
        val d = linkedMapOf<String, Any?>("msg" to truncate(error.toString().ifEmpty { "Unknown error" }, 1000), "kind" to kind)
        val stack = try {
            error.stackTraceToString()
        } catch (_: Throwable) {
            null
        }
        if (stack != null && stack.isNotBlank()) d["stack"] = truncate(stack, STACK_MAX)
        // the first frame with a location: `at com.shop.Cart.pay(Cart.kt:42)` → src com/shop/Cart.kt, line 42
        error.stackTrace.firstOrNull { it.fileName != null && it.lineNumber >= 0 }?.let { f ->
            val pkg = f.className.substringBeforeLast('.', "")
            d["src"] = if (pkg.isEmpty()) f.fileName else pkg.replace('.', '/') + "/" + f.fileName
            d["line"] = f.lineNumber
        }
        extra?.let { d["extra"] = LinkedHashMap(it) }
        return d
    }

    /** Identical errors within 5 seconds are counted on one event; at most 30 per minute. State thread only. */
    private fun reportError(d: MutableMap<String, Any?>, now: Long) {
        val key = "${d["msg"]}|${d["src"] ?: ""}|${d["line"] ?: ""}"
        val l = lastErrorEv
        if (l != null && key == lastErrorKey && now - lastErrorAt < COALESCE_MS && transport.has(l)) {
            l.data?.let { it["count"] = ((it["count"] as? Number)?.toInt() ?: 1) + 1 }
            lastErrorAt = now
            return
        }
        while (errorStamps.isNotEmpty() && now - errorStamps.first() >= 60_000) errorStamps.removeFirst()
        if (errorStamps.size >= ERRORS_PER_MINUTE) return
        errorStamps.addLast(now)
        val ev = emit(WgoEventType.ERROR, d, now, priority = true) ?: return
        lastErrorKey = key
        lastErrorEv = ev
        lastErrorAt = now
    }

    /**
     * A tap (a `click` event) on the control [sel] identifies. [name] is a `wgoTrack` name, [label] the control's
     * visible text, [tag] its type. [x]/[y] are dp in the window, [width]/[height] the window's size in dp.
     */
    public fun tap(
        sel: String,
        name: String? = null,
        label: String? = null,
        tag: String = "View",
        x: Float = 0f,
        y: Float = 0f,
        width: Float = 0f,
        height: Float = 0f,
        priority: Boolean = false,
    ) {
        val now = sched.now()
        run {
            if (streakSel == sel) {
                streakTimes = ArrayList(streakTimes.filter { now - it <= 1000 }).apply { add(now) }
            } else {
                streakSel = sel
                streakTimes = arrayListOf(now)
                streakEv = null
            }
            val rage = streakTimes.size
            if (rage < 3) {
                streakEv = null
            } else {
                val ev = streakEv
                if (ev != null) {
                    // already reported this rage burst: only bump the count while it's still queued
                    if (transport.has(ev)) ev.data?.set("rage", rage)
                    return@run
                }
            }
            val d = linkedMapOf<String, Any?>("sel" to truncate(sel, 200), "tag" to tag)
            if (name != null) d["name"] = name
            if (!label.isNullOrEmpty()) d["text"] = truncate(label, 80)
            d["x"] = Math.round(x)
            d["y"] = Math.round(y)
            d["vw"] = Math.round(width)
            d["vh"] = Math.round(height)
            if (rage >= 3) d["rage"] = rage
            val ev = emit(WgoEventType.CLICK, d, now, priority)
            if (rage >= 3) streakEv = ev
        }
    }

    /** False for the SDK's own requests and URLs matching `httpIgnore`: those are never reported. */
    public fun reportsUrl(url: String): Boolean = !url.startsWith("$endpoint/") && !matchesAny(config.httpIgnore, url)

    /** The W3C `traceparent` header value for a request to [url], or null (turned off, or not in `traceOrigins`). */
    public fun traceparent(url: String): String? {
        if (!config.tracePropagation || stopped || url.startsWith("$endpoint/")) return null
        if (config.traceOrigins.isNotEmpty() && !matchesAny(config.traceOrigins, url)) return null
        // random v4 uuids: never all zeros, as W3C requires
        val trace = uuid().replace("-", "")
        val span = uuid().replace("-", "").substring(16)
        return "00-$trace-$span-01"
    }

    /**
     * Reports a failed request (an `http_error` event). [status] 0 means no response (network failure, timeout).
     * [traceparent] is the header the request was sent with, linking it to the backend trace.
     */
    public fun captureHttpError(
        method: String,
        url: String,
        status: Int,
        statusText: String? = null,
        durationMs: Long = 0,
        traceparent: String? = null,
        kind: String = "manual",
    ) {
        if (stopped || !reportsUrl(url)) return
        val ts = sched.now()
        val d = linkedMapOf<String, Any?>(
            "method" to method.uppercase(),
            "url" to clean(url),
            "status" to status,
        )
        if (!statusText.isNullOrEmpty()) d["statusText"] = statusText
        d["dur"] = durationMs
        d["kind"] = kind
        val parts = traceparent?.split('-')
        if (parts != null && parts.size == 4) {
            d["trace"] = parts[1]
            d["span"] = parts[2]
        }
        run { emit(WgoEventType.HTTP_ERROR, d, ts) }
    }

    /** The app went to the background: save the session and start sending, keeping the queue on the device. */
    internal fun paused() {
        run {
            session.save()
            transport.pause()
        }
    }

    /** The app came back. After the session timed out, the current screen is viewed again in the new session. */
    internal fun resumed() {
        val ts = sched.now()
        run {
            if (hasScreen && session.expired) emit(WgoEventType.PAGEVIEW, null, ts)
            transport.resume()
        }
    }

    /** Sends everything queued. [done] runs (on the SDK's thread) when the queue is empty or sending has to wait. */
    public fun flush(done: (() -> Unit)? = null) {
        if (stopped) {
            done?.invoke()
            return
        }
        sched.post { transport.flush(done) }
    }

    /**
     * Sends what's queued (waiting at most [timeoutMs]), then stops. Unsent events stay on the device. Blocks the
     * calling thread: don't call it on the main thread.
     */
    public fun shutdown(timeoutMs: Long = 2000) {
        if (stopped) return
        val latch = CountDownLatch(1)
        if (sched.onThread()) {
            stopNow()
            return
        }
        sched.post { transport.flush { latch.countDown() } }
        try {
            latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) { /* stop anyway */ }
        val stoppedLatch = CountDownLatch(1)
        sched.post {
            stopNow()
            stoppedLatch.countDown()
        }
        try {
            stoppedLatch.await(500, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) { /* stopping */ }
        stopped = true
    }

    private fun stopNow() {
        stopped = true
        transport.close()
    }

    internal companion object {
        const val SDK_NAME: String = "wgo-android/" + BuildConfig.VERSION
    }
}
