/**
 * DSQL schema. Rules that shape it:
 * - one DDL statement per transaction (each statement here runs on its own),
 * - indexes must be created with CREATE INDEX ASYNC,
 * - no foreign keys / sequences — UUID keys, integrity enforced in code,
 * - primary keys lead with project_id + time so per-project range scans stay cheap.
 * Statements must be idempotent: the migration re-runs on every schema version bump.
 */
export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS projects (
     id uuid PRIMARY KEY,
     name text NOT NULL,
     write_key text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS projects_write_key_idx ON projects (write_key)`,

  `CREATE TABLE IF NOT EXISTS project_members (
     project_id uuid NOT NULL,
     email text NOT NULL,
     role text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, email)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS project_members_email_idx ON project_members (email)`,

  // Android widget credentials: read-only, per user; only the SHA-256 of the token is stored
  `CREATE TABLE IF NOT EXISTS device_tokens (
     id uuid PRIMARY KEY,
     email text NOT NULL,
     name text NOT NULL,
     token_hash text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     last_used_at timestamptz
   )`,
  `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS device_tokens_hash_idx ON device_tokens (token_hash)`,
  `CREATE INDEX ASYNC IF NOT EXISTS device_tokens_email_idx ON device_tokens (email)`,

  `CREATE TABLE IF NOT EXISTS events (
     project_id uuid NOT NULL,
     ts timestamptz NOT NULL,
     id uuid NOT NULL,
     type text NOT NULL,
     session_id text,
     anon_id text,
     user_id text,
     url text,
     path text,
     title text,
     referrer text,
     selector text,
     element_text text,
     element_tag text,
     track_name text,
     error_message text,
     error_stack text,
     error_source text,
     fingerprint text,
     http_method text,
     http_url text,
     http_route text,
     http_status int,
     duration_ms int,
     name text,
     props jsonb,
     browser text,
     os text,
     device text,
     country text,
     region text,
     city text,
     lat double precision,
     lon double precision,
     bot text,
     PRIMARY KEY (project_id, ts, id)
   )`,
  // v2: visitor location (stacks created before it need the columns added; one DDL per statement)
  `ALTER TABLE events ADD COLUMN IF NOT EXISTS country text`,
  `ALTER TABLE events ADD COLUMN IF NOT EXISTS region text`,
  `ALTER TABLE events ADD COLUMN IF NOT EXISTS city text`,
  `ALTER TABLE events ADD COLUMN IF NOT EXISTS lat double precision`,
  `ALTER TABLE events ADD COLUMN IF NOT EXISTS lon double precision`,
  // bot classification (lib/bots.ts): null = human
  `ALTER TABLE events ADD COLUMN IF NOT EXISTS bot text`,
  `CREATE INDEX ASYNC IF NOT EXISTS events_type_ts_idx ON events (project_id, type, ts)`,
  `CREATE INDEX ASYNC IF NOT EXISTS events_session_idx ON events (project_id, session_id, ts)`,
  `CREATE INDEX ASYNC IF NOT EXISTS events_fingerprint_idx ON events (project_id, fingerprint, ts)`,

  `CREATE TABLE IF NOT EXISTS spans (
     project_id uuid NOT NULL,
     start_time timestamptz NOT NULL,
     span_id text NOT NULL,
     trace_id text NOT NULL,
     parent_span_id text,
     name text NOT NULL,
     kind int NOT NULL,
     service text NOT NULL,
     end_time timestamptz NOT NULL,
     duration_ms double precision NOT NULL,
     status_code int NOT NULL,
     status_message text,
     attributes jsonb,
     resource jsonb,
     events jsonb,
     PRIMARY KEY (project_id, start_time, span_id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS spans_trace_idx ON spans (project_id, trace_id)`,

  `CREATE TABLE IF NOT EXISTS logs (
     project_id uuid NOT NULL,
     ts timestamptz NOT NULL,
     id uuid NOT NULL,
     severity_number int NOT NULL,
     severity_text text,
     body text NOT NULL,
     service text NOT NULL,
     trace_id text,
     span_id text,
     attributes jsonb,
     resource jsonb,
     PRIMARY KEY (project_id, ts, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS logs_trace_idx ON logs (project_id, trace_id)`,

  `CREATE TABLE IF NOT EXISTS metric_points (
     project_id uuid NOT NULL,
     ts timestamptz NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     type text NOT NULL,
     unit text,
     description text,
     service text NOT NULL,
     value double precision NOT NULL,
     count bigint,
     attributes jsonb,
     PRIMARY KEY (project_id, ts, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS metric_points_name_idx ON metric_points (project_id, name, ts)`,

  // alerts: filters over incoming events → webhook / Slack
  `CREATE TABLE IF NOT EXISTS triggers (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     filters jsonb NOT NULL,
     destination jsonb NOT NULL,
     cooldown_seconds int NOT NULL,
     enabled boolean NOT NULL,
     signing_secret text NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     last_fired_at timestamptz,
     fire_count int NOT NULL DEFAULT 0,
     suppressed int NOT NULL DEFAULT 0,
     last_status text,
     dashboard_url text,
     PRIMARY KEY (project_id, id)
   )`,

  // per-project connections to external services (Slack channels via "Add to Slack")
  `CREATE TABLE IF NOT EXISTS integrations (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     type text NOT NULL,
     config jsonb NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,

  // v3: raw data retention per project (NULL = the default, see lib/retention.ts)
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS retention_days int`,

  // one sample stack per error group; error events no longer carry their own copy
  `CREATE TABLE IF NOT EXISTS error_stacks (
     project_id uuid NOT NULL,
     fingerprint text NOT NULL,
     stack text NOT NULL,
     updated_at timestamptz NOT NULL,
     PRIMARY KEY (project_id, fingerprint)
   )`,

  // hourly aggregates of events, kept longer than raw data (lib/rollups.ts). `dim` first in the key so a
  // long range of one dimension is a single contiguous scan.
  //   dim 'type'  key = event type     events = count
  //   dim 'page'  key = path           events = pageviews, sessions = distinct sessions in the hour
  //   dim browser|os|device|country|city|referrer   sessions = sessions that started in the hour
  `CREATE TABLE IF NOT EXISTS rollups (
     project_id uuid NOT NULL,
     dim text NOT NULL,
     hour timestamptz NOT NULL,
     key text NOT NULL,
     events bigint NOT NULL,
     sessions bigint NOT NULL,
     PRIMARY KEY (project_id, dim, hour, key)
   )`,
  // HyperLogLog sketches of the sessions and users active in each hour (lib/hll.ts)
  `CREATE TABLE IF NOT EXISTS rollup_sketches (
     project_id uuid NOT NULL,
     hour timestamptz NOT NULL,
     sessions bytea NOT NULL,
     users bytea NOT NULL,
     PRIMARY KEY (project_id, hour)
   )`,
  // progress of the scheduled maintenance jobs (rollup watermark, last retention / cluster metrics run)
  `CREATE TABLE IF NOT EXISTS job_state (
     name text PRIMARY KEY,
     at timestamptz NOT NULL
   )`,

  // wall displays (lib/kiosks.ts). The token is the kiosk URL's secret; it's kept readable (like write_key) so
  // members can open the link or set up the screen again. It grants read access to data the same dump already holds.
  `CREATE TABLE IF NOT EXISTS kiosks (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     token text NOT NULL,
     config jsonb NOT NULL,
     reload_at timestamptz,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     last_seen_at timestamptz,
     display text,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS kiosks_token_idx ON kiosks (token)`,

  // what a trigger watches: events | logs | spans (NULL = events, for triggers created before scopes)
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS scope text`,

  // named dashboard pages with their filters (lib/views.ts), shared by a project's members
  `CREATE TABLE IF NOT EXISTS saved_views (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     page text NOT NULL,
     params text NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,

  // conversion goals (lib/goals.ts): events matching `filters` (events scope) count as conversions
  `CREATE TABLE IF NOT EXISTS goals (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     filters jsonb NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  // funnel steps before a goal (GoalStep[] JSON; NULL = none)
  `ALTER TABLE goals ADD COLUMN IF NOT EXISTS steps jsonb`,

  // who an anonymous visitor turned out to be (lib/identities.ts): the first user id seen on each anon_id.
  // Queries resolve the user of that browser's anonymous events through it.
  `CREATE TABLE IF NOT EXISTS identities (
     project_id uuid NOT NULL,
     anon_id text NOT NULL,
     user_id text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, anon_id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS identities_created_idx ON identities (project_id, created_at)`,

  // readable names for autocaptured click targets (lib/clickAliases.ts), keyed by the captured selector
  `CREATE TABLE IF NOT EXISTS click_aliases (
     project_id uuid NOT NULL,
     selector text NOT NULL,
     alias text NOT NULL,
     updated_by text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, selector)
   )`,

  // session recording settings (lib/recordings.ts); no row = recording off
  `CREATE TABLE IF NOT EXISTS recording_settings (
     project_id uuid PRIMARY KEY,
     enabled boolean NOT NULL,
     sample_percent double precision NOT NULL,
     triggers jsonb NOT NULL,
     max_per_hour integer,
     max_per_day integer,
     mask_text boolean NOT NULL,
     updated_by text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // sessions granted a recording slot: the hourly/daily limits count these, and ingest only stores replay
  // chunks of sessions listed here. The recording itself is Parquet (the replays raw table).
  `CREATE TABLE IF NOT EXISTS recordings (
     project_id uuid NOT NULL,
     session_id text NOT NULL,
     started_at timestamptz NOT NULL,
     anon_id text,
     reason text NOT NULL,
     PRIMARY KEY (project_id, session_id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS recordings_started_idx ON recordings (project_id, started_at)`,
  // whether the visitor clicked, tapped, scrolled, typed or hovered (lib/recordings.ts); null = recorded before it was tracked
  `ALTER TABLE recordings ADD COLUMN IF NOT EXISTS active boolean`,

  // projects deleted by their owner (lib/projects.ts deleteProject): the project row is gone at once, and the
  // maintenance job removes the rest of its data (lib/purge.ts), then this row
  `CREATE TABLE IF NOT EXISTS deleted_projects (
     id uuid PRIMARY KEY,
     deleted_at timestamptz NOT NULL DEFAULT now()
   )`,

  // versions seen in the wild (lib/releases.ts): the SDK's `release` (kind 'web', service '') and OpenTelemetry's
  // service.version per service (kind 'service'). First-seen times are deploy markers and outlive raw data.
  `CREATE TABLE IF NOT EXISTS releases (
     project_id uuid NOT NULL,
     kind text NOT NULL,
     service text NOT NULL,
     version text NOT NULL,
     first_seen timestamptz NOT NULL,
     last_seen timestamptz NOT NULL,
     PRIMARY KEY (project_id, kind, service, version)
   )`,

  // aggregate triggers (lib/monitor.ts): kind NULL/'match' = per matching row (ingest); 'threshold' | 'anomaly' are
  // evaluated every minute over a window. metric = TriggerMetric, condition = TriggerCondition (JSON).
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS kind text`,
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS metric jsonb`,
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS condition jsonb`,
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS window_minutes int`,
  // 'ok' | 'firing' (NULL until first evaluated), the last value and when it was computed
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS state text`,
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS state_since timestamptz`,
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS last_value double precision`,
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS last_evaluated_at timestamptz`,
  // anomaly baseline, recomputed at most hourly: { at, hour, values, median, mad }
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS baseline jsonb`,
  // source maps: CI secret for POST /sourcemaps/upload-url (lib/projects.ts); error stacks remember the release
  // they came from so they can be symbolicated (lib/sourcemaps.ts)
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS upload_key text`,
  `ALTER TABLE error_stacks ADD COLUMN IF NOT EXISTS release text`,

  // uptime checks (lib/uptime.ts); every result is a row of the `checks` raw table
  `CREATE TABLE IF NOT EXISTS uptime_checks (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     url text NOT NULL,
     method text NOT NULL,
     expect text NOT NULL,
     keyword text,
     interval_seconds integer NOT NULL,
     timeout_ms integer NOT NULL,
     enabled boolean NOT NULL DEFAULT true,
     state text,
     state_since timestamptz,
     last_checked_at timestamptz,
     fail_streak integer NOT NULL DEFAULT 0,
     last_status integer,
     last_error text,
     last_duration_ms double precision,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,

  // the install's cost report (lib/costs.ts), cached because each Cost Explorer request costs $0.01
  `CREATE TABLE IF NOT EXISTS cost_cache (
     id text PRIMARY KEY,
     data jsonb NOT NULL,
     fetched_at timestamptz NOT NULL
   )`,

  // errors to drop at ingest (lib/suppressions.ts): wildcard patterns on the kind, message, failing URL and page path
  `CREATE TABLE IF NOT EXISTS error_suppressions (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     kind text,
     message text,
     source text,
     page text,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     hits bigint NOT NULL DEFAULT 0,
     last_hit_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,

  // monthly cost budgets (lib/budgets.ts): the whole install (project_id NULL) or one project. `state` holds this
  // month's alerts sent and whether collection is paused.
  `CREATE TABLE IF NOT EXISTS budgets (
     id uuid PRIMARY KEY,
     scope text NOT NULL,
     project_id uuid,
     monthly_limit double precision NOT NULL,
     alert_at jsonb NOT NULL,
     alert_on_forecast boolean NOT NULL,
     pause_at_limit boolean NOT NULL,
     destination jsonb,
     signing_secret text NOT NULL,
     state jsonb,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS budgets_project_idx ON budgets (project_id)`,

  // the public website behind a project and its daily homepage screenshot (lib/sites.ts). Days are YYYY-MM-DD (UTC).
  `CREATE TABLE IF NOT EXISTS project_sites (
     project_id uuid PRIMARY KEY,
     origin text,
     origin_checked_at timestamptz,
     shot_day text,
     shot_origin text,
     shot_error text,
     image_key text,
     image_day text,
     image_at timestamptz
   )`,
  // the site's icon (favicon) as a data URL, refreshed with the screenshot
  `ALTER TABLE project_sites ADD COLUMN IF NOT EXISTS icon text`,
  // the day of the last phone screenshot attempt (the executive summary's cover); NULL: the image is from before phone
  // screenshots, so the site is taken again without waiting for the next day
  `ALTER TABLE project_sites ADD COLUMN IF NOT EXISTS mobile_shot_day text`,

  // saved trigger destinations (lib/destinations.ts): a project's (project_id set) or an account's (owner_email set),
  // reusable by triggers. Project Slack channels connected before this live in `integrations` and are merged in.
  `CREATE TABLE IF NOT EXISTS destinations (
     id uuid PRIMARY KEY,
     project_id uuid,
     owner_email text,
     name text NOT NULL,
     type text NOT NULL,
     config jsonb NOT NULL,
     signing_secret text NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS destinations_project_idx ON destinations (project_id)`,
  `CREATE INDEX ASYNC IF NOT EXISTS destinations_owner_idx ON destinations (owner_email)`,

  // Slack apps' client ids and secrets, a person's (slack_apps) or a project's (integrations of type slack_app), are no
  // longer used: workspaces are connected with a bot token (lib/slack.ts). Don't keep the secrets around.
  `DROP TABLE IF EXISTS slack_apps`,
  `DELETE FROM integrations WHERE type = 'slack_app'`,

  // Slack workspaces connected with a bot token (lib/slack.ts): a project's (project_id set) or a person's own
  // (owner_email set). Channels picked from them are stored like other Slack channels, with config.workspaceId.
  `CREATE TABLE IF NOT EXISTS slack_workspaces (
     id uuid PRIMARY KEY,
     project_id uuid,
     owner_email text,
     team_id text NOT NULL,
     team_name text,
     bot_token text NOT NULL,
     bot_user_id text,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS slack_workspaces_project_idx ON slack_workspaces (project_id)`,
  `CREATE INDEX ASYNC IF NOT EXISTS slack_workspaces_owner_idx ON slack_workspaces (owner_email)`,
  // custom dashboards (lib/dashboards.ts): a grid of tiles, each a generic query (lib/query.ts), as one jsonb config
  `CREATE TABLE IF NOT EXISTS dashboards (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     config jsonb NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  // a trigger's own Slack message (SlackTemplate: Block Kit blocks with {{variables}}); NULL = the default message
  `ALTER TABLE triggers ADD COLUMN IF NOT EXISTS slack_template jsonb`,
  // GitHub Agent (lib/github.ts, lib/fixes.ts, lib/fixAgent/): the install's GitHub App, created once from a manifest. One row
  // (id 'app'); the 'state' row only holds the HMAC key that signs GitHub callback state before the app exists.
  `CREATE TABLE IF NOT EXISTS github_app (
     id text PRIMARY KEY,
     app_id bigint,
     slug text,
     client_id text,
     client_secret text,
     private_key text,
     webhook_secret text,
     html_url text,
     owner_login text,
     state_secret text,
     created_by text,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  // a project's GitHub Agent settings: the repository it fixes and when runs start by themselves (auto, FixAutoSettings JSON)
  `CREATE TABLE IF NOT EXISTS fix_settings (
     project_id uuid PRIMARY KEY,
     enabled boolean NOT NULL DEFAULT false,
     installation_id bigint,
     account text,
     repo text,
     base_branch text,
     root_path text,
     instructions text,
     denied_paths jsonb,
     auto jsonb,
     dashboard_url text,
     updated_by text,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // one GitHub Agent run per row; also the ledger that keeps automatic runs from repeating an error group
  `CREATE TABLE IF NOT EXISTS fix_runs (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     fingerprint text NOT NULL,
     message text,
     trigger text NOT NULL,
     requested_by text,
     repo text NOT NULL,
     status text NOT NULL,
     steps jsonb,
     result jsonb,
     branch text,
     pr_number int,
     pr_url text,
     pr_state text,
     pr_checked_at timestamptz,
     model_id text NOT NULL,
     input_tokens bigint NOT NULL DEFAULT 0,
     output_tokens bigint NOT NULL DEFAULT 0,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS fix_runs_fingerprint_idx ON fix_runs (project_id, fingerprint, created_at)`,
  `CREATE INDEX ASYNC IF NOT EXISTS fix_runs_created_idx ON fix_runs (project_id, created_at)`,
  // the GitHub Agent's model for the whole install (lib/fixConfig.ts), one row (id 'config'); no row = the deploy defaults.
  // The Claude API key itself is in Secrets Manager; anthropic_key is only used without it (local development).
  `CREATE TABLE IF NOT EXISTS fix_agent_config (
     id text PRIMARY KEY,
     provider text NOT NULL,
     model_id text NOT NULL,
     effort text NOT NULL,
     key_hint text,
     key_set_by text,
     key_set_at timestamptz,
     anthropic_key text,
     updated_by text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // fix runs for backend errors too: kind 'browser' (NULL for older rows) | 'span' | 'log', and the FixTarget JSON
  `ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS kind text`,
  `ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS target jsonb`,
  // a project's repositories for the GitHub Agent (lib/fixes.ts): settings per repository and which errors it fixes
  // (browser: the web app's JavaScript errors; services: backend services by OpenTelemetry service.name). `position`
  // orders them; the first also gets errors no repository claims.
  `CREATE TABLE IF NOT EXISTS fix_repos (
     project_id uuid NOT NULL,
     repo text NOT NULL,
     position int NOT NULL,
     base_branch text,
     root_path text,
     instructions text,
     denied_paths jsonb,
     browser boolean NOT NULL DEFAULT false,
     services jsonb,
     PRIMARY KEY (project_id, repo)
   )`,
  // projects set up with one repository before there could be several: it becomes their first, fixing everything
  `INSERT INTO fix_repos (project_id, repo, position, base_branch, root_path, instructions, denied_paths, browser, services)
     SELECT project_id, repo, 0, base_branch, root_path, instructions, denied_paths, true, '[]'::jsonb FROM fix_settings WHERE repo IS NOT NULL
     ON CONFLICT (project_id, repo) DO NOTHING`,
  // …once: the old column isn't written any more, and re-running the copy mustn't bring back a removed repository
  `UPDATE fix_settings SET repo = NULL WHERE repo IS NOT NULL`,
  // settings admins change in the dashboard instead of at deploy time (lib/installSettings.ts): the GitHub Agent and MCP
  // switches, the install's Slack app; secrets only when there's no Secrets Manager (local development)
  `CREATE TABLE IF NOT EXISTS install_settings (
     key text PRIMARY KEY,
     value jsonb NOT NULL,
     updated_by text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // surveys the browser SDK shows on the project's site (lib/surveys.ts): SurveyQuestion[], SurveyDisplay and
  // SurveyTargeting JSON; status 'draft' | 'active' | 'paused'
  `CREATE TABLE IF NOT EXISTS surveys (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     status text NOT NULL,
     questions jsonb NOT NULL,
     display jsonb NOT NULL,
     targeting jsonb NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  // submitted survey responses (answers: question id -> answer), kept until the survey is deleted; `id` is made up by
  // the SDK, so a retried submit is stored once
  `CREATE TABLE IF NOT EXISTS survey_responses (
     project_id uuid NOT NULL,
     survey_id uuid NOT NULL,
     id uuid NOT NULL,
     created_at timestamptz NOT NULL,
     anon_id text,
     user_id text,
     session_id text,
     path text,
     answers jsonb NOT NULL,
     PRIMARY KEY (project_id, survey_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS survey_responses_time_idx ON survey_responses (project_id, survey_id, created_at)`,

  // development traffic dropped at ingest: DevTrafficSettings JSON, NULL = keep everything (see lib/devTraffic.ts)
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS dev_traffic jsonb`,

  // Site reviews (lib/siteReviews.ts): a project's settings (exclude: path globs; categories: SiteFindingCategory[])
  `CREATE TABLE IF NOT EXISTS site_review_settings (
     project_id uuid PRIMARY KEY,
     schedule text NOT NULL DEFAULT 'off',
     weekday int NOT NULL DEFAULT 1,
     monthday int NOT NULL DEFAULT 1,
     hour int NOT NULL DEFAULT 6,
     tz text NOT NULL DEFAULT 'UTC',
     exclude jsonb,
     max_pages int NOT NULL DEFAULT 25,
     categories jsonb,
     instructions text,
     last_slot timestamptz,
     updated_by text,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // new findings a review reports, at most (SiteReviewSettingsInput.maxFindings); NULL = no limit
  `ALTER TABLE site_review_settings ADD COLUMN IF NOT EXISTS max_findings int`,
  // a crawl of the project's site without the model; data_key is its snapshot (gzipped JSON) in the data bucket.
  // Cached for 3 hours: setup shows its pages, a review started meanwhile reuses it.
  `CREATE TABLE IF NOT EXISTS site_crawls (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     status text NOT NULL,
     origin text NOT NULL,
     pages jsonb,
     data_key text,
     error text,
     requested_by text,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS site_crawls_created_idx ON site_crawls (project_id, created_at)`,
  // one review per row (counts: {pages, found, stillOpen, resolved})
  `CREATE TABLE IF NOT EXISTS site_reviews (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     trigger text NOT NULL,
     requested_by text,
     status text NOT NULL,
     origin text NOT NULL,
     crawl_id uuid,
     model_id text NOT NULL,
     summary text,
     counts jsonb,
     steps jsonb,
     input_tokens bigint NOT NULL DEFAULT 0,
     output_tokens bigint NOT NULL DEFAULT 0,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS site_reviews_created_idx ON site_reviews (project_id, created_at)`,
  // what reviews found; `key` matches a finding across reviews (rule:path for fixed checks, the finding's own id for
  // the agent's, which names it as previous_id when it sees it again)
  `CREATE TABLE IF NOT EXISTS site_findings (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     key text NOT NULL,
     review_id uuid NOT NULL,
     last_review_id uuid NOT NULL,
     category text NOT NULL,
     severity text NOT NULL,
     path text NOT NULL,
     title text NOT NULL,
     evidence text NOT NULL,
     suggestion text NOT NULL,
     before_text text,
     after_text text,
     impact int NOT NULL DEFAULT 0,
     source text NOT NULL,
     status text NOT NULL,
     status_by text,
     status_note text,
     status_at timestamptz,
     fix_run_id uuid,
     created_at timestamptz NOT NULL DEFAULT now(),
     last_seen_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS site_findings_status_idx ON site_findings (project_id, status)`,
  `CREATE INDEX ASYNC IF NOT EXISTS site_findings_key_idx ON site_findings (project_id, key)`,
  // AI search opportunities (source ai_search): the answers, questions and numbers a finding rests on (SiteFindingRefs)
  `ALTER TABLE site_findings ADD COLUMN IF NOT EXISTS refs jsonb`,

  // GDPR requests to delete or de-identify one person's data (lib/erasures.ts), carried out by the maintenance job.
  // The subject (user_id / anon_id), the pseudonym key (secret) and the resolved ids are cleared once it's done;
  // subject_hash (an HMAC) stays as the record that it was.
  `CREATE TABLE IF NOT EXISTS erasure_requests (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     mode text NOT NULL,
     user_id text,
     anon_id text,
     subject_hash text NOT NULL,
     requested_by text NOT NULL,
     status text NOT NULL,
     secret text,
     anon_ids jsonb,
     session_ids jsonb,
     shared_session_ids jsonb,
     progress jsonb,
     stalled_runs int NOT NULL DEFAULT 0,
     counts jsonb,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     completed_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS erasure_requests_subject_idx ON erasure_requests (project_id, subject_hash)`,
  `CREATE INDEX ASYNC IF NOT EXISTS erasure_requests_status_idx ON erasure_requests (status, created_at)`,
  // secret key for the server-to-server privacy API (handlers/privacy.ts), like upload_key
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS server_key text`,

  // Google Search Console (lib/searchConsole.ts): one connection per project. `credential` is the OAuth refresh token
  // or the service account's JSON key; it never leaves the backend. synced_through: newest day the recent refresh
  // has fetched; stored_from: oldest day of history fetched so far (newest first).
  `CREATE TABLE IF NOT EXISTS search_console (
     project_id uuid PRIMARY KEY,
     auth text NOT NULL,
     account text NOT NULL,
     credential text NOT NULL,
     site_url text,
     connected_by text NOT NULL,
     connected_at timestamptz NOT NULL DEFAULT now(),
     synced_through date,
     stored_from date,
     last_sync_at timestamptz,
     error text
   )`,
  // what Search Console counted per day (Pacific Time): for the whole property, per page (path), per query and page.
  // position is the average position of the row; sums weight it by impressions. synced_at finds rows a re-fetch dropped.
  `CREATE TABLE IF NOT EXISTS search_days (
     project_id uuid NOT NULL,
     day date NOT NULL,
     clicks int NOT NULL,
     impressions int NOT NULL,
     position double precision,
     synced_at timestamptz NOT NULL,
     PRIMARY KEY (project_id, day)
   )`,
  `CREATE TABLE IF NOT EXISTS search_pages (
     project_id uuid NOT NULL,
     day date NOT NULL,
     path text NOT NULL,
     clicks int NOT NULL,
     impressions int NOT NULL,
     position double precision,
     synced_at timestamptz NOT NULL,
     PRIMARY KEY (project_id, day, path)
   )`,
  `CREATE TABLE IF NOT EXISTS search_queries (
     project_id uuid NOT NULL,
     day date NOT NULL,
     query text NOT NULL,
     path text NOT NULL,
     clicks int NOT NULL,
     impressions int NOT NULL,
     position double precision,
     synced_at timestamptz NOT NULL,
     PRIMARY KEY (project_id, day, query, path)
   )`,
  // Google Ads (lib/googleAds/*): one connection per project, through the install's Google OAuth client. `credential`
  // is the refresh token (it can change budgets: it never leaves the backend). customer_id is null until an account
  // is picked; login_customer_id is the manager account it is reached through.
  `CREATE TABLE IF NOT EXISTS google_ads_connections (
     project_id uuid PRIMARY KEY,
     account text NOT NULL,
     credential text NOT NULL,
     customer_id text,
     login_customer_id text,
     account_name text,
     currency text,
     time_zone text,
     test_account boolean NOT NULL DEFAULT false,
     connected_by text NOT NULL,
     connected_at timestamptz NOT NULL DEFAULT now(),
     error text
   )`,
  // what plans aim for: the monthly budget (micros of the account's currency), the goals and the owner's instructions.
  // Kept when the account is disconnected or changed.
  `CREATE TABLE IF NOT EXISTS google_ads_settings (
     project_id uuid PRIMARY KEY,
     monthly_budget_micros bigint,
     goal_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
     instructions text NOT NULL DEFAULT '',
     updated_by text,
     updated_at timestamptz
   )`,
  // budget plans: one agent run each. `snapshot` is the campaign data the agent saw, `month` the month's numbers then.
  `CREATE TABLE IF NOT EXISTS google_ads_plans (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     status text NOT NULL,
     trigger text NOT NULL,
     requested_by text NOT NULL,
     customer_id text,
     model_id text NOT NULL,
     currency text,
     monthly_budget_micros bigint,
     month jsonb,
     snapshot jsonb,
     summary text,
     error text,
     steps jsonb NOT NULL DEFAULT '[]'::jsonb,
     input_tokens bigint NOT NULL DEFAULT 0,
     output_tokens bigint NOT NULL DEFAULT 0,
     cost_usd double precision,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS google_ads_plans_created_idx ON google_ads_plans (project_id, created_at)`,
  // the changes a plan proposes, and what happened to each: `before`/`after` are daily budgets in micros (kind budget).
  // target: the budget id (kind budget) or campaign id (pause/enable); a plan proposes one change per target.
  `CREATE TABLE IF NOT EXISTS google_ads_changes (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     plan_id uuid NOT NULL,
     seq int NOT NULL,
     kind text NOT NULL,
     target text NOT NULL,
     campaigns jsonb NOT NULL,
     before_micros bigint,
     after_micros bigint,
     reason text NOT NULL,
     expected text,
     status text NOT NULL,
     error text,
     applied_by text,
     applied_at timestamptz,
     undone_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS google_ads_changes_plan_idx ON google_ads_changes (project_id, plan_id)`,

  // Lighthouse (lib/lighthouse.ts): per-project settings, the pages to audit and each page's latest report per device.
  // Every run is also a row of the `lighthouse` raw table (the history). targets_at: when the top pages were last picked.
  `CREATE TABLE IF NOT EXISTS lighthouse_settings (
     project_id uuid PRIMARY KEY,
     enabled boolean NOT NULL DEFAULT false,
     top_pages int NOT NULL DEFAULT 5,
     schedule text NOT NULL DEFAULT 'daily',
     form_factors jsonb,
     exclude jsonb,
     targets_at timestamptz,
     updated_by text,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // source 'top' (picked from traffic, replaced as traffic changes) or 'pinned' (added by an owner). redirect_to: a top
  // page that redirected to another path when audited (a sign-in page, say); it's skipped from then on.
  // started_at after last_run_at: being audited, or the run died with its Lambda (reported as failed, not retried).
  `CREATE TABLE IF NOT EXISTS lighthouse_pages (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     url text NOT NULL,
     path text NOT NULL,
     source text NOT NULL,
     views int,
     redirect_to text,
     requested_at timestamptz,
     started_at timestamptz,
     last_run_at timestamptz,
     created_by text,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE TABLE IF NOT EXISTS lighthouse_reports (
     project_id uuid NOT NULL,
     page_id uuid NOT NULL,
     form_factor text NOT NULL,
     ran_at timestamptz NOT NULL,
     final_url text,
     scores jsonb NOT NULL,
     metrics jsonb NOT NULL,
     audits jsonb NOT NULL,
     error text,
     PRIMARY KEY (project_id, page_id, form_factor)
   )`,
  // AI search (lib/aiSearch/): monitoring what AI assistants answer about a project. Per project: on or off, the brand
  // and competitors to look for, which provider models to ask, when, and an optional dollar cap (month_spent_usd is
  // its ledger for `month`, YYYY-MM UTC). No row: never set up.
  `CREATE TABLE IF NOT EXISTS ai_search_settings (
     project_id uuid PRIMARY KEY,
     enabled boolean NOT NULL DEFAULT false,
     brand text,
     aliases jsonb,
     domains jsonb,
     description text,
     markets jsonb,
     languages jsonb,
     location jsonb,
     segments text,
     competitors jsonb,
     providers jsonb,
     schedule text NOT NULL DEFAULT 'off',
     weekday int NOT NULL DEFAULT 1,
     hour int NOT NULL DEFAULT 6,
     tz text NOT NULL DEFAULT 'UTC',
     last_slot timestamptz,
     project_cap_usd double precision,
     month text,
     month_spent_usd double precision NOT NULL DEFAULT 0,
     suspended_at timestamptz,
     suspended_reason text,
     updated_by text,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // filling in a project's AI search Setup with one provider's web search answer (lib/aiSearch/autofill.ts): input
  // {brand, domains, competitors}; result {brand, competitors, sources}; reserved/reserved_usd: what the call holds of
  // the provider budget and the project cap until it's settled
  `CREATE TABLE IF NOT EXISTS ai_search_autofills (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     status text NOT NULL,
     provider text NOT NULL,
     model text NOT NULL,
     input jsonb NOT NULL,
     result jsonb,
     error text,
     reserved double precision,
     reserved_usd double precision,
     cost_usd double precision,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  // one row per provider the install has a key for (admins). The key is in Secrets Manager (ai-search/<provider>), only
  // its last 4 characters here. A monthly budget is required: budget_limit in budget_unit ('usd' or 'tokens'), with
  // month_used its ledger for `month` (YYYY-MM UTC); alerts_sent: the alert_at shares already notified that month.
  `CREATE TABLE IF NOT EXISTS ai_search_providers (
     provider text PRIMARY KEY,
     enabled boolean NOT NULL DEFAULT true,
     models jsonb NOT NULL,
     budget_unit text NOT NULL,
     budget_limit double precision NOT NULL,
     month text,
     month_used double precision NOT NULL DEFAULT 0,
     alert_at jsonb,
     alerts_sent jsonb,
     suspended_at timestamptz,
     suspended_reason text,
     key_hint text,
     key_set_by text,
     key_set_at timestamptz,
     updated_by text,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // the questions a project asks the providers
  `CREATE TABLE IF NOT EXISTS ai_search_prompts (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     text text NOT NULL,
     topic text,
     language text,
     market text,
     enabled boolean NOT NULL DEFAULT true,
     source text NOT NULL,
     rationale text,
     deleted_at timestamptz,
     created_by text,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  // a batch of executions: one scheduled slot (id derived from the slot, so it's created once) or one Run now
  `CREATE TABLE IF NOT EXISTS ai_search_runs (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     trigger text NOT NULL,
     requested_by text,
     status text NOT NULL,
     counts jsonb,
     cost_usd double precision,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  // one prompt asked of one provider model in a run (id derived from run, prompt, provider and model, so a redelivered
  // message finds it). error is sanitized (lib/aiSearch/redact.ts); raw_key: the gzipped provider response in S3.
  `CREATE TABLE IF NOT EXISTS ai_search_executions (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     run_id uuid NOT NULL,
     prompt_id uuid NOT NULL,
     provider text NOT NULL,
     model text NOT NULL,
     status text NOT NULL,
     attempts int NOT NULL DEFAULT 0,
     reserved double precision,
     reserved_usd double precision,
     cost_usd double precision,
     input_tokens bigint,
     output_tokens bigint,
     search_calls int,
     error_code text,
     error text,
     raw_key text,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  // a request for suggested questions (lib/aiSearch/suggest.ts), with what the model suggested and each one's state
  // (open, accepted, rejected); the cost is reserved against the project's cap (reserved_usd) and settled when done
  `CREATE TABLE IF NOT EXISTS ai_search_suggestions (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     status text NOT NULL,
     requested_by text,
     model_id text,
     count int NOT NULL,
     inputs jsonb,
     suggestions jsonb,
     dropped int,
     reserved_usd double precision,
     reserved_month text,
     input_tokens bigint,
     output_tokens bigint,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  // model-assisted analysis of each run's answers (lib/aiSearch/analysis.ts), off unless an owner turns it on
  `ALTER TABLE ai_search_settings ADD COLUMN IF NOT EXISTS classify boolean`,
  // analysing answers again (kind 'range': from the stored raw responses, with the settings of now) or classifying a
  // run's answers (kind 'run'); one runs at a time per project, resuming from cursor when its function runs out of time
  `CREATE TABLE IF NOT EXISTS ai_search_analyses (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     kind text NOT NULL,
     status text NOT NULL,
     requested_by text,
     run_id uuid,
     range_from timestamptz,
     range_to timestamptz,
     classify boolean NOT NULL,
     model_id text,
     counts jsonb,
     cursor_ts timestamptz,
     cursor_id text,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     beat_at timestamptz,
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS ai_search_analyses_status_idx ON ai_search_analyses (status)`,
  `CREATE INDEX ASYNC IF NOT EXISTS ai_search_runs_created_idx ON ai_search_runs (project_id, created_at)`,
  `CREATE INDEX ASYNC IF NOT EXISTS ai_search_executions_run_idx ON ai_search_executions (project_id, run_id)`,
  // when the monitor handed a finished run's opportunity checks over (lib/aiSearch/opportunities.ts)
  `ALTER TABLE ai_search_runs ADD COLUMN IF NOT EXISTS checked_at timestamptz`,
  // when a GitHub Agent pull request was merged (GitHub's merged_at), and what happened to a site finding after its
  // pull request was merged: when it was deployed, and later the before/after measurement (lib/aiSearch/outcomes.ts)
  `ALTER TABLE fix_runs ADD COLUMN IF NOT EXISTS pr_merged_at timestamptz`,
  `ALTER TABLE site_findings ADD COLUMN IF NOT EXISTS outcome jsonb`,
  // suggested competitors (lib/aiSearch/competitorScan.ts): whether to look for them after each run (NULL: on); when the
  // monitor handed a finished run's scan over, and how it ended (AiCompetitorScan without runId)
  `ALTER TABLE ai_search_settings ADD COLUMN IF NOT EXISTS suggest_competitors boolean`,
  `ALTER TABLE ai_search_runs ADD COLUMN IF NOT EXISTS scanned_at timestamptz`,
  `ALTER TABLE ai_search_runs ADD COLUMN IF NOT EXISTS scan jsonb`,
  // one row per business an answer named that isn't the brand or a competitor in Setup (id derived from its normalized
  // name, so a later run finds the same row): what the latest run that named it said, and whether it's open, added or
  // dismissed
  `CREATE TABLE IF NOT EXISTS ai_search_competitor_suggestions (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     aliases jsonb,
     domains jsonb,
     answers int NOT NULL,
     total int NOT NULL,
     evidence jsonb,
     run_id uuid NOT NULL,
     status text NOT NULL,
     decided_by text,
     decided_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     seen_at timestamptz NOT NULL,
     PRIMARY KEY (project_id, id)
   )`,
  // why competitors are cited (lib/aiSearch/competitorCrawl.ts): one row per crawl an owner started; result is the
  // pages read, their sites' signals and the model's reasons (AiCompetitorCrawl's questions, pages, sites, reasons)
  `CREATE TABLE IF NOT EXISTS ai_search_competitor_crawls (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     competitor_id text NOT NULL,
     status text NOT NULL,
     requested_by text,
     window_from timestamptz NOT NULL,
     window_to timestamptz NOT NULL,
     result jsonb,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,

  // the architecture map (lib/topology.ts): which span attribute splits a kind of dependency into nodes, e.g.
  // aws.s3.bucket for 'rpc:aws-api:S3' (one node per bucket)
  `CREATE TABLE IF NOT EXISTS topology_groups (
     project_id uuid NOT NULL,
     dep_type text NOT NULL,
     attribute text NOT NULL,
     updated_by text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, dep_type)
   )`,

  // the architecture map (lib/topology.ts): nodes hidden until they're discovered again (traffic after hidden_at)
  `CREATE TABLE IF NOT EXISTS topology_hidden (
     project_id uuid NOT NULL,
     node_id text NOT NULL,
     hidden_by text NOT NULL,
     hidden_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, node_id)
   )`,

  // outreach (lib/outreach.ts): a project's Buffer connection. The API key is a secret (buffer/<project id>), only its
  // last 4 characters here; organizations: [{id, name}] of the Buffer account at the last check
  `CREATE TABLE IF NOT EXISTS buffer_connections (
     project_id uuid PRIMARY KEY,
     key_hint text NOT NULL,
     account_id text NOT NULL,
     account_email text,
     account_name text,
     organizations jsonb NOT NULL DEFAULT '[]',
     organization_id text,
     connected_by text NOT NULL,
     connected_at timestamptz NOT NULL DEFAULT now(),
     checked_at timestamptz NOT NULL DEFAULT now(),
     error text
   )`,
  // outreach settings, apart from the connection so they survive reconnecting: post_mode 'draft' | 'queue';
  // channel_ids: the Buffer channels outreach may post to
  `CREATE TABLE IF NOT EXISTS outreach_settings (
     project_id uuid PRIMARY KEY,
     post_mode text NOT NULL DEFAULT 'draft',
     channel_ids jsonb NOT NULL DEFAULT '[]',
     updated_by text,
     updated_at timestamptz
   )`,
  // suggested posts (lib/outreachPosts.ts): one row per batch the model wrote. finding_ids: the findings it was given;
  // channels: [{id, name, service}] as chosen when it started (the run doesn't call Buffer)
  `CREATE TABLE IF NOT EXISTS outreach_batches (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     status text NOT NULL,
     requested_by text,
     model_id text,
     finding_ids jsonb NOT NULL DEFAULT '[]',
     channels jsonb NOT NULL DEFAULT '[]',
     posts int,
     dropped int,
     input_tokens bigint,
     output_tokens bigint,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  // one post for one channel; posts with the same suggestion_id are one idea. status open | sending | sent | dismissed;
  // link: the site URL added after the text when it's sent
  `CREATE TABLE IF NOT EXISTS outreach_posts (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     batch_id uuid NOT NULL,
     suggestion_id uuid NOT NULL,
     finding_id uuid,
     finding_title text,
     finding_path text,
     angle text NOT NULL,
     rationale text NOT NULL,
     channel_id text NOT NULL,
     channel_name text NOT NULL,
     service text NOT NULL,
     text text NOT NULL,
     link text,
     status text NOT NULL,
     error text,
     buffer_post_id text,
     sent_as text,
     sent_by text,
     sent_at timestamptz,
     edited_by text,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  // automatic outreach (lib/outreachPosts.ts): auto 'off' | 'review' | 'buffer' (write posts after each AI search
  // check; 'buffer' also sends them), per_week: at most this many automatic posts per channel in 7 days.
  // A batch's trigger: 'manual' | 'auto'
  `ALTER TABLE outreach_settings ADD COLUMN IF NOT EXISTS auto text`,
  `ALTER TABLE outreach_settings ADD COLUMN IF NOT EXISTS per_week int`,
  `ALTER TABLE outreach_batches ADD COLUMN IF NOT EXISTS trigger text`,
  // the post builder (lib/outreachBuilder.ts): kind 'findings' | 'angles' | 'compose'; brief: OutreachBrief;
  // angles: OutreachAngle[] once an 'angles' batch is done
  `ALTER TABLE outreach_batches ADD COLUMN IF NOT EXISTS kind text`,
  `ALTER TABLE outreach_batches ADD COLUMN IF NOT EXISTS brief jsonb`,
  `ALTER TABLE outreach_batches ADD COLUMN IF NOT EXISTS angles jsonb`,
  // Google Search and Google Ads topics (lib/outreachTopics.ts): topics: the snapshots a batch was given;
  // topic_key: what a post was written from (the finding's id, or e.g. search:rising_query:/path), for the 30-day
  // repeat rule; topic_source: ai_search | google_search | google_ads
  `ALTER TABLE outreach_batches ADD COLUMN IF NOT EXISTS topics jsonb`,
  // why posts (or angles) were left out: OutreachDropReason[] (null: none recorded, e.g. batches from before)
  `ALTER TABLE outreach_batches ADD COLUMN IF NOT EXISTS drop_reasons jsonb`,
  `ALTER TABLE outreach_posts ADD COLUMN IF NOT EXISTS topic_key text`,
  `ALTER TABLE outreach_posts ADD COLUMN IF NOT EXISTS topic_source text`,
  // the language posts are written in (a language tag; null: automatic)
  `ALTER TABLE outreach_settings ADD COLUMN IF NOT EXISTS language text`,
  // post images (lib/outreachImages.ts): images 'auto' | 'off'; image: OutreachImage; image_status 'rendering' |
  // 'failed'; image_request: the ImageSpec being rendered
  `ALTER TABLE outreach_settings ADD COLUMN IF NOT EXISTS images text`,
  // the chosen organization's channels as Buffer last listed them (outreach.ts): read from here, so pages don't
  // spend the account's Buffer API requests; they're listed again on Refresh and when the organization changes
  `ALTER TABLE buffer_connections ADD COLUMN IF NOT EXISTS channels jsonb`,
  `ALTER TABLE buffer_connections ADD COLUMN IF NOT EXISTS channels_org text`,
  `ALTER TABLE buffer_connections ADD COLUMN IF NOT EXISTS channels_at timestamptz`,
  // the tone of voice owners describe for outreach posts (free text; null: none)
  `ALTER TABLE outreach_settings ADD COLUMN IF NOT EXISTS tone text`,
  // the networks (linkedin, twitter, …) outreach writes drafts for while Buffer isn't connected; a post for one is
  // matched to a chosen Buffer channel on that network when it's sent
  `ALTER TABLE outreach_settings ADD COLUMN IF NOT EXISTS networks jsonb`,
  // where outreach's tone of voice comes from: 'own' (the tone column) or 'context' (the company context's voice files)
  `ALTER TABLE outreach_settings ADD COLUMN IF NOT EXISTS tone_source text`,
  `ALTER TABLE outreach_posts ADD COLUMN IF NOT EXISTS image jsonb`,
  `ALTER TABLE outreach_posts ADD COLUMN IF NOT EXISTS image_status text`,
  `ALTER TABLE outreach_posts ADD COLUMN IF NOT EXISTS image_error text`,
  `ALTER TABLE outreach_posts ADD COLUMN IF NOT EXISTS image_request jsonb`,
  // what a sent post's link brought to the site (lib/outreachStats.ts), the highest counts seen, so they outlive raw
  // retention: {visits, bounced, goals: {goalId: sessions}}
  `ALTER TABLE outreach_posts ADD COLUMN IF NOT EXISTS site jsonb`,
  // company context (lib/companyContext/): the repository a project keeps it in (read and written through the GitHub
  // Agent's app), and its files as last read: docs (ContextDoc[]) of commit head_sha. checked_at: when GitHub was last
  // asked whether the branch moved (at most every few minutes, before content is written). write_mode 'commit' | 'pr'
  `CREATE TABLE IF NOT EXISTS company_context (
     project_id uuid PRIMARY KEY,
     repo text NOT NULL,
     branch text,
     root_path text,
     write_mode text NOT NULL,
     read_branch text,
     head_sha text,
     docs jsonb,
     truncated boolean NOT NULL DEFAULT false,
     synced_at timestamptz,
     checked_at timestamptz,
     error text,
     updated_by text,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // cookieless visits (lib/cookieless.ts): page loads of a cookieless SDK joined into one visit. A random salt per UTC
  // day keys the browser fingerprints; salts, mappings and visits are deleted after two days (maintenance).
  `CREATE TABLE IF NOT EXISTS cookieless_salts (
     day text PRIMARY KEY,
     salt text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  // a fingerprint's latest visit: its ids, the page load that last joined it (raw_anon) and its latest page paths
  `CREATE TABLE IF NOT EXISTS cookieless_visitors (
     project_id uuid NOT NULL,
     fingerprint text NOT NULL,
     anon_id text NOT NULL,
     session_id text NOT NULL,
     raw_anon text,
     pages jsonb,
     last_seen timestamptz NOT NULL,
     PRIMARY KEY (project_id, fingerprint)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS cookieless_visitors_seen_idx ON cookieless_visitors (last_seen)`,
  // what each page load (the SDK's session id, raw_session) became: the ids of its visit
  `CREATE TABLE IF NOT EXISTS cookieless_sessions (
     project_id uuid NOT NULL,
     raw_session text NOT NULL,
     anon_id text NOT NULL,
     session_id text NOT NULL,
     fingerprint text NOT NULL,
     created_at timestamptz NOT NULL,
     PRIMARY KEY (project_id, raw_session)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS cookieless_sessions_created_idx ON cookieless_sessions (created_at)`,
  // Instant Demo (lib/demos.ts, docs/instant-demo.md): a demo is a temporary project that expires (the maintenance job
  // deletes it like any deleted project), and a run of simulated visitors that fills it. Runs are kept after their
  // project is gone, for the rate limits and the cost accounting, and deleted after 35 days.
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS expires_at timestamptz`,
  `CREATE INDEX ASYNC IF NOT EXISTS projects_expires_idx ON projects (expires_at)`,
  `CREATE TABLE IF NOT EXISTS demo_runs (
     id uuid PRIMARY KEY,
     project_id uuid NOT NULL,
     url text,
     host text NOT NULL,
     ip_hash text NOT NULL,
     status text NOT NULL,
     outcome text,
     secret_hash text NOT NULL,
     progress jsonb,
     result jsonb,
     error text,
     cost_usd double precision,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     first_data_at timestamptz,
     finished_at timestamptz
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS demo_runs_ip_idx ON demo_runs (ip_hash, created_at)`,
  `CREATE INDEX ASYNC IF NOT EXISTS demo_runs_host_idx ON demo_runs (host, created_at)`,
  `CREATE INDEX ASYNC IF NOT EXISTS demo_runs_created_idx ON demo_runs (created_at)`,
  `CREATE INDEX ASYNC IF NOT EXISTS demo_runs_project_idx ON demo_runs (project_id)`,
  // published Website Experience Reports (lib/demo/publish.ts): a sanitized snapshot and its share card, kept after
  // the demo's project is gone, until expires_at (30 days)
  `CREATE TABLE IF NOT EXISTS demo_reports (
     id text PRIMARY KEY,
     run_id uuid NOT NULL,
     project_id uuid NOT NULL,
     host text NOT NULL,
     report jsonb NOT NULL,
     card_png text,
     created_at timestamptz NOT NULL DEFAULT now(),
     expires_at timestamptz NOT NULL
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS demo_reports_project_idx ON demo_reports (project_id)`,
  `CREATE INDEX ASYNC IF NOT EXISTS demo_reports_expires_idx ON demo_reports (expires_at)`,
  // a demo shared as a replay (lib/demo/share.ts): the kiosk whose token only replays the run, at most one per demo
  `CREATE TABLE IF NOT EXISTS demo_shares (
     project_id uuid NOT NULL,
     kiosk_id uuid NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, kiosk_id)
   )`,
  // the share's public address (/s/<id>, its link preview) and the preview's card, drawn on its first request
  `ALTER TABLE demo_shares ADD COLUMN IF NOT EXISTS id text`,
  `ALTER TABLE demo_shares ADD COLUMN IF NOT EXISTS card_png text`,
  `CREATE INDEX ASYNC IF NOT EXISTS demo_shares_id_idx ON demo_shares (id)`,
  `ALTER TABLE demo_runs ADD COLUMN IF NOT EXISTS screenshot text`,
  // Workspaces mode (lib/tenancy.ts, lib/workspaces.ts): a team's projects and people. `limits` (WorkspaceLimits,
  // null = none) is set by the platform's admins or a billing service through the platform API; `usage` is this
  // month's volume (lib/limits.ts); `billing` is what that service wants shown (plan name, status), opaque to WGO.
  `CREATE TABLE IF NOT EXISTS workspaces (
     id uuid PRIMARY KEY,
     name text NOT NULL,
     limits jsonb,
     usage jsonb,
     paused_reason text,
     billing jsonb,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS workspace_members (
     workspace_id uuid NOT NULL,
     email text NOT NULL,
     role text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (workspace_id, email)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS workspace_members_email_idx ON workspace_members (email)`,
  `CREATE TABLE IF NOT EXISTS workspace_invites (
     id uuid PRIMARY KEY,
     workspace_id uuid NOT NULL,
     email text NOT NULL,
     role text NOT NULL,
     invited_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     expires_at timestamptz NOT NULL
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS workspace_invites_email_idx ON workspace_invites (email)`,
  `CREATE INDEX ASYNC IF NOT EXISTS workspace_invites_workspace_idx ON workspace_invites (workspace_id)`,
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS workspace_id uuid`,
  // the terms of service (TermsUrl) its creator (created_by) agreed to, and when; null when the install asks for none
  `ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS terms_url text`,
  `ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz`,
  `CREATE INDEX ASYNC IF NOT EXISTS projects_workspace_idx ON projects (workspace_id)`,

  // Competitor watch (lib/competitors/): when competitors are checked, and the most the model may cost a month
  `CREATE TABLE IF NOT EXISTS competitor_watch_settings (
     project_id uuid PRIMARY KEY,
     schedule text NOT NULL DEFAULT 'weekly',
     weekday integer NOT NULL DEFAULT 1,
     monthday integer NOT NULL DEFAULT 1,
     hour integer NOT NULL DEFAULT 7,
     tz text NOT NULL DEFAULT 'UTC',
     max_pages integer NOT NULL DEFAULT 12,
     cap_usd double precision,
     last_slot timestamptz,
     updated_by text,
     updated_at timestamptz
   )`,
  // the competitors a project watches; status 'removed' keeps one that came from AI search from coming back
  `CREATE TABLE IF NOT EXISTS competitors (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     origin text NOT NULL,
     source text NOT NULL,
     ai_competitor_id text,
     focus text,
     paths jsonb,
     status text NOT NULL DEFAULT 'watching',
     added_by text,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  // one report: a check of every watched competitor, and the model's digest across them
  `CREATE TABLE IF NOT EXISTS competitor_reports (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     trigger text NOT NULL,
     requested_by text,
     status text NOT NULL,
     digest jsonb,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  // one competitor's check: the pages read (their texts are in storage, data_key), the ledger after it (state) and
  // what changed since the competitor's previous check
  `CREATE TABLE IF NOT EXISTS competitor_checks (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     report_id uuid NOT NULL,
     competitor_id uuid NOT NULL,
     status text NOT NULL,
     baseline boolean NOT NULL DEFAULT false,
     pages jsonb,
     state jsonb,
     changes jsonb,
     data_key text,
     skipped text,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS competitor_checks_report_idx ON competitor_checks (project_id, report_id)`,
  `CREATE INDEX ASYNC IF NOT EXISTS competitor_checks_competitor_idx ON competitor_checks (project_id, competitor_id, created_at)`,
  // suggested competitors: one row per batch, its suggestions (CompetitorSuggestion[]) with their decisions
  `CREATE TABLE IF NOT EXISTS competitor_suggestions (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     status text NOT NULL,
     requested_by text,
     suggestions jsonb,
     dropped integer NOT NULL DEFAULT 0,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  // what "Where you stand" compares on (lib/competitors/compare.ts): the project's topics, in the owners' order
  `CREATE TABLE IF NOT EXISTS competitor_topics (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     description text,
     source text NOT NULL,
     position integer NOT NULL DEFAULT 0,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  // one comparison of the brand and its competitors on the topics: the inputs it saw (topics_hash, ledgers: competitor
  // id -> check id) tell whether it's stale; standings is TopicStanding[]
  `CREATE TABLE IF NOT EXISTS competitor_comparisons (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     trigger text NOT NULL,
     requested_by text,
     status text NOT NULL,
     suggest boolean NOT NULL DEFAULT false,
     topics_hash text,
     ledgers jsonb,
     standings jsonb,
     cost_usd double precision,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  // executive summaries (lib/summaries/): a saved SummaryConfig, its schedule (as site_review_settings; last_slot: the
  // latest slot it ran for), who's emailed after scheduled runs (recipients: emails of project members) and the dashboard
  // the emails link to (dashboard_url: the origin it was last saved from)
  `CREATE TABLE IF NOT EXISTS summaries (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     config jsonb NOT NULL,
     schedule text NOT NULL DEFAULT 'off',
     weekday int NOT NULL DEFAULT 1,
     monthday int NOT NULL DEFAULT 1,
     hour int NOT NULL DEFAULT 7,
     recipients jsonb,
     last_slot timestamptz,
     dashboard_url text,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  // one run of a summary: the SummaryReport it computed (config: the SummaryConfig it ran with; headline: its first KPIs,
  // for lists without reading the report), kept for the latest 52 runs
  `CREATE TABLE IF NOT EXISTS summary_runs (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     summary_id uuid NOT NULL,
     trigger text NOT NULL,
     status text NOT NULL,
     requested_by text,
     period_from timestamptz NOT NULL,
     period_to timestamptz NOT NULL,
     config jsonb,
     report jsonb,
     headline jsonb,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS summary_runs_summary_idx ON summary_runs (project_id, summary_id, created_at)`,
  // feature flags and experiments the browser SDK applies to the project's site (lib/flags.ts): kind 'flag' |
  // 'experiment'; variants, rules, audience, pages and goals are the FlagInput JSON; `salt` hashes private rule values
  // in the public config
  `CREATE TABLE IF NOT EXISTS flags (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     key text NOT NULL,
     kind text NOT NULL,
     name text NOT NULL,
     description text,
     status text NOT NULL,
     pages jsonb NOT NULL,
     variants jsonb NOT NULL,
     rules jsonb NOT NULL,
     audience jsonb NOT NULL,
     unit text NOT NULL,
     goals jsonb NOT NULL,
     winner text,
     salt text NOT NULL,
     started_at timestamptz,
     ended_at timestamptz,
     created_by text NOT NULL,
     updated_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS flags_key_idx ON flags (project_id, key)`,
  // datasets: data other systems send (lib/datasets/). The records live as Parquet in the data bucket
  // (datasets/project_id=…/dataset=<id>/); this row is the table's name, how records are keyed (key_fields, a JSON
  // list of dotted paths; [] = by content) and the columns discovered so far (DatasetColumn[]). schema_version goes
  // up with every change of columns, so concurrent imports that each add columns don't overwrite each other.
  `CREATE TABLE IF NOT EXISTS datasets (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     name text NOT NULL,
     description text,
     key_fields jsonb NOT NULL,
     columns jsonb NOT NULL,
     schema_version int NOT NULL DEFAULT 0,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS datasets_name_idx ON datasets (project_id, name)`,
  // secret key of the systems that send records to datasets (POST /import/v1/{dataset}), like upload_key
  `ALTER TABLE projects ADD COLUMN IF NOT EXISTS import_key text`,
  // attribute names (jwt.email, header.x-tenant) the visual editor saw on the site, for the rule builder's autocomplete;
  // never their values
  `CREATE TABLE IF NOT EXISTS flag_attributes (
     project_id uuid NOT NULL,
     name text NOT NULL,
     last_seen timestamptz NOT NULL,
     PRIMARY KEY (project_id, name)
   )`,
  // MCP (lib/mcpGrants.ts). The OAuth clients AI assistants registered in the Cognito user pool through /mcp/register
  // (source 'own': with WGO itself, not in the user pool; 'wgo': WGO registered it in the Cognito user pool, until
  // 2026-12; name and redirect URIs from the registration) or before WGO did the registering (source 'legacy':
  // filled in when first seen; created_at is then when WGO first saw it). Unapproved ones are deleted after a while.
  `CREATE TABLE IF NOT EXISTS mcp_clients (
     client_id text PRIMARY KEY,
     name text,
     redirect_uris jsonb,
     source text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  // a person's approval of one assistant (consent page): which workspaces it may read (Workspaces mode) or all their
  // projects (all_projects). MCP requests without one get 401, which sends the assistant through the consent page.
  `CREATE TABLE IF NOT EXISTS mcp_grants (
     client_id text NOT NULL,
     email text NOT NULL,
     workspace_ids jsonb NOT NULL,
     all_projects boolean NOT NULL,
     client_name text,
     redirect_uri text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     last_used_at timestamptz,
     PRIMARY KEY (client_id, email)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS mcp_grants_email_idx ON mcp_grants (email)`,
  // registrations per source IP ('*': all of them) per hour, to rate-limit /mcp/register
  `CREATE TABLE IF NOT EXISTS mcp_registrations (
     ip text NOT NULL,
     hour timestamptz NOT NULL,
     n int NOT NULL,
     PRIMARY KEY (ip, hour)
   )`,
  // a workspace's MCP switch (owners and admins): null or true = on, false = off
  `ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS mcp_enabled boolean`,
  // public dashboard links (lib/dashboardShares.ts): one per dashboard. The token is the link's secret; it's kept
  // readable (like kiosk tokens) so members can copy the link again. It opens that one dashboard and nothing else.
  `CREATE TABLE IF NOT EXISTS dashboard_shares (
     project_id uuid NOT NULL,
     dashboard_id uuid NOT NULL,
     token text NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     last_viewed_at timestamptz,
     PRIMARY KEY (project_id, dashboard_id)
   )`,
  `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS dashboard_shares_token_idx ON dashboard_shares (token)`,
  // Agent workspace (lib/devSessions/): one row per development session. `seq` is its last event's number; every change
  // updates this row in the same transaction, so writers of one session are put in order. `version` covers title, idea
  // and summary (optimistic concurrency). claim_*: a dispatch on its way to the GitHub Agent; dispatch_key: what the last
  // one was for, so a retried request starts nothing; run_mark: the runs' state last written to the timeline.
  `CREATE TABLE IF NOT EXISTS dev_sessions (
     project_id uuid NOT NULL,
     id uuid NOT NULL,
     title text NOT NULL,
     idea text NOT NULL,
     status text NOT NULL,
     summary text,
     summary_by text,
     summary_agent text,
     summary_at timestamptz,
     summary_seq int,
     version int NOT NULL DEFAULT 1,
     seq int NOT NULL DEFAULT 0,
     contributors jsonb,
     created_by text NOT NULL,
     created_agent text,
     created_at timestamptz NOT NULL,
     updated_by text,
     updated_agent text,
     updated_at timestamptz NOT NULL,
     last_agent_at timestamptz,
     claim_id uuid,
     claim_at timestamptz,
     dispatched_at timestamptz,
     dispatch_key text,
     dispatch_run uuid,
     run_mark text,
     PRIMARY KEY (project_id, id)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS dev_sessions_updated_idx ON dev_sessions (project_id, updated_at)`,
  // a session's requirements, decisions, options, questions and references as they are now
  `CREATE TABLE IF NOT EXISTS dev_session_items (
     project_id uuid NOT NULL,
     session_id uuid NOT NULL,
     id uuid NOT NULL,
     seq int NOT NULL,
     type text NOT NULL,
     text text NOT NULL,
     detail text,
     state text NOT NULL,
     for_agent boolean NOT NULL DEFAULT false,
     reference jsonb,
     created_by text,
     created_agent text,
     created_at timestamptz NOT NULL,
     updated_by text,
     updated_agent text,
     updated_at timestamptz NOT NULL,
     PRIMARY KEY (project_id, session_id, id)
   )`,
  // a session's timeline: append-only, also the record of who changed what (every summary and earlier text stays here)
  `CREATE TABLE IF NOT EXISTS dev_session_events (
     project_id uuid NOT NULL,
     session_id uuid NOT NULL,
     seq int NOT NULL,
     kind text NOT NULL,
     text text NOT NULL,
     speaker text,
     item_id uuid,
     data jsonb,
     author text,
     agent text,
     dedupe_key text,
     created_at timestamptz NOT NULL,
     PRIMARY KEY (project_id, session_id, seq)
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS dev_session_events_time_idx ON dev_session_events (project_id, created_at)`,
  // who sees a session: 'project' = every member; anything else = only its creator (created_by), which is how it starts
  `ALTER TABLE dev_sessions ADD COLUMN IF NOT EXISTS visibility text`,
  // authorization codes and tokens WGO issues to AI assistants (lib/mcp/oauth.ts). hash = SHA-256 of the code or token,
  // which isn't stored; family = everything that came from one approval on the consent page, revoked together
  `CREATE TABLE IF NOT EXISTS mcp_codes (
     hash text PRIMARY KEY,
     client_id text NOT NULL,
     email text NOT NULL,
     username text NOT NULL,
     resource text NOT NULL,
     redirect_uri text NOT NULL,
     challenge text NOT NULL,
     family uuid NOT NULL,
     expires_at timestamptz NOT NULL,
     used_at timestamptz
   )`,
  // kind 'access' or 'refresh'; rotated_at = when a refresh token was replaced
  `CREATE TABLE IF NOT EXISTS mcp_tokens (
     hash text PRIMARY KEY,
     kind text NOT NULL,
     family uuid NOT NULL,
     client_id text NOT NULL,
     email text NOT NULL,
     username text NOT NULL,
     resource text NOT NULL,
     expires_at timestamptz NOT NULL,
     rotated_at timestamptz
   )`,
  `CREATE INDEX ASYNC IF NOT EXISTS mcp_tokens_family_idx ON mcp_tokens (family)`,
  `CREATE INDEX ASYNC IF NOT EXISTS mcp_tokens_client_idx ON mcp_tokens (client_id, email)`,
];
