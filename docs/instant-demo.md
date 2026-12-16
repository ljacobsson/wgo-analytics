# Instant Demo

Simulated visitors browse a public website with the WGO SDK injected, so a prospective user sees WGO's real
dashboard filled from their own site, with no installation. This document records the design and its limits.
Phases 1 (the simulator), 2 (the public demo) and 3 (reports) are built; the rest of the funnel tracking comes
next. The feature is off unless a stack turns it on (`InstantDemo=true`), and it is meant for a dedicated demo
installation, never one with real analytics.

## Phase 1: the simulator (`backend/src/lib/demo/`)

| File | What it does |
| --- | --- |
| `simulate.ts` | One run: validates the URL, reads robots.txt, starts the proxy and Chromium, runs the visitors at once, reports what happened |
| `visitor.ts` | One visitor in its own browser context: pointer, scrolling, disclosure widgets, link choice, leaving, delivery accounting |
| `profiles.ts` | The five visitors: explorer, mobile, impatient, potential customer, curious |
| `explore.ts` | What a visitor sees on a page (`SCAN`), and the safety rules for links and controls |
| `browser.ts` | Chromium for demos: request policy, clean environment, the injected SDK, user agent |
| `proxy.ts` | The only network path out of Chromium: address checks, ports, byte budget |
| `robots.ts` | robots.txt for our own product token, RFC 9309 |

Try it locally with `backend/dev/simulate.mts` (see its header). Tests: `test/demo.test.ts` (rules, proxy,
policy) and `test/demo.browser.test.ts` (real Chromium against a hostile fixture site; needs `CHROME_PATH`).

## Decisions

**Puppeteer, not Playwright.** WGO already ships puppeteer-core and `@sparticuz/chromium` as a Lambda layer for
screenshots, site reviews and Lighthouse. `page.evaluateOnNewDocument` does what Playwright's `addInitScript` does.

