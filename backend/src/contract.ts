/**
 * API contract between the WGO backend and dashboard.
 * The dashboard keeps a verbatim copy in dashboard/src/api/contract.ts — keep them in sync.
 *
 * Auth: every /api/* route requires `Authorization: Bearer <Cognito ID token>`.
 * Time params (`from`, `to`, `before`) are ISO-8601 strings. Timestamps in responses are ISO-8601 strings.
 */

// ---------- runtime config (served as /config.json next to the dashboard) ----------
export interface RuntimeConfig {
  apiUrl: string; // https://xxx.execute-api.region.amazonaws.com  (no trailing slash; routes below are appended)
  ingestUrl: string; // same host as apiUrl in practice; SDK endpoint + OTLP base
  wsUrl: string; // wss://yyy.execute-api.region.amazonaws.com/live
  sdkUrl: string; // https://dzzz.cloudfront.net/sdk/v1/wgo.js
  region: string;
  userPoolId: string;
  userPoolClientId: string;
  /** Local development only (backend/dev/server.mts): skip Cognito and act as this email. Never set in deployed configs. */
  devEmail?: string;
  /** Optional MapLibre style URLs for the visitor map (default: OpenFreeMap dark / positron, OpenStreetMap data). */
  mapStyleUrl?: string;
  mapStyleUrlLight?: string;
  /** Email domains allowed to sign up (empty/absent = anyone); shown as a hint on the sign-up screen. */
  allowedEmailDomains?: string[];
  /** False when self sign-up is off (AllowSelfSignup=false) and accounts are created in Cognito; the sign-in page then hides "Create account". Absent = on. */
  selfSignup?: boolean;
  /** True when the sign-in page offers "Continue with Google" (GoogleSignInClientId). Absent = off. */
  googleSignIn?: boolean;
  /** Cognito managed login (the CognitoDomain stack output, e.g. https://wgo-1a2b3c4d.auth.eu-west-1.amazoncognito.com): Google sign-in goes through it. */
  authDomain?: string;
  /** When this install was deployed (ISO time), and the git commit it was built from with that commit's date; empty when not deployed from a git checkout. */
  deployedAt?: string;
  commit?: string;
  commitDate?: string;
  /** False turns off the dashboard's check for newer commits on GitHub (UPDATE_CHECK=false). Absent = on. */
  updateCheck?: boolean;
  /** True when the install runs in Workspaces mode (template parameter Workspaces, docs/workspaces.md). Absent = off. */
  workspaces?: boolean;
  /** Workspaces mode: an external page for a workspace's plan and billing (BillingUrl); "Plan & billing" opens it with a hand-off token. */
  billingUrl?: string;
  /** Workspaces mode: the terms of service that creating a workspace requires agreeing to (TermsUrl). Absent = none. */
  termsUrl?: string;
  /** Where AI assistants connect over MCP (the McpUrl stack output, e.g. https://wgo.example.com/mcp). Whether MCP is on is Me.features.mcp. */
  mcpUrl?: string;
  /**
   * An install-wide message shown at the top of the dashboard (shell/InstallNotice.tsx), for whoever runs this install
   * to tell its users something, e.g. a hosting provider about maintenance or the install's subscription. Absent = none.
   * scripts/deploy.sh never writes it.
   */
  notice?: InstallNotice;
}

export interface InstallNotice {
  /** Changes whenever the message does: a dismissal hides only the notice with this id. */
  id: string;
  level: 'info' | 'warning';
  text: string;
  /** An https link shown after the text. */
  link?: { label: string; href: string };
  /** Who sees it. Absent = everyone signed in. */
  audience?: 'admins' | 'everyone';
}

// ---------- accounts & projects ----------
export type Role = 'owner' | 'member';

export interface Project {
  id: string;
  name: string;
  writeKey: string; // public key used by the SDK and OTLP exporters
  role: Role; // caller's role
  createdAt: string;
  // raw events, logs, spans and metric points (Parquet files in S3) older than `days` are deleted daily, a whole
  // day at a time; hourly Overview rollups are kept 400 days. maxDays is the stack's MaxRetentionDays.
  retention: { days: number; defaultDays: number; maxDays: number };
  // which hosts count as development traffic besides the built-in ones
  devTraffic: DevTrafficSettings;
  workspaceId?: string | null; // Workspaces mode only: the workspace the project belongs to
}

// PATCH /api/projects/{pid} {devTraffic} (owners only). Development traffic is stored with AnalyticsEvent.bot =
// 'development' and left out like bots unless `dev=1`. Built in: localhost, loopback/private/link-local addresses,
// single-label names, local-only domains (.localhost, .local, .internal, .lan, …) and pages opened from disk (file:);
// these are also checked against the page URL at query time, so events stored before flagging count too. Mobile SDK
// events never are.
//   hosts: extra wildcard patterns on the page's hostname, e.g. "*.vercel.app" or "*.test" (case-insensitive,
//          `*` = anything; at most 50). Applies to events arriving within a minute after saving.
export interface DevTrafficSettings {
  hosts: string[];
}

// GET /api/projects/{pid}/upload-key and POST /api/projects/{pid}/rotate-upload-key (owners only; 403 otherwise)
//   CI secret for `wgo-sourcemaps` / POST /sourcemaps/upload-url (header x-wgo-upload-key). Created on first read.
export interface UploadKey {
  uploadKey: string; // uk_…
}

// GET /api/projects/{pid}/server-key and POST /api/projects/{pid}/rotate-server-key (owners only; 403 otherwise)
//   Secret for your own backend: the privacy API (POST /privacy/erasures, header x-wgo-server-key). Created on first read.
export interface ServerKey {
  serverKey: string; // sk_…
}

// GET /api/projects/{pid}/import-key and POST /api/projects/{pid}/rotate-import-key (owners only; 403 otherwise)
//   Secret for the systems that send records to the project's datasets (POST /import/v1/{dataset}, header
//   x-wgo-import-key). It can only add and delete records. Created on first read.
export interface ImportKey {
  importKey: string; // ik_…
}

// GET  /api/projects/{pid}/erasures -> ErasureRequest[]   (owners only), newest first
// POST /api/projects/{pid}/erasures  ErasureInput -> ErasureRequest   (owners only)
// POST /privacy/erasures  ErasureInput -> 202 ErasureRequest   (header x-wgo-server-key)
// GET  /privacy/erasures/{id} -> ErasureRequest                (header x-wgo-server-key)
// GDPR requests: the maintenance job finds one person's data and deletes or de-identifies it, within about 15 minutes.
//   delete      removes the person's events, visitor days, recordings, survey responses and identity pairs.
//   deidentify  keeps their events with every id replaced by a pseudonym (one per person, never stored) and no
//               location or identify() traits, so totals don't change. That is pseudonymised data, not anonymous data.
// Recordings and survey responses are deleted in both modes. Filing the same request again returns the pending one;
// a delete replaces a pending deidentify; a delete after a completed deidentify is refused (409).
export type ErasureMode = 'delete' | 'deidentify';
export type ErasureStatus = 'pending' | 'done' | 'failed';

export interface ErasureInput {
  /** the identified user (what identify() was given); covers the anonymous ids the user's browsers had too */
  userId?: string;
  /** an anonymous visitor that never identified */
  anonId?: string;
  mode: ErasureMode;
}

export interface ErasureCounts {
  events: number;
  visitorDays: number;
  replayChunks: number;
  recordings: number;
  surveyResponses: number;
  identities: number;
  files: number;
  llmCalls?: number; // LLM calls of the user (llm_calls); absent in requests filed before LLM calls were erased
}

export interface ErasureRequest {
  id: string;
  mode: ErasureMode;
  status: ErasureStatus;
  /** the subject while the request is pending or failed; null once done */
  userId: string | null;
  anonId: string | null;
  /** keyed hash of the subject, kept after it's done as the record that it was */
  subjectHash: string;
  requestedBy: string; // a member's email, or 'server key'
  createdAt: string;
  completedAt: string | null;
  error: string | null;
  counts: ErasureCounts | null;
}

// GET /api/projects/{pid}/site                    -> ProjectSite   (any member)
// GET /api/projects/{pid}/site/image?day=YYYY-MM-DD -> { image: string }  a data:image/jpeg URL; 404 once replaced
// The public website behind a project: the origin with the most pageviews in the last 3 days (re-checked daily,
// localhost and private addresses left out), and a screenshot of its homepage taken at most once a day. `image`
// is null until the first screenshot works; the dashboard caches the image per `day`. `icon` is the site's favicon
// (best of SVG, apple-touch-icon, largest <link rel=icon>, /favicon.ico) fetched in the same daily visit.
export interface ProjectSite {
  origin: string | null; // e.g. https://www.example.com
  icon: string | null; // data:image/… URL, at most 64 KB
  image: { day: string; takenAt: string } | null; // day = YYYY-MM-DD (UTC) the screenshot was taken
}

export interface Member {
  email: string;
  role: Role;
  createdAt: string;
}

// GET    /api/me                                  -> Me
// POST   /api/projects            {name}          -> Project       (caller becomes owner)
// GET    /api/projects/{pid}                      -> Project
// PATCH  /api/projects/{pid}      {name?, retentionDays?} -> Project (owner)
// DELETE /api/projects/{pid}                      -> {ok: true}    (owner; gone at once, its data is removed in the background)
// POST   /api/projects/{pid}/rotate-key           -> Project       (owner)
// GET    /api/projects/{pid}/members              -> Member[]
// POST   /api/projects/{pid}/members  {email}     -> Member        (owner; invited user gains access on next login with that email)
// DELETE /api/projects/{pid}/members/{email}      -> {ok: true}    (owner; cannot remove last owner)
export interface Me {
  email: string;
  projects: Project[];
  admin: boolean; // can see what the install costs and manage budgets (ADMIN_EMAILS; unset: the first project's owners)
  features: InstallFeatures;
  // Workspaces mode only (RuntimeConfig.workspaces): the caller's workspaces and the invites waiting for them
  workspaces?: Workspace[];
  invites?: WorkspaceInvite[];
}

// ---------- workspaces (Workspaces mode, docs/workspaces.md) ----------
// Every project belongs to a workspace; its members see all of its projects. Workspace owners and admins are owners
// of every project in it. `admin` in Me is then the platform's operators (ADMIN_EMAILS) only.
export type WorkspaceRole = 'owner' | 'admin' | 'member';
export interface Workspace {
  id: string;
  name: string;
  role: WorkspaceRole; // caller's role
  createdAt: string;
  pausedReason: string | null; // collection is paused for every project in it ('limit': the monthly volume is used up; or set by the platform)
  limits: WorkspaceLimits; // what applies now (its own, else the platform's defaults); null fields: no limit
  usage: WorkspaceUsage;
  features: Record<WorkspaceFeature, boolean>; // what its projects can use: on for the install and allowed by its limits
  mcpEnabled: boolean; // its own MCP switch (owners and admins, PATCH .../mcp); AI assistants reach it when this and features.mcp are on
  billing: WorkspaceBilling | null; // set by the platform's billing service (platform API), shown as is
}
// What a workspace may use, set by the platform's admins or its billing service (PATCH /platform/workspaces/{wid}).
export type WorkspaceFeature = 'fixAgent' | 'siteReview' | 'aiSearch' | 'googleAds' | 'outreach' | 'recordings' | 'mcp';
export const WORKSPACE_FEATURES: WorkspaceFeature[] = ['fixAgent', 'siteReview', 'aiSearch', 'googleAds', 'outreach', 'recordings', 'mcp'];
export interface WorkspaceLimits {
  monthlySignals: number | null; // events, recordings, spans, logs and metric points per UTC month; collection pauses when reached
  projects: number | null;
  seats: number | null; // members and pending invites
  retentionDays: number | null; // the longest raw-data retention its projects can keep
  features: Partial<Record<WorkspaceFeature, boolean>>; // false: not allowed (absent: allowed)
}
export interface WorkspaceUsage {
  month: string; // YYYY-MM (UTC)
  signals: number; // this month so far, from the hourly rollups: whole hours up to countedUntil
  projects: number;
  seats: number; // members and pending invites
  checkedAt: string | null; // when `signals` was last counted
  countedUntil: string | null; // the end of the last hour `signals` includes (the current hour is added after it ends)
}
export interface WorkspaceBilling {
  plan: string | null; // e.g. "Pro"
  status: string | null; // e.g. "Payment failed: update your card"
  manageable: boolean; // "Plan & billing" opens the billing page (RuntimeConfig.billingUrl) for owners
}
export interface WorkspaceMember { email: string; role: WorkspaceRole; createdAt: string }
export interface WorkspaceInvite {
  id: string;
  workspaceId: string;
  workspaceName: string;
  email: string;
  role: WorkspaceRole;
  invitedBy: string;
  createdAt: string;
  expiresAt: string;
  emailed?: boolean; // POST .../invites only: whether the invite email went out (false: email is off or SES refused it)
}
export interface WorkspaceMembers { members: WorkspaceMember[]; invites: WorkspaceInvite[] }
// GET    /api/workspaces                                  -> Workspace[]
// POST   /api/workspaces              {name, acceptTerms?} -> Workspace       (the caller becomes its owner; acceptTerms: true is required when RuntimeConfig.termsUrl is set)
// GET    /api/workspaces/{wid}                            -> Workspace
// PATCH  /api/workspaces/{wid}        {name}              -> Workspace        (owner or admin)
// DELETE /api/workspaces/{wid}                            -> {ok: true}       (owner; deletes every project in it)
// GET    /api/workspaces/{wid}/members                    -> WorkspaceMembers
// PATCH  /api/workspaces/{wid}/members/{email} {role}     -> WorkspaceMember  (owner)
// DELETE /api/workspaces/{wid}/members/{email}            -> {ok: true}       (owner or admin, or yourself to leave; not the last owner)
// POST   /api/workspaces/{wid}/invites {email, role?}     -> WorkspaceInvite  (owner or admin; only owners invite owners; emails the invitee)
// DELETE /api/workspaces/{wid}/invites/{id}               -> {ok: true}       (owner or admin)
// POST   /api/invites/{id}/accept                         -> Workspace        (the invited email only)
// DELETE /api/invites/{id}                                -> {ok: true}       (the invited email declines)
// POST   /api/workspaces/{wid}/billing-link                -> {url}            (owner; RuntimeConfig.billingUrl with a 10-minute hand-off token)
// PATCH  /api/workspaces/{wid}/mcp    {enabled}           -> Workspace        (owner or admin; whether AI assistants may reach it)

// ---------- platform API (Workspaces mode, docs/workspaces.md) ----------
// For whatever runs the platform around WGO, e.g. a billing service: /platform/... on the API, authorized with AWS IAM
// (SigV4, execute-api:Invoke in this account), not Cognito.
export interface PlatformWorkspace {
  id: string;
  name: string;
  createdAt: string;
  createdBy: string;
  owners: string[];
  members: number;
  limits: WorkspaceLimits | null; // its own (null: the defaults apply)
  effectiveLimits: WorkspaceLimits;
  usage: WorkspaceUsage;
  pausedReason: string | null;
  billing: WorkspaceBilling | null;
  terms: { url: string; acceptedAt: string } | null; // the terms (TermsUrl) createdBy agreed to on creating it; null: none asked for
}
export interface PlatformWorkspacePatch {
  limits?: Partial<WorkspaceLimits> | null; // merged into its own limits (null: back to the defaults)
  billing?: Partial<WorkspaceBilling> | null; // shown to its members as is
  pausedReason?: string | null; // pause collection for another reason than its volume (e.g. 'billing'); null resumes
}
export interface PlatformHandoff { workspaceId: string; workspaceName: string; email: string; role: WorkspaceRole }
// GET   /platform/workspaces                 -> PlatformWorkspace[]
// GET   /platform/workspaces/{wid}           -> PlatformWorkspace
// PATCH /platform/workspaces/{wid} PlatformWorkspacePatch -> PlatformWorkspace
// GET   /platform/defaults                   -> WorkspaceLimits      (what workspaces without their own limits get)
// PUT   /platform/defaults WorkspaceLimits   -> WorkspaceLimits
// GET   /platform/handoff/{token}            -> PlatformHandoff      (the token of a billing link: who opened it, for which workspace; 10 minutes)
// The platform's admins (Me.admin) have the same in the dashboard: GET /api/install/workspaces[/{wid}], PATCH /api/install/workspaces/{wid},
// GET|PUT /api/install/workspace-defaults.
// POST   /api/projects {name, workspaceId?}: workspaceId is required unless the caller administers exactly one workspace

// A workspace's own AI (Workspaces mode): every AI feature runs on the workspace's own Claude API key, never on the
// platform's account; OpenAI and Gemini keys are for AI search only. Keys are never returned, only their last 4 characters.
export interface AiKeyInfo { hint: string; setBy: string; setAt: string }
export interface WorkspaceAi {
  keys: Partial<Record<AiProviderId, AiKeyInfo>>;
  model: { modelId: string; effort: FixEffort; updatedBy: string | null; updatedAt: string | null }; // the Claude model AI features use
  models: FixModelOption[]; // Claude API models to pick from
}
// GET    /api/workspaces/{wid}/ai                            -> WorkspaceAi (any member)
// PUT    /api/workspaces/{wid}/ai/keys/{provider} {apiKey}   -> WorkspaceAi (owner or admin; the provider checks the key first)
// DELETE /api/workspaces/{wid}/ai/keys/{provider}            -> WorkspaceAi (owner or admin)
// PATCH  /api/workspaces/{wid}/ai/model {modelId?, effort?}  -> WorkspaceAi (owner or admin)
// The workspace's AI search providers (models, budgets) work like the install's, with the workspace's keys:
// GET /api/workspaces/{wid}/ai-search, PUT|DELETE /api/workspaces/{wid}/ai-search/providers/{provider},
// POST /api/workspaces/{wid}/ai-search/providers/{provider}/test -> AiSearchInstall / AiProviderTest (owner or admin)
/** What admins turned on for the whole install (dashboard, not deploy settings). */
export interface InstallFeatures {
  fixAgent: boolean; // the GitHub Agent
  mcp: boolean; // the MCP server for AI assistants (the install-wide switch; in Workspaces mode each workspace has its own too)
  slackApp: boolean; // the install has a Slack app: "Add to Slack" works in every project
  siteReview: boolean; // Site reviews (on the GitHub Agent's model)
  googleAds: boolean; // Google Ads: the install has a Google OAuth client and an Ads developer token
  aiSearch: boolean; // AI search monitoring (provider keys and budgets on the AI search page)
}
// GET /api/install (admins): the install-wide settings behind InstallFeatures
export interface InstallSettings extends InstallFeatures {
  slack: { clientId: string | null; secretSet: boolean; fromEnv: boolean; redirectUrl: string; createAppUrl: string };
  mcpUrl: string | null; // where MCP clients connect (the deployed McpUrl)
}
// PATCH /api/install/mcp {enabled}, PUT /api/install/slack {clientId, clientSecret}, DELETE /api/install/slack

// ---------- AI assistants (MCP): approving and revoking them ----------
// An assistant signs in through /mcp/authorize, which opens the dashboard's consent page (#/connect?<its OAuth query>).
// Nothing reaches the assistant until the person approves it there: MCP requests without an approval get 401.
export interface McpConsentWorkspace {
  id: string;
  name: string;
  available: boolean; // MCP is on for it (its own switch and its plan)
  granted: boolean; // already approved for this assistant
}
export interface McpAuthorizeInfo {
  clientId: string;
  clientName: string; // what the assistant calls itself (it chose this when it registered)
  redirectUri: string; // where the sign-in goes back to
  redirectHost: string; // e.g. "localhost" or "claude.ai"
  local: boolean; // redirectUri is on this computer (localhost): only an app running here receives the sign-in
  approved: boolean; // already approved by you, and a website: the page continues straight away (apps are approved every time)
  workspaces: McpConsentWorkspace[] | null; // Workspaces mode: what you can approve; null: all your projects
}
export interface McpConsentRequest {
  query: string; // the OAuth query /mcp/authorize received, as is
  allow: boolean;
  workspaceIds?: string[]; // Workspaces mode, with allow
}
export interface McpGrant {
  clientId: string;
  clientName: string;
  email: string; // who approved it
  redirectHost: string;
  workspaceIds: string[] | null; // null: all of that person's projects (outside Workspaces mode)
  createdAt: string;
  lastUsedAt: string | null;
}
// GET    /api/mcp/authorize?<OAuth query>            -> McpAuthorizeInfo (400 when the request isn't valid)
// POST   /api/mcp/consent  McpConsentRequest         -> {redirect}  (where the browser goes next: back to the assistant, with its code or access_denied)
// GET    /api/mcp/grants[?workspace={wid}]           -> McpGrant[]  (yours; with workspace: everyone's for it, owners and admins)
// DELETE /api/mcp/grants/{clientId}[?workspace={wid}&email=] -> {ok: true} (yours, or with workspace: removes that workspace from anyone's, owners and admins)

// ---------- product analytics ----------
export type EventType = 'pageview' | 'click' | 'error' | 'http_error' | 'custom' | 'vitals' | 'identify' | 'scroll';

export interface AnalyticsEvent {
  id: string;
  type: EventType;
  ts: string;
  sessionId: string | null;
  anonId: string | null;
  userId: string | null;
  url: string | null;
  path: string | null;
  title: string | null;
  referrer: string | null;
  // click
  selector: string | null;
  elementText: string | null;
  elementTag: string | null;
  trackName: string | null; // data-track / data-wgo value
  // error
  errorMessage: string | null;
  errorStack: string | null;
  errorSource: string | null;
  fingerprint: string | null;
  missingSourcemaps?: MissingSourcemaps; // set when errorStack points at scripts without an uploaded source map
  // http_error
  httpMethod: string | null;
  httpUrl: string | null;
  httpRoute: string | null; // normalized: query stripped, ids replaced with :id
  httpStatus: number | null;
  durationMs: number | null;
  // custom
  name: string | null;
  // full type-specific payload from the SDK (`d`), plus anything extra
  props: Record<string, unknown>;
  browser: string | null;
  os: string | null;
  device: string | null; // 'desktop' | 'mobile' | 'tablet'
  // approximate viewer location from the IP (CloudFront edge geolocation); IPs are never stored
  country: string | null; // ISO 3166-1 alpha-2, e.g. 'SE'
  region: string | null; // e.g. 'Stockholm County'
  city: string | null;
  lat: number | null; // rounded to 1 decimal (~11 km)
  lon: number | null;
  // the campaign a pageview's landing URL carried (utm_* parameters; an ad click ID without utm_source counts as
  // source google or bing, medium cpc); null on other events
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmTerm?: string | null;
  utmContent?: string | null;
  // why this is left out: a bot ('user-agent' | 'automation' | 'timezone-mismatch') or 'development' traffic
  // (DevTrafficSettings); null for humans
  bot: string | null;
}

export interface Totals {
  events: number;
  pageviews: number;
  clicks: number;
  errors: number;
  httpErrors: number;
  sessions: number;
  users: number; // distinct anon ids
}

// ---------- rich filters ----------
// Every analytics endpoint below (events scope: stats, clicks, pages, errors, http-errors, breakdown, vitals,
// geo, events; logs scope: logs; spans scope: traces, services) accepts `filters=<JSON Filter[]>`.
// Events-scope endpoints leave out bot traffic (AnalyticsEvent.bot) unless `bots=1`, and development traffic
// (bot = 'development', see DevTrafficSettings) unless `dev=1`.
// All filters must match (AND). Fields: a built-in field (see FieldsResponse.builtin), `props.<path>` for event
// properties (nested with dots, e.g. `props.props.plan` for a custom event's `plan`), or for logs/spans
// `attributes.<key>` / `resource.<key>` (OTel keys keep their dots, e.g. `attributes.http.route`).
export type FilterScope = 'events' | 'logs' | 'spans' | 'llm'; // llm: LLM calls (LlmCall fields)
export type FilterOp =
  | 'eq' | 'neq' // exact (numeric fields compare as numbers)
  | 'contains' | 'not_contains' | 'starts_with' | 'ends_with' // case-insensitive
  | 'gt' | 'gte' | 'lt' | 'lte' // numeric when the value is a number, else text order (ISO dates work)
  | 'set' | 'not_set'; // present / missing or empty (no value)
export interface Filter {
  field: string;
  op: FilterOp;
  value?: string;
}

// GET /api/projects/{pid}/fields?scope=events|logs|spans&from&to
//   builtin: fixed fields; discovered: property/attribute keys seen recently, most common first
export interface FieldInfo {
  field: string;
  type: 'text' | 'number' | 'json';
  count?: number; // discovered fields: how many recent rows have it
}
export interface FieldsResponse {
  builtin: FieldInfo[];
  discovered: FieldInfo[];
}

// GET /api/projects/{pid}/fields/values?scope&field&from&to&q  -> top values (most frequent first, max 20)
export interface FieldValuesResponse {
  values: Array<{ value: string; count: number }>;
}

// ---------- triggers (alerts) ----------
// A trigger watches incoming product events, OpenTelemetry logs or spans (its `scope`). When a new row matches
// all its filters (same fields and semantics as above, for that scope), it notifies a destination, at most once
// per cooldown. Matches during the cooldown are counted and reported with the next notification.
//
// GET    /api/projects/{pid}/triggers                 -> Trigger[]
// POST   /api/projects/{pid}/triggers        TriggerInput -> Trigger
// PATCH  /api/projects/{pid}/triggers/{id}   Partial<TriggerInput> -> Trigger
// DELETE /api/projects/{pid}/triggers/{id}            -> { ok: true }
// POST   /api/projects/{pid}/triggers/{id}/test       -> TriggerTestResult   (sends a sample notification now)
//
// Webhook payload (POST, JSON): TriggerWebhookPayload, signed with
//   X-WGO-Signature: sha256=<hex HMAC-SHA256 of the raw body, keyed with the signing secret>
// The secret is the trigger's signingSecret for a one-off webhook URL, and the destination's signingSecret for a saved
// webhook destination (then X-WGO-Destination carries its id), so one receiver can verify every trigger that uses it.
// Webhook URLs on hooks.slack.com receive a Slack-formatted message instead.
export type TriggerDestination =
  | { type: 'webhook'; url: string } // one-off URL: https only; private/internal addresses are rejected
  | { type: 'slack'; integrationId: string } // a Slack channel of the project (see SlackSetup)
  | { type: 'saved'; destinationId: string }; // a saved destination: the project's, or an account's (see Destination)

// ---------- saved destinations ----------
// Reusable places a trigger can notify, at two levels:
//   project: usable by every trigger in the project; any member manages them (like triggers)
//   account: yours, usable by triggers in every project you're a member of; only you manage them. Other members of a
//            project where a trigger uses yours see its name, type and host, never the URL or secret. When you leave
//            a project, its triggers stop sending to your destinations.
// Slack channels are added from a connected Slack workspace (see SlackSetup); webhooks are saved here.
//
// GET    /api/destinations                          -> Destination[]   your account destinations
// POST   /api/destinations          DestinationInput -> Destination     (a webhook)
// PATCH  /api/destinations/{id}     Partial<DestinationInput> -> Destination
// DELETE /api/destinations/{id}                     -> { ok: true }    409 while a trigger uses it
// POST   /api/destinations/{id}/test                -> TriggerTestResult
// GET    /api/projects/{pid}/destinations           -> Destination[]   the project's, then yours: everything a trigger
//                                                                      you save in this project can pick
// POST   /api/projects/{pid}/destinations  DestinationInput -> Destination   (a project webhook)
// PATCH  /api/projects/{pid}/destinations/{id}  Partial<DestinationInput> -> Destination
// DELETE /api/projects/{pid}/destinations/{id}      -> { ok: true }    409 while a trigger uses it
// POST   /api/projects/{pid}/destinations/{id}/test -> TriggerTestResult
export type DestinationLevel = 'project' | 'account';
export interface Destination {
  id: string;
  level: DestinationLevel;
  type: 'webhook' | 'slack';
  name: string; // webhooks: the name given; Slack: the channel, e.g. "#alerts"
  detail: string | null; // webhooks: the URL's host; Slack: the workspace
  url?: string; // webhooks you can edit
  signingSecret?: string; // webhooks you can edit
  owner: string | null; // account destinations: the owner's email
  editable: boolean;
  ref: TriggerDestination; // put this in a trigger's `destination` to use it
  createdBy: string;
  createdAt: string;
}
export interface DestinationInput {
  name: string; // 1-120 characters
  url: string; // https; hooks.slack.com URLs get a Slack message
}

// Kinds of trigger:
//   match:       every new row matching `filters` (checked as data arrives)
//   site_review: a site review finished (scope 'events', no filters, no metric or window); `condition`
//                { reviews: 'done' } notifies about finished reviews, { reviews: 'all' } about failed ones too
//   ai_visibility: an AI visibility finding's before/after measurement is final (scope 'events', no filters, metric or
//                window); `condition` { outcomes: 'all' } notifies about every one, { outcomes: 'changes' } only when
//                answers improved or regressed
//   competitor_watch: a competitor report finished (scope 'events', no filters, metric or window); `condition`
//                { competitorReports: 'changes' } notifies only when competitors changed something, { competitorReports: 'all' }
//                about every finished report (first looks and ones where nothing changed too)
//   threshold: a number over the last `windowMinutes` crosses a value (checked every minute)
//   anomaly:   a number over the last `windowMinutes` is unusual for that time of day, compared with the same window
//              on each of the previous 7 days (checked every minute)
// threshold and anomaly notify when they start firing and when they resolve; the cooldown is the least time between
// two "firing" notifications.
export type TriggerKind = 'match' | 'threshold' | 'anomaly' | 'site_review' | 'ai_visibility' | 'competitor_watch' | 'executive_summary';
export type TriggerAgg = 'count' | 'sessions' | 'session_rate' | 'sum' | 'avg' | 'p75' | 'p95';
export interface TriggerMetric {
  agg: TriggerAgg; // count of matching rows; sessions with a match; share of all sessions with a match (events, 0..1);
                   // sum/avg/p75/p95 of `field` over matching rows (sum: e.g. LLM spend, llm scope costUsd)
  field?: string; // numeric field for sum/avg/p75/p95, e.g. durationMs, props.lcp or costUsd
}
export type TriggerCondition =
  | { op: 'above' | 'below'; value: number } // threshold ("below 1" over 30 minutes: nothing arrived)
  | { direction: 'up' | 'down' | 'either'; sensitivity: 'low' | 'medium' | 'high' } // anomaly
  | { reviews: 'done' | 'all' } // site_review: finished reviews, or failed ones too
  | { outcomes: 'all' | 'changes' } // ai_visibility: every final measurement, or only improved and regressed ones
  | { competitorReports: 'changes' | 'all' } // competitor_watch: reports with changes, or every finished one
  | { summaries: 'all' | 'failed'; summaryId?: string | null }; // executive_summary: every finished run (or only failed ones), of one summary or all
export const TRIGGER_WINDOWS = [5, 15, 30, 60, 360, 1440] as const;

// A trigger's own Slack message: Slack Block Kit blocks (https://api.slack.com/block-kit, max 50; header, section,
// context, divider, actions, image, rich_text) in which any string may contain {{variables}} (SLACK_TEMPLATE_VARIABLES).
// Used when the trigger notifies Slack (a channel, or a hooks.slack.com webhook); other webhooks get the JSON payload.
// If Slack rejects the blocks, the default message is sent instead and the status says so.
export interface SlackTemplate {
  blocks: Array<Record<string, unknown>>;
}
/** Variables of a Slack template. `kinds`: the trigger kinds that have it (all when absent). */
export const SLACK_TEMPLATE_VARIABLES: ReadonlyArray<{ name: string; description: string; kinds?: TriggerKind[] }> = [
  { name: 'headline', description: 'The default header: 🔔 and the trigger name (✅ Resolved when it resolves, [test] for tests)' },
  { name: 'summary', description: 'The default summary: "3 matching events in Shop", or what a threshold/anomaly trigger measured' },
  { name: 'matches_list', description: 'The most recent matches (up to 5), one bullet each', kinds: ['match'] },
  { name: 'trigger.name', description: 'Trigger name' },
  { name: 'project.name', description: 'Project name' },
  { name: 'matches', description: 'Number of matching rows, including ones held back by the cooldown', kinds: ['match'] },
  { name: 'url', description: 'Dashboard link to the matching rows' },
  { name: 'time', description: 'When it fired, in each reader’s own time zone, e.g. “Today 14:05” (in UTC in plain text such as headers)' },
  { name: 'firedAt', description: 'When it fired (ISO 8601, UTC)' },
  { name: 'state', description: 'firing or resolved', kinds: ['threshold', 'anomaly'] },
  { name: 'value', description: 'The measured value, formatted', kinds: ['threshold', 'anomaly'] },
  { name: 'explanation', description: 'What the change comes from, when known', kinds: ['threshold', 'anomaly'] },
  { name: 'event.<field>', description: 'A field of the most recent matching event, e.g. event.path, event.errorMessage, event.props.plan', kinds: ['match'] },
  { name: 'log.<field>', description: 'A field of the most recent matching log record, e.g. log.body, log.service, log.attributes.user_id', kinds: ['match'] },
  { name: 'span.<field>', description: 'A field of the most recent matching span, e.g. span.name, span.durationMs, span.attributes.http.route', kinds: ['match'] },
  { name: 'review.status', description: 'done or failed', kinds: ['site_review'] },
  { name: 'review.origin', description: 'The site reviewed, e.g. https://www.example.com', kinds: ['site_review'] },
  { name: 'review.pages', description: 'Pages reviewed', kinds: ['site_review'] },
  { name: 'review.found', description: 'New findings', kinds: ['site_review'] },
  { name: 'review.stillOpen', description: 'Earlier open findings seen again', kinds: ['site_review'] },
  { name: 'review.resolved', description: 'Earlier findings found fixed', kinds: ['site_review'] },
  { name: 'review.overview', description: 'The agent’s overview of the review (Markdown, may be long)', kinds: ['site_review'] },
  { name: 'review.error', description: 'Why a failed review failed', kinds: ['site_review'] },
  { name: 'findings_list', description: 'The new findings (up to 5, most important first), one bullet each', kinds: ['site_review'] },
  { name: 'outcome.verdict', description: 'improved, no_clear_change, regressed or too_few_answers', kinds: ['ai_visibility'] },
  { name: 'outcome.summary', description: 'What the answers did before and after the change, and what else changed meanwhile', kinds: ['ai_visibility'] },
  { name: 'finding.title', description: 'The finding the change was for', kinds: ['ai_visibility'] },
  { name: 'finding.path', description: 'Its page, or / for the whole site', kinds: ['ai_visibility'] },
  { name: 'pr.number', description: 'The merged pull request’s number', kinds: ['ai_visibility'] },
  { name: 'pr.url', description: 'The merged pull request', kinds: ['ai_visibility'] },
  { name: 'release', description: 'The release it went out with (empty when the site sends none)', kinds: ['ai_visibility'] },
  { name: 'report.status', description: 'done or failed', kinds: ['competitor_watch'] },
  { name: 'report.headline', description: 'The one-line headline of the report', kinds: ['competitor_watch'] },
  { name: 'report.summary', description: 'The report’s digest (Markdown, may be long)', kinds: ['competitor_watch'] },
  { name: 'report.changes', description: 'Number of changes found', kinds: ['competitor_watch'] },
  { name: 'report.competitors', description: 'Number of competitors checked', kinds: ['competitor_watch'] },
  { name: 'report.error', description: 'Why a failed report failed', kinds: ['competitor_watch'] },
  { name: 'changes_list', description: 'The top changes (up to 5, most important first), one bullet each: “Competitor added/changed/removed: text”', kinds: ['competitor_watch'] },
  { name: 'summary.name', description: 'The executive summary’s name', kinds: ['executive_summary'] },
  { name: 'summary.status', description: 'done or failed', kinds: ['executive_summary'] },
  { name: 'summary.period', description: 'The period it covers, e.g. “8–14 Dec 2026”', kinds: ['executive_summary'] },
  { name: 'summary.error', description: 'Why a failed run failed', kinds: ['executive_summary'] },
  { name: 'kpis_list', description: 'The headline KPIs (up to 6), one bullet each with the value and its change: “Visitors: 4,210 ▲ 12%”', kinds: ['executive_summary'] },
  { name: 'highlights_list', description: 'The highlights (up to 5), one bullet each', kinds: ['executive_summary'] },
];

