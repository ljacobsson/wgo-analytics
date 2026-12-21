package tools.lars.wgo.sdk

/**
 * A small JSON writer and reader, so the SDK needs no JSON library (and its core runs in plain JVM tests, where
 * Android's `org.json` is a stub).
 */
internal object Json {
    /**
     * Encodes maps, lists, arrays, strings, numbers, booleans and null. Other values go in as their `toString()`;
     * NaN and infinities as strings, as JSON can't hold them.
     */
    fun encode(v: Any?): String = StringBuilder().also { write(it, v, 0) }.toString()

    private fun write(sb: StringBuilder, v: Any?, depth: Int) {
        if (depth > 64) return run { sb.append("null") } // a cycle: cut it off rather than overflow
        when (v) {
            null -> sb.append("null")
            is String -> string(sb, v)
            is Boolean -> sb.append(v)
            is Int, is Long, is Short, is Byte -> sb.append(v)
            is Double -> if (v.isFinite()) sb.append(num(v)) else string(sb, v.toString())
            is Float -> if (v.isFinite()) sb.append(num(v.toDouble())) else string(sb, v.toString())
            is Number -> {
                val d = v.toDouble()
                if (d.isFinite()) sb.append(v.toString()) else string(sb, v.toString())
            }
            is Map<*, *> -> {
                sb.append('{')
                var first = true
                for ((k, x) in v) {
                    if (!first) sb.append(',')
                    first = false
                    string(sb, k.toString())
                    sb.append(':')
                    write(sb, x, depth + 1)
                }
                sb.append('}')
            }
            is Iterable<*> -> list(sb, v.iterator(), depth)
            is Array<*> -> list(sb, v.iterator(), depth)
            is IntArray -> list(sb, v.iterator(), depth)
            is LongArray -> list(sb, v.iterator(), depth)
            is DoubleArray -> list(sb, v.iterator(), depth)
            is BooleanArray -> list(sb, v.iterator(), depth)
            is Enum<*> -> string(sb, v.name)
            else -> string(sb, v.toString())
        }
    }

    /** `1.0` → `1`, like JavaScript, so a whole number round-trips to the backend the same as from the web SDK. */
    private fun num(d: Double): String =
        if (d == Math.rint(d) && kotlin.math.abs(d) < 1e15) d.toLong().toString() else d.toString()

    private fun list(sb: StringBuilder, it: Iterator<*>, depth: Int) {
        sb.append('[')
        var first = true
        for (x in it) {
            if (!first) sb.append(',')
            first = false
            write(sb, x, depth + 1)
        }
        sb.append(']')
    }

    private fun string(sb: StringBuilder, s: String) {
        sb.append('"')
        for (c in s) {
            when (c) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                '\b' -> sb.append("\\b")
                '\u000c' -> sb.append("\\f")
                else -> if (c < ' ' || c == '\u2028' || c == '\u2029') {
                    sb.append("\\u").append(String.format("%04x", c.code))
                } else {
                    sb.append(c)
                }
            }
        }
        sb.append('"')
    }

    /** Parses JSON into maps (`LinkedHashMap`), lists, strings, `Long`/`Double`, booleans and null. Throws on bad input. */
    fun parse(s: String): Any? {
        val p = Parser(s)
        p.ws()
        val v = p.value(0)
        p.ws()
        if (p.i != s.length) throw IllegalArgumentException("trailing data at ${p.i}")
        return v
    }

    private class Parser(val s: String) {
        var i = 0

        fun ws() {
            while (i < s.length && s[i].let { it == ' ' || it == '\n' || it == '\r' || it == '\t' }) i++
        }

        fun value(depth: Int): Any? {
            require(depth < 128) { "too deep" }
            require(i < s.length) { "unexpected end" }
            return when (val c = s[i]) {
                '{' -> obj(depth)
                '[' -> arr(depth)
                '"' -> str()
                't' -> lit("true", true)
                'f' -> lit("false", false)
                'n' -> lit("null", null)
                else -> if (c == '-' || c in '0'..'9') number() else throw IllegalArgumentException("unexpected '$c' at $i")
            }
        }

        private fun lit(word: String, v: Any?): Any? {
            require(s.startsWith(word, i)) { "bad literal at $i" }
            i += word.length
            return v
        }

        private fun obj(depth: Int): Map<String, Any?> {
            val m = LinkedHashMap<String, Any?>()
            i++
            ws()
            if (i < s.length && s[i] == '}') return m.also { i++ }
            while (true) {
                ws()
                require(i < s.length && s[i] == '"') { "expected key at $i" }
                val k = str()
                ws()
                require(i < s.length && s[i] == ':') { "expected ':' at $i" }
                i++
                ws()
                m[k] = value(depth + 1)
                ws()
                require(i < s.length) { "unexpected end" }
                when (s[i++]) {
                    ',' -> continue
                    '}' -> return m
                    else -> throw IllegalArgumentException("expected ',' or '}' at ${i - 1}")
                }
            }
        }

        private fun arr(depth: Int): List<Any?> {
            val l = ArrayList<Any?>()
            i++
            ws()
            if (i < s.length && s[i] == ']') return l.also { i++ }
            while (true) {
                ws()
                l.add(value(depth + 1))
                ws()
                require(i < s.length) { "unexpected end" }
                when (s[i++]) {
                    ',' -> continue
                    ']' -> return l
                    else -> throw IllegalArgumentException("expected ',' or ']' at ${i - 1}")
                }
            }
        }

        private fun str(): String {
            val sb = StringBuilder()
            i++
            while (true) {
                require(i < s.length) { "unterminated string" }
                val c = s[i++]
                when (c) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        require(i < s.length) { "unterminated string" }
                        when (val e = s[i++]) {
                            '"', '\\', '/' -> sb.append(e)
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000c')
                            'u' -> {
                                require(i + 4 <= s.length) { "bad escape" }
                                sb.append(s.substring(i, i + 4).toInt(16).toChar())
                                i += 4
                            }
                            else -> throw IllegalArgumentException("bad escape '\\$e'")
                        }
                    }
                    else -> sb.append(c)
                }
            }
        }

        private fun number(): Number {
            val start = i
            if (s[i] == '-') i++
            while (i < s.length && (s[i].isDigit() || s[i] in ".eE+-")) i++
            val t = s.substring(start, i)
            return if (t.any { it == '.' || it == 'e' || it == 'E' }) t.toDouble() else t.toLongOrNull() ?: t.toDouble()
        }
    }
}
