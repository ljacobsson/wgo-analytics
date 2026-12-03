# AI Search Visibility: implementation plan

Status: draft for review (2026-12-03). Nothing in this document is implemented yet.

This plan maps the AI Search Visibility brief (AI referral analytics, AI search monitoring, response analysis,
opportunities, agents, MCP) onto the WGO repository as it is today. It names the code to reuse, the changes each
phase needs and a sequence of small pull requests. Section 12 lists the decisions to make before work starts.

---

## 0. Summary

- **Phase 1 (AI traffic attribution) needs no new infrastructure and no schema change to raw events.** Referrer
  URLs and `utm_*` columns are already stored per pageview. AI sources can be classified at query time, the same way
  `GOOGLE_SQL` (organic Google) and `HUMAN_SQL` (bots) work today. Classification then applies to all stored history,
  and a registry update fixes past data too.
- **Monitoring (Phase 2+) should follow the Lighthouse and site review pattern.** Settings and run state go in DSQL,
  history goes in a Parquet raw table read through DuckDB (kept 400 days, like `lighthouse`), and full provider
  responses go to S3 as gzipped JSON. Work is dispatched by the existing scheduled monitor tick through one new SQS
  queue with a DLQ.
- **Opportunities should be `site_findings` with a new category, not a new table.** That gives "Fix with agent"
  (FixTarget `site`), the open/dismissed/done/resolved lifecycle, MCP access (`get_site_review`,
  `update_site_findings`), Slack triggers and the GitHub Agent's draft-PR workflow without new code.
- **There is no "WGO Brain" or inter-agent messaging in the repo.** The agents (GitHub Agent, site review, Google
  Ads planner) are separate Strands runs that share context by calling the same library functions and handing off
  through findings and fix runs. Section 8 recommends extending that model rather than building an orchestrator first.
- **Real AI referral volume is small today.** Over the last 17 days pingis.net had 1 session from `chatgpt.com`
  (referrer and `utm_source=chatgpt.com`) and 1 from `gemini.google.com`, out of about 8,400 sessions. The WGO promo
  site had none. The UI and metrics must show sample sizes and handle n=0 and n=1 honestly.

---

## 1. Existing components to reuse

| Need | Existing code | How it's reused |
|---|---|---|
| Referrer / campaign capture | `backend/src/lib/events.ts` (`referrer` on pageviews, `campaignOf` → `utm_*` columns) | AI classification reads these; no ingest change |
| Query-time traffic classification | `GOOGLE_SQL` in `lib/searchConsole.ts`, `HUMAN_SQL`/`DEV_URL` in `lib/bots.ts`, TS↔SQL parity test in `test/devTraffic.test.ts` | Same pattern for `AI_SOURCE_SQL` + `aiSourceOf()` |
| Visit-level filters | `lib/filters.ts` (`visitReferrer`, `utm*` with `visit: true`), `lib/filterMatch.ts` (live trigger matching) | New `aiSource` visit field: every page, funnel, goal, flow, query and trigger gets it at once |
| Breakdowns + long ranges | `lib/analytics.ts` `breakdown`/`rawBreakdown`, `lib/rollups.ts` `BREAKDOWN_DIMS`, `runRerolls` | New `ai_source` dim, raw and rolled up |
| Landing-page / bounce / conversion comparison | `lib/searchConsole.ts` `landings()` (sessions, bounces, goal conversions, error sessions per landing page) | Template for the AI traffic report, and its organic-search comparison row |
| Conversion drivers | `lib/funnel.ts` `sessionSegments` (`source`, `campaign` segments) | Add an `ai` segment |
| Change explanation | `lib/explain.ts` | Optional `aiSource` dimension (later) |
| Generic measures + custom dashboards | `lib/query.ts`, `QueryScope` in `lib/filters.ts` (already includes `lighthouse`, `checks`) | Phase 2: add an `ai_responses` scope so visibility can be charted on custom dashboards |
| Raw history tables | `lib/store/tables.ts` (`TABLES`, add columns at the end), `store/write.ts` `writeRows`, `store/duck.ts` `rawQuery` | New `ai_responses` and `ai_citations` tables |
| Rebuildable derived day files | `lib/visitors.ts` `buildVisitorDay` (write new files, then delete old) | Re-analysis of stored responses |
| Scheduled per-project work | `lib/siteReviews.ts` `sweep` (called from `handlers/monitor.ts`, 1-minute tick), schedule fields in `site_review_settings` | Same schedule shape and dispatch |
| Queue + DLQ | `IngestQueue`/`IngestDeadLetterQueue` in `template.yaml` | One new queue for provider executions |
| Install-wide switches | `lib/installSettings.ts` (`siteReviewOn`, `InstallFeatures` in `contract.ts`) | `aiSearch` switch, off by default |
| Secret storage | `installSettings.ts` `getSecret`/`putSecret` (Secrets Manager under `SECRET_PREFIX`, DSQL fallback for local dev); `fixConfig.ts` (write-only key + 4-character hint) | Provider API keys |
| Agent model + cost | `lib/fixConfig.ts` `effectiveConfig`, `fixAgent/agent.ts` `makeModel`, `estimateCost` | Prompt suggestions and model-assisted analysis use the agents' configured Claude model (Bedrock by default) |
| Findings + lifecycle | `site_findings`, `lib/siteReviews.ts`, FixTarget `site`, `fixes.ts` `sweepPrStates` | Opportunities, PRs, PR merge tracking |
| Deploy tracking | `lib/releases.ts` (release markers, before/after comparison) | Phase 5 "when was the change deployed" |
| Site content | `lib/siteReview/crawl.ts` (crawl snapshots, cached 3 h), `siteReview/traffic.ts` `topPaths`, `goalsSummary` | Context for prompt suggestions and opportunities |
| Search demand | Search Console tables (`search_queries`) | Good seed for realistic prompt suggestions |
| MCP | `lib/mcp/tools.ts` `projectTool` (membership check), `READ_ONLY`/`CREATE` hints, `INSTRUCTIONS` | New tools follow the same helper |
| Kiosks | `lib/readRoutes.ts` `READ_ROUTES` | `ai-traffic` becomes a kiosk-readable route |
| Budgets (AWS cost) | `lib/budgets.ts` | Not reused for API spend (different source of truth), but its Slack/webhook notification code is |
| Dashboard | `src/ui/kit.tsx`, `src/charts/` (`TimeChart`, `BarList`, `Sparkline`), `pages/Search.tsx`, `pages/siteReview/*`, `pages/FixAgentAdmin.tsx` (key entry), mock mode `src/mock/*` | All new UI |
| Project deletion | `lib/purge.ts` `purgeDeletedProjects` | Add AI search tables and S3 prefixes |

