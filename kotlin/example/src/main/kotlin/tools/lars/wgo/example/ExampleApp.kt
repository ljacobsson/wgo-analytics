package tools.lars.wgo.example

import android.app.Application
import okhttp3.OkHttpClient
import tools.lars.wgo.sdk.Wgo
import tools.lars.wgo.sdk.WgoConfig
import tools.lars.wgo.sdk.WgoOkHttpInterceptor

class ExampleApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Wgo.init(
            this,
            WgoConfig(
                writeKey = BuildConfig.WGO_WRITE_KEY,
                endpoint = BuildConfig.WGO_ENDPOINT,
                environment = "example",
                debug = true,
            ),
        )
    }

    companion object {
        val http: OkHttpClient by lazy { OkHttpClient.Builder().addInterceptor(WgoOkHttpInterceptor()).build() }
    }
}
