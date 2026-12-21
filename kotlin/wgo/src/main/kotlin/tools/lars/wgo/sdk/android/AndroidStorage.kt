package tools.lars.wgo.sdk.android

import android.content.Context
import android.content.SharedPreferences
import tools.lars.wgo.sdk.WgoStorage

/** [WgoStorage] on the app's private `SharedPreferences` (`wgo`). Writes go to disk in the background. */
internal class AndroidStorage(context: Context) : WgoStorage {
    private val prefs: SharedPreferences = context.getSharedPreferences("wgo", Context.MODE_PRIVATE)

    override fun get(key: String): String? = try {
        prefs.getString(key, null)
    } catch (_: Throwable) {
        null // a value of another type under our key
    }

    override fun set(key: String, value: String) {
        try {
            prefs.edit().putString(key, value).apply()
        } catch (_: Throwable) { /* never throw into the app */ }
    }

    override fun remove(key: String) {
        try {
            prefs.edit().remove(key).apply()
        } catch (_: Throwable) { /* never throw into the app */ }
    }

    override fun commit() {
        try {
            prefs.edit().commit() // waits for the writes apply() queued
        } catch (_: Throwable) { /* dying anyway */ }
    }
}