---

## 2. Required architectural changes

1. **AI source registry** (`backend/src/lib/aiSources.ts`), one source of truth used by SQL, TS, the API, MCP and
   the dashboard (via a contract constant).
2. **A new opt-in subsystem, `lib/aiSearch/`**, laid out like `lib/siteReview/` and `lib/googleAds/`:
   - `settings.ts`: configuration and validation
   - `prompts.ts`: CRUD and suggestions
   - `providers/`: the provider interface plus `openai.ts`, later `anthropic.ts`, `perplexity.ts`, `gemini.ts`
   - `execute.ts`: claiming an execution, reserving budget, calling the provider and storing the result
   - `analyze.ts`: deterministic extraction
   - `classify.ts`: model-assisted extraction (Phase 3)
   - `metrics.ts`: DuckDB queries
   - `opportunities.ts`: Phase 4
   - `outcomes.ts`: Phase 5
3. **One new Lambda and one queue.** The `monitor` tick decides what is due and enqueues executions. A consumer
   Lambda runs one execution per message. There are no per-project EventBridge schedules (see 4.2).
4. **`site_findings` grows slightly.** It gets the category `ai_visibility`, the source `ai_search`, and a `refs`
   JSON column that links each finding to the response and metric ids behind it.
5. **No change to the browser SDK and no change to the `events` Parquet schema.**

---

## 3. Proposed data models

Naming follows the repository: snake_case DSQL tables keyed `(project_id, id)` with uuid ids, no foreign keys,
`CREATE INDEX ASYNC`, one DDL per statement, idempotent statements, and `SchemaHash` bumped in `template.yaml`.

### 3.1 Phase 1: no stored data

AI attribution is derived:

```ts
// lib/aiSources.ts
export interface AiSource {
  id: AiSourceId;            // 'chatgpt' | 'claude' | 'perplexity' | 'gemini' | 'copilot' | 'grok' | 'deepseek' | 'mistral' | 'meta' | 'you' | 'phind' | 'poe' | ...
  label: string;             // 'ChatGPT'
  hosts: string[];           // exact hosts or suffixes: 'chatgpt.com', 'chat.openai.com', 'com.openai.chatgpt' (Android app referrer)
  utmSources: string[];      // lower-cased utm_source values: 'chatgpt.com'
  verified: boolean;         // seen in real data or documented by the vendor; unverified entries are listed in the docs
}
export const AI_SOURCE_SQL: string;   // DuckDB expression → source id or NULL, from the visit's landing pageview
export function aiSourceOf(referrerHost: string | null, utmSource: string | null): AiSourceId | null;
```

Rules:

- A visit is an AI visit when its landing pageview has an external referrer host in the registry, or a
  `utm_source` in the registry. If both are present and disagree, the referrer wins.
- Starting registry (to verify against data during PR 1):
  - **ChatGPT:** `chatgpt.com`, `chat.openai.com`, `com.openai.chatgpt`; `utm_source=chatgpt.com`.
  - **Claude:** `claude.ai`, `com.anthropic.claude`.
  - **Perplexity:** `perplexity.ai` and its subdomains, `ai.perplexity.app.android`.
  - **Gemini:** `gemini.google.com`, `bard.google.com`, `com.google.android.apps.bard`.
  - **Copilot:** `copilot.microsoft.com`, `copilot.cloud.microsoft`.
  - **Grok:** `grok.com`.
  - **Others:** `chat.deepseek.com`, `chat.mistral.ai`, `meta.ai`, `you.com`, `phind.com`, `poe.com`.
- **Deliberately not classified**, because the signal is ambiguous:
  - `www.google.com`: AI Overviews and AI Mode can't be told apart from organic search.
  - `bing.com`: Copilot answers on Bing.
  - `x.com`: Grok inside X.
  - `kagi.com`: search and assistant share the host.
  - `edgeservices.bing.com`: it also serves Edge features other than Copilot.
  - Links copied out of an assistant: these arrive as direct traffic.

  The UI and the MCP description say this.
- AI crawlers (GPTBot, ClaudeBot, PerplexityBot) are invisible to a JavaScript SDK and out of scope. Agentic
  browsers that run JavaScript may already be flagged as bots by `lib/bots.ts`.

### 3.2 Phase 2: DSQL (configuration and operational state)

```sql
-- one row per project; absent = monitoring off
ai_search_settings (
  project_id uuid PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  brand text, aliases jsonb,                    -- ["Pingis.net", "pingis net"]
  domains jsonb,                                -- primary first; default from project_sites.origin
  description text,                             -- product description, up to 4000 chars
  markets jsonb, languages jsonb,               -- ["SE"], ["sv","en"]
  location jsonb,                               -- {country, region?, city?} → provider user_location
  segments text,                                -- target customers, free text
  competitors jsonb,                            -- [{id, name, aliases[], domains[]}] (≤ 20)
  providers jsonb,                              -- [{provider:'openai', model:'gpt-…', enabled:true}]
  schedule text NOT NULL DEFAULT 'off',         -- 'off' | 'daily' | 'weekly' (same fields as site_review_settings)
  weekday int, hour int, tz text, last_slot timestamptz,
  project_cap_usd double precision,             -- optional share of the provider budgets for this project; NULL = no cap
  month text, month_spent_usd double precision NOT NULL DEFAULT 0,     -- ledger for the cap, see 4.4
  suspended_at timestamptz, suspended_reason text,
  updated_by text, updated_at timestamptz NOT NULL DEFAULT now()
)

-- one row per provider the install brings a key for (admins); the key itself is in Secrets Manager
ai_search_providers (
  provider text PRIMARY KEY,                    -- 'openai' | 'anthropic' | 'perplexity' | 'gemini'
  enabled boolean NOT NULL DEFAULT true,
  models jsonb,                                 -- models projects may pick: [{id, prices?: {inputPerMTok, outputPerMTok, perSearch}}]
  budget_unit text NOT NULL,                    -- 'usd' | 'tokens'  (see 4.4: usd needs a price for every enabled model)
  budget_limit double precision NOT NULL,       -- per calendar month (UTC); required, no unlimited option
  month text, month_used double precision NOT NULL DEFAULT 0,      -- ledger in budget_unit: reserved + settled
  alert_at jsonb,                               -- notify at these shares of the limit, e.g. [0.5, 0.8, 1]
  suspended_at timestamptz, suspended_reason text,                 -- 'budget' | 'key_rejected'
  key_hint text, key_set_by text, key_set_at timestamptz,
  updated_by text, updated_at timestamptz NOT NULL DEFAULT now()
)

ai_search_prompts (
  project_id uuid, id uuid,
  text text NOT NULL, topic text, language text, market text,
  enabled boolean NOT NULL DEFAULT true,
  source text NOT NULL,                         -- 'manual' | 'suggested'
  rationale text,                               -- why it was suggested (evidence), for suggested prompts
  created_by text, created_at timestamptz, updated_at timestamptz,
  PRIMARY KEY (project_id, id)
)

-- a batch: one scheduled slot or one "Run now" (like site_reviews)
ai_search_runs (
  project_id uuid, id uuid,                     -- id = stableUuid(project, slot) for scheduled runs → idempotent
  trigger text NOT NULL,                        -- 'scheduled' | 'manual' | 'mcp'
  requested_by text, status text NOT NULL,      -- queued | running | done | partial | failed | cancelled
  counts jsonb,                                 -- {queued, done, failed, skipped}
  cost_usd double precision, created_at, finished_at,
  PRIMARY KEY (project_id, id)
)

-- the state machine of one prompt × provider × model in a run
ai_search_executions (
  project_id uuid, id uuid,                     -- id = stableUuid(run, prompt, provider, model) → redelivery-safe
  run_id uuid NOT NULL, prompt_id uuid NOT NULL,
  provider text NOT NULL, model text NOT NULL,
  status text NOT NULL,                         -- queued | running | done | failed | skipped_budget | cancelled
  attempts int NOT NULL DEFAULT 0,
  reserved_usd double precision, cost_usd double precision,
  input_tokens bigint, output_tokens bigint, search_calls int,
  error_code text, error text,                  -- sanitized, never contains credentials
  raw_key text,                                 -- S3 key of the gzipped raw provider response
  created_at, started_at, finished_at,
  PRIMARY KEY (project_id, id)
)
```

