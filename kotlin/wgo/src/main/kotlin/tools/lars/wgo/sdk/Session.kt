package tools.lars.wgo.sdk

/** Anonymous id, user id and the current session (same storage keys and rules as the web and Flutter SDKs). */
internal class Session(
    private val timeoutMs: Long,
    private val sampleRate: Double,
    private val store: WgoStorage,
    private val now: () -> Long,
) {
    private class Rec(val id: String, var last: Long, val sampled: Boolean)

    class Touch(val id: String, val sampled: Boolean)

    var aid: String
        private set
    var uid: String?
        private set

    /** The user id came from the app's `identify`. */
    var manual: Boolean = false
        private set

    private var cur: Rec? = null
    private var wrote = 0L

    init {
        aid = store.get("wgo:aid")?.takeIf { it.isNotEmpty() } ?: uuid().also { store.set("wgo:aid", it) }
        uid = store.get("wgo:uid")?.takeIf { it.isNotEmpty() }
        manual = uid != null && store.get("wgo:um") == "1"
    }

    private fun read(): Rec? = try {
        val j = Json.parse(store.get("wgo:sid") ?: "null") as? Map<*, *>
        val id = j?.get("id") as? String
        val last = j?.get("last") as? Number
        if (id != null && last != null) Rec(id, last.toLong(), j["smp"] == 1L) else null
    } catch (_: Exception) {
        null // corrupt
    }

    private fun write(r: Rec) {
        wrote = now()
        store.set("wgo:sid", Json.encode(mapOf("id" to r.id, "last" to r.last, "smp" to if (r.sampled) 1 else 0)))
    }

    /** No activity for longer than the timeout: the next event starts a new session. */
    val expired: Boolean
        get() {
            val r = cur ?: read()
            return r == null || now() - r.last > timeoutMs
        }

    /** Marks activity; rotates the session after the timeout. Sampling is decided once per session. */
    fun touch(): Touch {
        val t = now()
        var r = cur ?: read() // the stored one continues a session across an app restart
        var fresh = false
        if (r == null || t - r.last > timeoutMs) {
            r = Rec(uuid(), t, sampleRate >= 1 || random.nextDouble() < sampleRate)
            fresh = true
        } else {
            r.last = t
        }
        cur = r
        if (fresh || t - wrote >= 1000) write(r)
        return Touch(r.id, r.sampled)
    }

    /** Writes the last activity now (the app is going to the background; writes are otherwise throttled). */
    fun save() {
        cur?.let { write(it) }
    }

    fun identify(id: String) {
        uid = id
        manual = true
        store.set("wgo:uid", id)
        store.set("wgo:um", "1")
    }

    /** Forget the user and start over as a new anonymous visitor with a new session (logout). */
    fun reset() {
        aid = uuid()
        store.set("wgo:aid", aid)
        uid = null
        cur = null
        manual = false
        store.remove("wgo:uid")
        store.remove("wgo:um")
        store.remove("wgo:sid")
    }
}
