package tools.lars.wgo.sdk

import java.util.concurrent.ConcurrentHashMap

/**
 * Where the SDK keeps the anonymous id, session, user id and unsent events. Reads are synchronous; writes may
 * complete later, except after [commit]. Implementations must never throw.
 */
public interface WgoStorage {
    public fun get(key: String): String?
    public fun set(key: String, value: String)
    public fun remove(key: String)

    /** Writes pending changes now and waits for them: the process is about to die (a crash). */
    public fun commit() {}
}

/** Keeps everything in memory: nothing is written to the device (`memoryOnly`), and tests. */
public class MemoryStorage : WgoStorage {
    private val m = ConcurrentHashMap<String, String>()
    override fun get(key: String): String? = m[key]
    override fun set(key: String, value: String) {
        m[key] = value
    }
    override fun remove(key: String) {
        m.remove(key)
    }
}
