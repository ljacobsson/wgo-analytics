package tools.lars.wgo.sdk

import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.GZIPOutputStream
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToLong

/** POSTs a batch body; returns the HTTP status, or throws when there was no response. Runs on the IO thread. */
internal fun interface Sender {
    fun send(url: String, body: ByteArray, contentType: String): Int
}

internal object UrlConnectionSender : Sender {
    override fun send(url: String, body: ByteArray, contentType: String): Int {
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 15_000
            c.readTimeout = 30_000
            c.doOutput = true
            c.useCaches = false
            c.setFixedLengthStreamingMode(body.size)
            c.setRequestProperty("content-type", contentType)
            c.outputStream.use { it.write(body) }
            val status = c.responseCode
            try {
                (if (status >= 400) c.errorStream else c.inputStream)?.use { it.readBytes() }
            } catch (_: Exception) { /* the status is all we need */ }
            return status
        } finally {
            c.disconnect()
        }
    }
}

internal fun gzip(data: ByteArray): ByteArray {
    val out = ByteArrayOutputStream(data.size / 4 + 64)
    GZIPOutputStream(out).use { it.write(data) }
    return out.toByteArray()
}

/**
 * Batches events and POSTs them to `/ingest`: one request in flight, max-latency deadlines, retries with backoff,
 * and a copy of the queue on the device. Mirrors the web SDK's transport (sdk/src/transport.ts) and the Flutter
 * SDK's. Every method runs on the state thread.
 */
