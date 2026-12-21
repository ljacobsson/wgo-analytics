package tools.lars.wgo.sdk.android

import android.view.View
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import tools.lars.wgo.sdk.compose.WgoComposeKeys

/**
 * Taps in Compose: the semantics tree (what accessibility services and UI tests see) says what's under the finger,
 * whether it's clickable, its role, test tag and text.
 */
internal object ComposeTaps {
    fun rootClass(): Class<*> = ViewRootForTest::class.java

    fun describe(view: View, x: Float, y: Float, masked0: Boolean): TapTarget? {
        val root = (view as ViewRootForTest).semanticsOwner.unmergedRootSemanticsNode
        val pos = Offset(x, y)
        val path = ArrayList<SemanticsNode>()
        hit(root, pos, path, true)
        if (path.isEmpty()) return null
        var masked = masked0
        for (n in path) {
            if (n.config.getOrNull(WgoComposeKeys.Ignore) == true) return null
            if (n.config.getOrNull(WgoComposeKeys.Mask) == true) masked = true
        }
        var anchor = -1
        for (i in path.indices.reversed()) {
            val c = path[i].config
            if (c.getOrNull(WgoComposeKeys.Track) != null) {
                anchor = i
                break
            }
            if (SemanticsActions.OnClick in c) {
                if (SemanticsProperties.Disabled in c) return null
                anchor = i
                break
            }
        }
        if (anchor < 0) return null
        val node = path[anchor]
        val track = (anchor downTo 0).firstNotNullOfOrNull { path[it].config.getOrNull(WgoComposeKeys.Track) }
        val c = node.config
        val tag = when {
            SemanticsActions.SetText in c || SemanticsProperties.EditableText in c -> "TextField"
            else -> c.getOrNull(SemanticsProperties.Role)?.toString() ?: "Clickable"
        }
        val key = c.getOrNull(SemanticsProperties.TestTag)?.takeIf { it.isNotEmpty() }
        val text = if (masked) null else ellipsize(labelOf(node))
        return TapTarget(
            sel = selector(tag, track?.name, key, text),
            tag = tag,
            text = track?.label ?: text,
            name = track?.name,
            priority = track?.priority ?: false,
        )
    }

    /** The nodes from [n] down to the innermost one at [pos]; later children are drawn on top. */
    private fun hit(n: SemanticsNode, pos: Offset, path: MutableList<SemanticsNode>, isRoot: Boolean): Boolean {
        if (!isRoot && !n.boundsInWindow.contains(pos)) return false
        path.add(n)
        val kids = n.children
        for (i in kids.indices.reversed()) if (hit(kids[i], pos, path, false)) return true
        return true
    }

    /**
     * The way screen readers find it: a content description, else the texts inside, else an icon's description.
     * Never what was typed: a text field's value (`EditableText`) is skipped, its label is kept.
     */
    private fun labelOf(control: SemanticsNode): String? {
        control.config.getOrNull(SemanticsProperties.ContentDescription)?.joinToString(" ") { cleanText(it) }
            ?.takeIf { it.isNotBlank() }?.let { return it.trim() }
        val texts = ArrayList<String>()
        var described: String? = null
        var budget = 400
        fun visit(n: SemanticsNode) {
            if (--budget < 0 || texts.size >= 3) return
            val c = n.config
            if (c.getOrNull(WgoComposeKeys.Mask) == true) return
            c.getOrNull(SemanticsProperties.Text)?.forEach { t -> cleanText(t.text).takeIf { it.isNotEmpty() }?.let { texts.add(it) } }
            if (n !== control && described == null) {
                described = c.getOrNull(SemanticsProperties.ContentDescription)?.joinToString(" ") { cleanText(it) }?.trim()?.ifEmpty { null }
            }
            for (k in n.children) visit(k)
        }
        visit(control)
        return if (texts.isNotEmpty()) texts.take(3).joinToString(" ") else described
    }
}
