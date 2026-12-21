#!/usr/bin/env bash
# Deploy WGO: backend stack, then dashboard + SDK to the stack's S3/CloudFront.
#
# Configuration comes from environment variables, optionally loaded from ./deploy.env
# (see deploy.env.example). Everything except AWS credentials/region is optional:
#
#   STACK_NAME             CloudFormation stack name (default: wgo)
#   AWS_REGION             region for the stack (default: your AWS CLI default)
#   CUSTOM_DOMAIN          e.g. wgo.example.com: dashboard, SDK and ingest on your own domain
#   HOSTED_ZONE_ID         Route 53 zone of CUSTOM_DOMAIN (auto-detected); enables automatic certificate + DNS
#   CERTIFICATE_ARN        bring your own ACM certificate (us-east-1) when the DNS is not in Route 53
#   DNS_PROFILE            AWS profile of another account whose Route 53 zone holds CUSTOM_DOMAIN's parent domain: the deploy
#                          creates a zone for CUSTOM_DOMAIN in this account and delegates it there (NS records), so the
#                          certificate and DNS are automatic again
#   SIGN_IN_DOMAIN         e.g. auth.example.com: "Continue with Google" signs in there instead of *.amazoncognito.com, so
#                          Google's consent screen shows your domain. Zone, certificate and DNS work as for CUSTOM_DOMAIN
#   ALLOWED_EMAIL_DOMAINS  comma-separated, e.g. "example.com,*.example.org": only these can sign up / sign in
#   ALLOW_SELF_SIGNUP      true (default) | false
#   ADMIN_EMAILS           comma-separated: who sees the Costs page and manages budgets (default: the first project's owners)
#   UPDATE_CHECK           true (default) | false: the dashboard tells you when GitHub has a newer version
#   DELETION_PROTECTION    false (default) | true  (DSQL cluster)
#   MAX_RETENTION_DAYS     400 (default): the longest raw-data retention project owners can pick (default retention: 90 days)
#   WRITE_BUFFER_SECONDS   30 (default): how long incoming data is collected before it is written as one Parquet file
#   LOG_RETENTION_DAYS     30 (default): how long CloudWatch keeps the functions' logs (a CloudWatch retention value:
#                          1, 3, 5, 7, 14, 30, 60, 90, ...); 0 = leave the log groups' retention as it is
#   CLUSTER_METRICS_PROJECT_ID  optional project id that receives hourly Aurora DSQL storage/DPU metrics and a wgo.cluster event
#   WORKSPACES             false (default) | true: Workspaces mode, for running WGO for many teams (docs/workspaces.md; needs ADMIN_EMAILS)
#   EMAIL_FROM             optional SES-verified sender for invites and limit warnings, e.g. wgo@example.com
#   BILLING_URL            optional page for a workspace's plan and billing (Workspaces mode)
#   TERMS_URL              optional terms of service that creating a workspace requires agreeing to (Workspaces mode)
#
# MCP (on unless an admin turns it off), the GitHub Agent and the install's Slack app are set by admins in the dashboard, not here.
#   PARAMS                 extra raw `sam deploy --parameter-overrides`
#   BUILD_ANDROID          true = rebuild the Android widget APK (default: deploy the one committed in the repo)
#
#   ./scripts/deploy.sh                    full deploy
#   ./scripts/deploy.sh --frontend-only    only rebuild + upload dashboard and SDK (no SAM, ~30 s)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${DEPLOY_ENV:-$ROOT/deploy.env}"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

FRONTEND_ONLY=false
for arg in "$@"; do
  case "$arg" in
    --frontend-only) FRONTEND_ONLY=true ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

STACK_NAME="${STACK_NAME:-wgo}"
AWS_REGION="${AWS_REGION:-$(aws configure get region || true)}"
: "${AWS_REGION:?Set AWS_REGION}"
export AWS_REGION
CUSTOM_DOMAIN="${CUSTOM_DOMAIN:-}"
HOSTED_ZONE_ID="${HOSTED_ZONE_ID:-}"
CERTIFICATE_ARN="${CERTIFICATE_ARN:-}"
SIGN_IN_DOMAIN="${SIGN_IN_DOMAIN:-}"
ALLOWED_EMAIL_DOMAINS="${ALLOWED_EMAIL_DOMAINS:-}"
LOG_RETENTION_DAYS="${LOG_RETENTION_DAYS:-30}"