**One Chromium, one context per visit.** Contexts don't share cookies, storage or cache, so each visit is its own
session and user. A run lasts 90 seconds (`DEFAULT_DURATION_MS`; the simulator's timeout is 240 s). Each of the five
profiles is a slot that keeps sending visitors: when one leaves normally (seen enough, a slow page, no more links),
the next arrives after 2–8 s, while at least 12 s are left, up to 12 visits per slot. A slot stops when the site
turns a visitor away (blocked, robots, error status). Measured locally on wgo-analytics.com, when runs lasted 3 minutes: 19 visits, 13 sessions,
41 pageviews and 35 clicks in one run; the first pageview reaches ingest about 1 s after the first page loads.

**Blocked analytics answer successfully.** Requests to other analytics are answered with an empty response that
passes CORS (`emptyResponse`: the page's origin, credentials allowed). With a bare 204, a cross-origin `fetch` to a
first-party collector (`gtm-sst.<site>/g/collect`) failed, and the report counted 34 failed requests on a site
that had none.

**The SDK is injected, not changed.** The init script sets `window.WGOConfig` and runs `dist/wgo.js` (fetched
from the endpoint, so the version matches `wgo-replay.js`), then calls `WGO.setContext({ syn: true, visitor, demo })`.
It runs in the top frame of http(s) pages only. `setBypassCSP` keeps the site's Content-Security-Policy from
blocking the SDK. The site itself is never changed.

**Honest automation.** `navigator.webdriver` stays true, and the user agent ends with
`WGO-InstantDemo/1.0 (+<info URL>)`. Sites can opt out in robots.txt by name or with `*`. A bot challenge, CAPTCHA,
403 or 429 ends that visitor's session; nothing tries to get past one.

**Synthetic labelling.**
- The SDK has no new option. `ctx.syn = true` comes from `setContext`, which also keeps `wgo.js` the same size.
- The recorder records under webdriver only when `ctx.syn` is set (`sdk/src/replay/recorder.ts`).
- At ingest, `ctx.syn` sets `bot = 'synthetic'` (`lib/bots.ts`), ahead of the other bot reasons. Development URLs
  still come first.
- Like all bot traffic, synthetic events are stored but hidden unless "Show bots" is on. They are never sent live
  and never fire triggers, so they can't pollute a real project's analytics.
- Demo projects show synthetic traffic by default (phase 2, below).

**Network: a proxy, not just URL checks.** Request interception can't contain a hostile page on its own: it
never sees WebSockets, and Chromium resolves names itself after any check made in Node (DNS rebinding). So
Chromium runs with `--proxy-server` and `--proxy-bypass-list=<-loopback>`, and with QUIC, non-proxied WebRTC
UDP, DNS-over-HTTPS and background networking turned off. The proxy:
- resolves each host once per run;
- refuses a host unless every address it resolves to is public;
- connects to the address it checked;
- allows only ports 80 and 443;
- counts bytes against a budget for the whole run (80 MB by default).

The address checks also cover reserved and multicast IPv4, and IPv6 forms that carry an IPv4 address (NAT64,
6to4, mapped, compatible). robots.txt is loaded through the same browser and proxy, so its redirects get the same
checks. The integration test makes a fixture page try loopback by fetch, image, iframe, WebSocket, sendBeacon and
a rebinding name. A mutation of the test that trusts the canary's address reaches it 30 times; the real
configuration reaches it 0 times.

**Request policy** (`requestVerdict`), on top of the proxy:
- Top-frame navigations must be GETs on the same site.
- Media is never loaded. The error events this would cause are suppressed before the SDK sees them: they are
  the demo's doing, not the site's.
- Common analytics and monitoring endpoints, and any other WGO install's SDK and beacons, get an empty response.
  The site's own analytics never count our visitors, and a blocked script never shows as a JavaScript error.
- Only the SDK's calls may go to our endpoint: ingest, replay config, replay start, and the recorder script.

**Safe interactions only** (`explore.ts`).
- Visitors follow same-site links and open disclosure widgets: `<summary>`, tabs, `aria-expanded` and menu
  buttons.
- They never type, never press a button inside a form (other than tabs and summaries) or a submit, and never
  follow downloads, new tabs, files, or sign-in, account, cart, checkout and API paths.
- They also skip action query parameters (`add-to-cart`, `_wpnonce`, …) and links or buttons whose label sounds
  like an action ("Log out", "Buy", "Subscribe", "Get started", "Accept", …).
- Dialogs are dismissed, popups closed, downloads denied at the context.
- One exception to "Accept": the cookie banner. On its first page a visitor looks for one for about 2 s
  (`ACCEPT_COOKIES`), and on later pages once, until it has accepted. It knows the usual consent managers (OneTrust,
  Cookiebot, Didomi, Usercentrics, CookieYes, Complianz and others), including in open shadow roots. Otherwise it
  takes a short "Accept all"-style button (in several languages) inside an element whose id or class says cookie or
  consent. A plain "Accept" elsewhere on the page is still skipped. The click is reported as an interaction of
  kind `consent`. Sites that load analytics only after consent then record the visit as they would a person's.

**Simulated locations** (`lib/demoPlaces.ts`). The visitors all run in one AWS region, so CloudFront would place
every one of them there. Each visitor gets a place instead, from a weighted list of cities: on a country-code domain
(`.se`, `.co.uk`) 60% come from that country, the rest from everywhere. Its browser runs in the place's time zone,
and ingest gives a demo project's events the place of the time zone the SDK reports (`ctx.tz`), one city per zone.
Only demo projects get this; real projects keep CloudFront's location. The dashboard labels these locations as
simulated (Overview map and countries, the Live map). Timings still come from the one region, so the demo never
breaks performance down by country.

**Clean environment.** Chromium starts with an allow-listed environment (paths, locale, time zone, library paths).
It has no AWS credentials, no `AWS_LAMBDA_RUNTIME_API` and no database URL.

**Delivery before shutdown.** A visitor leaves the way a person closes a tab: it navigates to `about:blank`, so
the SDK's `pagehide` handlers send vitals, scroll depth and the recording's last chunk by beacon. It then waits
(at most 6 s) until every ingest POST has been answered. Each visitor reports accepted and failed batches with
the failure reasons. In local runs, 0 batches failed.

## Shared code changed

- `lib/screenshot.ts`:
  - `launchBrowser` takes extra Chromium flags and a replacement environment.
  - `isPublicIp` also refuses multicast, NAT64, 6to4, documentation and discard IPv6 ranges.
- `lib/triggers.ts`: the private IPv4 list also has the IETF, benchmarking, documentation, multicast, reserved and
  broadcast ranges. Webhooks, uptime checks and the crawlers use it.
- Phase 2:
  - `lib/projects.ts`: `removeProject`, the deletion without the owner check, used by `deleteProject` and the sweep.
  - `lib/kiosks.ts`: `authenticateKiosk` checks the project's expiry and says whether the token is a demo's.
  - `handlers/kiosk.ts`: the demo routes, and `bots=1` for demo tokens.
  - `handlers/ingest.ts`: demo projects get every row synthetic, and their events still go live.
  - `handlers/maintenance.ts`: `expireDemos` runs before the purge.
  - `lib/sites.ts`: site detection skips projects that expire.
  - `dashboard`: `KIOSK_API_TOKEN` (a kiosk's or a demo's token) replaces `KIOSK_TOKEN` in the API client and the
    live socket. `isKiosk()` is also true in a demo, so every write control a kiosk hides is hidden there too.

## Known limits

- **Site performance.** Blocking analytics and media makes pages load slightly differently from a real visit.
  Performance findings should say so.
- **Media errors.** Media isn't loaded, so its load errors are never reported.
- **First-party analytics.** Analytics proxied through the site's own domain under a path we don't know still
  receives our visitors.
- **Single-page apps.** The visitor assumes a 200 status when the URL changes without a load.
- **Pre-existing hardening note.** The screenshot and site review crawlers (`guardPage`) don't see WebSockets. In
  Chrome 154 a public page couldn't reach loopback by WebSocket in a quick check, apparently because of Chrome's
  own Local Network Access rules, not WGO's guard. Moving those crawlers onto `lib/demo/proxy.ts` would remove
  the dependence on Chrome.
- **Live and the map, locally.** The dev server has no WebSocket API (`wsUrl` points nowhere), so the Live page
  stays on "connecting", and no request passes CloudFront, so events have no location. Deployed, Live works for
  demo tokens like any kiosk. The map then shows where the browsers ran: the simulator's AWS region, one place for
  every visitor. Demo traffic is never given invented locations.
- **Bundle size.** `sdk/dist/wgo.js` is 11.55 KB gzipped. It was already over its 11.5 KB budget before this
  feature (the cookieless flag), and the build stopped deploys, so the budget is now 12 KB (`sdk/build.mjs`).

## Phase 2: the public demo

```
wgo-analytics.com/try/ ──POST /demo/v1/runs──▶ DemoFunction ──SQS──▶ DemoSimulatorFunction (Chromium)
        │                                        │ project, token, run        │ events: public ingest, demo's write key
        │◀── GET /kiosk/v1/demo (token) ─────────┘                            │ progress: POST /demo/v1/runs/{id}/progress
        └──▶ try.wgo-analytics.com/#/demo/<token> (dashboard, read-only)      ▼            (run secret)
```

| File | What it does |
| --- | --- |
| `lib/demos.ts` | Starting a demo (URL, limits, project, token, run), progress reports, the demo state, the expiry sweep |
| `lib/demoProjects.ts` | The two lookups ingest needs (is this a demo project, first data), apart so ingest doesn't bundle the rest |
| `lib/demo/progress.ts` | Turns the simulator's events into the visitors, feed and counts the dashboard shows |
| `handlers/demo.ts` | `POST /demo/v1/runs` and `POST /demo/v1/runs/{id}/progress` |
| `handlers/demosim.ts` | The SQS consumer: one run per message, progress every 1.5 s, the run's cost |
| `dashboard/src/demo/` | `#/demo/<token>`: the normal shell, the demo bar, the progress panel, the expired page. The menu lists every page; the nine a demo includes open (Experience report among them), the rest are greyed out with "Not included in the demo" |
| `wgo-homepage/src/try/` | The landing page (separate repo) |

**A demo is a project that expires.** `projects.expires_at` is set for demo projects only. The project belongs to
`instant-demo@wgo.invalid`, an address nobody can sign in as, and records every session (30 at most). Site
detection (`lib/sites.ts`) skips it. The maintenance job deletes expired demo projects through `removeProject`,
the same path as deleting a project, so their data goes with the normal purge. It then forgets the run's URL and
progress, and deletes runs older than 35 days.

**The token is a kiosk token.** No new credential type. `authenticateKiosk` joins the project's `expires_at`:
the token fails with 401 once the demo expires (to the second, even before the sweep), and the token cache never
outlives the demo. A demo token also reads `/kiosk/v1/demo` and the recordings, which real kiosks never do, and
always reads with `bots=1`, since everything in a demo is synthetic. It reads only its own project and writes
nothing. Tests: `test/demos.pg.test.ts`.

**Everything sent to a demo project is synthetic.** Ingest sets `bot = 'synthetic'` on every row for a demo
project, whatever the batch says: the site's own scripts can read the demo's write key and send their own events.
Unlike other bot traffic, a demo's events are still sent live (the Live page is part of the demo), but never to
triggers. A mutation test (removing the forced flag) fails `demos.pg.test.ts`.

**The simulator has no data access.** Its role reads its queue and nothing else. Events go through the public
ingest with the demo's write key, like any browser. Progress goes to the demo API with a per-run secret that only
the SQS message carries. `demo_runs` stores only its SHA-256, and the secret is compared in constant time. `start`
claims a queued run once, so a redelivered message gets 409 and doesn't run the visitors again. Reports are
treated as untrusted: unknown visitors are dropped, text is clipped, at most 200 events per report and 40 feed
items. The stored result keeps counts only, no paths of the site.

**Limits** (template parameters, checked in one query before any DNS lookup):

| Limit | Default | Answer |
| --- | --- | --- |
| Runs per IP address per hour (IPv6 by /64, keyed hash with a per-stack salt) | 3 | 429, retry after 1 h |
| Runs per website per day (`www.` ignored) | 10 | 429, retry after 1 day |
| Runs per day for the install | 300 | 503 |
| Compute per calendar month (billed duration × memory, arm64 price) | $30 | 503 |
| Runs waiting or running | 20 | 503, retry after 1 min |
| Runs browsing at once (SQS `MaximumConcurrency`) | 3 | queued |

IP addresses are never stored. A run that never reports back shows as failed after 10 minutes and stops holding
a place. URLs must name a website (no IP addresses) on port 80 or 443 that resolves to public addresses only.

**Progress without WebSockets.** The landing page polls `GET /kiosk/v1/demo` every 1.5 s and opens the
dashboard as soon as the first event is in (`first_data_at`, set by ingest). The dashboard polls it every 2 s
while the run is active and refetches its pages every 5 s, so the data appears as it arrives. The Live page also
works over the existing kiosk socket.

**Conversion.** The demo bar's "Start tracking real visitors" goes to BYOC signup (`DemoSignupUrl`), and
"Self-host" to the deploy docs (`DemoSelfHostUrl`). Both open in a new tab, so the demo stays open.

### Deploying the demo stack

A separate stack on its own domain, with no real users:

```bash
# deploy.demo.env (gitignored like deploy.env)
STACK_NAME=wgo-demo
AWS_REGION=eu-west-1
CUSTOM_DOMAIN=try.wgo-analytics.com
ALLOW_SELF_SIGNUP=false
ADMIN_EMAILS=you@example.com   # required: otherwise the oldest project's owner is admin, which may be the demo owner
WRITE_BUFFER_SECONDS=5         # the dashboard shows a run's events within seconds (default 30)
PARAMS="InstantDemo=true DemoMaxConcurrent=3 DemoMonthlyBudgetUsd=30 DemoInfoUrl=https://wgo-analytics.com/try/"
```

```bash
DEPLOY_ENV=deploy.demo.env ./scripts/deploy.sh
```

Then build the homepage with the stack's `DemoApiUrl` output (without `/demo/v1/runs`) and its dashboard URL:

```bash
VITE_DEMO_API_URL=https://<api-id>.execute-api.eu-west-1.amazonaws.com VITE_DEMO_DASHBOARD_URL=https://try.wgo-analytics.com/ npm run build
```

Without these the `/try/` page says the demo isn't available. `DemoSimulatorMemory` defaults to 3008 MB, the most
a new account's Lambda quota allows. More memory is more CPU, and the visitors' pages load faster.

The demo API is called on the HTTP API's own domain, not through CloudFront, so `sourceIp` is the caller's
address for the per-IP limit.

### Locally

The dev server runs the simulator in-process when there is no queue (`DEMO_QUEUE_URL` unset), and lets it reach
the local ingest (`DEMO_TRUST_ENDPOINT=1`, never on Lambda):

```bash
cd backend && CHROME_PATH=/usr/bin/google-chrome npm run dev     # puppeteer-core must resolve
cd dashboard && npm run dev:local -- --port 5199
cd wgo-homepage && VITE_DEMO_API_URL=http://localhost:8787 VITE_DEMO_DASHBOARD_URL=http://localhost:5199/ npm run dev   # /try/
```

`DEMO_DURATION_SECONDS=45` shortens runs while developing (20 to 200).

## Phase 3: the Website Experience Report

| File | What it does |
| --- | --- |
| `lib/demo/report.ts` | Builds the report from the demo's stored data and the run's details; findings; path sanitizing; the public subset |
| `lib/demo/reportHtml.ts` | The public page (`GET /r/{id}`) and the 1200×630 share card, as plain HTML |
| `lib/demo/publish.ts` | Publishing (snapshot, card render), unpublishing, serving the page and card |
| `dashboard/src/demo/DemoReport.tsx` | The report page in the demo (menu: Experience report), with sharing |

**Observed and simulated, apart.** The report has two sections everywhere it's shown. Observed: what the browsers
measured (Web Vitals p75 overall and per device, slowest pages, JavaScript errors, failed requests, broken links,
recordings worth watching). Simulated: the paths the five visitors chose, labelled as saying nothing about real
visitors. Findings are written only from observed numbers, with Google's Web Vitals thresholds; a test checks
that the visitors' choices can't change them.

**Where the data comes from.** Everything is real data from the run:
- WGO's own analytics on the demo project: `stats`, `pages`, `vitals` (with a device filter), `errors`,
  `httpErrors`, a per-page LCP query and the recordings list.
- The simulator's result: pages that answered 4xx/5xx (broken links) and each visitor's path.

These are kept in `demo_runs.progress.details`, which is deleted with the demo. The report is rebuilt on every
request. It's `ready` once the run has finished and the write buffer has passed (`WRITE_BUFFER_SECONDS` + 10 s).

**Private by default, published explicitly.** The demo's token holder sees the full report. "Share a public
version" opens a dialog that lists what's included and what never is. Publishing (`POST /demo/v1/report`, the
demo token):
- stores a snapshot of the `observed` part in `demo_reports`, rebuilt field by field by `publicReport`. Nothing
  added to the report later can leak, and the public page goes through the same filter again;
- keeps hosts, counts, ratings and findings. Paths have no query or fragment, and segments that look like ids,
  emails or tokens are masked as `…`;
- never stores error messages, request URLs, recordings, or anything that links to the dashboard;
- outlives the demo's project and is deleted after `DemoReportDays` (30) by the maintenance job.

The token holder can unpublish while the demo lasts. Publishing again returns the same report.

**The public page** (`/r/{id}` on the demo install's domain, a CloudFront behaviour to the API, cached 5 minutes):
- server-rendered HTML with no scripts, a strict CSP (`default-src 'none'`), and every value escaped;
- `noindex`, so reports can't become search results about someone else's site;
- Open Graph and Twitter card tags, with the card as `og:image`;
- "Try this on your own website" in the header and at the end, linking to `/try/?ref=report`. The landing page
  tracks `try_from_report`.

**The card** is rendered once, at publish time, by Chromium in `DemoFunction` (Chromium layer, 2048 MB):
- our HTML only: JavaScript off, every request aborted, and a proxy that goes nowhere;
- stored as base64 PNG (about 190 KB) in the report's row, so it needs no bucket or lifecycle rule;
- served from `/r/{id}/card.png`.

Measured locally: publishing takes about 0.6 s, including the render.

**Known limits.**
- Anyone can run a demo on any public site and publish its report. Reports are technical only, labelled as
  automated, not indexed, and expire. Site owners can keep the visitors out with robots.txt, but can't remove a
  report someone else published, short of asking the install's operator.
- Mobile numbers come from an emulated phone screen on the same network as the desktop, not a phone network.

## Shared replays

The person who ran a demo can share it as a replay: "Share replay" in the demo's bar, once the visitors are done.
Whoever opens the link watches the run play back, at its own speed.

| File | What it does |
|---|---|
| `backend/src/lib/demo/share.ts` | Sharing (a second kiosk on the demo's project, in `demo_shares`), unsharing, the link's page and card |
| `backend/src/lib/demo/shareHtml.ts` | The link's page (preview tags, then on to the replay) and its 1200x630 card |
| `dashboard/src/demo/replay.ts` | The replay's clock and the time window every page shows |
| `dashboard/src/demo/ReplayStage.tsx` | The landing page: the overview in the middle, six recordings on the sides |

**API.** `POST /demo/v1/share` returns `DemoShared` (`{url, imageUrl, createdAt, expiresAt}`), and `DELETE` stops
sharing.
Only the demo's own token can call them, and only it can publish the report. The replay's token gets 403 there.
`GET /kiosk/v1/demo` returns `replay: true` to the replay's token, and `shared` (the link) to the owner's.

**How long.** Sharing keeps the demo 30 days after the run started (`SHARE_DAYS`), which is how long the
recordings are kept. Unsharing deletes the replay's kiosk, and the demo expires a day after it ran again, or right
away when that day is over.

**The link and its preview.** Link previews (Slack, LinkedIn, X, iMessage) never see what comes after `#`, so the
link isn't the dashboard's `#/demo/<replay token>` itself. It is `DEMO_PUBLIC_URL/s/<id>`, a small public page
next to the published reports' `/r/<id>`. The page has the Open Graph and Twitter tags of this run (host, visits,
pageviews) and forwards people to the replay (`<meta http-equiv="refresh">`, plus a link). Its image,
`/s/<id>/card.png`, shows the host, the run's counts, its pageviews and clicks over time, and a phone with the
site's start page. The first phone visitor of a run takes that screenshot after accepting any cookie banner (390x844
CSS pixels, JPEG) and sends it as a `screenshot` progress report. It is kept in `demo_runs.screenshot` until the demo
expires. Without one, the phone shows one visitor's path.
The card is our own HTML, rendered like the report's card (`renderPng`: no scripts, nothing loaded). It is drawn
on the first request and kept in `demo_shares.card_png` once the run's last events are stored. Both are served
like `/r/*`: CloudFront caches them for 5 minutes, they are not indexed, and they return 404 once the share ends
or the demo expires. The replay address uses `DEMO_DASHBOARD_URL`, or `DEMO_PUBLIC_URL` when that is unset. Locally
it is `http://localhost:5173` by default; set it when the dashboard runs on another port. The share dialog shows
the card.

**What the receiver sees.**
- The bar says "Demo recording of live events on <host>", shows the replay's position, and offers "Watch again"
  at the end. Its button, "Get started to see your real visitors' behaviour and your site's performance", goes to
  the homepage's getting-started section (`links.getStarted`, `/#install` on `DEMO_INFO_URL`'s site).
