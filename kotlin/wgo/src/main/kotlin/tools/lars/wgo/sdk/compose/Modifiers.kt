package tools.lars.wgo.sdk.compose

import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsPropertyKey
import androidx.compose.ui.semantics.semantics

internal class TrackInfo(val name: String, val label: String?, val priority: Boolean)

/** Semantics properties the tap capture reads. Accessibility services ignore properties they don't know. */
internal object WgoComposeKeys {
    val Track = SemanticsPropertyKey<TrackInfo>("WgoTrack") { parent, _ -> parent }
    val Mask = SemanticsPropertyKey<Boolean>("WgoMask") { parent, _ -> parent }
    val Ignore = SemanticsPropertyKey<Boolean>("WgoIgnore") { parent, _ -> parent }
}

/**
 * Names the taps on this element (the web SDK's `data-track`): their `click` events get `name` and use it as their
 * selector, so the dashboard and live watches see `checkout` instead of `Button "Pay now"`.
 *
 * ```kotlin
 * Button(onClick = pay, modifier = Modifier.wgoTrack("checkout")) { Text("Pay now") }
 * ```
 *
 * It also makes taps on elements that aren't clickable count, and with `captureTaps` off it's the only way taps
 * are reported. [label] is the text shown with the click (never put what a user typed here); [priority] sends it
 * within a second, for live watches. It only adds a semantics property: the element behaves as before.
 */
public fun Modifier.wgoTrack(name: String, label: String? = null, priority: Boolean = false): Modifier =
    semantics { this[WgoComposeKeys.Track] = TrackInfo(name, label, priority) }

/** Taps on this element are reported without the text it shows (`data-wgo-mask`): names, amounts, anything personal. */
public fun Modifier.wgoMask(): Modifier = semantics { this[WgoComposeKeys.Mask] = true }

/** Taps on this element and everything in it are never reported (`data-wgo-ignore`). */
public fun Modifier.wgoIgnore(): Modifier = semantics { this[WgoComposeKeys.Ignore] = true }