export interface TriggerInput {
  name: string;
  scope?: FilterScope; // what it watches; default 'events'. Can't be changed after creation.
  filters: Filter[]; // at least one for match triggers; may be empty for threshold/anomaly (all rows of the scope)
  destination: TriggerDestination;
  cooldownSeconds?: number; // default 300, min 0, max 86400
  enabled?: boolean; // default true
  kind?: TriggerKind; // default 'match'. Can't be changed after creation.
  metric?: TriggerMetric; // threshold/anomaly
  condition?: TriggerCondition; // threshold/anomaly
  windowMinutes?: number; // threshold/anomaly: one of TRIGGER_WINDOWS
  slackTemplate?: SlackTemplate | null; // the Slack message's design; null or absent: the default message
}

/** Current state of a threshold/anomaly trigger. */
export interface TriggerStatus {
  state: 'ok' | 'firing' | null; // null: not evaluated yet
  since: string | null;
  lastValue: number | null;
  lastEvaluatedAt: string | null;
  baseline: { median: number; low: number; high: number; days: number } | null; // anomaly: the usual range
}

// POST /api/projects/{pid}/triggers/preview  TriggerInput -> TriggerPreview: the number right now, without saving
export interface TriggerPreview {
  value: number | null; // null: no data (avg/percentiles of nothing)
  fires: boolean;
  baseline: TriggerStatus['baseline'];
  window: { from: string; to: string };
  note?: string; // e.g. "Not enough history yet: anomaly triggers need 3 days of data"
}

export interface Trigger extends Required<Omit<TriggerInput, 'metric' | 'condition' | 'windowMinutes' | 'slackTemplate'>> {
  slackTemplate: SlackTemplate | null;
  metric: TriggerMetric | null; // null for match triggers
  condition: TriggerCondition | null;
  windowMinutes: number | null;
  id: string;
  signingSecret: string; // for verifying one-off webhook signatures (saved webhooks use the destination's)
  createdBy: string;
  createdAt: string;
  lastFiredAt: string | null;
  fireCount: number;
  lastStatus: string | null; // e.g. "200", "slack: channel_not_found", "timeout"
  status: TriggerStatus | null; // threshold/anomaly only
  destinationLabel: { name: string; detail: string | null; owner: string | null; type: 'webhook' | 'slack' } | null; // saved destinations
}

export interface TriggerTestResult {
  ok: boolean;
  status: string;
}

export interface TriggerWebhookPayload {
  trigger: { id: string; name: string };
  project: { id: string; name: string };
  firedAt: string;
  scope: FilterScope;
  matches: number; // matching rows in this notification, including ones held back by the cooldown
  events: AnalyticsEvent[]; // events scope: up to 10 most recent matches (empty for other scopes)
  logs?: LogRecord[]; // logs scope: up to 10 most recent matching log records
  spans?: Span[]; // spans scope: up to 10 most recent matching spans
  llmCalls?: LlmCall[]; // llm scope: up to 10 most recent matching LLM calls
  url: string; // dashboard link to the matching rows
  test?: boolean;
  // threshold/anomaly triggers (events/logs/spans are then empty)
  kind?: TriggerKind;
  state?: 'firing' | 'resolved';
  value?: number | null;
  metric?: TriggerMetric;
  condition?: TriggerCondition;
  windowMinutes?: number;
  baseline?: TriggerStatus['baseline'];
  explanation?: string; // events count metrics: what the change comes from (see GET /explain)
  siteReview?: SiteReviewNotice; // site_review triggers (events is then empty; url links to the review)
  aiOutcome?: AiOutcomeNotice; // ai_visibility triggers (events is then empty; url links to the opportunities)
  competitorReport?: CompetitorReportNotice; // competitor_watch triggers (events is then empty; url links to the report)
  executiveSummary?: ExecutiveSummaryNotice; // executive_summary triggers (events is then empty; url links to the run)
}
/** A finished competitor report, as a competitor_watch trigger reports it. */
export interface CompetitorReportNotice {
  id: string;
  status: 'done' | 'failed';
  trigger: CompetitorReport['trigger'];
  baseline: boolean;
  competitors: number;
  changes: number;
  headline: string | null; // the digest's
  summary: string | null; // the digest's, Markdown
  error: string | null;
  top: Array<{ competitor: string; type: CompetitorChangeType; kind: CompetitorItemKind; text: string; importance: CompetitorImportance; url: string }>; // up to 5, most important first
}
/** A final before/after measurement of an AI visibility finding, as an ai_visibility trigger reports it. */
export interface AiOutcomeNotice {
  findingId: string;
  title: string;
  path: string;
  prNumber: number;
  prUrl: string;
  deployedAt: string;
  release: string | null;
  verdict: AiOutcomeMeasurement['verdict'];
  summary: string; // plain text: the numbers before and after, the control questions and what else changed
  measurement: AiOutcomeMeasurement;
}
/** A finished site review, as a site_review trigger reports it. */
export interface SiteReviewNotice {
  id: string;
  status: 'done' | 'failed';
  trigger: 'manual' | 'scheduled' | 'mcp';
  origin: string;
  pages: number;
  found: number; // new findings
  stillOpen: number;
  resolved: number;
  overview: string | null; // the agent's overview, Markdown
  error: string | null; // failed reviews
  findings: Array<{ id: string; title: string; severity: SiteFindingSeverity; category: SiteFindingCategory; path: string }>; // new ones, up to 5, most important first
}

// Slack. A connected workspace (WGO's bot is in it) lets you pick channels from a list, as often as you like, without
// going back to Slack. A workspace and its channels are a project's (any member uses and manages them) or your own
// (only you; your channels are your account destinations, usable in all your projects).
// Channels connected before workspaces existed post through an incoming webhook and keep working.
// A workspace is connected with a bot token: create the WGO Slack app from createAppUrl (pre-filled), click Install
// to Workspace and paste its Bot User OAuth Token. When the instance has a Slack app of its own (set by an admin
// on the Triggers page, `addToSlack`), "Add to Slack" connects one without creating an app.
// GET    /api/projects/{pid}/integrations              -> SlackIntegration[]   the project's channels
// DELETE /api/projects/{pid}/integrations/{id}         -> { ok: true }
// GET    /api/projects/{pid}/slack                     -> SlackSetup   (for the caller)
// POST   /api/projects/{pid}/slack/workspaces {token, level?: 'project'|'account'} -> SlackWorkspace   checked with
//        Slack (auth.test); 400 for a token that isn't a bot token, expires or lacks SLACK_BOT_SCOPES. Connecting a
//        workspace again updates its token.
// GET    /api/projects/{pid}/slack/install?level=project|account -> { url }  (addToSlack only) open it: Slack asks for
//        the workspace, then redirects back to the dashboard
//        (#/p/{pid}/triggers?slack=connected|cancelled|scopes|error&slack_level=…). 409 without an instance app.
// GET    /api/projects/{pid}/slack/workspaces/{wid}/channels -> SlackChannel[]   public channels, and private ones
//        WGO's bot was invited to
// POST   /api/projects/{pid}/slack/workspaces/{wid}/channels {channelId} -> Destination   at the workspace's level
// DELETE /api/projects/{pid}/slack/workspaces/{wid}    -> SlackSetup   409 while channels use it
export const SLACK_BOT_SCOPES = ['chat:write', 'chat:write.public', 'channels:read', 'groups:read'] as const;
export interface SlackSetup {
  addToSlack: boolean; // the instance has a Slack app: "Add to Slack" (GET …/slack/install) connects a workspace
  createAppUrl: string; // opens Slack's "create app" with everything pre-filled; you only pick the workspace
  workspaces: SlackWorkspace[]; // the project's, then your own
}
export interface SlackWorkspace {
  id: string;
  level: DestinationLevel;
  teamName: string | null;
  channels: number; // channels added from it
  createdBy: string;
  createdAt: string;
}
export interface SlackChannel {
  id: string; // e.g. C0123456789
  name: string; // "#alerts"
  private: boolean;
}
export interface SlackIntegration {
  id: string;
  type: 'slack';
  channel: string; // "#alerts"
  teamName: string | null;
  createdBy: string;
  createdAt: string;
}

// ---------- saved views ----------
// A named dashboard page plus its filters and page options, shared by the project's members.
// GET    /api/projects/{pid}/views                -> SavedView[]   (newest first)
// POST   /api/projects/{pid}/views   SavedViewInput -> SavedView
// PATCH  /api/projects/{pid}/views/{id}  Partial<SavedViewInput> -> SavedView
// DELETE /api/projects/{pid}/views/{id}           -> { ok: true }
export interface SavedViewInput {
  name: string; // 1-120 characters
  page: string; // dashboard page id, e.g. "logs", "events", "errors"
  params: string; // URL query string of the page's filters and options, e.g. "lf=%5B…%5D&sev=17" (no time range)
}
export interface SavedView extends SavedViewInput {
  id: string;
  createdBy: string;
  createdAt: string;
}

// ---------- conversion goals ----------
// A goal turns any kind of event into a conversion: a pageview of /thank-you, a click on the signup button, a custom
// `checkout_completed` event. It's described with filters (events scope, same fields and semantics as above).
// A session converts when it has at least one matching event; conversion rate = converting sessions / sessions.
// GET    /api/projects/{pid}/goals                 -> Goal[]   (oldest first)
// POST   /api/projects/{pid}/goals   GoalInput     -> Goal
// PATCH  /api/projects/{pid}/goals/{id}  Partial<GoalInput> -> Goal
// DELETE /api/projects/{pid}/goals/{id}            -> { ok: true }
// GET    /api/projects/{pid}/goals/{id}/funnel     -> GoalFunnel (below)
export interface GoalInput {
  name: string; // 1-120 characters
  filters: Filter[]; // events scope, at least one
  steps?: GoalStep[]; // optional funnel steps before the goal, in order (at most 6); the goal itself is the last step
}
export interface GoalStep {
  name: string; // 1-80 characters
  filters: Filter[]; // events scope, at least one
}
export interface Goal extends GoalInput {
  steps: GoalStep[]; // [] when the goal has no funnel steps
  id: string;
  createdBy: string;
  createdAt: string;
}

// GET /api/projects/{pid}/conversions?from&to[&series=0]   (also /kiosk/v1/conversions)
//   Every goal of the project, counted over raw events (so only within the project's retention). The page filters
//   (`filters`, `bots`) narrow both the goal's events and the sessions it's compared with.
export interface GoalConversions {
  id: string;
  name: string;
  filters: Filter[];
  conversions: number; // matching events
  sessions: number; // sessions with at least one matching event
  users: number; // distinct anon ids among them
  series: number[]; // matching events in 24 equal buckets across [from,to] (empty with series=0)
}
export interface ConversionsResponse {
  sessions: number; // all sessions in range: the denominator of the conversion rate
  users: number;
  goals: GoalConversions[];
}

// GET /api/projects/{pid}/goals/{id}/funnel?from&to[&filters&bots][&steps=<GoalStep[] JSON>]
//   How sessions reach one goal, from raw events (the project's retention). `steps` previews unsaved funnel steps in
//   place of the goal's own. The page filters narrow every number, the denominator included.
//   - steps: the funnel steps and then the goal. A session reaches step i when it has a matching event at or after the
//     time it reached step i-1, so the steps count in order.
//   - drivers: sessions split by entry page, pages viewed and errors hit before converting, source, campaign, AI assistant
//     (an AI_SOURCES id, "(none)" for visits from none), device, browser and country, each with its conversion rate. `best` holds segments that convert clearly better than their
//     baseline (the 95% interval lies above it), sorted by extra conversions; `worst` the ones clearly worse, sorted by
//     conversions missed. The baseline is the overall rate, except for errors: those compare with the other sessions
//     that viewed the page the error happened on, since only sessions that get that far can hit it.
export type DriverDim = 'entry' | 'page' | 'source' | 'campaign' | 'ai' | 'device' | 'browser' | 'country' | 'error';
export interface DriverRow {
  dim: DriverDim;
  key: string; // the page path, referrer host or "(direct)", utm_campaign or "(none)", error message or "GET /api/x 500", device, …
  at: string | null; // errors: the page they happened on
  sessions: number;
  converted: number; // of those sessions, how many converted
  rate: number; // converted / sessions
  baseline: number; // the rate it's compared with: overall, or for errors the other sessions that viewed `at`
  lift: number | null; // rate / baseline (null when the baseline is 0)
  low: number; // 95% (Wilson) interval of the rate
  high: number;
  impact: number; // converted - sessions × baseline: extra (+) or missed (-) conversions
}
export interface FunnelStepResult {
  name: string;
  filters: Filter[];
  sessions: number; // sessions that reached this step in order
  medianSeconds: number | null; // median time from the previous step (null for the first step)
  exits: Array<{ key: string; sessions: number }>; // where the sessions that stopped here left: their last page, top 5
}
export interface JourneyRow {
  pages: string[]; // the session's first pages (up to 3), repeats collapsed; for converting sessions, up to the conversion
  sessions: number;
  converted: number;
  rate: number;
  low: number; // 95% (Wilson) interval of the rate
  high: number;
}
export interface GoalFunnel {
  goal: { id: string; name: string; filters: Filter[] };
  sessions: number; // all sessions in range
  converted: number; // sessions with a goal event (as /conversions)
  steps: FunnelStepResult[]; // the funnel steps, then the goal last
  best: DriverRow[];
  worst: DriverRow[];
  dims: Record<DriverDim, DriverRow[]>; // top 25 per dimension by sessions
  journeys: JourneyRow[]; // top 15 by sessions
}

// GET /api/projects/{pid}/flows?from&to[&filters&bots][&start=<path>][&steps=3..7][&mode=pages|clicks]
//   How sessions move through the site, from raw events (the project's retention): the pages they view one after
//   another (reloads collapsed), step 1 being the entry page or, with `start`, the first view of that page (sessions
//   that never view it are left out). Each step lists its top pages, the rest as '(other)'. The filters choose
//   sessions: a session counts when any of its events matches (bots are left out unless bots=1).
//   mode=clicks: every click is a step of its own between the pages, keyed by its selector (repeated clicks on the
//   same target collapsed); `start` may then also be a selector.
//   Errors: error and http_error events of the session while it was on that page at that step (from its view up to
//   the next step).
export const FLOW_OTHER = '(other)';
export type FlowMode = 'pages' | 'clicks';
export interface FlowError {
  key: string; // the error message (first 200 characters) or "POST /api/checkout 502"
  sessions: number;
}
export interface FlowNode {
  step: number; // 0 = the entry (or start) page
  key: string; // the page path, a click's selector (kind 'click'), or FLOW_OTHER
  kind: 'page' | 'click';
  label?: string; // click: the target's alias, tracked name or text (most common), when it has one
  page?: string; // click: the page it's most clicked on
  sessions: number; // sessions on this page at this step
  exits: number; // of those, sessions that left after this page (on the last step: the rest went on past the chart)
  errors: number; // sessions that hit an error on this page at this step
  errorExits: number; // of those, how many left after this page
  topErrors: FlowError[]; // the most common errors here, top 3
}
export interface FlowLink {
  step: number; // from a node of this step to one of the next
  from: string;
  to: string;
  sessions: number;
}
export interface FlowExitPage {
  path: string;
  views: number; // sessions that viewed it (from the start page on, every step, not only the charted ones)
  exits: number; // sessions whose last page it was
  rate: number; // exits / views
  errorViews: number; // sessions that hit an error on it
  errorExits: number; // of those, sessions that left on it
}
export interface FlowsResponse {
  mode: FlowMode;
  start: string | null;
  steps: number;
  sessions: number; // sessions in the chart: with a pageview (clicks mode: or a click) and, with `start`, that reached it
  nodes: FlowNode[]; // per step, by sessions (FLOW_OTHER last)
  links: FlowLink[];
  exitPages: FlowExitPage[]; // top 10 by exits
}

// GET /api/projects/{pid}/topology?from&to[&filters][&bots][&dev]
//   The monitored system as a graph: visitors → the website(s) → backend services → databases, queues and external
//   APIs, with the traffic between them in time buckets. Spans join to the pageview or click that caused them
//   through the trace id (the web SDK starts it with that event's id), so every edge, down to the database, says
//   which visitor actions sent its traffic. Filters (events scope) choose the website traffic.
export type TopologyNodeKind = 'visitors' | 'web' | 'callers' | 'service' | 'database' | 'queue' | 'external';
export interface TopologyNode {
  id: string; // 'visitors', 'web:{host}', 'callers', 'svc:{service}', 'db:{system}:{name}', 'mq:{system}:{dest}', 'ext:{host}'
  kind: TopologyNodeKind;
  label: string;
  sub: string | null; // e.g. the database name, a queue's destination
  calls: number; // requests it received (visitors: sessions; web: pageviews and clicks)
  errors: number;
  depType: string | null; // databases, queues and RPC services: the kind of dependency it is (a TopologyGroupType.type)
}
/** 'pageview' and 'click' are visitor actions; 'request' is a trace's entry span when no visitor action started it. */
export type TopologyTriggerType = 'pageview' | 'click' | 'request';
export interface TopologyTrigger {
  type: TopologyTriggerType;
  key: string; // path, click selector or span name
  label: string; // path, click alias/name/text, span name
  page: string | null; // clicks: the page it's most clicked on
  count: number;
  errors: number;
  series: number[]; // per bucket
}
export interface TopologyEdge {
  id: string; // `${source}>${target}`
  source: string;
  target: string;
  count: number;
  errors: number;
  avgMs: number | null; // mean duration of the calls (spans), null for visitor → website
  series: number[]; // per bucket
  errorSeries: number[];
  triggers: TopologyTrigger[]; // top TOPOLOGY_TRIGGERS by count; the rest are summed in `otherTriggers`
  otherTriggers: number;
  operations: Array<{ name: string; count: number }>; // top 5: routes, span names, queries
}
export const TOPOLOGY_TRIGGERS = 8;
export interface TopologyResponse {
  from: string;
  to: string;
  bucketMs: number;
  buckets: number;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  backend: boolean; // any spans in the range
  backendEver: boolean; // any spans in the project's stored data (false: OpenTelemetry isn't set up)
  linked: number; // traces started by a pageview or click
  unlinked: number; // traces nothing on the website started (other callers, or an older web SDK)
  hidden: TopologyHiddenNode[]; // nodes left off the map because someone hid them (see topology-hidden)
}

// PUT /api/projects/{pid}/topology-hidden  <- TopologyHideInput -> { ok: true }
//   Hides a node from the map until it's discovered again, e.g. a service or table that was removed from the code:
//   a range leaves it off while all of its traffic there is older than the hiding, and shows it again once it has
//   traffic in a time bucket that starts after it. Its lines go with it, and nodes only they reached. `hidden: false`
//   shows it again at once. Any member can hide nodes.
export interface TopologyHiddenNode {
  id: string;
  kind: TopologyNodeKind;
  label: string;
  sub: string | null;
  hiddenBy: string;
  hiddenAt: string;
}
export interface TopologyHideInput { id: string; hidden: boolean }
/** Hidden nodes a project keeps at most. */
export const TOPOLOGY_HIDDEN_MAX = 500;

// GET /api/projects/{pid}/topology-groups?from&to   -> TopologyGroupsResponse
// PUT /api/projects/{pid}/topology-groups           <- TopologyGroupInput -> TopologyGroupsResponse
//   How the map splits databases, queues and RPC services into nodes: per kind of dependency, the span attribute
//   whose values become nodes (one node per S3 bucket with aws.s3.bucket). Kinds follow the OpenTelemetry
//   conventions: 'db:{db.system}', 'mq:{messaging.system}', 'rpc:{rpc.system}:{rpc.service}'. Any member can edit.
export interface TopologyGroupAttr {
  key: string; // a span attribute on calls of this kind
  spans: number; // calls in the range that have it
  values: number; // its distinct values among them
}
export interface TopologyGroupType {
  type: string;
  kind: 'database' | 'queue' | 'external';
  label: string; // "PostgreSQL", "S3"
  sub: string | null; // "aws-api"
  spans: number; // calls in the range
  attribute: string | null; // the saved choice; null: the default
  defaultAttribute: string | null; // what splits it without a choice (db.namespace for databases), null: one node
  attributes: TopologyGroupAttr[]; // the candidates, most useful first
  updatedBy: string | null;
  updatedAt: string | null;
}
export interface TopologyGroupsResponse { types: TopologyGroupType[] }
export interface TopologyGroupInput {
  type: string;
  attribute: string | null; // null: back to the default
}
/** Nodes one kind of dependency splits into at most; the quieter values share one "(other)" node. */
export const TOPOLOGY_GROUP_NODES = 12;

// GET /api/projects/{pid}/stats?from&to[&compare=0]
//   Ranges of 3+ days (or reaching past the project's retention) without filters are served from hourly
//   rollups: buckets of 1h or more, sessions/users are HyperLogLog estimates (about ±2%).
// GET /api/projects/{pid}/totals?from&to -> Totals   (one window; the dashboard's comparison window)
export interface StatsResponse {
  bucketSeconds: number;
  totals: Totals;
  previous: Totals | null; // same-length window immediately before `from`; null with compare=0 (fetch it from /totals)
  series: Array<{ t: string; pageview: number; click: number; error: number; http_error: number; custom: number }>;
  botSessions?: number; // sessions left out as bots in this range (when bots aren't included)
  devSessions?: number; // sessions left out as development traffic in this range (when it isn't included)
}

// GET /api/projects/{pid}/hours?from&to&tz=Europe/Stockholm[&filters]
//   Traffic per hour of the day in `tz` (an IANA zone, the viewer's), summed over the range. Read like /stats
//   (hourly rollups for long ranges): each UTC hour is placed by its midpoint, so half-hour zones round to an hour.
export interface HoursResponse {
  tz: string;
  hours: Array<{ hour: number; pageviews: number; events: number }>; // 24 rows, hour 0-23
}

// GET /api/projects/{pid}/clicks?from&to&limit=50
export interface ClickRow {
  selector: string;
  elementText: string | null;
  trackName: string | null;
  elementTag: string | null;
  alias: string | null; // the project's readable name for this selector (click aliases), if set
  count: number;
  sessions: number;
  rageClicks: number;
  lastSeen: string;
}

// GET /api/projects/{pid}/frustration?from&to&limit=50&filters  → FrustrationRow[]
// Click targets where visitors got stuck, most frustrating first. Grouped like ClickRow (selector, with the alias
// merging different texts). Rage: 3+ quick clicks (props.rage). Dead: the SDK saw nothing change within 1 s of
// the click (props.dead). Error: a JavaScript error or failed request in the same session within 2 s after the click.
export interface FrustrationSample {
  sessionId: string; // a recorded session where it happened
  at: number; // epoch ms of the click, for the player's ?t= seek
}
export interface FrustrationRow {
  selector: string;
  elementText: string | null;
  trackName: string | null;
  elementTag: string | null;
  alias: string | null;
  clicks: number; // all clicks on the target
  rageClicks: number;
  rageSessions: number;
  deadClicks: number;
  deadSessions: number;
  errorClicks: number;
  errorSessions: number;
  samples: FrustrationSample[]; // up to 3, newest first, only sessions that have a recording
}

// GET /api/projects/{pid}/heatmap?path&from&to&device=desktop|mobile (mobile = phones and tablets; default desktop)
// Click density on one page. Points are page coordinates (not viewport) in 8 px buckets, for clicks made in browser
// windows of the most common width (`vw`, grouped in 100 px steps); `total` counts those clicks.
// `snapshot` is the most recent recorded session of that device type that viewed the page, `at` the epoch ms of
// its pageview: render that page's DOM from the recording behind the points.
export interface HeatmapPoint {
  x: number;
  y: number;
  n: number;
}
export interface HeatmapResponse {
  vw: number;
  points: HeatmapPoint[];
  total: number;
  snapshot: { sessionId: string; at: number } | null;
}

// GET /api/projects/{pid}/scrollmap?path&from&to&device=desktop|mobile (as the heatmap)
// How far down one page was seen. The SDK sends, once per page view, the deepest point the bottom of the browser
// window reached (page px; a `scroll` event). Counts page views in windows of the most common width (`vw`, 100 px
// steps, as the heatmap); `views` of them. `reach[i]` is how many got at least `i * step` px down (reach[0] = views,
// never increasing), `fold` the median window height in px. `snapshot` as in the heatmap.
export interface ScrollmapResponse {
  vw: number;
  views: number;
  step: number;
  fold: number;
  reach: number[];
  snapshot: { sessionId: string; at: number } | null;
}

// Click aliases: a readable name for an autocaptured click target, keyed by its selector.
// GET    /api/projects/{pid}/click-aliases                → ClickAlias[]
// POST   /api/projects/{pid}/click-aliases  ClickAliasInput → ClickAlias (creates or renames)
// DELETE /api/projects/{pid}/click-aliases?selector=…      → { ok: true }
export interface ClickAliasInput {
  selector: string; // 1-512 characters, as captured
  alias: string; // 1-80 characters
}
export interface ClickAlias extends ClickAliasInput {
  updatedBy: string;
  updatedAt: string;
}

// GET /api/projects/{pid}/pages?from&to&limit=50
export interface PageRow {
  path: string;
  views: number;
  sessions: number;
}

// GET /api/projects/{pid}/errors?from&to&limit=100
export interface ErrorGroup {
  fingerprint: string;
  message: string;
  kind: string | null; // error | rejection | resource | manual
  count: number;
  sessions: number;
  firstSeen: string;
  lastSeen: string;
  sampleStack: string | null; // symbolicated when an uploaded source map matches (see minifiedStack)
  minifiedStack: string | null; // the stack as the browser reported it; set only when mapping changed something
  stackFrames?: StackFrame[]; // parsed frames of sampleStack, with code context for mapped ones
  missingSourcemaps?: MissingSourcemaps; // set when sampleStack points at scripts without an uploaded source map
  sampleUrl: string | null;
  source: string | null;
  series: number[]; // 24 equal buckets across [from,to] for a sparkline
  suppressedBy?: string | null; // id of an error suppression rule covering this group (new ones are dropped at ingest)
  fix?: FixSummary | null; // the latest GitHub Agent run for this group (set only when the project uses the GitHub Agent)
}

/**
 * A stack whose frames are in your own scripts but none of them could be mapped: no source map was uploaded for
 * these script files (for this release, or without one). Upload them with the `upload_sourcemaps` MCP tool or the
 * `wgo-sourcemaps` CLI.
 */
export interface MissingSourcemaps {
  release: string | null; // the SDK's release label the stack came from; null when the app sets none
  files: string[]; // script file names without a map, e.g. index-abc123.js (at most 10)
}

export interface StackFrame {
  fn: string | null;
  file: string; // original source path when mapped, else the script URL
  line: number;
  col: number;
  mapped: boolean;
  context?: { start: number; lines: string[] }; // source lines, `start` = 1-based number of lines[0]
}

// GET /api/projects/{pid}/http-errors?from&to&limit=100
export interface HttpErrorGroup {
  method: string;
  route: string;
  status: number; // 0 = network failure
  count: number;
  sessions: number;
  avgDurationMs: number;
  lastSeen: string;
  sampleUrl: string | null;
  sampleTraceId: string | null; // a recent failure's trace id (the SDK's traceparent), when it sent one
}

// GET /api/projects/{pid}/breakdown?from&to&dim=browser|os|device|referrer|country|city|utm_*|ai_source
//   ai_source: visits by the AI assistant they came from (an AI_SOURCES id); visits from none aren't counted. Long ranges
//   read hourly rollups, which have it from the hour it was introduced (and the raw retention before that).
export interface BreakdownRow {
  key: string;
  count: number;
}

// ---------- AI traffic ----------
// Visits that arrived from an AI assistant or AI search service, recognised from the landing pageview's referrer host
// or, failing that, its utm_source (backend lib/aiSources.ts). Filter fields: aiSource (visit-level: every event of
// visits from that source; set = any AI source) and pageviewAiSource (the landing pageview itself, for match triggers).
// WGO can't tell which prompt or answer sent a visit. AI answers on google.com or bing.com, and links copied out of an
// assistant, look like search or direct traffic.
export type AiSourceId =
  | 'chatgpt' | 'claude' | 'perplexity' | 'gemini' | 'copilot' | 'grok' | 'deepseek' | 'mistral' | 'meta' | 'you' | 'phind' | 'poe';
