# Workspaces mode

Workspaces mode is for running one WGO install for many separate teams, for example as a hosted service. It is
off by default. With it off, WGO works exactly as before: projects are shared person by person, and admins manage
the whole install.

When Workspaces mode is on:

- **Workspaces.** Every project belongs to a workspace. The people in a workspace see all of its projects and
  nothing outside it. A new account creates its own workspace or joins one it was invited to.
- **Roles.** A workspace has owners, admins and members.
  - Owners and admins act as owners of every project in the workspace.
  - Only owners manage roles, delete the workspace or open its billing page.
- **Platform admins.** `ADMIN_EMAILS` names the platform's admins. They see what AWS costs, run budgets, turn
  features on for the install and set each workspace's limits. In this mode, the owners of the oldest project are
  not admins automatically, so `ADMIN_EMAILS` is required.
- **Own AI keys.** Every AI feature runs on the workspace's own keys, never on the platform's account:
  - The GitHub Agent, site reviews, Google Ads plans and outreach posts use the workspace's Claude API key, with
    the Claude model the workspace picks.
  - AI search uses the workspace's Anthropic, OpenAI and Gemini keys, with the workspace's own monthly budgets.
  - Amazon Bedrock is not used, and the stack's functions get no Bedrock permissions.
  - So the install's switches for the GitHub Agent, site reviews and AI search are on by default here (a self-hosted
    install starts with them off). A platform admin can still turn one off for everyone on its page; the workspace's
    limits decide the rest.
- **AI assistants (MCP).** Each workspace has its own MCP switch, on by default; its owners and admins turn it off
  on the AI assistants page. Each person approves each assistant on WGO's consent page and picks the workspaces it
  may use. An assistant reaches a workspace's projects only while the install's switch and the workspace's switch
  are on and its plan includes `mcp`. Workspace owners and admins see who approved which assistant for the
  workspace, and can remove that access.