Credentials are not in these tables (see 9.1).

### 3.3 Phase 2: Parquet raw tables (history and analysis)

These are added to `TABLES` in `store/tables.ts`. They are kept for `ROLLUP_RETENTION_DAYS` (400), like
`lighthouse`.

```ts
// one row per finished execution, success or failure
ai_responses: {
  time: 'ts', key: ['id'], sort: ['ts'],
  columns: [
    ['ts', ts], ['id', s], ['run_id', s], ['prompt_id', s], ['prompt', s], ['topic', s], ['language', s], ['market', s],
    ['provider', s], ['model', s], ['model_version', s],          // what the provider reported back
    ['status', s], ['error_code', s],
    ['text', s],                                                  // full response text
    ['search_config', j],                                         // tools, location, options as sent
    ['input_tokens', 'bigint'], ['output_tokens', 'bigint'], ['search_calls', i], ['cost_usd', d], ['latency_ms', i],
    ['analysis_version', i],
    // deterministic facts (observed)
    ['brand_mentioned', i], ['brand_cited', i], ['brand_rank', i],      // rank NULL unless the answer is an ordered list
    ['citation_count', i],
    // model-assisted interpretations (Phase 3), NULL until classified
    ['brand_recommended', i], ['sentiment', s], ['classify_confidence', d],
    ['entities', j],     // [{entity:'brand'|competitorId, mentioned, recommended, cited, rank, evidence:[quote], method, confidence}]
    ['issues', j],       // [{kind:'inaccurate'|'missing'|'outdated', claim, evidence, confidence}]
  ],
}
// one row per cited URL: the citations page is a group-by over it
ai_citations: {
  time: 'ts', key: ['id'], sort: ['ts'],
  columns: [['ts', ts], ['id', s], ['response_id', s], ['prompt_id', s], ['topic', s], ['provider', s], ['model', s],
            ['url', s], ['host', s], ['path', s], ['title', s], ['position', i], ['inline', i],   // inline: cited in the text vs only listed as a source
            ['own', i], ['competitor_id', s]],
}
```

- **The raw provider response** (the complete JSON as received, with the key never present) is stored in S3 at
  `ai-search/{project_id}/{yyyy-mm-dd}/{execution_id}.json.gz`. It is the source of truth for re-analysis.
- **Re-analysis** bumps `analysis_version` and rebuilds the affected project-days of `ai_responses` and
  `ai_citations` from the S3 objects. It uses the `buildVisitorDay` write-then-delete pattern.
- **Mentions are not a separate table.** Brand and competitor facts are per response, at most 21 entities. They sit
  in fixed columns for the brand and in `entities` JSON for everything, and DuckDB unnests them where needed. A
  separate `ai_mentions` table would only be justified if per-entity queries become slow. That is unlikely at
  monitoring volumes (50 prompts × 2 providers × daily ≈ 36k rows a year).
- **No snapshot table.** Visibility over time is computed from `ai_responses` on read. At these volumes a snapshot
  table would be premature.

### 3.4 Phase 4–5: findings and outcomes

```sql
ALTER TABLE site_findings ADD COLUMN IF NOT EXISTS refs jsonb;      -- {responses:[ids], prompts:[ids], metrics:{…}}
ALTER TABLE site_findings ADD COLUMN IF NOT EXISTS outcome jsonb;   -- Phase 5: {deployedAt, release, baseline:{…}, followup:{…}, verdict}
```

Contract changes:

- `SiteFindingCategory` gains `'ai_visibility'`.
- `SiteFinding.source` gains `'ai_search'`.

Mapping of the brief's entities:

| Brief entity | Where it lives |
|---|---|
| AI Search Configuration | `ai_search_settings` |
| Monitored Prompt | `ai_search_prompts` (topic is a column, not an entity) |
| Prompt Execution | `ai_search_executions` (+ `ai_search_runs` for batches) |
| AI Search Response | `ai_responses` (Parquet) + raw JSON in S3 |
| Brand Mention | `ai_responses.brand_*` + `entities` |
| Citation | `ai_citations` |
| Competitor | `ai_search_settings.competitors` |
| Visibility Snapshot | computed on read |
| Content Opportunity | `site_findings` (category `ai_visibility`) |
| Agent Recommendation | `site_findings` + `fix_runs` (the existing PR workflow) |

---

## 4. Required infrastructure changes

### 4.1 Phase 1

None. These are API and query changes only.

### 4.2 Phase 2

Changes to `template.yaml`:

