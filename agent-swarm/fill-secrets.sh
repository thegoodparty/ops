#!/usr/bin/env bash
# Fills the DELEGATE_SWARM secret in the infrastructure account from your
# laptop. Values are read without echo and never printed.
#
#   AWS_PROFILE=gp-infrastructure ./fill-secrets.sh        the four services, and the swarm's own keys
#   AWS_PROFILE=gp-infrastructure ./fill-secrets.sh --sso  Google login (optional)
#   AWS_PROFILE=gp-infrastructure ./fill-secrets.sh --github-app  GitHub App webhooks (optional)
#
# Until there is an SSO profile for the infrastructure account, assume
# OrganizationAccountAccessRole from a management admin session. Add this to
# ~/.aws/config, then `aws sso login --profile gp-admin`:
#
#   [profile gp-infrastructure]
#   source_profile = gp-admin
#   role_arn = arn:aws:iam::394495727159:role/OrganizationAccountAccessRole
#   region = us-west-2
set -euo pipefail

SECRET_ID=DELEGATE_SWARM
ACCOUNT_ID=394495727159
REGION=us-west-2

# Only keys set in this run are written, never ones that happen to be in
# your shell's environment.
WRITE_KEYS=()
bold() { printf '\n\033[1m%s\033[0m\n' "$1"; }
ask() {
  local var=$1 prefix=$2 value
  while true; do
    printf '%s (paste, Enter to keep current): ' "$var"
    IFS= read -rs value
    echo
    if [[ -z "$value" ]]; then echo "  keeping current value"; return; fi
    if [[ -n "$prefix" && "$value" != $prefix* ]]; then
      echo "  that doesn't start with '$prefix', try again"; continue
    fi
    export "$var=$value"; WRITE_KEYS+=("$var"); echo "  ok (${#value} chars)"; return
  done
}

MODE=services
case "${1:-}" in
  "") ;;
  --sso) MODE=sso ;;
  --github-app) MODE=github-app ;;
  *) echo "usage: $0 [--sso|--github-app]"; exit 1 ;;
esac

account="$(aws sts get-caller-identity --query Account --output text)" \
  || { echo "No AWS session. Run: aws sso login --profile gp-admin"; exit 1; }
if [[ "$account" != "$ACCOUNT_ID" ]]; then
  echo "This session is in account $account, not the infrastructure account $ACCOUNT_ID."
  echo "Set AWS_PROFILE to a profile for $ACCOUNT_ID (see the top of this script)."
  exit 1
fi

if [[ $MODE == sso ]]; then

bold "Google SSO (oauth2-proxy)"
cat <<'EOF'
  https://console.cloud.google.com/apis/credentials  (a project in the goodparty.org org)
  a. OAuth consent screen: User type Internal, so only goodparty.org accounts can sign in.
  b. Create credentials -> OAuth client ID -> Web application, name "delegate-swarm".
     Authorized JavaScript origins: https://delegate-swarm.infra.goodparty.org
     Authorized redirect URIs:      https://delegate-swarm.infra.goodparty.org/oauth2/callback
  c. Copy the client ID and the client secret.
  A new cookie secret is generated for you (this signs everyone out once).
EOF
ask OAUTH2_PROXY_CLIENT_ID ""
ask OAUTH2_PROXY_CLIENT_SECRET ""
OAUTH2_PROXY_COOKIE_SECRET="$(openssl rand -base64 32 | tr -- '+/' '-_')"
export OAUTH2_PROXY_COOKIE_SECRET
WRITE_KEYS+=(OAUTH2_PROXY_COOKIE_SECRET)
echo "  cookie secret generated"

elif [[ $MODE == github-app ]]; then

bold "GitHub App (inbound @-mentions and reactions)"
cat <<'EOF'
  Create the App at https://github.com/organizations/thegoodparty/settings/apps/new
  a. Webhook: Active, URL https://delegate-swarm.infra.goodparty.org/api/github/webhook,
     secret = GITHUB_WEBHOOK_SECRET (see below).
  b. Permissions: Issues and Pull requests Read and write (comments, reactions);
     Metadata Read-only. Subscribe to events: Issue comment, Pull request review,
     Pull request review comment, Issues, Pull request.
  c. After creating: note the App ID, then Generate a private key (.pem download).
     Install the App on all repositories in the org, then open the App's
     installation settings and copy the numeric installation id from the URL.
     Workers use that installation to mint tokens for git and gh.
  GITHUB_WEBHOOK_SECRET: leave blank to generate one when none exists yet. It is
  never printed, so read it from the secret and paste it into the App's webhook
  settings. GITHUB_BOT_ALIASES is set to delegate-gp-bot.
