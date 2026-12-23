# WGO: What's going on?

**See what's going on in your web app and the services behind it.** WGO is source-available, self-hosted product
analytics and observability that you deploy into your own AWS account with one command.

Add one script tag to a web app and WGO monitors its real users: every click, pageview, JavaScript error, failed
API call and Web Vital, with no extra code. Point your backends' OpenTelemetry exporters at it and their traces,
logs and metrics land in the same project, linked to the browser requests that started them. Everything shows up
in one dashboard that updates as it happens.

![The WGO overview page: pageviews, sessions, users, clicks and errors with sparklines, events over time, Web Vitals and a visitor map](docs/screenshots/overview.jpg)

- **Your data stays in your AWS account.** Nothing is sent to a third party, IP addresses are never stored,
  and no cookies are set; cookieless mode doesn't use `localStorage` either ([details](#cookies-and-privacy)).
- **Serverless, scales to zero.** Lambda, API Gateway, S3 (Parquet, queried with DuckDB), Aurora DSQL, DynamoDB,
  Cognito and CloudFront. There
  are no servers or databases to patch, and an idle install costs close to nothing.
- **One deploy script.** It creates the stack, builds the dashboard and SDK, uploads them and prints your URLs.
- **Free to self-host.** Source available under the [Functional Source License](LICENSE) (FSL-1.1-MIT): use it,
  change it and run it for your own business at no cost. Each release becomes MIT two years after it ships. The
  client SDKs are MIT now.

## Features

### Live web analytics

Add one script tag and WGO records clicks, pageviews, JavaScript errors, failed API calls and Web Vitals from
real users (real user monitoring, RUM). Events show up within seconds.

- **Live watches:** watch a button, page or error and see each hit arrive over a WebSocket, with an optional
  toast or browser notification.
- **Visitor map:** a zoomable map shows where visitors are, to the nearest city. Locations come from CloudFront
  at the edge, and IP addresses are never stored.
- **Small SDK:** about 12 KB gzipped. It batches and compresses events, and holds on to them while the visitor
  is offline.
- **Session recordings:** watch what a visitor did, with their pointer, clicks, scrolling and page changes replayed
  over snapshots of the page. There is no video, so a session costs kilobytes. Record a share of sessions, or the ones that hit an error
  or reach a page you choose, with hourly and daily limits. Off until a project owner turns it on. Typed text is
  never recorded. Your AI assistant can find recordings by what the visitor did, or didn't do: "hovered the buy
  button but never clicked it".
- **Frustration signals:** the Clicks page ranks the elements where visitors got stuck: rage clicks (three or more
  within a second), dead clicks (the page did nothing for a second) and clicks followed by an error or a failed
  request, each with the recordings behind it.
- **Heatmaps:** where visitors click on a page and how far down they scroll, for desktop or mobile, drawn over a
  snapshot of the page when recordings are on.
