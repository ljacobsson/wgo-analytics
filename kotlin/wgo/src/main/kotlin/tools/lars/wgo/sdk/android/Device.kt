package tools.lars.wgo.sdk.android

import android.content.Context
import android.os.Build
import java.util.Locale

/**
 * A user agent the WGO backend's parser reads as an Android app on a phone or tablet (backend/src/lib/ua.ts):
 * `wgo-android/0.1.0 (Linux; Android 14; Mobile)`, without `Mobile` on tablets.
 */
internal fun userAgent(sdk: String, tablet: Boolean): String =
    "$sdk (Linux; Android ${Build.VERSION.RELEASE ?: ""}${if (tablet) "" else "; Mobile"})"

/** Batch context from the device: user agent, language, and screen size in dp (the web's CSS pixels). */
internal fun deviceContext(context: Context, sdk: String): Map<String, Any?> {
    val ctx = LinkedHashMap<String, Any?>()
    var tablet = false
    try {
        ctx["lang"] = Locale.getDefault().toLanguageTag()
        val c = context.resources.configuration
        if (c.screenWidthDp > 0 && c.screenHeightDp > 0) {
            ctx["sw"] = c.screenWidthDp
            ctx["sh"] = c.screenHeightDp
        }
        // Material's breakpoint: a smallest width of 600 dp or more is a tablet
        tablet = c.smallestScreenWidthDp >= 600
    } catch (_: Throwable) { /* partial context is fine */ }
    ctx["ua"] = userAgent(sdk, tablet)
    return ctx
}

/** The app's version, `1.4.0+12` (versionName+versionCode), or null. */
@Suppress("DEPRECATION")
internal fun appVersion(context: Context): String? = try {
    val p = context.packageManager.getPackageInfo(context.packageName, 0)
    val code = if (Build.VERSION.SDK_INT >= 28) p.longVersionCode else p.versionCode.toLong()
    p.versionName?.let { "$it+$code" }
} catch (_: Throwable) {
    null
}