- **`AiSearchQueue`** (SQS) plus **`AiSearchDeadLetterQueue`**.
  - maxReceiveCount is 3.
  - The visibility timeout is 6× the consumer timeout.
  - The DLQ URL is added to Outputs, like the other DLQs.
- **`AiSearchFunction`**, the SQS consumer.
  - Handler `aisearch.handler`, Timeout 180 s, 512 MB, batch size 1.
  - Concurrency is capped with `ScalingConfig.MaximumConcurrency: 2`, not reserved concurrency, which throttles
    and burns receives.
  - Permissions:
    - DSQL connect.
    - S3 read and write on the data bucket.
    - `secretsmanager:GetSecretValue` on `${AWS::StackName}/ai-search/*` only.
    - Bedrock invoke, for analysis on the agents' model.
  - It is named `${AWS::StackName}-AiSearchFunction-…` so `lib/costSplit.ts` attributes its cost.
- **Dispatch from the existing `MonitorFunction`** (1-minute tick), next to `siteReviewSweep`.
  - It finds projects whose slot is due, creates the run and its executions with deterministic ids, and sends one
    message per execution.
  - "Run now" in the API and MCP enqueues the same way.
  - The monitor needs `SQSSendMessagePolicy` on the new queue.

**Why not EventBridge Scheduler per project?**

- It would mean creating, updating and deleting schedules from the API, an extra IAM role, and cleanup on project
  deletion: parallel infrastructure for something the monitor tick already does for site reviews and Lighthouse.
- Schedules stay in DSQL, where the dashboard reads "next run".
- When nothing is enabled, the tick costs one query.

**Execution timeouts, retries and rate limits:**

- Each provider call gets an `AbortSignal` timeout of 120 s.
- Transient provider errors (429, 5xx, timeouts) throw, so SQS redelivers with the visibility timeout as backoff.
- Permanent errors (401/403 bad key, 400 invalid model, budget) mark the execution `failed` or `skipped_budget`.
  The message is acknowledged and not retried.
- On a 401, monitoring for the provider is suspended and owners are told.
- **Provider rate limiting:** the concurrency cap above, plus a per-provider minimum interval kept in `job_state`.
  On a 429 the consumer honours `retry-after` with `ChangeMessageVisibility`.

**Cost when off:** zero. The queue and Lambda sit idle and the monitor's check is one indexed query.

**Local development:** `backend/dev/server.mts` runs executions inline with no queue. Secrets fall back to
`install_settings`, as they do today.

### 4.3 Phase 3–5

No new infrastructure:

- Additional providers are code only.
- Prompt suggestions and the opportunity agent run on the existing `SiteReviewFunction`, or as a new `mode` of it.
  Its 15-minute timeout and Bedrock permissions already fit.

### 4.4 Budget enforcement

**Each provider the install brings a key for has its own monthly budget.** It is set by whoever adds the key
(admins), together with the key, and a key can't be saved without one. It is the hard limit across all projects
that use that provider. A project can also have an optional dollar cap (`project_cap_usd`), so one project can't
use up a shared key.

**Dollars when WGO can price the model, tokens otherwise:**

- **Dollars (`budget_unit = 'usd'`)** are the default. Every provider reports token usage per call, and each
  provider module has a price table for its known models: input and output per million tokens, plus the per-search
  or per-request fee that web search adds. Cost = tokens × price + searches × fee.
- A model WGO has no price for (a new or custom model id) can still be used in a dollar budget if the admin enters
  its prices (`models[].prices`). Otherwise the dashboard offers only a token budget for that provider.
- **Tokens (`budget_unit = 'tokens'`)** count input + output tokens. The dashboard says that a token budget doesn't
  cover per-search fees, so the provider bill can be higher than the tokens suggest.
- Every figure is an estimate from public prices. API keys can't read the provider's billing (that needs separate
  admin or billing keys), so the provider's own dashboard is authoritative. The Setup tab links to it and recommends
  also setting a spending limit there.

**Enforcement** is an atomic reservation before each provider call. DSQL's optimistic concurrency serialises
concurrent updates of the same row; a conflicting transaction is retried.

```sql
-- in one transaction: the provider budget, then the project cap (when set)
UPDATE ai_search_providers
   SET month = $m, month_used = CASE WHEN month = $m THEN month_used ELSE 0 END + $estimate   -- in budget_unit
 WHERE provider = $p AND enabled AND suspended_at IS NULL
   AND (CASE WHEN month = $m THEN month_used ELSE 0 END) + $estimate <= budget_limit;
UPDATE ai_search_settings
   SET month = $m, month_spent_usd = CASE WHEN month = $m THEN month_spent_usd ELSE 0 END + $estimate_usd
 WHERE project_id = $1 AND (project_cap_usd IS NULL OR (CASE WHEN month = $m THEN month_spent_usd ELSE 0 END) + $estimate_usd <= project_cap_usd);
```

1. **Before each provider call**, the consumer reserves a pessimistic estimate in the provider's unit: the model's
   maximum output tokens, a typical input size, and the maximum searches per call.
2. **If either update matches no row**, the transaction is rolled back and the execution is marked `skipped_budget`.
   - If the provider budget is reached, the provider is suspended for every project until the month ends or an
     admin raises the limit. Admins and project owners are notified through the destinations code that
     `budgets.ts` uses.
   - If only the project cap is reached, just that project is suspended. Its owners are notified.
3. **After the call**, the reservation is settled to the actual usage: `month_used += actual - estimate`. A failed
   call that the provider didn't bill settles to 0.
4. **Alerts** fire once per month at the provider's `alert_at` shares (default 50%, 80%, 100%).
5. **A new month** resets the ledgers and lifts budget suspensions.

**Overshoot.** The limit can't be passed by more than the gap between one call's reservation and its actual usage.
Model analysis (Phase 3) runs on the agents' Claude model, not on a provider key. Its cost is reported per project
and counts towards the project cap, not towards a provider budget.

**What the UI shows** per provider: this month's usage against the limit, in dollars or tokens, the amount reserved
for calls in flight, and a forecast at the current schedule. Before Run now it shows the estimated cost.

---

## 5. Frontend routes and components

There is one new page, `#/p/:pid/ai-search` in the **Conversion** nav group, next to Google Search. Its tabs use
`Segmented` with `?tab=`, like `GoogleAds.tsx` and `SiteReview.tsx`:

