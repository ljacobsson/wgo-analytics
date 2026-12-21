package tools.lars.wgo.sdk

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class OkHttpTest {
    private val server = MockWebServer().apply { start() }
    private val sched = FakeScheduler()
    private val ingest = FakeIngest()

    @After
    fun stop() = server.shutdown()

    private fun http(c: WgoClient) = OkHttpClient.Builder().addInterceptor(WgoOkHttpInterceptor(c)).build()

    @Test
    fun `adds traceparent and reports failed responses with their trace`() {
        val c = newClient(ingest, sched)
        server.enqueue(MockResponse().setResponseCode(200))
        server.enqueue(MockResponse().setResponseCode(503))
        val ok = http(c)
        ok.newCall(Request.Builder().url(server.url("/orders?x=1")).build()).execute().close()
        ok.newCall(Request.Builder().url(server.url("/orders/7")).post("{}".toRequestBody()).build()).execute().close()
        val tp1 = server.takeRequest().getHeader("traceparent")!!
        val tp2 = server.takeRequest().getHeader("traceparent")!!
        assertTrue(Regex("^00-[0-9a-f]{32}-[0-9a-f]{16}-01$").matches(tp1))
        sched.advance(2000)
        val d = ingest.ofType("http_error").single().d()
        assertEquals("POST", d["method"])
        assertEquals(server.url("/orders/7").toString(), d["url"])
        assertEquals(503L, d["status"])
        assertEquals("okhttp", d["kind"])
        assertEquals(tp2.split('-')[1], d["trace"])
    }

    @Test
    fun `keeps an existing traceparent and reports no response as status 0`() {
        val c = newClient(ingest, sched)
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
        val call = http(c).newCall(Request.Builder().url(server.url("/x")).header("traceparent", "00-mine-span-01").build())
        assertThrows(IOException::class.java) { call.execute() }
        sched.advance(2000)
        val d = ingest.ofType("http_error").single().d()
        assertEquals(0L, d["status"])
        assertNull(d["trace"]) // not ours: the app's own header isn't claimed
    }

    @Test
    fun `passes requests through when captureHttpErrors is off`() {
        val c = newClient(ingest, sched, cfg().copy(captureHttpErrors = false))
        server.enqueue(MockResponse().setResponseCode(500))
        http(c).newCall(Request.Builder().url(server.url("/x")).build()).execute().close()
        assertTrue(server.takeRequest().getHeader("traceparent") != null)
        sched.advance(2000)
        assertTrue(ingest.ofType("http_error").isEmpty())
    }
}