step() { printf '\n\033[1;35m▸ %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m✖ %s\033[0m\n' "$*" >&2; exit 1; }

# checked before anything is deployed: a typo would otherwise only fail after the stack update
case " 0 1 3 5 7 14 30 60 90 120 150 180 365 400 545 731 1096 1827 2192 2557 2922 3288 3653 " in
  *" $LOG_RETENTION_DAYS "*) ;;
  *) die "LOG_RETENTION_DAYS=$LOG_RETENTION_DAYS is not a CloudWatch retention: use 1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288 or 3653 (or 0 to leave it as it is)." ;;
esac

# Fail early, with the CLI's own reason, when there are no usable credentials (expired SSO session, no profile, ...).
# Otherwise the first AWS call below fails and its fallback misreads it (e.g. as a Lambda limit of 0).
if ! sts_err="$(aws sts get-caller-identity --output text 2>&1 >/dev/null)"; then
  sts_err="$(printf "%s" "$sts_err" | sed "/^[[:space:]]*$/d")"
  die "Not signed in to AWS${AWS_PROFILE:+ (profile $AWS_PROFILE)}: ${sts_err:-aws sts get-caller-identity failed}
  Sign in first, e.g. aws sso login${AWS_PROFILE:+ --profile $AWS_PROFILE}, or set AWS_PROFILE / AWS credentials, then deploy again."
fi

# The longest public Route 53 zone that is a suffix of the domain, e.g. example.com for wgo.example.com
# (in the account of profile $2, else the deploy's).
find_zone() {
  local domain="$1." best="" best_len=0 profile=()
  [ -n "${2:-}" ] && profile=(--profile "$2")
  while read -r name id private; do
    [ "$private" = "False" ] || continue
    case "$domain" in
      *."$name" | "$name")
        if [ "${#name}" -gt "$best_len" ]; then best="${id##*/}"; best_len="${#name}"; fi ;;
    esac
  done < <(aws "${profile[@]}" route53 list-hosted-zones --query 'HostedZones[].[Name,Id,Config.PrivateZone]' --output text 2>/dev/null || true)
  echo "$best"
}