- **Feature flags and A/B tests, with no code:** pick elements on your live site in a visual editor and hide them,
  change their text, HTML, attributes or styles, or redirect, for the visitors a flag's rules choose: by URL, device,
  country, the claims of the JWT your app keeps in the browser (such as the email or groups), or the request headers it
  sends. Experiments split visitors 50/50, 30/70 or between up to five variants, or by those claims and headers, and
  compare them on your goals: uplift with confidence intervals, p-values, the chance to beat the control, a sample
  ratio check, guardrails (errors, failed requests, rage clicks, Web Vitals, bounce) and the sample size still needed.
  Flags show who got them and whether errors went up with them on ([details](sdk/README.md#feature-flags-and-experiments)).
- **Retention:** cohorts of visitors by their first visit or first conversion, per day, week or month, and the share
  that came back after. Kept for 400 days, longer than raw events.
- **Readable errors:** upload source maps from CI with `npx wgo-sourcemaps`, or ask your AI assistant to do it over
  MCP, and stacks show the original file, line and function ([details](sdk/README.md#source-maps)). Suppression rules with `*` wildcards drop noise, such as a
  browser extension's errors or a missing image, before it's stored.

![The Live page: click counters for the signup button, add to cart and checkout, and a world map with recent events at each location](docs/screenshots/live.jpg)

### OpenTelemetry metrics, traces and logs

Point any OpenTelemetry SDK or Collector at WGO with three environment variables. Your backend telemetry sits
next to your web analytics, in the same project.

- **Metrics:** gauges, sums, histograms, exponential histograms and summaries. Chart the average, sum, min, max
  or p95, and split a series by any attribute.
- **Traces:** each trace opens as a span waterfall.
- **Logs:** filter by severity, service and text, and jump to the log's trace.
- **Protocol:** OTLP over HTTP, as protobuf or JSON, gzipped or not.

![The Metrics page: a list of OpenTelemetry metrics such as http.server.request.duration, with a chart of the selected metric over 24 hours](docs/screenshots/metrics.jpg)

### LLM observability

See what your LLM calls cost and what they did. WGO reads model calls from the OpenTelemetry GenAI spans your app
sends, next to the rest of its traces, and the **LLM** page shows spend, calls, tokens, errors and p95 latency.

- **Breakdowns:** by model, provider, function (agent or AI SDK `functionId`), user, service, and the page or click in
  the browser that started the call.
- **Conversations:** a call opens its trace with the prompt, the response and the tool calls. Recording text can be
  turned off. Call metadata is kept 400 days, the text for the raw retention (14 days by default).
- **Cost:** as reported by the telemetry (AI Gateway, OpenRouter), else at the provider's list price for the models
  WGO has a price for. A model without a price gets no cost.
- **Alerts:** a trigger on the `llm` scope, e.g. `costUsd` sum over 5 in 1 hour, or any call over 1 dollar.
- **Frameworks:** the [`wgo-ai`](ai/) npm package for Convex and the AI SDK 7 (no OpenTelemetry SDK, no manual
  flush), Strands Agents (Python and TypeScript), the AI SDK 4 to 6, OpenLLMetry, OpenInference and any other GenAI emitter.

The dashboard has a setup guide at `/#/docs/llm`.

### Your own data: CRM, ERP and anything else

Send records from other systems (a CRM, an ERP, billing, support) and query them next to the analytics.

- **One webhook per dataset:** `POST /import/v1/{dataset}` with the project's import key, from a CRM workflow,
  Zapier, n8n or a script. The body is a JSON object, a list, NDJSON, or `{"records": […], "delete": ["id-1"]}`.
  The first request creates the dataset. AI assistants import with the MCP tool `import_records`.
- **No duplicates:** each dataset has key fields (`id` by default, or `?key=account_id`, or several), and a record
  with a key that was sent before replaces the old one. Without a key, identical records are kept once.
- **Discovered schema:** columns, nested objects included (`company.name` becomes `company_name`), and their types
  (numbers, dates and booleans, also when sent as text) come from the records, and widen as new records arrive.
- **Query and report:** every dataset is a table in the SQL editor (`SELECT … FROM crm_deals`), so it can be
  joined with events, charted on dashboards, and shown in executive summaries as numbers, lines or bars that
  you define with SQL, each with its trend against the previous period.

### Ask your AI assistant with MCP

Connect Claude, VS Code, Cursor or any other MCP client and ask about traffic, errors, traces and metrics in
plain language. You sign in with your WGO account in the browser, so there is no API key to copy. Access is
limited to the projects you are a member of. Besides reading, the assistant can do what a project member can do in the
dashboard: create a project, name click targets, define goals, surveys, alerts and dashboards, and start the agents
and audits (owners only for some, such as GDPR erasure).
Agents that run shell commands can use the [`wgo` CLI](#command-line-wgo) instead, which does the same with fewer tokens.

### A home-screen widget for Android

<img src="docs/screenshots/widget.png" alt="The WGO widget on an Android home screen" width="220" align="right">

Keep the numbers you care about on your phone. Pick a project, a time range and up to eight stats: visitors
right now, errors, failed API calls, Web Vitals, backend latency, your tracked clicks or any OpenTelemetry
metric.

- Resize it from a single number at 2×1 up to a chart with a grid of tiles at 4×3.
- Connect a phone by scanning a QR code in the dashboard. It gets a read-only key that you can revoke at any time.
- It refreshes in the background every 15 to 180 minutes, or immediately when you tap refresh.

<br clear="right">

### Public dashboard links

Share one custom dashboard with people who don't sign in to WGO: open the dashboard, click **⋯ → Public link** and
copy the link. Anyone with it sees that dashboard and nothing else.

- **Only what the dashboard shows.** The link's token opens two requests: the dashboard and each tile's data. The
  server runs the tiles' saved queries over the dashboard's saved range and filters. A viewer can't send a query,
  pick another range or filter, or open another page. SQL tiles show their result, not their query, and the page
  doesn't name the project or who made the dashboard.
- **Always current.** Edits to the dashboard show on the link within a minute. To share another range or other
  filters, save them as the dashboard's default.
- **Yours to take back.** Replace the link if it leaks (the old one stops working at once), or turn it off.
  Deleting the dashboard or its project removes the link too.
- The page says "Powered by wgo-analytics.com" at the bottom.

### Kiosk screens: your dashboard on a TV

Turn a Raspberry Pi and a TV into a wall display for a project. Create a kiosk on the **Kiosks** page and run the
one command it shows on the Pi:

```bash
curl -fsSL https://wgo.example.com/downloads/wgo-kiosk.sh | sudo bash -s -- 'https://wgo.example.com/#/kiosk/ks_…'
```

The Pi boots straight into the dashboard, full screen, and you control it from WGO without touching the Pi again.

- **Choose what it shows.** Pick one or more pages (Overview, Live, Errors, Traces, Logs, Metrics…), each with its
  own time range, filters and caption. With several pages, the screen switches between them on a timer. Or open any
  page, set it up as you want it, and click **Show on kiosk** in the header. The Live page brings your watches along.
- **Changes show up within 15 seconds.** Theme, zoom (200% suits a 4K TV) and refresh rate are set remotely too, and
  **Reload** reloads the page on the screen.
- **No sign-in on the screen.** The kiosk URL holds a long random token, which gives read access to that project's
  analytics and nothing else. Members can see the link, and can replace it if it leaks or delete the kiosk.
- **Unattended.** It waits for the network at boot, keeps showing the last data while offline, keeps the display awake,
  hides the pointer and fits every page to the screen. The browser restarts if it exits, and once a night.
  The status (on screen, last seen, resolution) shows on the Kiosks page.

#### Every page fits the screen

A kiosk page never scrolls. When a page is taller than the screen, the kiosk zooms it out until it fits, down to
30%. Zooming out also gives the page more room across, so the widgets move side by side, just as they do on a
wider monitor. The page doesn't only get smaller. On a 1080p TV the Overview fits at about 75%, with the widgets
three across. On a small 1024×600 panel it needs about 40%.

- **The zoom setting is the largest size.** A page that fits at the kiosk's zoom (100% by default) shows at that
  size. Only taller pages are zoomed out.
- **Long lists are cut off instead.** Events, Logs and Traces are too long to fit at any size. They show at full
  size with the newest rows at the top, and the rest is cut off at the bottom.
- **It follows the content.** When data loads or a list grows, the page zooms out further. Every 30 seconds it
  checks whether it can zoom back in. On a small screen, a page with fewer widgets (Live, Errors, Clicks) shows
  larger than the Overview.

The script works on Raspberry Pi OS Bookworm or newer, Lite or Desktop, on a Pi 3, 4, 5 or Zero 2 W. It runs
Chromium in [cage](https://github.com/cage-kiosk/cage), a compositor for a single full-screen app, as an
unprivileged `wgo-kiosk` user from boot. On Raspberry Pi OS Desktop the desktop no longer starts at boot. On the
Pi, `sudo wgo-kiosk --status` shows whether it's running, `sudo wgo-kiosk '<new link>'` changes the link, and
`sudo wgo-kiosk --uninstall` removes it and restores the desktop. Any other screen works too: open the kiosk link
full screen in a browser.

### Filters and triggers

Every analytics page, plus Logs and Traces, has a filter bar. Filter on any field, event property
(`props.plan`), or OpenTelemetry attribute (`attributes.http.route`, `resource.service.version`). Operators:
equals, does not equal, contains, does not contain, begins with, ends with, `>` `≥` `<` `≤`, is set and is
not set. Filters live in the URL, so a filtered view is a shareable link. Expand any event or log line to see
all its attributes, and click one to filter by it.

**Triggers** notify you when new events match a filter. Create one from the current filters (**Create
trigger** in the filter bar), from any event (**Create trigger from this event**), or on the Triggers page.
- **Slack:** click **Slack channel**, connect your workspace once, then pick channels from a list, as many
  as you like, without going back to Slack. Private channels show up once you `/invite @WGO` there. A
  workspace is connected for the project (any member adds its channels) or for yourself (your own channels,
  usable in all your projects). WGO posts as a Slack app, which you create once per workspace. The dialog
  walks you through it in about a minute: **Create the WGO Slack app** opens Slack pre-filled (you only pick
  the workspace), then click **Install to** your workspace under **OAuth & Permissions** and paste the **Bot
  User OAuth Token** (`xoxb-…`). WGO checks it with Slack. To skip that for everyone, an admin enters the Client ID and
  Secret of a distributed Slack app under **Slack app for every project** on the Triggers page (WGO checks them with
  Slack and keeps the secret in AWS Secrets Manager): **Slack channel** then connects a workspace with "Add to
  Slack". The app needs the bot token scopes `chat:write`,
  `chat:write.public`, `channels:read` and `groups:read` (the pre-filled app has them) and token rotation
  turned off. An app created before WGO used a bot only has `incoming-webhook`: add those scopes under
  **OAuth & Permissions**, reinstall it and paste its token. Channels connected the old way keep working.
- **Webhooks:** an HTTPS POST of JSON with `trigger`, `project`, `matches`, `events` and `url`. It's signed
  with `X-WGO-Signature: sha256=<HMAC-SHA256 of the body>` using the saved webhook's signing secret (named in
  `X-WGO-Destination`), or the trigger's own for a one-off URL. Private and internal addresses are refused.
- **Destinations:** save Slack channels and webhooks once and pick them in any trigger. A project's are shared
  with its members. Your own can be used in every project you're a member of, and only you can change them;
  other members see their name, and a project's triggers stop sending to them when you leave it.
- **Cooldown:** at most one notification per period you choose. Matches in between are counted and
  reported with the next one. **Test** sends a sample notification immediately.

### Releases, explanations and alerts

- **Browser requests linked to backend traces:** the SDK sends a W3C `traceparent` with the page's own requests. A
  failed request opens the backend trace it started, with the browser request as the root span, and the trace links
  back to the visitor's session and recording. An API on another domain gets the header only when it's in
  `traceOrigins` (it has to allow it in CORS); without it, the architecture map still links its traces to the website
  when its spans carry the signed-in user (`user.id` or `enduser.id`): each goes to what that visitor last did.
- **Releases:** set `data-release` on the script tag and `service.version` on your services. Every version is compared
  with the one before it (errors, failed requests, Web Vitals, conversion, new error groups), and deploys show as
  markers on the charts.
- **Why did this change?** A number on the Overview that moved more than chance would explain gets a **Why?**: the
  segment that accounts for it (page, browser, release, error…), when it started and which release went out just
  before.
- **Threshold and anomaly triggers:** besides each matching event, a trigger can fire when a number crosses a value
  ("no pageviews in 30 minutes", "p95 above 1 s") or is unusual for the time of day, checked every minute. It
  notifies when it starts firing and when it resolves, with the explanation included. With
  [Site reviews](#site-review-an-agent-that-reviews-your-website-opt-in) on, a trigger can also fire when a site
  review finishes.
- **Uptime checks:** WGO fetches a URL every 1, 5 or 15 minutes from the region it runs in, and checks the status
  code, the timeout and, optionally, text in the body. A check goes down after two failures in a row. Each change
  is a `wgo.uptime` event, so a trigger can send it to Slack or a webhook.
- **Lighthouse audits (opt-in):** once an owner turns them on, WGO runs Google Lighthouse every day or week on the
  project's most-viewed pages (5 by default, up to 20) and on up to 10 pinned URLs, on mobile, desktop or both. It
  runs in WGO's own Lambda with headless Chromium, so nothing is sent to Google. The **Lighthouse** page shows the
  four category scores, a 30-day trend, lab metrics next to your visitors' real Web Vitals, and the failing audits.
  Scores are kept for 400 days and can go on a dashboard; failing audits also show up as
  [site review](#site-review-an-agent-that-reviews-your-website-opt-in) findings. Only public addresses are audited.

### GitHub Agent: AI fixes for your errors (opt-in)

Once an admin turns it on (the switch on the **GitHub Agent** page), the **GitHub Agent** can fix your errors: JavaScript errors from your web app, and
failed spans and error logs from your backends. It reads the project's GitHub repository, finds the cause and opens
a **draft pull request** for a person to review. It runs on
[Strands Agents](https://strandsagents.com) with Claude, on Amazon Bedrock in your own AWS account by default.

- **Admins choose the model for every project** on the **GitHub Agent** page: Claude Opus 5.5 or Sonnet 5.5 on Bedrock,
  or the Claude API with your own key (Opus 5.5, Sonnet 5.5, Fable 5.2 or any model id), and the effort level. The
  page also shows the month's runs, pull requests and cost per project. A key is checked with Anthropic when you
  save it, kept in AWS Secrets Manager where only the agent can read it, and never shown again. With the Claude
  API, repository code and error details go to Anthropic, outside your AWS account.

- **Start it from an error:** **Fix with agent** is in a JavaScript error's details, on a failed span in a trace,
  and on an ERROR or FATAL log. You can follow its steps as it works. Owners can also let it start by itself for
  JavaScript error groups that pass a number of events and sessions in an hour, up to a daily limit.
- **It starts from what WGO knows:** for a JavaScript error, the stack mapped through your source maps, where the
  frames point in the repository, recent occurrences, and what one visitor did right before the error. For a
  backend error, the exception and its stack (JavaScript, Python, Java, Go and more), where it points in the
  repository, the whole trace and the trace's logs, and it can search the project's logs. Repeats of the same
  backend error (same service, exception and top frame) share one run and one pull request.
- **One GitHub App per install,** created by an admin with one click from a manifest. Owners install it on the
  repositories they choose. It can read code and open pull requests, and nothing else. It can't change workflows,
  and its tokens last an hour and cover one repository.
- **Guard rails in code, not only in the prompt:** the agent has no shell or network access, so it never runs your
  code; CI runs on the pull request. It can't write outside the repository or to protected paths (CI, build files,
  dependency manifests, lockfiles, scripts, infrastructure and `.env` files by default). Telemetry can hold text
  anyone could send (error messages, URLs, request data), so it treats it as untrusted data.
- **Bounded:** each run stops after 50 model turns, 4 million tokens or 13.5 minutes, whichever comes first. Every
  run shows its token count and estimated cost.

Set it up on the **GitHub Agent** page in the sidebar: create the app (admins), install it on the repository, then pick
the repository and turn it on (owners). Your AWS account needs
[Bedrock model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html) for the model.

Owners connect one or more repositories to a project (up to 10, from the GitHub account the app is installed on).
Each error goes to the repository that fixes it: a failed span or error log to the repository listing its service,
a JavaScript error to the one marked for the web app, and anything else to the first repository. **Fix with agent**
shows that repository and lets you pick another of the project's. Each repository has these settings:

| Setting | Default | What it does |
|---|---|---|
| **Repository** | none | One of the repositories the app is installed on |
| **Fixes** | JavaScript errors, for the first repository | Whether it fixes the web app's JavaScript errors (one repository can), and which backend services' spans and logs (OpenTelemetry `service.name`, `*` matches anything) |
| **Base branch** | the repository's default | The branch it reads and opens pull requests against |
| **App folder** | the repository root | For a monorepo: where the code for these errors lives, e.g. `web/` |
| **Instructions** | none | The repository's conventions, e.g. where tests live and how they're written (up to 4000 characters). They can't relax the guard rails |
| **Protected paths** | `.github/**`, `.circleci/**`, `.gitlab-ci.yml`, `.husky/**`, `**/package.json`, lockfiles, `**/Dockerfile`, `**/*.sh`, `**/*.tf`, `**/template.yaml`, `**/.env*`, `**/.npmrc` | Globs the agent can't change |

**Start runs automatically** (per project) is off by default. When it's on, JavaScript error groups with 20 events
and 3 sessions in an hour (you can change both) get a run, once, up to 3 automatic runs a day (at most 50). Runs
people start aren't limited.

**How a run ends.** The agent finishes with one of three outcomes:

- **Fixed:** WGO commits its changes to a new `wgo-fix/…` branch and opens a draft pull request (a regular one where
  the repository has no drafts, such as private repositories on GitHub's free plan). The description has the root
  cause, what changed, the agent's confidence, whether it added a regression test and a link back to the error.
  The error list then shows whether the pull request is open or merged.
- **Needs more info:** for example, the stack is still minified. Upload source maps for the release and try again.
- **Not fixable here:** the cause is outside the repository (a browser extension, a third-party script, the
  backend), or the fix needs a protected path or a decision a person has to make.

You can stop a run while it works. An error group doesn't get a second run while one is going or its pull request
is open, and a cost budget that stops a project's data collection also stops its runs. AI assistants can start
runs too, with the `start_fix_run` [MCP tool](#ai-assistants-mcp).

> A pull request is code that someone else wrote. Review it like any other, and keep reviews and CI required
> before merging. A pull request from a branch in the same repository runs your CI workflows with the
> repository's secrets. Treat the agent's changes like a contributor's: for repositories whose CI holds
> sensitive secrets, require approval before workflows run for the app, or leave automatic runs off.

### Agent workspace: one place for ChatGPT, Claude Code and the GitHub Agent

Discuss an idea with ChatGPT, say "save this in WGO", and later tell Claude Code to pick up where you left off. A
**development session** keeps the idea, a summary, the decisions and why they were made, requirements, open questions
and everything that was done, so nothing has to be explained twice. Any assistant connected over
[MCP](#ai-assistants-mcp) can read it and add to it, and the **Agent workspace** page shows it.

- **Say it in your own words:** "what was I working on yesterday?", "how did Claude get on with that?", "which pull
  requests wait for me?". Assistants find the session without ids or tool names.
- **From idea to pull request:** ask for it, or click **Send to GitHub Agent**, and
  [the GitHub Agent](#github-agent-ai-fixes-for-your-errors-opt-in) implements the session in a draft pull request. Add
  feedback and send it again: it adds a commit to the same one. Saving a session never changes code.
- **Evidence included:** link errors, recordings and analytics from WGO, with the numbers as they were.
- **Private until you share it:** only you and your assistants see a new session. Share it with the project when you're ready.
- **Several assistants at once** never overwrite each other, and the timeline keeps who added what.

- **Scratchpad:** a private place for ideas that belong to no project. Move one to a project when it becomes real work.

[docs/agent-workspace.md](docs/agent-workspace.md) has the setup, example workflows and how it works.

### Site review: an agent that reviews your website (opt-in)

Once an admin turns on **Site reviews** (on the **GitHub Agent** page; they run on the same model), a project's
**Site review** page can review its public website: WGO renders the most visited pages in headless Chrome, runs fixed
checks over them, and an agent reads the pages, looks at screenshots of the top ones and weighs everything against
what visitors actually do. It reports findings you can act on:

| Category | Examples |
|---|---|
| **Language** | Typos, grammar, mixed British and American spelling, inconsistent product names. With the exact current and corrected text |
| **SEO & AI answers** | Missing, duplicate or overlong titles and meta descriptions, missing H1, noindex on pages that get traffic, no sitemap, no `llms.txt`, missing or broken structured data, content AI assistants can't quote |
| **Content** | A copyright year that's behind, outdated statements, placeholder text, prices or limits that contradict each other across pages |
| **Conversion** | From the traffic: pages visitors enter and leave at once, a call to action below where most visitors stop scrolling, rage-clicked and dead-clicked elements, mobile layouts that hide things |
| **Accessibility** | Images without alt text, form fields without labels, a missing page language, vague link text, low contrast in screenshots |
| **Performance** | Pages with poor real-user Web Vitals (from WGO's own data), very heavy pages, large fonts or bundles every page loads |
| **Broken** | Pages visitors still reach that answer 404, broken links and images, failing requests |
| **AI visibility** | With [AI search](#ai-search-what-ai-assistants-answer-about-you-beta-opt-in) set up: what AI assistants answer to the project's questions, the pages they cite and what they get wrong about the brand, next to what visitors from AI assistants do on the site |

- **Google's side, when it's connected:** with Google Search Console connected, the agent sees each page's clicks,
  impressions, CTR and average position over the last 28 days Search Console has, and the queries it shows up for;
  with Google Ads connected, the landing pages of the last 30 days with their cost, clicks and conversions, the ads
  leading there (headlines and descriptions) and the search terms that clicked them. Next to both, what visitors from
  Google Search and from Google Ads did on each page (sessions, bounces, goal conversions). Findings have to cite these
  facts: the query to put in a title, the ad promise a landing page doesn't keep, the paid page visitors leave at once.
  If Google can't be read during a review, the review goes on without it and its steps say why.
- **Your A/B tests, when you have any:** the agent sees each [experiment](sdk/README.md#feature-flags-and-experiments)'s
  pages, variants and exact changes, and its results so far. A decided winner that isn't shipped yet becomes a finding
  to ship it; a winner WGO's script serves to everyone becomes a low finding to build the change into the page itself.
  A variant that makes a guardrail worse (errors, Web Vitals, bounces) is a finding too. The agent leaves elements
  that are still being tested alone, doesn't propose again what lost, and suggests an A/B test instead of a fix when a
  change is a judgement call. Pages are reviewed as they are without WGO's script, which is the control.
- **Start one by hand or on a schedule** (daily, weekly or monthly, at an hour in your time zone). Each finding has a
  severity and the page's pageviews, so the list starts with what matters. The Report tab lists each review's new
  findings on their own. A later review checks earlier findings again: fixed ones are marked resolved, dismissed ones
  are never reported again.
- **A few at a time:** owners can cap the new findings per review (say 5 for a nightly review). The fixed checks get at
  most half, most severe and most viewed first; the agent is asked for the most important ones and can't report more;
  room it leaves goes to the next fixed checks. What's left out turns up in a later review.
- **Hear when it's done:** a trigger of the kind **When a site review finishes** posts to Slack or a webhook with the
  review's counts and its most important new findings (failed reviews too, if you want them).
- **Choose what it looks at:** setup crawls the site (the most visited pages, the sitemap, then links) and keeps the
  result for 3 hours, so you can try path patterns to leave out (`/blog/**`, `/tag/*`, `*?page=*`) and see right away
  which pages they hit. Owners also set how many pages a review reads (25 by default, up to 100), the categories,
  and instructions such as "we write British English".
- **Implement findings your way:** select findings and **Copy for Claude Code** gives your AI coding assistant a
  prompt that reads them over [MCP](#ai-assistants-mcp) (`get_site_review`), makes the changes in your repository
  and marks them done (`update_site_findings`). Or **Fix with GitHub Agent** hands up to 20 findings to
  [the GitHub Agent](#github-agent-ai-fixes-for-your-errors-opt-in), which opens one draft pull request; when it's
  merged, the findings are done.
- **It never counts as traffic:** the crawler blocks WGO's own script, so reviews don't show up in the project's
  numbers. Like the uptime checks and screenshots, it only visits public addresses, and it stays on the site.
- **Bounded:** a review reads at most the pages you allow, stops after 60 model turns, 3 million tokens or 13.5
  minutes, and shows its token count and estimated cost. The page's text is treated as untrusted data.

WGO finds a project's site by itself: the public address with the most pageviews, checked daily. Reviews see the site as a
signed-out visitor does: pages that redirect to a sign-in or show a sign-in form are skipped (and labelled on the
setup tab), so exclude the signed-in part of the site, e.g. `/app/**`.

### AI search: what AI assistants answer about you (beta, opt-in)

The **AI search** page always shows the visits AI assistants send (see [Live web analytics](#live-web-analytics)).
Once an admin turns AI search on, it also asks AI assistants the questions your customers ask and records what they
answer about your brand: whether they name it, cite your site, rank it in a list and recommend it or a competitor.
AI search is in beta: what it measures, how it measures it and what it costs may still change between releases.

- **Admins set up the providers** on the page's **Setup** tab: OpenAI, Anthropic and Gemini, each with your own API
  key, the models projects may use and a monthly budget in dollars or tokens. **Test the key** asks the provider whether it works
  and which models it can use. Keys are kept in AWS Secrets Manager and never shown again. A provider whose budget is used up pauses until the next month or
  until the budget is raised. With the switch off, nothing is sent to AI providers.
- **Owners set up each project** on the same tab: the brand, its other names and domains, a short description,
  up to 20 competitors, the models to ask, a schedule (daily or weekly at an hour in your time zone, or none) and an
  optional monthly cap for the project.
- **Questions** have a topic, a language and a market (the country they're asked from). **Suggest questions** drafts
  some from the site, its Search Console queries and the project's goals; nothing is asked until you add one. Each run
  asks every question once of each model, through the providers' APIs with web search on, and owners can run them by
  hand. Each answer is kept with its text, its sources and the model version that wrote it.
- **Visibility** shows the share of answers that mention the brand (its name, another name or a domain, as a whole
  word), cite the site, or used it as a source, per provider, model, topic, language, market and question, with a trend
  per day on which model updates are marked. **You and your competitors** compares the same rates for each
  competitor, the average place in numbered lists, and each one's share of voice.
- **Suggested competitors** (on unless turned off in Setup): after each run, the model the agents use reads its answers
  for businesses they name that aren't the brand or a competitor yet. One is suggested only when its name is in the
  answers; WGO counts the answers that name it itself, and keeps its other names and domains only when the answers use
  or cite them. Visibility lists them with that count and a quote; owners add one as a competitor or dismiss it, and
  neither is suggested again. One model call a run, counted towards the project's cap.
- **Why a competitor is cited** (owners start it from a competitor's row on Visibility): WGO fetches and renders the
  five pages of theirs the answers in the shown range cite most, and up to three of your closest pages (yours the
  answers cite for the same questions, else sitemap pages of the same kind or about the same words, else the home
  page), in the site review function. It reads each page itself (schema.org types, stated dates, comparison, list or
  guide page, words with and without JavaScript, tables, numbered lists, question headings, how many of the
  question's words its headings use) and each site's robots.txt and llms.txt. The model the agents use then reads the
  pages next to the questions and lists the likely reasons, whether your pages do the same, and what you could do;
  quotes are kept only when they're on the page word for word. One model call a crawl, counted towards the project's
  cap (at the cap, only WGO's own readings are shown); at most 20 crawls a project a day. The latest crawl of each
  competitor is shown.
- **Reading the answers** (optional): the model the agents use (see [the GitHub Agent](#github-agent-ai-fixes-for-your-errors-opt-in))
  reads each new answer that mentions the brand or a competitor and says whether it recommends each, in what tone,
  and what it may get wrong or leave out compared with the brand description. A reading is kept only with quotes
  found word for word in the answer. Answers that mention nobody aren't sent. The cost counts towards the project's
  cap.
- **Opportunities** are fixed checks that run after each run, with no model and no cost: topics where answers name a
  competitor but rarely the brand, kinds of page competitors get cited for that the site doesn't have, pages that
  convert but no answer cites, AI search crawlers that `robots.txt` keeps out, and pages with next to no text without
  JavaScript. Each one has the numbers and answers it rests on. Site reviews with the **AI visibility** category add
  what their agent finds. A check that no longer finds something resolves it, and a dismissed one isn't reported again.
- **Fix them your way:** **Copy for Claude Code**, or **Fix with GitHub Agent**, which opens one draft pull request
  for up to 20 of them. For these, the agent sees the answers behind each finding and the brand description, and
  follows content rules: no invented facts or placeholders, no reviews, testimonials or ratings, no keyword stuffing,
  no text only AI systems would see, and corrections only from the site or the description.
- **Before and after:** when the pull request is merged, WGO takes the first web release after it as the deployment
  (or the merge itself, when the site sends no releases or none comes within 7 days). It then compares the answers in
  equal windows either side of the deployment, growing to 28 days each. It counts only questions answered in both,
  compares the finding's questions with questions in other topics, and reports model updates and question edits in
  between and the visits from AI assistants either side. After 14 days, with at least 20 answers each side, it says
  **improved**, **worse** or **no clear change** (at 95%). It never says the change caused it. The result is on the
  finding, and a trigger of the kind **AI search change measured** posts it to Slack or a webhook.

Only the questions and the search options (model, approximate location, language) go to the providers, never
visitor data. Answers and the pages they cite are treated as untrusted data wherever an agent reads them.

### Competitor watch: what your competitors change on their sites

The **Competitors** page reads your competitors' websites on a schedule (weekly by default) and keeps what each one says:
positioning, products and features, pricing, offers and terms, claims, integrations, customers and news, each with a
quote from the page it's on. The first check describes every competitor; after that, each report shows only what
changed (items added, changed and removed, prices that changed, pages new in their sitemap), what it means for you, and a
digest with a few moves you could make. **Where you stand** lists what competitors offer that your site doesn't.

- **Who to watch**: AI search's competitors with a website are watched without asking. Add others by name and website,
  or have the agents' model suggest some from your site, your company context and AI search's answers (WGO only shows
  ones whose site loads). Up to 10 per project.
- **Cost**: it runs on the agents' model (the same key the GitHub Agent and AI search use). Pages whose text didn't change
  aren't sent to the model, and only the changed lines of the ones that did, so a check where nothing changed costs
  nothing. Set a monthly cap in the page's settings; at the cap, checks still find changed prices and new pages.
- **Polite crawling**: up to 25 pages per competitor (12 by default), the same pages each time, paths robots.txt
  disallows for every crawler are skipped, and legal, account and cart pages are never read.
- It needs Site reviews or AI search turned on by an admin. A `competitor_watch` trigger sends each report to Slack or a
  webhook.

### Teams and access control

Accounts use Cognito with email sign-up. Projects have owners and members, and you can invite people by email.
You can limit sign-ups to your company's email domains, or turn off self sign-up completely.

With more than one project, **All projects** shows them side by side: each card has the site's homepage (a
screenshot taken once a day), its main numbers and a chart. An owner can delete a project from its Settings page,
which removes its data, settings and members for good.

## Deploy it yourself

### Prerequisites

| | |
|---|---|
| **AWS account** | With permission to create IAM roles, Lambda, API Gateway, Aurora DSQL, DynamoDB, Cognito, S3 and CloudFront (and Route 53 / ACM if you use a custom domain). An administrator role is the simplest. |
| **A supported region** | Any region where [Aurora DSQL is available](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/what-is-aurora-dsql.html#region-availability). |
| **AWS CLI v2** | [Installed](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) and configured with credentials for the account (`aws sts get-caller-identity` should work). |
| **AWS SAM CLI** | 1.173.0 or newer (for the `nodejs26.x` runtime), [installed](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html). Docker is not needed: functions are bundled with esbuild. |
| **Node.js 22+** | With npm. |
| **bash** | Linux, macOS or WSL. |

Optional:

| | |
|---|---|
| **A domain** | To serve WGO on e.g. `wgo.example.com`. Fully automatic if the domain's hosted zone is in Route 53 in the same account. |
| **JDK 17+ and the Android SDK (platform 35)** | Only to build the Android widget app. Without them, the deploy skips that step. See [android/README.md](android/README.md). |

### Quick start

```bash
git clone <this repo> wgo && cd wgo
npm run setup
```

`npm run setup` is a wizard for your first deploy. You don't need `npm install` first. It asks for:

- your AWS profile and region (it checks that Aurora DSQL is available there)
- your domain: it finds the Route 53 zone, or a matching certificate if your DNS is elsewhere
- which email domains can sign in, with a live check of test addresses
- which features to turn on

It saves your answers to `deploy.env` and can start the deploy for you. Run it again whenever you want to change a
setting. Your current settings are the defaults, and keys it doesn't ask about are kept.

To skip the wizard, copy `deploy.env.example` to `deploy.env`, edit it, and run `./scripts/deploy.sh` (or
`npm run deploy`).

The deploy:
1. Creates a DNS-validated certificate in us-east-1, if you set a custom domain in Route 53.
2. Installs, type-checks and unit-tests the backend, then builds and deploys it with SAM. A migration runs the
   database schema as part of the deploy.
3. Builds the browser SDK, the Android app (if the toolchain is installed) and the dashboard.
4. Uploads them to the stack's S3 bucket, invalidates CloudFront, and prints your URLs:

```
✔ WGO deployed
  Dashboard  https://wgo.example.com
  Sign up    https://wgo.example.com/#/signup      (create your account here)
  API        https://….execute-api.eu-west-1.amazonaws.com
  Live       wss://….execute-api.eu-west-1.amazonaws.com/live
  SDK        https://wgo.example.com/sdk/v1/wgo.js
  Ingest     https://wgo.example.com      (SDK data-endpoint)
  OTLP       https://wgo.example.com/v1/{traces,logs,metrics}   (header x-wgo-key)
  MCP        https://wgo.example.com/mcp      (claude mcp add --transport http wgo https://wgo.example.com/mcp)
```

The first deploy takes several minutes, mostly for CloudFront. Without a custom domain, WGO is served on its
`*.cloudfront.net` address.

### First steps

1. Open `https://wgo.example.com/#/signup` and create your account. Cognito emails you a verification code.
   The dashboard's front page is the sign-in screen; it links to sign-up while self sign-up is on
   (`ALLOW_SELF_SIGNUP`, the default).
2. Create a project.
3. Copy the install snippet from the onboarding screen (or later from **Settings → Install**) into your web
   app, and/or set the [OpenTelemetry variables](#backends-opentelemetry) on your services.
4. Watch the data arrive. To try it without your own app, serve [examples/demo.html](examples/demo.html)
   locally and open it with
   `?key=wk_…&endpoint=https://wgo.example.com&sdk=https://wgo.example.com/sdk/v1/wgo.js&auto=1`
   (`auto=1` makes it click through the shop by itself).

### Configuration

`npm run setup` writes most of these for you. You can also set them as environment variables or in `deploy.env`
(gitignored). They map to stack parameters, so you can
change them later by re-running the deploy.

| Variable | Default | |
|---|---|---|
| `STACK_NAME` | `wgo` | CloudFormation stack name |
| `AWS_REGION` | CLI default | Region of the stack |
| `AWS_PROFILE` | CLI default | AWS CLI profile to deploy with |
| `CUSTOM_DOMAIN` | none | Serve dashboard, SDK and ingest on your own domain, e.g. `wgo.example.com` |
| `HOSTED_ZONE_ID` | auto-detected | Route 53 zone of `CUSTOM_DOMAIN`; found automatically if it's in the same account |
| `CERTIFICATE_ARN` | created for you | ACM certificate in **us-east-1**; only needed when your DNS is not in Route 53 |
| `ALLOWED_EMAIL_DOMAINS` | anyone | Comma-separated, e.g. `example.com,*.example.org`; only these emails can sign up and use the dashboard |
| `ALLOW_SELF_SIGNUP` | `true` | `false` = only users you create in Cognito can sign in |
| `GOOGLE_SIGNIN_CLIENT_ID` | none | Adds "Continue with Google" to the sign-in page; see [Google sign-in](#google-sign-in). Needs `CUSTOM_DOMAIN` |
| `SIGN_IN_DOMAIN` | none | Your own domain for Google sign-in, e.g. `auth.example.com`, so Google's consent screen shows it; see [Google sign-in](#google-sign-in) |
| `ADMIN_EMAILS` | owners of the first project | Comma-separated emails that can see the Costs page and manage budgets (which can stop every project collecting data) |
| `DELETION_PROTECTION` | `false` | DSQL cluster deletion protection; turn on for production |
| `MAX_RETENTION_DAYS` | `400` | Longest raw-data retention a project owner can choose (the default is 90 days); see [Cost awareness](#cost-awareness) |
| `WRITE_BUFFER_SECONDS` | `30` | How long incoming events, logs, spans and metrics are collected before they are written as one Parquet file (1–300). Shorter means fresher charts, longer means fewer files. The Live page and triggers don't wait for it |
| `LOG_RETENTION_DAYS` | `30` | How long CloudWatch keeps the Lambda functions' logs (a CloudWatch retention value: 1, 3, 5, 7, 14, 30, 60, 90, …). `0` leaves the log groups' retention as it is |
| `CLUSTER_METRICS_PROJECT_ID` | none | Project that receives hourly Aurora DSQL storage and DPU numbers, as metrics and as a `wgo.cluster` event you can create triggers on |
| `BUILD_ANDROID` | `false` | `true` = rebuild the Android app (needs JDK 17 and the Android SDK) instead of deploying the prebuilt APK from the repo |
| `UPDATE_CHECK` | `true` | The dashboard checks GitHub every few hours and shows a dismissable note with the update command when `main` has commits newer than your install. The request goes from the signed-in user's browser to `api.github.com`; `false` turns it off |
| `PARAMS` | none | Extra raw `sam deploy --parameter-overrides` |

MCP, the GitHub Agent, AI search and one Slack app for every project aren't deploy settings: admins turn them on (MCP:
off) in the dashboard, on the AI assistants (MCP), GitHub Agent, AI search (**Setup** tab) and Triggers pages. The stack name must be at most 42 characters
(the GitHub Agent's function is named after it).

**Custom domain.** With `CUSTOM_DOMAIN=wgo.example.com`:
- **DNS in Route 53, same account:** the script creates and DNS-validates a certificate in us-east-1 (a
  separate `<stack>-certificate` stack) and the main stack creates the `A`/`AAAA` records. Nothing else to do.
  The first run waits a few minutes for validation.
- **DNS elsewhere:** request an ACM certificate for the domain in **us-east-1** yourself, set
  `CERTIFICATE_ARN`, deploy, then point a `CNAME` at the `CloudFrontDomain` stack output.

**Restricting who can sign in.** With `ALLOWED_EMAIL_DOMAINS=example.com`, a Cognito pre-sign-up trigger
rejects other domains, and the API, WebSocket and invites enforce it too. That also covers accounts created
before the allowlist was set. `*.example.com` matches subdomains. With `ALLOW_SELF_SIGNUP=false`, create users
yourself:

```bash
aws cognito-idp admin-create-user --user-pool-id <UserPoolId output> --username alice@example.com \
  --user-attributes Name=email,Value=alice@example.com Name=email_verified,Value=true
```

<a id="google-sign-in"></a>**Google sign-in.** "Continue with Google" on the sign-in and sign-up pages, next to email and
password. It needs `CUSTOM_DOMAIN`, because Google sends users back to the dashboard there.
1. In Google Cloud (APIs & Services), set up the OAuth consent screen with the scopes `openid`, `email` and
   `profile`. Then create an OAuth client ID of type **Web application**:
   - **Authorized JavaScript origins:** the `SignInDomainUrl` stack output, e.g.
     `https://wgo-1a2b3c4d.auth.eu-west-1.amazoncognito.com`, or `https://auth.example.com` with `SIGN_IN_DOMAIN`.
   - **Authorized redirect URIs:** the same address followed by `/oauth2/idpresponse`.
2. Store the client secret in the stack's region:
   ```bash
   aws secretsmanager create-secret --name <stack name>/google-sign-in --secret-string '<client secret>'
   ```
3. Set `GOOGLE_SIGNIN_CLIENT_ID=<client ID>` and deploy.

Google's consent screen names the domain the sign-in goes through: without more setup, that's
`wgo-….auth.<region>.amazoncognito.com`. To show your own, set `SIGN_IN_DOMAIN`, e.g. `auth.example.com`:
- Its zone, certificate and DNS records are set up like `CUSTOM_DOMAIN`'s, including `DNS_PROFILE`.
- Its parent domain (`example.com`) must have an A record, which Cognito requires.
- Add `https://auth.example.com/oauth2/idpresponse` to the OAuth client's redirect URIs before you deploy.
- To show your app's name and logo instead of a domain, Google also needs to verify your brand (Google Auth Platform,
  Branding), which needs a domain you own.

Someone who signs in with Google has the same WGO account as someone who signs in with a password at the same email
address, because WGO identifies users by email. Accounts whose email Google hasn't verified are turned away.
`ALLOWED_EMAIL_DOMAINS` applies to Google sign-in too. CloudFormation reads the secret only when it updates the identity provider.
After you rotate only the secret, also paste it into the Google provider in the Cognito console.

Cognito emails them a temporary password. Users created this way still need an allowed domain to use the
dashboard.

**Email delivery.** Cognito sends verification and invitation emails with its built-in sender, which has a low
daily quota. For a larger team, configure the user pool to send through Amazon SES.

### Updating

Pull the latest code and run `./scripts/deploy.sh` again. Schema migrations run automatically.

To ship only dashboard or SDK changes to an existing stack (no SAM, about 30 s):

```bash
./scripts/deploy.sh --frontend-only
```

### Cost awareness

> **You're responsible for your AWS bill.** WGO runs in your own AWS account. Its cost figures, budgets and caps are
> estimates provided as they are, without any warranty, and the authors of WGO accept no responsibility or liability
> for any AWS charges. Set up [AWS Budgets](https://console.aws.amazon.com/billing/home#/budgets) for alerts on your
> whole account.

The dashboard's **Costs** page shows what the install costs (from Cost Explorer, once the
`aws:cloudformation:stack-name` cost allocation tag is activated). **Budgets** there alert at a monthly limit for the
whole install or a single project, and can stop WGO collecting data when the limit is reached. Both are for admins
only: the emails in `ADMIN_EMAILS`, or, when that's empty, the owners of the first project created.

Everything is billed per request and per GB, so an idle install costs close to nothing and the bill follows
your traffic. Raw telemetry is stored as compressed Parquet files in S3 and queried by DuckDB inside the API
Lambda; Aurora DSQL only holds projects, settings, error stacks and the hourly aggregates. You pay for S3
(storage and requests), Lambda, SQS, API Gateway, CloudFront, Cognito and a little DSQL. Cognito runs on the
Essentials tier, which MCP sign-in requires; check [Cognito pricing](https://aws.amazon.com/cognito/pricing/)
for its monthly active user allowance.

The [GitHub Agent](#github-agent-ai-fixes-for-your-errors-opt-in), if you deploy it, adds Amazon Bedrock token charges for each
run (or Claude API charges on your Anthropic account, if admins switch it to their own key; WGO's budgets don't see
those). A typical run reads a few files and costs well under a dollar; the hard limit is 4 million tokens. Every run
shows its estimate, which uses list prices. Runs per project are capped per day, and a budget that stops
collecting data also stops the agent.

[AI search](#ai-search-what-ai-assistants-answer-about-you-beta-opt-in) (in beta), if admins turn it on, is billed by the AI providers
on your own keys: each run asks every question once of each model a project picks, with web search, which the
providers charge for on top of tokens. Each provider has a monthly budget, in dollars or tokens, and projects can
have a monthly cap of their own; WGO stops asking when either is used up. Its figures are estimates from the
providers' prices (admins enter prices for models WGO doesn't know), so check the providers' own usage pages too.

As traffic grows, cost comes from four places:

1. **Stored data.** Raw events, logs, spans and metric points are kept for each project's **retention**
   (Settings → Data retention, 90 days by default), then deleted a whole day at a time. They are stored as
   ZSTD-compressed Parquet, usually a tenth of the raw size or less, at S3 Standard prices.
   `MAX_RETENTION_DAYS` caps what project owners can choose, which matters when anyone can sign up and create
   projects on your stack.
2. **Ingest.** Events and OTLP requests are queued in SQS and written as one Parquet file per project and day
   every `WRITE_BUFFER_SECONDS`, so the cost is a few Lambda invocations and S3 PUTs per minute rather than
   one write per row. The maintenance job merges each day's small files. OpenTelemetry logs and spans are
   usually the largest share of the data: filter or sample them in your collector before they reach WGO. For
   high-traffic sites, the browser SDK's `sampleRate` keeps a fraction of sessions. Error stack traces are
   stored once per error group, not on every error event.
3. **Dashboard queries.** A query reads the Parquet files of the days in the selected range (only the columns
   it needs), so its cost and time grow with traffic times the range length.
   - The Overview's KPIs, events chart, top pages and breakdowns read **hourly aggregates** for ranges of 3
     days or more (and for anything older than the retention), as long as no filters are set. Their cost
     depends on the number of hours, not on traffic. Sessions and users there are estimates (about ±2%).
   - Filters, and the Clicks, Errors, Network, Events, map, Web Vitals, Logs, Traces and Metrics views, read
     raw rows.
   - Auto-refresh re-runs the visible queries: every 15 s for the last 15 min or hour, every minute for 24 h,
     every 5 min for 7 days, every 15 min for 30 days. The comparison numbers (the ▲/▼ deltas) refresh on a
     slower clock. A tab left open on a long, filtered range with auto-refresh on is the most expensive
     way to use WGO.
4. **Background work.** A maintenance Lambda runs every 15 minutes. It merges small Parquet files, builds the
   hourly aggregates (reading each hour of events a few times), deletes expired days once a day, and stops
   after 12 minutes, continuing on its next run. On first deploy it builds aggregates for the data you already
   have, up to 92 days back. Upgrading from a version that kept raw data in DSQL, it first moves those rows
   into Parquet, a chunk at a time, and then deletes them from DSQL.

**Watch the bill.** Set `CLUSTER_METRICS_PROJECT_ID` to a project's id (from its Settings page). Every hour
that project receives the cluster's storage size and DPU usage as the metrics `wgo.dsql.storage_bytes` and
`wgo.dsql.dpu`, to chart on the Metrics page or the Android widget. It also receives a custom event
`wgo.cluster` with `storageGb`, `dpuLastHour` and `dpuLast24h` in its props. A trigger such as
`name = wgo.cluster` and `props.storageGb > 5` posts to Slack or a webhook when the cluster grows past
5 GB. For a hard monthly limit, also set up an [AWS Budget](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html).

### Removing WGO

```bash
aws s3 rm "s3://$(aws cloudformation describe-stacks --stack-name wgo \
  --query "Stacks[0].Outputs[?OutputKey=='WebBucketName'].OutputValue" --output text)" --recursive
sam delete --stack-name wgo
sam delete --stack-name wgo-certificate --region us-east-1   # only if a certificate was created
```

If `DELETION_PROTECTION` is on, redeploy with it set to `false` first. **Deleting the stack deletes all
collected data.**

## Instrumenting your apps

### Web apps

Paste the snippet from the dashboard. Every click, pageview, JS error, failed request and Web Vital is
captured automatically:

```html
<script src="https://wgo.example.com/sdk/v1/wgo.js" data-write-key="wk_…" data-endpoint="https://wgo.example.com" async></script>
```

`data-track="signup-cta"` gives a click a friendly name for the dashboard and live watches.
`data-wgo-ignore` and `data-wgo-mask` exclude elements or their text. `WGO.track('event', props)` sends
custom events, and `WGO.status()` in the browser console shows what the SDK is doing. See
[sdk/README.md](sdk/README.md) for options, npm usage, frameworks and tag managers.

### Flutter apps

The [Flutter SDK](flutter/README.md) sends screen views, taps, errors and failed requests from iOS, Android and
desktop apps to the same project, with the same write key:

```dart
await Wgo.init(const WgoConfig(writeKey: 'wk_…', endpoint: 'https://wgo.example.com'));
runApp(MaterialApp(navigatorObservers: [WgoNavigatorObserver()], …));
```

### Android apps (Kotlin)

The [Kotlin SDK](kotlin/README.md) sends screen views, taps, crashes and failed requests from native Android
apps, built with Views or Jetpack Compose, to the same project, with the same write key:

```kotlin
Wgo.init(this, WgoConfig(writeKey = "wk_…", endpoint = "https://wgo.example.com"))  // in Application.onCreate
```

### React Native apps

The [React Native SDK](react-native/README.md) sends screen views, taps, errors and failed requests from iOS and
Android apps, Expo included, to the same project, with the same write key:

```tsx
Wgo.init({ writeKey: 'wk_…', endpoint: 'https://wgo.example.com', storage: AsyncStorage })
export default () => <WgoProvider>{/* your app */}</WgoProvider>
```

### Backends (OpenTelemetry)

Point any OTLP/HTTP exporter at your WGO with the project's write key:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://wgo.example.com
OTEL_EXPORTER_OTLP_HEADERS=x-wgo-key=wk_…
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf   # or http/json
```

Traces, logs and metrics (gauge, sum, histogram, exponential histogram, summary) are accepted as protobuf or
JSON, optionally gzip-compressed. gRPC is not supported, so use the HTTP exporters. CloudFront doesn't
forward `Authorization`, so use the `x-wgo-key` header.

Requests are queued and answered right away, so exporters never wait for a Lambda cold start or for the
database; data shows up a second or two later. Because the write key is checked when a request is stored, a
wrong key doesn't produce an error response: the data is dropped and the OTLP function logs why. A request
can be up to about 750 KB as sent (gzip counts), the size of an SQS message after base64.
The dashboard has a setup guide for Node.js and Python, on servers and AWS Lambda.

### Other systems (CRM, ERP…)

The **Datasets** page has the project's import key (owners only) and the webhook URL. The key can only add and
delete records; send it as `x-wgo-import-key`, `Authorization: Bearer`, or `?token=` for systems that can only set
a URL.

```bash
curl -X POST 'https://wgo.example.com/import/v1/crm_deals?key=deal_id' \
  -H 'x-wgo-import-key: ik_…' -H 'content-type: application/json' \
  -d '[{"deal_id": 1042, "stage": "won", "amount": "12500.00", "company": {"name": "Acme"}, "closed_at": "2026-12-14T10:20:00Z"}]'
```

A request holds up to 10,000 records and 5 MB (gzip is fine). The answer says how many records were stored,
which were rejected and why, and which columns are new. A project has up to 50 datasets of up to 400 columns.

### LLM apps

Convex, with the [`wgo-ai`](ai/README.md) package (works the same for the AI SDK 7 on Node, Vercel or edge, without `wgoConvex`):

```ts
import { registerTelemetry } from 'ai'
import { wgoConvex } from 'wgo-ai/convex'

export const wgo = wgoConvex({ writeKey: process.env.WGO_WRITE_KEY, endpoint: process.env.WGO_ENDPOINT, register: registerTelemetry })
export const tracedAction = wgo.action(action) // define your actions with it; call generateText with telemetry: { functionId: 'chat' }
```

Strands Agents, with its own OpenTelemetry exporter:

```bash
pip install 'strands-agents[otel]'
OTEL_EXPORTER_OTLP_ENDPOINT=https://wgo.example.com
OTEL_EXPORTER_OTLP_HEADERS=x-wgo-key=wk_…
OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental
```

then `StrandsTelemetry().setup_otlp_exporter()` and `Agent(trace_attributes={"user.id": …, "session.id": …})`. On AWS
Lambda call `telemetry.tracer_provider.force_flush()` before the handler returns. The dashboard guide covers
Convex, the AI SDK 6 and 7, Strands (Python, TypeScript, Lambda), users, cost, privacy and alerts.

## Cookies and privacy

**WGO sets no cookies**, neither on your visitors nor in the dashboard. The CloudFront distribution doesn't
forward cookies to the backend either, so cookies your own site sets on the same domain never reach WGO.

**What the SDK stores in the browser.** The browser SDK uses your site's `localStorage`:

| Key | Contents | Kept until |
|---|---|---|
| `wgo:aid` | A random anonymous visitor id (UUID), so returning visitors are counted once | The visitor clears site data |
| `wgo:sid` | Session id, time of last activity, and whether this session is sampled | Replaced after 30 minutes of inactivity (`sessionTimeout`) |
| `wgo:uid` | The user id you pass to `WGO.identify()`, or the one `autoIdentify` read from your app's JWT | `WGO.reset()` or the visitor clears site data. Only set if you identify users |
| `wgo:um` | `1` when the user id came from `identify()`, so a JWT doesn't replace it | Same as `wgo:uid` |
| `wgo:q:<writeKey>` | Events that haven't been sent yet, e.g. while offline | They are delivered. Turn off with `persist: false` |
| `wgo:rec:<session id>` (`sessionStorage`) | `1` when this session is being recorded, so later pages keep recording | The tab is closed. Only set if the project records sessions |

**Storing nothing: cookieless mode.** Add `data-cookieless` to the script tag (or `cookieless: true` with npm)
and the SDK keeps everything above in memory, so it writes nothing to `localStorage`, `sessionStorage` or
cookies. The trade-offs:
- Every page load starts with new ids in the browser. The backend joins the page loads of one visit again: a page reached by a link from a page of the same visit, within 30 minutes, gets that visit's visitor and session ids. It tells browsers apart by a fingerprint of what every batch carries anyway (user agent, language, screen size, time zone and the visitor's city), hashed with a random salt that changes daily and is deleted after two days; no IP address is used. A visit that starts any other way (a search result, a bookmark, a new tab) counts as a new visitor, so visitor counts still run higher than with stored ids, and two identical browsers in one city on the same pages can now and then be taken for one.
- Events that couldn't be sent before the page closed (e.g. offline) are lost.
- Logged-in users must be identified again on every page load: call `WGO.identify()` each time, or use
  `data-auto-identify`.

**What is collected.** With each event: the anonymous id, the session id, the page URL and referrer (query
strings stripped unless `captureQueryParams` is on), browser, OS and device type (parsed from the user agent,
which itself is not stored), language, screen size and time zone, and a city-level location from CloudFront.
IP addresses are never stored. For clicks, the SDK records the element's selector and a short label, such as
its text, `aria-label` or the label of a form field. It never records what someone typed into a field, and it
records no label for fields that look like passwords, secrets, tokens, CVV or social security numbers. Mark
anything else private with `data-wgo-mask` or `data-wgo-ignore`.

**Session recordings.** Only when a project owner turns them on (they're off by default). For a recorded session the
SDK also sends snapshots of the page's HTML (without scripts) and where the pointer moved, clicked and scrolled.
Form fields are recorded as one `•` per typed character, never their contents. `data-wgo-mask` turns an element's
text into asterisks, `data-wgo-block` hides it completely, and the "mask all text" setting does this for the whole page.
Recordings are kept for 30 days at most. A site can opt out with `data-record="false"` on the script tag.

**User ids.** Events only carry a user id if you identify users: with `WGO.identify()`, or with
`data-auto-identify`, which reads the email or username from a JWT your app keeps in the browser or sends in an
`Authorization` header (see the [SDK README](sdk/README.md#identifying-users)). Both are off until you use
them. An email address is personal data, so cover it in your privacy notice. Once a browser is identified, its
earlier anonymous events are attributed to that user too. Call `WGO.reset()` on logout.

**Consent.** Under EU and UK rules (the ePrivacy Directive and PECR), storing an identifier in `localStorage`
is treated the same as setting a cookie. "No cookies" therefore doesn't mean you can skip consent. Whether
you need consent depends on where you operate and how you use the data, so check with whoever handles
privacy for your site. If you need consent first:
- Load the SDK only after the visitor agrees. With the script tag, inject the tag from your consent
  callback. With npm, call `init()` from it.
- To honour a withdrawal, stop the SDK and remove what it stored:
  ```js
  WGO.shutdown()
  Object.keys(localStorage).filter((k) => k.startsWith('wgo:')).forEach((k) => localStorage.removeItem(k))
  ```
- `data-respect-do-not-track` (or `respectDoNotTrack: true`) turns the SDK off for browsers that send Do Not
  Track.
- [Cookieless mode](#cookies-and-privacy) stores nothing on the device. That removes the storage these rules
  are about, but whether it is enough for your site is still a question for whoever handles privacy.
  `data-auto-identify` reads your app's tokens from storage and cookies, so leave it off if the point is not
  to touch the device at all.

**The dashboard** keeps your sign-in tokens in `sessionStorage`, or in `localStorage` if you tick "Keep me
signed in", plus a few display preferences in `localStorage`. "Continue with Google" goes through Cognito's
managed login, which sets its own session cookies on the Cognito domain.

## AI assistants (MCP)

WGO is a remote [MCP](https://modelcontextprotocol.io) server:

```bash
claude mcp add --transport http wgo https://wgo.example.com/mcp
```

It's on unless an admin turned it off with the switch on the dashboard's **AI assistants (MCP)** page. There is no
key to copy. The client registers itself and opens a browser. WGO shows which assistant it is and where the sign-in
goes back to, you approve it, and you sign in with your WGO account. It then sees the projects you're a member of
(in [Workspaces mode](docs/workspaces.md), only in the workspaces you approved it for). The tools are:
- **Setup:** `create_project` creates a project you own and returns its script tag with the new write key filled in, so an assistant can add it to your site's `<head>` in one go. `get_install_snippet` returns the same for an existing project.
- **Source maps:** `upload_sourcemaps` hands out upload URLs for a build's source maps, so stacks show the original code.
- **Product analytics:** `list_projects`, `get_overview`, `top_clicks`, `top_pages`, `goal_conversions`, `goal_funnel`, `get_retention`, `user_flows`, `list_frustration`, `list_errors`, `list_failed_requests`, `explain_change`, `list_releases`, `breakdown`, `get_ai_traffic`, `web_vitals`, `visitor_locations`, `search_events`, `find_recordings`
- **Click aliases:** `list_click_aliases`, and `set_click_alias`, which gives an autocaptured selector a readable name.
- **Goals:** `list_goals`, `create_goal`, `update_goal`, `delete_goal` define conversion goals (event filters, optional funnel steps). Goals count from raw events, so a new one has numbers right away.
- **Triggers (alerts):** `list_triggers` (with the saved destinations a trigger can use: the project's and your own), `preview_trigger`, `create_trigger`, `update_trigger`, `delete_trigger`, and `test_trigger`, which sends a sample notification. `create_destination` and `delete_destination` save and remove webhooks for the project or for yourself. Connecting a Slack channel still happens in the dashboard.
- **Surveys:** `list_surveys`, `create_survey`, `update_survey` (also starts and pauses one), `delete_survey`, and `survey_results`.
- **Feature flags and experiments:** `list_flags`, `create_flag`, `update_flag`, `delete_flag` and `flag_usage`; `list_experiments`, `create_experiment`, `update_experiment`, `delete_experiment`, `experiment_results` and `ship_experiment` (ends a test and shows one variant to everyone). `flag_editor_link` gives you a link that opens your site in the visual editor.
- **Dashboards and queries:** `query_measures` returns any number (events, Web Vitals, goals, spans, logs, metrics, uptime checks, Lighthouse scores) as a total, over time or split by a field; `list_measure_names` lists the names to use. `list_dashboards`, `get_dashboard`, `create_dashboard`, `update_dashboard`, `add_dashboard_tile` and `delete_dashboard` manage custom dashboards.
- **OpenTelemetry:** `get_topology` (the architecture map: visitors → website → services → databases, queues and external APIs, each edge with the clicks and pages that caused its traffic), `list_services`, `list_traces`, `get_trace`, `search_logs`, `list_metrics`, `get_metric_series`
- **LLM apps:** `get_llm_usage` (spend, calls, tokens, errors and latency, grouped by model, provider, function, user, the page or click that started the call, or service) and `list_llm_calls` (single calls with their cost, tokens, latency and origin in the browser; `get_trace` opens one call's conversation)
- **Uptime and Lighthouse:** `list_uptime_checks`; `get_lighthouse` (scores, lab metrics and a 30-day trend per page; for one page its failing audits and run history), `run_lighthouse` (audit pages again now), and `pin_lighthouse_url` (add a page to audit; owners only).
- **[Agent workspace](docs/agent-workspace.md):** `create_development_session`, `list_development_sessions`, `get_development_session`, `get_development_session_updates` and `update_development_session` save, find, continue and add to development sessions shared between assistants. `dispatch_development_session` has the GitHub Agent implement one in a draft pull request; the others never change code.
- **GitHub Agent** (when the install has [the GitHub Agent](#github-agent-ai-fixes-for-your-errors-opt-in)): `list_fix_runs` shows each run's status, pull request and root cause. `start_fix_run` starts one on an error group, a failed span, an error log, site review findings, a page's failing Lighthouse audits or a reason a competitor's pages are cited, for projects whose owners turned the agent on.
- **Site review** (when the install has [Site reviews](#site-review-an-agent-that-reviews-your-website-opt-in)): `list_site_reviews`, `get_site_review` (findings with the page, evidence, suggestion and exact before/after text), `start_site_review`, and `update_site_findings` to mark findings done or dismissed once you've made the changes.
- **AI search** (when an admin turned on [AI search](#ai-search-what-ai-assistants-answer-about-you-beta-opt-in)): `get_ai_visibility` (mention, citation and source rates per provider, model, topic and question, with competitors and the businesses answers name that aren't competitors yet; with a `findingId`, the before/after measurement of a finding's deployed change), `list_ai_prompts`, `list_ai_responses` (answers with their sources and what WGO found in them), `get_ai_citations` (the most cited domains and pages), and `start_ai_visibility_check`, which asks the project's questions now (owners only; it costs API credits). `list_competitor_crawls` says why a competitor's pages get cited and whether the brand's pages do the same, `start_competitor_crawl` finds out for one competitor (owners only; it costs model tokens), and `decide_competitor_suggestion` adds or dismisses a business the answers name (owners only). Visits from AI assistants are `get_ai_traffic`, under product analytics.
- **Competitor watch**: `get_competitor_watch` (the watched competitors, the latest report with what each changed and the digest, or one competitor's ledger and history, with where the brand stands on its topics), `check_competitors`, which checks them all now (owners only; it costs model tokens), and the topics the brand is compared on: `set_competitor_topics` and `compare_competitors` (owners only; comparing costs model tokens).
- **Google** (when a project owner connected them in the dashboard): `search_console` puts Google's clicks, impressions and position next to what those visitors did; `google_ads_campaigns` gives each campaign's spend, conversions and verdict; `start_google_ads_plan` and `get_google_ads_plan` propose budget changes, which owners apply in the dashboard.
- **Personal data** (owners only): `erase_user` deletes or de-identifies one person's data, and `list_erasure_requests` shows how those requests went.

The tools that change anything only do what the caller could also do in the dashboard: any member creates projects, names click targets, defines goals, surveys, feature flags, experiments, triggers, alert destinations and dashboards, uploads source maps, marks site findings, adds to development sessions, starts GitHub Agent runs, site reviews, Google Ads plans and Lighthouse runs. Only owners start AI search checks and competitor crawls, add suggested competitors, pin Lighthouse URLs and erase a person's data. `erase_user` is the only tool that changes recorded data. Tools that cost model tokens or API credits say so, and assistants are told to start them only when asked.

Use the dashboard's host (the `McpUrl` stack output). The raw API Gateway URL has no OAuth resource of its own.

**How auth works.** WGO is the OAuth 2.1 authorization server for assistants. Cognito only signs people in to the dashboard, where they approve an assistant.
- **Discovery.** `/mcp` answers unauthenticated calls with a `401` pointing at `/.well-known/oauth-protected-resource/mcp` (RFC 9728). That document names the authorization server, and `/.well-known/oauth-authorization-server` describes its endpoints.
- **Registration.** The client registers at `/mcp/register` (RFC 7591). WGO checks the redirect URIs: `https`, `http` only on localhost, or an app's own scheme. It allows 20 registrations per IP address and 300 in total per hour. Clients are public: they use PKCE and have no secret.
- **Consent.** The authorization endpoint is `/mcp/authorize`, which opens the dashboard's consent page (after signing in to WGO, if you aren't yet). It names the client and the host the sign-in goes back to, and says that it acts as you. In Workspaces mode you also pick the workspaces it may use. Once you approve it, the browser goes back to the client with an authorization code. If you approved a web assistant before, the page continues straight away. Apps on your computer ask every time they sign in, because any program there could pass itself off as one you approved.
- **Tokens.** The client exchanges the code at `/mcp/token`. A code works once, within a minute, and only for its client, redirect URI and PKCE challenge. Access tokens last an hour. Refresh tokens last 30 days from their last use and are replaced on every use. A replaced one still works for a minute, for parallel sessions. After that, using it again ends the whole connection. WGO stores only SHA-256 hashes of codes and tokens. `/mcp/revoke` gives tokens up (RFC 7009).
- **Every request.** The token must be bound to the MCP URL (RFC 8707), and its user must have approved its client. The user is looked up in Cognito, so a disabled or deleted account stops working within five minutes. The email allowlist applies here too. Otherwise `/mcp` answers `401`, and the client signs in again through the consent page.

**Assistants connected before WGO issued the tokens** have tokens from Cognito. Those keep working until they run out, if you approved the assistant. The assistant may then ask you to approve it again. If you never approved it, `/mcp` answers `403`: remove WGO from the assistant and add it again. Signing in again from the assistant doesn't help, because it may still go to Cognito, past the consent page. The stack keeps the Cognito resource server and registration for them.

**Turning it off and disconnecting.**
- **For the whole install:** the switch on the **AI assistants (MCP)** page turns registration off and cuts every assistant off at once.
- **For one workspace** (Workspaces mode): its owners and admins have their own switch, and its plan can leave `mcp` out.
- **For one assistant:** **Connected apps**, on the same page, lists the assistants you approved, and you can disconnect each one there. Workspace owners and admins can also remove anyone's access to their workspace. Revoking takes effect within a minute. When nobody's approval of a client is left, WGO deletes the client.

Every day, registered clients that nobody approved are deleted: after a day, or after two weeks for clients registered before WGO did the registering. Approving an assistant is still a decision people make, so the consent page tells them to approve only an assistant they're connecting themselves, right then. Only the small MCP auth function may change the user pool; the API and the MCP server ask it to.

### Command line (`wgo`)

The [`wgo-analytics-cli`](cli/) npm package is a CLI with one command per MCP tool. It reads the tool list from
`/mcp`, so it always matches the server. It signs in the same way as MCP clients (Cognito, in the browser):

```bash
npm install -g wgo-analytics-cli
wgo login --url https://wgo.example.com
wgo use "My shop"
wgo list-errors --range 24h --fields message,count --format tsv
```

It's meant for AI agents that can run shell commands. They load one short command list instead of every tool's
schema, ask for a command's options only when they use it, and can trim results with `--fields` and
`--format tsv`. It needs MCP enabled on the server. See [cli/README.md](cli/README.md).

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="dashboard/public/docs/architecture-dark.svg">
  <img alt="WGO architecture: web apps and OpenTelemetry services send data through CloudFront to an intake Lambda, which queues it in SQS; Lambdas write Parquet to S3; a maintenance Lambda compacts it and rolls it up into Aurora DSQL; the dashboard, widget, kiosks and MCP clients query it through an HTTP API and Lambdas running DuckDB, and get live events over a WebSocket API; the SDK reads session replay, survey and feature flag config through the same HTTP API; scheduled Lambdas send alerts to Slack, webhooks and email and run uptime checks, Lighthouse audits and screenshots; a queue of AI search questions is asked of ChatGPT, Gemini and Claude; and AI agents on Bedrock fix errors with pull requests on GitHub, review the site, plan Google Ads campaigns, write social posts for Buffer and write executive summaries" src="dashboard/public/docs/architecture-light.svg">
</picture>

The SDK and OTLP intake answer as soon as the data is queued (a small Lambda behind CloudFront, on a function URL,
writes SDK batches and OTLP requests to SQS, so pages and exporters never wait for the database or storage);
Lambdas behind SQS write each batch to S3 as Parquet. Write keys are checked behind the queue: data sent with
a wrong key is accepted, then dropped and logged. Queries run
DuckDB inside the Lambda against only the project's files for the days in range, and long ranges use the
hourly rollups in DSQL. The sections below cover each part.

**Buffering (SDK).** Events queue in memory, mirrored to `localStorage`. A batch goes out when it reaches 50
events or ~48 KB, or when the oldest queued event is 5 s old (a max-latency deadline that new events never
push back). Errors, failed requests and `priorityClicks` pull the deadline in to 1 s. Batches over 1 KB are
gzipped. When the page is hidden, everything is flushed with `sendBeacon`. Failures back off exponentially,
and while offline the SDK waits for `online`. Error storms are coalesced, and rage clicks are collapsed into
one event.

**Raw data (Parquet on S3, DuckDB).** Events, spans, logs and metric points live in the `DataBucket` stack
output as `{table}/project_id={id}/dt={YYYY-MM-DD}/*.parquet`. Writers never append: each batch becomes a new
file, and the maintenance job merges a day's small files into one sorted, ZSTD-compressed file, dropping
duplicate rows (an SDK retry or SQS redelivery) on the way; until then readers drop them. The dashboard API,
widget, kiosk and MCP functions run an in-process DuckDB (a Lambda layer with the `httpfs` extension) and read
only the project's files for the days in range. Spans are sorted by trace, so opening a trace reads one row
group per file. You can point DuckDB, Athena or Spark at the bucket yourself. See
[backend/src/lib/store/](backend/src/lib/store/).

**Imported datasets.** Records sent to `/import/v1/{dataset}` are stored as
`datasets/project_id={id}/dataset={id}/*.parquet`, one file per request, each row the record's key, a version, a
delete marker and the record as JSON. The discovered columns live in DSQL; the SQL editor reads a dataset as a
view that keeps the newest version of each key and extracts the columns from the JSON, so a type that widens
later never rewrites a file. The maintenance job merges small files and drops replaced versions and deletes. See
[backend/src/lib/datasets/](backend/src/lib/datasets/).

**Configuration (Aurora DSQL).** Serverless, scales to zero, PostgreSQL-compatible, so you can query it directly
with `psql` and IAM auth (the `DsqlEndpoint` stack output). It holds projects, members, goals, triggers,
kiosks, saved views, error stacks and the hourly rollups. DSQL constraints shape the code: one DDL per
transaction, `CREATE INDEX ASYNC`, and 3,000 rows or fewer per transaction. See
[backend/src/lib/schema.ts](backend/src/lib/schema.ts).

**Rollups, compaction and retention.** A scheduled maintenance Lambda
([backend/src/handlers/maintenance.ts](backend/src/handlers/maintenance.ts)) runs every 15 minutes:
- **Compaction**: merges the small files of the last three days into files of up to ~48 MB per project and day.
- **Hourly rollups**: for each complete hour, it stores event counts by type, pageviews per path, sessions per
  browser, OS, device, country, city and referrer (counted in the hour they started), and HyperLogLog sketches
  of the hour's session and user ids. Long ranges merge these instead of scanning raw events. A watermark
  marks the last rolled hour; anything after it is read raw, so results are always complete up to now.
  Rollups are kept 400 days.
- **Retention**: once a day, it deletes each project's files of days older than its retention. It never
  deletes events that haven't been rolled up yet.
- **Cluster metrics**: once an hour, if `CLUSTER_METRICS_PROJECT_ID` is set (see
  [Cost awareness](#cost-awareness)).

**Live watches.** The dashboard opens a WebSocket (Cognito ID token + project id), then subscribes with a
list of watches (`{type:'click', name:'signup-cta'}`, selector/text/path substrings…) or the firehose. The
ingest Lambda takes each batch off its queue (no batching window), queues it for storage and, in parallel, matches
it against the project's subscriptions and pushes hits straight to those connections. Click-to-screen latency is
the SDK flush delay plus the queue hop, typically well under a second.

**Visitor location and map.** `/ingest` and `/v1/*` go through the same CloudFront distribution as the
dashboard. CloudFront looks up each viewer's IP at the edge, at no extra cost, and forwards
`CloudFront-Viewer-{Country,City,Latitude,Longitude,…}` headers. Ingest stores country, region, city and
coordinates rounded to 0.1° (~11 km). **The backend never sees or stores IP addresses.** CloudFront adds a
stack-specific secret header, and geo headers without it are ignored, so locations can't be forged by calling
the API directly. The intake rejects requests without it. The accuracy is city-level: mobile networks and VPNs show where traffic leaves the
network. The map uses OpenStreetMap vector tiles from [OpenFreeMap](https://openfreemap.org) (free, no API
key) rendered with MapLibre GL. It clusters places and can show callouts with the latest events per dot. To
use another tile source, set `mapStyleUrl`/`mapStyleUrlLight` in `config.json`.

**Accounts.** Cognito user pool with email sign-up. The dashboard calls Cognito's API directly (no Amplify),
and API Gateway validates the ID token. Projects have owners and members. Inviting an email grants access the
next time someone signs in with it.

**Android widget.** Phones pair with a read-only, revocable device token that only works on `/widget/v1/*`.

**Kiosks.** A kiosk screen is the dashboard opened at `#/kiosk/<token>`. It calls `/kiosk/v1/*` with that token
instead of a Cognito session. The token pins one project and only the read-only analytics routes. The screen polls
`/kiosk/v1/state` for what to show, which members edit through `/api/projects/{pid}/kiosks`.
See [android/README.md](android/README.md).

### Repository layout

| Path | What |
|---|---|
| [sdk/](sdk/) | Browser SDK: autocapture, intelligent buffering, offline persistence. [README](sdk/README.md) |
| [flutter/](flutter/) | Flutter SDK: screen views, taps, errors and failed requests from apps. [README](flutter/README.md) |
| [kotlin/](kotlin/) | Kotlin SDK for Android: screen views, taps (Views and Compose), crashes and failed requests. [README](kotlin/README.md) |
| [react-native/](react-native/) | React Native SDK (npm `wgo-react-native`): screen views, taps, errors and failed requests from iOS and Android apps. [README](react-native/README.md) |
| [backend/](backend/) | AWS SAM app: ingest, OTLP, dashboard API, WebSocket live feed, MCP server, DSQL schema migration |
| [dashboard/](dashboard/) | React dashboard: accounts, projects, install snippets, analytics, live watches, map, traces/logs/metrics |
| [android/](android/) | Android home-screen widget app. [README](android/README.md) |
| [ai/](ai/) | `wgo-ai` npm package: AI SDK 7 and Convex telemetry for LLM observability. [README](ai/README.md) |
| [cli/](cli/) | `wgo` command line (npm `wgo-analytics-cli`): every MCP tool as a command, Cognito sign-in. [README](cli/README.md) |
| [examples/demo.html](examples/demo.html) | Demo shop page that exercises every capture type (`?auto=1` drives itself) |
| [scripts/setup.mjs](scripts/setup.mjs) | `npm run setup`: interactive first-deploy wizard that writes `deploy.env` |
| [scripts/deploy.sh](scripts/deploy.sh) | One-shot deploy of everything |

## Local development

```bash
# Postgres stands in for DSQL locally; raw data goes to Parquet files in backend/.wgo-store (STORE_URL)
docker run -d --rm --name wgo-pg -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:16-alpine

cd sdk && npm i && npm run build && cd ..
cd backend && npm i
DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npm run dev
# → prints a write key and http://localhost:8787/examples/demo.html?key=wk_…

npm run seed -- --key wk_…                   # optional: 24h of realistic SDK + OTel traffic

cd dashboard && npm i
npm run dev:local                             # real dashboard against the local backend
npm run dev:mock                              # …or against an in-browser mock (no backend needed)
```

The local server runs the real Lambda handlers. It skips Cognito: it serves a `config.json` with
`devEmail`, and every API call acts as that user. The same goes for the MCP server at `http://localhost:8787/mcp`
(`claude mcp add --transport http wgo-local http://localhost:8787/mcp`), which needs no sign-in locally. It also
skips the WebSocket fan-out, so the Live page only works when deployed, or under `dev:mock`.

Tests:

```bash
cd sdk && npm test                       # buffering, capture, selectors, transport (happy-dom)
cd backend && npm test                   # normalization, matching, allowlist, OTLP protobuf≡JSON with real OTel serializers
cd backend && npm run test:integration   # full API + ingest + OTLP against Postgres + Parquet in a temp dir (needs the container above)
```

## Known limits

- Imported datasets are kept until their records or the dataset are deleted: the raw-data retention doesn't apply
  to them, and erasing a visitor's personal data doesn't search them. A column named after an SQL keyword (`at`,
  `order`, `group`…) needs double quotes in SQL. A dataset's key can't change after it's created.

- The GitHub Agent works on JavaScript error groups with a stack, failed spans and ERROR or FATAL logs; automatic
  runs cover JavaScript error groups only. A project's repositories must all be visible to its one GitHub App
  installation (one GitHub account or organization). It can't run code or tests, so it relies on the repository's CI. Repositories over 300 MB unpacked are only partly downloaded, and it skips files over 1 MB.

- AI search is in beta. It asks the providers' APIs, with web search on. The ChatGPT, Claude and Gemini apps can answer the same
  question differently: they know the person, remember earlier chats and may use other models. A mention is the
  name as written (a misspelling isn't found), a rank needs a numbered list, and answers vary from run to run, so
  compare over several runs. WGO can't tie a question to the visits it led to: links copied out of an assistant
  arrive as direct traffic, and Google's AI Overviews look like regular search results. Perplexity isn't a
  provider yet.

- The Lambdas connect to DSQL as `admin`. For least privilege, create a custom DB role and
  `AWS IAM GRANT` it to the function roles.
- Deleting a kiosk, or replacing its link, stops its API access within a minute. A live WebSocket the screen already
  has open keeps streaming until it reconnects (API Gateway closes them after 2 hours at most).
- Only the Overview's KPIs, events chart, top pages and breakdowns have rollups. Filtered views and the other
  pages aggregate raw rows, so they only reach back as far as the project's retention, and their cost
  grows with traffic.
- Charts and lists trail live traffic by up to `WRITE_BUFFER_SECONDS` (30 s by default) plus a few seconds of
  file-list caching. The Live page and triggers run at ingest and aren't delayed.
- Raw data is append-only: there is no way to edit or delete single events (for example one user's) short of
  rewriting that day's files. Deleting whole days, through retention, is cheap.
- Duplicate rows are dropped within files not merged yet and within each merge. A retry that arrives after its
  original was merged (rare: retries come within seconds) is counted twice.
- Opening a trace without a time hint (a pasted trace id) searches the last two days first, then every day still
  stored, which is slower.
- Events that arrive more than about an hour after they happened (offline SDK batches) are missing from the
  rollups; raw-backed views still show them.
- In rollup-backed views, top pages add up hourly distinct sessions, so a session spanning several hours
  counts once per hour.
- Cumulative OTLP sums are stored as reported. Chart them with `max`/`avg` rather than `sum`.
- CloudFormation can't configure Cognito dynamic client registration yet, so a custom resource
  (`McpAuth`, [backend/src/handlers/mcpauth.ts](backend/src/handlers/mcpauth.ts)) turns it on with
  `UpdateUserPool`. It runs again whenever the pool's settings change. If you edit `UserPool` in the
  template, bump `PoolConfigVersion` in `McpAuth`.

## Sponsor WGO

WGO is free to self-host and built in my spare time. If it saves you from paying for a hosted analytics or
observability service, or you just like having your data in your own account, please consider sponsoring
its development. Sponsorships pay for the time that goes into new features, fixes and keeping up with AWS.

<a href="https://github.com/sponsors/ljacobsson"><img src="https://img.shields.io/badge/Sponsor-❤-db61a2?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor WGO on GitHub"></a>

Not in a position to sponsor? Starring the repo, reporting bugs and telling others about WGO help too.
See [SPONSORS.md](SPONSORS.md) for what sponsorship pays for and the people who support WGO.

## License

WGO is source available under the [Functional Source License, Version 1.1, MIT Future License](LICENSE)
(FSL-1.1-MIT).

- **You can** use it for free inside your company, change it, self-host it in your own AWS account, use it for
  non-commercial education and research, and run it for clients as a consultant.
- **You can't** offer WGO, or a product built on it, to others as a commercial product or service that competes
  with it, such as hosted analytics or observability for your customers. For that, [contact the maintainer](https://github.com/ljacobsson)
  about a commercial license.
- **Every release becomes MIT** two years after it's published, with no restrictions.

The client libraries your apps include stay under the [MIT License](sdk/LICENSE), so any app can include them
on MIT terms: [sdk](sdk), [react-native](react-native), [kotlin](kotlin), [flutter](flutter),
[ai](ai), [sourcemaps](sourcemaps) and [cli](cli). Each has its own `LICENSE` file.

Versions released before this change stay available under the MIT License.
