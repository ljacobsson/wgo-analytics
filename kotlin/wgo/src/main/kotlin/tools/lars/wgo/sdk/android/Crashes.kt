package tools.lars.wgo.sdk.android

import tools.lars.wgo.sdk.WgoClient

/**
 * Reports uncaught exceptions, then hands them to the handler that was installed before (on Android, the one that
 * shows the crash dialog and kills the process). The queue is written to the device first, so the crash is sent on
 * the next start.
 */
internal class CrashHandler(
    private val report: (Throwable) -> Unit,
) : Thread.UncaughtExceptionHandler {
    private val previous: Thread.UncaughtExceptionHandler? = Thread.getDefaultUncaughtExceptionHandler()
    @Volatile private var handling = false

    fun install() = Thread.setDefaultUncaughtExceptionHandler(this)

    /** Puts the previous handler back, unless another one replaced ours since (it may be chaining to ours). */
    fun uninstall() {
        if (Thread.getDefaultUncaughtExceptionHandler() === this) Thread.setDefaultUncaughtExceptionHandler(previous)
    }

    override fun uncaughtException(t: Thread, e: Throwable) {
        if (!handling) {
            handling = true // a crash while reporting a crash: just pass it on
            try {
                report(e)
            } catch (_: Throwable) { /* dying anyway */ }
            handling = false
        }
        val p = previous
        if (p != null) {
            p.uncaughtException(t, e)
        } else {
            System.err.print("Exception in thread \"${t.name}\" ")
            e.printStackTrace()
        }
    }

    companion object {
        fun forClient(c: WgoClient) = CrashHandler { c.crash(it) }
    }
}
