package tools.lars.wgo.sdk

import java.util.concurrent.Executors
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadFactory
import java.util.concurrent.TimeUnit

/** A scheduled task that can be cancelled. */
internal fun interface Cancelable {
    fun cancel()
}

/**
 * The SDK's threads. All state lives on one thread ([post], [schedule]); blocking HTTP runs on another ([io]), so a
 * slow request never holds up recording. Tests use a fake with virtual time.
 */
internal interface Scheduler {
    fun now(): Long
    fun post(task: () -> Unit)
    fun schedule(delayMs: Long, task: () -> Unit): Cancelable
    fun io(task: () -> Unit)

    /** True on the state thread. */
    fun onThread(): Boolean
    fun close() {}
}

internal class ThreadScheduler : Scheduler {
    @Volatile private var thread: Thread? = null

    private val state = ScheduledThreadPoolExecutor(1, factory("wgo") { thread = it }).apply {
        removeOnCancelPolicy = true
        setKeepAliveTime(30, TimeUnit.SECONDS)
    }
    private val ioPool = Executors.newSingleThreadExecutor(factory("wgo-io") {})

    override fun now(): Long = System.currentTimeMillis()

    override fun post(task: () -> Unit) {
        try {
            state.execute(guard(task))
        } catch (_: Throwable) { /* shut down */ }
    }

    override fun schedule(delayMs: Long, task: () -> Unit): Cancelable = try {
        val f = state.schedule(guard(task), delayMs.coerceAtLeast(0), TimeUnit.MILLISECONDS)
        Cancelable { f.cancel(false) }
    } catch (_: Throwable) {
        Cancelable {}
    }

    override fun io(task: () -> Unit) {
        try {
            ioPool.execute(guard(task))
        } catch (_: Throwable) { /* shut down */ }
    }

    override fun onThread(): Boolean = Thread.currentThread() === thread

    override fun close() {
        state.shutdown()
        ioPool.shutdown()
    }

    private fun guard(task: () -> Unit) = Runnable {
        try {
            task()
        } catch (_: Throwable) { /* never take the thread down */ }
    }

    private fun factory(name: String, created: (Thread) -> Unit) = ThreadFactory { r ->
        Thread(r, name).apply {
            isDaemon = true
            priority = Thread.NORM_PRIORITY - 1
            created(this)
        }
    }
}
