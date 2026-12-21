package tools.lars.wgo.example

import android.content.Intent
import android.os.Bundle
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response
import tools.lars.wgo.sdk.Wgo
import tools.lars.wgo.sdk.wgoIgnore
import tools.lars.wgo.sdk.wgoMask
import tools.lars.wgo.sdk.wgoTrack
import java.io.IOException

/** Classic Views: every capture type the SDK has. */
class MainActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        val noop = View.OnClickListener { }
        findViewById<View>(R.id.pay).setOnClickListener(noop)
        findViewById<View>(R.id.settings).setOnClickListener(noop)
        findViewById<View>(R.id.contact).apply {
            setOnClickListener(noop)
            wgoMask() // a person's name and email: reported without them
        }
        findViewById<View>(R.id.checkout).apply {
            setOnClickListener { Wgo.track("checkout_started", mapOf("value" to 99)) }
            wgoTrack("checkout", priority = true)
        }
        findViewById<View>(R.id.secret).apply {
            setOnClickListener(noop)
            wgoIgnore()
        }
        findViewById<View>(R.id.request).setOnClickListener {
            val req = Request.Builder().url(BuildConfig.API_URL).build()
            ExampleApp.http.newCall(req).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {}
                override fun onResponse(call: Call, response: Response) = response.close()
            })
        }
        findViewById<View>(R.id.caught).setOnClickListener {
            try {
                error("cart is empty")
            } catch (e: IllegalStateException) {
                Wgo.captureException(e, mapOf("orderId" to 42))
            }
        }
        findViewById<View>(R.id.crash).setOnClickListener { throw IllegalStateException("example crash") }
        findViewById<View>(R.id.compose).setOnClickListener { startActivity(Intent(this, ComposeActivity::class.java)) }
    }
}