- The stage (`#/p/<pid>/replay`) has a dashboard page, scaled down, in the middle. It opens on Live; tabs switch
  between Live, Overview, Events, Clicks, User flows, Funnel, Errors, Network and the report. On a phone the page uses its own phone
  layout instead.
- Six sessions sit on the sides, on laptops (each at its own angle, facing the middle) and phones, floating. Each
  one shows the moment the replay is at, so the visitors' actions match the numbers. When a visitor leaves or
  switches to another tab, the screen goes to a session that is active at that moment. With none, it stays on the
  last frame the visitor saw. Sessions never start over.
- "Open the dashboard" opens the chosen page in the full dashboard, still replaying.
- When the replay ends, the page scrolls on to **Everything WGO does** (`dashboard/src/demo/WgoFeatures.tsx`): every
  page of WGO with a screenshot and a sentence or two, then privacy and hosting, then "Get started" and "View on
  GitHub". "Watch again" goes back up and starts over.

**The menu in a demo.** It lists every page. The ones a demo doesn't include are greyed out; hovering one (or
tapping it on a phone) shows a card with a screenshot of the page and what it does (`demo/FeatureCard.tsx`). Both
this card and the replay's overview read `dashboard/src/demo/features.ts`. Its screenshots are in
`dashboard/public/features/<page>.webp`: the mock dashboard (`npm run dev:mock`, project Acme Storefront) at
1440x900, saved at 960x600. Retake them when a page changes a lot.

