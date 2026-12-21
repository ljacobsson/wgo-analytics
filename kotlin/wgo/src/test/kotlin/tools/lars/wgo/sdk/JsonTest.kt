package tools.lars.wgo.sdk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class JsonTest {
    @Test
    fun `encodes the values events carry`() {
        assertEquals(
            """{"s":"a\"b\\c\n\u0001","i":1,"l":2,"d":2.5,"w":3,"b":true,"n":null,"list":[1,"x"],"arr":[1,2],"m":{"k":"v"},"e":"SECONDS"}""",
            Json.encode(
                linkedMapOf(
                    "s" to "a\"b\\c\n\u0001", "i" to 1, "l" to 2L, "d" to 2.5, "w" to 3.0, "b" to true, "n" to null,
                    "list" to listOf(1, "x"), "arr" to intArrayOf(1, 2), "m" to mapOf("k" to "v"), "e" to java.util.concurrent.TimeUnit.SECONDS,
                ),
            ),
        )
    }

    @Test
    fun `round-trips unicode, nesting and numbers`() {
        val v = mapOf("emoji" to "😀 ö \u2028", "nested" to listOf(mapOf("a" to listOf(1L, -2.5e-3, true))), "big" to 9007199254740993L)
        assertEquals(v, Json.parse(Json.encode(v)))
        assertEquals(mapOf("u" to "é"), Json.parse("""{ "u" : "\u00e9" }"""))
    }

    @Test
    fun `rejects broken input`() {
        for (bad in listOf("", "{", "[1,", "{\"a\" 1}", "tru", "\"x", "[1] 2")) {
            assertThrows(bad, IllegalArgumentException::class.java) { Json.parse(bad) }
        }
    }

    @Test
    fun `byteLen counts UTF-8 bytes`() {
        for (s in listOf("", "abc", "ö", "€", "😀", "a😀b€")) assertEquals(s, s.toByteArray(Charsets.UTF_8).size, byteLen(s))
    }

    @Test
    fun `uuids are v4`() {
        repeat(100) { assert(UUID_RE.matches(uuid())) }
    }
}
