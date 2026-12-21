package tools.lars.wgo.sdk.android

import android.graphics.Matrix
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.Window
import android.widget.EditText
import android.widget.TextView
import tools.lars.wgo.sdk.R
import tools.lars.wgo.sdk.WgoClient

/** A tap, described like a click on the web. */
internal class TapTarget(
    val sel: String,
    val tag: String,
    val text: String?,
    val name: String?,
    val priority: Boolean,
)

internal const val LABEL_MAX = 80

/** Whitespace collapsed. */
internal fun cleanText(s: CharSequence?): String = s?.toString()?.replace(Regex("\\s+"), " ")?.trim() ?: ""

internal fun ellipsize(s: String?): String? =
    if (s != null && s.length > LABEL_MAX) s.substring(0, LABEL_MAX - 1).trimEnd() + "…" else s

/** The selector: the `wgoTrack` name, else type#id, else type "text", else the type. */
internal fun selector(tag: String, track: String?, key: String?, text: String?): String = when {
    track != null -> track
    key != null -> "$tag#$key"
    text != null -> "$tag \"$text\""
    else -> tag
}

/**
 * Reports taps on any clickable View or Compose element, with no changes to the app: it wraps each Activity
 * window's callback to see its touches and, for a tap, finds the control under it.
 */
internal class TapCapture(private val client: WgoClient, private val all: Boolean) {
    @Volatile var enabled = true

    fun attach(window: Window?) {
        val w = window ?: return
        val cb = w.callback ?: return
        if (cb is TapWindowCallback) return run { cb.capture = this } // re-init after shutdown: report to us now
        w.callback = TapWindowCallback(cb, w, this)
    }

