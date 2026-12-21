package tools.lars.wgo.sdk

import java.io.IOException
import java.util.PriorityQueue
import java.util.zip.GZIPInputStream

const val ENDPOINT = "https://wgo.test"
val UUID_RE = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

/** Virtual time: tasks run only when the test advances the clock. IO runs at once, on the "same thread". */
internal class FakeScheduler(var time: Long = 1_700_000_000_000) : Scheduler {
    private class Task(val at: Long, val seq: Long, val fn: () -> Unit, var cancelled: Boolean = false)

    private var seq = 0L
    private val tasks = PriorityQueue<Task>(compareBy<Task>({ it.at }, { it.seq }))

    override fun now(): Long = time
    override fun post(task: () -> Unit) {
        tasks.add(Task(time, seq++, task))
    }

    override fun schedule(delayMs: Long, task: () -> Unit): Cancelable {
        val t = Task(time + delayMs, seq++, task)
        tasks.add(t)
        return Cancelable { t.cancelled = true }
    }

    override fun io(task: () -> Unit) = task()
    override fun onThread(): Boolean = true

    /** Runs everything due within [ms] from now, moving the clock to each task's time. */
    fun advance(ms: Long = 0) {
        val until = time + ms
        while (true) {
            val t = tasks.peek() ?: break
            if (t.at > until) break
            tasks.poll()
            if (t.cancelled) continue
            time = maxOf(time, t.at)
            t.fn()
        }
        time = until
    }
}

/** A fake ingest endpoint: records every batch and answers with [status] (throws when it returns -1). */
internal class FakeIngest(var status: (Int) -> Int = { 202 }) : Sender {
    class Req(val url: String, val type: String, val raw: ByteArray, val batch: Map<String, Any?>)

    val requests = ArrayList<Req>()
    val statuses = ArrayList<Int>()

    override fun send(url: String, body: ByteArray, contentType: String): Int {
        val bytes = if (body.size > 1 && body[0] == 0x1f.toByte() && body[1] == 0x8b.toByte()) {
            GZIPInputStream(body.inputStream()).readBytes()
        } else {
            body
        }
        @Suppress("UNCHECKED_CAST")
        val batch = Json.parse(String(bytes, Charsets.UTF_8)) as Map<String, Any?>
        val code = status(requests.size)
        requests.add(Req(url, contentType, body, batch))
        statuses.add(code)
        if (code < 0) throw IOException("offline")
        return code
    }

    /** Events of batches the server accepted. */
    @Suppress("UNCHECKED_CAST")
    val events: List<Map<String, Any?>>
        get() = requests.indices.filter { statuses[it] in 200..299 }.flatMap { requests[it].batch["e"] as List<Map<String, Any?>> }

    fun ofType(t: String) = events.filter { it["t"] == t }
}

internal fun cfg(
    persist: Boolean = true,
    memoryOnly: Boolean = false,
    maxBatchSize: Int = 50,
    maxRetries: Int = 6,
    sampleRate: Double = 1.0,
    captureQueryParams: Boolean = false,
    tracePropagation: Boolean = true,
    traceOrigins: List<Regex> = emptyList(),
    httpIgnore: List<Regex> = emptyList(),
    beforeSend: ((WgoEvent) -> WgoEvent?)? = null,
) = WgoConfig(
    writeKey = "wk_test",
    endpoint = "$ENDPOINT/",
    persist = persist,
    memoryOnly = memoryOnly,
    maxBatchSize = maxBatchSize,
    maxRetries = maxRetries,
    sampleRate = sampleRate,
    captureQueryParams = captureQueryParams,
    tracePropagation = tracePropagation,
    traceOrigins = traceOrigins,
    httpIgnore = httpIgnore,
    beforeSend = beforeSend,
    release = "1.2.3",
)

internal fun newClient(
    ingest: FakeIngest,
    sched: FakeScheduler,
    config: WgoConfig = cfg(),
    storage: WgoStorage = MemoryStorage(),
): WgoClient = WgoClient(config, storage, mapOf("ua" to "test"), sched, ingest).also { sched.advance() }

@Suppress("UNCHECKED_CAST")
fun Map<String, Any?>.d(): Map<String, Any?> = this["d"] as Map<String, Any?>

/** A storage that records whether anything was ever written. */
class SpyStorage : WgoStorage {
    val inner = MemoryStorage()
    var writes = 0
    var commits = 0
    override fun get(key: String) = inner.get(key)
    override fun set(key: String, value: String) {
        writes++
        inner.set(key, value)
    }
    override fun remove(key: String) = inner.remove(key)
    override fun commit() {
        commits++
    }
}
