package tools.lars.wgo.sdk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeliveryTest {
    private val sched = FakeScheduler()
    private val ingest = FakeIngest()

    @Test
    fun `sends a batch in the wire format after flushInterval, not before`() {
        val c = newClient(ingest, sched)
        c.track("signup", mapOf("plan" to "pro"))
        sched.advance(4900)
        assertTrue(ingest.requests.isEmpty())
        sched.advance(200)
        assertEquals(1, ingest.requests.size)
        val req = ingest.requests.single()
        assertEquals("$ENDPOINT/ingest", req.url)
        assertEquals("text/plain;charset=UTF-8", req.type)
        val b = req.batch
        assertEquals("wk_test", b["k"])
        assertTrue(UUID_RE.matches(b["a"] as String))
        assertTrue(b["sentAt"] is Long)
        assertEquals(mapOf("ua" to "test", "sdk" to WgoClient.SDK_NAME, "release" to "1.2.3"), b["ctx"])
        @Suppress("UNCHECKED_CAST")
        val e = (b["e"] as List<Map<String, Any?>>).single()
        assertEquals("custom", e["t"])
        assertTrue(UUID_RE.matches(e["id"] as String))
        assertTrue(UUID_RE.matches(e["s"] as String))
        assertEquals("app:/", e["url"])
        assertEquals("/", e["path"])
        assertEquals(mapOf("name" to "signup", "props" to mapOf("plan" to "pro")), e["d"])
        assertFalse(e.containsKey("u"))
    }

    @Test
    fun `an error pulls the deadline in, later normal events never push it out`() {
        val c = newClient(ingest, sched)
        c.track("a")
        sched.advance(3000)
        c.captureException(IllegalStateException("boom"))
        sched.advance(500)
        c.track("b")
        sched.advance(600)
        assertEquals(listOf("custom", "error", "custom"), ingest.events.map { it["t"] })
    }

    @Test
    fun `a full batch is sent at once and split at maxBatchSize`() {
        val c = newClient(ingest, sched, cfg(maxBatchSize = 10))
        repeat(25) { c.track("e$it") }
        sched.advance(0) // a full batch sends at once, and the drain takes the rest with it
        assertEquals(listOf(10, 10, 5), ingest.requests.map { (it.batch["e"] as List<*>).size })
        assertEquals((0 until 25).map { "e$it" }, ingest.events.map { it.d()["name"] })
    }

    @Test
    fun `retries 5xx, 429 and network errors with backoff, drops other 4xx`() {
        ingest.status = { listOf(503, 429, -1, 202, 400).getOrElse(it) { 202 } }
        val c = newClient(ingest, sched)
        c.track("x")
        sched.advance(5000)
        assertEquals(1, ingest.requests.size)
        sched.advance(1300) // 1 s backoff (+ up to 20% jitter)
        assertEquals(2, ingest.requests.size)
        sched.advance(2500) // 2 s
        assertEquals(3, ingest.requests.size)
        sched.advance(4900) // 4 s
        assertEquals(4, ingest.requests.size)
        assertEquals(1, ingest.events.size)
        val sameId = ingest.requests.map { (it.batch["e"] as List<*>).single() as Map<*, *> }.map { it["id"] }.toSet()
        assertEquals(1, sameId.size) // the same event every time: the backend drops the duplicates

        c.track("y")
        sched.advance(5000)
        sched.advance(120_000)
        assertEquals(5, ingest.requests.size) // 400: dropped, not retried
        assertEquals(0, c.queued)
    }

    @Test
    fun `gives up on a batch after maxRetries`() {
        ingest.status = { 500 }
        val c = newClient(ingest, sched, cfg(maxRetries = 2))
        c.track("x")
        sched.advance(5000)
        sched.advance(600_000)
        assertEquals(3, ingest.requests.size)
        assertEquals(0, c.queued)
    }

    @Test
    fun `gzips batches over 1 KB`() {
        val c = newClient(ingest, sched)
        c.track("small")
        sched.advance(5000)
        c.track("big", mapOf("blob" to "x".repeat(2000)))
        sched.advance(5000)
        assertEquals("text/plain;charset=UTF-8", ingest.requests[0].type)
        assertEquals("application/octet-stream", ingest.requests[1].type)
        assertEquals(0x1f.toByte(), ingest.requests[1].raw[0])
        assertEquals("x".repeat(2000), (ingest.events[1].d()["props"] as Map<*, *>)["blob"])
    }

    @Test
    fun `keeps unsent events on the device and sends them on the next start`() {
        val store = MemoryStorage()
        ingest.status = { -1 }
        val c = newClient(ingest, sched, storage = store)
        c.track("offline")
        sched.advance(5000)
        sched.advance(1000) // persisted about a second after a change
        assertNotNull(store.get("wgo:q:wk_test"))
        c.shutdown()

        val later = FakeIngest()
        val sched2 = FakeScheduler(sched.time + 60_000)
        newClient(later, sched2, storage = store)
        sched2.advance(0)
        assertEquals(listOf("offline"), later.events.map { it.d()["name"] })
        sched2.advance(2000)
        assertNull(store.get("wgo:q:wk_test"))
    }

    @Test
    fun `memoryOnly writes nothing to the device`() {
        val store = SpyStorage()
        ingest.status = { -1 }
        val c = newClient(ingest, sched, cfg(memoryOnly = true), storage = store)
        c.identify("u1")
        c.track("x")
        sched.advance(10_000)
        c.paused()
        sched.advance(10_000)
        assertEquals(0, store.writes)
    }

    @Test
    fun `shutdown sends what is queued and stops`() {
        val c = newClient(ingest, sched)
        c.track("last")
        c.flush()
        sched.advance(0)
        c.shutdown()
        assertTrue(c.isStopped)
        c.track("after")
        sched.advance(10_000)
        assertEquals(listOf("last"), ingest.events.map { it.d()["name"] })
    }

    @Test
    fun `flush runs its callback once the queue is sent`() {
        val c = newClient(ingest, sched)
        c.track("x")
        var done = false
        c.flush { done = true }
        sched.advance(0)
        assertTrue(done)
        assertEquals(1, ingest.events.size)
    }

    @Test
    fun `a crash is written to the device before the process dies`() {
        val store = SpyStorage()
        ingest.status = { -1 }
        val c = newClient(ingest, sched, storage = store)
        c.screen("/cart")
        sched.advance(0)
        c.crash(IllegalStateException("boom"))
        assertEquals(1, store.commits)
        val saved = Json.parse(store.get("wgo:q:wk_test")!!) as List<*>
        val types = saved.map { ((it as Map<*, *>)["e"] as Map<*, *>)["t"] }
        assertEquals(listOf("pageview", "error"), types)
    }
}