# DNS_PROFILE: CUSTOM_DOMAIN's parent zone is in another account. Gives the domain its own zone in this account (once)
# and points the parent at it with NS records (every deploy, so a changed delegation is repaired). Prints the zone id.
delegate_zone() {
  local domain="$1" zone_param="${2:-HostedZoneId}" parent zone ns changes
  parent="$(find_zone "$domain" "$DNS_PROFILE")"
  [ -n "$parent" ] || die "No Route 53 zone for $domain in the account of DNS_PROFILE=$DNS_PROFILE either."
  # This account's public zones named $domain. Compare PrivateZone with `false`: in JMESPath `!Config.PrivateZone` is
  # (!Config).PrivateZone, which matches nothing, so every deploy used to create another zone and delegate to it.
  local zones used id count best=-1
  zones="$(aws route53 list-hosted-zones-by-name --dns-name "$domain." \
    --query "HostedZones[?Name=='$domain.' && Config.PrivateZone==\`false\`].[Id,ResourceRecordSetCount]" --output text 2>/dev/null || true)"
  # More than one (left by that bug): reuse the zone the stack already uses, else the one with the most records.
  used="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
    --query "Stacks[0].Parameters[?ParameterKey=='$zone_param'].ParameterValue | [0]" --output text 2>/dev/null || true)"
  zone=""
  while read -r id count; do
    [ -n "$id" ] || continue
    id="${id##*/}"
    if [ "$id" = "$used" ]; then zone="$id"; break; fi
    if [ "$count" -gt "$best" ]; then zone="$id"; best="$count"; fi
  done <<< "$zones"
  if [ "$(grep -c . <<< "$zones")" -gt 1 ]; then
    printf '\033[1;33m! %s has %s zones in this account; using %s. Delete the others (they only hold NS and SOA records):\n%s\033[0m\n' \
      "$domain" "$(grep -c . <<< "$zones")" "$zone" "$(awk -v keep="$zone" '{ sub(/.*\//, "", $1); if ($1 != keep) print "  aws route53 delete-hosted-zone --id " $1 }' <<< "$zones")" >&2
  fi
  if [ -z "$zone" ]; then
    # a CNAME at the name would be shadowed by (and conflicts with) the delegation
    if [ "$(aws --profile "$DNS_PROFILE" route53 list-resource-record-sets --hosted-zone-id "$parent" \
      --query "length(ResourceRecordSets[?Name=='$domain.' && Type=='CNAME'])" --output text)" != 0 ]; then
      die "$domain has a CNAME in zone $parent (DNS_PROFILE=$DNS_PROFILE). Remove it, then deploy again."
    fi
    step "DNS: zone $domain in this account, delegated from zone $parent (DNS_PROFILE=$DNS_PROFILE)" >&2
    zone="$(aws route53 create-hosted-zone --name "$domain" --caller-reference "wgo-$domain-$(date +%s)" \
      --hosted-zone-config "{\"Comment\":\"WGO $STACK_NAME, delegated from $DNS_PROFILE\"}" --query 'HostedZone.Id' --output text)"
  fi
  zone="${zone##*/}"
  ns="$(aws route53 get-hosted-zone --id "$zone" --query 'DelegationSet.NameServers' --output text)"
  changes="$(printf '{"Changes":[{"Action":"UPSERT","ResourceRecordSet":{"Name":"%s.","Type":"NS","TTL":300,"ResourceRecords":[%s]}}]}' \
    "$domain" "$(for n in $ns; do printf '{"Value":"%s."},' "${n%.}"; done | sed 's/,$//')")"
  aws --profile "$DNS_PROFILE" route53 wait resource-record-sets-changed --id "$(aws --profile "$DNS_PROFILE" route53 change-resource-record-sets \
    --hosted-zone-id "$parent" --change-batch "$changes" --query 'ChangeInfo.Id' --output text)" >&2
  echo "$zone"
}

if [ "$FRONTEND_ONLY" = false ]; then
  # New AWS accounts start with a Lambda concurrency limit of 10. The stack reserves some for its background functions
  # and Lambda keeps 10 unreserved, so it can't be created until the limit is raised (and ingest needs far more).
  reserved="$(awk '/ReservedConcurrentExecutions:/ { n += $2 } END { print n + 0 }' "$ROOT/backend/template.yaml")"
  limit="$(aws lambda get-account-settings --query 'AccountLimit.ConcurrentExecutions' --output text 2>&1)" \
    || die "Could not read this account's Lambda concurrency limit: $limit"
  if [ "${limit:-0}" -lt $((reserved + 10)) ] 2>/dev/null; then
    die "This account's Lambda limit is $limit concurrent executions; WGO reserves $reserved and Lambda keeps 10 unreserved. Ask for 1000 (usually granted within a day): aws service-quotas request-service-quota-increase --service-code lambda --quota-code L-B99A9384 --desired-value 1000${AWS_REGION:+ --region $AWS_REGION}"
  elif [ "${limit:-0}" -lt 1000 ] 2>/dev/null; then
    printf '\033[1;33m! This account allows only %s concurrent Lambda executions; busy sites can be throttled. Ask AWS for 1000 (Service Quotas, L-B99A9384).\033[0m\n' "$limit"
  fi

  if [ -n "$CUSTOM_DOMAIN" ]; then
    if [ -z "$HOSTED_ZONE_ID" ] && [ -n "${DNS_PROFILE:-}" ]; then HOSTED_ZONE_ID="$(delegate_zone "$CUSTOM_DOMAIN")"; fi
    [ -n "$HOSTED_ZONE_ID" ] || HOSTED_ZONE_ID="$(find_zone "$CUSTOM_DOMAIN")"
    if [ -z "$CERTIFICATE_ARN" ]; then
      [ -n "$HOSTED_ZONE_ID" ] || die "No Route 53 zone found for $CUSTOM_DOMAIN. If its parent domain's zone is in another AWS account, set DNS_PROFILE to a profile of that account and the deploy delegates it. Otherwise create an ACM certificate for it in us-east-1 and set CERTIFICATE_ARN; after deploying, point a CNAME at the CloudFrontDomain output."
      step "Certificate for $CUSTOM_DOMAIN (us-east-1, DNS-validated in zone $HOSTED_ZONE_ID; first run takes a few minutes)"
      aws cloudformation deploy \
        --region us-east-1 \
        --stack-name "$STACK_NAME-certificate" \
        --template-file "$ROOT/backend/certificate.yaml" \
        --parameter-overrides "DomainName=$CUSTOM_DOMAIN" "HostedZoneId=$HOSTED_ZONE_ID" \
        --no-fail-on-empty-changeset
      CERTIFICATE_ARN="$(aws cloudformation describe-stacks --region us-east-1 --stack-name "$STACK_NAME-certificate" \
        --query "Stacks[0].Outputs[?OutputKey=='CertificateArn'].OutputValue" --output text)"
    fi
  fi

  # SIGN_IN_DOMAIN: Cognito's own domain for "Continue with Google". Its parent domain must resolve, and Cognito wants
  # the certificate issued before it creates the domain (certificate.yaml waits for that).
  SIGN_IN_ZONE_ID="" SIGN_IN_CERTIFICATE_ARN=""
  if [ -n "$SIGN_IN_DOMAIN" ]; then
    [ -n "${GOOGLE_SIGNIN_CLIENT_ID:-}" ] || printf '\033[1;33m! SIGN_IN_DOMAIN is only used by Google sign-in, and GOOGLE_SIGNIN_CLIENT_ID is not set.\033[0m\n'
    ! command -v dig >/dev/null || [ -n "$(dig +short "${SIGN_IN_DOMAIN#*.}" A 2>/dev/null)" ] \
      || die "SIGN_IN_DOMAIN=$SIGN_IN_DOMAIN: its parent domain ${SIGN_IN_DOMAIN#*.} has no A record, and Cognito requires one."
    if [ -n "${DNS_PROFILE:-}" ]; then SIGN_IN_ZONE_ID="$(delegate_zone "$SIGN_IN_DOMAIN" SignInHostedZoneId)"; fi
    [ -n "$SIGN_IN_ZONE_ID" ] || SIGN_IN_ZONE_ID="$(find_zone "$SIGN_IN_DOMAIN")"
    [ -n "$SIGN_IN_ZONE_ID" ] || die "No Route 53 zone found for $SIGN_IN_DOMAIN. If its parent domain's zone is in another AWS account, set DNS_PROFILE."
    step "Certificate for $SIGN_IN_DOMAIN (us-east-1, DNS-validated in zone $SIGN_IN_ZONE_ID; first run takes a few minutes)"
    aws cloudformation deploy \
      --region us-east-1 \
      --stack-name "$STACK_NAME-sign-in-certificate" \
      --template-file "$ROOT/backend/certificate.yaml" \
      --parameter-overrides "DomainName=$SIGN_IN_DOMAIN" "HostedZoneId=$SIGN_IN_ZONE_ID" \
      --no-fail-on-empty-changeset
    SIGN_IN_CERTIFICATE_ARN="$(aws cloudformation describe-stacks --region us-east-1 --stack-name "$STACK_NAME-sign-in-certificate" \
      --query "Stacks[0].Outputs[?OutputKey=='CertificateArn'].OutputValue" --output text)"
  fi

  step "Backend: install, test, build"
  cd "$ROOT/backend"
  npm ci --no-audit --no-fund
  npm run typecheck
  npx vitest run --exclude 'test/integration.*'
  # SAM's esbuild builder looks for esbuild on PATH; use the project's own (a devDependency)
  PATH="$ROOT/backend/node_modules/.bin:$PATH" sam build --parallel --cached

  overrides=()
  [ -n "$CUSTOM_DOMAIN" ] && overrides+=("CustomDomain=$CUSTOM_DOMAIN" "CertificateArn=$CERTIFICATE_ARN")
  [ -n "$CUSTOM_DOMAIN" ] && [ -n "$HOSTED_ZONE_ID" ] && overrides+=("HostedZoneId=$HOSTED_ZONE_ID")
  [ -n "$ALLOWED_EMAIL_DOMAINS" ] && overrides+=("AllowedEmailDomains=${ALLOWED_EMAIL_DOMAINS// /}")
  [ -n "${ALLOW_SELF_SIGNUP:-}" ] && overrides+=("AllowSelfSignup=$ALLOW_SELF_SIGNUP")
  [ -n "${ADMIN_EMAILS:-}" ] && overrides+=("AdminEmails=${ADMIN_EMAILS// /}")
  [ -n "${DELETION_PROTECTION:-}" ] && overrides+=("DeletionProtection=$DELETION_PROTECTION")
  [ -n "${MAX_RETENTION_DAYS:-}" ] && overrides+=("MaxRetentionDays=$MAX_RETENTION_DAYS")
  [ -n "${WRITE_BUFFER_SECONDS:-}" ] && overrides+=("WriteBufferSeconds=$WRITE_BUFFER_SECONDS")
  [ -n "${CLUSTER_METRICS_PROJECT_ID:-}" ] && overrides+=("ClusterMetricsProjectId=$CLUSTER_METRICS_PROJECT_ID")
  [ -n "${WORKSPACES:-}" ] && overrides+=("Workspaces=$WORKSPACES")
  [ -n "${EMAIL_FROM:-}" ] && overrides+=("EmailFrom=$EMAIL_FROM")
  [ -n "${BILLING_URL:-}" ] && overrides+=("BillingUrl=$BILLING_URL")
  [ -n "${TERMS_URL:-}" ] && overrides+=("TermsUrl=$TERMS_URL")
  if [ -n "${GOOGLE_SIGNIN_CLIENT_ID:-}" ]; then
    [ -n "$CUSTOM_DOMAIN" ] || die "GOOGLE_SIGNIN_CLIENT_ID needs CUSTOM_DOMAIN: Google sends users back to the dashboard on it."
    aws secretsmanager describe-secret --region "$AWS_REGION" --secret-id "$STACK_NAME/google-sign-in" >/dev/null 2>&1 \
      || die "GOOGLE_SIGNIN_CLIENT_ID is set but the secret $STACK_NAME/google-sign-in is missing. Create it with the OAuth client's secret: aws secretsmanager create-secret --region $AWS_REGION --name $STACK_NAME/google-sign-in --secret-string '<client secret>'"
    overrides+=("GoogleSignInClientId=$GOOGLE_SIGNIN_CLIENT_ID")
  fi
  [ -n "$SIGN_IN_DOMAIN" ] && overrides+=("SignInDomain=$SIGN_IN_DOMAIN" "SignInCertificateArn=$SIGN_IN_CERTIFICATE_ARN" "SignInHostedZoneId=$SIGN_IN_ZONE_ID")
  # these moved to the dashboard; say so instead of ignoring them quietly
  for v in MCP_ENABLED FIX_AGENT FIX_AGENT_MODEL_ID SLACK_CLIENT_ID SLACK_CLIENT_SECRET; do
    [ -n "${!v:-}" ] && echo "  note: $v in deploy.env is no longer used. Admins set it in the dashboard (AI assistants, GitHub Agent and Triggers pages)." >&2
  done
  # shellcheck disable=SC2206
  [ -n "${PARAMS:-}" ] && overrides+=($PARAMS)

  step "Backend: deploy stack $STACK_NAME ($AWS_REGION)${CUSTOM_DOMAIN:+ on $CUSTOM_DOMAIN}"
  sam deploy \
    --stack-name "$STACK_NAME" \
    --region "$AWS_REGION" \
    --capabilities CAPABILITY_IAM \
    --resolve-s3 \
    --no-confirm-changeset \
    --no-fail-on-empty-changeset \
    ${overrides[@]+--parameter-overrides "${overrides[@]}"}

  # Lambda creates a function's log group on its first invocation, outside the stack and without a retention, so
  # logs are kept forever. (The template can't declare the groups: existing ones would clash with the name.) Give
  # every function's group LOG_RETENTION_DAYS, creating the ones not invoked yet; groups already set are skipped.
  if [ "$LOG_RETENTION_DAYS" != 0 ]; then
    step "Logs: keep the functions' logs for $LOG_RETENTION_DAYS days"
    groups="$(aws logs describe-log-groups --region "$AWS_REGION" --log-group-name-prefix "/aws/lambda/$STACK_NAME-" \
      --query 'logGroups[].[logGroupName,retentionInDays]' --output text 2>/dev/null || true)"
    set_count=0
    while read -r fn; do
      [ -n "$fn" ] || continue
      group="/aws/lambda/$fn"
      have="$(awk -v g="$group" '$1 == g { print $2 }' <<< "$groups")"
      [ "$have" = "$LOG_RETENTION_DAYS" ] && continue
      [ -n "$have" ] || aws logs create-log-group --region "$AWS_REGION" --log-group-name "$group" 2>/dev/null || true
      if aws logs put-retention-policy --region "$AWS_REGION" --log-group-name "$group" --retention-in-days "$LOG_RETENTION_DAYS"; then
        set_count=$((set_count + 1))
      else
        printf '\033[1;33m! Could not set the retention of %s; its logs are kept as before.\033[0m\n' "$group" >&2
      fi
    done < <(aws cloudformation list-stack-resources --stack-name "$STACK_NAME" --region "$AWS_REGION" \
      --query "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function'].PhysicalResourceId" --output text | tr '\t' '\n')
    echo "  $set_count log group(s) updated"
  fi
else
  step "Frontend only: using outputs of existing stack $STACK_NAME ($AWS_REGION)"
  aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" >/dev/null \
    || die "Stack $STACK_NAME not found — run a full deploy first."
fi

out() {
  aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
API_URL="$(out ApiUrl)"
INGEST_URL="$(out IngestUrl)"
# stacks deployed before the CloudFront ingest route have no IngestUrl output
if [ -z "$INGEST_URL" ] || [ "$INGEST_URL" = "None" ]; then INGEST_URL="$API_URL"; fi
WS_URL="$(out WsUrl)"
SDK_URL="$(out SdkUrl)"
DASHBOARD_URL="$(out DashboardUrl)"
CLOUDFRONT_DOMAIN="$(out CloudFrontDomain)"
BUCKET="$(out WebBucketName)"
DISTRIBUTION="$(out DistributionId)"
USER_POOL_ID="$(out UserPoolId)"
USER_POOL_CLIENT_ID="$(out UserPoolClientId)"
MCP_URL="$(out McpUrl)"
# "Continue with Google" on the sign-in page (GOOGLE_SIGNIN_CLIENT_ID): managed login's address for the redirect
GOOGLE_SIGNIN="$(out GoogleSignIn)"
[ "$GOOGLE_SIGNIN" = "true" ] || GOOGLE_SIGNIN=false
AUTH_DOMAIN="$(out SignInDomainUrl)"
[ -z "$AUTH_DOMAIN" ] || [ "$AUTH_DOMAIN" = "None" ] && AUTH_DOMAIN="$(out CognitoDomain)" # a stack from before SignInDomainUrl
[ "$AUTH_DOMAIN" = "None" ] && AUTH_DOMAIN=""
# the allowlist the stack actually runs with (also right for --frontend-only)
DEPLOYED_ALLOWLIST="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
  --query "Stacks[0].Parameters[?ParameterKey=='AllowedEmailDomains'].ParameterValue" --output text 2>/dev/null || true)"
[ "$DEPLOYED_ALLOWLIST" = "None" ] && DEPLOYED_ALLOWLIST=""
ALLOWLIST_JSON="$(printf '%s' "$DEPLOYED_ALLOWLIST" | tr ',' '\n' | sed '/^$/d; s/.*/"&"/' | paste -sd, -)"
# the sign-in page offers "Create account" only when self sign-up is on (the template default)
SELF_SIGNUP="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
  --query "Stacks[0].Parameters[?ParameterKey=='AllowSelfSignup'].ParameterValue" --output text 2>/dev/null || true)"
[ "$SELF_SIGNUP" = "false" ] || SELF_SIGNUP=true
# Workspaces mode and its billing page, as the stack runs them
stack_param() {
  local v
  v="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
    --query "Stacks[0].Parameters[?ParameterKey=='$1'].ParameterValue" --output text 2>/dev/null || true)"
  [ "$v" = "None" ] && v=""
  printf '%s' "$v"
}
WORKSPACES_ON="$(stack_param Workspaces)"
[ "$WORKSPACES_ON" = "true" ] || WORKSPACES_ON=false
DEPLOYED_BILLING_URL="$(stack_param BillingUrl)"
DEPLOYED_TERMS_URL="$(stack_param TermsUrl)"
# what is being deployed, so the dashboard can tell when main on GitHub has moved on (UPDATE_CHECK=false turns that off)
DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
DEPLOY_COMMIT="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)"
DEPLOY_COMMIT_DATE="$(git -C "$ROOT" log -1 --format=%cI 2>/dev/null || true)"
if [ "${UPDATE_CHECK:-true}" = false ]; then UPDATE_CHECK=false; else UPDATE_CHECK=true; fi

step "SDK: build"
cd "$ROOT/sdk"
npm ci --no-audit --no-fund
npm run build

# The APK in dashboard/public/downloads is committed: it pairs with any deployment, so rebuilding is opt-in
# (needs JDK 17 + the Android SDK, and see scripts/build-android.sh about the signing key).
if [ "${BUILD_ANDROID:-false}" = true ]; then
  step "Android widget app: build"
  "$ROOT/scripts/build-android.sh" || die "Android build failed (exit code 3 = no JDK 17 / Android SDK found)"
fi

step "Dashboard: build"
cd "$ROOT/dashboard"
npm ci --no-audit --no-fund
npm run build
# where MCP clients connect; whether MCP is on is an admin setting in the dashboard
MCP_CONFIG_URL=""
if [ -n "$MCP_URL" ] && [ "$MCP_URL" != "None" ]; then MCP_CONFIG_URL="$MCP_URL"; fi
cat > dist/config.json <<JSON
{
  "apiUrl": "$API_URL",
  "ingestUrl": "$INGEST_URL",
  "wsUrl": "$WS_URL",
  "sdkUrl": "$SDK_URL",
  "region": "$AWS_REGION",
  "userPoolId": "$USER_POOL_ID",
  "userPoolClientId": "$USER_POOL_CLIENT_ID",
  "allowedEmailDomains": [$ALLOWLIST_JSON],
  "selfSignup": $SELF_SIGNUP,
  "googleSignIn": $GOOGLE_SIGNIN,
  "authDomain": "$AUTH_DOMAIN",
  "deployedAt": "$DEPLOYED_AT",
  "commit": "$DEPLOY_COMMIT",
  "commitDate": "$DEPLOY_COMMIT_DATE",
  "updateCheck": $UPDATE_CHECK,
  "mcpUrl": "$MCP_CONFIG_URL",
  "workspaces": $WORKSPACES_ON,
  "billingUrl": "$DEPLOYED_BILLING_URL",
  "termsUrl": "$DEPLOYED_TERMS_URL"
}
JSON
# check before uploading anything, so a broken checkout can't leave a half-uploaded site
for f in wgo-kiosk.sh wgo-android.apk android.json; do
  [ -f "dist/downloads/$f" ] || die "dashboard/public/downloads/$f is missing from the build"
done

step "Upload to s3://$BUCKET"
# hashed assets are immutable; the shell, config and SDK must revalidate
aws s3 sync dist "s3://$BUCKET" --delete --exclude 'sdk/*' \
  --exclude index.html --exclude config.json --exclude pair.html --exclude 'downloads/*' \
  --cache-control 'public, max-age=31536000, immutable'
aws s3 cp dist/pair.html "s3://$BUCKET/pair.html" --cache-control 'no-cache' --content-type 'text/html'
# Raspberry Pi kiosk setup (curl … | sudo bash): served as text so browsers show it instead of downloading it
aws s3 cp dist/downloads/wgo-kiosk.sh "s3://$BUCKET/downloads/wgo-kiosk.sh" --cache-control 'no-cache' --content-type 'text/plain; charset=utf-8'
# the APK keeps a fixed name so links and QR codes stay valid; android.json describes the current build
aws s3 cp dist/downloads/wgo-android.apk "s3://$BUCKET/downloads/wgo-android.apk" \
  --cache-control 'no-cache' --content-type 'application/vnd.android.package-archive' \
  --content-disposition 'attachment; filename="wgo-android.apk"'
aws s3 cp dist/downloads/android.json "s3://$BUCKET/downloads/android.json" --cache-control 'no-cache' --content-type 'application/json'
aws s3 cp dist/index.html "s3://$BUCKET/index.html" --cache-control 'no-cache' --content-type 'text/html'
aws s3 cp dist/config.json "s3://$BUCKET/config.json" --cache-control 'no-cache' --content-type 'application/json'
aws s3 cp "$ROOT/sdk/dist/wgo.js" "s3://$BUCKET/sdk/v1/wgo.js" \
  --cache-control 'public, max-age=300' --content-type 'text/javascript'
# session recorder: wgo.js loads it from next to itself, only on pages that record
aws s3 cp "$ROOT/sdk/dist/wgo-replay.js" "s3://$BUCKET/sdk/v1/wgo-replay.js" \
  --cache-control 'public, max-age=300' --content-type 'text/javascript'
# surveys: wgo.js loads it from next to itself, only when the project has active surveys
aws s3 cp "$ROOT/sdk/dist/wgo-surveys.js" "s3://$BUCKET/sdk/v1/wgo-surveys.js" \
  --cache-control 'public, max-age=300' --content-type 'text/javascript'
# feature flags and experiments: wgo.js loads it when the project has active ones; the visual editor only with a token
aws s3 cp "$ROOT/sdk/dist/wgo-flags.js" "s3://$BUCKET/sdk/v1/wgo-flags.js" \
  --cache-control 'public, max-age=300' --content-type 'text/javascript'
aws s3 cp "$ROOT/sdk/dist/wgo-editor.js" "s3://$BUCKET/sdk/v1/wgo-editor.js" \
  --cache-control 'public, max-age=300' --content-type 'text/javascript'

aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION" \
  --paths /index.html /config.json /pair.html '/sdk/*' '/downloads/*' >/dev/null

cat <<EOF

$(printf '\033[1;32m✔ WGO deployed\033[0m')
  Dashboard  $DASHBOARD_URL
  Sign up    $DASHBOARD_URL/#/signup      (create your account here)
  API        $API_URL
  Live       $WS_URL
  SDK        $SDK_URL
  Ingest     $INGEST_URL      (SDK data-endpoint)
  OTLP       $INGEST_URL/v1/{traces,logs,metrics}   (header x-wgo-key)
EOF
if [ -n "$MCP_CONFIG_URL" ]; then
  echo "  MCP        $MCP_URL      (on; people approve each assistant, admins can turn it off on the AI assistants page)"
fi
if [ -n "$CUSTOM_DOMAIN" ] && [ -z "$HOSTED_ZONE_ID" ] && [ "$FRONTEND_ONLY" = false ]; then
  echo "  DNS        point a CNAME for $CUSTOM_DOMAIN at $CLOUDFRONT_DOMAIN"
fi
[ -n "$DEPLOYED_ALLOWLIST" ] && echo "  Sign-ups   only: $DEPLOYED_ALLOWLIST"
echo "  Admins     turn on the GitHub Agent (GitHub Agent page) and \"Add to Slack\""
echo "             for every project (Triggers page) in the dashboard."
exit 0
