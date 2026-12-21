package tools.lars.wgo.sdk.android

import android.view.View

/**
 * The gate to the Compose integration: [ComposeTaps] refers to Compose classes, so it's only touched in apps that
 * have Compose.
 */
internal object ComposeSupport {
    // a class reference, not a name: R8 renames Compose's classes in minified apps and rewrites references with them
    private val rootClass: Class<*>? = try {
        ComposeTaps.rootClass()
    } catch (_: Throwable) {
        null // NoClassDefFoundError: the app has no Compose
    }

    fun isComposeRoot(v: View): Boolean = rootClass?.isInstance(v) == true

    fun describe(v: View, x: Float, y: Float, masked: Boolean): TapTarget? = try {
        ComposeTaps.describe(v, x, y, masked)
    } catch (_: Throwable) {
        null // a Compose version whose semantics API differs: no taps from it
    }
}
