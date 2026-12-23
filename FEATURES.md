<div align="center">

# WGO

### See what's going on in your web app and the services behind it

WGO monitors your real users in the browser (clicks, pageviews, errors and Web Vitals) and collects traces, logs
and metrics from your backends over OpenTelemetry. It all lands in one dashboard that updates as it happens.

[Web analytics](#live-web-analytics) · [OpenTelemetry](#opentelemetry-metrics-traces-and-logs) · [LLM apps](#llm-observability) · [Alerts](#know-when-something-breaks-and-why) · [GitHub Agent](#github-agent-let-ai-fix-your-errors-opt-in) · [Site review](#site-review-an-agent-that-reviews-your-website-opt-in) · [AI search (beta)](#ai-search-what-ai-assistants-answer-about-you-beta-opt-in) · [Costs](#see-what-it-costs) · [Android](#a-home-screen-widget-for-android) · [Wall screens](#your-dashboard-on-a-wall-screen) · [MCP](#ask-your-ai-assistant-with-mcp) · [Deploy it yourself](README.md#deploy-it-yourself)

</div>

<br>

![The WGO overview page: pageviews, sessions, users, clicks and errors with sparklines, events over time, Web Vitals and a visitor map](docs/screenshots/overview.jpg)

---

## Live web analytics

Add one script tag and WGO records every click, pageview, JavaScript error, failed API call and Web Vital
from your real users, without any extra code. Events show up within seconds.

- 👀 Watch a button, page or error and see each hit arrive, with an optional toast or browser notification.
- 🏷️ Give a captured click a readable name, like "Pricing: start trial" instead of `div.w-full > button`. Everyone
  in the project sees the name on the Clicks, Events and Live pages, and so does your AI assistant.
- 🎯 Make any event a conversion goal: a signup click, a visit to /thank-you or a custom event. WGO shows the
  share of sessions that convert, how that changed since the previous period, and the trend.
- 🪜 Open a goal to see how people reach it. Add the steps you expect (Pricing → Signup form → goal) to see
  how many sessions get through each one in order and where the rest leave. WGO also ranks what converts clearly
  better or worse than average: entry pages, pages viewed, traffic sources, campaigns, AI assistants, devices, browsers and countries. It
  shows the errors that cost conversions, compared with other visitors to the same page, and the most common
  journeys with their conversion rate.
- 📣 See which campaigns bring visitors: each visit gets the utm_source, utm_medium and utm_campaign of the page it
  landed on, and Google or Microsoft ad clicks count as paid search even without them. Break traffic down by
  campaign, filter any page to one campaign's visits, and compare how each campaign converts on a goal.
- 🔎 Connect Google Search Console and see search next to what happens on your site: clicks, impressions and position
  beside the visits Google sent, per day, landing page and query, with how many bounced, converted on a goal or hit
  an error. WGO points out pages close to page one, pages that rank but don't get clicked, and pages where search
  visitors run into errors or leave.
- 🤖 See the visits AI assistants send: people who followed a link in ChatGPT, Claude, Perplexity, Gemini, Copilot
  and others, recognised by the page they came from. Compare each assistant with organic search and all traffic on
  visits, pages per visit, bounce rate and conversions on a goal, see which pages those visits land on, and filter
  any page, funnel or recording to them. WGO also says what it can't see: links copied out of an assistant arrive as
  direct traffic, and Google's AI Overviews look like regular search results.
- 💶 Connect Google Ads and see which campaigns pay off: spend, clicks and Google's conversions next to the goals the
  visitors of each campaign reached on your site, with a plain verdict per campaign (working, limited by budget,
  weak, not converting, too little data). Set a monthly budget and an agent proposes how to spread it over the
  campaigns for the most conversions. You review each change and apply it to Google Ads with one click, or undo it;
  nothing it proposes can take the month over budget.
- 🗺️ A live map shows where visitors are, to the nearest city. Locations come from CloudFront, and IP addresses
  are never stored.
- 🎬 Watch what a visitor did: their pointer, clicks, scrolling and page changes, replayed over snapshots of the
  page. It records no video, so a session costs kilobytes. Record a share of sessions, or only the ones that hit an
  error or reach a page you choose, with hourly and daily limits. Typed text is never recorded.
- 💬 Ask visitors questions on your site: multiple choice, text, yes/no, ratings and NPS, built in the dashboard
  with a live preview. Show a survey as a floating card or inside your own page, on the pages, after the delay, scroll
  depth or event you choose. The script you already installed shows it, so there's nothing to deploy. See the answers
  per question, the response rate and every response with its visitor and session, and export them as CSV.
- 🚦 Feature flags with no code: click elements on your live site in a visual editor to hide them, change their text
  or HTML, or restyle them, for the visitors you pick: by page, country or device, by what's in the JWT your app keeps
  in the browser (the email, groups, plan) or by the headers it sends to its API. Roll out to 10%, then everyone. See
  who got each flag, which rule decided, and whether errors or failed requests went up with it on.
- 🧪 A/B tests, also with no code: make each variant in the same editor, split visitors 50/50, 30/70 or between up to
  five variants, or by JWT claims and headers, and compare them on your goals. You get the uplift with its confidence
  interval, p-values, the chance each variant beats the control, a check that the split is what you set, guardrails
  (errors, rage clicks, Web Vitals, bounce, time on site), results by device and country, recordings per variant, and
  how many more days it needs. Ship the winner with one click. An optional setting hides the page for up to 400 ms
  until the variant is applied, so visitors never see the original flash first.
- 😤 See where visitors get stuck: rage clicks, dead clicks (the page did nothing) and clicks followed by an error,
  per element, each with the recordings behind it.
- 🔥 Click and scroll-depth heatmaps for any page, on desktop or mobile, drawn over a snapshot of the page when
  recordings are on. See which share of visitors got to each part of the page, and where they stop.
- 🔀 User flows: the paths visitors take page by page, where they leave, and where they hit errors on the way.
  Start from any page to see where people go next.
- 🔁 Retention cohorts: who comes back after their first visit or first conversion, by day, week or month, up to
  400 days back.
- 📊 Executive summaries for people who don't open WGO every day: pick the sections (only SEO and AI visibility, or
  everything), the numbers and the period, and get KPI tiles with trends, charts and short bullets of what changed.
  Run one on a schedule, email it to your team or post it to Slack, and download it as a PowerPoint with editable charts or as a PDF, with your homepage on the cover.