**The funnel.** A demo has no goals of its own, so when a run finishes, `demoGoal` (`lib/demos.ts`) adds one from
the pages the visitors reached: start page → a click → the page most of them reached. It prefers a page that
visitors usually come for (pricing, product, contact, sign-up and the like) and never picks a masked path. Only
the definition is made up; the funnel's numbers are the run's events. A run whose visitors saw only the start page
gets no goal, and the Funnel tab is hidden. The demo's token reads `GET /kiosk/v1/goals` and
`GET /kiosk/v1/goals/{id}/funnel`.

**How the replay works.** Nothing is simulated again, and no data is made up. The pages read the run's real data
through a time window that ends at the replay's position. The window moves in 3-second steps, from 15 s before
the first data. When the replay ends, the window covers the whole run plus 30 s. The Live page plays back the run's
stored events by the same clock (`LiveStore.replay`) and doesn't connect a socket. Watches don't fire in a replay,
because matching happens on the server.

A finished demo, shared or not, now shows the run's own window instead of "last hour". Before, a demo opened more
than an hour after its run was empty. The time picker is hidden then.

Tracking: `demo_replay_dialog_opened`, `demo_replay_shared`, `demo_replay_unshared`, `demo_replay_link_copied`,
`demo_replay_opened`, `demo_replay_dashboard_opened`, `demo_replay_view`, `demo_replay_restarted`.

## Next phases (planned)

- **Phase 4: funnel tracking.** Built so far:
  - the landing page sends `try_submitted`, `try_started`, `try_refused`, `try_failed`, `try_dashboard_opened`
    and `try_from_report` with the homepage's own WGO SDK;
  - the dashboard calls `demoTrack` (`demo_dashboard_opened`, `demo_page_viewed`, `demo_recording_opened`,
    `demo_cta_clicked`, `demo_report_viewed`, `demo_report_published`, `demo_report_link_copied`,
    `demo_report_shared`);
  - the cost of each run is stored in `demo_runs.cost_usd`.

  Still to do: `demoTrack` sends only when the page has a `window.WGO`, and the demo dashboard doesn't load one
  yet. It needs the SDK, with the homepage's project's write key, on the demo stack's dashboard.
