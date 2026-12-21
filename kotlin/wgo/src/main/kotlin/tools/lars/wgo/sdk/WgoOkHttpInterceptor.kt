package tools.lars.wgo.sdk

import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException

/**
 * An OkHttp interceptor that reports failed requests (status >= 400, or no response) as `http_error` events and
 * sends a W3C `traceparent` header, so a failed request opens its backend trace in WGO.
 *
 * ```kotlin
 * val http = OkHttpClient.Builder().addInterceptor(WgoOkHttpInterceptor()).build()
 * ```
 *
 * Retrofit, Coil and anything else on OkHttp go through it too. It uses the client `Wgo.init` started (or
 * [client]); without one it passes requests through unchanged.
 */
public class WgoOkHttpInterceptor @JvmOverloads constructor(
    private val client: WgoClient? = null,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val c = client ?: Wgo.client
        var request = chain.request()
        if (c == null || c.isStopped) return chain.proceed(request)
        val url = request.url.toString()
        var tp: String? = null
        try {
            if (request.header("traceparent") == null) tp = c.traceparent(url)
            if (tp != null) request = request.newBuilder().header("traceparent", tp).build()
        } catch (_: Throwable) {
            tp = null
        }
        if (!c.config.captureHttpErrors || !c.reportsUrl(url)) return chain.proceed(request)
        val start = System.nanoTime()
        fun failed(status: Int, text: String?) = c.captureHttpError(
            method = request.method, url = url, status = status, statusText = text,
            durationMs = (System.nanoTime() - start) / 1_000_000, traceparent = tp, kind = "okhttp",
        )
        val response = try {
            chain.proceed(request)
        } catch (e: IOException) {
            if (!chain.call().isCanceled()) failed(0, e.javaClass.simpleName) // the app cancelled it: not a failure
            throw e
        }
        if (response.code >= 400) failed(response.code, response.message)
        return response
    }
}