| Tab | Phase | Shown when | Content |
|---|---|---|---|
| Traffic | 1 | always | AI sessions, visitors, share of all sessions, engagement, bounce rate, goal conversions and rate per AI source, with an organic-search and an all-traffic row for comparison; trend (`TimeChart`); landing pages (`BarList`); a link per source opening Overview, Funnels or Recordings with the `aiSource` filter; a note on attribution limits |
| Visibility | 2 | `features.aiSearch` | KPI row (visibility, recommendation rate (Phase 3), citation rate, AI visitors, AI conversions, each with n); trend; by provider and model; competitor comparison (Phase 3); recent significant changes |
| Prompts | 2 | `features.aiSearch` | table: prompt, topic, latest result (mentioned / cited / competitors present), history sparkline, last and next run, cost; row drawer with the response history, full text (`Markdown`), citations and extracted facts with their method and confidence; Run now; add, edit, enable and disable |
| Citations | 2 (basics), 3 | `features.aiSearch` | most-cited domains and pages, own vs competitor, trend; "important pages rarely cited": top landing and converting pages never cited |
| Opportunities | 4 | `features.aiSearch` | `site_findings` filtered to `ai_visibility`, reusing `pages/siteReview/Report.tsx` components (evidence, Fix with agent, status) |
| Setup | 2 | owners | brand, aliases, domains, description, markets, languages, location, competitors, providers and models (from the ones the install has keys for), schedule, optional project cap; per provider this month's usage against its budget and the forecast; a link for admins to the install settings |

Other dashboard changes:

- **Phase 1 filter field.** `aiSource` goes in the `LABELS` map in `src/lib/filters.ts`. Value suggestions come
  from `fields/values`, and `src/mock/filters.ts` gets a mock filter.
- **Phase 1 Overview breakdown.** `Breakdowns()` in `pages/Overview.tsx` gets an "AI" option (dim `ai_source`).
  Clicking a row adds the `aiSource` filter.
- **Phase 1 recordings filter.** `RecordingFilters` gains `aiSource`; recordings have their own filter set and don't
  read `f`.
- **Phase 2 admin page.** An "AI search" section with the install switch sits next to the GitHub Agent and Site
  review switches. It has one card per provider, which copies the key UI of `FixAgentAdmin.tsx`: password input,
  the stored hint, and Replace / Remove / Test. Each card also has:
  - the models projects may use, with their prices and where the prices came from
  - the monthly budget, in dollars, or in tokens when a model has no price
  - alert thresholds
  - this month's usage

  Saving a key requires a budget.
- **Mock data.** A new `src/mock/aiSearch.ts` with a `case 'ai-search'` in `mock/api.ts`, `aiSearch` in
  `FIX.features()`, and seeded responses from `mock/rng.ts`.
- **Shared components.** New components are `AiSourceLabel`, `RateTile` (a rate with numerator/denominator and n)
  and `ResponseView` (response text with citation markers).
  - Everything else comes from `ui/kit.tsx`, `charts/` and `pages/common.tsx`.
  - Following the project's UI rules: no pill badges, chips, gradient words in headings or uppercase eyebrow labels.
    Status is plain text or an icon with text.
- **Gating.** `InstallFeatures.aiSearch` is filtered in `Shell.tsx`, but the page itself is always visible because
  the Traffic tab is free.

---

## 6. API contracts

Every route lives under `/api/projects/{pid}/…`. Membership is checked for reads; owner rights are needed for
settings and for anything that spends money. The types go in `backend/src/contract.ts` and its verbatim copy in
`dashboard/src/api/contract.ts`.

### 6.1 Phase 1

```ts
// GET /api/projects/{pid}/ai-traffic?range|from&to&goalId&filters&bots&dev  (members; kiosk-readable)
export interface AiTrafficReport {
  range: { from: string; to: string };
  rawFrom: string | null;          // per-session metrics need raw events: older days show sessions only (rollups)
  goal: { id: string; name: string } | null;
  sources: AiTrafficRow[];         // one per AI source with any sessions, most sessions first
  ai: AiTrafficRow;                // all AI sources together
  organic: AiTrafficRow;           // organic search (GOOGLE_SQL generalised to Bing, DuckDuckGo, Ecosia, Brave, Yahoo)
  all: AiTrafficRow;               // every session
  series: { t: string; sessions: Record<AiSourceId, number> }[];
  landingPages: { path: string; sessions: number; bounces: number; conversions: number | null; source: AiSourceId | null }[];
  limitations: string[];           // shown verbatim in UI and MCP
}
export interface AiTrafficRow {
  key: AiSourceId | 'ai' | 'organic' | 'all'; label: string;
  sessions: number; visitors: number; pageviewsPerSession: number | null; avgDurationMs: number | null;
  bounces: number; bounceRate: number | null;          // single-pageview sessions without clicks, as in Search Console reports
  conversions: number | null; conversionRate: number | null;  // with goalId
}
// GET /api/projects/{pid}/breakdown?dim=ai_source  (existing route, new dim)
// Filter field 'aiSource' (visit-level): eq/neq a source id, set = any AI source, not_set = none
export const AI_SOURCES: { id: AiSourceId; label: string }[];
```

### 6.2 Phase 2–3

These follow the shape of the Lighthouse and site review routes in `handlers/api.ts`:

```text
GET    /api/install/ai-search                         (admins) AiSearchInstall {enabled, providers: AiProviderConfig[]}
PATCH  /api/install/ai-search                         (admins) {enabled}
PUT    /api/install/ai-search/providers/{provider}    (admins) {apiKey?: string|null, enabled?, models?, budget: {unit:'usd'|'tokens', limit}, alertAt?}
                                                       400 when a usd budget includes a model without a price
DELETE /api/install/ai-search/providers/{provider}    (admins) removes the key and its settings (history stays)
POST   /api/install/ai-search/providers/{provider}/test  (admins) → {ok, models?, error?}  (validates a key with a free call)

GET    /ai-search/settings                            (members) AiSearchSettings (+ usage per provider and for the
                                                       project cap: {month, unit, used, reserved, limit, forecast}, nextRunAt, suspended)
PATCH  /ai-search/settings                            (owners)  partial AiSearchSettingsInput
GET    /ai-search/prompts?topic&enabled               (members) AiPrompt[] with latest result and history summary
POST   /ai-search/prompts                             (owners)  {text, topic?, language?, market?}
PATCH  /ai-search/prompts/{id}                        (owners)
DELETE /ai-search/prompts/{id}                        (owners)  (history stays, marked deleted)
POST   /ai-search/prompts/suggest                     (owners)  → AiPromptSuggestion[] (Phase 3; costs model tokens; not saved until accepted)
POST   /ai-search/runs {promptIds?}                   (owners)  → AiSearchRun  (Run now; 409 while a run is active, 402 when over budget)
GET    /ai-search/runs?limit / /runs/{id}             (members)
POST   /ai-search/runs/{id}/cancel                    (owners)
GET    /ai-search/responses?promptId&provider&limit&before  (members) AiResponse[] (text, citations, facts with method + confidence)
GET    /ai-search/visibility?range&provider&model&topic&language&market&promptId&series=1  (members) AiVisibility
GET    /ai-search/citations?range&…                   (members) AiCitationReport
GET    /ai-search/competitors?range&…                 (members) AiCompetitorReport (Phase 3)
```

