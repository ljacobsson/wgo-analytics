/** WGO's MCP tools by group, for the AI assistants page and the docs. Keep in sync with backend/src/lib/mcp/tools.ts. */
export const MCP_TOOLS: Array<{ group: string; tools: Array<[string, string]> }> = [
  {
    group: 'Setup',
    tools: [['list_projects', 'Your projects (start here)'], ['create_project', 'New project with its script tag'], ['get_install_snippet', 'Script tag and OTLP settings'], ['upload_sourcemaps', 'Source maps for readable stacks']],
  },
  {
    group: 'Product analytics',
    tools: [
      ['get_overview', 'Traffic totals and trend'], ['top_pages', 'Most viewed pages'], ['top_clicks', 'Most clicked elements'],
      ['breakdown', 'Sessions by browser, country…'], ['search_events', 'Individual events'], ['visitor_locations', 'Where visitors are'],
      ['web_vitals', 'Core Web Vitals'], ['user_flows', 'Paths visitors take'], ['get_retention', 'Who comes back'],
      ['list_frustration', 'Rage and dead clicks'], ['find_recordings', 'Recordings by what visitors did'], ['explain_change', 'Why a number moved'],
      ['list_releases', 'Each release against the last'], ['list_errors', 'JavaScript errors'], ['list_failed_requests', 'Failed API calls'],
      ['list_click_aliases', 'Names of click targets'], ['set_click_alias', 'Name a click target'],
    ],
  },
  {
    group: 'Goals',
    tools: [
      ['list_goals', 'Goals and their definitions'], ['create_goal', 'Define a conversion goal'], ['update_goal', 'Change a goal'], ['delete_goal', 'Remove a goal'],
      ['goal_conversions', 'Conversion rates and trend'], ['goal_funnel', 'Steps to a goal and what converts'],
    ],
  },
  {
    group: 'Surveys',
    tools: [
      ['list_surveys', 'Surveys on the site'], ['create_survey', 'Define a survey'], ['update_survey', 'Change or start a survey'],
      ['delete_survey', 'Remove a survey'], ['survey_results', 'Answers and response rate'],
    ],
  },
  {
    group: 'Feature flags and experiments',
    tools: [
      ['list_flags', 'Feature flags on the site'], ['create_flag', 'Show or hide parts of the site'], ['update_flag', 'Change or turn on a flag'],
      ['delete_flag', 'Remove a flag'], ['flag_usage', 'Who got it, and errors on vs off'], ['flag_editor_link', 'Open the visual editor'],
      ['list_experiments', 'A/B tests'], ['create_experiment', 'Define an A/B test'], ['update_experiment', 'Change or start a test'],
      ['delete_experiment', 'Remove a test'], ['experiment_results', 'Uplift, significance and guardrails'], ['ship_experiment', 'End a test and keep a variant'],
    ],
  },
  {
    group: 'Triggers',
    tools: [
      ['list_triggers', 'Alerts and where they go'], ['preview_trigger', 'Check a threshold before saving'], ['create_trigger', 'Alert to a webhook or Slack'],
      ['update_trigger', 'Change an alert'], ['delete_trigger', 'Remove an alert'], ['test_trigger', 'Send a test notification'],
      ['create_destination', 'Save a webhook'], ['delete_destination', 'Remove a webhook'],
    ],
  },
  {
    group: 'Dashboards and queries',
    tools: [
      ['query_measures', 'Any number, over time or split'], ['list_measure_names', 'Tracked clicks, events, metrics'], ['list_dashboards', 'Custom dashboards'],
      ['get_dashboard', 'One dashboard’s tiles'], ['create_dashboard', 'Build a dashboard'], ['update_dashboard', 'Change a dashboard'],
      ['add_dashboard_tile', 'Add a tile'], ['delete_dashboard', 'Remove a dashboard'],
      ['list_executive_summaries', 'Saved executive summaries'], ['get_executive_summary', 'A summary’s KPIs, trends and charts'], ['run_executive_summary', 'Run a summary now'],
      ['list_summary_sections', 'What a summary can show'], ['create_executive_summary', 'Set up a weekly or monthly report'], ['update_executive_summary', 'Change a summary'],
      ['delete_executive_summary', 'Remove a summary'],
    ],
  },
  {
    group: 'Datasets and SQL',
    tools: [
      ['list_datasets', 'Imported data and its columns'], ['import_records', 'Add, update or delete records'], ['run_sql', 'DuckDB SQL over all the data'],
    ],
  },
  {
    group: 'OpenTelemetry',
    tools: [
      ['get_topology', 'Architecture map, down to databases'], ['list_services', 'Services, errors and latency'], ['list_traces', 'Search traces'],
      ['get_trace', 'One trace’s spans'], ['search_logs', 'Search logs'], ['list_metrics', 'Available metrics'], ['get_metric_series', 'A metric over time'],
    ],
  },
  {
    group: 'LLM apps',
    tools: [['get_llm_usage', 'LLM spend, tokens and latency by model, user, page'], ['list_llm_calls', 'Single LLM calls, by cost or latency']],
  },
  {
    group: 'Site health',
    tools: [
      ['list_uptime_checks', 'Uptime checks and their state'], ['get_lighthouse', 'Lighthouse scores, audits, history'], ['run_lighthouse', 'Audit pages again now'],
      ['pin_lighthouse_url', 'Add a page to audit'], ['list_site_reviews', 'Reviews of the website'], ['get_site_review', 'Review findings'],
      ['start_site_review', 'Review the site now'], ['update_site_findings', 'Mark findings done or dismissed'],
    ],
  },
  {
    group: 'Agent workspace',
    tools: [
      ['create_development_session', 'Save a discussion for later'], ['list_development_sessions', 'Find sessions, and what waits for you'],
      ['get_development_session', 'Continue where you left off'], ['get_development_session_updates', 'What changed since you last spoke'],
      ['update_development_session', 'Add decisions, progress, answers'], ['dispatch_development_session', 'Have the GitHub Agent implement it'],
    ],
  },
  {
    group: 'GitHub Agent',
    tools: [['list_fix_runs', 'Runs and their pull requests'], ['start_fix_run', 'Have the agent open a fix']],
  },
  {
    group: 'AI search',
    tools: [
      ['get_ai_traffic', 'Visits from AI assistants'], ['get_ai_visibility', 'Brand visibility in AI answers'], ['list_ai_prompts', 'Questions and latest answers'],
      ['list_ai_responses', 'The answers themselves'], ['get_ai_citations', 'Sites the answers cite'], ['start_ai_visibility_check', 'Ask the questions now'],
      ['list_competitor_crawls', 'Why competitors are cited'], ['start_competitor_crawl', 'Crawl a competitor’s cited pages'], ['decide_competitor_suggestion', 'Add or dismiss a suggested competitor'],
      ['get_competitor_watch', 'What competitors changed on their sites'], ['check_competitors', 'Check competitors’ sites now'],
      ['set_competitor_topics', 'Set what you’re compared on'], ['compare_competitors', 'Compare with competitors on the topics'],
    ],
  },
  {
    group: 'Google',
    tools: [
      ['search_console', 'Search clicks next to visits'], ['google_ads_campaigns', 'Campaign spend and verdicts'],
      ['start_google_ads_plan', 'Propose budget changes'], ['get_google_ads_plan', 'The proposed changes'],
    ],
  },
  {
    group: 'Company context',
    tools: [['get_company_context', 'What the business says about itself'], ['write_company_context', 'Add a fact, insight or file']],
  },
  {
    group: 'Personal data',
    tools: [['erase_user', 'Delete or de-identify a person'], ['list_erasure_requests', 'Erasure requests and status']],
  },
];