class SessionTest {
    private val sched = FakeScheduler()
    private val ingest = FakeIngest()

    @Test
    fun `identify attaches u from then on and survives a restart, reset starts a new visitor`() {
        val store = MemoryStorage()
        val c = newClient(ingest, sched, storage = store)
        c.track("before")
        c.identify("user_42", mapOf("plan" to "pro"))
        c.track("after")
        sched.advance(5000)
        val e = ingest.events
        assertNull(e[0]["u"])
        assertEquals("identify", e[1]["t"])
        assertEquals(mapOf("traits" to mapOf("plan" to "pro")), e[1]["d"])
        assertEquals("user_42", e[1]["u"])
        assertEquals("user_42", e[2]["u"])
        val aid = ingest.requests[0].batch["a"]
        c.shutdown()

        val again = FakeIngest()
        val sched2 = FakeScheduler(sched.time + 1000)
        val c2 = newClient(again, sched2, storage = store)
        c2.track("restart")
        sched2.advance(5000)
        assertEquals("user_42", again.events.single()["u"])
        assertEquals(aid, again.requests[0].batch["a"])
        assertEquals(e[2]["s"], again.events.single()["s"]) // the session continues across the restart

        c2.track("queued before logout")
        c2.reset()
        c2.track("anonymous")
        sched2.advance(5000)
        val ev = again.events
        assertEquals("user_42", ev[1]["u"])
        assertNull(ev[2]["u"])
        assertNotEquals(ev[1]["s"], ev[2]["s"])
        val aids = again.requests.map { it.batch["a"] }
        assertEquals(aid, aids[1]) // queued events keep the visitor they were recorded for
        assertNotEquals(aid, aids.last())
    }

    @Test
    fun `a new session starts after sessionTimeout of inactivity`() {
        val c = newClient(ingest, sched)
        c.track("a")
        sched.advance(29 * 60_000)
        c.track("b")
        sched.advance(31 * 60_000)
        c.track("c")
        sched.advance(5000)
        val s = ingest.events.map { it["s"] }
        assertEquals(s[0], s[1])
        assertNotEquals(s[1], s[2])
    }