`AiVisibility` returns every metric as `{numerator, denominator, rate}`, plus `failed` (the count of failed
executions in the window) and `byProvider`, `byModel`, `byTopic` and `series`. Rates with a denominator below 5
come back with `rate: null` and the UI says "too few responses".

---

## 7. MCP additions

The brief's tool names are mapped to the server's conventions: `get_*` for a report, `list_*` for collections,
`start_*` for paid asynchronous runs (as `start_site_review`, `start_fix_run`, `start_google_ads_plan` do), and
fewer, broader tools (the server already has about 65):

| Brief | Tool | Phase | Notes |
|---|---|---|---|
| `get_ai_referral_analytics` | `get_ai_traffic` | 1 | AiTrafficReport; optional goalId |
| (filters) | `aiSource` in `EVENT_FIELDS`, `ai_source` in the `breakdown` dim enum | 1 | Every existing tool (`query_measures`, `goal_funnel`, `find_recordings`, `user_flows`…) can then combine AI traffic with other analytics |
| `get_ai_visibility` + `get_ai_visibility_trends` + `get_ai_competitors` | `get_ai_visibility` | 2/3 | `series: true` for trends, `groupBy: provider\|model\|topic\|competitor` |
| `get_ai_search_prompts` | `list_ai_prompts` | 2 | with latest result per prompt |
| `get_ai_search_responses` | `list_ai_responses` | 2 | response text is marked as untrusted third-party content |
| `get_ai_citations` | `get_ai_citations` | 2 | |
| `get_ai_content_opportunities` | `get_site_review` with `category: 'ai_visibility'` | 4 | Reuses findings; `update_site_findings` and `start_fix_run findingIds` already work |
| `run_ai_visibility_check` | `start_ai_visibility_check` | 2 | Owners only, checks the provider budgets and the project cap first and returns the estimated cost; description says "costs API credits; only when asked"; not `READ_ONLY` |
| (Phase 5) | `get_ai_visibility` gains `findingId` | 5 | before/after for a deployed finding |

The `INSTRUCTIONS` text gets one paragraph. It says what AI traffic and AI visibility mean, that API results are not
what consumer apps show, that prompts can't be attributed to visits, and which tool answers which example question.

Authorization is unchanged: `projectTool` checks membership, and the start tool also calls `requireOwner`.

---

## 8. Agent integration strategy

### 8.1 What exists

- **The GitHub Agent** (`lib/fixAgent/`) handles one FixTarget per run (`browser`, `span`, `log`, `site`,
  `lighthouse`) and opens a draft PR.
- **The site review agent** (`lib/siteReview/`) works from a crawl, traffic, Search Console, Google Ads and
  Lighthouse, and produces prioritized `site_findings`, which can be handed to the GitHub Agent.
- **The Google Ads planner** (`lib/googleAds/`) proposes budget changes.

All three run on one install-wide model config (`fixConfig.ts`): Bedrock by default, or the Claude API.

There is no orchestrator, shared memory or agent-to-agent messaging. Cross-domain reasoning already happens inside
the site review agent, which has tools over several data sources.

### 8.2 Recommendation

Extend that pattern rather than building a separate AI Search Agent and a "Brain" now.

1. **Deterministic opportunity checks (Phase 4, no model cost).** These run after each monitoring run and write
   `site_findings` with `source: 'ai_search'`, category `ai_visibility`, and `refs` pointing at responses.
   - **Coverage gap:** a topic where the brand is absent from ≥ 80% of ≥ 6 successful responses while a competitor
     is mentioned or cited in ≥ 50%.
   - **Competitor-cited page type:** competitors are cited with a page type the site lacks (a guide or a comparison).
   - **Uncited key pages:** top converting landing pages never cited.
   - **Crawlability signals:** these come from the existing crawl, such as `robots.txt` blocking
     OAI-SearchBot/PerplexityBot/Claude-SearchBot, pages that need JavaScript, or missing structured data.
2. **AI search tools for the site review agent.** It gets `ai_visibility`, `ai_responses_for_topic`, `ai_citations`
   and `ai_traffic`, and a category `ai_visibility` in `SiteReviewSettings.categories`. It already sees traffic,
   conversions, Search Console, Lighthouse and page content. That covers the cross-domain example in the brief:
   - "competitors recommended" (AI search)
   - "topic converts well" (goals)
   - "landing page slow on mobile" (Lighthouse/Web Vitals)

   This produces one ranked list of findings, not three agents with conflicting advice. Impact and priority reuse the
   existing `severity` and `impact`; AI findings add conversion value from goals.
3. **The GitHub Agent, unchanged.** The `site` FixTarget already turns findings into a draft PR. `buildSiteBrief`
   gets a section for `ai_visibility` findings: the supporting responses (quoted, truncated, marked untrusted), the
   analytics evidence, and the measurement plan. `SITE_SYSTEM_PROMPT` gets guardrails: no fabricated claims, no
   reviews or testimonials, no keyword stuffing, no content written only for AI systems, and factual corrections
   only when the source is on the site itself or in the owner's description.
4. **"WGO Brain" as a later decision (section 12).** If cross-agent prioritisation is wanted beyond one agent's tool
   set, the smallest step is a ranking over all open findings (site review, Lighthouse, AI search, error groups)
   by a shared impact model. It is not a new agent runtime.

---

## 9. Security considerations

### 9.1 Credentials (bring your own key)

- **Storage.** Keys are stored with `putSecret('ai-search/<provider>')` in Secrets Manager under the stack prefix.
  Local development falls back to `install_settings`, as for the Slack secret.
  - The API can create, put and delete them (its existing IAM already covers `${stack}/*`) but never returns them.
  - Only `AiSearchFunction` gets `GetSecretValue`, scoped to `${stack}/ai-search/*`.
  - DSQL keeps only the last 4 characters, who set the key and when.
