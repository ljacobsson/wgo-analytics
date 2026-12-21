# wgo-react-native

React Native SDK for WGO analytics. It sends screen views, taps, errors and failed HTTP requests from iOS and
Android apps, Expo included, to a WGO project. It uses the same wire format as the [browser SDK](https://github.com/ljacobsson/wgo-analytics/blob/main/sdk/README.md),
so the events show up on the same dashboard pages. It's plain TypeScript with no native code, so it works in Expo
Go too, and needs no `pod install` or rebuild.

## Install

```sh
npm install wgo-react-native @react-native-async-storage/async-storage
```

AsyncStorage is optional but recommended: it keeps the visitor, session and unsent events across app restarts
(or pass another storage, see [Config](#config)). Requires React Native 0.72 or later. With Expo:
`npx expo install wgo-react-native @react-native-async-storage/async-storage`.

## Set up

```tsx
import AsyncStorage from '@react-native-async-storage/async-storage'
import { Wgo, WgoProvider } from 'wgo-react-native'

Wgo.init({
  writeKey: 'wk_…',                        // the project's write key, from the dashboard's install page
  endpoint: 'https://wgo.example.com',     // events are POSTed to <endpoint>/ingest
  storage: AsyncStorage,                   // keeps the visitor, session and unsent events across restarts
  release: '1.4.0+12',                     // your app version
})

export default function App() {
  return (
    <WgoProvider>
      <NavigationContainer …>{/* your app */}</NavigationContainer>
    </WgoProvider>
  )
}
```

From here on, taps, uncaught errors and failed requests are captured with no further changes. Add
[screen views](#screens) for your navigator, and `Wgo.identify` for logged-in users.

Every `Wgo` method is safe to call before `init` finishes: up to 100 calls are kept and replayed once it has.
None of them throw into your app.

## What it captures

| What | How | Event |
| --- | --- | --- |
| Screens | `wgoNavigation` on React Navigation, `useWgoScreen` with Expo Router, or `Wgo.screen('/cart')` | `pageview` |
| Taps | every tap on a pressable element inside `WgoProvider`, with no changes to your components | `click` |
| Errors | uncaught errors (React Native's global handler) and unhandled promise rejections (Hermes), installed by `init` | `error` |
| Failed requests | `fetch` and `XMLHttpRequest` requests (axios too) that get a status of 400 or more, or no response | `http_error` |
| Custom events | `Wgo.track('checkout_started', { value: 99 })` | `custom` |
| Users | `Wgo.identify('user_42', { plan: 'pro' })` | `identify` |

### Screens

With React Navigation, spread the handlers on your container:

```tsx
const navigationRef = useNavigationContainerRef()
<NavigationContainer ref={navigationRef} {...wgoNavigation(navigationRef)}>
```

A screen view is reported whenever the focused route changes: another screen, or the same screen as a new route
(other params). Screens are named `/<route name>`. Rename them, or skip some by returning null, with
`wgoNavigation(navigationRef, { nameOf: (route) => … })`.

With Expo Router, in the root layout:

```tsx
const pathname = usePathname()
useWgoScreen(pathname)
```

Each screen view's `path` is the name (`/Settings`) and its `url` is `app:/Settings`. Query strings are stripped
unless `captureQueryParams` is on. When the app comes back after the session has timed out, the current screen is
viewed again, so the new session has an entry screen.

### Taps

`WgoProvider` watches the touches passing through it without taking part in them: buttons, scrolls and gestures
work as before. For a tap (a touch that didn't move into a scroll or drag, with one finger), it finds the
pressable element under the finger in the React tree. That's anything with an `onPress`, such as `Pressable`,
`Touchable*`, `Button`, a pressable `Text` and your own components, plus text inputs and switches. Taps on plain
views, disabled controls and empty space aren't reported. Taps in a `Modal` are seen too.

Each tap is reported like a click on the web:

| Field | Example | From |
| --- | --- | --- |
| `tag` | `PayButton` | the outermost component the press handler was passed through: your own `<PayButton onPress={pay}>` rather than the `Pressable` inside it |
| `text` | `Pay now` | its accessibility label, else the texts inside it |
| `sel` | `PayButton#pay` | the tag with its `testID`, else its text (`PayButton "Pay now"`), else its icon (`Pressable icon:cart`, from vector icons' `name`) |

Text inputs report their placeholder or accessibility label, never what was typed. Three or more taps on the same
control within a second are one rage click.

Three components adjust what's reported, like the web SDK's data attributes:

```tsx
<WgoTrack name="checkout"><Button title="Pay now" onPress={pay} /></WgoTrack>   // data-track
<WgoMask><ContactRow contact={c} /></WgoMask>                                   // data-wgo-mask
<WgoIgnore><DebugMenu /></WgoIgnore>                                            // data-wgo-ignore
```

* `WgoTrack` names a control: its taps get `name` and use it as their selector, so the dashboard and live watches
  see `checkout` instead of `Button "Pay now"`. It also makes taps on children that aren't pressable count.
  `priority` sends them within a second, for live watches.
* `WgoMask` reports taps inside it without their text: use it for names, amounts and anything else personal.
* `WgoIgnore` drops taps inside it altogether.

None of them render anything of their own, so layout is unchanged. Turn automatic capture off with
`captureTaps: false`; then only `WgoTrack` reports taps. For controls the capture can't see, such as a canvas or
a game view, call `Wgo.tap('level_3_start')`.

Release builds on Hermes (the default engine) keep component names, so `tag` reads as in your code. A bundle
minified for JavaScriptCore renames your own components. Where a name was shortened to a letter or two, the tap
is named after the next component that kept its name (React Native's own components set theirs). Either way,
`testID` and `WgoTrack` names are unaffected.

The tap capture reads React's internal fiber tree, which is what React Native's own inspector and other
autocapture tools read too. A React version that changes it would stop taps from being reported. It wouldn't
break your app: everything the capture does is guarded.

### Errors

`init` installs React Native's global error handler (`ErrorUtils`), and, on Hermes, a tracker for promise
rejections nobody handled. The handler that was there before (the red box in development, the crash in release)
still runs. For a fatal error it runs after the queue is written to storage, at most a second later, so the crash
is sent on the next start. In development the "Possible unhandled promise rejection" warning still shows.
`shutdown` puts the global handler back. Report caught errors with `Wgo.captureException(error, { orderId: 7 })`.

Identical errors within 5 seconds are counted on one event, and at most 30 errors a minute are sent. Errors are
grouped on the dashboard by message and first stack frame. Release stacks point into the bundle
(`index.android.bundle:1:573942`); WGO can't symbolicate them yet.

### Failed requests and backend traces

React Native's `fetch` is built on `XMLHttpRequest`, and `init` wraps that, so `fetch`, axios and anything else
on it are covered. Responses with a status of 400 or more and requests that got no response (status 0) are
reported. Requests your app aborts aren't failures. Each request also gets a W3C `traceparent` header: when your
backend sends OpenTelemetry traces to the same project, the failed request opens its backend trace. Apps have no
CORS, so every request gets the header; set `traceOrigins` to send it to your own APIs only:

```ts
Wgo.init({ …, traceOrigins: ['https://api.example.com/'] })
```

A request that already has a `traceparent` keeps it. For a native networking library the SDK doesn't see, use
`Wgo.traceparent(url)` for the header and `Wgo.captureHttpError({ method, url, status, duration, traceparent })`
when it fails.

## Identifying users

`Wgo.identify(userId, traits)` attaches `u` to every later event, and the backend attributes the visitor's earlier
anonymous events to the user as well. It is remembered in storage until `Wgo.reset()`. Call `reset` on logout:
queued events are still sent as the previous user, and the app continues as a new anonymous visitor with a new
session.

## Config

Only `writeKey` and `endpoint` are required. Durations are milliseconds.

| Option | Default | Description |
| --- | --- | --- |
| `storage` | none | `AsyncStorage`, or anything with its `getItem`/`setItem`/`removeItem`, sync or async (an MMKV adapter works). Without it every app start is a new visitor |
| `captureTaps` | `true` | Report taps on every pressable element inside `WgoProvider`; off: only `WgoTrack` |
| `captureErrors` | `true` | Report uncaught errors and unhandled promise rejections |
| `captureHttpErrors` | `true` | Report failed `fetch` and `XMLHttpRequest` requests |
| `flushInterval` | `5000` | Max latency for normal events, from the oldest unsent event |
| `priorityFlushDelay` | `1000` | Max latency once an error, failed request or priority tap is queued |
| `maxBatchSize` | `50` | Events per batch; reaching it sends at once |
| `maxBatchBytes` | `60000` | Max serialized batch size; about 80% queued sends at once |
| `maxQueueSize` | `1000` | Queue cap; the oldest events are dropped first |
| `maxRetries` | `6` | Retries before a batch is dropped (backoff 1 s, 2 s, 4 s … up to 60 s, with jitter) |
| `persist` | `true` | Keep unsent events in `storage` |
| `memoryOnly` | `false` | Store nothing, even with `storage`. Every app start is a new visitor and session; call `identify` on each start. Forces `persist` off |
| `sessionTimeout` | 30 min | Inactivity after which a new session starts |
| `sampleRate` | `1` | 0..1, share of sessions recorded, decided once per session |
| `httpIgnore` | `[]` | URLs never reported as failed requests: strings (substring match) or RegExps |
| `tracePropagation` | `true` | Send a `traceparent` header with the app's requests |
| `traceOrigins` | `[]` | When set, only matching URLs get the header |
| `captureQueryParams` | `false` | Keep query strings in screen and request URLs |
| `beforeSend` | | `(event) => event` to change an event, `null` to drop it |
| `release`, `environment` | | Attached to every batch as `ctx.release` and `ctx.env` |
| `debug` | `false` | Log diagnostics with `console.log` |

`Wgo.setContext({ tenant: 'acme' })` adds fields to every batch's `ctx`. `Wgo.status()` returns
`{ initialized, endpoint, queued }`. `await Wgo.flush()` sends what's queued, and `await Wgo.shutdown()` sends
what it can, removes the SDK's handlers and stops; `init` may be called again afterwards.

## Delivery

* One request in flight at a time. The flush deadline is a max latency: new events never postpone it, and
  priority events can only bring it forward.
* 2xx removes the batch. 429, 5xx, network errors and timeouts (30 s) retry with backoff; other 4xx drop the batch.
* The queue is copied to storage about a second after it changes, when the app goes to the background, and on a
  fatal error. Events survive the app being closed or killed and are sent on the next start. A batch sent just
  before the app was killed may be sent again; the backend drops the duplicates by event id.
* Going to the background starts a send; coming back skips any retry backoff.
* Batches aren't compressed: React Native has no gzip without a native module.

## Devices and privacy

Each batch carries the language, the screen size in dp and a user agent such as
`wgo-react-native/0.1.0 (Linux; Android 15; Mobile)` or `(iPhone; iOS 18.2)`. The dashboard shows these events
with the browser "React Native app", the operating system, and phone or tablet (an iPad, or a shortest side of
600 dp or more on Android). Nothing else about the device is collected. As with the web SDK, IP addresses are
never stored.

## Not yet

* Session recordings and heatmap snapshots.
* Dead clicks, app start time and slow frames.
* Native crashes (in Java, Kotlin, Objective-C or Swift code): the [Kotlin SDK](https://github.com/ljacobsson/wgo-analytics/blob/main/kotlin/README.md) reports
  those on Android.
* Symbolication of minified release stacks (source map upload).

## Wire format

Batches are the browser SDK's ([details](https://github.com/ljacobsson/wgo-analytics/blob/main/sdk/README.md#wire-format)): `POST <endpoint>/ingest` with
`{ k, a, sentAt, ctx, e: [...] }`, `ctx.sdk` is `wgo-react-native/0.1.0`. Specifics:

| `t` | `d` |
| --- | --- |
| `pageview` | your `properties`, if any; `ref` is the previous screen's url |
| `click` | `{ sel, tag, name?, text?, x, y, vw, vh, rage? }`: see [Taps](#taps); `name` is the `WgoTrack` name; `x`/`y` and `vw`/`vh` in dp |
| `error` | `{ msg, stack?, src?, line?, col?, kind: 'error'\|'rejection'\|'manual', count?, extra? }`: `msg` is `Name: message`, `src`/`line`/`col` from the first frame |
| `http_error` | `{ method, url, status, statusText?, dur, kind: 'xhr'\|'manual', trace?, span? }` |

## Development

```sh
cd react-native
npm install && npm test && npm run typecheck
```

Publishing: bump `version` in `package.json` and `SDK_VERSION` in `src/client.ts` (it's the `ctx.sdk` the
dashboard sees), then `npm publish` from `react-native/`. That typechecks, runs the tests and builds `lib/`.

The tests run in Node, against fake timers, a fake ingest endpoint, a fake `XMLHttpRequest` and hand-built fiber
trees. [example/App.tsx](https://github.com/ljacobsson/wgo-analytics/blob/main/react-native/example/App.tsx) has every capture type on one screen. Copy it over the `App.tsx` of a
new app (`npx @react-native-community/cli init`), install the SDK and AsyncStorage, and set the endpoint at its
top. It was checked that way with React Native 0.89 (new architecture, Hermes) on the Android emulator, as a
release build; it hasn't been run on iOS yet.
