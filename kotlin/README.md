# wgo-android

Kotlin SDK for WGO analytics on Android. It sends screen views, taps, crashes and failed HTTP requests from Android
apps, built with Views or Jetpack Compose, to a WGO project. It uses the same wire format as the
[browser SDK](../sdk/README.md), so the events show up on the same dashboard pages. It has no dependencies; Compose
and OkHttp support turns on when your app has them.

## Install

The library isn't on Maven Central yet. Build it into your local Maven repository:

```sh
cd kotlin && ./gradlew :wgo:publishReleasePublicationToMavenLocal
```

Then depend on it:

```kotlin
// settings.gradle.kts: repositories { mavenLocal(); google(); mavenCentral() }
dependencies {
    implementation("tools.lars.wgo:wgo-android:0.1.0")
}
```

Or include the build directly, without publishing (`includeBuild("path/to/analytico/kotlin")` in
`settings.gradle.kts`), and depend on the same coordinates. Requires minSdk 21.

## Set up

```kotlin
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        Wgo.init(this, WgoConfig(
            writeKey = "wk_…",                        // the project's write key, from the dashboard's install page
            endpoint = "https://wgo.example.com",     // events are POSTed to <endpoint>/ingest
        ))
    }
}
```

That's the whole integration. From here on, Activities, taps and crashes are captured without further changes.
Add `WgoOkHttpInterceptor` for failed requests and `Wgo.identify` for logged-in users.

Every `Wgo` method can be called from any thread, and none of them throw into your app. Calls made before `init`
are kept (up to 100) and replayed once it runs. The SDK does its work on a background thread of its own, so a
call costs the calling thread almost nothing.

## What it captures

| What | How | Event |
| --- | --- | --- |
| Screens | every Activity that comes to the front, or `Wgo.screen("/cart")` | `pageview` |
| Taps | every tap on a clickable View or Compose element, with no changes to your layouts | `click` |
| Crashes | uncaught exceptions on any thread, installed by `init` | `error` |
| Failed requests | requests made through `WgoOkHttpInterceptor` that get a status of 400 or more, or no response | `http_error` |
| Custom events | `Wgo.track("checkout_started", mapOf("value" to 99))` | `custom` |
| Users | `Wgo.identify("user_42", mapOf("plan" to "pro"))` | `identify` |

### Screens

An Activity coming to the front is a screen view, named after its class without `Activity`:
`CheckoutActivity` becomes `/Checkout`. Coming back to the same Activity from the background, or after a dialog
or permission prompt closes, isn't a new view, and neither is a rotation. Rename screens, or skip some by
returning null:

```kotlin
WgoConfig(…, screenName = { activity -> if (activity is SplashActivity) null else "/" + activity.title })
```

Single-Activity apps name their own screens. Set `captureScreens = false` and report destinations yourself. With
Navigation Compose:

```kotlin
navController.addOnDestinationChangedListener { _, destination, _ -> destination.route?.let { Wgo.screen(it) } }
```

Each screen view's `path` is the name (`/settings`) and its `url` is `app:/settings`. Query strings are stripped
unless `captureQueryParams` is on. When the app comes back after the session has timed out, the current screen is
viewed again, so the new session has an entry screen.

### Taps