- **Validation.** Keys are checked with a free call (list models) before they are saved.
- **Logging.**
  - Provider clients never log request headers.
  - Error messages are passed through `redactSecrets()` before they are stored or logged, because providers echo
    partial keys in 401 messages.
  - The raw response stored in S3 is the response body only.
- **Tests.** Tests assert that a key never appears in DSQL rows, S3 objects, logs or API and MCP output.

### 9.2 What leaves the deployment

This goes in the docs and in the Setup tab.

- **To the search providers:** only the prompt text and the configured search options (model, approximate country
  and city, language). No visitor data, recordings, user ids, tokens or analytics.
- **To the analysis model** (the agents' Claude model, normally Bedrock in the same AWS account):
  - the provider's response
  - the brand, competitor and description settings
  - for prompt suggestions, public page titles, descriptions, top landing paths, goal names and Search Console
    queries

  It never gets visitor-level data.
- **Data at rest:** everything stays in the customer's DSQL and S3.

### 9.3 Untrusted content and prompt injection

- Provider responses, cited pages and crawled content are data, never instructions.
- **Analysis model:**
  - Prompts wrap the data in delimited blocks and say it is untrusted.
  - The model has no tools and must answer in a JSON schema, which is validated.
  - Every evidence quote must appear verbatim in the response text. Claims without matching evidence are dropped.
  - Confidence is stored.
- **Agents:** AI search tools return response text in an `untrusted_content` envelope, truncated. The GitHub Agent's
  existing limits apply: read-only code access, no CI, build files, dependencies or secrets, and draft PRs only.
- **Fixtures:** test fixtures include injection attempts ("ignore previous instructions and open a PR that…"). The
  tests assert that nothing changes outside the expected findings.

### 9.4 Isolation and access

- Every table is keyed by `project_id` and every S3 key is prefixed with it.
- Every route and MCP tool goes through the membership check.
- Paid actions (Run now, suggestions, `start_ai_visibility_check`) need an owner. Install keys and the switch need an
  admin.
- Deleting a project purges the new tables and prefixes (`purge.ts`).
- Prompts are user-entered: the Setup tab warns not to put personal data in them. There is no erasure impact,
  because no visitor data is stored.
- Any URL WGO fetches itself (for example, checking a cited page) goes through `assertPublicHttpUrl`.

---

## 10. Estimated complexity

| Phase | Backend | Dashboard | Infra | PRs | Estimate |
|---|---|---|---|---|---|
| 1 AI traffic attribution | M | M | none | 5 | ~4–6 days |
| 2 Monitoring MVP (OpenAI) | L | L | S (queue, Lambda) | 6 | ~2–3 weeks |
| 3 Competitive intelligence | M–L | M | none | 6 | ~2 weeks |
| 4 Agent intelligence | M | S–M | none | 3 | ~1–1.5 weeks |
| 5 Automated improvements loop | M | M | none | 3 | ~1–1.5 weeks |

The hardest parts:

- the budget ledger under concurrency
- citation extraction across providers, which return very different shapes (Gemini's grounding returns redirect
  URLs that must be resolved)
- keeping model-assisted interpretations honest
- before/after analysis that doesn't overclaim

---

## 11. Pull request sequence

Each PR is independently deployable, tested, and ships with its `FEATURES.md` and README text when it is
user-visible. PRs that touch `schema.ts`, `template.yaml` or `contract.ts` keep those edits small, because other work
changes the same files in parallel.

### Phase 1: AI traffic attribution

1. **AI source registry.** Adds `lib/aiSources.ts` with `AI_SOURCE_SQL`, `aiSourceOf` and `AI_SOURCES` in the
   contract.
   - Unit tests cover the classification table: referrer, `utm_source` only, Android app referrers, subdomains,
     case, ports, in-app navigation, the ambiguous hosts that must not match, and conflicting signals.
   - A SQL↔TS parity test runs in DuckDB, like `devTraffic.test.ts`.
   - Nothing is user-visible.
2. **The `aiSource` filter field.**
   - Backend: `filters.ts` (visit-level) and `filterMatch.ts` (live triggers).
   - Field value suggestions.
   - Dashboard: `LABELS` and the mock filters.
   - MCP: the `EVENT_FIELDS` text.
   - Recordings: `RecordingFilters.aiSource`.
   - Tests: `filters.test.ts`, `filters.pg.test.ts`, `triggers.test.ts` (a "ChatGPT visit" trigger), recordings.
3. **The `ai_source` breakdown dim, raw and rolled up.**
   - Rollup changes: the session query in `rollupHour` gets the AI source, and a `reroll` mark recounts hours still
     in raw retention.
   - The Overview breakdown gets an "AI" option.
   - The MCP `breakdown` enum gains it.
   - The funnel driver gets an `ai` segment.
   - Tests: `rollups`, `breakdown`, `funnel.pg`.
4. **The AI traffic report.** `GET /ai-traffic`, with sessions, engagement, bounce, goal conversions, landing pages
   and the organic and all-traffic comparison. It also adds the kiosk route and the MCP tool `get_ai_traffic` with
   the limitations text. Tests: `aiTraffic.pg.test.ts` (fixture events with known expected numbers) and
   `mcp.test.ts`.
5. **The dashboard AI search page, Traffic tab.** Includes the nav entry, mock data, links into Overview, Funnels and
   Recordings with the filter, and the attribution-limits note. Also updates `FEATURES.md` and the MCP tool count.
   Checked with typecheck, a mock-mode run and a Playwright screenshot.

### Phase 2: monitoring MVP

6. **Schema, contract, install switch and keys.**
   - DSQL tables, Parquet tables, `InstallFeatures.aiSearch`.
   - Admin provider cards: key storage and validation, with redaction and its tests, and the per-provider budget
     (dollars or tokens, the model price table and validation that a dollar budget can price every model, alert
     thresholds).
   - The settings API.
   - The admin UI section.
   - Nothing runs yet.
7. **The provider interface and OpenAI.**
   - `providers/types.ts`, `providers/openai.ts` (Responses API with the web search tool and URL citation
     annotations), the price table, and error classification.
   - Recorded fixtures cover success, no citations, 401, 429, 5xx, timeout and a malformed body.
   - There is no network access in tests. A separate `npm run aisearch:smoke` script runs against the real API with
     a cap of about $1.
8. **Execution pipeline.**
   - The queue, DLQ, Lambda and the monitor dispatch.
   - Deterministic ids, the claim/lease, retries versus permanent failures, the budget reservation and suspension,
     Run now and cancel.
   - Tests:
     - idempotency (a duplicate message runs once)
     - provider budgets in dollars and in tokens under concurrent claims
     - the project cap
     - settling reservations to actual usage
     - the month rollover
     - alert thresholds firing once
     - a suspended provider and a suspended project
     - failed-execution accounting
9. **Deterministic analysis and metrics.**
   - Matching brand, alias and domain (Unicode-aware, word-bounded).
   - Citation normalisation (own versus competitor), list-order ranks only for ordered lists.
   - The `/visibility`, `/citations` and `/responses` endpoints.
   - Fixtures of responses with known expected outcomes, and tests that metrics use the right denominators.
10. **Dashboard Setup, Prompts and a basic Visibility tab**, with mock data.
11. **MCP tools.** `get_ai_visibility`, `list_ai_prompts`, `list_ai_responses`, `get_ai_citations` and
    `start_ai_visibility_check`. Tests cover authorization, owner-only start and budget refusal.

### Phase 3: competitive intelligence

12. **Competitors.** Competitor settings, per-entity mention and citation facts, share of voice, competitive
    visibility (API and UI).
13. **Topics and dimensions.** Topic, language and market filters, trends by provider and model, and model-change
    markers on charts.
14. **Prompt suggestions.** Uses the agents' model, with input from the crawl, top landing pages, goals and Search
    Console queries. Each suggestion gets a rationale, the owner accepts or rejects it, and the token cost counts
    against the project's cap.
15. **Model-assisted classification.** Recommendation, sentiment, inaccurate or missing information, with verbatim
    evidence checks and confidence. Also a re-analysis job that rebuilds days from the S3 raw responses.
16. **More providers.** The Anthropic provider (Messages API with the web search tool; the dependency is already
    there), then Perplexity (Sonar) and Gemini (grounding with Google Search, including resolving redirect URLs).
    One PR each.

### Phase 4: agent intelligence

17. **Findings plumbing and checks.** `ai_visibility` category, `ai_search` source, `refs`, the deterministic
    opportunity checks after each run, and the Opportunities tab.
18. **Site review agent.** Gets the AI search tools and the `ai_visibility` category, combining AI visibility with
    conversions and performance in its ranking.
19. **GitHub Agent.** The brief section for AI findings and the content guardrails in the system prompt. Tests cover
    the brief contents and injection fixtures.

### Phase 5: automated improvements loop

20. **Deployment detection.** For a finding with a merged PR (`sweepPrStates`), the deployment is the first release
    after the merge, or the merge time when the project reports no releases. The PR and release are shown on the
    finding.
21. **Before/after measurement.**
    - It compares the finding's prompts and topics in equal windows before and after the deployment, with minimum
      sample sizes, against control topics the change didn't target.
    - It reports confounders: provider model changes in either window (`model_version`), prompt set edits, and the
      overall traffic trend.
    - The verdict is "improved / no clear change / regressed", never "caused".
    - Also covers AI traffic sessions and conversions to the changed pages.
    - Exposed in the UI, MCP and Slack (an `ai_visibility` trigger kind).
22. **Documentation and positioning.** `FEATURES.md` and README sections for the shipped capabilities only.

---

## 12. Assumptions, blockers and decisions for review

**Decided on 2026-12-03:** the recommendations below are accepted. Item 7 changed: every provider the install brings
a key for gets its own monthly budget, in dollars when WGO can price the models and in tokens otherwise (section
4.4). Each project can also get an optional dollar cap.

**Decisions (my recommendation first):**

1. **Where provider keys live.**
   - *Recommended:* per install, set by admins, like the GitHub Agent's Claude key, with a per-project switch and
     budget. A BYOC install is one customer.
   - *Alternative:* per-project keys (`ai-search/<provider>/<projectId>`), if one install serves several paying
     customers. The secret naming above allows adding this later.
2. **Opportunities as `site_findings`.** Recommended: yes. The alternative is a separate `ai_opportunities` table
   with its own lifecycle, MCP tools and fix target, which would duplicate the findings workflow.
3. **"AI Search Agent" and "WGO Brain".** Recommended: AI search tools and a category inside the site review agent,
   plus deterministic checks, with no new orchestrator. Is a Brain-style cross-finding ranking wanted in this
   project, or later?
4. **Scheduling.** Recommended: the existing monitor tick plus SQS, rather than per-project EventBridge Scheduler
   schedules.
5. **Which model does analysis and suggestions.**
   - *Recommended:* the agents' existing model config (Claude on Bedrock by default, in the customer's account).
   - *Consequence:* model-assisted features need that config to be usable. The cost counts against the AI search
     budget.
   - *Alternative:* the search provider's key (for example OpenAI), which adds a second model config.
