package tools.lars.wgo.sdk.android

import android.app.Activity
import android.app.Application
import android.os.Bundle
import tools.lars.wgo.sdk.WgoClient
import java.lang.ref.WeakReference

/**
 * Follows the app's Activities: the app going to the background and coming back (no Activity started, then one),
 * a screen view when an Activity comes to the front, and the tap capture on each Activity's window.
 */
internal class ActivityTracker(
    private val client: WgoClient,
    private val taps: TapCapture,
) : Application.ActivityLifecycleCallbacks {
    private var started = 0
    private var last: WeakReference<Activity>? = null

    /** The class of an Activity destroyed for a rotation or other configuration change: its new instance isn't a new screen. */
    private var recreating: Class<*>? = null

    override fun onActivityStarted(activity: Activity) {
        guard {
            if (started++ == 0) client.resumed()
        }
    }

    override fun onActivityResumed(activity: Activity) {
        guard { taps.attach(activity.window) }
        guard {
            // the same Activity again: back from the background, or a dialog or permission prompt closed
            if (last?.get() === activity) return@guard
            last = WeakReference(activity)
            val rotated = recreating === activity.javaClass
            recreating = null
            if (rotated) return@guard
            if (!client.config.captureScreens) return@guard
            val f = client.config.screenName
            val name = if (f != null) f(activity) else defaultName(activity)
            if (!name.isNullOrEmpty()) client.screen(name)
        }
    }

    override fun onActivityStopped(activity: Activity) {
        guard {
            started = (started - 1).coerceAtLeast(0)
            // a rotation stops and restarts the Activity: not a trip to the background
            if (started == 0 && !activity.isChangingConfigurations) client.paused()
        }
    }

    override fun onActivityDestroyed(activity: Activity) {
        guard {
            if (last?.get() !== activity) return@guard
            last = null
            if (activity.isChangingConfigurations) recreating = activity.javaClass
        }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

    private inline fun guard(fn: () -> Unit) {
        try {
            fn()
        } catch (_: Throwable) { /* never throw into the app */ }
    }

    companion object {
        /** `CheckoutActivity` → `/Checkout`. */
        fun defaultName(a: Activity): String? {
            var n = a.javaClass.simpleName
            if (n.isEmpty()) n = a.javaClass.superclass?.simpleName ?: return null
            if (n.length > "Activity".length && n.endsWith("Activity")) n = n.removeSuffix("Activity")
            return "/$n"
        }
    }
}