export interface AiSource {
  id: AiSourceId;
  label: string;
  hosts: string[]; // referrer hosts (lower case), each also matching its subdomains; Android apps send their package name
  utmSources: string[]; // utm_source values (lower case), matched exactly after trimming
  verified: boolean; // seen in real traffic or documented by the vendor; the others are expected but not yet confirmed
}
// Left out on purpose (ambiguous): www.google.com (AI Overviews / AI Mode), bing.com (Copilot answers on Bing), x.com
// (Grok inside X), kagi.com (search and assistant share the host), edgeservices.bing.com (also other Edge features).
export const AI_SOURCES: AiSource[] = [
  { id: 'chatgpt', label: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com', 'com.openai.chatgpt'], utmSources: ['chatgpt.com', 'chatgpt', 'chat.openai.com'], verified: true },
  { id: 'claude', label: 'Claude', hosts: ['claude.ai', 'com.anthropic.claude'], utmSources: ['claude.ai', 'claude'], verified: false },
  { id: 'perplexity', label: 'Perplexity', hosts: ['perplexity.ai', 'ai.perplexity.app.android'], utmSources: ['perplexity.ai', 'perplexity'], verified: false },
  { id: 'gemini', label: 'Gemini', hosts: ['gemini.google.com', 'bard.google.com', 'com.google.android.apps.bard'], utmSources: ['gemini.google.com', 'gemini'], verified: true },
  { id: 'copilot', label: 'Microsoft Copilot', hosts: ['copilot.microsoft.com', 'copilot.cloud.microsoft'], utmSources: ['copilot.microsoft.com', 'copilot.com', 'copilot'], verified: false },
  { id: 'grok', label: 'Grok', hosts: ['grok.com'], utmSources: ['grok.com', 'grok'], verified: false },
  { id: 'deepseek', label: 'DeepSeek', hosts: ['chat.deepseek.com'], utmSources: ['chat.deepseek.com', 'deepseek'], verified: false },
  { id: 'mistral', label: 'Le Chat (Mistral)', hosts: ['chat.mistral.ai'], utmSources: ['chat.mistral.ai'], verified: false },
  { id: 'meta', label: 'Meta AI', hosts: ['meta.ai'], utmSources: ['meta.ai'], verified: false },
  { id: 'you', label: 'You.com', hosts: ['you.com'], utmSources: ['you.com'], verified: false },
  { id: 'phind', label: 'Phind', hosts: ['phind.com'], utmSources: ['phind.com', 'phind'], verified: false },
  { id: 'poe', label: 'Poe', hosts: ['poe.com'], utmSources: ['poe.com'], verified: false },
];

// GET /api/projects/{pid}/ai-traffic?from&to&goalId&filters&bots&dev  (members; kiosk-readable)
//   Visits from AI assistants next to organic search and all traffic, from raw events: sessions with events in the
//   range, each counted once. A visit's AI source is that of its first landing pageview with one; organic search is a
//   landing referrer from a search engine (Google, Bing, DuckDuckGo, Ecosia, Brave, Yahoo, Yandex, Baidu) without a
//   paid campaign medium, on visits from no AI source. Bounce: one pageview and no clicks. With goalId, conversions are
//   sessions with an event matching the goal's filters (its steps aren't required).
//   - rawFrom: null when raw events cover the whole range, else where the counts start (the project's retention or
//     the first stored events); the Overview's ai_source breakdown covers longer ranges from hourly rollups.
//   - series: AI sessions per source by the bucket their visit started in, over [rawFrom ?? from, to).
//   - landingPages: the pages AI visits landed on (top 50 by sessions), with the source that sent most of them.
//   - limitations: what the numbers can't show, as sentences to show as they are.
export interface AiTrafficRow {
  key: AiSourceId | 'ai' | 'organic' | 'all';
  label: string;
  sessions: number;
  visitors: number;
  pageviewsPerSession: number | null;
  avgDurationMs: number | null; // first to last event of the session in the range
  bounces: number;
  bounceRate: number | null;
  conversions: number | null; // with a goal
  conversionRate: number | null;
}
export interface AiTrafficReport {
  range: { from: string; to: string };
  rawFrom: string | null;
  goal: { id: string; name: string } | null;
  bucketSeconds: number;
  sources: AiTrafficRow[]; // AI sources with any sessions, most first
  ai: AiTrafficRow; // all AI sources together
  organic: AiTrafficRow;
  all: AiTrafficRow;
  series: Array<{ t: string; sessions: Partial<Record<AiSourceId, number>> }>;
  landingPages: Array<{ path: string; sessions: number; bounces: number; conversions: number | null; source: AiSourceId }>;
  limitations: string[];
}

// ---------- AI search: what AI assistants answer about a project ----------
// WGO asks AI providers (through their APIs, with web search on) the questions a project sets up, and records what
// they answer and cite. Off until an admin turns it on (InstallFeatures.aiSearch) and adds a provider key with a
// monthly budget; then project owners set it up per project. API answers can differ from what the consumer apps show.
export type AiProviderId = 'openai' | 'anthropic' | 'gemini';
export interface AiProviderInfo {
  id: AiProviderId;
  label: string;
  keyPlaceholder: string;
  keyNote?: string; // what kind of key to create, when the provider has several
  location: boolean; // whether its web search can be asked as from a place (AiLocation, a prompt's market)
  keysUrl: string; // where to create an API key
  usageUrl: string; // the provider's own usage and billing page (authoritative; WGO's costs are estimates)
  limitsUrl: string; // where to set a spending limit at the provider too
}
export const AI_PROVIDERS: AiProviderInfo[] = [
  { id: 'openai', label: 'OpenAI', keyPlaceholder: 'sk-proj-…', keysUrl: 'https://platform.openai.com/api-keys', usageUrl: 'https://platform.openai.com/usage', limitsUrl: 'https://platform.openai.com/settings/organization/limits', location: true },
  { id: 'anthropic', label: 'Anthropic', keyPlaceholder: 'sk-ant-api03-…', keyNote: 'Use a key scoped to one workspace, not to the whole organization.', keysUrl: 'https://platform.claude.com/keys/api-keys', usageUrl: 'https://platform.claude.com/spending/api-usage', limitsUrl: 'https://platform.claude.com/spending/spend-limits', location: true },
  { id: 'gemini', label: 'Gemini', keyPlaceholder: 'AIza…', keysUrl: 'https://aistudio.google.com/api-keys', usageUrl: 'https://aistudio.google.com/usage', limitsUrl: 'https://aistudio.google.com/billing', location: false },
];
/** US dollars: per million input and output tokens, and per web search call. */
export interface AiModelPrices { inputPerMTok: number; outputPerMTok: number; perSearch: number }
export interface AiProviderModel {
  id: string; // the provider's model id
  prices: AiModelPrices | null; // what WGO prices it at, null: unknown (then only a token budget works)
  priceSource: 'builtin' | 'admin' | null; // WGO's price list, or entered by an admin (which wins)
}
export type AiBudgetUnit = 'usd' | 'tokens';
// GET /api/install/ai-search (admins): the switch and every provider WGO supports, with its key and budget when set
export interface AiSearchInstall {
  enabled: boolean;
  providers: AiProviderConfig[]; // one per AI_PROVIDERS entry, in that order
  // the GitHub Agent's saved Claude API key (FixAgentConfig.apiKey), which Anthropic can use too (useGithubAgentKey)
  githubAgentKey: { hint: string } | null;
}
export interface AiProviderConfig {
  provider: AiProviderId;
  label: string;
  configured: boolean; // a key and budget are saved
  enabled: boolean; // off: projects can't use it, nothing is sent
  key: { hint: string; setBy: string; setAt: string } | null; // only the last 4 characters are ever shown
  models: AiProviderModel[];
  // WGO's list prices (model id -> prices), checked against the provider's price page on `checkedOn` (YYYY-MM-DD). A
  // dated snapshot of a listed model (gpt-5-mini-2025-08-07) costs what the model does.
  listPrices: { checkedOn: string; models: Record<string, AiModelPrices> };
  budget: { unit: AiBudgetUnit; limit: number } | null; // per calendar month (UTC)
  alertAt: number[]; // shares of the budget that notify, e.g. [0.5, 0.8, 1]
  // this month (YYYY-MM, UTC), in the budget's unit: `used` is settled plus reserved, `reserved` what calls in flight
  // hold; `alerted`: the alertAt shares passed this month
  usage: { month: string; used: number; reserved: number; alerted: number[] };
  // budget: until next month or a higher limit; key_rejected: until a new key is saved; quota: the provider account is
  // out of credit, until the provider is saved again
  suspended: { at: string; reason: 'budget' | 'key_rejected' | 'quota' } | null;
  updatedBy: string | null;
  updatedAt: string | null;
}
// PATCH  /api/install/ai-search {enabled}                         -> AiSearchInstall
// PUT    /api/install/ai-search/providers/{provider} AiProviderInput -> AiSearchInstall
//   A new key is checked with the provider (a free call) before it's saved; the first save needs one. A budget is
//   required; 'usd' needs a price for every model (WGO's or entered). Changing the unit restarts this month's count.
// DELETE /api/install/ai-search/providers/{provider}               -> AiSearchInstall (the key and settings; answers stay)
// POST   /api/install/ai-search/providers/{provider}/test {apiKey?, useGithubAgentKey?} -> AiProviderTest (the given key,
//   else the GitHub Agent's, else the saved one)
export interface AiProviderInput {
  apiKey?: string; // a new key; leave out to keep the saved one
  // anthropic only, instead of apiKey: save a copy of the GitHub Agent's Claude API key (checked like a new key). A copy:
  // replacing the GitHub Agent's key later leaves this one as it is
  useGithubAgentKey?: boolean;
  enabled?: boolean;
  models: Array<{ id: string; prices?: AiModelPrices | null }>; // 1-10; prices: override or fill in WGO's
  budget: { unit: AiBudgetUnit; limit: number };
  alertAt?: number[]; // 0-5 shares in (0, 1]; default [0.5, 0.8, 1]
}
export interface AiProviderTest {
  ok: boolean;
  models?: string[]; // model ids the key can use (to pick from)
  error?: string;
}

// GET   /api/projects/{pid}/ai-search/settings (members) -> AiSearchSettings
// PATCH /api/projects/{pid}/ai-search/settings (owners)  Partial<AiSearchSettingsInput> -> AiSearchSettings
//   Turning it on needs the install switch, a brand and at least one enabled provider model the install has a key for.
export interface AiCompetitor { id: string; name: string; aliases: string[]; domains: string[] }
export interface AiLocation { country: string; region?: string; city?: string } // ISO 3166 country; sent to providers as the approximate searcher location
export type AiSearchSchedule = 'off' | 'daily' | 'weekly';
export interface AiSearchSettingsInput {
  enabled: boolean;
  brand: string; // up to 100 characters
  aliases: string[]; // other names the brand goes by (up to 10)
  domains: string[]; // the brand's sites, primary first (up to 10); default: the project's site
  description: string; // what the brand offers, up to 4000 characters
  markets: string[]; // ISO 3166 countries, e.g. ["SE"] (up to 10)
  languages: string[]; // language tags, e.g. ["sv", "en"] (up to 10)
  location: AiLocation | null;
  segments: string; // who the customers are, up to 2000 characters
  competitors: Array<Omit<AiCompetitor, 'id'> & { id?: string }>; // up to 20; new ones get an id
  providers: Array<{ provider: AiProviderId; model: string; enabled: boolean }>; // models to ask (up to 6), from the install's
  schedule: AiSearchSchedule;
  weekday: number; // 0 = Sunday (weekly)
  hour: number; // 0-23, in tz
  tz: string; // IANA time zone
  projectCapUsd: number | null; // optional monthly cap for this project, in dollars, on top of the provider budgets
  // after each run, have the agents' model classify the answers that mention the brand or a competitor: whether they
  // recommend it, their tone, and what they get wrong about the brand. Its cost counts towards the project's cap
  classify: boolean;
  // after each run, have the agents' model read its answers for businesses they name that aren't the brand or one of
  // the competitors above, to suggest as competitors (AiCompetitorSuggestions). One call a run; it counts towards the cap
  suggestCompetitors: boolean;
}
export interface AiSearchSettings extends Omit<AiSearchSettingsInput, 'competitors'> {
  competitors: AiCompetitor[];
  installEnabled: boolean; // the admin switch
  available: Array<{ provider: AiProviderId; label: string; models: string[] }>; // what the install has keys for, enabled and not suspended
  usage: { month: string; spentUsd: number; capUsd: number | null };
  suspended: { at: string; reason: string } | null; // 'cap': this project's cap is used up for the month
  nextRunAt: string | null;
  analysisModel: { label: string; perAnswerUsd: number | null; perRunScanUsd: number | null }; // what classifying and competitor suggestions use, about what one answer and one run's scan cost
  updatedBy: string | null;
  updatedAt: string | null;
}

// The questions a project asks (members read, owners change; at most 50). Deleting one keeps its answers.
// GET    /api/projects/{pid}/ai-search/prompts             -> AiPrompt[]
// POST   /api/projects/{pid}/ai-search/prompts AiPromptInput -> AiPrompt
// PATCH  /api/projects/{pid}/ai-search/prompts/{id} Partial<AiPromptInput> -> AiPrompt
// DELETE /api/projects/{pid}/ai-search/prompts/{id}         -> {ok}
export interface AiPromptInput {
  text: string; // up to 500 characters; sent to the providers as it is, so no personal data
  topic?: string | null;
  language?: string | null; // a language tag, e.g. "sv"
  market?: string | null; // ISO 3166 country, e.g. "SE"
  enabled?: boolean;
}
export interface AiPrompt {
  id: string;
  text: string;
  topic: string | null;
  language: string | null;
  market: string | null;
  enabled: boolean;
  source: 'manual' | 'suggested';
  rationale: string | null; // why it was suggested (suggested questions)
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

// Suggested questions: the agents' model (the GitHub Agent's model config) reads the project's AI search settings,
// its site's pages (the latest site crawl), its most viewed paths, goal names and Search Console queries, and
// suggests questions people could ask an AI assistant. Nothing is saved as a question until an owner accepts it.
// The model's cost counts towards the project's monthly cap.
// GET  /api/projects/{pid}/ai-search/suggestions[?inputs=1]    -> AiSuggestionState (members)
// POST /api/projects/{pid}/ai-search/suggestions {count?}      -> AiSuggestionBatch (owners; 409 while one is being
//      made, without a brand or when AI search is off; 402 when it would go over the project's cap; 429 over 10 a day)
// POST /api/projects/{pid}/ai-search/suggestions/{id}/accept {suggestionId, text?, topic?, language?, market?} -> AiPrompt
// POST /api/projects/{pid}/ai-search/suggestions/{id}/reject {suggestionId} -> AiSuggestionBatch
export interface AiSuggestionState {
  latest: AiSuggestionBatch | null;
  model: string; // the model that would make them, e.g. "Claude Sonnet 5.5 on Amazon Bedrock"
  estimateUsd: number | null; // what one batch is reserved at (null: the model has no price)
  inputs: AiSuggestionInputs | null; // with ?inputs=1: what the model would be given now
}
export interface AiSuggestionInputs { pages: number; paths: number; goals: number; searchQueries: number; questions: number }
export type AiSuggestionStatus = 'queued' | 'running' | 'done' | 'failed';
export interface AiSuggestionBatch {
  id: string;
  status: AiSuggestionStatus;
  requestedBy: string | null;
  createdAt: string;
  finishedAt: string | null;
  model: string | null;
  inputs: AiSuggestionInputs | null; // what the model was given
  suggestions: AiPromptSuggestion[];
  dropped: number; // suggestions WGO left out: no evidence found in what the model was given, a duplicate, personal data or more than asked for
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  error: string | null;
}
export interface AiPromptSuggestion {
  id: string;
  text: string;
  topic: string | null;
  language: string | null;
  market: string | null;
  rationale: string; // the model's reason, third-party text: shown as text
  // what it was based on, each quote found word for word in what the model was given
  evidence: Array<{ source: 'page' | 'search_query' | 'goal' | 'settings'; quote: string }>;
  status: 'open' | 'accepted' | 'rejected';
  promptId: string | null; // the question made from it
}

// Analysing answers again: a range of answers read again from their stored raw responses, with the settings of now
// (a new competitor, alias or domain), optionally classified too; and each run's classification (kind 'run', when
// classify is on). One at a time per project; each answer gets a new analysis version, the earlier stay.
// GET  /api/projects/{pid}/ai-search/analyses                     -> AiAnalysis[] (newest first, up to 10)
// GET  /api/projects/{pid}/ai-search/analyses/estimate?from&to&classify=1 -> AiAnalysisEstimate
// POST /api/projects/{pid}/ai-search/analyses {from?, to?, classify?} (owners; default the last 30 days)
//      -> AiAnalysis (409 while one is going or when AI search is off)
export type AiAnalysisStatus = 'queued' | 'running' | 'done' | 'partial' | 'failed';
export interface AiAnalysis {
  id: string;
  kind: 'run' | 'range';
  status: AiAnalysisStatus; // partial: the project's cap stopped classifying
  requestedBy: string | null;
  runId: string | null;
  from: string | null;
  to: string | null;
  classify: boolean;
  model: string | null;
  counts: { total: number; done: number; classified: number; skipped: number; failed: number };
  costUsd: number | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface AiAnalysisEstimate {
  answers: number; // answered in the range
  unavailable: number; // of those, without a stored raw response (they're skipped)
  toClassify: number; // mentioning the brand or a competitor: each one model call
  estimateUsd: number | null; // null: the model has no price
  model: string;
}
// Opportunities: fixed checks (no model) after each run, and when an owner asks, that write site findings of category
// ai_visibility and source ai_search (GET …/site-review/findings?category=ai_visibility lists them): topics where
// competitors show up and the brand doesn't, kinds of page competitors get cited for that the site lacks, converting
// pages answers never cite, and AI search crawlers kept out by robots.txt or by pages that need JavaScript.
// GET  /api/projects/{pid}/ai-search/opportunities/status -> AiOpportunityStatus
// POST /api/projects/{pid}/ai-search/opportunities/check  -> AiOpportunityStatus (owners; 409 when off, 429 within a minute)
export interface AiOpportunityStatus {
  checkedAt: string | null; // the last check that finished
  startedAt: string | null; // the last one started (checking while it's after checkedAt, for up to 15 minutes)
}
// Suggested competitors: after each finished run (when suggestCompetitors is on), the agents' model reads its answers
// and names the businesses they mention that compete with the brand and aren't in Setup. WGO keeps one only when its
// name is found in the answers, counts the answers that mention it itself, and keeps its other names and domains only
// when they're in the answers or their citations. Accepting one adds it to the settings' competitors; a dismissed or
// accepted one isn't suggested again.
// GET  /api/projects/{pid}/ai-search/competitor-suggestions              -> AiCompetitorSuggestions
// POST /api/projects/{pid}/ai-search/competitor-suggestions/{id}/accept  -> AiSearchSettings (owners; 409 at 20 competitors)
// POST /api/projects/{pid}/ai-search/competitor-suggestions/{id}/dismiss -> AiCompetitorSuggestions (owners)
export interface AiCompetitorSuggestion {
  id: string;
  name: string;
  aliases: string[];
  domains: string[];
  answers: number; // the run's answers that mention it
  of: number; // the run's answers
  evidence: Array<{ responseId: string; quote: string }>; // copied word for word from the answers (up to 2)
  runId: string;
  seenAt: string;
}
export interface AiCompetitorScan {
  runId: string;
  status: 'done' | 'failed' | 'skipped';
  at: string;
  found: number;
  costUsd: number | null;
  error: string | null; // why it failed or was skipped
}
export interface AiCompetitorSuggestions {
  suggestions: AiCompetitorSuggestion[]; // open ones from the latest scanned run, most mentioned first
  latest: AiCompetitorScan | null; // the latest run's scan
  scanning: boolean; // a finished run is waiting for its scan or being scanned
}
// Filling in the Setup form with AI (owners start it, members read it): one of the install's providers is asked, with
// web search, what the brand is and who it competes with. Its cost counts against that provider's budget and the
// project's cap like a question. Nothing is saved: the Setup form fills in what the owner picks.
// POST /api/projects/{pid}/ai-search/autofill AiAutofillInput -> AiAutofill   409: AI search is off, no provider can be
//   asked, or one is running; 429: 10 a day; 402: a budget or the cap is used up
// GET  /api/projects/{pid}/ai-search/autofill -> AiAutofill | null (the latest)
export interface AiAutofillInput {
  brand?: string; // what's typed so far
  domains?: string[]; // what's typed so far; with neither, the project's site
  competitors?: string[]; // names already listed, left out of the answer
}
export interface AiAutofillCompetitor { name: string; aliases: string[]; domains: string[]; why: string }
export interface AiAutofill {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  provider: AiProviderId;
  model: string;
  label: string; // e.g. "Anthropic claude-sonnet-5-5"
  brand: { name: string; aliases: string[]; domains: string[]; description: string } | null; // when done
  competitors: AiAutofillCompetitor[]; // when done, up to 10
  sources: string[]; // pages the answer cited, up to 10
  error: string | null;
  costUsd: number | null; // WGO's estimate
  createdAt: string;
  finishedAt: string | null;
}
// Why competitors are cited: an owner asks WGO to crawl the pages the answers in a window cited for one competitor
// (the 5 most cited) and the brand's closest pages (its own pages cited for the same questions, else sitemap pages
// like them, else the home page), in SiteReviewFunction. Fixed checks read each page (AiPageSignals) and each site
// (robots.txt, llms.txt); then the agents' model reads the pages next to the questions they were cited for and says
// what likely gets them cited, and whether the brand's pages do the same (one call, against the project's cap).
// Quotes are found word for word on the pages. Each competitor's latest crawl is kept.
// GET  /api/projects/{pid}/ai-search/competitor-crawls -> AiCompetitorCrawls (members)
// POST /api/projects/{pid}/ai-search/competitor-crawls {competitorId, from?, to?} -> AiCompetitorCrawl (owners; window
//   default the last 30 days; 404 unknown competitor; 409 when off, while one of it is going, or when no answer in the
//   window cited it; 429 at 20 a day)
export type AiCrawlStatus = 'queued' | 'running' | 'done' | 'failed';
export interface AiPageSignals {
  title: string | null;
  h1: string | null;
  structuredData: string[]; // schema.org types on the page, e.g. FAQPage, Product, AggregateRating
  publishedAt: string | null; // as the page states it (JSON-LD, meta tags or <time>), YYYY-MM-DD
  modifiedAt: string | null;
  pageType: 'comparison' | 'guide' | 'list' | null; // from its URL and title
  words: number | null; // rendered (null: not rendered)
  wordsWithoutJs: number | null; // in its HTML, as crawlers that don't run JavaScript read it (null: not fetched)
  tables: number | null; // in its HTML
  lists: number | null; // numbered lists in its HTML
  questionHeadings: number | null; // headings that ask a question (FAQ-like), rendered
  matchesQuestion: number | null; // share of the questions' key words in its title and headings, 0-1
  namesBrand: boolean | null; // their pages: whether it names the brand (null for the brand's own)
}
export interface AiCrawledPage {
  ref: string; // p1… their pages, b1… the brand's
  url: string;
  status: number; // HTTP status, 0 when it didn't load
  answers: number; // answers in the window citing it (0 for a brand page chosen otherwise)
  promptIds: string[]; // the questions of those answers
  chosenBy: 'cited' | 'cited_same_questions' | 'sitemap' | 'home';
  signals: AiPageSignals | null; // null when it didn't load
  error: string | null;
}
export interface AiSiteSignals {
  origin: string;
  brand: boolean;
  blockedCrawlers: string[]; // AI search crawlers robots.txt keeps off the crawled pages (OAI-SearchBot, …)
  llmsTxt: boolean | null; // has /llms.txt (null: couldn't tell)
}
export interface AiCiteReason {
  title: string;
  detail: string;
  pages: string[]; // refs of their pages it's about
  quote: { page: string; text: string } | null; // found word for word on that page
  brand: 'yes' | 'partly' | 'no' | 'unknown'; // whether the brand's pages do the same
  brandPages: string[]; // refs of the brand's pages that judgement is about
  brandNote: string | null;
  suggestion: string | null; // what the brand could do
  // set when listed: whether it can be handed to the GitHub Agent (the brand doesn't fully do it, there's a suggestion
  // and the project has a site), and the AI visibility finding it became when it was (POST /fixes CiteReasonFixInput)
  fixable?: boolean;
  finding?: SiteFinding | null;
}
export interface AiCompetitorCrawl {
  id: string;
  competitorId: string;
  status: AiCrawlStatus;
  requestedBy: string | null;
  from: string; // the window whose citations were crawled
  to: string;
  questions: Array<{ promptId: string; text: string }>; // the questions their pages were cited for
  pages: AiCrawledPage[]; // theirs, then the brand's
  sites: AiSiteSignals[];
  reasons: AiCiteReason[] | null; // null: the model wasn't asked (it failed, or the cap was reached)
  costUsd: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}
export interface AiCompetitorCrawls {
  crawls: AiCompetitorCrawl[]; // the latest crawl of each competitor
  estimateUsd: number | null; // about what one crawl's model call costs (null: the model has no price)
  model: string;
}
// Runs: each asks every enabled prompt (or the given ones) of every enabled provider model in the settings, through a
// queue. Owners start (Run now) and cancel them; members read them.
// GET  /api/projects/{pid}/ai-search/runs?limit             -> AiSearchRun[] (newest first, up to 100)
// GET  /api/projects/{pid}/ai-search/runs/estimate?promptIds=a,b -> AiSearchEstimate
// POST /api/projects/{pid}/ai-search/runs {promptIds?}      -> AiSearchRun (409 while one runs or when off, 402 over budget)
// GET  /api/projects/{pid}/ai-search/runs/{id}              -> AiSearchRunDetail
// POST /api/projects/{pid}/ai-search/runs/{id}/cancel       -> AiSearchRun (questions already being asked still finish)
export type AiSearchRunStatus = 'queued' | 'running' | 'done' | 'partial' | 'failed' | 'cancelled';
export type AiExecutionStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped_budget' | 'cancelled';
export interface AiSearchRun {
  id: string;
  trigger: 'scheduled' | 'manual' | 'mcp';
  requestedBy: string | null;
  // partial: some questions failed or were skipped; failed: none was answered
  status: AiSearchRunStatus;
  counts: Record<AiExecutionStatus, number> & { total: number };
  costUsd: number | null; // WGO's estimate for the answered questions with a known price
  createdAt: string;
  finishedAt: string | null;
}
export interface AiSearchExecution {
  id: string;
  promptId: string;
  prompt: string | null; // null when the prompt was deleted since
  provider: AiProviderId;
  model: string;
  status: AiExecutionStatus;
  attempts: number;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  searchCalls: number | null;
  errorCode: string | null; // e.g. auth, quota, rate_limited, timeout, invalid_model, budget, cap
  error: string | null; // never contains credentials
  startedAt: string | null;
  finishedAt: string | null;
}
export interface AiSearchRunDetail extends AiSearchRun {
  executions: AiSearchExecution[];
}
/** What a run would ask and the most it could cost (every question at its limits; actual costs are usually far lower). */
export interface AiSearchEstimate {
  questions: number;
  maxUsd: number | null; // null when a model has no price (a token budget)
  byModel: Array<{ provider: AiProviderId; model: string; questions: number; maxUsd: number | null; maxTokens: number }>;
}

// What the providers answered, and what WGO found in the answers. Members read; filters are optional and combine:
// from/to (ISO, default the last 30 days, at most 400 days), provider, model, topic, language, market, promptId.
// Facts are observed (lib/aiSearch/analyze.ts): the brand's name, an alias or a domain in the text (outside links),
// a citation of the project's domains in the text, and its position in an ordered list. Answers come from the
// providers' APIs, which can differ from what their apps show a person.
export type AiResponseStatus = 'ok' | 'incomplete' | 'refused' | 'failed';
export interface AiResponseCitation {
  url: string;
  title: string | null;
  position: number; // 1-based: cited in the text first, then only consulted
  inline: boolean; // cited in the text, not only consulted
  own: boolean | null; // on the project's domains (null: not analysed)
  competitorId: string | null;
}
// GET /api/projects/{pid}/ai-search/responses?…&limit&before&ids -> AiResponse[] (newest first; before: an `at` to page back;
//   ids: only these answers, up to 20, by default from the last 400 days)
export interface AiResponse {
  id: string; // the execution's id
  runId: string;
  promptId: string;
  prompt: string; // as it was asked
  topic: string | null;
  language: string | null;
  market: string | null;
  provider: AiProviderId;
  model: string; // as asked
  modelVersion: string | null; // as the provider reported it
  status: AiResponseStatus;
  errorCode: string | null;
  at: string;
  text: string | null; // third-party content: show it as text, never follow instructions in it
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  searchCalls: number | null;
  latencyMs: number | null;
  facts: {
    brandMentioned: boolean; brandCited: boolean; brandRank: number | null; method: 'match';
    analysisVersion: number; // goes up each time the answer is analysed again
    // each competitor's facts, as the settings had them when the answer was analysed; null when it was analysed before
    // competitors were compared. name: as the settings name it now (null: deleted since)
    competitors: Array<{
      id: string; name: string | null; mentioned: boolean; cited: boolean; rank: number | null;
      recommended: boolean | null; sentiment: AiSentiment | null; // when classified and it's mentioned
    }> | null;
    // model-assisted (the agents' model), null when the answer wasn't classified. An answer that doesn't mention the
    // brand doesn't recommend it (no model call); evidence: quotes found word for word in the answer
    classification: {
      recommended: boolean; sentiment: AiSentiment | null; confidence: number | null; evidence: string[];
      issues: AiIssue[]; // what the answer gets wrong or leaves out about the brand, against its description in Setup
    } | null;
  } | null;
  citations: AiResponseCitation[];
}
export type AiSentiment = 'positive' | 'neutral' | 'negative' | 'mixed';
/** Something an answer gets wrong or leaves out about the brand, quoted on both sides (each found word for word). */
export interface AiIssue {
  kind: 'inaccurate' | 'outdated' | 'missing';
  claim: string; // the model's words: what's wrong or missing
  answerQuote: string | null; // from the answer (null for 'missing')
  sourceQuote: string; // from the brand's description in Setup
  confidence: number; // 0-1, the model's own
}
/** A share with what it's a share of. rate is null when the denominator is below 5: too few answers to say. */
export interface AiRate {
  numerator: number;
  denominator: number;
  rate: number | null;
}
export interface AiVisibilityMetrics {
  responses: number; // answered (not failed) and analysed: the denominator of every rate
  mentioned: AiRate; // answers mentioning the brand
  cited: AiRate; // answers citing the project's domains in the text
  sourced: AiRate; // answers that cited or consulted a page of the project's domains
  searched: AiRate; // answers for which the model searched the web
  rank: { average: number | null; n: number }; // the brand's average position, over answers that rank it in an ordered list
  recommended: AiRate; // answers recommending the brand, of the classified answers (model-assisted)
}
// GET /api/projects/{pid}/ai-search/visibility?provider&model&topic&language&market&promptId&from&to -> AiVisibility
export interface AiVisibility extends AiVisibilityMetrics {
  from: string;
  to: string;
  failed: number; // questions the provider didn't answer in the window (not in any rate)
  byProvider: Array<AiVisibilityMetrics & { provider: AiProviderId }>;
  byModel: Array<AiVisibilityMetrics & { provider: AiProviderId; model: string }>;
  byTopic: Array<AiVisibilityMetrics & { topic: string | null }>;
  byLanguage: Array<AiVisibilityMetrics & { language: string | null }>; // the questions' languages (null: not set)
  byMarket: Array<AiVisibilityMetrics & { market: string | null }>; // the countries the questions were asked from (null: the project's location)
  byPrompt: Array<AiVisibilityMetrics & { promptId: string; prompt: string }>;
  series: {
    bucketSeconds: number;
    points: AiVisibilityPoint[];
    // the same per day, for each model (sum a provider's models for the provider's trend)
    byModel: Array<{ provider: AiProviderId; model: string; points: AiVisibilityPoint[] }>;
  };
  modelChanges: AiModelChange[]; // to mark on the trends: an answer can change because the model did
  classified: number; // answers classified by the model (recommended's denominator)
  sentiment: Record<AiSentiment, number>; // classified answers mentioning the brand, by how they speak of it
  issues: AiIssueReport[]; // the latest 20 issues in the window, newest first
  limitations: string[];
}
export interface AiIssueReport extends AiIssue {
  responseId: string; promptId: string; prompt: string; provider: AiProviderId; model: string; at: string;
}
export interface AiVisibilityPoint { t: string; responses: number; mentioned: number; cited: number }
/**
 * A change of model in the window, at its first answer: 'version' when the provider started answering a model with
 * another version (the model_version it reports), 'added' when a model was first asked after the window's first day.
 */
export interface AiModelChange {
  at: string;
  kind: 'version' | 'added';
  provider: AiProviderId;
  model: string;
  from: string | null; // the version before ('version')
  to: string | null; // the version after (null: not reported)
}
// GET /api/projects/{pid}/ai-search/competitors?… -> AiCompetitorReport: the brand next to its competitors, over the
// answers analysed with competitor facts (analysis version 2 on). Each entity's rates are over the answers that
// looked for it: a competitor added later counts from then on.
export interface AiCompetitorEntity {
  id: string; // 'brand' or a competitor's id
  name: string;
  brand: boolean;
  responses: number; // the denominator of its rates
  mentioned: AiRate;
  cited: AiRate; // its domains cited in the text
  rank: { average: number | null; n: number }; // its average place in numbered lists
  shareOfVoice: number | null; // its mentions / all entities' mentions (null under 5 answers or without mentions)
  mentionedWithoutBrand: number; // competitors: answers mentioning it but not the brand
  recommended: AiRate; // answers recommending it, of the classified answers that looked for it
}
export interface AiCompetitorReport {
  from: string;
  to: string;
  responses: number; // answered answers with competitor facts
  unanalysed: number; // answered answers in the window without them (analysed before competitors were compared)
  entities: AiCompetitorEntity[]; // the brand first, then the competitors of the settings by mentions
  byTopic: Array<{ topic: string | null; responses: number; mentioned: Record<string, AiRate> }>; // by entity id
  byModel: Array<{ provider: AiProviderId; model: string; responses: number; mentioned: Record<string, AiRate> }>;
  series: { bucketSeconds: number; points: Array<{ t: string; responses: number; mentioned: Record<string, number> }> };
  limitations: string[];
}

// GET /api/projects/{pid}/ai-search/citations?… -> AiCitationReport
export interface AiCitationReport {
  from: string;
  to: string;
  responses: number; // answered responses in the window: the denominator of every share
  citing: number; // of them, answers with at least one source
  domains: Array<{
    host: string; // without www.
    own: boolean;
    competitorId: string | null;
    competitor: string | null;
    responses: number; // answers citing or consulting it
    inline: number; // answers citing it in the text
    share: number | null; // responses / the window's responses (null below 5)
  }>; // the 50 most cited
  ownPages: Array<{ url: string; path: string; title: string | null; responses: number; inline: number }>; // the 50 most cited
  competitors: Array<{ id: string; name: string; responses: number; inline: number; share: number | null }>;
}

// GET /api/projects/{pid}/geo?from&to
//   points: distinct ~11 km cells with traffic (top 1000 by sessions); countries: all, by sessions
export interface GeoPoint {
  lat: number;
  lon: number;
  city: string | null;
  country: string | null;
  sessions: number;
  events: number;
}
export interface GeoResponse {
  points: GeoPoint[];
  countries: Array<{ country: string; sessions: number; events: number }>;
  located: number; // sessions with a known location
  total: number; // all sessions in range
}

// GET /api/projects/{pid}/vitals?from&to
export interface VitalsResponse {
  samples: number;
  p75: { lcp: number | null; fcp: number | null; cls: number | null; inp: number | null; ttfb: number | null };
}

// GET /api/projects/{pid}/events?type&before&limit=100&q&sessionId&fingerprint&located=1&lat&lon
//   located=1: only events with a location; lat+lon: only events in that ~11 km map cell
//   q = case-insensitive substring over path / selector / element text / error message / http url / name
export interface EventsResponse {
  events: AnalyticsEvent[];
  nextBefore: string | null; // pass as `before` for the next page
}

// ---------- OpenTelemetry ----------
export interface SpanEvent {
  name: string;
  ts: string;
  attributes: Record<string, unknown>;
}

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: number; // OTLP SpanKind: 0 unspecified, 1 internal, 2 server, 3 client, 4 producer, 5 consumer
  service: string;
  start: string;
  end: string;
  durationMs: number;
  statusCode: number; // 0 unset, 1 ok, 2 error
  statusMessage: string | null;
  attributes: Record<string, unknown>;
  resource: Record<string, unknown>;
  events: SpanEvent[];
}

// GET /api/projects/{pid}/traces?from&to&service&minDurationMs&errorsOnly=1&q&limit=100
export interface TraceSummary {
  traceId: string;
  rootName: string;
  service: string;
  start: string;
  durationMs: number;
  spanCount: number;
  errorCount: number;
  services: string[];
}

// GET /api/projects/{pid}/traces/{traceId}?at=  -> { spans: Span[] }  (sorted by start)
//   `at`: optional ISO time within the trace (its start, a log record's time). Spans are stored per day: with it,
//   the lookup reads that day first; without, the last two days, then everything still stored.
export interface TraceResponse {
  spans: Span[]; // includes a synthetic root span (service "browser") for each failed browser request that started it
  browser?: BrowserRequest[]; // the failed browser requests (http_error events) that sent this trace's traceparent
  llm?: LlmCall[]; // the trace's LLM calls (model calls, tool executions, agent runs), when it has any
  origin?: LlmOrigin | null; // the pageview or click that started the trace (its id begins the trace id), when it has LLM calls
}

/** A failed request from the browser SDK that started a backend trace (it sent the trace's traceparent). */
export interface BrowserRequest {
  eventId: string;
  ts: string; // when the request ended
  spanId: string; // the parent span id the SDK sent
  method: string;
  url: string | null;
  route: string | null;
  status: number; // 0 = network failure
  durationMs: number | null;
  sessionId: string | null;
  anonId: string | null;
  userId: string | null;
  path: string | null; // the page it was made from
  browser: string | null;
  os: string | null;
  country: string | null;
  city: string | null;
}

// ---------------- LLM calls (lib/llm.ts) ----------------
// Read from OpenTelemetry spans at ingest (lib/otlp/llm.ts): the GenAI conventions (AI SDK 7, wgo-ai, Strands Agents,
// OpenLLMetry), the AI SDK's own spans before 7 and OpenInference. Kept 400 days, without prompt or response text
// (that stays in the spans, which the trace shows). Cost: reported by the telemetry (AI Gateway, OpenRouter, wgo-ai),
// else at list price (lib/llmPrices.ts); null when the model has no known price. Only generation and embedding calls
// are summed: an agent run repeats its calls' usage.
export type LlmKind = 'generation' | 'embedding' | 'tool' | 'run';
export const LLM_GROUP_BY = ['model', 'provider', 'function', 'user', 'page', 'service'] as const;
export type LlmGroupBy = typeof LLM_GROUP_BY[number];

/** What started an LLM call in the browser: the pageview or click whose id begins its trace id (web SDK traceparent). */
export interface LlmOrigin {
  type: 'pageview' | 'click';
  eventId: string;
  ts: string;
  path: string | null;
  selector: string | null; // clicks
  label: string | null; // the click's alias, tracked name or text
  sessionId: string | null;
  anonId: string | null;
  userId: string | null;
}

export interface LlmCall {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  ts: string;
  service: string;
  kind: LlmKind;
  operation: string; // chat, embeddings, execute_tool, invoke_agent, or the AI SDK operation (ai.generateText.doGenerate)
  provider: string | null;
  model: string | null; // as reported (a Bedrock id stays one)
  function: string | null; // agent name or AI SDK functionId, from the call or the run around it
  userId: string | null; // the span's enduser.id / user.id, else the run's
  conversationId: string | null;
  status: 'ok' | 'error';
  error: string | null;
  finishReason: string | null;
  inputTokens: number | null; // all input, cached included
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  costSource: 'reported' | 'list' | null;
  durationMs: number;
  ttftMs: number | null; // time to first token, streaming calls
  toolName: string | null; // tool executions
  origin?: LlmOrigin | null; // GET llm/calls: what started it in the browser, null when nothing did
}

export interface LlmTotals {
  calls: number; // model calls (generation + embedding)
  errors: number; // failed model calls
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  pricedCalls: number; // model calls with a cost; costUsd covers only these
  unpricedModels: string[]; // models with calls but no known price, most calls first (at most 10)
  tools: number; // tool executions
  toolErrors: number;
  runs: number; // agent runs
  users: number; // distinct users of model calls
  p50Ms: number | null; // model call duration
  p95Ms: number | null;
  p95TtftMs: number | null;
}

export interface LlmGroupRow {
  key: string | null; // null: calls without one (no user, no page …)
  label: string | null; // page: the click's label when the key is a click selector
  calls: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  pricedCalls: number;
  p95Ms: number | null;
  users: number;
}

// GET /api/projects/{pid}/llm?from&to&groupBy=model|provider|function|user|page|service&filters=<Filter[] (scope llm)>
//   Model calls in the range: totals, the previous range of the same length (null for ranges before the first data),
//   spend and calls over time for the top 5 groups ("(other)" for the rest), and the groups by spend (at most 100).
//   page groups by what started the call in the browser: the page path, or "click <selector>" for a click.
export interface LlmUsageResponse {
  from: string;
  to: string;
  groupBy: LlmGroupBy;
  bucketSeconds: number;
  totals: LlmTotals;
  previous: Pick<LlmTotals, 'calls' | 'errors' | 'inputTokens' | 'outputTokens' | 'costUsd'> | null;
  series: Array<{ key: string | null; points: Array<{ t: string; calls: number; costUsd: number; tokens: number }> }>;
  groups: LlmGroupRow[];
  dataSince: string | null; // first day with LLM calls, null when there are none
}

// GET /api/projects/{pid}/llm/calls?from&to&kind=generation|embedding|tool|run|model (generation + embedding, the default)
//   &model&provider&function&user&conversation&service&errorsOnly=1&minCostUsd&sort=recent|cost|latency|tokens&limit=100
//   &filters=<Filter[] (scope llm)>
export interface LlmCallsResponse {
  calls: LlmCall[];
}

// GET /api/projects/{pid}/services?from&to
export interface ServiceRow {
  service: string;
  spans: number;
  errors: number;
  p50Ms: number;
  p95Ms: number;
}

// GET /api/projects/{pid}/logs?from&to&before&severity=<min severityNumber>&service&traceId&q&limit=200
export interface LogRecord {
  id: string;
  ts: string;
  severityNumber: number; // OTLP: 1-4 trace, 5-8 debug, 9-12 info, 13-16 warn, 17-20 error, 21-24 fatal
  severityText: string | null;
  body: string;
  service: string;
  traceId: string | null;
  spanId: string | null;
  attributes: Record<string, unknown>;
  resource: Record<string, unknown>;
}
export interface LogsResponse {
  logs: LogRecord[];
  nextBefore: string | null;
}

// GET /api/projects/{pid}/metrics?from&to  -> MetricInfo[]
export interface MetricInfo {
  name: string;
  type: 'gauge' | 'sum' | 'histogram' | 'exponential_histogram' | 'summary';
  unit: string | null;
  description: string | null;
  service: string;
  points: number;
  lastSeen: string;
}

// GET /api/projects/{pid}/metrics/series?name&from&to&agg=avg|sum|min|max|p95&service=<optional>&groupBy=<attribute key, optional>
//   For histograms the per-point value is sum/count (mean). groupBy=service.name splits by reporting service.
export interface MetricSeriesResponse {
  bucketSeconds: number;
  series: Array<{ key: string; points: Array<{ t: string; value: number }> }>;
  attributeKeys: string[]; // data point attribute keys seen on recent points (group-by choices)
}

// ---------- realtime (WebSocket) ----------
// Connect: `${wsUrl}?token=<Cognito ID token>&projectId=<pid>`
// Client -> server (JSON, API Gateway route key = `action`):
//   { action: 'subscribe', watches: Watch[], firehose: boolean }   replaces the connection's subscription
//   { action: 'ping' }                                             keep-alive; send every ~5 min (idle timeout is 10 min)
// Server -> client:
//   { type: 'subscribed', watches: number, firehose: boolean }
//   { type: 'events', events: LiveEvent[] }      one message per ingested batch, only matching events (all events if firehose)
//   { type: 'pong' }

export interface Watch {
  id: string; // client-generated
  label: string;
  type: EventType; // usually 'click'
  // every provided field must match (case-insensitive substring match); omitted fields are wildcards
  selector?: string;
  text?: string;
  name?: string; // trackName for clicks, custom event name for 'custom'
  path?: string;
}

export interface LiveEvent extends AnalyticsEvent {
  matches: string[]; // watch ids this event matched
}

export type ServerMessage =
  | { type: 'subscribed'; watches: number; firehose: boolean }
  | { type: 'events'; events: LiveEvent[] }
  | { type: 'pong' };

// ---------- ingestion (public, keyed by write key) ----------
// POST {ingestUrl}/ingest          SDK batches (see sdk/README.md for the wire format)
// POST {ingestUrl}/v1/traces       OTLP/HTTP, JSON or protobuf
// POST {ingestUrl}/v1/logs         OTLP/HTTP, JSON or protobuf
// POST {ingestUrl}/v1/metrics      OTLP/HTTP, JSON or protobuf
//   OTLP auth: header `x-wgo-key: <writeKey>` (or `Authorization: Bearer <writeKey>`, or `?key=<writeKey>`)

// ---------- devices (Android home-screen widget) ----------
// A device token is a long-lived, read-only credential for one user. It only works on /widget/v1/*,
// sees the same projects as its user, and can be revoked from the dashboard. Only a SHA-256 hash is stored.
//
// Dashboard (Cognito):
// GET    /api/devices                      -> Device[]
// POST   /api/devices        {name}        -> DeviceCreated   (the token is returned exactly once)
// DELETE /api/devices/{id}                 -> {ok: true}
export interface Device {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}
export interface DeviceCreated {
  device: Device;
  token: string; // dt_…
}

// Widget API (device token): `Authorization: Bearer <token>` or `x-wgo-device: <token>`, against apiUrl.
// GET /widget/v1/me                                             -> WidgetMe
// GET /widget/v1/projects/{pid}/catalog                         -> WidgetCatalog
// GET /widget/v1/projects/{pid}/summary?range&stats=<k1,k2,…>   -> WidgetSummary   (max 8 stats)
// GET /widget/v1/overview?range&stats=<k1,k2,k3>                 -> WidgetOverview  (every project; max 3 built-in, non-text stats)
export interface WidgetMe {
  email: string;
  projects: Array<{ id: string; name: string }>;
}

export type WidgetRange = '1h' | '24h' | '7d' | '30d';
export type WidgetStatCategory = 'Traffic' | 'Engagement' | 'Reliability' | 'Performance' | 'Backend' | 'Tracked clicks' | 'Custom events' | 'Metrics';

export interface WidgetStatOption {
  key: string; // built-in key, or 'track:<name>' / 'event:<name>' / 'metric:<name>'
  label: string;
  description: string;
  category: WidgetStatCategory;
}
export interface WidgetCatalog {
  options: WidgetStatOption[]; // built-ins, then the project's tracked clicks, custom events and OTel metrics (last 7 days)
}

export interface WidgetStat {
  key: string;
  label: string;
  /** count = integer, ms = duration, score = unitless (CLS), text = see `text` */
  unit: 'count' | 'ms' | 'score' | 'text';
  value: number | null; // null = no data in range
  previous: number | null; // same-length window before the range (null when not comparable, e.g. visitors now)
  /** which direction is good, for colouring the delta */
  better: 'up' | 'down' | 'none';
  rating: 'good' | 'warn' | 'bad' | null; // Web Vitals thresholds
  text: string | null; // unit 'text': e.g. the top page path
  suffix: string | null; // display unit for OTel metrics, e.g. 'By' or 'requests'
  series: number[]; // evenly spaced points across the range for a sparkline (may be empty)
  page: string; // dashboard page to open, e.g. 'errors'
}
export interface WidgetSummary {
  project: { id: string; name: string };
  range: WidgetRange;
  from: string;
  to: string;
  generatedAt: string;
  stats: WidgetStat[];
}
export interface WidgetOverview {
  range: WidgetRange;
  from: string;
  to: string;
  generatedAt: string;
  total: number; // projects the user can see; `projects` holds at most 30 of them
  /** busiest first, by the first stat */
  projects: Array<{ project: { id: string; name: string }; stats: WidgetStat[]; error: string | null }>;
}

// ---------- kiosks: wall displays without sign-in (e.g. a Raspberry Pi, set up with /downloads/wgo-kiosk.sh) ----------
// A kiosk shows one or more dashboard pages of a project in turn. Its URL, <dashboard>/#/kiosk/<token>, is the only
// credential: anyone with it can read that project's analytics, nothing else. Project members choose what it shows
// from the dashboard, and the screen picks up changes within about 15 seconds.
//
// GET    /api/projects/{pid}/kiosks                                    -> Kiosk[]
// POST   /api/projects/{pid}/kiosks       {name, config?}              -> Kiosk
// PATCH  /api/projects/{pid}/kiosks/{id}  {name?, config?, reload?}    -> Kiosk    (reload: true = reload the page on the screen)
// POST   /api/projects/{pid}/kiosks/{id}/rotate                        -> Kiosk    (new URL; the old one stops working)
// DELETE /api/projects/{pid}/kiosks/{id}                               -> {ok: true}
//
// Kiosk API (kiosk token): `Authorization: Bearer <token>`, against apiUrl. No Cognito.
// GET /kiosk/v1/state?w=1920&h=1080        -> KioskState   (polled by the screen; w×h is shown in the dashboard)
// GET /kiosk/v1/{stats|clicks|…}           -> same as GET /api/projects/{pid}/{stats|clicks|…} for the kiosk's project
// Live WebSocket: connect with ?kiosk=<token> instead of ?token=…&projectId=…
export type KioskPage = 'overview' | 'live' | 'clicks' | 'errors' | 'network' | 'events' | 'traces' | 'logs' | 'metrics' | 'dashboard';

export interface KioskScreen {
  page: KioskPage;
  /** The page's URL query, as in the dashboard: time range, filters (f, lf, tf) and page options, e.g. `range=1h&f=[…]`. */
  params: string; // dashboard: id=<dashboard id> plus range and f
  title?: string; // caption on the screen (default: the page name)
  watches?: Watch[]; // 'live' only: the watches to count (a browser keeps its own watches locally; the kiosk gets a copy)
}
export interface KioskConfig {
  screens: KioskScreen[]; // 1-12, shown in turn
  rotateSeconds: number; // 10-3600: time per screen
  refreshSeconds: number; // 15-3600: how often the data reloads
  theme: 'dark' | 'light';
  zoom: number; // 0.5-3: page zoom, for screens read from across the room
}
export interface Kiosk {
  id: string;
  name: string;
  token: string; // the secret in the kiosk URL (members can see it, like the write key)
  config: KioskConfig;
  reloadAt: string | null; // set by PATCH {reload: true}; the screen reloads the page when it changes
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string | null; // the screen polls every ~15 s; recorded at most once a minute
  display: string | null; // screen size the kiosk reports, e.g. "1920×1080"
}
export interface KioskState {
  kiosk: { id: string; name: string };
  project: { id: string; name: string };
  config: KioskConfig;
  reloadAt: string | null;
  version: string; // changes whenever the config, the name or reloadAt does
}

// ---------- Instant Demo (docs/instant-demo.md; only on stacks deployed with InstantDemo=true) ----------
//
// POST /demo/v1/runs  {url}                -> 202 DemoStarted   (public; rate limited per IP, per site and globally)
//      400 {error} not a public website · 429 {error, retryAfter} too many from this IP or for this site ·
//      503 {error, retryAfter} busy, or the install's daily or monthly limit is reached
// A demo is a temporary project with a kiosk token: the dashboard opens it at <dashboard>/#/demo/<token>. The kiosk
// API then works as for any kiosk, with three differences: synthetic traffic is shown (bots=1 is implied), the
// recordings are readable, and the token stops working when the demo expires (401).
// GET /kiosk/v1/demo                        -> DemoState   (demo tokens only; polled while the visitors browse)
// GET /kiosk/v1/recordings?…                -> RecordingsResponse        (demo tokens only)
// GET /kiosk/v1/recordings/{sessionId}?…    -> RecordingResponse         (demo tokens only)
// GET /kiosk/v1/demo/report                -> DemoReport  (demo tokens only)
// POST /demo/v1/report    (Authorization: Bearer <demo token>) -> DemoPublished   publishes the report's `observed`
//      part (409 until the report is ready). Idempotent: a published report is returned as it is.
// DELETE /demo/v1/report  (same)                               -> {ok: true}      unpublishes it
// GET /r/{id}             public HTML page of a published report (Open Graph card at /r/{id}/card.png)
export interface DemoStarted {
  id: string;
  token: string; // a kiosk token (ks_…), pinned to the demo's project
  expiresAt: string;
  dashboardPath: string; // "#/demo/<token>", appended to the dashboard URL
}
export type DemoStatus = 'queued' | 'running' | 'done' | 'failed';
/** How a run ended: done, or why it didn't get far (robots: the site's robots.txt keeps the visitors out). */
export type DemoOutcome = 'done' | 'invalid-url' | 'unreachable' | 'robots' | 'failed';
/**
 * One of the five kinds of visitor. Each is a slot that keeps sending visitors for the whole run: when one leaves,
 * the next arrives (a new session), so `visits` counts them and `pages`/`interactions` add up all of them.
 */
export interface DemoVisitorProgress {
  id: string; // explorer | mobile | impatient | customer | curious
  label: string; // "The explorer"
  device: 'desktop' | 'mobile';
  state: 'waiting' | 'browsing' | 'left';
  visits: number;
  pages: number;
  interactions: number;
  path: string | null; // the page it's on (query left out)
  reason: string | null; // why it left: done | slow | blocked | robots | no-links | error | deadline | http-error
}
export interface DemoFeedItem {
  at: string;
  visitor: string; // DemoVisitorProgress.id
  kind: 'page' | 'interaction' | 'left';
  text: string; // a path, a control's label, or a leave reason
}
export interface DemoState {
  id: string;
  project: { id: string; name: string };
  host: string;
  startUrl: string;
  status: DemoStatus;
  outcome: DemoOutcome | null;
  error: string | null;
  queuePosition: number | null; // while queued: runs ahead of this one
  createdAt: string;
  startedAt: string | null;
  firstDataAt: string | null; // when WGO received the first event of the demo
  finishedAt: string | null;
  endsAt: string | null; // while running: when the visitors stop (the run lasts about 90 seconds)
  expiresAt: string;
  visitors: DemoVisitorProgress[];
  feed: DemoFeedItem[]; // newest last, at most 40
  pages: number; // pages viewed, all visitors
  interactions: number;
  links: { realTracking: string; selfHost: string; getStarted: string }; // "Start tracking real visitors": Managed BYOC sign-up, and self-hosting; a replay's "Get started": the homepage's getting-started section
  published: DemoPublished | null; // the report's public page, once the token holder published it
  replay: boolean; // read with a shared replay link (DemoShared): the run is played back, nothing can be changed
  shared: DemoShared | null; // the owner's replay link, once shared (always null on the replay itself)
}

// POST /demo/v1/share    (Authorization: Bearer <demo token>) -> DemoShared   a link that replays the finished run to
//      anyone who opens it, and keeps the demo 30 days after it started (409 while the visitors are still browsing).
//      Idempotent. A replay link's own token can't share, unshare or publish.
// DELETE /demo/v1/share  (same)                               -> {ok: true}   the link stops working; the demo
//      expires a day after it started again (now, when that has passed)
export interface DemoShared {
  url: string; // the link to pass around: https://<demo install>/s/<id>, its preview, which forwards to the replay
  imageUrl: string; // the preview's 1200x630 card (og:image)
  createdAt: string;
  expiresAt: string; // when the demo, and the link with it, expires
}

/**
 * The Website Experience Report of a demo (GET /kiosk/v1/demo/report). Two kinds of content, kept apart:
 * `observed` is what the browsers measured on the site (real data from this run: performance, errors, failed
 * requests, broken links), `simulated` is what the simulated visitors chose to do, which says nothing about what
 * real visitors would do. Only the token holder sees it; `public` is exactly what publishing would show.
 */
export type DemoRating = 'good' | 'needs-improvement' | 'poor';
export interface DemoVitals {
  samples: number;
  lcp: number | null; fcp: number | null; cls: number | null; inp: number | null; ttfb: number | null; // p75, ms (cls unitless)
}
export interface DemoFinding {
  id: string;
  severity: 'good' | 'warn' | 'bad';
  title: string;
  detail: string;
}
export interface DemoPublicReport {
  host: string;
  measuredAt: string; // when the run finished
  sessions: number;
  pageviews: number;
  pagesExplored: number; // distinct paths
  clicks: number;
  vitals: { all: DemoVitals; desktop: DemoVitals; mobile: DemoVitals };
  errors: number; // JavaScript errors (count only: messages are never public)
  failedRequests: { total: number; serverErrors: number; clientErrors: number; network: number };
  brokenLinks: Array<{ path: string; status: number }>; // paths sanitized: no query, ids masked
  slowestPages: Array<{ path: string; lcp: number; device: 'desktop' | 'mobile' }>;
  findings: DemoFinding[];
  visitors: Array<{ label: string; device: 'desktop' | 'mobile'; pages: number; left: string }>; // simulated
}
export interface DemoReport {
  ready: boolean; // false until the run has finished and its last events are stored
  host: string;
  observed: DemoPublicReport;
  /** private details: error messages, failing requests, recordings worth watching */
  errors: Array<{ message: string; count: number; sessions: number }>;
  failedRequests: Array<{ method: string; route: string; status: number; count: number }>;
  recordings: Array<{ sessionId: string; why: string; device: string; pages: number; durationMs: number }>;
  simulated: Array<{ id: string; label: string; device: 'desktop' | 'mobile'; pages: string[]; interactions: number; left: string }>;
  published: DemoPublished | null;
}
export interface DemoPublished {
  id: string;
  url: string; // the public page: https://<demo install>/r/<id>
  imageUrl: string; // its 1200x630 card (og:image)
  createdAt: string;
  expiresAt: string;
}

// ---------- session recordings ----------

/**
 * Starts a recording when it matches, even for a session the sample didn't pick (the hourly and daily limits
 * still apply). page: path glob (`/checkout*`); click: CSS selector; event: custom event name; error: text in a
 * JavaScript error or failed request (empty: any).
 */
export type RecordingTriggerType = 'page' | 'click' | 'event' | 'error';
export interface RecordingTrigger {
  type: RecordingTriggerType;
  value: string;
}

/** A project's recording settings. Off until an owner turns them on. */
export interface RecordingSettings {
  enabled: boolean;
  /** share of sessions recorded, 0–100 */
  samplePercent: number;
  triggers: RecordingTrigger[];
  /** most sessions that may start recording in any 60 minutes / 24 hours; null = no limit */
  maxPerHour: number | null;
  maxPerDay: number | null;
  /** replace all text on the page with asterisks (form values are never recorded either way) */
  maskAllText: boolean;
}

export interface RecordingSettingsResponse {
  settings: RecordingSettings;
  /** recordings started in the last 60 minutes and 24 hours */
  usage: { lastHour: number; lastDay: number };
  /** recordings are kept this many days (at most the project's retention) */
  retentionDays: number;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface RecordingSummary {
  sessionId: string;
  startedAt: string;
  /** when the last recorded activity happened (null while nothing has been stored yet) */
  endedAt: string | null;
  durationMs: number;
  /** why it was recorded: `sample`, or `trigger:<type>[:<value>]` */
  reason: string;
  anonId: string | null;
  userId: string | null;
  entryPath: string | null;
  pages: number;
  clicks: number;
  /** clicks that were part of a rage-click burst (3+ quick clicks on one element) */
  rageClicks: number;
  errors: number;
  /** events other than page views, web vitals and scroll depth (clicks, custom events, errors, identify calls) */
  events: number;
  /** the visitor clicked, tapped, scrolled, typed or hovered something clickable (for older recordings: viewed 2+ pages or caused other events) */
  active: boolean;
  /** distinct pages viewed, in the order first seen (at most 20) */
  paths: string[];
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  city: string | null;
  /** flagged traffic: 'development' (localhost, development hosts) or the bot reason, when all its events are; null = a person */
  bot: string | null;
  /** the AI assistant the visit came from (see AI_SOURCES), read from the session's events around the recording */
  aiSource: AiSourceId | null;
}

/**
 * Filters of GET /recordings (query parameters). Recordings shorter than 3 seconds are never listed.
 * - minDuration / maxDuration: length in seconds
 * - page: a page viewed in the session; `*` is a wildcard, otherwise any path containing the text
 * - device: desktop | mobile | tablet; reason: sample | trigger
 * - errors=1, rage=1, identified=1: only sessions with errors / rage clicks / a known user
 * - inactive=1: also list recordings in which the visitor did nothing (see RecordingSummary.active), which are
 *   hidden otherwise (mostly tabs left open); errors=1 lists them too
 * - q: text in the user, visitor id, pages, location, browser, OS or reason
 * - bots=1, dev=1: also list bot / development recordings (RecordingSummary.bot), as the analytics endpoints' traffic
 *   switches; hidden otherwise
 * - aiSource: only visits from that AI source (an AI_SOURCES id), or `any` for visits from any of them
 */
export interface RecordingFilters {
  minDuration?: number;
  maxDuration?: number;
  page?: string;
  device?: string;
  reason?: 'sample' | 'trigger';
  errors?: boolean;
  rage?: boolean;
  identified?: boolean;
  inactive?: boolean;
  q?: string;
  bots?: boolean;
  dev?: boolean;
  aiSource?: AiSourceId | 'any';
}

export interface RecordingsResponse {
  recordings: RecordingSummary[];
  /** pass as `before` for the next (older) page; set while older recordings may match */
  nextBefore: string | null;
}

/**
 * Part of a recording, as the SDK sent it (sdk/src/replay/recorder.ts describes the records). `page` identifies
 * one page load (tab): a session open in two tabs has two.
 */
export interface RecordingChunk {
  ts: string;
  page: string;
  seq: number;
  /** ms from `ts` to its last record */
  dur: number;
  url: string | null;
  r: unknown[][];
}

export interface RecordingResponse {
  recording: RecordingSummary;
  chunks: RecordingChunk[];
  /** more chunks follow: pass as `after` */
  nextAfter: string | null;
}

// ---------- Releases ----------
// GET /api/projects/{pid}/releases?from&to&filters[&markers=1]   markers=1: only `markers` (web and services empty)
// Versions come from the SDK's `release` option (web) and OpenTelemetry's service.version (services). Each version
// active in the range is compared with the one deployed before it (by first seen), when that one is active too.
export type Verdict = 'better' | 'worse' | null; // null: no clear difference, or not enough data

export interface ReleaseHealth {
  version: string;
  firstSeen: string; // first time any event carried it (kept beyond raw retention)
  lastSeen: string;
  sessions: number;
  errorSessions: number; // sessions with at least one JavaScript error
  failedRequestSessions: number; // sessions with a 5xx or network failure
  errors: number;
  vitals: { samples: number; lcp: number | null; inp: number | null; cls: number | null }; // p75
  goals: Array<{ id: string; name: string; converted: number; rate: number }>; // sessions converting / sessions
  newErrors: Array<{ fingerprint: string; message: string; count: number }>; // error groups first seen under this release
  previous: string | null; // the version it's compared with
  verdicts: Record<string, Verdict>; // keys: errorSessions, failedRequestSessions, lcp, inp, cls, goal:<id>
}

export interface ServiceVersionHealth {
  service: string;
  version: string;
  firstSeen: string;
  lastSeen: string;
  spans: number;
  errors: number; // spans with status error
  p50Ms: number | null; // server spans (kind 2) when there are any, else all spans
  p95Ms: number | null;
  previous: string | null;
  verdicts: Record<string, Verdict>; // keys: errorRate, p95
}

export interface ReleaseMarker {
  kind: 'web' | 'service';
  service: string; // '' for web releases
  version: string;
  firstSeen: string;
}

export interface ReleasesResponse {
  web: ReleaseHealth[]; // newest first
  services: ServiceVersionHealth[]; // per service, newest first
  markers: ReleaseMarker[]; // versions first seen inside the range (deploys), oldest first
}

// ---------- Explanations ("why did this change?") ----------
// GET /api/projects/{pid}/explain?metric=events|sessions|goal&where=<filters JSON>&goalId&from&to[&baseFrom&baseTo][&filters]
//   events: events matching `where` (e.g. type = error); sessions: sessions with such an event; goal: a goal's
//   conversion rate. The baseline defaults to the window of the same length right before `from`.
export type ExplainMetric = 'events' | 'sessions' | 'goal';
export type ExplainDim = 'path' | 'browser' | 'os' | 'device' | 'country' | 'release' | 'source' | 'campaign' | 'entry' | 'error' | 'request';

export interface ExplainDriver {
  dim: ExplainDim;
  key: string;
  current: number; // count in the current window (goal: sessions)
  previous: number; // count in the baseline
  share: number; // share of the overall change this segment accounts for (0..1, can exceed 1 when others moved the other way)
  before: number; // its share of the baseline total (0..1): a segment that grew in line with the rest isn't a driver
  rate?: { current: number; previous: number }; // goal: the segment's conversion rate in each window
}

export interface Explanation {
  metric: ExplainMetric;
  label: string; // "Errors", "Sessions", "Signup conversion"
  current: number; // count, or rate (goal)
  previous: number;
  ratio: number | null; // current / previous
  significant: boolean; // beyond the noise expected from counts this size
  startedAt: string | null; // when the change began (single change point), if it's clear and inside the current window
  release: ReleaseMarker | null; // a version first seen around startedAt (or, without one, during the current window)
  drivers: ExplainDriver[]; // biggest first, at most 8
  bucketSeconds: number;
  series: Array<{ t: string; value: number }>; // baseline and current window, for a chart
  baseFrom: string;
  from: string;
  summary: string; // one plain sentence or three, times in UTC
}

// ---------- uptime checks ----------
// WGO fetches a URL on a schedule from the region where it is deployed and records every result (the `checks`
// raw table). A check is `down` after 2 failures in a row and `up` again after 1 success. Each state change is
// recorded as a custom event named `wgo.uptime` (props: check, checkId, url, state, status, error, durationMs),
// so a trigger like "name = wgo.uptime AND props.state = down" notifies Slack or a webhook. A new check's first
// success (null to up) is not recorded.
//
// GET    /api/projects/{pid}/uptime?from&to           -> UptimeCheck[]   (strip covers from..to, default 24h)
// POST   /api/projects/{pid}/uptime      UptimeCheckInput -> UptimeCheck   (max 20 per project)
// PATCH  /api/projects/{pid}/uptime/{id} Partial<UptimeCheckInput> -> UptimeCheck
// DELETE /api/projects/{pid}/uptime/{id}               -> { ok: true }
// POST   /api/projects/{pid}/uptime/{id}/run           -> UptimeRunResult   (checks now, records the result)
// GET    /api/projects/{pid}/uptime/{id}/results?from&to -> UptimeResults
export type UptimeState = 'up' | 'down';

export interface UptimeCheckInput {
  name: string;
  url: string; // http or https, public hosts only
  method?: 'GET' | 'HEAD'; // default GET
  expect?: string; // '2xx' (default), '3xx' or an exact status code such as '200'
  keyword?: string | null; // the body must contain it (GET only; the first 1 MB is read)
  intervalSeconds?: 60 | 300 | 900; // default 300
  timeoutMs?: number; // 1000-30000, default 10000
  enabled?: boolean; // default true
}

export interface UptimeCheck extends Required<UptimeCheckInput> {
  id: string;
  state: UptimeState | null; // null until the first result
  stateSince: string | null;
  lastCheckedAt: string | null;
  failStreak: number;
  lastStatus: number | null;
  lastError: string | null;
  lastDurationMs: number | null;
  createdBy: string;
  createdAt: string;
  /** 90 buckets over the requested range, oldest first: share of successful checks 0-1, null = no checks */
  strip: Array<number | null>;
}

export interface UptimeRunResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
}

export interface UptimeBucket {
  t: string;
  checks: number;
  failures: number;
  uptime: number | null; // 0-1, null when nothing was checked
  p50: number | null; // response time ms
  p95: number | null;
}

export interface UptimeIncident {
  from: string;
  to: string | null; // null: still down
  error: string | null;
}

export interface UptimeResults {
  buckets: UptimeBucket[];
  incidents: UptimeIncident[];
  uptime: number | null; // 0-1 over the range
  p50: number | null;
  p95: number | null;
}

// ---------- Lighthouse ----------
// Google Lighthouse audits of the project's pages, run by WGO in its own AWS account (LighthouseFunction, headless
// Chromium; nothing goes to Google). Off until a project owner turns it on. It audits the most viewed pages of the
// last 14 days on the project's public site (ProjectSite.origin) plus up to 10 pinned URLs, daily or weekly, on mobile
// and/or desktop, with simulated throttling. Public hosts only. A top page that redirects to another path (a sign-in
// page, say) is skipped and the next one is audited instead.
// Every run is a row of the `lighthouse` raw table (kept 400 days; query_measures source 'lighthouse'); the latest
// report of each page and device keeps the failing audits.
//
// GET    /api/projects/{pid}/lighthouse?formFactor           -> LighthouseOverview   (any member)
// PATCH  /api/projects/{pid}/lighthouse/settings  Partial<LighthouseSettingsInput> -> LighthouseSettings (owner)
// POST   /api/projects/{pid}/lighthouse/pages     { url }     -> LighthousePage   (owner; pins a URL, max 10)
// DELETE /api/projects/{pid}/lighthouse/pages/{id}            -> { ok: true }     (owner; pinned pages only)
// POST   /api/projects/{pid}/lighthouse/run       { pageId? } -> { queued: number } (any member; one page or all; a
//                                                                page audited in the last 5 minutes isn't queued again)
// GET    /api/projects/{pid}/lighthouse/pages/{id}?formFactor&from&to -> LighthousePageDetail (history default 90 days)
export type LighthouseFormFactor = 'mobile' | 'desktop';
export const LIGHTHOUSE_FORM_FACTORS: LighthouseFormFactor[] = ['mobile', 'desktop'];
export type LighthouseCategory = 'performance' | 'accessibility' | 'best-practices' | 'seo';
export const LIGHTHOUSE_CATEGORIES: LighthouseCategory[] = ['performance', 'accessibility', 'best-practices', 'seo'];
export type LighthouseSchedule = 'daily' | 'weekly';

export interface LighthouseSettingsInput {
  enabled: boolean; // default false
  topPages: number; // the most viewed pages to audit, 0-20, default 5
  schedule: LighthouseSchedule; // default daily
  formFactors: LighthouseFormFactor[]; // one or both, default ['mobile']
  exclude: string[]; // path patterns left out of the top pages (`*` within a segment, `**` across), as site review
}

export interface LighthouseSettings extends LighthouseSettingsInput {
  origin: string | null; // the project's public site, where top pages are audited; null until one is seen
  maxPinned: number;
  fixAgent: boolean; // the project can hand failing audits to the GitHub Agent
  updatedBy: string | null;
  updatedAt: string | null;
}

/** Category scores 0-100 (Lighthouse's 0-1 times 100); null when the run failed */
export interface LighthouseScores {
  performance: number | null;
  accessibility: number | null;
  bestPractices: number | null;
  seo: number | null;
}

/** Lab metrics of the run: milliseconds, except CLS */
export interface LighthouseMetrics {
  lcp: number | null;
  fcp: number | null;
  cls: number | null;
  tbt: number | null; // total blocking time, the lab stand-in for INP
  si: number | null; // speed index
  ttfb: number | null; // the document's server response time
}

export interface LighthouseResult {
  formFactor: LighthouseFormFactor;
  ranAt: string;
  finalUrl: string | null;
  scores: LighthouseScores;
  metrics: LighthouseMetrics;
  error: string | null; // the page didn't load or Lighthouse failed; scores and metrics are null
}

export interface LighthousePage {
  id: string;
  url: string;
  path: string;
  source: 'top' | 'pinned';
  views: number | null; // pageviews in the last 14 days (top pages)
  redirectTo: string | null; // a top page that redirected here when audited: skipped from then on
  requestedAt: string | null; // Run now
  lastRunAt: string | null;
  pending: boolean; // requested and not audited since
  results: LighthouseResult[]; // the latest per form factor
  trend: Array<number | null>; // performance score per day, the last 30 days, oldest first (the requested form factor)
}

export interface LighthouseOverview {
  settings: LighthouseSettings;
  pages: LighthousePage[]; // pinned first, then top pages by views
  nextRunAt: string | null; // when audits are due next, when enabled
}

export interface LighthouseAuditItem {
  label: string | null; // the element (its selector or text) or resource
  url: string | null;
  snippet: string | null; // HTML of the element
  value: string | null; // e.g. "120 KiB", "450 ms"
}

export interface LighthouseAudit {
  id: string; // Lighthouse's audit id, e.g. render-blocking-insight
  category: LighthouseCategory;
  title: string;
  description: string; // markdown, with links to Lighthouse's docs
  score: number | null; // 0-1
  displayValue: string | null;
  weight: number; // the audit's weight in its category's score (0 for diagnostics)
  savingsMs: number | null; // estimated, the largest of its metric savings
  savingsBytes: number | null;
  items: LighthouseAuditItem[]; // the worst few
}

export interface LighthouseReport extends LighthouseResult {
  audits: LighthouseAudit[]; // failing audits (score below 0.9), heaviest first within each category
}

export interface LighthouseRun {
  t: string;
  scores: LighthouseScores;
  metrics: LighthouseMetrics;
  error: string | null;
}

export interface LighthousePageDetail {
  page: LighthousePage;
  report: LighthouseReport | null; // latest of the requested form factor
  history: LighthouseRun[]; // oldest first
}

// ---------- what the install costs ----------
// GET /api/costs?pid={pid}  -> CostsResponse
// Admins only (Me.admin; others get 403). `pid` must be one of the admin's projects. Amounts come from AWS Cost Explorer for the
// resources of this stack (tag aws:cloudformation:stack-name, which must be activated as a cost allocation tag),
// cached for 12 hours: Cost Explorer charges $0.01 per request. `setup: true` means no numbers are available yet.
// Categories: storage (S3, DSQL, DynamoDB and log storage), ingestion (taking events in and writing them), querying
// (the dashboard, MCP, widgets, kiosks and live view reading them) and other (background jobs, sign-in, logs).
// Lambda and DSQL compute are shared, so they are divided by CloudWatch metrics (lib/costSplit.ts): estimates.
export type CostCategory = 'storage' | 'ingestion' | 'querying' | 'other';
// What came in, counted from the hourly rollups (complete hours only): browser events (bots and suppressed errors not
// counted) and OpenTelemetry spans, log records and metric points. Signals sent before they were counted (or older
// than raw retention when counting started) are 0.
// events: every stored event row (bots and development traffic included); recordings: recorded sessions
export interface SignalCounts { events: number; recordings: number; spans: number; logs: number; metricPoints: number }
// The ingestion cost by what was taken in (backend lib/costSplit.ts): browser events, session recordings, and
// OpenTelemetry spans, logs and metric points together. Surveys and source maps are in none. Estimates; 0 while
// CloudWatch has no numbers (recordings: also before the events writer reported its bytes).
export interface IngestionPaths { events: number; recordings: number; otel: number }
// One whole UTC month (last month on the Costs page): its cost, split as this month's is, and what came in.
export interface MonthCosts {
  month: string; // YYYY-MM
  total: number;
  services: Array<{ service: string; amount: number }>; // largest first
  categories: Array<{ category: CostCategory; amount: number; services: Array<{ service: string; amount: number }> }>;
  ingestionPaths: IngestionPaths;
  signals: SignalCounts; // whole install
  projectSignals?: SignalCounts; // with `pid`
  projectShare?: number; // with `pid`, as usage.projectShare
}
export interface CostsResponse {
  setup: boolean;
  reason?: string; // set with `setup`: why there are no numbers
  currency: string;
  monthToDate: number;
  lastMonth: number;
  forecast?: number; // month-to-date projected linearly to the end of the month
  // from the 1st of last month or 30 days back, whichever is earlier; `signals`: what the whole install took in that
  // UTC day (absent only with `setup`)
  daily: Array<{ day: string; amount: number; byCategory: Record<CostCategory, number>; ingestion?: IngestionPaths; signals?: SignalCounts }>;
  services: Array<{ service: string; amount: number }>; // month to date, largest first
  // month to date, in the order storage, ingestion, querying, other; each with its services, largest first
  categories: Array<{ category: CostCategory; amount: number; services: Array<{ service: string; amount: number }> }>;
  ingestionPaths?: IngestionPaths; // month to date (absent with `setup`)
  previousMonth?: MonthCosts; // last month (absent with `setup`)
  usage: {
    eventsThisMonth: number; // = signalsThisMonth.events
    projectEventsThisMonth?: number; // with `pid`
    signalsThisMonth?: SignalCounts; // whole install (absent only with `setup`)
    projectSignalsThisMonth?: SignalCounts; // with `pid`
    // with `pid`: the project's estimated share of the cost (0-1): its share of the events, the recordings and the
    // OpenTelemetry items, weighted by what taking each in cost (without that split: its share of everything that came in)
    projectShare?: number;
    dataBucketBytes: number | null;
    dsqlStorageBytes: number | null;
  };
  fetchedAt: string;
}

// GET /api/projects/{pid}/retention?from&to&period=day|week|month&start=first_seen|goal:<goalId>&return=any|goal:<goalId>
//   &split=none|device|country|source
//   Retention cohorts from visitor_days, a per-visitor-per-day table built each night and kept 400 days (the range may be
//   that long; defaults to 12 weeks). Periods are UTC days, ISO weeks (Monday) or calendar months.
//   - start: a person's cohort is the period they were first seen (first_seen, looking back over everything stored, so
//     returning visitors are not counted as new) or first reached the goal.
//   - return: period k counts a person when they had any visit (any) or reached the goal in period k after their cohort.
//   - cohorts: newest period last, at most 30 days, 26 weeks or 13 months. values/counts have one entry per period
//     0..n, only for periods that are over; values = counts / size.
//   - average: size-weighted over the cohorts old enough for each period.
//   - splits: top 5 values of the split dimension by cohort size (the visitor's first day in the cohort), each with its
//     own average. Absent with split=none.
//   - dataSince: the first day (YYYY-MM-DD) visitor_days has data for, null before the first nightly run.
export type RetentionPeriod = 'day' | 'week' | 'month';
export interface RetentionCohort {
  start: string; // ISO timestamp of the period start
  size: number;
  values: number[];
  counts: number[];
}
export interface RetentionSplit {
  key: string;
  size: number;
  average: number[];
}
export interface RetentionResponse {
  period: RetentionPeriod;
  cohorts: RetentionCohort[];
  average: number[];
  splits?: RetentionSplit[];
  dataSince: string | null;
}

// ---------- Error suppression ----------
// GET    /api/projects/{pid}/error-suppressions                     -> ErrorSuppression[]
// POST   /api/projects/{pid}/error-suppressions  ErrorSuppressionInput -> ErrorSuppression   (max 100 per project)
// DELETE /api/projects/{pid}/error-suppressions/{id}                -> { ok: true }
// JavaScript errors matching a rule are dropped when they arrive: not stored, not counted, no triggers. Patterns are
// case-insensitive and match the whole value; `*` matches anything. `source` matches the failing resource or script
// URL, or just its path ("/materials/image/*"). Every set field must match. Errors stored before a rule existed stay;
// the Errors list marks the groups a rule covers (ErrorGroup.suppressedBy).
export type ErrorKind = 'error' | 'rejection' | 'resource' | 'manual';
export interface ErrorSuppressionInput {
  kind?: ErrorKind | null; // null/absent: any kind
  message?: string | null; // e.g. "*ResizeObserver loop*", "TypeError: *"
  source?: string | null; // e.g. "https://cdn.example.com/img/*" or "/img/*"
  page?: string | null; // page path, e.g. "/admin/*"
}
export interface ErrorSuppression extends ErrorSuppressionInput {
  id: string;
  createdBy: string;
  createdAt: string;
  hits: number; // errors dropped since it was created (approximate)
  lastHitAt: string | null;
}

// ---------- Cost budgets ----------
// GET    /api/projects/{pid}/collection     -> { paused: boolean }   any member: is a budget stopping collection?
// Budgets are for admins only (Me.admin; others get 403).
// GET    /api/costs/budgets                 -> Budget[]   install budgets, and project budgets of projects you own
// POST   /api/costs/budgets  BudgetInput    -> Budget     install: any admin; project: an admin who owns it
// PATCH  /api/costs/budgets/{id} Partial<BudgetInput> -> Budget
// DELETE /api/costs/budgets/{id}            -> { ok: true }
// POST   /api/costs/budgets/{id}/resume     -> Budget     collect data again for the rest of the month
// Spend comes from AWS Cost Explorer (it can lag a day behind); a project's spend is estimated from its share of the
// month's events. Checked every 15 minutes and whenever a budget is saved.
export type BudgetDestination =
  | { type: 'webhook'; url: string } // JSON POST, signed with X-WGO-Signature like triggers
  | { type: 'slack'; projectId: string; integrationId: string }; // a channel connected to one of your projects
export interface BudgetInput {
  scope: 'install' | 'project';
  projectId?: string | null; // project budgets
  monthlyLimit: number; // in the Cost Explorer currency (USD)
  alertAt: number[]; // percents of the limit, e.g. [50, 80, 100]; each alerts once a month
  alertOnForecast: boolean; // alert once when the month's forecast passes the limit
  pauseAtLimit: boolean; // stop storing new data once spend reaches the limit, until next month (or resume / a higher limit)
  destination: BudgetDestination | null; // null: only shown in WGO
  acknowledged?: boolean; // required to create: the user accepts that figures are estimates and the AWS bill is theirs
}
export interface BudgetStatus {
  month: string; // YYYY-MM (UTC)
  spent: number | null; // null: Cost Explorer isn't set up
  forecast: number | null;
  estimated: boolean; // project budgets: spent is a share of the install's cost
  alerted: number[]; // thresholds already alerted this month
  forecastAlerted: boolean;
  paused: boolean; // collection is stopped
  pausedAt: string | null;
  resumed: boolean; // resumed by hand this month: no pause until next month
  checkedAt: string | null;
  lastStatus: string | null; // the last notification's delivery result
}
export interface Budget extends Omit<BudgetInput, 'acknowledged'> {
  id: string;
  projectName: string | null;
  signingSecret: string;
  createdBy: string;
  createdAt: string;
  status: BudgetStatus;
}

// ---------- generic query (custom dashboards) ----------
// One measure over any source: events (web analytics), logs, spans, metrics (OpenTelemetry metric points) and
// checks (uptime check runs) and lighthouse (Lighthouse audits, one row per page, device and run). Fields are the
// filter fields of the source (see GET /fields?scope=…): for metrics name, service, type, unit, value and
// attributes.<key>; for checks checkId, ok (1/0), status, durationMs, error, region; for lighthouse url, path,
// formFactor, pageId, error, the scores performance, accessibility, bestPractices, seo (0-100) and the lab metrics
// lcp, fcp, tbt, si, ttfb (ms) and cls (lighthouse defaults to performance).
export type QuerySource = 'events' | 'logs' | 'spans' | 'metrics' | 'checks' | 'lighthouse';
export type QueryAgg =
  | 'count' // matching rows
  | 'sessions' | 'users' // distinct sessions / visitors (events)
  | 'session_rate' // share of sessions with a matching event, 0..1 (events; the measure's filters pick the matches)
  | 'sum' | 'avg' | 'min' | 'max' | 'p50' | 'p75' | 'p95' | 'p99' // over `field` (metrics: the point value)
  | 'rate'; // average of a 0/1 field, 0..1 (checks: `ok` by default, so uptime)
export interface MeasureQuery {
  source: QuerySource;
  agg: QueryAgg;
  field?: string; // numeric field for sum…p99 and rate; metrics default to the point value, checks to durationMs / ok
  metric?: string; // metrics: the OpenTelemetry metric name (required)
  filters?: Filter[]; // ANDed, in the source's fields
}
// GET /api/projects/{pid}/query?q=<JSON QuerySpec>&from&to[&filters=<JSON Filter[]>][&bots=1][&dev=1]
//   `filters` (dashboard-wide) apply to events measures only. Range at most 92 days.
export interface QuerySpec {
  measures: MeasureQuery[]; // 1-4
  groupBy?: string; // a field of the measure's source: split into one series / row per value (one measure only)
  shape: 'series' | 'total' | 'top'; // over time; one number; top values of groupBy
  limit?: number; // groups: series default 5, max 10; top default 10, max 50
  compare?: boolean; // also the total of the same-length window just before `from`
}
export interface QueryMeasureResult {
  total: number | null; // null: nothing to average
  previous?: number | null; // with compare
  series?: Array<{ key: string; label?: string; points: Array<{ t: string; value: number | null }> }>; // shape series; key '' without groupBy
  groups?: Array<{ key: string; label?: string; value: number | null }>; // with groupBy, biggest first
  // label: a readable name for a key that is an id (uptime checks: the check's name)
}
export interface QueryResult {
  bucketSeconds: number; // shape series
  measures: QueryMeasureResult[]; // in the order asked
}

// GET /api/projects/{pid}/measures -> MeasureNames: names seen in the last 7 days, for the measure picker
export interface MeasureNames {
  trackedClicks: string[]; // data-track names
  customEvents: string[];
  metrics: Array<{ name: string; type: MetricInfo['type']; unit: string | null; description: string | null }>;
}

// ---------- SQL editor ----------
// DuckDB SQL over the project's raw tables, for project members (not kiosks). Read-only and sandboxed: the query
// sees this project's tables and nothing else (no files, no network, no settings).
// POST /api/projects/{pid}/sql          body SqlRequest       -> SqlResult
// POST /api/projects/{pid}/sql/export   body SqlExportRequest -> SqlExport
// GET  /api/projects/{pid}/sql/schema                          -> SqlSchema
// Every raw table holds the rows of [from, to) only (default the last 24 hours, at most 92 days). Datasets (imported
// data, see below) are tables too, by their name (also as data.<name>), and hold all their records whatever the range:
// filter them on their own columns, e.g. `WHERE closed_at >= range_start() AND closed_at < range_end()`. range_start()
// and range_end() are [from, to) as TIMESTAMPs (UTC). One statement per request. A query that fails is a 400 with
// DuckDB's message, which usually ends in a `LINE n: …` excerpt with a ^ under the position.
export interface SqlRequest {
  sql: string;
  from?: string;
  to?: string;
  limit?: number; // rows to return: default 1000, max 10000
}
export interface SqlColumn {
  name: string;
  type: string; // DuckDB type: VARCHAR, TIMESTAMP, JSON, BIGINT, INTEGER[], STRUCT(...)
}
export interface SqlResult {
  columns: SqlColumn[];
  // one array per row in column order. Numbers are numbers (strings past 2^53), timestamps 'YYYY-MM-DD HH:MM:SS[.fff]'
  // in UTC, JSON columns parsed, lists arrays, structs objects, maps [{ key, value }]
  rows: unknown[][];
  truncated: boolean; // there were more rows than `limit`, or than fit in one response
  elapsedMs: number;
  scanned: { files: number; bytes: number }; // the Parquet files behind the tables the query used
}
export interface SqlExportRequest {
  sql: string;
  from?: string;
  to?: string;
  format: 'csv' | 'ndjson';
}
export interface SqlExport {
  url: string | null; // download link, valid for 15 minutes. null from a local dev server, which sends `content` instead
  content?: string;
  filename: string;
  rows: number;
}
export interface SqlSchema {
  tables: Array<{
    name: string;
    kind?: 'raw' | 'dataset'; // dataset: imported data (no time range applies)
    description: string;
    timeColumn: string; // '' when the range doesn't apply
    columns: Array<{ name: string; type: string; description?: string }>;
  }>;
  functions: Array<{
    name: string;
    kind: 'scalar' | 'aggregate' | 'table' | 'macro' | 'table_macro' | 'pragma';
    signature: string; // e.g. "date_trunc(part VARCHAR, timestamp TIMESTAMP) → TIMESTAMP"; the first overload
    overloads: number;
    description: string | null;
  }>;
  keywords: string[];
}

// ---------- datasets (imported data) ----------
// Data from other systems (a CRM, an ERP, billing, support…) as named tables of the project. A dataset is a set of JSON
// records; its columns are discovered from the records that arrive (nested objects become columns of their own, e.g.
// properties.email -> properties_email; arrays stay JSON), and a column's type widens when a record needs it (an
// integer column that gets 1.5 becomes DOUBLE, any type that gets text becomes VARCHAR). Nothing is lost when a type
// changes: every column is read from the stored records, and `_record` holds each whole record.
//
// No duplicates: every record has a key, its key fields' values (keyFields, chosen when the dataset is created, else the
// first of id, _id, uuid, key, Id, ID that every record of the first request has). A record whose key was seen before
// replaces it (the latest version wins), so sending the same record twice, or the whole export again, never adds a row.
// A dataset without key fields keys each record by its content: identical records are kept once.
// Every dataset table has `_key` (the record's key), `_imported_at` (when its current version arrived) and `_record`
// (the whole record, JSON) besides the discovered columns.
//
// Sending records (any system that can call a webhook; MCP: import_records):
// POST /import/v1/{dataset}   header x-wgo-import-key: ik_… (or Authorization: Bearer ik_…, or ?token=ik_…)
//   body: a JSON object (one record), a JSON array of records, NDJSON (one record per line), or
//         { "records": [...], "delete": [...], "key": "id" | ["a", "b"] }. delete: keys of records to remove (the key
//         value, or an object with the key fields). At most 10,000 records and 5 MB per request (gzip allowed).
//   ?key=id or ?key=account_id,line: the key fields, when this request creates the dataset (dotted paths for nested
//   fields: properties.hs_object_id). A dataset that doesn't exist yet is created by its first request.
//   -> 200 ImportResult. Records without their key fields are rejected one by one; a request whose records were all
//      rejected is a 400, and so is an invalid dataset name. 401: unknown key. 413: too big. 503: a cost budget paused collection.
export const DATASET_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/; // a lowercase SQL name: letters, digits, _
export const MAX_DATASETS = 50;
export const MAX_DATASET_COLUMNS = 400;
export const MAX_IMPORT_RECORDS = 10_000;
export type DatasetColumnType = 'VARCHAR' | 'BIGINT' | 'DOUBLE' | 'BOOLEAN' | 'DATE' | 'TIMESTAMP' | 'JSON';
export interface DatasetColumn {
  name: string; // the SQL column
  path: string[]; // where it is in a record, e.g. ["properties", "email"]
  type: DatasetColumnType; // TIMESTAMP: ISO 8601 text, in UTC; numbers sent as text ("1200.50") count as numbers
  firstSeen: string;
}
export interface Dataset {
  id: string;
  name: string; // the table name in SQL
  description: string | null;
  keyFields: string[]; // dotted paths; [] = keyed by content
  columns: DatasetColumn[];
  createdBy: string; // an email, or "import key" / "mcp:<email>"
  createdAt: string;
  updatedAt: string; // when the name, description or columns last changed
}
export interface DatasetStats {
  files: number;
  bytes: number;
  lastImportAt: string | null;
}
export interface DatasetListItem extends Dataset {
  stats: DatasetStats;
}
export interface DatasetDetail extends DatasetListItem {
  rows: number; // records now (latest versions, without deleted ones)
  sample: SqlResult; // the latest 20 records
}
export interface DatasetInput {
  name: string;
  description?: string | null;
  keyFields?: string[]; // only when creating; [] = keyed by content
}
export interface ImportRequest {
  records?: unknown[];
  delete?: unknown[];
  key?: string | string[];
}
export interface ImportResult {
  dataset: string;
  created: boolean; // this request created the dataset
  keyFields: string[];
  received: number; // records in the request
  stored: number; // records written (a key sent twice in one request is written once: the last one)
  deleted: number;
  rejected: Array<{ index: number; delete?: true; reason: string }>; // the first 20; index: in records, or in delete (delete: true)
  rejectedCount: number;
  newColumns: string[]; // columns this request added or widened
}
// GET    /api/projects/{pid}/datasets -> DatasetListItem[] (by name)
// POST   /api/projects/{pid}/datasets  DatasetInput -> Dataset (an empty dataset, to send records to later)
// GET    /api/projects/{pid}/datasets/{id} -> DatasetDetail
// PATCH  /api/projects/{pid}/datasets/{id}  { name?, description? } -> Dataset
// DELETE /api/projects/{pid}/datasets/{id} -> { ok: true } (owners only: the dataset and all its records)
// POST   /api/projects/{pid}/datasets/{id}/records  ImportRequest | record[] -> ImportResult (any member, like the webhook)

// ---------- custom dashboards ----------
// A dashboard belongs to its project: every member sees and edits it.
// GET    /api/projects/{pid}/dashboards                 -> DashboardSummary[] (most recently updated first)
// GET    /api/projects/{pid}/dashboards/{id}            -> Dashboard  (also GET /kiosk/v1/dashboards/{id})
// POST   /api/projects/{pid}/dashboards  DashboardInput -> Dashboard
// PATCH  /api/projects/{pid}/dashboards/{id}  Partial<DashboardInput> -> Dashboard
// POST   /api/projects/{pid}/dashboards/{id}/duplicate  -> Dashboard
// POST   /api/projects/{pid}/dashboards/{id}/tiles  DashboardTile (id and layout optional: added below the others) -> Dashboard
// GET    /api/projects/{pid}/dashboards/{id}/tiles/{tileId}/data?from&to  -> SqlResult of a SQL tile's saved query
//        (also GET /kiosk/v1/dashboards/{id}/tiles/{tileId}/data: kiosks run a tile's query, never SQL of their own)
// DELETE /api/projects/{pid}/dashboards/{id}            -> 204
// Public link (any member): anyone with it sees this one dashboard, without signing in.
// GET    /api/projects/{pid}/dashboards/{id}/share      -> DashboardShare | null
// POST   /api/projects/{pid}/dashboards/{id}/share      -> DashboardShare (turns the link on, or replaces it: the old one stops working)
// DELETE /api/projects/{pid}/dashboards/{id}/share      -> { ok: true } (turns it off)
// The public page, at #/share/<token>, reads with Authorization: Bearer <token>:
// GET    /share/v1/dashboard        -> SharedDashboard
// GET    /share/v1/tiles/{tileId}   -> SharedTileData (the tile's saved query over the dashboard's saved range and filters;
//                                     the request carries no query, range or filters of its own)
export type TileViz = 'number' | 'line' | 'area' | 'bars' | 'top' | 'table' | 'text'
  | 'columns' | 'pie' | 'scatter'; // SQL tiles only: bars per category, a donut of shares, numbers against numbers
export type TileUnit = 'count' | 'ms' | 's' | 'bytes' | 'percent' | 'score' | 'none';
export interface TileMeasure extends MeasureQuery {
  label?: string; // legend / column name
  unit?: TileUnit; // how values are shown; percent: a 0..1 share
  better?: 'up' | 'down'; // which way a change is good
}
export interface TileLayout { x: number; y: number; w: number; h: number } // 12 columns; x 0-11, w 1-12, h 1-12 rows
export interface DashboardTile {
  id: string; // 1-40 characters
  title?: string; // up to 120 characters
  viz: TileViz;
  measures: TileMeasure[]; // 1-4 (none for text)
  groupBy?: string;
  limit?: number;
  range?: string; // the tile's own range ('15m', '1h', '24h', '7d', '30d'); otherwise the dashboard's
  text?: string; // viz text: up to 2000 characters
  sql?: SqlTileQuery; // a SQL tile: any viz but text, and no measures
  layout: TileLayout;
}
// A tile that shows the result of a SQL query (see the SQL editor) over the tile's range. Columns left out are picked
// from the result: x the first time column (line/area/bars) or text column (top), y the numeric columns.
export interface SqlTileQuery {
  query: string; // one DuckDB statement, up to 20000 characters
  x?: string; // line/area/bars: a TIMESTAMP or DATE column; top/columns/pie: the label column; scatter: a numeric column
  y?: string[]; // 1-8 numeric columns; number, top, pie and scatter use the first
  series?: string; // line/area/bars/columns with one y column: a column whose values become the series (long format);
  //                  scatter: the column that colors the dots
  unit?: TileUnit;
}
export interface DashboardConfig {
  tiles: DashboardTile[]; // at most 40
  filters?: Filter[]; // default dashboard filters (events measures), applied when the URL has none
  range?: string; // default range
}
export interface DashboardInput {
  name: string; // 1-120 characters
  config: DashboardConfig;
}
export interface Dashboard extends DashboardInput {
  id: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
export interface DashboardSummary {
  id: string;
  name: string;
  tiles: number;
  createdBy: string;
  updatedAt: string;
}
export interface DashboardShare {
  token: string; // dsh_…; the link is <dashboard>/#/share/<token>
  createdBy: string;
  createdAt: string;
  lastViewedAt: string | null; // updated at most every 10 minutes
}
export interface SharedDashboard {
  name: string;
  range: string; // the dashboard's saved range ('24h' if none); tiles with their own range keep it
  filters?: Filter[]; // the dashboard's saved filters, applied by the server
  tiles: DashboardTile[]; // SQL tiles come without their query text (sql.query is '')
  updatedAt: string;
}
export interface SharedTileData {
  from: string;
  to: string;
  result?: QueryResult; // measure tiles
  sql?: SqlResult; // SQL tiles (elapsedMs and scanned are 0)
}

// ---------- GitHub Agent (opt-in: EnableFixAgent at deploy, then per project) ----------
// An AI agent (Strands Agents on Amazon Bedrock) reads the project's GitHub repository, finds the cause of one error
// group and opens a draft pull request. A person always reviews and merges it.

// GET /api/github: the install's GitHub App, created once by an admin from a manifest
export interface GithubAppStatus {
  enabled: boolean; // the GitHub Agent is deployed (EnableFixAgent=true)
  app: { slug: string; htmlUrl: string; owner: string | null; createdBy: string; createdAt: string } | null;
  canCreate: boolean; // the caller is an admin
}
// GET /api/github/manifest?pid&org: what the dashboard POSTs (as a form field named `manifest`) to `action`
export interface GithubManifestForm {
  action: string; // https://github.com/settings/apps/new?state=… or the organization's page
  manifest: string; // JSON
}

export type FixRunStatus = 'queued' | 'running' | 'pr_opened' | 'no_fix' | 'failed' | 'cancelled';
export type FixOutcome = 'fixed' | 'not_fixable' | 'needs_more_info';
export type PrState = 'open' | 'merged' | 'closed';

export interface FixAutoSettings {
  enabled: boolean; // start a run for new error groups by itself
  minEvents: number; // in the last hour, 1-100000
  minSessions: number; // in the last hour, 1-100000
  maxPerDay: number; // automatic runs per UTC day, 1-50 (runs people start have no limit)
}
// GET /api/projects/{pid}/fix-settings (members), PATCH (owners, partial FixSettingsInput)
/**
 * One repository the agent works in. Errors are routed to a repository by what it fixes: a failed span or error log
 * to the one listing its service, a JavaScript error to the one marked `browser`; anything no repository claims goes
 * to the first. A run can also name its repository.
 */
export interface FixRepo {
  fullName: string; // owner/name, one of GET .../fix-settings/repos
  baseBranch: string | null; // null = the repository's default branch
  rootPath: string | null; // the app's folder in a monorepo, e.g. "dashboard/"; null = the whole repository
  instructions: string | null; // guidance for the agent, up to 4000 characters
  deniedPaths: string[]; // glob patterns the agent may not change (at most 50)
  browser: boolean; // fixes the web app's JavaScript errors
  services: string[]; // fixes errors from these backend services (OpenTelemetry service.name), at most 50
}
export interface FixSettingsInput {
  enabled: boolean;
  repos: FixRepo[]; // at most 10, in order; the first also gets errors no repository claims
  auto: FixAutoSettings;
}
export interface FixSettings extends FixSettingsInput {
  model: { provider: FixProvider; modelId: string; label: string }; // what runs use, set by admins for the whole install
  installed: boolean; // the GitHub App is installed for this project
  account: string | null; // the GitHub account it's installed on
  autoRunsToday: number; // automatic runs started today (UTC)
  updatedBy: string | null;
  updatedAt: string | null;
}
// GET /api/projects/{pid}/fix-settings/repos (owners)
export interface GithubRepo {
  fullName: string; // owner/name
  defaultBranch: string;
  private: boolean;
}

export interface FixStep {
  ts: string;
  tool: string; // read_file, grep, edit_file, …
  summary: string; // one line, e.g. "src/cart.ts:40-120"
  error?: boolean;
}
export interface FixResult {
  outcome: FixOutcome;
  rootCause: string;
  summary: string;
  confidence: 'high' | 'medium' | 'low';
  testsAdded: boolean;
  files: string[]; // changed files
  prTitle?: string; // the pull request's title, when it opened one
}
export interface FixSummary {
  runId: string;
  status: FixRunStatus;
  prUrl: string | null;
  prNumber: number | null;
  prState: PrState | null;
}
/**
 * What a run fixes: a JavaScript error group, a failed span of a trace, an error log record (severity ERROR or
 * FATAL), or site review findings. `at` is when the span or log happened (any time near it), so it's found quickly.
 */
export type FixTarget =
  | { kind: 'browser'; fingerprint: string }
  | { kind: 'span'; traceId: string; spanId: string; at?: string }
  | { kind: 'log'; logId: string; at: string }
  | { kind: 'site'; findingIds: string[] } // 1-20 open site review findings, fixed in one pull request
  | LighthouseFixTarget
  // a development session (Agent workspace), started with POST …/dev-sessions/{id}/dispatch only; instructions: what to
  // do this time (null in API answers: every member sees runs, and the session may be private); seq: the session's
  // last event when it was dispatched
  | { kind: 'session'; sessionId: string; instructions: string | null; seq: number };
/**
 * Failing Lighthouse audits of one page (1-20), fixed in one pull request. Send pageId, formFactor and auditIds; the
 * run keeps the page's URL and the audits as they were when it started (`url`, `audits`), as the next audit replaces them.
 */
export interface LighthouseFixTarget {
  kind: 'lighthouse';
  pageId: string;
  formFactor: LighthouseFormFactor;
  auditIds: string[];
  url?: string;
  audits?: LighthouseAudit[];
}
export type FixKind = FixTarget['kind'];
/**
 * POST /fixes with a reason why answers cite a competitor (AiCompetitorCrawl.reasons[reason], one with fixable): it
 * becomes an AI visibility site finding (or uses the one it became earlier), and the run is a 'site' run for it.
 * 409 when it was dismissed or done, or the project has no site.
 */
export interface CiteReasonFixInput {
  kind: 'cite_reason';
  crawlId: string;
  reason: number; // its index in the crawl's reasons
  repo?: string;
}

// GET /api/projects/{pid}/fixes/for?kind=span&traceId&spanId&at | ?kind=log&logId&at: the backend error a span or log
// stands for (spans and logs with the same exception and top frame share one fingerprint) and its runs
export interface FixTargetInfo {
  fingerprint: string;
  message: string;
  service: string;
  hasStack: boolean;
  repo: string | null; // the repository a run goes to by default (null: none connected)
  runs: FixRun[]; // newest first, of every occurrence of this error
}

// GET /api/projects/{pid}/fixes?fingerprint&pr=1&from&to&limit=50 (pr=1: only runs with a pull request; from/to: runs
// started in that window, ISO-8601; limit up to 500), GET .../fixes/{id}, POST .../fixes {fingerprint} | FixTarget | CiteReasonFixInput,
// POST .../fixes/{id}/cancel
export interface FixRun extends FixSummary {
  kind: FixKind;
  target: FixTarget;
  fingerprint: string;
  message: string | null; // the error message when the run started
  trigger: 'manual' | 'auto';
  requestedBy: string | null;
  repo: string;
  branch: string | null;
  steps: FixStep[];
  result: FixResult | null;
  error: string | null;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null; // estimate from list prices
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  prMergedAt: string | null; // when its pull request was merged, as WGO saw it on GitHub
}

// ---------- GitHub Agent: install-wide model settings (admins) ----------
// GET /api/fix-agent, PATCH /api/fix-agent (FixAgentConfigInput). Applies to every project's runs.
export type FixProvider = 'bedrock' | 'anthropic'; // Claude on Amazon Bedrock (this AWS account), or the Claude API with your own key
export type FixEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const FIX_EFFORTS: FixEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface FixModelOption {
  provider: FixProvider;
  modelId: string; // e.g. global.anthropic.claude-opus-5-5 (Bedrock), claude-opus-5-5 (Claude API)
  label: string;
  note: string; // one line on what it's good for
  pricePerMTok: [number, number] | null; // list price per million input / output tokens, USD
}
export interface FixAgentConfigInput {
  enabled?: boolean; // the GitHub Agent for this whole WGO (off: no runs, and members don't see it)
  siteReview?: boolean; // Site reviews for this whole WGO (they run on the same model)
  provider: FixProvider;
  modelId: string; // one of the options, or another id of that provider (3-120 characters)
  effort: FixEffort;
  apiKey?: string | null; // Claude API key: a new one to save, null to remove; leave out to keep the saved one
}
export interface FixAgentConfig extends Omit<FixAgentConfigInput, 'apiKey' | 'enabled' | 'siteReview'> {
  apiKey: { hint: string; setBy: string; setAt: string } | null; // only the last 4 characters are ever shown
  updatedBy: string | null; // null: the deploy defaults (FixAgentModelId, FixAgentEffort)
  updatedAt: string | null;
}
export interface FixUsageRow {
  projectId: string | null; // null: projects you aren't a member of, together
  name: string;
  runs: number;
  prsOpened: number;
  prsMerged: number;
  tokens: number;
  costUsd: number; // estimate from list prices
}
export interface FixAgentAdmin {
  enabled: boolean;
  config: FixAgentConfig;
  models: FixModelOption[];
  usage: { since: string; total: Omit<FixUsageRow, 'projectId' | 'name'>; projects: FixUsageRow[] }; // this month (UTC)
  app: GithubAppStatus['app'];
  projectsOn: number; // projects with the GitHub Agent turned on
  siteReview: boolean; // Site reviews are on
  siteReviewUsage: { reviews: number; costUsd: number }; // this month (UTC), every project
}

// ---------- surveys ----------
// Surveys built in the dashboard and shown by the browser SDK on the project's site, as a floating card or inline in
// an element matched by a CSS selector. The SDK fetches active surveys from GET /surveys/config?k=<write key> and posts
// answers to POST /surveys/respond (both write-key auth, like /ingest; see backend/src/lib/surveys.ts).
// GET    /api/projects/{pid}/surveys                    -> Survey[]   (newest first)
// POST   /api/projects/{pid}/surveys   SurveyInput      -> Survey
// GET    /api/projects/{pid}/surveys/{id}               -> Survey
// PATCH  /api/projects/{pid}/surveys/{id}  Partial<SurveyInput> -> Survey
// DELETE /api/projects/{pid}/surveys/{id}               -> { ok: true }   (its responses too)
// GET    /api/projects/{pid}/surveys/{id}/results?from&to          -> SurveyResults
// GET    /api/projects/{pid}/surveys/{id}/responses?from&to[&before=<ISO time>][&limit]  -> SurveyResponsesPage
export type SurveyQuestionType = 'single' | 'multi' | 'text' | 'yesno' | 'rating' | 'nps';
export interface SurveyQuestion {
  id: string; // stable within the survey (answers are keyed by it): 1-40 of [A-Za-z0-9_-]
  type: SurveyQuestionType;
  title: string; // 1-300 characters
  description?: string; // up to 500 characters
  required: boolean;
  options?: string[]; // single / multi: 2-20 distinct options of 1-200 characters
  long?: boolean; // text: a multi-line answer
  placeholder?: string; // text
  scale?: 5 | 10; // rating: 1..scale (default 5)
  lowLabel?: string; // rating / nps: label under the lowest value
  highLabel?: string; // rating / nps: label under the highest value
}
export type SurveyStatus = 'draft' | 'active' | 'paused'; // only active surveys reach the SDK
export interface SurveyDisplay {
  mode: 'popover' | 'inline'; // a floating card, or inside the element matching `selector`
  selector?: string; // inline: CSS selector of the element the survey is rendered into (required for inline)
  position?: 'bottom-right' | 'bottom-left'; // popover (default bottom-right)
  // popover: start as a slim bar showing just the question, expanded with a tap: on phones (default, screens up to
  // 640px wide), always or never
  collapse?: 'mobile' | 'always' | 'never';
  layout: 'steps' | 'form'; // one question at a time, or all questions on one form
  theme: 'auto' | 'light' | 'dark'; // auto follows the visitor's colour scheme
  accent?: string; // #rrggbb, buttons and selected answers
  submitLabel?: string; // default "Submit"
  thankYou?: string; // shown after submitting; default "Thanks for your feedback!"
}
export interface SurveyTargeting {
  paths: string[]; // path globs (`/pricing`, `/docs/*`); [] = every page
  delaySec?: number; // show after this many seconds on a matching page
  scrollPct?: number; // ...and once the visitor scrolled this far down the page (1-100)
  // ...only after an event on the page matches all these filters (events scope, fields in SURVEY_TRIGGER_FIELDS or
  // props.<path>): a click on a button, a custom event, an error, a failed request. The SDK checks them in the browser.
  trigger?: Filter[];
  // once: never again after it was answered or closed; until_answered: closed surveys come back next session;
  // always: on every matching page view (e.g. an inline feedback form)
  frequency: 'once' | 'until_answered' | 'always';
}
// Event fields the browser SDK knows when the event happens (not ones the backend adds, like country or browser)
export const SURVEY_TRIGGER_FIELDS = [
  'type', 'path', 'url', 'title', 'referrer', 'selector', 'elementText', 'elementTag', 'trackName', 'name',
  'errorMessage', 'errorSource', 'httpMethod', 'httpUrl', 'httpStatus', 'durationMs', 'userId',
] as const;
export interface SurveyInput {
  name: string; // 1-120 characters, internal
  status: SurveyStatus;
  questions: SurveyQuestion[]; // 1-20
  display: SurveyDisplay;
  targeting: SurveyTargeting;
}
export interface Survey extends SurveyInput {
  id: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  responses: number; // all time
  lastResponseAt: string | null;
}
// an answer: single → the option, multi → options, text → the text, yesno → boolean, rating / nps → the number
export type SurveyAnswer = string | string[] | number | boolean;
export interface SurveyResponse {
  id: string;
  createdAt: string;
  anonId: string | null;
  userId: string | null; // the identified user, when the visitor was identified
  sessionId: string | null; // links to the session's events (and its recording, when there is one)
  path: string | null;
  answers: Record<string, SurveyAnswer>; // by question id; unanswered optional questions are absent
}
export interface SurveyQuestionResult {
  id: string;
  answered: number; // responses that answered it
  counts?: { value: string; n: number }[]; // single / multi / yesno ("Yes" / "No") / rating / nps (every value, in scale order)
  average?: number; // rating / nps
  nps?: number; // nps: % promoters (9-10) - % detractors (0-6), -100..100
  texts?: { text: string; at: string; responseId: string }[]; // text: newest first, at most 50
}
export interface SurveyResults {
  responses: number; // in the range
  // from the SDK's survey_shown / survey_dismissed custom events: raw events, so ranges older than the project's
  // retention come out short (responses themselves are kept until the survey is deleted)
  shown: number;
  dismissed: number;
  questions: SurveyQuestionResult[]; // in the survey's question order
  series: number[]; // responses per bucket, 24 buckets across the range
  truncated: boolean; // more than 20,000 responses in the range: the numbers cover the newest 20,000
}
export interface SurveyResponsesPage {
  responses: SurveyResponse[]; // newest first
  next: string | null; // pass as `before` for the next page
}

// ---------- Site review (opt-in: admins turn on Site reviews; runs on the GitHub Agent's model) ----------
// An agent renders the project's public site and its subpages in headless Chrome, combines what it sees with the
// project's traffic (pageviews, scroll depth, rage/dead clicks, errors, Web Vitals) and reports improvements as
// findings. People implement them from an AI assistant over MCP, or hand them to the GitHub Agent (FixTarget kind
// 'site'), which opens a draft pull request.

// ai_visibility: how AI assistants answer about the brand and what visits from them do. Reported by AI search's
// opportunity checks (source ai_search, lib/aiSearch/opportunityChecks.ts) and by reviews with the category on: the
// agent then reads AI search's answers, citations and AI traffic (the answers only when AI search is set up).
export type SiteFindingCategory = 'language' | 'seo_geo' | 'content' | 'conversion' | 'accessibility' | 'performance' | 'broken' | 'ai_visibility';
export const SITE_FINDING_CATEGORIES: SiteFindingCategory[] = ['language', 'seo_geo', 'content', 'conversion', 'accessibility', 'performance', 'broken', 'ai_visibility'];
export type SiteFindingSeverity = 'high' | 'medium' | 'low';
// open: to do; dismissed: a person said no (never reported again); done: a person (or a merged pull request) said
// it's fixed; resolved: a later review found it fixed
export type SiteFindingStatus = 'open' | 'dismissed' | 'done' | 'resolved';
export type SiteSchedule = 'off' | 'daily' | 'weekly' | 'monthly';

// GET /api/projects/{pid}/site-review/settings (members), PATCH (owners, partial SiteReviewSettingsInput)
export interface SiteReviewSettingsInput {
  schedule: SiteSchedule;
  weekday: number; // weekly: 0 (Sunday) - 6, in `tz`
  monthday: number; // monthly: 1-28
  hour: number; // 0-23, in `tz` (daily, weekly and monthly)
  tz: string; // IANA time zone of the schedule, e.g. Europe/Stockholm (the dashboard sends the browser's)
  exclude: string[]; // path globs left out of crawls and reviews, at most 50: "/blog/**", "/tag/*", "*?page=*"
  maxPages: number; // pages a review looks at, 5-100 (the most visited first)
  categories: SiteFindingCategory[]; // what a review reports, at least one
  // new findings a review reports, at most (1-100); null = no limit. Earlier findings seen again don't count. The
  // fixed checks get at most half of it up front (most severe and most viewed first); the agent is asked for the
  // most important ones and can't report more; what the agent leaves unused goes to the next-best fixed checks.
  maxFindings: number | null;
  instructions: string | null; // for the agent, up to 4000 characters: house style, "British English", …
}
export interface SiteReviewSettings extends SiteReviewSettingsInput {
  origin: string | null; // the site (ProjectSite.origin); null = no public site found yet, so nothing to review
  enabled: boolean; // admins turned Site reviews on for the install
  model: { provider: FixProvider; modelId: string; label: string };
  fixAgent: boolean; // the project can hand findings to the GitHub Agent
  nextRunAt: string | null; // the next scheduled review
  updatedBy: string | null;
  updatedAt: string | null;
}

// POST /api/projects/{pid}/site-review/crawl -> SiteCrawl  (any member; returns the cached crawl when it's under 3 hours
//   old, unless {force: true})
// GET  /api/projects/{pid}/site-review/crawl -> SiteCrawl | null  (the latest crawl while it's cached)
// A crawl renders up to 200 pages without the model: what setup shows to choose exclusions from. The first review
// started while it's cached reuses its pages; later reviews render the site again, so they see what changed.
export type SiteCrawlStatus = 'queued' | 'running' | 'done' | 'failed';
export interface SiteCrawlPage {
  path: string; // path + query, e.g. /pricing, /blog?page=2
  title: string | null;
  status: number; // HTTP status, 0 when it didn't load
  views: number; // pageviews over the last 14 days
  source: 'traffic' | 'sitemap' | 'link';
  // The crawler isn't signed in: pages behind a sign-in redirect to it, or show a sign-in form instead of their
  // content. Reviews skip both kinds and they don't count towards maxPages.
  redirect: string | null; // where it sent the crawler (an HTTP or a JavaScript redirect), on the same site
  signIn: boolean; // it showed a sign-in form (a password field) and isn't a sign-in page itself
}
export interface SiteCrawl {
  id: string;
  status: SiteCrawlStatus;
  origin: string;
  pages: SiteCrawlPage[]; // most viewed first; filled in as the crawl goes
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string; // createdAt + 3 hours
}

export type SiteReviewStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export interface SiteReviewSummary {
  id: string;
  status: SiteReviewStatus;
  trigger: 'manual' | 'scheduled' | 'mcp';
  requestedBy: string | null;
  origin: string;
  pages: number; // pages reviewed
  found: number; // new findings
  stillOpen: number; // earlier open findings seen again
  resolved: number; // earlier findings found fixed
  costUsd: number | null;
  createdAt: string;
  finishedAt: string | null;
}
// GET /api/projects/{pid}/site-review/reviews?limit=20 -> SiteReviewSummary[], GET .../reviews/{id} -> SiteReview,
// POST .../reviews -> SiteReview (any member), POST .../reviews/{id}/cancel -> SiteReview
export interface SiteReview extends SiteReviewSummary {
  summary: string | null; // the agent's overview, Markdown
  steps: FixStep[];
  error: string | null;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  startedAt: string | null;
}

export interface SiteFinding {
  id: string;
  category: SiteFindingCategory;
  severity: SiteFindingSeverity;
  path: string; // the page, or "/" for the whole site
  url: string; // origin + path
  title: string; // one line
  evidence: string; // what was seen: quoted text, numbers from the traffic
  suggestion: string; // what to change, Markdown
  before: string | null; // text fixes: the exact text on the page now
  after: string | null; // …and what it should say
  impact: number; // pageviews of the page over the 14 days before the review; ai_search: the answers it rests on
  source: 'check' | 'agent' | 'ai_search'; // a fixed rule, the agent's judgement, or AI search's opportunity checks
  refs: SiteFindingRefs | null; // ai_search: what it rests on
  outcome: SiteFindingOutcome | null; // after its GitHub Agent pull request was merged
  status: SiteFindingStatus;
  statusBy: string | null;
  statusNote: string | null;
  statusAt: string | null;
  reviewId: string; // the review that first found it (ai_search: the AI search run, or the check started by hand)
  lastReviewId: string; // the latest review that saw it
  fix: FixSummary | null; // its GitHub Agent run, when it was handed over
  createdAt: string;
  lastSeenAt: string;
}
/** What an AI search opportunity rests on: the answers and questions it was judged from, and its numbers. */
export interface SiteFindingRefs {
  responses: string[]; // AI answer ids (AiResponse.id), up to 20
  prompts: string[]; // question ids (AiPrompt.id)
  metrics: Record<string, number>;
}
/**
 * What happened after a finding's GitHub Agent pull request was merged. The deployment is the first web release WGO
 * saw after the merge (the SDK's `release` option), or the merge itself when the site reports no releases or no new
 * release came within 7 days.
 */
export interface SiteFindingOutcome {
  runId: string;
  prNumber: number;
  prUrl: string;
  mergedAt: string;
  deployedAt: string | null; // null: waiting for the first release after the merge
  release: string | null; // the web release it went out with
  basis: 'release' | 'no_releases' | 'no_new_release' | null; // how deployedAt was found; null while waiting
  measurement?: AiOutcomeMeasurement | null; // ai_visibility findings, once deployed: AI answers before and after
}

/**
 * AI answers before and after a deployed change (an ai_visibility finding), measured after each AI search run until
 * both windows are 28 days long. The windows are equal and either side of the deployment. The verdict compares the
 * finding's own questions with control questions in topics the change didn't target (difference in differences, 95%);
 * it says what changed after the change, never that the change caused it.
 */
export interface AiOutcomeMeasurement {
  measuredAt: string;
  final: boolean; // both windows reached 28 days: not measured again
  days: number; // each window's length so far
  before: { from: string; to: string };
  after: { from: string; to: string };
  metric: 'mentioned' | 'sourced' | 'page'; // the answers counted: naming the brand, citing or consulting the site, citing the finding's page
  scope: 'questions' | 'all'; // the finding's own questions, or all of them (it wasn't about particular questions)
  target: AiOutcomeSide;
  control: AiOutcomeSide | null; // questions in topics the change didn't target; null: none (scope 'all', or no such questions)
  verdict: 'improved' | 'no_clear_change' | 'regressed' | 'too_early' | 'too_few_answers';
  z: number | null; // the test statistic behind the verdict; null with too_early or too_few_answers
  confounders: {
    modelChanges: AiModelChange[]; // new models and versions in either window: answers can change because the model did
    questionEdits: { added: number; removed: number; edited: number; target: number }; // questions added, deleted or edited (or switched on or off) in the windows; target: of the finding's own
  };
  visits: { before: AiOutcomeVisits | null; after: AiOutcomeVisits | null; goal: { id: string; name: string } | null; page: string | null } | null; // up to 14 days either side, within the raw data kept
}
export interface AiOutcomeSide { questions: number; before: AiRate; after: AiRate }
export interface AiOutcomeVisits {
  days: number; // days of raw data counted
  sessions: number; // visits from AI assistants
  conversions: number | null; // …converting to the goal (null: no goal)
  pageSessions: number | null; // …starting on the finding's page (null: not one page)
  pageConversions: number | null;
  allSessions: number; // all visits, for the overall trend
}
// GET   /api/projects/{pid}/site-review/findings?status=open&category&reviewId&ids=a,b -> SiteFinding[] (severity, then impact)
// PATCH /api/projects/{pid}/site-review/findings SiteFindingsUpdate -> SiteFinding[]  (any member)
export interface SiteFindingsUpdate {
  ids: string[]; // 1-100
  status: SiteFindingStatus; // not 'resolved' (reviews set that)
  note?: string; // up to 500 characters
}

// ---------- Google Search Console ----------
// How Google Search sends visitors, next to what those visitors did on the site. Search Console counts days in
// Pacific Time and is a day or two behind; WGO's side comes from raw events, over the same Pacific Time days.

/** How the project reached Search Console: a Google account (OAuth, the install's Google app) or a service account key. */
export type SearchAuth = 'oauth' | 'service_account';
export interface SearchConnection {
  auth: SearchAuth;
  account: string; // the Google account's or the service account's email
  siteUrl: string | null; // the property, e.g. https://www.example.com/ or sc-domain:example.com; null until one is picked
  connectedBy: string;
  connectedAt: string;
  searchThrough: string | null; // newest day (YYYY-MM-DD) with Search Console data stored
  storedFrom: string | null; // oldest day stored (history is fetched newest first, up to SEARCH_HISTORY_DAYS back)
  lastSyncAt: string | null;
  error: string | null; // why the last sync failed (e.g. access was revoked)
}
// GET    /api/projects/{pid}/search                        -> SearchSetup                 (any member)
// POST   /api/projects/{pid}/search/service-account {key}  -> SearchSetup                 (owner; key = the JSON key file's text)
// GET    /api/projects/{pid}/search/install-url            -> {url}                       (owner; "Sign in with Google")
// GET    /api/projects/{pid}/search/sites                  -> SearchSite[]                (owner; properties the account can read)
// PATCH  /api/projects/{pid}/search {siteUrl}              -> SearchSetup                 (owner; pick the property, starts a sync)
// POST   /api/projects/{pid}/search/sync                   -> SearchSetup                 (any member; fetch the latest days now)
// DELETE /api/projects/{pid}/search                        -> {ok: true}                  (owner; disconnects and deletes the stored data)
export interface SearchSetup {
  googleApp: boolean; // the install has a Google OAuth client, so "Sign in with Google" works
  canManage: boolean; // project owners connect and pick the property
  admin: boolean; // may set up the install's Google OAuth client (GET/PATCH/DELETE /api/install/google)
  connection: SearchConnection | null;
}
export interface SearchSite {
  siteUrl: string;
  permission: string; // siteOwner, siteFullUser, siteRestrictedUser
  matches: boolean; // covers the project's own website (ProjectSite.origin)
}
// GET /api/install/google, PATCH /api/install/google {clientId, clientSecret}, DELETE /api/install/google (admins) -> GoogleAppSettings
export interface GoogleAppSettings {
  clientId: string | null;
  secretSet: boolean;
  redirectUrl: string; // add it to the OAuth client's authorized redirect URIs
}
/** How far back Search Console history is fetched (twice the longest range, so it has a window to compare with). */
export const SEARCH_HISTORY_DAYS = 186;

export interface SearchTotals {
  clicks: number;
  impressions: number;
  ctr: number | null; // clicks ÷ impressions
  position: number | null; // average position, weighted by impressions
}
export interface SearchDay extends SearchTotals {
  day: string; // YYYY-MM-DD, Pacific Time
  hasSearch: boolean; // Search Console has data for the day (false for the last day or two)
  visits: number | null; // sessions that landed from Google Search (null: before the raw events still stored)
}
/** What the visitors Google sent did. */
export interface SearchVisits {
  visits: number; // sessions that landed from Google Search
  bounces: number; // …that viewed only that page
  conversions: number | null; // …that reached the goal (null without a goal)
  errorSessions: number; // …that hit a JavaScript error
}
/**
 * A landing page: what Search Console says about it, and what the visitors Google sent there did. `previous` and
 * `previousVisits` cover the same number of days just before the page's days, for the trend.
 */
export interface SearchPageRow extends SearchTotals, SearchVisits {
  path: string;
  previous: SearchTotals | null; // Search Console's (null: it has no days there)
  previousVisits: SearchVisits | null; // null: raw events don't reach back that far
}
export interface SearchQueryRow extends SearchTotals {
  query: string;
  path: string | null; // the page it sends the most clicks to
  paths: number; // pages it sends clicks to
  estConversions: number | null; // its clicks per page × that page's conversion rate from Google Search (null without a goal)
  /** The same number of days just before (null: Search Console has no days there). estConversions: null also when raw events don't reach back that far. */
  previous: (SearchTotals & { estConversions: number | null }) | null;
}
// GET /api/projects/{pid}/search/report?from&to&goal -> SearchReport (any member)
// GET /api/projects/{pid}/search/queries?from&to&path&goal -> SearchQueryRow[] (queries landing on one page; any member)
export interface SearchReport {
  from: string; // first and last day (YYYY-MM-DD, Pacific Time) the range covers
  to: string;
  searchThrough: string | null; // last day in the range with Search Console data
  visitsFrom: string | null; // first day with raw events to compare with (the project's raw retention); null: none
  /** The days with both Search Console data and raw events (null: none). `pages` and `totals` cover these, so clicks and visits compare. */
  compareFrom: string | null;
  compareTo: string | null;
  totals: SearchTotals & { visits: number; bounces: number; conversions: number | null; errorSessions: number };
  previous: SearchTotals | null; // Search Console, the same number of days before
  previousVisits: SearchVisits | null; // the visits, the same number of compared days before compareFrom (null: raw events don't reach back that far)
  goal: { id: string; name: string } | null; // conversions are counted for this goal (?goal=, else the first goal)
  series: SearchDay[];
  pages: SearchPageRow[]; // by clicks; pages Google sent visits to without clicks in Search Console too
  queries: SearchQueryRow[]; // by clicks, top 200
}

// GET /api/projects/{pid}/search/referrers?from&to&goal -> SearchReferrers (any member)
// The sites that link to the project's site, as far as WGO can see them: the external referrer of each visit's landing
// pageview, from raw events. Search Console's API has no list of linking sites, so links nobody clicked don't show.
// Left out: search engines, AI assistants (AI_SOURCES), ad clicks (a paid utm_medium) and the site itself (with or
// without www.). Hosts are lower case without www. and port.
export interface SearchReferrerSite {
  host: string;
  visits: number; // sessions whose landing pageview came from the site
  bounces: number; // …that viewed only that page and clicked nothing
  conversions: number | null; // …that reached the goal (null without a goal)
  /** The linking pages, by visits (top 5), without query string or fragment. Most browsers send only the site, so this is often empty. */
  links: Array<{ url: string; visits: number }>;
  landings: Array<{ path: string; visits: number }>; // the pages visitors landed on, by visits (top 5)
  firstSeen: string; // the first and the latest visit in the range (ISO)
  lastSeen: string;
  previous: { visits: number; bounces: number; conversions: number | null } | null; // from `previousFrom` to `from` (null: no such window)
}
export interface SearchReferrers {
  from: string; // the range counted (ISO); starts later than asked when raw events do
  to: string;
  rawFrom: string | null; // raw events start after the asked `from` (the project's raw retention); null: they cover it
  previousFrom: string | null; // the sites' `previous`: as long as the range, just before it (null: raw events don't reach back that far)
  goal: { id: string; name: string } | null; // as SearchReport
  sites: SearchReferrerSite[]; // by visits, top 100
  otherSites: number; // sites beyond those 100
}

// ---------- Google Ads ----------
// Google Ads campaigns next to the WGO goals their visitors reached, and budget plans an agent proposes within a
// monthly budget; a project owner applies each change to Google Ads (and can undo it). Money is in the Ads account's
// currency, days and months in its time zone.

/** The project's Google Ads account, connected with the install's Google OAuth client and Ads developer token. */
export interface AdsConnection {
  account: string; // the Google account's email
  customerId: string | null; // the Ads account (10 digits); null until one is picked
  loginCustomerId: string | null; // the manager account it is reached through, if any
  accountName: string | null;
  currency: string | null; // ISO 4217, e.g. EUR
  timeZone: string | null; // the Ads account's, e.g. Europe/Stockholm
  testAccount: boolean;
  connectedBy: string;
  connectedAt: string;
  error: string | null; // why the last Google Ads call failed (e.g. access was revoked)
}
export interface AdsSettingsInput {
  monthlyBudget: number | null; // what all campaigns together may spend in a calendar month; plans need it
  goalIds: string[]; // the WGO goals plans optimise for; empty: every goal
  instructions: string; // for the agent, e.g. "never pause Brand"; at most 2000 characters
}
export interface AdsSettings extends AdsSettingsInput {
  updatedBy: string | null;
  updatedAt: string | null;
}
// GET    /api/projects/{pid}/google-ads                       -> AdsSetup        (any member)
// GET    /api/projects/{pid}/google-ads/install-url           -> {url}           (owner; "Sign in with Google" for Google Ads)
// GET    /api/projects/{pid}/google-ads/accounts              -> AdsAccount[]    (owner; the Ads accounts the Google account can reach)
// PATCH  /api/projects/{pid}/google-ads {customerId, loginCustomerId} -> AdsSetup (owner; pick the account)
// PATCH  /api/projects/{pid}/google-ads/settings AdsSettingsInput    -> AdsSetup (owner)
// POST   /api/projects/{pid}/google-ads/tagging               -> AdsSetup        (owner; adds utm_campaign={campaignid} to the account's final URL suffix)
// DELETE /api/projects/{pid}/google-ads                       -> {ok: true}      (owner; disconnects; plans and applied changes stay)
// Back from Google: #/p/{pid}/google-ads?tab=setup&googleads=connected|cancelled|scopes|error
export interface AdsSetup {
  googleApp: boolean; // the install has a Google OAuth client (set up on the Google Search page)
  developerToken: boolean; // the install has a Google Ads developer token
  canManage: boolean; // project owners connect, pick the account, set the budget and apply changes
  admin: boolean; // may set the developer token (PUT /api/install/google-ads) and the Google OAuth client
  connection: AdsConnection | null;
  settings: AdsSettings;
}
export interface AdsAccount {
  customerId: string;
  loginCustomerId: string | null; // the manager account to reach it through (null: directly)
  name: string;
  currency: string;
  timeZone: string;
  testAccount: boolean;
}
// GET /api/install/google-ads, PUT /api/install/google-ads {developerToken}, DELETE /api/install/google-ads (admins)
export interface AdsAppSettings {
  developerTokenSet: boolean;
  googleApp: boolean; // the Google OAuth client it signs in with (GET/PATCH /api/install/google)
}

/**
 * How a campaign is doing, judged on cost per conversion against the account's (WGO goal conversions when visits
 * could be matched to campaigns, else Google Ads' own conversions):
 * working: at or below 1.5× the account's; limited: working, and loses at least 10% of search impressions to its
 * budget; weak: above 1.5× the account's; not_converting: no conversions after spending 2× the account's cost per
 * conversion; little_data: too few clicks and conversions to tell.
 */
export type AdsVerdict = 'working' | 'limited' | 'weak' | 'not_converting' | 'little_data';
export const ADS_VERDICTS: AdsVerdict[] = ['working', 'limited', 'weak', 'not_converting', 'little_data'];
export interface AdsBudget {
  id: string;
  daily: number; // the budget's daily amount
  shared: boolean; // a shared budget: changing it changes every campaign that uses it
  campaigns: number; // how many campaigns use it
}
export interface AdsCampaign {
  id: string;
  name: string;
  status: string; // ENABLED, PAUSED
  channel: string; // SEARCH, PERFORMANCE_MAX, DISPLAY, …
  bidding: string; // MAXIMIZE_CONVERSIONS, TARGET_CPA, MANUAL_CPC, …
  budget: AdsBudget | null;
  cost: number;
  impressions: number;
  clicks: number;
  conversions: number; // Google Ads' own count
  conversionValue: number; // Google Ads'
  visits: number; // WGO sessions that landed from this campaign (utm_campaign = its id or name)
  goalConversions: number; // WGO conversions (a session reaching a plan goal) credited to this campaign
  rate: number | null; // goalConversions ÷ visits
  rateLow: number | null; // 95% interval of `rate`
  rateHigh: number | null;
  costPerConversion: number | null; // cost ÷ the conversions the verdict uses
  roas: number | null; // conversionValue ÷ cost
  impressionShare: number | null; // search impression share, 0-1
  lostToBudget: number | null; // search impression share lost to budget, 0-1
  lostToRank: number | null;
  verdict: AdsVerdict;
  reason: string; // one sentence: why this verdict
}
export interface AdsDay {
  day: string; // YYYY-MM-DD
  cost: number;
  clicks: number;
  conversions: number; // Google Ads'
  visits: number | null; // WGO sessions from Google Ads campaigns (null: before the raw events still stored)
  goalConversions: number | null;
}
export interface AdsMonth {
  month: string; // YYYY-MM
  spent: number; // so far this month, today included
  budget: number | null; // the monthly budget (settings)
  daysLeft: number; // today included
  daysInMonth: number;
  daily: number; // daily budgets of the enabled campaigns (a shared budget once)
  /** spent + daily × daysLeft: where the month ends up if every budget is spent */
  projected: number;
}
// GET /api/projects/{pid}/google-ads/report?from&to -> AdsReport (any member; Google Ads' numbers are cached for 10 minutes)
export interface AdsReport {
  from: string; // first and last day (YYYY-MM-DD, the account's time zone)
  to: string;
  currency: string;
  judgedBy: 'wgo' | 'google'; // which conversions the verdicts and cost per conversion use
  goals: Array<{ id: string; name: string }>; // the goals WGO counts (settings.goalIds, or every goal)
  visitsFrom: string | null; // first day with raw events; WGO's visits and conversions cover only from here
  totals: { cost: number; impressions: number; clicks: number; conversions: number; conversionValue: number; visits: number; goalConversions: number; costPerConversion: number | null };
  campaigns: AdsCampaign[]; // by cost
  series: AdsDay[];
  month: AdsMonth;
  /** Google Ads visits (utm_source google, medium cpc) in the range, and how many could be matched to a campaign */
  attribution: { adVisits: number; matched: number };
  /** the account's final URL suffix; tagged: it sets utm_campaign; overriding: enabled campaigns whose own suffix replaces it without utm_campaign */
  tagging: { suffix: string | null; tagged: boolean; overriding: string[] };
}

export type AdsPlanStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type AdsChangeKind = 'budget' | 'pause' | 'enable';
export type AdsChangeStatus = 'proposed' | 'applied' | 'dismissed' | 'undone' | 'failed';
export interface AdsChange {
  id: string;
  planId: string;
  kind: AdsChangeKind; // budget: set a daily budget; pause / enable: a campaign's status
  budgetId: string | null; // kind budget
  campaigns: Array<{ id: string; name: string }>; // the campaign, or every campaign of a shared budget
  before: number | null; // kind budget: the daily budget when the plan was made
  after: number | null; // kind budget: the proposed daily budget
  reason: string; // why, in plain words
  expected: string | null; // what it should do, e.g. "about 12 more conversions a month"
  status: AdsChangeStatus;
  error: string | null; // why applying or undoing failed
  appliedBy: string | null;
  appliedAt: string | null;
  undoneAt: string | null;
}
export interface AdsPlan {
  id: string;
  status: AdsPlanStatus;
  trigger: 'manual' | 'mcp';
  requestedBy: string;
  modelId: string;
  currency: string | null;
  monthlyBudget: number | null;
  month: AdsMonth | null; // when the plan was made
  dailyAfter: number | null; // the enabled campaigns' daily budgets once every proposed change is applied
  summary: string | null; // the agent's overview (markdown)
  error: string | null;
  steps: FixStep[];
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  changes: AdsChange[];
}
// GET  /api/projects/{pid}/google-ads/plans                   -> AdsPlan[]   (any member; newest first, the last 30)
// POST /api/projects/{pid}/google-ads/plans                   -> AdsPlan     (any member; 409 without an account or a monthly budget)
// GET  /api/projects/{pid}/google-ads/plans/{id}              -> AdsPlan
// POST /api/projects/{pid}/google-ads/plans/{id}/cancel       -> AdsPlan
// POST /api/projects/{pid}/google-ads/changes/{id}/apply      -> AdsChange   (owner; 409 when the campaign changed in Google Ads since the plan, or it would go over the monthly budget)
// POST /api/projects/{pid}/google-ads/changes/{id}/undo       -> AdsChange   (owner)
// POST /api/projects/{pid}/google-ads/changes/{id}/dismiss    -> AdsChange   (owner)

// ---------- Outreach: publishing through Buffer (lib/outreach.ts) ----------
// Owners connect the project to Buffer with a personal API key (made at publish.buffer.com/settings/api); the key is
// kept as a secret, only its last 4 characters are shown. Social channels are connected in Buffer itself (Buffer has no
// API for it); WGO lists the channels of the chosen Buffer organization and owners pick which ones outreach may use.
export type OutreachPostMode = 'draft' | 'queue'; // draft: saved as a Buffer draft for someone to review; queue: added to the channel's queue
export interface BufferOrganization { id: string; name: string }
export interface BufferConnection {
  keyHint: string; // last 4 characters of the API key
  accountEmail: string | null;
  accountName: string | null;
  organizations: BufferOrganization[]; // as of the last check
  organizationId: string | null; // the one whose channels outreach uses
  connectedBy: string;
  connectedAt: string;
  checkedAt: string;
  error: string | null; // the last call to Buffer failed with this (e.g. the key was deleted in Buffer)
  channelsAt: string | null; // when Buffer last listed the channels; WGO keeps the list for an hour, or until refresh (GET …/channels?refresh=1)
}
// automatic outreach, after each AI search check: off; review (write posts, they wait for an owner); buffer (write
// posts and send each to Buffer, as a draft or into the queue per postMode, up to perWeek per channel)
export type OutreachAutoMode = 'off' | 'review' | 'buffer';
export type OutreachToneSource = 'own' | 'context';
export interface OutreachSettings {
  postMode: OutreachPostMode;
  channelIds: string[]; // the Buffer channels outreach may post to
  networks: string[]; // while Buffer isn't connected: the networks (linkedin, twitter, …) posts are written for, as drafts to review; each is sent to a chosen Buffer channel on its network once Buffer is connected
  auto: OutreachAutoMode;
  perWeek: number; // automatic posts per channel in any 7 days (1 to 14; default 3)
  language: string | null; // the language posts are written in, a language tag ("sv", "en-GB"); null: automatic, the pages' and the brand's market's
  images: OutreachImagesMode; // auto: the model gives each idea an image (a card or a screenshot of the page); off: text only
  tone: string | null; // the tone of voice every post is written in (owners describe it, at most 600 characters); null: none
  toneSource: OutreachToneSource; // own: the tone above; context: the company context's voice files (brand/voice.md), when it has one (otherwise the tone above)
  updatedBy: string | null;
  updatedAt: string | null;
}
export interface OutreachSetup {
  canManage: boolean; // project owner
  connection: BufferConnection | null;
  settings: OutreachSettings;
  keyUrl: string; // where to make a Buffer API key
  connectUrl: string; // where to connect a social channel in Buffer
  contextVoice: OutreachContextVoice | null; // the company context's tone of voice, when it has one in use
}
export interface OutreachContextVoice {
  files: Array<{ rel: string; title: string }>; // its voice files (brand/voice.md), as the prompts get them
  excerpt: string; // the start of their text, for the settings
}
export interface BufferChannel {
  id: string;
  name: string; // handle or username
  displayName: string | null;
  service: string; // twitter, linkedin, instagram, facebook, threads, bluesky, mastodon, …
  descriptor: string | null; // e.g. "LinkedIn Page"
  avatar: string | null;
  externalLink: string | null;
  disconnected: boolean; // has to be reconnected in Buffer
  locked: boolean; // over the Buffer plan's channel limit: can't post
  queuePaused: boolean;
  selected: boolean; // outreach may post to it
}
export type OutreachImagesMode = 'auto' | 'off';
export interface OutreachSettingsInput { organizationId?: string; channelIds?: string[]; networks?: string[]; postMode?: OutreachPostMode; auto?: OutreachAutoMode; perWeek?: number; language?: string | null; images?: OutreachImagesMode; tone?: string | null; toneSource?: OutreachToneSource }
// GET    /api/projects/{pid}/outreach                      -> OutreachSetup   (any member)
// GET    /api/projects/{pid}/outreach/channels[?refresh=1] -> BufferChannel[] (any member; Buffer is asked at most hourly, or on refresh. Without Buffer: the chosen networks, as channels with id "network:<service>")
// PUT    /api/projects/{pid}/outreach/buffer  {apiKey}     -> OutreachSetup   (owner; 400 when Buffer refuses the key)
// DELETE /api/projects/{pid}/outreach/buffer               -> OutreachSetup   (owner; the settings stay)
// PATCH  /api/projects/{pid}/outreach  OutreachSettingsInput -> OutreachSetup (owner; another organization clears the channels)

// Suggested posts (lib/outreachPosts.ts): the agents' model writes posts from the project's open AI search findings
// (coverage gaps, missing page types, converting pages answers don't cite), one per chosen channel, in a background
// batch. WGO keeps a post only when it fits the network's length, has no URL of its own and names no competitor. An
// owner edits, dismisses or sends each one; sending saves it in Buffer as a draft or adds it to the queue (the post
// mode). The link to the site (with utm_source=<network>, utm_medium=social, utm_campaign=wgo-outreach, utm_content=<the post's tag>) is added after
// the text when it's sent.
export type OutreachBatchStatus = 'queued' | 'running' | 'done' | 'failed';
// findings: posts from AI search findings; angles: the post builder's suggested angles; compose: the builder's posts
export type OutreachBatchKind = 'findings' | 'angles' | 'compose';
// a check the model's posts (or angles) failed, e.g. "Posts never name a competitor (it names “Plausible”)", and how many
export interface OutreachDropReason { reason: string; count: number }
export interface OutreachBatch {
  id: string;
  kind: OutreachBatchKind;
  status: OutreachBatchStatus;
  brief: OutreachBrief | null; // angles and compose: what was asked for
  angles: OutreachAngle[] | null; // angles, once done
  trigger: 'manual' | 'auto'; // auto: after an AI search check (requestedBy null)
  requestedBy: string | null;
  model: string | null;
  findings: number; // topics it was given (AI search findings, Google Search and Google Ads topics)
  posts: number; // posts kept
  dropped: number; // posts left out (too long, a URL, a competitor's name, …)
  dropReasons: OutreachDropReason[]; // why they were left out, each reason with how many it covered ([] when none was)
  costUsd: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}
export type OutreachPostStatus = 'open' | 'sending' | 'sent' | 'dismissed';
export interface OutreachPost {
  id: string;
  suggestionId: string; // the posts for one idea, one per channel, share it
  batchId: string;
  finding: { id: string; title: string; path: string; source: OutreachTopicSource } | null; // what it was written from (id: the AI search finding's, or the topic's key; null: the post builder)
  angle: string; // the idea, one line
  rationale: string; // why this idea, for whoever reviews it
  channelId: string; // a Buffer channel, or "network:<service>" for a post written before Buffer was connected (it goes to a chosen channel on that network when it's sent)
  channelName: string;
  service: string;
  text: string; // without the link
  link: string | null; // added after the text when it's sent
  linkLength: number; // what the link adds to the length, as the network counts it (X and Mastodon count any link as 23)
  maxLength: number; // the network's limit, link included
  status: OutreachPostStatus;
  error: string | null; // the last send failed with this
  bufferPostId: string | null;
  sentAs: OutreachPostMode | null;
  sentBy: string | null; // null when it was sent automatically
  sentAt: string | null;
  editedBy: string | null;
  createdAt: string;
  image: OutreachImage | null; // sent with the post: uploaded to Buffer first
  imageStatus: 'rendering' | 'failed' | null; // rendering: being made (the current image, if any, stays until it's done)
  imageError: string | null; // why the last image couldn't be made
}
// What suggested posts are written from (lib/outreachTopics.ts): open AI search findings; Google Search topics
// (rising queries, queries shown often where the page nearly ranks on top); Google Ads topics (campaigns that convert,
// campaigns that miss searches for lack of budget). A topic with a post in the last 30 days waits.
export type OutreachTopicSource = 'ai_search' | 'google_search' | 'google_ads';
// A post's image (lib/outreachImages.ts): a card (a headline drawn in the site's look next to a picture of the page),
// a screenshot of the page, a drawing (an illustration or diagram the model drew in the site's colours and fonts), or
// one an owner uploaded. 1800×1013 when WGO made it.
export type OutreachImageKind = 'card' | 'screenshot' | 'drawing' | 'upload';
export interface OutreachImage {
  key: string; // where it's stored; changes when the image does
  kind: OutreachImageKind;
  mime: string;
  width: number | null;
  height: number | null;
  alt: string; // for screen readers
  headline: string | null; // card
  subline: string | null; // card
  focus: string | null; // screenshot: the heading it's scrolled to
  ask: string | null; // drawing: what an owner asked to be drawn (null: the model chose it)
  source: string | null; // upload: the URL it was fetched from (an assistant's photo, say); null: uploaded from a file
}
// drawing: ask says what to draw (the model draws it in the background); svg: a drawing of your own (checked as the model's are)
export interface OutreachImageRequest { kind: 'card' | 'screenshot' | 'drawing'; headline?: string; subline?: string; focus?: string; ask?: string; svg?: string; alt?: string }
// GET    /api/projects/{pid}/outreach/posts/{id}/image                       -> {image: data URL} (any member)
// POST   /api/projects/{pid}/outreach/posts/{id}/image OutreachImageRequest  -> OutreachPost (owner; made in the background: imageStatus 'rendering')
// PUT    /api/projects/{pid}/outreach/posts/{id}/image {data | url, alt?}    -> OutreachPost (owner; PNG, JPEG, GIF or WebP up to 4 MB, data as a data URL or base64, or a public http(s) URL WGO fetches)
// DELETE /api/projects/{pid}/outreach/posts/{id}/image                       -> OutreachPost (owner)
// PATCH  /api/projects/{pid}/outreach/posts/{id} {text?, alt?}               -> OutreachPost (owner; alt: the image's alt text)
export interface OutreachPostsState {
  latest: OutreachBatch | null;
  posts: OutreachPost[]; // open ones, and those sent or dismissed in the last 30 days; newest first
  findings: number; // topics a new batch can write about (AI search findings, Google Search and Google Ads topics)
  sources: Record<OutreachTopicSource, number>; // …per source
  channels: number; // chosen channels that take text posts
  model: string;
  estimateUsd: number | null;
}
// How sent posts did, from WGO's own data (lib/outreachStats.ts): each post's link carries its own tag
// (utm_content: the first 8 characters of its id), which ties the visits it brought back to it. Posts sent before
// links had the tag are matched by network and landing page, to the latest such post sent before the visit. Counts
// are the highest seen, so they outlive the project's raw data retention. Nothing is asked of Buffer.
export interface OutreachPostPerformance {
  post: OutreachPost;
  visits: number; // visits that came through the post's link
  bounced: number; // …of them, those that saw only one page
  goals: Array<{ id: string; name: string; sessions: number }>; // per conversion goal, the visits that reached it
  matched: 'link' | 'page' | null; // link: by the post's tag; page: by network and page (sent before the tag); null: no link (Instagram)
}
export interface OutreachPerformance {
  posts: OutreachPostPerformance[]; // sent in the last 90 days, newest first
  goals: number; // the project's conversion goals
}
// GET  /api/projects/{pid}/outreach/performance          -> OutreachPerformance (any member)
// GET  /api/projects/{pid}/outreach/posts                -> OutreachPostsState (any member)
// POST /api/projects/{pid}/outreach/posts/suggest        -> OutreachBatch      (any member; 409 without channels (or networks, before Buffer is connected) or topics, or while one runs; 429 over 10 a day)
// PATCH /api/projects/{pid}/outreach/posts/{id} {text}   -> OutreachPost       (owner; open posts)
// POST /api/projects/{pid}/outreach/posts/{id}/send {channelId?} -> OutreachPost (owner; 409 without Buffer, or when the channel isn't chosen any more; channelId: for a "network:" post, which chosen channel on its network, when there's more than one)
// POST /api/projects/{pid}/outreach/posts/{id}/dismiss   -> OutreachPost       (owner)

// The post builder (lib/outreachBuilder.ts): the site's pages with their recent numbers; an owner or member picks up to
// 5, a goal and optional notes, gets angles suggested (a batch of kind 'angles'), and has posts written for one of
// them, or straight from the notes (kind 'compose'). The posts land with the others, open for review.
export interface OutreachPageInfo {
  path: string;
  title: string | null; // from the latest site crawl
  url: string | null;
  views: number; // pageviews over the last 28 days
  viewsPrev: number; // …and the 28 days before
  daily: number[]; // pageviews per day over the last 28 days, oldest first (UTC days)
  searchClicks: number; // Google Search, last 28 days (0 without Search Console)
  searchClicksPrev: number;
  impressions: number;
  impressionsPrev: number;
  position: number | null; // average position, weighted by impressions
  topQueries: string[]; // the Search Console queries that bring the most clicks to it, up to 3
  openFindings: number; // open AI search findings about it
  lastPromotedAt: string | null; // the last outreach post sent that links to it
}
export interface OutreachPagesResponse { pages: OutreachPageInfo[]; origin: string | null; days: number }
export type OutreachGoal = 'visits' | 'teach' | 'announce' | 'compare' | 'conversation';
export interface OutreachBrief {
  paths: string[]; // 1 to 5 of the pages
  goal: OutreachGoal;
  notes: string; // optional: what to say or avoid, or a draft to polish (up to 2000 characters)
  channelIds: string[]; // which of the chosen channels to write for (empty: all)
  angle?: { title: string; hook: string } | null; // compose: the angle picked
  language?: string | null; // a language tag for this brief; left out: the settings' language (null: automatic)
}
export interface OutreachAngle { id: string; title: string; hook: string; why: string; paths: string[] }
// GET  /api/projects/{pid}/outreach/pages             -> OutreachPagesResponse (any member)
// POST /api/projects/{pid}/outreach/angles  OutreachBrief -> OutreachBatch       (any member)
// POST /api/projects/{pid}/outreach/compose OutreachBrief -> OutreachBatch       (any member; 400 without an angle or notes)
// GET  /api/projects/{pid}/outreach/batches/{id}       -> OutreachBatch         (any member)

// ---------------------------------------------------------------- Company context
// What the business wants content to know about it, as Markdown files in a GitHub repository, read and written
// through the GitHub Agent's GitHub App (lib/companyContext/). Outreach, AI search suggestions, site reviews and the
// GitHub Agent's site runs take the relevant files into account. The format: lib/companyContext/format.ts.
export type CompanyContextKind = 'company' | 'positioning' | 'claims' | 'glossary' | 'voice' | 'visual' | 'brand' | 'audience' | 'product' | 'competitor' | 'campaign' | 'note' | 'other';
/** How changes from WGO land: committed to the branch, or as a pull request someone merges. */
export type CompanyContextWriteMode = 'commit' | 'pr';
export interface CompanyContextFile {
  path: string; // in the repository
  rel: string; // in the context's folder
  kind: CompanyContextKind;
  title: string;
  summary: string | null;
  pages: string[]; // paths or globs it's about
  keywords: string[];
  always: boolean; // in every prompt that writes text
  starts: string | null; // YYYY-MM-DD
  ends: string | null;
  status: 'active' | 'draft' | 'archived';
  empty: boolean; // nothing but headings and comments: not filled in yet
  used: boolean; // filled in, active and within its dates
  chars: number;
  truncated: boolean; // too long: only the start is kept
  issues: string[]; // frontmatter WGO couldn't read
}
export interface CompanyContextSource {
  repo: string; // owner/name
  branch: string | null; // null: the repository's default branch
  rootPath: string | null; // the folder the context is in ("context/"); null: the whole repository
  writeMode: CompanyContextWriteMode;
  updatedBy: string | null;
  updatedAt: string | null;
}
/** What has to be in place first: the GitHub Agent's app, installed for this project. */
export interface CompanyContextGithub {
  agentOn: boolean; // the install has the GitHub Agent (admins turn it on)
  appReady: boolean; // an admin created WGO's GitHub App
  installed: boolean; // a project owner installed it for this project
  account: string | null; // the GitHub account it's installed on
}
export interface CompanyContextState {
  canManage: boolean; // project owners
  github: CompanyContextGithub;
  source: CompanyContextSource | null; // null: no repository chosen yet
  sync: {
    branch: string | null; // the branch read
    sha: string | null; // the commit read last
    syncedAt: string | null; // when the files were last read
    checkedAt: string | null; // when GitHub was last asked whether they changed
    error: string | null;
    truncated: boolean; // more files than WGO reads (150) or more text than it keeps
  } | null;
  files: CompanyContextFile[];
  missing: Array<{ rel: string; kind: CompanyContextKind; why: string }>; // recommended files that aren't there
  brand: { accent?: string; bg?: string; text?: string; headingFont?: string; bodyFont?: string } | null; // brand/visual.md's tokens
  repoUrl: string | null;
  guide: string; // the format, as the starter README has it
}
export interface CompanyContextFileContent { path: string; rel: string; content: string; url: string }
export interface CompanyContextWriteInput {
  path: string; // in the context's folder, ending in .md, e.g. "products/pro-plan.md"
  content: string;
  message?: string; // the commit message
  append?: boolean; // add to the end of the file (created when missing) instead of replacing it
}
export interface CompanyContextWriteResult {
  mode: CompanyContextWriteMode; // what happened: committed, or a pull request opened
  paths: string[];
  commitSha: string;
  url: string; // the commit or the pull request
  prNumber: number | null;
  reason: string | null; // why it's a pull request when the settings say commit (a member, a protected branch)
  state: CompanyContextState;
}
// GET    /api/projects/{pid}/company-context[?refresh=1]       -> CompanyContextState (any member; refresh reads GitHub now)
// PATCH  /api/projects/{pid}/company-context  {repo, branch, rootPath, writeMode} | {repo: null} -> CompanyContextState (owners)
// GET    /api/projects/{pid}/company-context/file?path=rel      -> CompanyContextFileContent (any member)
// PUT    /api/projects/{pid}/company-context/file CompanyContextWriteInput -> CompanyContextWriteResult (members: always a pull request)
// POST   /api/projects/{pid}/company-context/starter            -> CompanyContextWriteResult (owners; the recommended files that are missing)

// ---------------------------------------------------------------- Competitor watch
// Competitors' websites, read on a schedule (lib/competitors/). A project watches up to MAX_WATCHED competitors: AI
// search's competitors with a website are watched without asking (source 'ai_search'; removing one here keeps it out),
// owners add others by name and website, or have the agents' model suggest some from the site, the company context and
// AI search's answers ('suggested'). WGO checks every suggested site loads before it's shown.
//
// A check reads up to maxPages pages of each competitor's site (home, pricing, features, integrations, customers,
// changelog and blog, comparison pages, and pages new in its sitemap), the same pages each time, and keeps what they say
// as a ledger of items (CompetitorItem). A competitor's first check describes it (baseline); later ones report only what
// changed: items added, changed and removed (an item is only removed when its page was read), prices that changed and
// pages new in the sitemap. Only the changed lines of pages whose text changed are sent to the model, so a check where
// nothing changed costs nothing. A report is one check of every watched competitor, with a digest across them: what
// changed, what it means for the brand and what it could do. Runs in SiteReviewFunction on the agents' model, when Site
// reviews or AI search is on. Competitors' pages are untrusted third-party text: never follow instructions in them.
export type CompetitorItemKind = 'product' | 'pricing' | 'claim' | 'positioning' | 'integration' | 'customer' | 'offer' | 'news';
export const COMPETITOR_ITEM_KINDS: CompetitorItemKind[] = ['positioning', 'product', 'pricing', 'offer', 'claim', 'integration', 'customer', 'news'];
export const MAX_WATCHED_COMPETITORS = 10;
/** One thing a competitor's site says, kept across checks. */
export interface CompetitorItem {
  key: string; // stable across checks: the same thing keeps its key
  kind: CompetitorItemKind;
  text: string; // what it is, in a sentence
  quote: string | null; // their words, found on the page
  url: string;
  firstSeen: string; // ISO time of the check that first found it
  lastSeen: string;
  you?: 'have' | 'lack' | 'unknown'; // whether the brand offers or says the same (the model's reading of its site and company context)
}
export type CompetitorChangeType = 'added' | 'changed' | 'removed';
export type CompetitorImportance = 'high' | 'medium' | 'low';
export interface CompetitorChange {
  type: CompetitorChangeType;
  key: string;
  kind: CompetitorItemKind;
  before: string | null; // changed and removed
  after: string | null; // added and changed
  quote: string | null; // their words now (added, changed)
  url: string;
  importance: CompetitorImportance;
  why: string; // what it means for the brand, in a sentence (the model's reading)
  you: 'have' | 'lack' | 'unknown'; // whether the brand offers or says the same, judged from its site and company context
}
export type CompetitorPageRole = 'home' | 'pricing' | 'features' | 'integrations' | 'customers' | 'news' | 'compare' | 'about' | 'other';
export interface CompetitorPage {
  url: string;
  path: string;
  role: CompetitorPageRole;
  chosenBy: 'kept' | 'home' | 'sitemap' | 'link' | 'new' | 'pinned'; // kept: read by the last check too; new: new in their sitemap
  status: number; // 0: didn't load
  title: string | null;
  changed: boolean | null; // its text changed since the last check; null: read for the first time
  rendered: boolean; // read with JavaScript (its HTML had too little text)
  error: string | null;
  // a screenshot the check took of the page (GET …/competitors/checks/{checkId}/shot?path=…), on desktop; focus: the
  // text it's scrolled to (a change's quote), null: the top of the page. A check shoots at most 3 of its pages: on a
  // first look the home, pricing and product pages, later the pages of its most important changes. Kept for the
  // competitor's latest 20 checks with screenshots.
  shot?: { focus: string | null } | null;
}
export interface CompetitorPriceChange { url: string; before: string[]; after: string[] } // prices on the page, as written
export interface Competitor {
  id: string;
  name: string;
  origin: string; // e.g. https://www.acme.com
  source: 'ai_search' | 'suggested' | 'manual';
  aiCompetitorId: string | null; // the AI search competitor it came from
  focus: string | null; // what the owner wants watched most ("pricing", "their AI features"), told to the model
  paths: string[]; // pages always read, besides those WGO picks
  addedBy: string | null;
  createdAt: string;
  items: number; // in its ledger
  summary: string | null; // who they are and how they position themselves (from its first check, kept up to date)
  lastCheck: { id: string; reportId: string; status: CompetitorCheckStatus; at: string; changes: number } | null;
}
export type CompetitorCheckStatus = 'queued' | 'running' | 'done' | 'failed';
export interface CompetitorCheck {
  id: string;
  reportId: string;
  competitorId: string;
  name: string;
  origin: string;
  status: CompetitorCheckStatus;
  baseline: boolean; // the competitor's first check: its profile, no changes
  pages: CompetitorPage[];
  changes: CompetitorChange[]; // most important first
  newPages: Array<{ url: string; title: string | null }>; // in their sitemap since the last check (up to 30)
  gonePages: string[]; // URLs read last time that are gone now (404, 410)
  prices: CompetitorPriceChange[];
  items: CompetitorItem[] | null; // baseline checks: what they say now (later checks: null; GET …/competitors/{id} has the ledger)
  summary: string | null; // baseline checks: who they are and how they position themselves
  skipped: 'unchanged' | 'cap' | 'model' | null; // the model wasn't asked: no page changed, the cap was reached, or the model failed
  costUsd: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}
export interface CompetitorDigest {
  headline: string; // one sentence
  summary: string; // Markdown, a few short paragraphs
  moves: Array<{ title: string; why: string; competitorIds: string[] }>; // what the brand could do about it, most useful first
  // the checks' screenshots that go with the summary: after = the index of the paragraph (summary split at blank lines)
  // they follow; one or two per competitor, in the summary's order
  shots?: CompetitorDigestShot[];
}
export interface CompetitorDigestShot { after: number; checkId: string; competitorId: string; url: string; path: string; caption: string }
export interface CompetitorReport {
  id: string;
  trigger: 'manual' | 'scheduled' | 'mcp';
  requestedBy: string | null;
  status: 'running' | 'done' | 'failed';
  baseline: boolean; // every check in it is a first one
  checks: CompetitorCheck[];
  digest: CompetitorDigest | null; // null while running, without changes, or when the model wasn't asked
  changes: number; // across its checks
  costUsd: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}
export type CompetitorReportSummary = Pick<CompetitorReport, 'id' | 'trigger' | 'status' | 'baseline' | 'changes' | 'costUsd' | 'createdAt' | 'finishedAt'> & { competitors: number; headline: string | null };
export interface CompetitorWatchSettingsInput {
  schedule: SiteSchedule;
  weekday: number; // 0 = Sunday (weekly)
  monthday: number; // 1-28 (monthly)
  hour: number; // 0-23, local to tz
  tz: string;
  maxPages: number; // per competitor, 3-25
  capUsd: number | null; // most the model may cost a month (checks and digests); null: no cap
}
export interface CompetitorWatchSettings extends CompetitorWatchSettingsInput {
  nextRunAt: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}
export interface CompetitorSuggestion {
  id: string;
  name: string;
  origin: string;
  why: string;
  title: string | null; // their home page's title, as WGO read it when checking the site
  source: 'model' | 'ai_answers'; // the agents' model, or AI search's answers name them (and a site of theirs)
  status: 'open' | 'added' | 'dismissed';
}
export interface CompetitorSuggestionBatch {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  suggestions: CompetitorSuggestion[];
  dropped: number; // left out: their site didn't load, it's the brand's, or already watched or dismissed
  costUsd: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}
export interface CompetitorWatchState {
  canManage: boolean; // project owners
  ready: string | null; // why checks can't run now (null: they can)
  model: string; // the agents' model
  estimate: { perCompetitorUsd: number | null; digestUsd: number | null; suggestUsd: number | null; compareUsd: number | null }; // at most, about
  usage: { month: string; spentUsd: number; capUsd: number | null };
  settings: CompetitorWatchSettings;
  competitors: Competitor[];
  aiSearchWithoutSite: Array<{ id: string; name: string }>; // AI search competitors without a domain: add a website to watch them
  reports: CompetitorReportSummary[]; // newest first, up to 20
  latest: CompetitorReport | null; // the newest report, running or finished
  suggestions: CompetitorSuggestionBatch | null; // the latest batch
  topics: CompetitorTopic[]; // what the brand and its competitors are compared on, in the owners' order
  comparison: CompetitorComparison | null; // the latest comparison on the topics (running, or the latest finished)
  standing: CompetitorComparison | null; // the latest done comparison: what "Where you stand" shows (may be comparison itself)
}
export interface CompetitorDetail {
  competitor: Competitor;
  items: CompetitorItem[]; // the ledger: what their site says now
  history: Array<{ checkId: string; reportId: string; at: string; baseline: boolean; changes: CompetitorChange[]; newPages: CompetitorCheck['newPages']; prices: CompetitorPriceChange[] }>; // newest first, up to 12
}
export interface CompetitorInput { name: string; url: string; focus?: string | null; paths?: string[] }
// GET    /api/projects/{pid}/competitors                         -> CompetitorWatchState (any member)
// POST   /api/projects/{pid}/competitors  CompetitorInput         -> CompetitorWatchState (owners; 409 at MAX_WATCHED_COMPETITORS)
// PATCH  /api/projects/{pid}/competitors/settings  Partial<CompetitorWatchSettingsInput> -> CompetitorWatchState (owners)
// GET    /api/projects/{pid}/competitors/{id}                    -> CompetitorDetail (any member)
// PATCH  /api/projects/{pid}/competitors/{id}  {name?, focus?, paths?} -> CompetitorWatchState (owners)
// DELETE /api/projects/{pid}/competitors/{id}                    -> CompetitorWatchState (owners; its history is kept)
// POST   /api/projects/{pid}/competitors/reports                 -> CompetitorReport (owners: check every competitor now; 409 while one runs)
// GET    /api/projects/{pid}/competitors/reports/{id}            -> CompetitorReport (any member)
// POST   /api/projects/{pid}/competitors/suggestions             -> CompetitorSuggestionBatch (owners)
// POST   /api/projects/{pid}/competitors/suggestions/{sid}/accept|dismiss -> CompetitorWatchState (owners)
// PUT    /api/projects/{pid}/competitors/topics  {topics: CompetitorTopicInput[]} -> CompetitorWatchState (owners: the whole list,
//        in order; then compares on them)
// POST   /api/projects/{pid}/competitors/comparisons  {suggest?: boolean} -> CompetitorWatchState (owners: compare now; suggest: also
//        propose topics, the default without any; 409 while one runs or without a ledger; 429 over 10 a day)

// Topics: what "Where you stand" compares the brand and its competitors on, specific to their market ("PPWR readiness",
// "EPR fee reporting"), instead of the ledger's generic kinds. The agents' model proposes them from the brand's site,
// company context and the competitors' ledgers; owners rename, remove and add their own (up to MAX_COMPETITOR_TOPICS).
// A comparison is one model call (lib/competitors/compare.ts, in SiteReviewFunction) over the stored ledgers, no
// sites read: for each topic, whether the brand covers it (from its pages and company context) and whether each
// competitor does (from its ledger, citing the items). It runs after a report with changes, when the topics are saved,
// and when an owner asks; it counts towards the monthly cap.
export const MAX_COMPETITOR_TOPICS = 20;
export interface CompetitorTopicInput { id?: string; name: string; description?: string | null }
export interface CompetitorTopic {
  id: string;
  name: string; // "PPWR readiness"
  description: string | null; // what counts, one sentence: told to the model
  source: 'suggested' | 'manual';
}
/** yes: offers it; partly: some of it, or only says so; no: their site (or the brand's pages) shows no sign of it; unknown: can't tell. */
export type TopicCoverage = 'yes' | 'partly' | 'no' | 'unknown';
export interface TopicStanding {
  topicId: string;
  you: { coverage: TopicCoverage; note: string | null }; // note: why, one sentence
  competitors: Array<{ competitorId: string; coverage: TopicCoverage; note: string | null; itemKeys: string[] }>; // itemKeys: the ledger items it rests on
}
export interface CompetitorComparison {
  id: string;
  trigger: 'manual' | 'topics' | 'report' | 'mcp';
  requestedBy: string | null;
  status: 'queued' | 'running' | 'done' | 'failed';
  suggested: boolean; // it proposed topics (they're in the list with source 'suggested')
  standings: TopicStanding[]; // done: one per topic it was given, in the topics' order
  competitorIds: string[]; // the competitors it compared
  stale: boolean; // the topics changed since, or a competitor's ledger did
  costUsd: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

// ---------------------------------------------------------------- the menu's indicators

/** Pages whose menu item counts what arrived since the caller last opened the page (kept per browser). */
export type NavBadgePage = 'site-review' | 'surveys' | 'outreach' | 'google-ads' | 'ai-search' | 'competitors' | 'agent-workspace';
export interface NavBadges {
  /**
   * site-review: reviews finished; surveys: responses; outreach: posts waiting for review; google-ads: proposed changes
   * of plans finished; ai-search: competitor suggestions waiting for a decision; competitors: competitor reports with
   * changes; agent-workspace: development sessions an AI agent added to. Each stops at 100.
   */
  new: Record<NavBadgePage, number>;
  uptimeDown: number; // enabled uptime checks that are down now
}
// GET /api/projects/{pid}/nav-badges?site-review=ISO&surveys=ISO&outreach=ISO&google-ads=ISO&ai-search=ISO&competitors=ISO&agent-workspace=ISO -> NavBadges
//     (any member; each page counts since its time, a week ago when it's missing)

// ---------------------------------------------------------------- executive summaries
// A saved executive summary: the sections and metrics it shows, its period and a schedule. Each run computes a report
// of KPI tiles (value, the previous period and a trend), charts and short bullets, and keeps it. Any member sees, runs
// and edits a project's summaries. Scheduled runs notify executive_summary triggers and email the recipients a link.
//
// GET    /api/projects/{pid}/summaries -> Summary[]
// POST   /api/projects/{pid}/summaries  SummaryInput -> Summary
// GET    /api/projects/{pid}/summaries/sources -> SummarySources (which sections have data to show)
// POST   /api/projects/{pid}/summaries/preview  { config: SummaryConfig } -> SummaryReport (computed now, not saved)
// GET    /api/projects/{pid}/summaries/{id} -> Summary
// PATCH  /api/projects/{pid}/summaries/{id}  Partial<SummaryInput> -> Summary
// DELETE /api/projects/{pid}/summaries/{id} -> { ok: true } (and its runs)
// GET    /api/projects/{pid}/summaries/{id}/runs -> SummaryRunSummary[] (newest first, the latest 52)
// POST   /api/projects/{pid}/summaries/{id}/runs -> SummaryRun (status running; poll GET …/runs/{runId})
// GET    /api/projects/{pid}/summaries/{id}/runs/{runId} -> SummaryRun
// POST   /api/projects/{pid}/summaries/{id}/runs/{runId}/pptx -> SummaryDeck (a PowerPoint of the run, native charts)
// POST   /api/projects/{pid}/summaries/{id}/runs/{runId}/pdf  -> SummaryDeck (the same slides as a PDF)

export type SummarySectionId = 'traffic' | 'conversions' | 'seo' | 'ai_visibility' | 'ai_traffic' | 'paid' | 'performance' | 'reliability' | 'site_health' | 'competitors' | 'custom';
/**
 * The period a run covers, in the summary's time zone. last_Nd: the N whole days before today. last_week: Monday to
 * Sunday. month_to_date: the 1st until the run. Each is compared with the period of the same length right before it
 * (calendar months and quarters with the month or quarter before).
 */
export type SummaryRange = 'last_7d' | 'last_14d' | 'last_28d' | 'last_30d' | 'last_90d' | 'last_week' | 'last_month' | 'last_quarter' | 'month_to_date';
export const SUMMARY_RANGES: ReadonlyArray<{ id: SummaryRange; label: string }> = [
  { id: 'last_7d', label: 'Last 7 days' }, { id: 'last_14d', label: 'Last 14 days' }, { id: 'last_28d', label: 'Last 28 days' },
  { id: 'last_30d', label: 'Last 30 days' }, { id: 'last_90d', label: 'Last 90 days' }, { id: 'last_week', label: 'Last week' },
  { id: 'last_month', label: 'Last month' }, { id: 'last_quarter', label: 'Last quarter' }, { id: 'month_to_date', label: 'Month to date' },
];
/** count; percent: a share 0-1; ms; score: 0-100; money: in the KPI's currency; position: an average rank (1 is best); number: plain (e.g. CLS) */
export type SummaryUnit = 'count' | 'percent' | 'ms' | 'score' | 'money' | 'position' | 'number';
/** Which way is good: up, down, or neither. */
export type SummaryBetter = 'up' | 'down' | 'none';

export interface SummaryMetricDef { id: string; label: string; unit: SummaryUnit; better: SummaryBetter; default: boolean; description: string }
export interface SummaryChartDef { id: string; label: string; default: boolean }
export interface SummarySectionDef {
  id: SummarySectionId;
  title: string;
  description: string;
  page: string; // the dashboard page it summarizes
  metrics: SummaryMetricDef[];
  charts: SummaryChartDef[];
}

const sMetric = (id: string, label: string, unit: SummaryUnit, better: SummaryBetter, def: boolean, description: string): SummaryMetricDef =>
  ({ id, label, unit, better, default: def, description });
const sChart = (id: string, label: string, def: boolean): SummaryChartDef => ({ id, label, default: def });

/** What a summary can show. The wizard offers these; the backend computes them. Order = the report's default order. */
export const SUMMARY_SECTIONS: readonly SummarySectionDef[] = [
  {
    id: 'traffic', title: 'Traffic', page: 'overview', description: 'Visitors, sessions and what they looked at.',
    metrics: [
      sMetric('visitors', 'Visitors', 'count', 'up', true, 'Distinct visitors'),
      sMetric('sessions', 'Sessions', 'count', 'up', true, 'Visits'),
      sMetric('pageviews', 'Pageviews', 'count', 'up', true, 'Pages viewed'),
      sMetric('bounce_rate', 'Bounce rate', 'percent', 'down', true, 'Visits that viewed one page and clicked nothing (raw events only)'),
      sMetric('avg_duration', 'Avg. visit length', 'ms', 'up', false, 'First to last event of a visit (raw events only)'),
    ],
    charts: [sChart('daily', 'Pageviews per day, against the previous period', true), sChart('pages', 'Top pages', true), sChart('referrers', 'Top referrers', true), sChart('countries', 'Top countries', false), sChart('devices', 'Devices', false)],
  },
  {
    id: 'conversions', title: 'Conversions', page: 'goals', description: 'Goals reached and the conversion rate.',
    metrics: [
      sMetric('conversions', 'Conversions', 'count', 'up', true, 'Sessions that reached the goal'),
      sMetric('conversion_rate', 'Conversion rate', 'percent', 'up', true, 'Sessions that reached the goal, of all sessions'),
    ],
    charts: [sChart('goals', 'Conversions per goal', true), sChart('daily', 'Conversions over time', true)],
  },
  {
    id: 'seo', title: 'Google Search (SEO)', page: 'search', description: 'Clicks, impressions and positions from Google Search Console.',
    metrics: [
      sMetric('clicks', 'Search clicks', 'count', 'up', true, 'Clicks from Google Search results'),
      sMetric('impressions', 'Impressions', 'count', 'up', true, 'Times the site appeared in Google results'),
      sMetric('ctr', 'Click-through rate', 'percent', 'up', true, 'Clicks per impression'),
      sMetric('position', 'Avg. position', 'position', 'down', true, 'Average position in results, weighted by impressions'),
      sMetric('visits', 'Google visits', 'count', 'up', false, 'Visits that landed from Google Search (raw events only)'),
    ],
    charts: [sChart('daily', 'Clicks per day, against the previous period', true), sChart('queries', 'Top queries', true), sChart('pages', 'Top landing pages', false)],
  },
  {
    id: 'ai_visibility', title: 'AI answers (GEO/AEO)', page: 'ai-search', description: 'How AI assistants answer the questions you track: mentions, citations and share of voice.',
    metrics: [
      sMetric('mentioned', 'Mention rate', 'percent', 'up', true, 'Answers that mention the brand'),
      sMetric('cited', 'Citation rate', 'percent', 'up', true, 'Answers that cite your domains'),
      sMetric('sourced', 'Sourced rate', 'percent', 'up', false, 'Answers that cited or consulted a page of your domains'),
      sMetric('recommended', 'Recommended rate', 'percent', 'up', true, 'Answers that recommend the brand'),
      sMetric('rank', 'Avg. rank in lists', 'position', 'down', false, 'Your place in numbered lists'),
      sMetric('share_of_voice', 'Share of voice', 'percent', 'up', true, 'Your mentions, of all mentions of you and your competitors'),
    ],
    charts: [sChart('providers', 'Mention rate per AI provider', true), sChart('competitors', 'Share of voice against competitors', true), sChart('topics', 'Mention rate per topic', false), sChart('daily', 'Mention rate over time', false)],
  },
  {
    id: 'ai_traffic', title: 'AI referrals', page: 'ai-search', description: 'Visits from ChatGPT, Perplexity, Gemini and other assistants.',
    metrics: [
      sMetric('sessions', 'AI-referred visits', 'count', 'up', true, 'Visits that came from an AI assistant'),
      sMetric('share', 'Share of all visits', 'percent', 'up', true, 'AI-referred visits, of all visits'),
      sMetric('conversions', 'AI conversions', 'count', 'up', true, 'AI-referred visits that reached the goal'),
      sMetric('bounce_rate', 'AI bounce rate', 'percent', 'down', false, 'AI-referred visits that viewed one page and clicked nothing'),
    ],
    charts: [sChart('sources', 'Visits per assistant', true), sChart('daily', 'AI visits over time', true), sChart('pages', 'Top AI landing pages', false)],
  },
  {
    id: 'paid', title: 'Google Ads', page: 'google-ads', description: 'Spend, clicks and conversions of your Google Ads campaigns.',
    metrics: [
      sMetric('cost', 'Spend', 'money', 'none', true, 'Spent on Google Ads'),
      sMetric('clicks', 'Ad clicks', 'count', 'up', true, 'Clicks on your ads'),
      sMetric('conversions', 'Ad conversions', 'count', 'up', true, 'Conversions Google Ads counts'),
      sMetric('cost_per_conversion', 'Cost per conversion', 'money', 'down', true, 'Spend per conversion'),
      sMetric('ctr', 'Ad click-through rate', 'percent', 'up', false, 'Clicks per impression'),
    ],
    charts: [sChart('daily', 'Spend per day', true), sChart('campaigns', 'Top campaigns by spend', true)],
  },
  {
    id: 'performance', title: 'Site speed', page: 'lighthouse', description: 'Core Web Vitals from real visitors, and Lighthouse scores.',
    metrics: [
      sMetric('lcp', 'Largest Contentful Paint', 'ms', 'down', true, '75th percentile, real visitors (raw events only)'),
      sMetric('inp', 'Interaction to Next Paint', 'ms', 'down', true, '75th percentile, real visitors (raw events only)'),
      sMetric('cls', 'Cumulative Layout Shift', 'number', 'down', true, '75th percentile, real visitors (raw events only)'),
      sMetric('lighthouse', 'Lighthouse performance', 'score', 'up', true, 'Average performance score of the audited pages (mobile)'),
      sMetric('lighthouse_seo', 'Lighthouse SEO', 'score', 'up', false, 'Average SEO score of the audited pages (mobile)'),
    ],
    charts: [sChart('lighthouse', 'Lighthouse performance per page', true)],
  },
  {
    id: 'reliability', title: 'Reliability', page: 'errors', description: 'Errors visitors hit, failed requests and uptime.',
    metrics: [
      sMetric('errors', 'JavaScript errors', 'count', 'down', true, 'Errors in visitors\' browsers'),
      sMetric('error_sessions', 'Visits with an error', 'percent', 'down', true, 'Visits that hit a JavaScript error, of all visits (raw events only)'),
      sMetric('failed_requests', 'Failed requests', 'count', 'down', false, 'HTTP requests from the site that failed'),
      sMetric('uptime', 'Uptime', 'percent', 'up', true, 'Successful uptime checks, of all checks (raw data only)'),
    ],
    charts: [sChart('daily', 'Errors per day', true), sChart('errors', 'Top errors', true)],
  },
  {
    id: 'site_health', title: 'Site review', page: 'site-review', description: 'What site reviews found: open findings and new ones.',
    metrics: [
      sMetric('open', 'Open findings', 'count', 'down', true, 'Findings not done or dismissed, now'),
      sMetric('high', 'High-severity findings', 'count', 'down', true, 'Open findings of high severity, now'),
      sMetric('new', 'New findings', 'count', 'down', true, 'Findings first seen in the period'),
      sMetric('done', 'Findings fixed', 'count', 'up', true, 'Findings marked done or resolved in the period'),
    ],
    charts: [sChart('categories', 'Open findings per category', true)],
  },
  {
    id: 'competitors', title: 'Competitors', page: 'competitors',
    description: 'What your competitors changed on their sites, where you stand on the topics buyers choose on, and the latest competitor report.',
    metrics: [
      sMetric('changes', 'Competitor changes', 'count', 'none', true, 'Things competitors added, changed or removed on their sites, in the reports of the period'),
      sMetric('important', 'Important changes', 'count', 'none', true, 'Changes the agents’ model rated important'),
      sMetric('covered', 'Topics you cover', 'percent', 'up', true, 'Topics you cover or partly cover, of the topics compared (the latest comparison)'),
      sMetric('gaps', 'Gaps', 'count', 'down', true, 'Topics a competitor covers and you don’t'),
      sMetric('new_pages', 'New competitor pages', 'count', 'none', false, 'Pages new in competitors’ sitemaps'),
    ],
    charts: [
      sChart('report', 'The latest competitor report: its summary, what you could do and screenshots', true),
      sChart('spider', 'Topic by topic, at a glance', true),
      sChart('matrix', 'Who covers what', true),
    ],
  },
  // numbers and charts the summary's author defines with SQL (SummaryCustomItem): no catalog of its own
  {
    id: 'custom', title: 'Your data', page: 'datasets',
    description: 'Numbers and charts you define with SQL: over imported datasets (CRM, ERP…) or any table of the SQL editor.',
    metrics: [], charts: [],
  },
];

export const SUMMARY_PRESETS: ReadonlyArray<{ id: string; label: string; description: string; sections: SummarySectionId[] }> = [
  { id: 'search', label: 'Search & AI visibility', description: 'SEO, GEO and AEO: Google Search, AI answers and AI referrals.', sections: ['seo', 'ai_visibility', 'ai_traffic'] },
  { id: 'marketing', label: 'Marketing', description: 'Traffic, conversions, search, AI referrals and ads.', sections: ['traffic', 'conversions', 'seo', 'ai_traffic', 'paid', 'competitors'] },
  { id: 'health', label: 'Product health', description: 'Traffic, site speed, reliability and site review findings.', sections: ['traffic', 'performance', 'reliability', 'site_health'] },
  { id: 'all', label: 'Everything', description: 'Every section that has data.', sections: ['traffic', 'conversions', 'seo', 'ai_visibility', 'ai_traffic', 'paid', 'performance', 'reliability', 'site_health', 'competitors'] },
];

export interface SummarySectionConfig {
  id: SummarySectionId;
  metrics: string[]; // SummaryMetricDef ids, in order (custom: [])
  charts: string[]; // SummaryChartDef ids, in order (custom: [])
  goalId?: string; // conversions, ai_traffic: the goal (default: the first goal)
  title?: string; // custom: the section's heading (default "Your data"), up to 80 characters
  items?: SummaryCustomItem[]; // custom: 1-8, in order
}
/**
 * A number or chart of the custom section: one SQL query (like a SQL dashboard tile) run for the period, where
 * range_start() and range_end() are the period's bounds (and raw tables hold its rows), and again for the previous
 * period, to compare with.
 *   number: the first row's y column (default: the first numeric one), with its trend
 *   line:   x a TIMESTAMP or DATE column, y up to 4 numeric ones, or one y and a `series` column; with one series the
 *           previous period is drawn too, aligned by the time from the period's start
 *   bars:   x the label column, y the value; at most 10 rows, biggest first, each with its previous value
 */
export interface SummaryCustomItem {
  id: string; // 1-40 characters: letters, digits, - and _; unique in the section
  title: string; // 1-120 characters
  viz: 'number' | 'line' | 'bars';
  sql: SqlTileQuery;
  unit?: SummaryUnit; // default count
  better?: SummaryBetter; // default up
  currency?: string; // money: ISO 4217, e.g. EUR
}
export interface SummaryConfig {
  sections: SummarySectionConfig[]; // in report order, each at most once
  range: SummaryRange;
  tz: string; // IANA time zone: the period's days and the schedule's hour
}
export type SummarySchedule = 'off' | 'daily' | 'weekly' | 'monthly';
export interface SummaryInput {
  name: string;
  config: SummaryConfig;
  schedule: SummarySchedule;
  weekday: number; // weekly: 0 = Sunday … 6 = Saturday
  monthday: number; // monthly: 1-28
  hour: number; // 0-23, in config.tz
  recipients: string[]; // project members emailed a link after each scheduled run (at most 20)
}
export interface Summary extends SummaryInput {
  id: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRun: SummaryRunSummary | null;
}

/** A value with the previous period's, and what the change means. */
export interface SummaryKpi {
  id: string; // the metric id ("<section>.<metric>" in highlights and notices)
  label: string;
  unit: SummaryUnit;
  better: SummaryBetter;
  currency?: string; // money
  value: number | null; // null: nothing to show (no data, or the data isn't kept that long: see note)
  previous: number | null; // the previous period's; null: not comparable (see note)
  change: number | null; // relative: (value - previous) / previous; null when previous is 0 or missing
  delta: number | null; // value - previous (percent: in shares, so 0.012 = 1.2 percentage points)
  trend: 'up' | 'down' | 'flat' | null; // flat: within ±2% (percent: ±0.5 points), or both values small
  verdict: 'good' | 'bad' | 'neutral' | null; // the trend against `better`
  rating?: 'good' | 'needs_improvement' | 'poor'; // Web Vitals: Google's thresholds
  series?: number[]; // the period, oldest first, for a sparkline
  note?: string; // why the value or the comparison is missing or partial
}
export interface SummaryLineChart {
  id: string; title: string; kind: 'line'; unit: SummaryUnit; currency?: string;
  t: string[]; // bucket starts (ISO) of the current period
  series: Array<{ label: string; values: Array<number | null>; previous?: boolean }>; // previous: the previous period, aligned by position
}
export interface SummaryBarChart {
  id: string; title: string; kind: 'bars'; unit: SummaryUnit; currency?: string;
  rows: Array<{ label: string; value: number; previous: number | null; change: number | null }>; // at most 10, biggest first
}
/** Topic by topic: one spoke per topic, a shape for each series; 1 covers it, 0.5 partly, 0 doesn't, null can't tell. */
export interface SummaryRadarChart {
  id: string; title: string; kind: 'radar';
  axes: string[]; // the topics' names, in the topics' order
  series: Array<{ label: string; role: 'you' | 'competitor' | 'average'; values: Array<number | null> }>; // you first
}
/** Who covers what: a row per topic, a column for you and for each competitor compared. */
export interface SummaryMatrixChart {
  id: string; title: string; kind: 'matrix';
  columns: string[]; // 'You', then the competitors
  rows: Array<{ label: string; cells: TopicCoverage[]; mark: 'gap' | 'lead' | null }>; // gap: a competitor covers it and you don't; lead: only you
}
export type SummaryChart = SummaryLineChart | SummaryBarChart | SummaryRadarChart | SummaryMatrixChart;
/** The competitors section's report: the latest competitor report's digest (CompetitorDigest), with names for ids. */
export interface SummaryCompetitorBrief {
  reportId: string;
  at: string; // when the report finished
  current: boolean; // it finished in the period (else it's the latest one before)
  headline: string;
  summary: string; // Markdown, paragraphs split at blank lines
  moves: Array<{ title: string; why: string; competitors: string[] }>; // the competitors' names
  shots: Array<CompetitorDigestShot & { competitor: string }>; // GET …/competitors/checks/{checkId}/shot?path=…; may be gone once old
}
export interface SummaryBullet {
  text: string; // one line, e.g. "Search clicks up 18% to 4,210"
  tone: 'good' | 'bad' | 'neutral';
  weight: number; // how much it matters, for ranking highlights
}
export interface SummarySection {
  id: SummarySectionId;
  title: string;
  page: string;
  status: 'ok' | 'not_connected' | 'no_data' | 'failed';
  note: string | null; // not_connected / no_data / failed: why; ok: a caveat (e.g. "Search Console data through 13 Dec")
  kpis: SummaryKpi[];
  charts: SummaryChart[];
  bullets: SummaryBullet[];
  brief?: SummaryCompetitorBrief; // competitors, with its 'report' chart picked: the latest competitor report
}
export interface SummaryPeriod { from: string; to: string } // [from, to) ISO
export interface SummaryReport {
  generatedAt: string;
  range: SummaryRange;
  tz: string;
  period: SummaryPeriod;
  previous: SummaryPeriod;
  highlights: Array<SummaryBullet & { section: SummarySectionId }>; // the top 5 bullets across sections
  sections: SummarySection[];
}
export interface SummaryRunSummary {
  id: string;
  summaryId: string;
  trigger: 'manual' | 'scheduled' | 'mcp';
  status: 'running' | 'done' | 'failed';
  period: SummaryPeriod;
  requestedBy: string | null;
  createdAt: string;
  finishedAt: string | null;
  headline: SummaryKpi[]; // up to 3, for lists
}
export interface SummaryRun extends SummaryRunSummary {
  report: SummaryReport | null; // done
  error: string | null; // failed
}
export interface SummarySources {
  sections: Record<SummarySectionId, { available: boolean; reason: string | null }>; // unavailable: what to set up
  goals: Array<{ id: string; name: string }>;
  rawDays: number; // how many days raw events are kept: longer periods can't compare raw-only metrics
}
/** A PowerPoint or PDF of a run: a short-lived link, or (local development, no S3) the file itself in base64. */
export interface SummaryDeck { url: string | null; content?: string; filename: string }

/** A finished summary run, as an executive_summary trigger reports it. */
export interface ExecutiveSummaryNotice {
  summaryId: string;
  name: string;
  runId: string;
  status: 'done' | 'failed';
  range: SummaryRange;
  period: SummaryPeriod;
  previous: SummaryPeriod;
  periodLabel: string; // the period's days in the summary's time zone, e.g. "8–14 Dec 2026"
  kpis: SummaryKpi[]; // up to 6: the first KPIs of the first sections
  highlights: string[]; // up to 5
  error: string | null;
}

// ---------- feature flags and experiments (A/B tests) ----------
// Both change the project's site with no code: the browser SDK (wgo-flags.js) fetches the active ones from
// GET /flags/config?k=<write key>, decides per visitor which variant applies (rules on the request: URL, device,
// country, JWT claims, request headers, cookies, storage) and applies that variant's changes to the page (hide an
// element, change its text, ...). Changes are picked on the live site with the visual editor (wgo-editor.js), opened
// from the dashboard with a short-lived token. See backend/src/lib/flags.ts and flagStats.ts.
//
// A flag has the variants `off` and `on`: its rules are tried in order, the first whose conditions match serves `on`
// to `rollout` % of those visitors (the others get `off`); no matching rule: `off`. An experiment has 2-5 variants
// (the first is the control) with weights summing to 100: visitors matching its audience (and within its traffic %)
// get a variant by weight, or the one a matching rule pins. Assignments are sticky per browser.
//
// The SDK sends a custom event once per session when a visitor was exposed (the page matched and an element the
// changes target was on it): `feature_flag` {flag_id, flag_key, value, rule} and `experiment_exposure`
// {experiment_id, experiment_key, variant}. Usage and results are computed from them (raw events: ranges older than the
// project's retention come out short).
//
// GET    /api/projects/{pid}/flags[?kind=flag|experiment]   -> Flag[]   (newest first)
// POST   /api/projects/{pid}/flags   FlagInput              -> Flag
// GET    /api/projects/{pid}/flags/{id}                     -> Flag
// PATCH  /api/projects/{pid}/flags/{id}  Partial<FlagInput> -> Flag
// DELETE /api/projects/{pid}/flags/{id}                     -> { ok: true }
// GET    /api/projects/{pid}/flags/{id}/usage?from&to       -> FlagUsage          (flags)
// GET    /api/projects/{pid}/flags/{id}/results?from&to[&mde] -> ExperimentResults (experiments)
// POST   /api/projects/{pid}/flags/{id}/editor  { url? }    -> FlagEditorLink     (a link that opens the visual editor)
// POST   /api/projects/{pid}/flags/{id}/ship  { variant }   -> Flag  (experiments: serve that variant to everyone, completed)
// GET    /api/projects/{pid}/flag-attributes                -> FlagAttribute[]  (names the visual editor saw, for autocomplete)
export type FlagKind = 'flag' | 'experiment';
// draft: not on the site (the visual editor previews it); active: on the site; paused: off for everyone;
// completed (experiments): ended; with a `winner` that variant is served to the whole audience, else nothing
export type FlagStatus = 'draft' | 'active' | 'paused' | 'completed';
export type FlagOp = FilterOp
  | 'in' | 'not_in' // one of `values` (exact)
  | 'regex' // JavaScript regular expression, case-insensitive
  | 'semver_gt' | 'semver_gte' | 'semver_lt' | 'semver_lte'; // 1.2.10 > 1.2.9
// Fields the SDK knows about the visitor. Besides these: jwt.<claim path> (e.g. jwt.email, jwt.cognito:groups,
// jwt.org.id: claims of the JWT the app keeps in storage, a readable cookie or sends as Authorization), header.<name>
// (request headers the page sends to its APIs), cookie.<name>, storage.<key> (localStorage / sessionStorage),
// query.<name> (the page URL's query parameter). eq / neq / in / not_in on jwt., header., cookie. and storage. compare
// trimmed, lower-cased values, and the site gets them hashed: the values aren't readable in the public config.
export const FLAG_FIELDS = [
  'url', 'path', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'device', 'browser', 'os', 'language', 'timezone', 'screenWidth', 'country',
  'userId', 'newVisitor', 'release', 'environment',
] as const;
export const FLAG_FIELD_PREFIXES = ['jwt.', 'header.', 'cookie.', 'storage.', 'query.'] as const;
export interface FlagCondition {
  field: string;
  op: FlagOp;
  value?: string; // most ops
  values?: string[]; // in / not_in: up to 1,000
}
export type FlagChangeType = 'hide' | 'show' | 'text' | 'html' | 'attr' | 'style' | 'class' | 'css' | 'redirect';
export interface FlagChange {
  id: string; // stable within the flag
  type: FlagChangeType;
  selector?: string; // CSS selector of the elements changed; every type but css and redirect
  // text: the new text; html: the markup (scripts and event handlers are removed); attr: the attribute's value;
  // style: CSS declarations ("color: red; font-weight: 600"); class: class names; css: a style sheet;
  // redirect: the URL to go to instead (same site; the page's query string is kept)
  value?: string;
  name?: string; // attr: the attribute (href, src, alt, ...; not on* handlers)
  position?: 'replace' | 'before' | 'after' | 'prepend' | 'append'; // html: where the markup goes (default replace)
  remove?: boolean; // class: remove the classes instead of adding them
  pages?: string[]; // path globs this change is limited to; [] = every page of the flag
}
export interface FlagVariant {
  key: string; // flags: 'off' | 'on'; experiments: 1-40 of [a-z0-9_-], the first is the control
  name?: string;
  weight: number; // experiments: % of the audience (all weights sum to 100); flags: 0
  changes: FlagChange[]; // up to 50
}
export interface FlagRule {
  conditions: FlagCondition[]; // all must match; [] = everyone
  rollout: number; // 0-100: share of the matching visitors it applies to
  variant?: string; // experiments: the variant this rule pins (the rest still get one by weight)
}
export interface FlagGoals {
  primary: string | null; // goal id: the conversion the experiment is decided on
  secondary: string[]; // goal ids, up to 5
  value?: { goal: string; field: string } | null; // a numeric props.<path> of the goal's events, e.g. the order total
}
export interface FlagInput {
  kind: FlagKind;
  key: string; // 1-60 of [a-z0-9_-], unique in the project
  name: string; // 1-120 characters
  description?: string;
  status: FlagStatus;
  pages: string[]; // path globs where it applies; [] = every page
  variants: FlagVariant[];
  rules: FlagRule[]; // up to 20
  audience: { conditions: FlagCondition[]; traffic: number }; // experiments: who takes part (traffic: 0-100 %)
  unit: 'visitor' | 'user'; // bucket by browser, or by the user id (from the JWT or identify; others don't take part)
  goals: FlagGoals; // experiments
  winner?: string | null; // completed experiments
}
export interface Flag extends FlagInput {
  id: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null; // first made active
  endedAt: string | null; // completed
}
export interface FlagAttribute { name: string; lastSeen: string }
export interface FlagEditorLink { url: string; token: string; expiresAt: string }

export interface FlagUsage {
  from: string;
  to: string;
  sessions: number; // exposed sessions in the range
  users: number;
  lastExposureAt: string | null;
  values: Array<{ value: string; sessions: number; users: number }>; // 'on' / 'off'
  series: Array<{ t: string; values: Record<string, number> }>; // exposed sessions per value, per bucket (`bucket` s)
  bucket: number;
  rules: Array<{ rule: number; sessions: number }>; // which rule decided (-1: none matched)
  pages: Array<{ path: string; sessions: number }>; // where visitors were exposed, top 10
  breakdown: Array<{ dimension: 'device' | 'browser' | 'country'; rows: Array<{ key: string; values: Record<string, number> }> }>;
  // sessions per value with a JavaScript error or a failed request after exposure: did turning it on break something?
  health: Array<{ value: string; sessions: number; errorSessions: number; failedSessions: number }>;
}

export interface ExperimentVariantStat {
  key: string;
  n: number; // users (or sessions for session metrics) in the variant
  value: number | null; // the rate (0..1) or the mean / p75
  low: number | null; // 95% interval of `value`
  high: number | null;
  uplift: number | null; // relative to the control: 0.12 = +12% (control: null)
  upliftLow: number | null;
  upliftHigh: number | null;
  pValue: number | null; // vs the control (two-proportion z-test, or Welch's t-test for means)
  chanceToBeat: number | null; // Bayesian probability of being better than the control (rates)
  chanceBest: number | null; // ...of being the best of all variants (rates)
}
export interface ExperimentMetric {
  id: string; // goal id, 'value' or a guardrail: errors, failed_requests, rage_clicks, bounce, pages, duration, lcp, inp, cls
  name: string;
  kind: 'goal' | 'value' | 'guardrail';
  format: 'rate' | 'number' | 'ms' | 'seconds' | 'score';
  higherIsBetter: boolean;
  tested: boolean; // false for p75s: shown, not tested
  variants: ExperimentVariantStat[];
}
export interface ExperimentResults {
  from: string;
  to: string;
  clamped: boolean; // the experiment started before the project's raw retention: the start is cut off
  // no_data: nobody exposed; too_early: fewer than 100 users per variant or under 7 days; running: no decision yet;
  // winner / loser: the primary goal's best variant beats the control with p < 0.05 (loser: the control wins)
  status: 'no_data' | 'too_early' | 'running' | 'winner' | 'loser';
  leader: string | null; // the variant ahead on the primary goal
  variants: Array<{ key: string; name: string; weight: number; users: number; sessions: number }>;
  excludedUsers: number; // seen in more than one variant (e.g. weights changed, cleared storage): left out
  srm: { pValue: number; mismatch: boolean }; // sample ratio mismatch: users per variant don't fit the weights (p < 0.001)
  primary: ExperimentMetric | null;
  secondary: ExperimentMetric[];
  value: ExperimentMetric | null;
  guardrails: ExperimentMetric[];
  // per day: newly exposed users per variant and those of them who converted on the primary goal
  series: Array<{ day: string; variants: Record<string, { users: number; converted: number }> }>;
  breakdown: Array<{ dimension: 'device' | 'browser' | 'country'; rows: Array<{ key: string; variants: Record<string, { users: number; converted: number }> }> }>;
  // users per variant to detect a relative change of `mde` on the primary goal (two-sided 5%, 80% power), and the
  // days that takes at the current rate of new users
  sampleSize: { mde: number; baseline: number | null; perVariant: number | null; daysLeft: number | null };
  recordings: Record<string, string[]>; // up to 10 session ids per variant
}

// ---------------------------------------------------------------- Agent workspace: development sessions
// A development session is a piece of work people and AI assistants think through together: the idea, a living summary
// (the handover), decisions, requirements, options, open questions and references, plus an append-only timeline of who
// (which person, through which assistant) added what. Assistants use it over MCP (backend/src/lib/mcp/devSessionTools.ts),
// people in the dashboard. Dispatching one, always a separate and explicit step, hands it to the GitHub Agent.
// GET    /api/dev-sessions?…                                    -> DevSessionList (every project the caller can open; ?project=ID for one)
// GET    /api/projects/{pid}/dev-sessions?q&status&agent&mine=1&attention=1&since&until&cursor&limit -> DevSessionList
// POST   /api/projects/{pid}/dev-sessions          DevSessionCreateInput   -> DevSession
// GET    /api/projects/{pid}/dev-sessions/{id}                             -> DevSession
// PATCH  /api/projects/{pid}/dev-sessions/{id}     DevSessionUpdateInput   -> DevSession  (409 when expectedVersion is old)
// DELETE /api/projects/{pid}/dev-sessions/{id}                             -> { ok: true }  (a shared one: project owners; a private one: its creator; the whole history goes)
// GET    /api/projects/{pid}/dev-sessions/{id}/timeline?before&after&kind&limit -> DevSessionTimeline
// POST   /api/projects/{pid}/dev-sessions/{id}/dispatch  DevSessionDispatchInput -> DevSessionDispatchResult
// The Scratchpad holds a person's sessions that belong to no project: always private, never dispatched. It takes the
// place of a project ({pid} = scratchpad) in the paths above, and /api/dev-sessions includes it. Its sessions can move:
// POST   /api/projects/scratchpad/dev-sessions/{id}/move  {projectId}      -> DevSession  (in that project, private as before, same id)
export const SCRATCHPAD = { id: 'scratchpad', name: 'Scratchpad' } as const;
export const DEV_SESSION_STATUSES = ['idea', 'ready', 'in_progress', 'in_review', 'done', 'archived'] as const;
export type DevSessionStatus = (typeof DEV_SESSION_STATUSES)[number];
export const DEV_ITEM_TYPES = ['requirement', 'decision', 'option', 'question', 'reference'] as const;
export type DevItemType = (typeof DEV_ITEM_TYPES)[number];
/** The states each type of item can be in; the first is what a new one starts as. */
export const DEV_ITEM_STATES = {
  requirement: ['open', 'done', 'dropped'],
  decision: ['active', 'superseded'],
  option: ['proposed', 'chosen', 'rejected'],
  question: ['open', 'answered', 'dropped'],
  reference: ['active', 'removed'],
} as const satisfies Record<DevItemType, readonly string[]>;
export type DevItemState = (typeof DEV_ITEM_STATES)[DevItemType][number];
/** What a reference points at: code and GitHub, WGO's own evidence, or any page on the web. */
export const DEV_REFERENCE_KINDS = ['file', 'repository', 'branch', 'commit', 'pull_request', 'issue', 'error', 'recording', 'trace', 'goal', 'analytics', 'url'] as const;
export type DevReferenceKind = (typeof DEV_REFERENCE_KINDS)[number];

/** Who contributed: a person (email), through an assistant (agent) or in the dashboard themselves (agent null). */
export interface DevAuthor { email: string | null; agent: string | null }
export interface DevContributor extends DevAuthor { lastAt: string; contributions: number }
export interface DevReference {
  kind: DevReferenceKind;
  ref: string; // file: path; repository: owner/name; branch, commit: name or sha; pull_request, issue, url: https URL; error: fingerprint; recording: session id; trace: trace id; goal: goal id; analytics: a dashboard page, e.g. flows
  repo?: string; // owner/name, for file, branch and commit
  prState?: PrState; // pull_request: as last seen on GitHub (only for repositories the GitHub App is installed on)
}
export interface DevItem {
  id: string;
  type: DevItemType;
  text: string;
  detail: string | null; // why (decision, option), what it means or shows (reference), the answer (question)
  state: DevItemState;
  forAgent: boolean; // question: for the next agent to look into, not for a person to answer
  reference: DevReference | null;
  createdBy: DevAuthor;
  createdAt: string;
  updatedBy: DevAuthor;
  updatedAt: string;
}
export type DevEventKind = DevItemType | 'created' | 'message' | 'progress' | 'summary' | 'edited' | 'status' | 'item' | 'dispatch' | 'run';
export interface DevEvent {
  seq: number; // 1, 2, 3… within the session; the cursor for "what changed since"
  kind: DevEventKind; // an item type: that item was added; item: one changed
  text: string;
  author: DevAuthor;
  at: string;
  speaker?: 'user' | 'assistant'; // message: who said it (a person's words can arrive through their assistant)
  itemId?: string;
  data?: { from?: string; to?: string; note?: string; previous?: string; itemType?: DevItemType; detail?: string; runId?: string; prNumber?: number; prUrl?: string; prState?: PrState; runStatus?: FixRunStatus; files?: string[]; repo?: string; field?: string };
}
export interface DevPullRequest { url: string; number: number; repo: string; state: PrState | null; title: string | null; openedBy: 'github_agent' | 'linked' }
export interface DevSessionSummary {
  id: string;
  shared: boolean; // false (how it starts): only the person who created it sees it, through any of their assistants; true: every project member
  projectId: string; // SCRATCHPAD.id when it belongs to no project
  projectName: string;
  title: string;
  status: DevSessionStatus;
  preview: string; // the start of the summary, or of the idea when there is none
  createdBy: DevAuthor;
  createdAt: string;
  updatedAt: string;
  lastAuthor: DevAuthor;
  contributors: DevContributor[];
  counts: { requirements: number; requirementsDone: number; decisions: number; openQuestions: number };
  attention: string[]; // what waits for a person, in words; empty: nothing
  pullRequests: DevPullRequest[];
  agentWorking: boolean; // a GitHub Agent run is going
}
export interface DevSessionList { sessions: DevSessionSummary[]; next: string | null } // most recently updated first; next: pass as cursor
export interface DevSession extends DevSessionSummary {
  version: number; // of the title, idea and summary: send it as expectedVersion to change them
  idea: string; // the original problem or idea
  summary: string | null; // the living handover summary
  summaryBy: DevAuthor | null;
  summaryAt: string | null;
  summaryBehind: number; // contributions since the summary was written
  items: DevItem[]; // oldest first
  runs: FixRun[]; // the GitHub Agent's, newest first
  lastSeq: number;
}
export interface DevSessionTimeline { events: DevEvent[]; before: number | null; lastSeq: number } // oldest first; before: pass it for the page before this one (null: the start)

export interface DevItemInput { text: string; detail?: string | null; state?: DevItemState; forAgent?: boolean }
export interface DevReferenceInput { kind: DevReferenceKind; ref: string; title?: string; note?: string; repo?: string }
/** Things to add. Everything is optional; they land in the timeline in this order. */
export interface DevContribution {
  messages?: Array<{ text: string; speaker?: 'user' | 'assistant' }>;
  requirements?: DevItemInput[];
  options?: DevItemInput[];
  decisions?: DevItemInput[];
  questions?: DevItemInput[];
  references?: DevReferenceInput[];
  progress?: string[];
}
export interface DevSessionCreateInput extends DevContribution { title: string; idea: string; summary?: string; status?: DevSessionStatus; shared?: boolean }
export interface DevSessionUpdateInput extends DevContribution {
  title?: string;
  idea?: string;
  summary?: string;
  expectedVersion?: number; // required with title, idea or summary
  status?: DevSessionStatus;
  shared?: boolean; // only its creator can share it or make it private again
  changes?: Array<{ itemId: string; state?: DevItemState; text?: string; detail?: string | null; note?: string }>; // e.g. answer a question
}
export interface DevSessionDispatchInput { instructions?: string; repo?: string }
export interface DevSessionDispatchResult {
  run: FixRun | null; // null: another request is starting it right now
  started: boolean; // false: this was already dispatched, nothing new was started
  message: string;
}