6. **AI attribution older than raw retention.**
   - *Recommended:* rollups get the `ai_source` dim from deploy onwards, and hours still in raw retention are
     recounted.
   - *Older history:* shows "AI attribution starts on {date}" rather than an approximation from the stored
     referrer-host rollups, which would miss `utm_source`-only visits.
7. **Budgets are required, one per provider.** A provider key can't be saved without a monthly budget. There is no
   unlimited option, and $10 a month is suggested. The budget is in dollars, or in tokens for models WGO can't
   price. Projects can have an optional dollar cap.
8. **Engagement definition.** Recommended: reuse the Search Console report's bounce (one pageview, no clicks),
   plus pageviews per session and duration. There is no "engaged session" concept in WGO today.

**Assumptions and blockers:**

- **Provider APIs and prices** change often. The OpenAI Responses web search tool, Anthropic's web search tool,
  Perplexity Sonar and Gemini grounding are to be verified against current documentation in each provider PR. The
  price tables live in code and are labelled as estimates.
- **Unverified referrers.** Several hosts in the registry (Copilot surfaces, app package names) are unverified. They
  are marked `verified: false` and confirmed from real data as it appears. Current volumes on pingis.net are a
  handful of sessions a month.
- **API results differ from consumer apps** (personalisation, memory, location, model versions, product-specific
  retrieval). Every visibility view and MCP response says so.
- **Real-provider validation needs keys and a small budget.** That means an OpenAI key, and later Anthropic,
  Perplexity and Gemini keys, for pingis.net and wgo-analytics.com, with a cap of about $5 per provider.
- **The marketing site isn't in this repository.** Positioning changes there are out of scope here. `FEATURES.md`
  and the README are updated as features ship.
- **The dashboard has no automated tests.** UI checks are typecheck, mock mode and Playwright screenshots, as for
  other pages.
