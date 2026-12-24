#!/usr/bin/env bash
set -euo pipefail
umask 077

SECRET_ID="${DELEGATE_SWARM_SECRET_ID:-DELEGATE_SWARM}"
REGION="${AWS_REGION:-us-west-2}"
OUT="/opt/agent-swarm/.env"
TMP="$(mktemp /opt/agent-swarm/.env.XXXXXX)"
trap 'rm -f "$TMP"' EXIT

SECRET_JSON="$(aws secretsmanager get-secret-value \
  --secret-id "$SECRET_ID" --region "$REGION" \
  --query SecretString --output text)"

# No ANTHROPIC_API_KEY: the agents run the Fireworks US router and agent-swarm
# readies a pi worker from FIREWORKS_API_KEY (true from 2.13.0 through the
# 2.19.3 pin), so the key has no consumer here.
REQUIRED_KEYS=(
  API_KEY
  CLICKUP_API_TOKEN
  # The pi harness's models are Fireworks US-only, so a secret without this
  # renders a .env whose agents cannot infer at all. Required, not optional:
  # a container that starts and then fails every task is worse than one that
  # does not start.
  FIREWORKS_API_KEY
  GRAFANA_SERVICE_ACCOUNT_TOKEN
  SECRETS_ENCRYPTION_KEY
  SLACK_APP_TOKEN
  SLACK_BOT_TOKEN
)

missing=()
for k in "${REQUIRED_KEYS[@]}"; do
  if ! jq -e --arg k "$k" 'has($k)' <<<"$SECRET_JSON" >/dev/null; then
    missing+=("$k")
  fi
done
if ((${#missing[@]})); then
  echo "render-env: secret $SECRET_ID is missing keys: ${missing[*]}" >&2
  exit 1
fi

SSO_KEYS=(
  OAUTH2_PROXY_CLIENT_ID
  OAUTH2_PROXY_CLIENT_SECRET
  OAUTH2_PROXY_COOKIE_SECRET
)

sso_present=0
for k in "${SSO_KEYS[@]}"; do
  if jq -e --arg k "$k" 'has($k)' <<<"$SECRET_JSON" >/dev/null; then
    sso_present=$((sso_present + 1))
  fi
done
if ((sso_present == ${#SSO_KEYS[@]})); then
  SWARM_AUTH=sso
elif ((sso_present == 0)); then
  SWARM_AUTH=open
else
  echo "render-env: secret $SECRET_ID has some but not all of: ${SSO_KEYS[*]}" >&2
  exit 1
fi

# GitHub App webhooks (@-mentions, reactions). All three or none; the API
# needs the webhook secret to accept events and the App id and key to react.
GITHUB_APP_KEYS=(
  GITHUB_WEBHOOK_SECRET
  GITHUB_APP_ID
  GITHUB_APP_PRIVATE_KEY
)

gh_present=0
for k in "${GITHUB_APP_KEYS[@]}"; do
  if jq -e --arg k "$k" 'has($k)' <<<"$SECRET_JSON" >/dev/null; then
    gh_present=$((gh_present + 1))
  fi
done
if ((gh_present == ${#GITHUB_APP_KEYS[@]})); then
  GITHUB_DISABLE=false
elif ((gh_present == 0)); then
  GITHUB_DISABLE=true
else
  echo "render-env: secret $SECRET_ID has some but not all of: ${GITHUB_APP_KEYS[*]}" >&2
  exit 1
fi

todo="$(jq -r 'to_entries[] | select((.value|tostring) == "TODO" or (.value|tostring) == "") | .key' <<<"$SECRET_JSON")"
if [[ -n "$todo" ]]; then
  echo "render-env: secret $SECRET_ID still has TODO/empty values for:" >&2
  printf '  %s\n' $todo >&2
  exit 1
fi

{
  echo "# Rendered by render-env.sh at $(date -u +%Y-%m-%dT%H:%M:%SZ) from Secrets Manager:$SECRET_ID. Do not edit."
  echo
  echo "# --- secrets ---"
  # A stale ANTHROPIC_API_KEY in the secret is dropped, never written to .env.
  jq -r 'to_entries[] | select(.key != "ANTHROPIC_API_KEY") | "\(.key)=\(.value)"' <<<"$SECRET_JSON"
  echo
  echo "# --- static ---"
  cat <<'EOF'
AGENT_SWARM_VERSION=2.21.1
NODE_ENV=production
HARNESS_PROVIDER=pi
# Two Fireworks US-only routers, Standard and Spot. The provider id is
# `fireworks-us`, not the built-in `fireworks`: pi adds a `models` entry to a
# built-in provider's catalog instead of replacing it, so only a separate
# provider id actually removes the global-id models from the picker. Both
# halves of US-only still apply: the US host and US-only router ids.
#
# These env values stay on the STANDARD router and are the container-level
# floor when no profile resolution happens. The agents' default is the Spot
# profile (`pi-deepseek-spot`) with the Standard profile
# (`pi-deepseek-standard`) as its provider-error fallback; sync-agent-config.sh
# writes both profiles and each agent's default profile. models.json, which
# defines both routers, is written by global-setup-script.sh into
# PI_CODING_AGENT_DIR.
LEAD_MODEL_OVERRIDE=fireworks-us/accounts/fireworks/routers/deepseek-v4p1-flash-1214-us
WORKER_MODEL_OVERRIDE=fireworks-us/accounts/fireworks/routers/deepseek-v4p1-flash-1214-us

LEAD_AGENT_ID=9f8efd62-469d-4067-9dca-24d72b13864b
CODER_AGENT_ID=458bcd6d-4384-4366-83fa-63072ef55eab
REVIEWER_AGENT_ID=a0799d09-6816-445a-957d-1339b672d38b

SWARM_API_DOMAIN=delegate-swarm.infra.goodparty.org
# The API calls itself here (script tools, ctx.swarm, memory-rate). The
# public host puts those calls behind the Google login, which 401s them.
MCP_BASE_URL=http://api:3013
PUBLIC_MCP_BASE_URL=https://delegate-swarm.infra.goodparty.org
APP_URL=https://delegate-swarm.infra.goodparty.org
CORS_ALLOWED_ORIGINS=https://delegate-swarm.infra.goodparty.org
API_DRAIN_MAX_MS=30000

EMBEDDING_API_BASE_URL=http://tei:80/v1
EMBEDDING_API_KEY=local
EMBEDDING_MODEL=nomic-embed-text-v1.5

SLACK_ALLOWED_EMAIL_DOMAINS=goodparty.org
SLACK_ALERTS_CHANNEL=C0C6RUJ9VMK

GITHUB_NAME=delegate-gp[bot]
GITHUB_EMAIL=268660869+delegate-gp[bot]@users.noreply.github.com

GRAFANA_URL=https://goodparty.grafana.net
EOF
  echo
  echo "SWARM_AUTH=$SWARM_AUTH"
  echo "GITHUB_DISABLE=$GITHUB_DISABLE"
} >"$TMP"

chmod 600 "$TMP"
mv -f "$TMP" "$OUT"
trap - EXIT
echo "render-env: wrote $OUT ($(grep -c '=' "$OUT") keys, SWARM_AUTH=$SWARM_AUTH, GITHUB_DISABLE=$GITHUB_DISABLE)"