EOF
ask GITHUB_WEBHOOK_SECRET ""
if ! [[ " ${WRITE_KEYS[*]:-} " == *" GITHUB_WEBHOOK_SECRET "* ]]; then
  has_secret="$(aws secretsmanager get-secret-value --secret-id "$SECRET_ID" --region "$REGION" \
    --query SecretString --output text 2>/dev/null | jq -r 'has("GITHUB_WEBHOOK_SECRET")' 2>/dev/null || echo false)"
  if [[ "$has_secret" != true ]]; then
    GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 32)"
    export GITHUB_WEBHOOK_SECRET
    WRITE_KEYS+=(GITHUB_WEBHOOK_SECRET)
    echo "  webhook secret generated. After this run, read GITHUB_WEBHOOK_SECRET from"
    echo "  the secret and paste it into the App's webhook settings."
  fi
fi
ask GITHUB_APP_ID ""
while true; do
  printf 'GITHUB_APP_INSTALLATION_ID (numeric org installation id, Enter to keep current): '
  IFS= read -rs ghid
  echo
  if [[ -z "$ghid" ]]; then echo "  keeping current value"; break; fi
  if [[ ! "$ghid" =~ ^[1-9][0-9]{0,15}$ ]]; then
    echo "  must be a positive integer, try again"; continue
  fi
  export GITHUB_APP_INSTALLATION_ID="$ghid"
  WRITE_KEYS+=(GITHUB_APP_INSTALLATION_ID)
  echo "  ok (${#ghid} digits)"; break
done
while true; do
  printf 'Path to the App private key .pem (Enter to keep current): '
  IFS= read -r pem_path
  if [[ -z "$pem_path" ]]; then echo "  keeping current value"; break; fi
  pem_path="${pem_path/#\~/$HOME}"
  if [[ ! -r "$pem_path" ]] || ! grep -q -- '-----BEGIN' "$pem_path"; then
    echo "  not a readable PEM file, try again"; continue
  fi
  # One-line base64: a multi-line PEM does not survive .env. The API accepts either.
  GITHUB_APP_PRIVATE_KEY="$(base64 < "$pem_path" | tr -d '\n')"
  export GITHUB_APP_PRIVATE_KEY; WRITE_KEYS+=(GITHUB_APP_PRIVATE_KEY)
  echo "  ok (${#GITHUB_APP_PRIVATE_KEY} chars base64)"; break
done
echo "  GITHUB_BOT_NAME is the App's slug, the name people @-mention."
ask GITHUB_BOT_NAME ""
GITHUB_BOT_ALIASES=delegate-gp-bot
export GITHUB_BOT_ALIASES
WRITE_KEYS+=(GITHUB_BOT_ALIASES)

else

bold "1/4  Delegate Slack app tokens"
cat <<'EOF'
  Neither step changes how the Delegate app behaves today. The switch to the
  swarm (manifest, Socket Mode, reinstall) comes later: README, "Bringing it
  up", step 7.
  a. https://api.slack.com/apps -> Delegate -> left nav Settings -> Basic
     Information -> App-Level Tokens -> Generate Token and Scopes. Name
     "delegate-swarm", Add Scope connections:write, Generate. Copy the xapp- token.
  b. Left nav Settings -> Install App. Copy the Bot User OAuth Token (xoxb-).
     Do not reinstall yet.
EOF
ask SLACK_APP_TOKEN xapp-
ask SLACK_BOT_TOKEN xoxb-

bold "2/4  Fireworks key (the agents' Fireworks US-only models)"
cat <<'EOF'
  https://app.fireworks.ai -> Settings -> API keys -> Create API key, name
  "delegate-swarm", copy the fw_ key. It is shown once.
  The swarm runs Fireworks US-only, on the DeepSeek V4.1 Flash 1214 release:
  the US Spot router is preferred, at half the Standard price, and the US
  Standard router is the fallback when Spot fails on a provider error (Spot is
  billed at $0.09375 in / $0.001875 cached / $0.375 out per 1M tokens; Standard
  at $0.1875 / $0.00375 / $0.75, the published 2026-12-18 US rows, 1.25x the
  base rate). This is the key that carries the swarm's model spend.
EOF
ask FIREWORKS_API_KEY fw_

bold "3/4  ClickUp personal API token (service seat)"
cat <<'EOF'
  Signed in to ClickUp as the Delegate service seat: avatar (top right) ->
  Settings -> Apps -> API Token -> Generate (or Regenerate). Copy the pk_ token.
EOF
ask CLICKUP_API_TOKEN pk_

bold "4/4  Grafana read-only service account"
cat <<'EOF'
  https://goodparty.grafana.net/org/serviceaccounts -> Add service account.
  Display name "delegate", role Viewer, Create. Then Add service account token,
  name "delegate-swarm", Expiration No expiration, Generate token. Copy the glsa_ token.