internal class Transport(
    private val url: String,
    private val cfg: WgoConfig,
    private val sender: Sender,
    private val store: WgoStorage,
    private val storageKey: String,
    private val sched: Scheduler,
    /** Batch fields besides `a`, `sentAt` and `e`: the write key and context, read at send time. */
    private val meta: () -> Map<String, Any?>,
    private val log: (String, Any?) -> Unit,
) {
    private class Item(val e: WgoEvent, val aid: String, val n: Int)

    private enum class Result { OK, RETRY, DROP }

    private val persist get() = cfg.persist && !cfg.memoryOnly

    private val q = ArrayDeque<Item>()
    private var inflight: List<Item> = emptyList()
    private var bytes = 0
    private var timer: Cancelable? = null
    private var deadline = 0L
    private var retryTimer: Cancelable? = null
    private var persistTimer: Cancelable? = null
    private var blockedUntil = 0L
    private var attempt = 0
    private var busy = false
    private var closed = false
    private val waiters = ArrayList<() -> Unit>()

    val length: Int get() = q.size
    fun has(e: WgoEvent): Boolean = q.any { it.e === e }

    fun push(e: WgoEvent, aid: String, priority: Boolean = false) {
        if (closed) return
        val n = try {
            byteLen(Json.encode(e.toJson())) + 1
        } catch (err: Throwable) {
            log("event not serializable, dropped", err)
            return
        }
        if (n >= cfg.maxBatchBytes) {
            log("event too large, dropped", e.type)
            return
        }
        q.addLast(Item(e, aid, n))
        bytes += n
        trim()
        persistSoon()
        if (q.size >= cfg.maxBatchSize || bytes >= cfg.maxBatchBytes * 0.8) {
            schedule(0)
        } else {
            schedule(if (priority) cfg.priorityFlushDelay.inWholeMilliseconds else cfg.flushInterval.inWholeMilliseconds)
        }
    }

    /** Loads events left over from an earlier run (closed while offline, or killed before sending) and sends them. */
    fun restore() {
        if (!persist) return
        val raw = store.get(storageKey) ?: return
        store.remove(storageKey) // ours now; persistSoon() rewrites them while they stay queued
        try {
            val arr = Json.parse(raw) as? List<*> ?: return
            val old = ArrayList<Item>()
            for (x in arr) {
                val m = x as? Map<*, *> ?: continue
                val aid = m["a"] as? String ?: continue
                val e = WgoEvent.fromJson(m["e"]) ?: continue
                old.add(Item(e, aid, byteLen(Json.encode(e.toJson())) + 1))
            }
            for (i in old.indices.reversed()) q.addFirst(old[i])
            bytes += old.sumOf { it.n }
            trim()
            if (q.isNotEmpty()) {
                persistSoon()
                schedule(0)
            }
        } catch (_: Exception) { /* corrupt, ignore */ }
    }

    /** Max-latency deadline: an earlier deadline is never pushed later. */
    private fun schedule(delayMs: Long) {
        val at = sched.now() + delayMs
        if (timer != null && deadline <= at) return
        timer?.cancel()
        deadline = at
        timer = sched.schedule(delayMs) {
            timer = null
            deadline = 0
            flush()
        }
    }

    /** Sends everything queued. [done] runs when the queue is empty, or sending has to wait (backoff, closed). */
    fun flush(done: (() -> Unit)? = null) {
        if (done != null) waiters.add(done)
        if (busy) return
        busy = true
        next()
    }

    /** The app came back to the foreground: skip any pending backoff and send. */
    fun resume() {
        retryTimer?.cancel()
        retryTimer = null
        blockedUntil = 0
        flush()
    }

    /** The app is going to the background and may be frozen or killed: write the queue now and start sending. */
    fun pause() {
        persistNow()
        flush()
    }

    private fun finish() {
        busy = false
        if (waiters.isEmpty()) return
        val w = ArrayList(waiters)
        waiters.clear()
        for (fn in w) {
            try {
                fn()
            } catch (_: Throwable) { /* the app's callback */ }
        }
    }

    private fun next() {
        while (true) {
            if (q.isEmpty() || closed || sched.now() < blockedUntil) return finish()
            val items = take()
            val body = encode(items)
            if (body == null) {
                attempt = 0
                persistSoon()
                continue
            }
            inflight = items
            sched.io {
                val r = send(body.first, body.second)
                sched.post { result(items, r) }
            }
            return
        }
    }

    private fun result(items: List<Item>, r: Result) {
        inflight = emptyList()
        if (r != Result.RETRY) {
            attempt = 0
            persistSoon()
            return next()
        }
        if (closed) {
            requeue(items)
            persistNow()
            return finish()
        }
        if (++attempt > cfg.maxRetries) {
            log("giving up on batch after ${cfg.maxRetries} retries", null)
            attempt = 0
            persistSoon()
            return next()
        }
        requeue(items)
        val delay = min(60_000.0, 1000 * 2.0.pow(attempt - 1) * (1 + random.nextDouble() * 0.2)).roundToLong()
        blockedUntil = sched.now() + delay
        retryTimer = sched.schedule(delay) {
            retryTimer = null
            blockedUntil = 0
            flush()
        }
        finish()
    }

    /** The next batch: up to `maxBatchSize` events and `maxBatchBytes`, all of one anonymous id. */
    private fun take(): List<Item> {
        var size = byteLen(Json.encode(meta() + mapOf("a" to q.first().aid, "sentAt" to sched.now(), "e" to emptyList<Any>())))
        val out = ArrayList<Item>()
        while (q.isNotEmpty() && out.size < cfg.maxBatchSize) {
            val it = q.first()
            if (out.isNotEmpty() && (size + it.n > cfg.maxBatchBytes || it.aid != out[0].aid)) break
            q.removeFirst()
            bytes -= it.n
            size += it.n
            out.add(it)
        }
        return out
    }

    private fun encode(items: List<Item>): Pair<ByteArray, String>? {
        var data = try {
            Json.encode(meta() + mapOf("a" to items[0].aid, "sentAt" to sched.now(), "e" to items.map { it.e.toJson() }))
                .toByteArray(Charsets.UTF_8)
        } catch (err: Throwable) {
            log("batch not serializable, dropped", err)
            return null
        }
        var type = "text/plain;charset=UTF-8"
        if (cfg.compress && data.size > 1024) {
            try {
                data = gzip(data)
                type = "application/octet-stream" // the backend detects gzip by its magic bytes
            } catch (_: Throwable) { /* send raw */ }
        }
        return data to type
    }

    /** On the IO thread. */
    private fun send(body: ByteArray, type: String): Result = try {
        val status = sender.send(url, body, type)
        when {
            status in 200..299 -> Result.OK.also { log("sent batch", null) }
            status == 429 || status >= 500 -> Result.RETRY
            else -> Result.DROP.also { log("batch rejected with $status, dropped", null) }
        }
    } catch (err: Throwable) {
        log("send failed", err)
        Result.RETRY
    }

    private fun requeue(items: List<Item>) {
        for (i in items.indices.reversed()) q.addFirst(items[i])
        bytes += items.sumOf { it.n }
        trim()
        persistSoon()
    }

    private fun trim() {
        while (q.size > cfg.maxQueueSize) bytes -= q.removeFirst().n
    }

    private fun persistSoon() {
        if (!persist || persistTimer != null) return
        if (closed) return persistNow()
        persistTimer = sched.schedule(1000) {
            persistTimer = null
            persistNow()
        }
    }

    fun persistNow() {
        if (!persist) return
        persistTimer?.cancel()
        persistTimer = null
        val all = inflight + q
        val keep = if (all.size > cfg.maxQueueSize) all.subList(all.size - cfg.maxQueueSize, all.size) else all
        if (keep.isEmpty()) return store.remove(storageKey)
        try {
            store.set(storageKey, Json.encode(keep.map { mapOf("a" to it.aid, "e" to it.e.toJson()) }))
        } catch (_: Throwable) { /* not serializable: nothing to keep */ }
    }

    /** Stops sending: writes the queue to the device and cancels timers. A request in flight still completes. */
    fun close() {
        closed = true
        timer?.cancel()
        retryTimer?.cancel()
        timer = null
        retryTimer = null
        persistNow()
        if (!busy) finish()
    }
}
