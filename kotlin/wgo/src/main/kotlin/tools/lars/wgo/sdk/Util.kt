package tools.lars.wgo.sdk

import java.security.SecureRandom
import java.util.Random

private val secure: Random = try {
    SecureRandom()
} catch (_: Throwable) {
    Random()
}

/** Non-cryptographic randomness (sampling, retry jitter). */
internal val random = Random()

private val hex = "0123456789abcdef".toCharArray()

/** A random v4 UUID. */
internal fun uuid(): String {
    val b = ByteArray(16).also { secure.nextBytes(it) }
    b[6] = ((b[6].toInt() and 0x0f) or 0x40).toByte()
    b[8] = ((b[8].toInt() and 0x3f) or 0x80).toByte()
    val sb = StringBuilder(36)
    for (i in 0 until 16) {
        if (i == 4 || i == 6 || i == 8 || i == 10) sb.append('-')
        val v = b[i].toInt() and 0xff
        sb.append(hex[v ushr 4]).append(hex[v and 0x0f])
    }
    return sb.toString()
}

internal fun matchesAny(list: List<Regex>, s: String): Boolean = list.any { it.containsMatchIn(s) }

internal fun byteLen(s: String): Int {
    // UTF-8 length without allocating the bytes
    var n = 0
    var i = 0
    while (i < s.length) {
        val c = s[i]
        n += when {
            c.code < 0x80 -> 1
            c.code < 0x800 -> 2
            Character.isHighSurrogate(c) && i + 1 < s.length && Character.isLowSurrogate(s[i + 1]) -> {
                i++
                4
            }
            else -> 3
        }
        i++
    }
    return n
}

internal fun truncate(s: String, max: Int): String = if (s.length > max) s.substring(0, max) else s
