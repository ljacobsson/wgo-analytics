package tools.lars.wgo.sdk

import android.view.View

/**
 * Names the taps on this View (the web SDK's `data-track`): their `click` events get `name` and use it as their
 * selector, so the dashboard and live watches see `checkout` instead of `MaterialButton#pay`.
 *
 * It also makes taps on Views that aren't clickable count, and with `captureTaps` off it's the only way taps are
 * reported. [label] is the text shown with the click (never put what a user typed here); [priority] sends it within
 * a second, for live watches.
 */
@JvmOverloads
public fun View.wgoTrack(name: String, label: String? = null, priority: Boolean = false) {
    setTag(R.id.wgo_track, name)
    setTag(R.id.wgo_track_label, label)
    setTag(R.id.wgo_track_priority, priority)
}

/** Taps on this View are reported without the text it shows (`data-wgo-mask`): names, amounts, anything personal. */
public fun View.wgoMask() {
    setTag(R.id.wgo_mask, true)
}

/** Taps on this View and everything in it are never reported (`data-wgo-ignore`). */
public fun View.wgoIgnore() {
    setTag(R.id.wgo_ignore, true)
}