EOF
ask GRAFANA_SERVICE_ACCOUNT_TOKEN glsa_

fi

TMP=$(mktemp); chmod 600 "$TMP"; trap 'rm -f "$TMP"' EXIT
# Pulumi creates the secret with no value; the first write creates it.
if ! current="$(aws secretsmanager get-secret-value --secret-id "$SECRET_ID" --region "$REGION" \
  --query SecretString --output text 2>"$TMP")"; then
  if grep -q ResourceNotFoundException "$TMP"; then
    current='{}'
  else
    cat "$TMP" >&2
    exit 1
  fi
fi

if [[ $MODE == services ]]; then
  if ! jq -e 'has("API_KEY")' <<<"$current" >/dev/null; then
    API_KEY="$(openssl rand -hex 32)"
    export API_KEY
    WRITE_KEYS+=(API_KEY)
    bold "API_KEY generated"
    echo "  The operator key for the API and the dashboard. Read it from the secret when you need it."
  fi
  # agent-swarm wants 32 bytes, base64 (docs-site guides/secrets-encryption.mdx).
  if ! jq -e 'has("SECRETS_ENCRYPTION_KEY")' <<<"$current" >/dev/null; then
    SECRETS_ENCRYPTION_KEY="$(openssl rand -base64 32)"
    export SECRETS_ENCRYPTION_KEY
    WRITE_KEYS+=(SECRETS_ENCRYPTION_KEY)
    bold "SECRETS_ENCRYPTION_KEY generated"
    cat <<'EOF'
  The swarm encrypts every secret it stores (MCP OAuth tokens, secret config)
  with this key, and it lives only in this secret. Losing or changing it loses
  every one of those secrets. This script never replaces it once it exists.
EOF
  fi
fi

if ((${#WRITE_KEYS[@]} == 0)); then
  echo "Nothing to write."
  exit 0
fi

bold "Writing to Secrets Manager ($SECRET_ID in $ACCOUNT_ID)"
jq 'reduce $ARGS.positional[] as $k (.; .[$k] = env[$k])' --args "${WRITE_KEYS[@]}" \
  <<<"$current" > "$TMP"
unset current
sso_count=$(jq '[has("OAUTH2_PROXY_CLIENT_ID", "OAUTH2_PROXY_CLIENT_SECRET", "OAUTH2_PROXY_COOKIE_SECRET") | select(.)] | length' "$TMP")
if [[ "$sso_count" != 0 && "$sso_count" != 3 ]]; then
  echo "Not writing: SSO needs all three of client id, client secret and cookie secret."
  exit 1
fi
gh_count=$(jq '[has("GITHUB_WEBHOOK_SECRET", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY") | select(.)] | length' "$TMP")
if [[ "$gh_count" != 0 && "$gh_count" != 3 ]]; then
  echo "Not writing: the GitHub App needs all three of webhook secret, App id and private key."
  exit 1
fi
aws secretsmanager put-secret-value --secret-id "$SECRET_ID" --region "$REGION" \
  --secret-string "file://$TMP" --query VersionId --output text >/dev/null

echo
echo "Secret now holds (key: length):"
aws secretsmanager get-secret-value --secret-id "$SECRET_ID" --region "$REGION" \
  --query SecretString --output text \
| jq -r 'to_entries[] | "  \(.key): \(.value | length)\(if .value == "TODO" then "  <- still TODO" else "" end)"'
missing=$(aws secretsmanager get-secret-value --secret-id "$SECRET_ID" --region "$REGION" \
  --query SecretString --output text \
| jq -r '["API_KEY","CLICKUP_API_TOKEN","FIREWORKS_API_KEY","GRAFANA_SERVICE_ACCOUNT_TOKEN","SECRETS_ENCRYPTION_KEY","SLACK_APP_TOKEN","SLACK_BOT_TOKEN"] - keys | join(" ")')
echo
if [[ -n "$missing" ]]; then
  echo "Still missing before the stack can start: $missing"
elif [[ $MODE == github-app ]]; then
  echo "Done. GitHub webhooks turn on the next time up.sh runs on the host (it re-renders .env):"
  echo "  sudo -u ec2-user AWS_REGION=us-west-2 /opt/agent-swarm/up.sh"
elif [[ $MODE == sso ]]; then
  echo "Done. SSO turns on the next time up.sh runs on the host (it re-renders .env):"
  echo "  sudo -u ec2-user AWS_REGION=us-west-2 /opt/agent-swarm/up.sh"
else
  echo "Done. Every required key is present. On the host, if the stack is not running yet:"
  echo "  sudo systemctl start agent-swarm"
  echo "If it is running, re-render .env and apply:"
  echo "  sudo -u ec2-user AWS_REGION=us-west-2 /opt/agent-swarm/up.sh"
fi