    /** Called on the main thread with the window's touches, before the app sees them. */
    fun onTouch(window: Window, cb: TapWindowCallback, ev: MotionEvent) {
        if (!enabled) return
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                val mouse = ev.getToolType(0) == MotionEvent.TOOL_TYPE_MOUSE
                cb.tracking = !mouse || ev.buttonState == 0 || ev.buttonState == MotionEvent.BUTTON_PRIMARY
                cb.downX = ev.x
                cb.downY = ev.y
            }
            MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> cb.tracking = false // a gesture, not a tap
            MotionEvent.ACTION_MOVE -> if (cb.tracking) {
                val slop = ViewConfiguration.get(window.context).scaledTouchSlop
                val dx = ev.x - cb.downX
                val dy = ev.y - cb.downY
                if (dx * dx + dy * dy > slop * slop) cb.tracking = false // a drag or scroll
            }
            MotionEvent.ACTION_UP -> if (cb.tracking) {
                cb.tracking = false
                // click listeners run after this (View posts them), so the tree is still as it was tapped
                tap(window, ev.x, ev.y)
            }
        }
    }

    private fun tap(window: Window, x: Float, y: Float) {
        val root = window.peekDecorView() ?: return
        val t = describe(root, x, y) ?: return
        if (!all && t.name == null) return // captureTaps off: only wgoTrack
        val density = root.resources.displayMetrics.density.takeIf { it > 0 } ?: 1f
        client.tap(
            t.sel, name = t.name, label = t.text, tag = t.tag,
            x = x / density, y = y / density, width = root.width / density, height = root.height / density,
            priority = t.priority,
        )
    }

    companion object {
        /** The control a tap at [x]/[y] (window coordinates) is reported on, or null when nothing tappable is there. */
        fun describe(root: View, x: Float, y: Float): TapTarget? {
            val path = ArrayList<View>()
            if (!hit(root, x, y, path)) return null
            var masked = false
            for (v in path) {
                if (v.getTag(R.id.wgo_ignore) == true) return null
                if (v.getTag(R.id.wgo_mask) == true) masked = true
            }
            // the innermost clickable View (or wgoTrack) around the tapped point; a Compose view answers for itself
            for (i in path.indices.reversed()) {
                val v = path[i]
                if (ComposeSupport.isComposeRoot(v)) return ComposeSupport.describe(v, x, y, masked)
                val tracked = v.getTag(R.id.wgo_track) is String
                if (!tracked && !v.isClickable) continue
                if (!tracked && !v.isEnabled) return null // a disabled control swallows the tap
                return describeView(v, path.subList(0, i + 1), masked)
            }
            return null
        }

        private fun describeView(control: View, chain: List<View>, masked: Boolean): TapTarget {
            val trackView = chain.lastOrNull { it.getTag(R.id.wgo_track) is String }
            val track = trackView?.getTag(R.id.wgo_track) as String?
            val tag = typeName(control)
            val key = idName(control)
            val text = if (masked) null else ellipsize(labelOf(control))
            val label = trackView?.getTag(R.id.wgo_track_label) as String?
            return TapTarget(
                sel = selector(tag, track, key, text),
                tag = tag,
                text = label ?: text,
                name = track,
                priority = trackView?.getTag(R.id.wgo_track_priority) == true,
            )
        }

        /** Fills [path] with the Views from [v] down to the innermost one at [x]/[y] ([v]'s coordinates). */
        private fun hit(v: View, x: Float, y: Float, path: MutableList<View>): Boolean {
            if (v.visibility != View.VISIBLE || x < 0 || y < 0 || x >= v.width || y >= v.height) return false
            path.add(v)
            if (v is ViewGroup && !ComposeSupport.isComposeRoot(v)) {
                val pt = FloatArray(2)
                for (i in v.childCount - 1 downTo 0) {
                    val c = v.getChildAt(i) ?: continue
                    pt[0] = x + v.scrollX - c.left
                    pt[1] = y + v.scrollY - c.top
                    val m = c.matrix
                    if (!m.isIdentity) {
                        val inv = Matrix()
                        if (!m.invert(inv)) continue
                        inv.mapPoints(pt)
                    }
                    if (hit(c, pt[0], pt[1], path)) return true
                }
            }
            return true
        }

        /** `AppCompatButton` → `Button` (what the layout says), `MaterialButton` stays. */
        fun typeName(v: View): String {
            var c: Class<*>? = v.javaClass
            var n = ""
            while (c != null && n.isEmpty()) {
                n = c.simpleName
                c = c.superclass
            }
            if (n.startsWith("AppCompat") && n.length > "AppCompat".length) n = n.removePrefix("AppCompat")
            return n.ifEmpty { "View" }
        }

        /** The View's id as named in resources (`R.id.pay` → `pay`), when it has one. */
        private fun idName(v: View): String? {
            val id = v.id
            if (id == View.NO_ID || id ushr 24 == 0) return null // generated ids aren't resources
            return try {
                v.resources.getResourceEntryName(id)
            } catch (_: Throwable) {
                null
            }
        }

        /**
         * A control's visible wording, the way screen readers find it: its content description, else its text, else
         * the texts inside it. Never what was typed into a field: text fields give their hint.
         */
        private fun labelOf(control: View): String? {
            cleanText(control.contentDescription).takeIf { it.isNotEmpty() }?.let { return it }
            val texts = ArrayList<String>()
            var described: String? = null
            var budget = 400
            fun visit(v: View) {
                if (--budget < 0 || texts.size >= 3 || v.visibility != View.VISIBLE) return
                if (v.getTag(R.id.wgo_mask) == true) return
                if (v is EditText) {
                    cleanText(v.hint).takeIf { it.isNotEmpty() }?.let { texts.add(it) }
                    return
                }
                if (v is TextView) {
                    cleanText(v.text).takeIf { it.isNotEmpty() }?.let { texts.add(it) }
                    return
                }
                if (v !== control && described == null) cleanText(v.contentDescription).takeIf { it.isNotEmpty() }?.let { described = it }
                if (v is ViewGroup) for (i in 0 until v.childCount) v.getChildAt(i)?.let { visit(it) }
            }
            visit(control)
            return if (texts.isNotEmpty()) texts.joinToString(" ") else described
        }
    }
}

/** Sees the window's touches before the app does, and passes everything on unchanged. */
internal class TapWindowCallback(
    val delegate: Window.Callback,
    private val window: Window,
    @Volatile var capture: TapCapture,
) : Window.Callback by delegate {
    var tracking = false
    var downX = 0f
    var downY = 0f

    override fun dispatchTouchEvent(event: MotionEvent?): Boolean {
        if (event != null) {
            try {
                capture.onTouch(window, this, event)
            } catch (_: Throwable) { /* never break the app's touches */ }
        }
        return delegate.dispatchTouchEvent(event)
    }
}
