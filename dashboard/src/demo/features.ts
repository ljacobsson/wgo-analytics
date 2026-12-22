/**
 * What every part of WGO does, in a sentence or two: the hover cards on the menu items a demo doesn't include
 * (shell/Shell.tsx) and the overview at the end of a shared replay (demo/WgoFeatures.tsx). The facts come from the
 * README and the pages themselves; keep them that way, and keep the copy short.
 *
 * The screenshots in public/features/ are of the mock dashboard (`npm run dev:mock`, the Acme Storefront project),
 * 1440x900 shown at 960x600.
 */

export interface Feature { id: string; title: string; text: string; shot: boolean }
export interface FeatureGroup { name: string; items: Feature[] }

const f = (id: string, title: string, text: string, shot = true): Feature => ({ id, title, text, shot });

export const FEATURE_GROUPS: FeatureGroup[] = [
  {
    name: 'Home',
    items: [
      f('overview', 'Overview', 'Visitors, pageviews, sources, Web Vitals and errors for any time range, with a map of where visitors are.'),
      f('live', 'Live', 'Every pageview, click and error as it happens. Watch a button, page or error and see each hit arrive.'),
      f('dashboards', 'Dashboards', 'Any numbers side by side: traffic, conversions, errors, Web Vitals, backend latency, logs and metrics. Start from a template or from any chart in WGO.'),
      f('summaries', 'Executive summaries', 'A one-page report for people who don’t open WGO every day: the numbers you pick, each against the period before. On a schedule, or as a PowerPoint.'),
    ],
  },
  {
    name: 'Behavior',
    items: [
      f('events', 'Events', 'Every pageview, click, error, failed request, Web Vital and custom event, filtered by any field.'),
      f('clicks', 'Clicks', 'What visitors click and where they get stuck: rage clicks, dead clicks and clicks followed by an error. Heatmaps show clicks and scroll depth on the page.'),
      f('recordings', 'Recordings', 'Watch what a visitor did: pointer, clicks, scrolling and page changes, replayed over snapshots of the page. Typed text is never recorded.'),
      f('flows', 'User flows', 'The paths visitors take through the site, from the page they land on to the page they leave from.'),
    ],
  },
  {
    name: 'Acquisition',
    items: [
      f('search', 'Google Search', 'Search Console’s queries, clicks and positions, next to what those visitors did on the site.'),
      f('google-ads', 'Google Ads', 'Ads spend next to the goals its visitors reached, and budget plans an agent proposes within a monthly budget.'),
      f('ai-search', 'AI search', 'The visits AI assistants send, and what ChatGPT, Claude and Gemini answer about you: whether they name you, cite your site or recommend a competitor.'),
      f('outreach', 'Outreach', 'Social posts about what WGO finds, with a picture, sent to Buffer.'),
      f('competitors', 'Competitors', 'Reads your competitors’ websites every week and reports what changed: products, pricing, offers and claims, and what they offer that you don’t.'),
      f('company-context', 'Company context', 'What WGO’s writing knows about your business, kept as Markdown in a GitHub repository you own.'),
    ],
  },
  {
    name: 'Conversion',
    items: [
      f('goals', 'Goals', 'Any event can be a conversion: a signup click, a visit to /thank-you, a custom event. Each goal has its funnel and conversions over time.'),
      f('retention', 'Retention', 'Cohorts of visitors by their first visit or first conversion, and the share that came back, per day, week or month.'),
      f('surveys', 'Surveys', 'Ratings, NPS and questions, shown on the right page at the right moment.'),
    ],
  },
  {
    name: 'Optimize',
    items: [
      f('experiments', 'Experiments', 'A/B tests with no code: change the page in a visual editor, split visitors 50/50 or by JWT claims and headers, and see which variant converts better, with significance and guardrails.', false),
      f('flags', 'Feature flags', 'Show or hide parts of your site for the visitors you pick, by URL, country, JWT claims such as the email, or request headers. Picked in a visual editor, no code.', false),
      f('site-review', 'Site review', 'An agent reads your most visited pages, weighs them against what visitors do, and reports findings you can act on.'),
    ],
  },
  {
    name: 'Reliability',
    items: [
      f('errors', 'Errors', 'JavaScript errors grouped by cause, with readable stacks from your source maps and the recordings of the sessions they hit.'),
      f('network', 'Network', 'Failed API calls from the browser, by route and status, each linked to the backend trace it started.'),
      f('releases', 'Releases', 'Each release compared with the one before: errors, failed requests and Web Vitals, better or worse.'),
      f('uptime', 'Uptime', 'Checks a URL every 1, 5 or 15 minutes and tells you when it goes down.'),
      f('lighthouse', 'Lighthouse', 'Google Lighthouse every day or week on your pages: scores, lab metrics and the audits that fail.'),
    ],
  },
  {
    name: 'Observability',
    items: [
      f('architecture', 'Architecture', 'Your system drawn from its own data: visitors, website, backend services, databases and external APIs, and which clicks sent the traffic.'),
      f('traces', 'Traces', 'OpenTelemetry traces from any backend, each as a span waterfall, linked to the visitor who started it.'),
      f('llm', 'LLM', 'What your LLM calls cost and what they did: spend, tokens, errors and latency by model, user and page, with the prompts and responses.'),
      f('logs', 'Logs', 'OpenTelemetry logs, filtered by severity, service and text, each with a link to its trace.'),
      f('metrics', 'Metrics', 'OpenTelemetry metrics charted as average, sum, min, max or p95, and split by any attribute.'),
      f('sql', 'SQL', 'DuckDB SQL over the project’s raw data: events, logs, spans and metrics. Export the rows, or put the chart on a dashboard.'),
      f('datasets', 'Datasets', 'Your CRM, ERP or billing data next to the analytics: sent by webhook or an AI assistant, with columns discovered from the records and no duplicates. Query it in SQL and chart it in executive summaries.', false),
    ],
  },
  {
    name: 'Agents',
    items: [
      f('agent-workspace', 'Workspace', 'Discuss an idea with ChatGPT, continue in Claude Code, and hand it to the GitHub Agent: decisions, requirements and progress stay in one session every assistant reads.', false),
      f('agent-activity', 'Activity', 'Everything the GitHub Agent did, run by run: what started it, the agent’s work, what it concluded and the pull request.'),
      f('pull-requests', 'Pull requests', 'The draft pull requests the GitHub Agent opened, with the cause it found, for a person to review.'),
      f('fix-agent', 'GitHub Agent', 'Claude reads your repository, finds the cause of an error and opens a draft pull request. By default it runs on Amazon Bedrock in your own AWS account.'),
    ],
  },
  {
    name: 'Connect',
    items: [
      f('triggers', 'Triggers', 'A Slack message or webhook call when new events match your filters, when a number crosses a value, or when it’s unusual for the time of day.'),
      f('mcp', 'AI assistants (MCP)', 'Ask Claude, VS Code or Cursor about your traffic, errors and traces. They sign in with your WGO account, so there is no API key to copy.'),
      f('kiosks', 'Kiosks', 'A live dashboard on a TV, from a Raspberry Pi and one command.'),
      f('widget', 'Mobile widget', 'The numbers you care about on your Android home screen, from a single number to a chart with tiles.'),
      f('get-started', 'Get started', 'The steps from the install snippet to recordings, goals and alerts, checked off as you go.'),
      f('settings', 'Settings', 'The project’s install snippet, members, recording settings and privacy options.'),
    ],
  },
  {
    name: 'Privacy and hosting',
    items: [
      f('privacy', 'Privacy', 'IP addresses are never stored, and the SDK can run without cookies.', false),
      f('open-source', 'Source available', 'Free to self-host in your own AWS account, with every feature. Each release becomes MIT after two years.', false),
    ],
  },
];

const BY_ID = new Map(FEATURE_GROUPS.flatMap((g) => g.items).map((x) => [x.id, x]));
export const featureFor = (id: string): Feature | undefined => BY_ID.get(id);
export const featureShot = (id: string) => `${import.meta.env.BASE_URL}features/${id}.webp`;