- 🧩 Readable stack traces from minified code: upload your source maps from CI with one command. Suppress noise,
  like a browser extension's errors, with wildcard rules.
- 🧪 Your own testing stays out of the numbers: traffic from localhost, private addresses and hosts you add (like
  `*.vercel.app` previews) is kept apart like bot traffic, and one click in the filter bar brings it back.
- 🪶 The browser SDK is about 12 KB gzipped. It batches and compresses events, and holds on to them while the
  visitor is offline.

```html
<script src="https://wgo.example.com/sdk/v1/wgo.js" data-write-key="wk_…" data-endpoint="https://wgo.example.com" async></script>
```

![The Live page: click counters for the signup button, add to cart and checkout, and a world map with recent events at each location](docs/screenshots/live.jpg)

---

## OpenTelemetry metrics, traces and logs

Point any OpenTelemetry SDK or Collector at WGO with three environment variables. Your backend telemetry sits
next to your web analytics, in the same project.

- 📈 Gauges, sums, histograms, exponential histograms and summaries. Chart the average, sum, min, max or p95,
  and split a series by any attribute.
- 🧵 Each trace opens as a span waterfall. Logs can be filtered by severity, service and text, and link to
  their trace.
- 🗺️ An architecture map of your system, drawn from what it sends: visitors, your sites, services, databases,
  queues and external APIs. Lines glow with the traffic at any moment in the range, and each one says which clicks
  and pageviews caused it, down to the database query. Play the range back, or follow one click through the system.