    @Test
    fun `coming back after the timeout views the current screen again in the new session`() {
        val c = newClient(ingest, sched)
        c.screen("/inbox")
        c.paused()
        sched.advance(10 * 60_000)
        c.resumed()
        sched.advance(5000)
        assertEquals(1, ingest.ofType("pageview").size)
        c.paused()
        sched.advance(40 * 60_000)
        c.resumed()
        sched.advance(5000)
        val views = ingest.ofType("pageview")
        assertEquals(2, views.size)
        assertEquals("/inbox", views[1]["path"])
        assertNotEquals(views[0]["s"], views[1]["s"])
    }

    @Test
    fun `sampleRate 0 sends nothing`() {
        val c = newClient(ingest, sched, cfg(sampleRate = 0.0))
        c.screen("/a")
        c.track("x")
        c.captureException(RuntimeException("e"))
        sched.advance(10_000)
        assertTrue(ingest.requests.isEmpty())
    }
}

class EventsTest {
    private val sched = FakeScheduler()
    private val ingest = FakeIngest()

    @Test
    fun `screens set path, url and ref, query strings are stripped by default`() {
        val c = newClient(ingest, sched)
        c.screen("settings")
        c.screen("/search?q=shoes#top", title = "Search", properties = mapOf("tab" to 2))
        c.track("x")
        sched.advance(5000)
        val e = ingest.events
        assertEquals("/settings", e[0]["path"])
        assertEquals("app:/settings", e[0]["url"])
        assertNull(e[0]["ref"])
        assertEquals("/search", e[1]["path"])
        assertEquals("app:/search#top", e[1]["url"])
        assertEquals("app:/settings", e[1]["ref"])
        assertEquals("Search", e[1]["title"])
        assertEquals(mapOf("tab" to 2L), e[1]["d"])
        assertEquals("/search", e[2]["path"])
        assertEquals("/search", c.currentScreen)
    }

    @Test
    fun `captureQueryParams keeps them`() {
        val c = newClient(ingest, sched, cfg(captureQueryParams = true))
        c.screen("/search?q=shoes")
        sched.advance(5000)
        assertEquals("app:/search?q=shoes", ingest.events.single()["url"])
    }

    @Test
    fun `beforeSend can change and drop events, a throwing hook keeps the event`() {
        val c = newClient(ingest, sched, cfg(beforeSend = { e ->
            when (e.data?.get("name")) {
                "drop" -> null
                "boom" -> throw IllegalStateException()
                else -> e.apply { path = "/redacted" }
            }
        }))
        c.track("keep")
        c.track("drop")
        c.track("boom")
        sched.advance(5000)
        assertEquals(listOf("keep", "boom"), ingest.events.map { it.d()["name"] })
        assertEquals("/redacted", ingest.events[0]["path"])
    }

    @Test
    fun `values JSON cannot hold are sent as strings`() {
        val c = newClient(ingest, sched)
        c.track("x", mapOf("nan" to Double.NaN, "inf" to Double.POSITIVE_INFINITY, "obj" to Any(), "list" to listOf(1, 2.5, null)))
        sched.advance(5000)
        val p = ingest.events.single().d()["props"] as Map<*, *>
        assertEquals("NaN", p["nan"])
        assertEquals("Infinity", p["inf"])
        assertTrue((p["obj"] as String).startsWith("java.lang.Object@"))
        assertEquals(listOf(1L, 2.5, null), p["list"])
    }
}

class ErrorsTest {
    private val sched = FakeScheduler()
    private val ingest = FakeIngest()

    @Test
    fun `reports message, stack and its first frame`() {
        val c = newClient(ingest, sched)
        val err = IllegalStateException("cart empty").apply {
            stackTrace = arrayOf(
                StackTraceElement("com.shop.Cart", "checkout", "Cart.kt", 42),
                StackTraceElement("android.view.View", "performClick", "View.java", 7000),
            )
        }
        c.captureException(err, mapOf("orderId" to 7))
        sched.advance(1000)
        val d = ingest.ofType("error").single().d()
        assertEquals("java.lang.IllegalStateException: cart empty", d["msg"])
        assertEquals("manual", d["kind"])
        assertEquals("com/shop/Cart.kt", d["src"])
        assertEquals(42L, d["line"])
        assertTrue((d["stack"] as String).contains("\tat com.shop.Cart.checkout(Cart.kt:42)"))
        assertEquals(mapOf("orderId" to 7L), d["extra"])
    }