- **Limits.** A workspace can have limits: signals per month, projects, seats, the longest raw-data retention, and
  which features it may use. When its signals reach the limit, its projects stop collecting until the next month.
  WGO enforces the limits. Something outside WGO decides what they are (see [Billing](#billing)).

## Turning it on

Deploy with these overrides:

```sh
WORKSPACES=true ADMIN_EMAILS=ops@example.com EMAIL_FROM=wgo@example.com ./scripts/deploy.sh
```

| Template parameter | `deploy.sh` variable | |
|---|---|---|
| `Workspaces` | `WORKSPACES` | `true` turns the mode on |
| `AdminEmails` | `ADMIN_EMAILS` | The platform's admins. Required when the mode is on |
| `EmailFrom` | `EMAIL_FROM` | Optional. The SES sender for invites and limit warnings |
| `BillingUrl` | `BILLING_URL` | Optional. The page that "Plan and billing" opens for workspace owners |
| `TermsUrl` | `TERMS_URL` | Optional. Terms of service that creating a workspace requires agreeing to (see [Terms of service](#terms-of-service)) |

**Switching an existing install.** The schema migration runs again and moves each existing project into a
workspace:
- The workspace is the first one its oldest owner owns.
- If that owner owns none, a new workspace named "*localpart*'s workspace" is created.
- People who had a project shared with them directly keep that access. Their projects show under "Shared with you".

**Email.** The `EMAIL_FROM` address or its domain must be verified in Amazon SES, and the account must be out of
the SES sandbox. Without `EMAIL_FROM`, no email is sent: invites still work when the invited person signs in with
the invited address, and they see the invite on the welcome page.

## Limits

Each limit is a whole number, or `null` for no limit:

```json
{
  "monthlySignals": 1000000,
  "projects": 3,
  "seats": 5,
  "retentionDays": 30,
  "features": { "fixAgent": true, "siteReview": true, "aiSearch": true, "googleAds": false, "outreach": true, "recordings": true, "mcp": true }
}
```

- **`monthlySignals`.** Events, recordings, spans, log records and metric points per UTC month, counted from the
  hourly rollups. A job counts usage every 15 minutes, so the count is up to about an hour behind.
  - At 80% and at 100%, the workspace's owners get an email, and a `Workspace Usage` event is sent.
  - At 100%, every project in the workspace stops collecting (`pausedReason: "limit"`). Collection starts again
    next month, or as soon as the limit is raised.
- **`projects` and `seats`.** These are checked when someone creates a project or sends an invite. Seats count
  members and open invites.
- **`retentionDays`.** This caps the retention each project can pick. Lowering it shortens the projects that keep
  data longer.
- **`features`.** `false` turns a feature off for the workspace's projects. A missing feature is allowed. A feature
  must also be on for the install (the AI features are, unless a platform admin turned them off). `mcp` is AI assistants (MCP): without it, no assistant reaches the workspace's
  projects, whoever approved it.

A workspace has either its own limits or the **default limits**. Platform admins set the default limits on the
Workspaces page, or through `PUT /platform/defaults`. With no defaults, nothing is limited.

Platform admins see every workspace on the dashboard's Workspaces page, and can change its limits or pause and
resume its collection there.

## Platform API

Whatever runs around WGO, such as a billing service, uses the platform API. It lives on the same HTTP API as the
dashboard, under `/platform/`. It is authorized with **AWS IAM**, not Cognito:
- Requests must be SigV4-signed (service `execute-api`).
- The caller needs `execute-api:Invoke` on the `PlatformApiArn` stack output.
- The stack exports its URL as `${StackName}-PlatformApiUrl` and its ARN as `${StackName}-PlatformApiArn`.

| Method and path | Body | Returns |
|---|---|---|
| `GET /platform/workspaces` | | `PlatformWorkspace[]` |
| `GET /platform/workspaces/{id}` | | `PlatformWorkspace` |
| `PATCH /platform/workspaces/{id}` | `{limits?, billing?, pausedReason?}` | `PlatformWorkspace` |
| `GET /platform/defaults` | | Limits |
| `PUT /platform/defaults` | Limits | Limits |
| `GET /platform/handoff/{token}` | | `{workspaceId, workspaceName, email, role}` |

The types are in `backend/src/contract.ts`. In a `PATCH`:
- **`limits`** is merged into the workspace's current limits. `null` returns it to the default limits. New limits
  apply at once: a volume pause starts or ends, and retention is shortened where needed.
- **`billing`** is `{plan, status, manageable}`. WGO shows it to the workspace as it is. Use `status` for text such
  as "Payment failed: update your card".
- **`pausedReason`** is a short lower-case word, such as `billing`. It pauses collection for that reason. `null`
  resumes collection.

Every call is logged with the caller's IAM ARN.

## Events

WGO sends these events to the account's default EventBridge bus. Each has `source: "wgo"`, and the stack name in
`detail.stack`.

| `detail-type` | `detail` |
|---|---|
| `Workspace Created` | `{workspaceId, name, owner}` |
| `Workspace Deleted` | `{workspaceId, name, by}` |
| `Workspace Usage` | `{workspaceId, month, signals, limit, percent}`, sent at 80% and 100% |

Events are sent at most once, and a failed send is only logged. Use `GET /platform/workspaces` to catch up.

## Billing

WGO has no prices, plans or payment provider. A separate service decides what each workspace gets and sets it
through the platform API. A typical setup:

1. **The billing page.** Deploy WGO with `BillingUrl` set to your billing page. A workspace owner who clicks "Plan
   and billing" is sent to `BillingUrl?t=<token>`.
   - The token is signed by WGO and is good for 10 minutes. Your service resolves it with
     `GET /platform/handoff/{token}`, which returns the workspace and the owner.
   - Do not trust the token's contents without resolving it.
2. **Payments.** Your page starts a checkout with your payment provider.
3. **Applying the plan.** When the payment provider confirms a subscription, your service calls
   `PATCH /platform/workspaces/{id}` with the plan's limits and `billing: {plan: "Pro"}`.
4. **Changes later.** When a subscription ends or a payment fails, set the free limits again, or set a
   `billing.status` the owners should see.
5. **Deleted workspaces.** Listen for `Workspace Deleted` and cancel the workspace's subscription.
6. **The free plan.** Push your free plan's limits with `PUT /platform/defaults`, so new workspaces start on it.

## Terms of service

To have people agree to your terms when they create a workspace, deploy with `TermsUrl` set to the terms' address.
- **Creating a workspace.** The welcome page then has an "I agree to the terms of service" checkbox that links to it.
  `POST /api/workspaces` refuses to create a workspace without `acceptTerms: true`. This covers every way of signing
  up, including "Continue with Google", because a new account can't add projects until it has a workspace.
- **The record.** The workspace stores the URL and when its creator (`createdBy`) agreed. The platform API returns it
  as `terms: {url, acceptedAt}` on each workspace, or `null` when no terms were asked for.
- **Joining.** People who join a workspace through an invite are not asked: the workspace's creator agreed for it.
- **Changes.** Workspaces created before `TermsUrl` was set, or before the URL changed, keep their old record. WGO
  doesn't ask again. If your new terms need new agreement, collect it yourself, for example at checkout.