- 📦 OTLP over HTTP, as protobuf or JSON, gzipped or not.

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://wgo.example.com
OTEL_EXPORTER_OTLP_HEADERS=x-wgo-key=wk_…
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
```

The dashboard has a setup guide for Node.js and Python, on servers and AWS Lambda.

![The Metrics page: a list of OpenTelemetry metrics such as http.server.request.duration, with a chart of the selected metric over 24 hours](docs/screenshots/metrics.jpg)

---

## LLM observability

See what your LLM calls cost and what they did. WGO reads model calls from the OpenTelemetry GenAI spans your app
sends, in the same project as your web analytics and traces.

- 💸 Spend, calls, tokens, errors and p95 latency, each against the previous period, and spend over time.
- 🔎 Split by model, provider, function (agent or AI SDK `functionId`), user, service, and the page or click in the
  browser that started the call. A calls table opens the trace, with the prompt, the response and the tool calls.
- 🧾 Cost as the telemetry reports it (AI Gateway, OpenRouter), else at the provider's list price. A model WGO has no
  price for gets no cost instead of a guess.
- 🔔 Alerts on spend, such as `costUsd` sum over 5 in 1 hour, or on any single call over 1 dollar.
- 🔒 Prompt and response text is recorded by default and can be turned off. Call metadata is kept 400 days; the text,
  which lives in the spans, for the raw retention. Erasing a person also removes their LLM calls.
- 🔌 `wgo-ai` for Convex and the AI SDK 7 needs no OpenTelemetry SDK and no manual flush, and links each call to the
  click that caused it. Strands Agents (Python and TypeScript), the AI SDK 4 to 6, OpenLLMetry and OpenInference
  send through their normal OpenTelemetry exporters.
- 🤖 Ask your assistant over MCP: `get_llm_usage` and `list_llm_calls`.

The dashboard has a setup guide for Convex, the AI SDK and Strands Agents.

---

## Know when something breaks, and why

- 🔗 A failed request in the browser opens the backend trace it started, and the trace links back to the visitor's
  session and recording.
- 🏷️ Tell WGO which version is running and every release is compared with the one before it: errors, failed
  requests, Web Vitals and conversion. Deploys show as markers on the charts.
- 🤔 When a number on the Overview moves, **Why?** says which page, browser, country or release accounts for it,
  when it started and which release went out just before.
- 🚨 Alert on each matching event, on a threshold ("no pageviews in 30 minutes", "p95 above 1 s") or on anything
  unusual for the time of day, in Slack or by webhook. Save destinations once, for a project or for yourself
  across all your projects, and reuse them in any trigger.
- 💓 Uptime checks fetch your URLs every 1, 5 or 15 minutes. A check goes down after two failures in a row.
- 🔦 Lighthouse audits your most-viewed pages and pinned URLs every day, in your own AWS account: scores, a trend,
  lab metrics next to real-visitor Web Vitals, and the failing audits, which also become site review findings.

---

## GitHub Agent: let AI fix your errors (opt-in)

Click **Fix with agent** on a JavaScript error, a failed span or an error log, and the GitHub Agent (Claude, on Amazon
Bedrock in your AWS account or through the Claude API) reads your GitHub repository, finds the cause and opens a
draft pull request for you to review.

- 🔎 It starts from what WGO already knows: the source-mapped stack and what the visitor did right before the error,
  or for a backend error, the exception, the whole trace and its logs.
- 🤖 Let it start by itself for error groups that pass a number of events and sessions in an hour, up to a daily
  limit.
- 🔐 It can read code and open pull requests, nothing else. It never runs your code and can't touch CI, build files,
  dependencies or secrets, and every pull request is a draft for a person to merge.
- 💵 Each run shows the tokens it used and what they cost.

---

## Agent workspace: start with ChatGPT, continue in Claude Code

Talk an idea through with one assistant and carry on with another, without explaining it again. WGO keeps each piece
of work as a development session that ChatGPT, Claude Code, Codex and any other assistant connected over MCP can read
and add to.

- 💬 "Save this in WGO so I can continue with Claude later." Then, at your desk: "Pick up where I left off with ChatGPT."
- 🧭 A session holds the idea, a summary of where things stand, decisions with their reasons, rejected approaches,
  requirements, open questions and progress.
- 🚀 "Send it to the agent and have it create a pull request." The GitHub Agent implements it in a draft pull request,
  and adds to the same one when you send feedback. Nothing changes your code until you ask.
- 📊 Link the evidence: the errors, recordings and funnel numbers that started the idea.
- 🔒 Sessions are private to you until you share them with the project.
- 📝 Ideas that belong to no project go in your private Scratchpad: "put this in my scratchpad". Move one to a project
  when it becomes real work.
- 👀 The Agent workspace page shows what each person and assistant added, what waits for your answer and which pull
  requests are open.

[How to use it](docs/agent-workspace.md)

---

## Site review: an agent that reviews your website (opt-in)

Click **Run review now**, or let it run nightly or weekly, and an agent reads your site the way visitors see it, next to what
they actually do there, then tells you what to improve: typos, titles and descriptions for search and AI answers,
outdated content, calls to action nobody scrolls to, missing alt text, slow pages, broken links.

- 📈 Findings are ranked by severity and by the page's traffic, with the evidence (quoted text, scroll depth, rage
  clicks) and exactly what to change. Text fixes come with the current and the corrected text.
- 🔎 With Google Search Console or Google Ads connected, the review uses them too: the queries a page shows up for
  and how often it's clicked, and the ads and search terms that send paid visitors to it. Findings cite those numbers,
  for example a query with 1,900 impressions at position 8 that the title doesn't mention, or an ad promising free
  shipping that leads to a page that never says so.
- 🧪 It reads your A/B tests too: a decided winner gets a finding to ship it, a variant that hurts errors or speed gets
  flagged, what lost isn't proposed again, and judgement calls come as an A/B test to run instead of a fix.
- 🧭 Setup crawls the site once and keeps it for 3 hours, so you can try patterns like `/blog/**` and see which pages
  they leave out before saving.
- 🛠️ Hand findings to your AI coding assistant with one copied prompt (it reads them over MCP and marks them done), or
  to the GitHub Agent, which opens a draft pull request.
- 🔁 Each review checks earlier findings again: fixed ones close themselves, dismissed ones never come back.
- 🎚️ Cap each review at a few new findings, the most important first, and get a Slack message when it's done.

---

## AI search: what AI assistants answer about you (beta, opt-in)

Ask ChatGPT, Claude and Gemini the questions your customers ask, daily or weekly, and see whether the answers name
your brand, cite your site and recommend you or a competitor. Then find what to change, ship it as a pull request,
and see what happened to the answers after it went live.
AI search is in beta: what it measures and how may still change.

- 💬 Write questions with a topic, language and market, or let WGO suggest them from your site, its search queries and
  your goals. Each run asks every question of the models you pick, through the providers' APIs with web search on.
- 📊 See the share of answers that mention you, cite your site or used it as a source, per provider, model, topic,
  language, market and question, with model updates marked on the trend. Next to your competitors: how often each is
  mentioned and cited, where numbered lists rank them, and each one's share of voice.
- 🔎 After each run, a model reads the answers for other businesses they name and suggests adding them as
  competitors, with how many answers named each. Add one in a click, or dismiss it for good.
- 🕵️ Ask why a competitor gets cited: WGO crawls the pages answers cite for them and your closest pages, checks
  each (structured data, dates, comparison or list pages, tables, FAQs, text readable without JavaScript, robots.txt
  and llms.txt), and a model explains the likely reasons, says whether you do the same, and suggests what to do.
- 🧐 Optionally, a model reads each answer that mentions you or a competitor: whether it recommends each, in what
  tone, and what it gets wrong or leaves out about you compared with your brand description. Each reading is kept
  only with quotes found word for word in the answer.
- 💡 After each run, fixed checks (no model, no cost) list opportunities: topics where answers name competitors but
  rarely you, kinds of page competitors get cited for that your site doesn't have, pages that convert but no answer
  cites, AI search crawlers that robots.txt keeps out, and pages with next to no text without JavaScript. Site reviews
  can look for AI visibility too.
- 🛠️ Hand opportunities to your AI coding assistant, or to the GitHub Agent, which opens a draft pull request. It
  writes from your site and brand description only: no invented facts, reviews or ratings, no keyword stuffing, no
  text meant only for AI systems.
- 📏 Once the pull request is merged and deployed, WGO compares the answers before and after, in equal windows of up
  to 28 days, with questions the change didn't target as a control, and lists model updates and question edits in
  between. It says whether answers improved, got worse or showed no clear change, never that the change caused it,
  and a trigger can post the result to Slack.
- 🔐 It runs on your own API keys, kept in AWS Secrets Manager, with a monthly budget per provider (in dollars or
  tokens) and an optional cap per project. Only the questions and search options are sent, never visitor data.

Answers from the APIs can differ from what the ChatGPT, Claude or Gemini apps tell a signed-in person, and WGO can't
tie a question to the visits it led to. Visits from AI assistants are on the same page either way (see
[Live web analytics](#live-web-analytics)).

---

## Competitor watch: what your competitors change

Name your competitors (AI search's are there already, or let WGO suggest some) and WGO reads their websites every
week. The first time, it describes each one: how they position themselves, what they sell and for how much, their
offers, claims, integrations and customers. After that you only hear about what changed: a new plan, a price that went
up, free shipping that disappeared, a bold new claim, a page that just appeared in their sitemap. Each report comes with
what it means for you and a few things you could do.

Where you stand compares you with them on the topics your buyers choose on, the ones specific to your market ("PPWR
readiness", "EPR fee reporting"), not generic ones like pricing. WGO proposes them from your site, your company context and
what your competitors say, and you rename, remove or add your own. For each topic you see who covers it, with what
on their site it rests on: Venns drawn to scale of you against all of them, and of you against two you pick, a
spider chart of everyone across the topics, what only you offer, and the gaps.

Unchanged pages are never sent to the model, so a quiet week costs nothing. Reports can go to Slack.

---

## Company context: what WGO's writing knows about you

Keep who you are, what you offer and how you sound in a GitHub repository of Markdown files, and everything WGO
writes for you takes the relevant parts into account: suggested social posts and their pictures, AI search
questions, site reviews and the copy the GitHub Agent puts on your site.

- 🗂️ A simple format: `company.md`, `positioning.md`, `claims.md` (the facts and numbers you stand behind, with
  their sources, and the claims never to make), `glossary.md`, a brand book in `brand/` (tone of voice, colours and
  fonts), and one file per audience, product, competitor and campaign. Frontmatter ties a file to pages
  (`pages: [/pricing]`) and keywords, and gives campaigns start and end dates.
- 🎯 Every piece gets the core files and live campaigns, plus the products, audiences and notes that are about its
  pages or topic. Competitors' files say how you differ, and their names never end up in a post.
- 🎨 The brand book's colours and fonts style the cards and drawings outreach makes for posts.
- 🔎 Site reviews check the site against it: a price that differs from your claims, a product name spelled
  differently from your glossary, copy far from your voice.
- 🧱 Start from starter files filled in with what WGO already knows, edit files in the dashboard or on GitHub.
- 🤖 Tell Claude "add to our company context that we never call customers users" and it writes the file over MCP.
  Owners' changes are committed (or opened as pull requests, if you prefer); members' are always pull requests.

It's read and written through the GitHub Agent's GitHub App, so that has to be set up for the project first.

---

## See what it costs

WGO runs in your AWS account, so the bill is yours, and so is the view of it.

- 💰 The Costs page shows what the install costs this month, per day and per AWS service, and about how much that
  is per million events, per thousand session recordings and per million OpenTelemetry items. Only admins see it.
- 🧮 Budgets set a monthly limit for the whole install or one project. They alert as spend passes the percentages you
  choose, or when the month's forecast passes the limit, in Slack or by webhook.
- ✋ A budget can also stop collecting data when it's reached, until the month ends or you raise the limit.

Cost figures are estimates. Set up [AWS Budgets](https://console.aws.amazon.com/billing/home#/budgets) for your
whole account too.

---

## A home-screen widget for Android

<table>
<tr>
<td width="60%" valign="top">

Keep the numbers you care about on your phone. Pick a project, a time range and up to eight stats: visitors
right now, errors, failed API calls, Web Vitals, backend latency, your tracked clicks or any OpenTelemetry
metric.

- 📐 Resize it from a single number at 2×1 up to a chart with a grid of tiles at 4×3.
- 📱 Connect the phone by scanning a QR code in the dashboard. It gets a read-only key that you can revoke at
  any time.
- 🔄 It refreshes in the background every 15 to 180 minutes, or immediately when you tap refresh. You can
  download the app after signing in.

</td>
<td width="40%" align="center">
<img src="docs/screenshots/widget.png" alt="The WGO widget on an Android home screen, showing pageviews with a chart and tiles for sessions, JavaScript errors, clicks and failed API calls" width="260">
</td>
</tr>
</table>

---

## Your dashboard on a wall screen

Put a project on a TV in the office. Create a kiosk in the dashboard and run the one command it shows on a
Raspberry Pi. The Pi starts straight into the dashboard, full screen, and you control it from WGO without
touching the Pi again.

- 🖥️ Every page fits the screen, with no scrolling. Taller pages zoom out, and the widgets move side by side to
  use the width. The Overview fits on a 1080p TV at about 75%. Long lists such as Events and Logs show their
  newest rows at full size.
- 🔁 Show one page or rotate through several, each with its own time range, filters and caption. Or set up any
  page as you like and click **Show on kiosk**.
- 🔒 The screen needs no sign-in. Its link gives read-only access to one project, and you can replace the link at
  any time.
- 🔌 It runs unattended. It waits for the network at boot, keeps showing the last data while offline and
  restarts the browser if it exits.

See [Kiosk screens](README.md#kiosk-screens-your-dashboard-on-a-tv) for the setup.

---

## Ask your AI assistant with MCP

Connect Claude, VS Code or any other MCP client to WGO and ask about traffic, errors, traces and metrics in
plain language. The assistant looks up the numbers itself, so you don't have to paste screenshots into the
chat.

- 🔑 You sign in with your WGO account in the browser. There is no API key to copy.
- 🔒 Access is limited to the projects you are a member of. The assistant can do what you could do in the
  dashboard and nothing more: create projects, name click targets, define goals, surveys, flags, A/B tests, alerts and dashboards,
  and start the agents and audits. Owner-only actions, like erasing a person's data, stay owner-only. Anything that
  costs model tokens or API credits only starts when you ask for it.
- 🚀 Ask it to "add WGO to this site": it creates the project and pastes the script tag, with the new write key
  filled in, into your code.
- 🧰 Over a hundred tools cover project setup, the overview, top pages and clicks, click names, frustration, conversion
  goals and funnels, surveys, feature flags and A/B tests, user flows, retention, custom dashboards, errors, failed requests, releases,
  explanations of a change, Web Vitals, visitor locations, recordings, uptime, Lighthouse scores and their history,
  traces, logs, metrics and the architecture map, site reviews, the GitHub Agent, Search Console, Google Ads, AI
  search answers, citations and competitors, and GDPR requests. Ask for "sessions that hovered the buy button but
  never clicked it" or "which clicks send queries to the orders database?".

```sh
claude mcp add --transport http wgo https://wgo.example.com/mcp
```

<table>
<tr><td>

<sub>Example conversation in an MCP client</sub>

<p align="right"><b>Checkout complaints started this afternoon. What's going on?</b></p>

<sub>🔧 <code>wgo.list_errors</code> range: "24h"</sub><br>
<sub>🔧 <code>wgo.list_failed_requests</code> range: "24h"</sub><br>
<sub>🔧 <code>wgo.list_traces</code> service: "payment-service", errors: true</sub>

🤖 Failed calls to `POST /api/checkout` went from a handful an hour to 41 since 14:00, almost all 502s. The
matching traces in payment-service spend 8–10 s waiting on the card processor before timing out.

The browser side follows from that: most new JavaScript errors are a TypeError on /checkout, thrown when the
response body is empty.

</td></tr>
</table>

---

## Delete or de-identify one person's data

Answer GDPR requests from **Settings → Personal data**, from your AI assistant, or straight from your own backend with
a server key. Name the user id (or the anonymous id of a visitor who never logged in) and choose:

- **Delete**: their events, visitor days and identity are removed.
- **De-identify**: their events stay under a pseudonym, without location or identify() traits, so your totals don't
  change. That's pseudonymised data, not anonymous data.

Their session recordings and survey answers are deleted either way. Only their own rows are touched, never someone else's
events in a session or on a browser they shared. Requests are carried out within about 15 minutes. Once a request is done,
only a keyed hash of the id is left as the record that it was.

## Your data stays in your AWS account

WGO is source available and runs on API Gateway, SQS, Lambda, S3, Aurora DSQL, DynamoDB and CloudFront in the account it's
deployed to. It scales to zero when nobody is using it. Incoming data is queued the moment it arrives, so your pages and
services never wait for it to be processed.

```mermaid
flowchart LR
  B["🌐 Your web app<br/>WGO SDK"] --> CF["CloudFront<br/>your domain"]
  S["⚙️ Your services<br/>OpenTelemetry"] --> CF
  CF --> API["Lambda<br/>intake"]
  API --> Q["SQS"]
  Q --> L["Lambda"]
  L --> D[("S3 (Parquet)<br/>+ Aurora DSQL")]
  L -- live events --> W["WebSocket"]
  W --> UI["📊 Dashboard"]
  D --> UI
  D --> P["📱 Android widget"]
  D --> M["🤖 MCP clients"]
  subgraph AWS["Your AWS account"]
    CF
    API
    Q
    L
    D
    W
  end
```

<div align="center">

**[Deploy it yourself →](README.md#deploy-it-yourself)**

<sub>Source available under the [FSL-1.1-MIT license](LICENSE), free to self-host</sub>

</div>