    @Test
    fun `uses the exception's own stack trace`() {
        val c = newClient(ingest, sched)
        try {
            throw IllegalArgumentException("bad")
        } catch (e: Exception) {
            c.captureException(e)
        }
        sched.advance(1000)
        val d = ingest.ofType("error").single().d()
        assertTrue((d["stack"] as String).contains("ClientTest.kt"))
        assertTrue((d["src"] as String).endsWith("tools/lars/wgo/sdk/ClientTest.kt"))
    }

    @Test
    fun `identical errors within 5 s become one event with a count, at most 30 a minute`() {
        val c = newClient(ingest, sched)
        repeat(3) { c.captureMessage("same") }
        repeat(40) { c.captureMessage("distinct $it") }
        sched.advance(2000)
        val errors = ingest.ofType("error")
        assertEquals(3L, errors.first().d()["count"])
        assertEquals(30, errors.size)
    }
}

class TapsTest {
    private val sched = FakeScheduler()
    private val ingest = FakeIngest()

    @Test
    fun `three taps within a second are one rage click`() {
        val c = newClient(ingest, sched)
        c.screen("/checkout")
        c.tap("pay", name = "pay", label = "Pay now", tag = "MaterialButton", x = 10.4f, y = 20.6f, width = 400f, height = 800f)
        sched.advance(200)
        c.tap("pay")
        sched.advance(200)
        c.tap("pay")
        c.tap("pay")
        sched.advance(5000)
        val clicks = ingest.ofType("click")
        assertEquals(3, clicks.size)
        assertEquals(
            mapOf("sel" to "pay", "tag" to "MaterialButton", "name" to "pay", "text" to "Pay now", "x" to 10L, "y" to 21L, "vw" to 400L, "vh" to 800L),
            clicks.first().d(),
        )
        assertEquals(4L, clicks[2].d()["rage"])
        assertEquals("/checkout", clicks.first()["path"])
    }
}

class RequestsTest {
    private val sched = FakeScheduler()
    private val ingest = FakeIngest()

    @Test
    fun `traceparent is a sampled W3C header, limited by traceOrigins and never for the SDK itself`() {
        val c = newClient(ingest, sched)
        val tp = c.traceparent("https://api.example.com/orders")!!
        assertTrue(Regex("^00-[0-9a-f]{32}-[0-9a-f]{16}-01$").matches(tp))
        assertNull(c.traceparent("$ENDPOINT/ingest"))
        val limited = newClient(ingest, sched, cfg(traceOrigins = listOf(Regex("^https://api\\.example\\.com/"))))
        assertNotNull(limited.traceparent("https://api.example.com/x"))
        assertNull(limited.traceparent("https://cdn.example.com/x"))
        assertNull(newClient(ingest, sched, cfg(tracePropagation = false)).traceparent("https://api.example.com/x"))
    }

    @Test
    fun `captureHttpError reports method, clean url, status, duration and trace, ignores httpIgnore`() {
        val c = newClient(ingest, sched, cfg(httpIgnore = listOf(Regex("/health"))))
        val tp = c.traceparent("https://api.example.com/orders")!!
        c.captureHttpError("post", "https://api.example.com/orders?token=secret", 503, "Service Unavailable", 120, tp, "okhttp")
        c.captureHttpError("get", "https://api.example.com/health", 500)
        c.captureHttpError("get", "$ENDPOINT/ingest", 500)
        sched.advance(2000)
        val d = ingest.ofType("http_error").single().d()
        val parts = tp.split('-')
        assertEquals(
            mapOf(
                "method" to "POST", "url" to "https://api.example.com/orders", "status" to 503L, "statusText" to "Service Unavailable",
                "dur" to 120L, "kind" to "okhttp", "trace" to parts[1], "span" to parts[2],
            ),
            d,
        )
    }
}

class PersistenceTest {
    @Test
    fun `persisted queue entries keep their anonymous id`() {
        val store = MemoryStorage()
        val sched = FakeScheduler()
        val ingest = FakeIngest { -1 }
        val c = newClient(ingest, sched, storage = store)
        c.track("a")
        c.reset()
        c.track("b")
        sched.advance(1000)
        c.shutdown()
        val later = FakeIngest()
        val sched2 = FakeScheduler(sched.time + 1000)
        newClient(later, sched2, storage = store)
        sched2.advance(0)
        assertEquals(2, later.requests.size) // one batch per anonymous id
        assertNotEquals(later.requests[0].batch["a"], later.requests[1].batch["a"])
    }
}