Taps are captured without touching your layouts. The SDK sees each Activity window's touches before the app does.
For a tap (a touch that didn't turn into a scroll, drag or multi-finger gesture), it finds the innermost
clickable control under the finger:

* **Views:** anything clickable, such as buttons, image buttons, text fields, list rows and cards.
* **Compose:** anything with a click action in the semantics tree (what accessibility services and UI tests see),
  such as `Button`, `clickable`, `Checkbox`, `Tab` and text fields.

Taps on plain text, disabled controls and empty space aren't reported.

Each tap is reported like a click on the web:

| Field | Views | Compose |
| --- | --- | --- |
| `tag` | the View class: `MaterialButton`, `ImageButton` (`AppCompat` dropped) | the role: `Button`, `Checkbox`, `Tab`, `TextField`, else `Clickable` |
| `text` | its content description, else the texts inside it | its content description, else the texts inside it |
| `sel` | `MaterialButton#pay` (its resource id), else `MaterialButton "Pay now"`, else the tag | `Button#buy` (its `testTag`), else `Button "Buy"`, else the tag |

Text fields report their hint or label, never what was typed. Three or more taps on the same control within a
second are one rage click.

Three markers adjust what's reported, like the web SDK's data attributes:

```kotlin
// Views
payButton.wgoTrack("checkout")        // data-track
contactRow.wgoMask()                  // data-wgo-mask
debugMenu.wgoIgnore()                 // data-wgo-ignore

// Compose
Button(onClick = pay, modifier = Modifier.wgoTrack("checkout")) { Text("Pay now") }
ListItem(headlineContent = { Text(contact.name) }, modifier = Modifier.wgoMask().clickable { open(contact) })
SecretMenu(Modifier.wgoIgnore())
```

* `wgoTrack` names a control: its taps get `name` and use it as their selector, so the dashboard and live watches
  see `checkout` instead of `MaterialButton#pay`. It also makes taps on elements that aren't clickable count.
  `priority = true` sends them within a second, for live watches.
* `wgoMask` reports taps inside it without their text: use it for names, amounts and anything else personal.
* `wgoIgnore` drops taps inside it altogether.

Turn automatic capture off with `captureTaps = false`; then only `wgoTrack` controls report taps. For
custom-drawn controls the capture can't see, call `Wgo.tap("level_3_start")`.

In minified release builds, Activity and View classes from layouts keep their names, so `tag` and screen names
stay readable. Resource ids and test tags are unaffected.

### Crashes and errors

`init` installs a default uncaught exception handler. The handler that was there before (the one that shows the
crash dialog) still runs, and `shutdown` puts it back. A crash is written to the device before the process dies
and sent on the next start. Report caught exceptions with `Wgo.captureException(e, mapOf("orderId" to 7))`, and
failures that aren't exceptions with `Wgo.captureMessage("payment declined")`.

Identical errors within 5 seconds are counted on one event, and at most 30 errors a minute are sent. Errors are
grouped on the dashboard by message and first stack frame (its line number and Kotlin lambda numbers aside, so a
new release doesn't split a group).

### Failed requests and backend traces

Add the interceptor to your `OkHttpClient`. Retrofit, Coil and anything else on OkHttp then go through it:

```kotlin
val http = OkHttpClient.Builder().addInterceptor(WgoOkHttpInterceptor()).build()
```

It reports responses with a status of 400 or more, and requests that got no response (status 0); requests your
app cancels aren't failures. It also sends a W3C `traceparent` header. When your backend sends OpenTelemetry
traces to the same project, the failed request opens its backend trace. Set `traceOrigins` to send the header to
your own APIs only:

```kotlin
WgoConfig(…, traceOrigins = listOf(Regex("^https://api\\.example\\.com/")))
```

With another HTTP client (Ktor, `HttpURLConnection`), do the same yourself:

```kotlin
val tp = Wgo.traceparent(url)             // null when turned off or not in traceOrigins
if (tp != null) request.header("traceparent", tp)
// … when it fails:
Wgo.captureHttpError(method = "GET", url = url, status = 503, durationMs = elapsed, traceparent = tp)
```

## Identifying users

`Wgo.identify(userId, traits)` attaches `u` to every later event, and the backend attributes the visitor's earlier
anonymous events to the user as well. It is remembered on the device until `Wgo.reset()`. Call `reset` on
logout: queued events are still sent as the previous user, and the app continues as a new anonymous visitor
with a new session.

## Config

Only `writeKey` and `endpoint` are required. Durations are `kotlin.time.Duration`s (`5.seconds`).

| Option | Default | Description |
| --- | --- | --- |
| `captureScreens` | `true` | Report a screen view for every Activity that comes to the front |
| `screenName` | | `(Activity) -> String?`: the screen name of an Activity, null to skip it |
| `captureTaps` | `true` | Report taps on every clickable View and Compose element; off: only `wgoTrack` |
| `captureErrors` | `true` | Report uncaught exceptions |
| `captureHttpErrors` | `true` | Report failed requests made through `WgoOkHttpInterceptor` |
| `flushInterval` | 5 s | Max latency for normal events, from the oldest unsent event |
| `priorityFlushDelay` | 1 s | Max latency once an error, failed request or priority tap is queued |
| `maxBatchSize` | `50` | Events per batch; reaching it sends at once |
| `maxBatchBytes` | `60000` | Max serialized batch size; about 80% queued sends at once |
| `maxQueueSize` | `1000` | Queue cap; the oldest events are dropped first |
| `maxRetries` | `6` | Retries before a batch is dropped (backoff 1 s, 2 s, 4 s … up to 60 s, with jitter) |
| `persist` | `true` | Keep unsent events on the device (`SharedPreferences`) |
| `memoryOnly` | `false` | Store nothing on the device. Every app start is a new visitor and session; call `identify` on each start. Forces `persist` off |
| `sessionTimeout` | 30 min | Inactivity after which a new session starts |
| `sampleRate` | `1.0` | 0..1, share of sessions recorded, decided once per session |
| `httpIgnore` | `[]` | `Regex`es: URLs they're found in are never reported as failed requests |
| `tracePropagation` | `true` | Send a `traceparent` header with requests made through `WgoOkHttpInterceptor` |
| `traceOrigins` | `[]` | When set, only URLs a pattern is found in get the header |
| `captureQueryParams` | `false` | Keep query strings in screen and request URLs |
| `compress` | `true` | gzip batches over 1 KB |
| `beforeSend` | | `(WgoEvent) -> WgoEvent?` to change an event, `null` to drop it. Runs on the SDK's thread |
| `release` | the app's `versionName+versionCode` | Attached to every batch as `ctx.release` |
| `environment` | | Attached to every batch as `ctx.env` |
| `debug` | `false` | Log diagnostics to Logcat (tag `wgo`) |

`Wgo.setContext(mapOf("tenant" to "acme"))` adds fields to every batch's `ctx`. `Wgo.status()` returns
`{initialized, endpoint, queued}`. `Wgo.flush { … }` sends what's queued and runs the callback when it's done.
`Wgo.shutdown()` sends what it can, removes the SDK's handlers and stops; `init` may be called again afterwards.
It blocks for up to 2 seconds, so call it off the main thread.

## Delivery

* One request in flight at a time, on its own thread. The flush deadline is a max latency: new events never
  postpone it, and priority events can only bring it forward.
* 2xx removes the batch. 429, 5xx, network errors and timeouts (30 s) retry with backoff; other 4xx drop the batch.
* The queue is copied to the device about a second after it changes, when the app goes to the background, and on
  a crash. Events survive the app being closed or killed and are sent on the next start. A batch sent just before
  the app was killed may be sent again; the backend drops the duplicates by event id.
* Going to the background starts a send; coming back skips any retry backoff.
* The SDK needs the `INTERNET` permission, which its manifest adds.

## Devices and privacy

Each batch carries the language, the screen size in dp and a user agent such as
`wgo-android/0.1.0 (Linux; Android 15; Mobile)`. The dashboard shows these events with the browser "Android app",
the operating system Android, and phone or tablet (a smallest width of 600 dp or more). Nothing else about the
device is collected: no device model, advertising id or Android id. As with the web SDK, IP addresses are never
stored.

## Not yet

* Taps in dialogs and popup windows (they have windows of their own) and Fragment screen views (report them
  with `Wgo.screen`).
* Session recordings and heatmap snapshots.
* Dead clicks, ANRs, app start time and slow frames.
* Deobfuscating stacks from R8-minified builds: upload of mapping files isn't supported yet, so minified class
  names appear as they are.

## Wire format

Batches are the browser SDK's ([details](../sdk/README.md#wire-format)): `POST <endpoint>/ingest` with
`{ k, a, sentAt, ctx, e: [...] }`, `ctx.sdk` is `wgo-android/0.1.0`. Specifics:

| `t` | `d` |
| --- | --- |
| `pageview` | your `properties`, if any; `ref` is the previous screen's url |
| `click` | `{ sel, tag, name?, text?, x, y, vw, vh, rage? }`: see [Taps](#taps); `name` is the `wgoTrack` name; `x`/`y` and `vw`/`vh` in dp |
| `error` | `{ msg, stack?, src?, line?, kind: 'error'\|'manual', count?, extra? }`: `msg` is the exception's `toString()`, `src`/`line` from its first frame (`com/shop/Cart.kt`, `42`) |
| `http_error` | `{ method, url, status, statusText?, dur, kind: 'okhttp'\|'manual', trace?, span? }` |

## Development

```sh
cd kotlin
./gradlew :wgo:testDebugUnitTest     # the core runs on the JVM, against a fake clock and ingest
./gradlew :example:installDebug      # the example app, on a device or emulator
```

The [example](example/) app has every capture type, on a Views screen and a Compose one. By default it sends to
`http://10.0.2.2:8787`, the host machine seen from the emulator. Point it at a real deployment with
`-Pwgo.writeKey=wk_… -Pwgo.endpoint=https://wgo.example.com`. `-Pwgo.apiUrl=…` sets the URL its "Failed request"
button calls. Its release build is minified, so `./gradlew :example:installRelease` checks the SDK under R8.

Needs JDK 17+ and the Android SDK (platform 35), from `$JAVA_HOME` and `$ANDROID_HOME`.
