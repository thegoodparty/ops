#!/usr/bin/env bash
# Writes the part of the swarm's SQLite state that this repo owns: the global
# SETUP_SCRIPT, the grafana and clickup MCP servers, the model-catalogue overlay
# rows for the two US-only routers (Standard and Spot), the model profiles
# (Spot preferred, Standard its provider-error fallback) and each agent's
# harness and default profile. up.sh runs it on every deploy once the stack is
# up, so a merge is enough to apply a change to any of them.
#
# It touches nothing the swarm owns (scripts, skills, schedules, souls,
# identities, other config), so changes made from Slack or the dashboard
# survive every deploy. Restarts the agents only when what they read at start
# changed: the setup script, an MCP server install, or a pending-restart
# marker left by a restart that failed or was interrupted. The restart runs
# BEFORE the profile and runtime defaults, so models.json lists the Spot router
# before any agent defaults to it.
set -euo pipefail
cd /opt/agent-swarm

API=http://127.0.0.1:3013
LEAD="$(sed -n 's/^LEAD_AGENT_ID=//p' .env)"
CODER="$(sed -n 's/^CODER_AGENT_ID=//p' .env)"
REVIEWER="$(sed -n 's/^REVIEWER_AGENT_ID=//p' .env)"
HARNESS="$(sed -n 's/^HARNESS_PROVIDER=//p' .env)"
LEAD_MODEL="$(sed -n 's/^LEAD_MODEL_OVERRIDE=//p' .env)"
WORKER_MODEL="$(sed -n 's/^WORKER_MODEL_OVERRIDE=//p' .env)"
for v in LEAD CODER REVIEWER HARNESS LEAD_MODEL WORKER_MODEL; do
  if [[ -z "${!v}" ]]; then
    echo "sync-agent-config: $v is empty; is .env rendered?" >&2
    exit 1
  fi
done

# The key goes to curl through a file, not argv, so ps never shows it.
AUTH="$(mktemp)"
trap 'rm -f "$AUTH"' EXIT
chmod 600 "$AUTH"
printf 'Authorization: Bearer %s\n' "$(sed -n 's/^API_KEY=//p' .env)" >"$AUTH"

api() {
  local method=$1 path=$2
  shift 2
  curl -sS --fail-with-body -X "$method" -H @"$AUTH" -H 'Content-Type: application/json' \
    "$API$path" "$@"
}

ready=0
for _ in $(seq 60); do
  if api GET '/api/agents' 2>/dev/null | jq -e \
    --arg lead "$LEAD" --arg coder "$CODER" --arg reviewer "$REVIEWER" '
      [.agents[] | select(.id == $lead or .id == $coder or .id == $reviewer)]
      | length == 3' >/dev/null; then
    ready=1
    break
  fi
  sleep 5
done
if ((ready == 0)); then
  echo "sync-agent-config: the three agents did not register within 5 minutes" >&2
  exit 1
fi
echo "agents: lead, coder and reviewer registered"

restart=0
# A restart that failed or was interrupted leaves this marker behind, so the
# next run restarts even though SETUP_SCRIPT already matches and no MCP was
# newly installed. Without it the re-run would see no pending restart and
# leave the agents on a models.json written before the setup-script change.
RESTART_MARKER=.restart-pending
if [[ -e "$RESTART_MARKER" ]]; then
  echo "setup script: pending restart marker present"
  restart=1
fi

if api GET '/api/config?scope=global&key=SETUP_SCRIPT' \
  | jq -e --rawfile v global-setup-script.sh '.configs[0].value == $v' >/dev/null; then
  echo "setup script: unchanged"
else
  # Persist the pending restart BEFORE saving: `restart=1` lives only in this
  # process, and any failure or interrupt from here to the restart block (an
  # MCP lookup or install, a SIGINT) would otherwise exit with no marker on
  # disk, leaving the next run with SETUP_SCRIPT already matching and no
  # restart owed. The marker is removed only after the restart succeeds.
  touch "$RESTART_MARKER"
  jq -n --rawfile v global-setup-script.sh \
    '{scope: "global", key: "SETUP_SCRIPT", value: $v,
      description: "Root hook: AWS CLI v2, GitHub App token helper, pi models.json"}' \
    | api PUT /api/config -d @- >/dev/null
  echo "setup script: saved as global config"
  restart=1
fi

# Installs a server on each agent that lacks it. Installing is an upsert, but
# checking first is what tells us whether the agents need a restart.
install_mcp() {
  local name=$1 server=$2 agent
  for agent in "$LEAD" "$CODER" "$REVIEWER"; do
    if api GET "/api/agents/$agent/mcp-servers" | jq -e --arg s "$server" \
      'any(.servers[]; .id == $s)' >/dev/null; then
      continue
    fi
    # Same reason as the setup-script save: the marker goes down before the
    # install POST, so a failure or interrupt after it still forces a restart
    # on the next run even though the server is already installed.
    touch "$RESTART_MARKER"
    jq -n --arg a "$agent" '{agentId: $a}' \
      | api POST "/api/mcp-servers/$server/install" -d @- >/dev/null
    echo "$name mcp: installed on $agent"
    restart=1
  done
}

grafana="$(api GET '/api/mcp-servers?scope=swarm' | jq -r '[.servers[] | select(.name == "grafana")][0].id // ""')"
if [[ -z "$grafana" ]]; then
  grafana="$(jq -n '{name: "grafana", transport: "http", scope: "swarm",
      url: "http://grafana-mcp:8000/mcp",
      description: "Grafana Cloud, read-only, through the grafana-mcp sidecar"}' \
    | api POST /api/mcp-servers -d @- | jq -r '.server.id')"
  echo "grafana mcp: registered as $grafana"
fi
install_mcp grafana "$grafana"

# An agent session that meets clickup before it is authorized skips it for
# days, so it is installed only once it is connected.
clickup="$(api GET '/api/mcp-servers?scope=swarm' | jq -r '[.servers[] | select(.name == "clickup")][0].id // ""')"
if [[ -z "$clickup" ]]; then
  clickup="$(jq -n '{name: "clickup", transport: "http", scope: "swarm",
      url: "https://mcp.clickup.com/mcp", description: "ClickUp hosted MCP, OAuth"}' \
    | api POST /api/mcp-servers -d @- | jq -r '.server.id')"
  echo "clickup mcp: registered as $clickup"
fi
if api GET "/api/mcp-oauth/$clickup/status" | jq -e '.connected' >/dev/null; then
  install_mcp clickup "$clickup"
else
  echo "clickup mcp: not connected, not installed; Connect it in the dashboard (MCP servers, clickup), then run sync-agent-config.sh"
fi

# --- model catalogue overlay ------------------------------------------------
#
# agent-swarm's catalogue is models.dev's `fireworks-ai` section, which lists
# neither a `fireworks-us` provider nor the dated US-only routers, so the console
# finds no row for the models the agents run. The runtime page then says
# "No reasoning effort applies to this model: the catalog does not list it, or
# it does not reason", the effort picker offers nothing to pick, a
# `reasoning_effort` PATCH is rejected, and the context window falls back to
# 200k instead of 1M. The agents think regardless -- pi resolves its default
# level, this model's thinkingLevelMap sends it on to `high`, and sessions run
# with adaptive thinking at high effort -- so the gap is the console's view of
# the model, not the model's configuration.
#
# The fix is an overlay row: hand-verified facts that win over models.dev per
# field and are served next to it (agent-swarm v2.6.0,
# `runbooks/model-catalog.md`, "Overlay write"). It is written here because this
# is the one script that runs on every deploy with an operator-level key, so the
# row survives a redeploy.
#
# The facts are DERIVED from the models.json heredoc in global-setup-script.sh,
# never restated: `reasoning_options` carries that model's thinkingLevelMap
# values, which are already the provider's own effort tokens. That matters --
# the console normalizes `none` to its `off` and maps only
# none/low/medium/high/xhigh/max, so a literal `off` here would be dropped
# silently. A hand-kept second copy of the level list is the drift this avoids.
#
# `expiresWhenUpstreamMatches: false` is deliberate. Expiry needs an upstream
# `model_catalog` row for the same provider and id, and models.dev has no
# `fireworks-us` section at all (that pinned tag's CATALOG_PROVIDER_IDS has no
# such entry), so the condition can never be met; `true` would mark a permanent
# row as temporary.
#
# `pricing` IS sent, and is display only. It is read by two paths in
# agent-swarm v2.6.0:
#
#   1. `toCatalogModel` (src/be/model-catalog-store.ts) copies it into the
#      served catalogue's `cost`, so the agent runtime page and the model picker
#      print the US-only rates (agent-runtime-settings.tsx). Without it the
#      routers the swarm runs are the only ones shown with no price.
#   2. `applyOverlayPricingRows` (same file) turns overlay prices into `pricing`
#      table rows, but it gets there through `buildModelsDevSeedRows`
#      (src/be/seed-pricing.ts), which enumerates a FIXED set of provider
#      sections: anthropic/openai/google/fireworks-ai (for amp), openai (codex,
#      pi), deepseek (dsh), openrouter (opencode, pi, dsh, grok), xai, and the
#      OpenAI-compatible registry. `fireworks-us` is in none of them, so it
#      contributes zero rows and the field cannot change what a session is
#      charged or how it is tagged.
#
# So: a session of this model still lands at `costSource: 'unpriced'` and the
# dashboard still shows it with a "NO RATE" badge -- but with the correct US
# dollars beside it (pi reports its own cost from the heredoc's `cost` block,
# which is the US 1.5x rate, and the API stores that verbatim when it cannot
# recompute). `unpriced` here means "provenance unknown", not "free": the USD
# is right, and swarm reports that average per-task spend exclude unpriced rows.
# Making the price book itself carry `fireworks-us` needs an upstream section in
# `buildModelsDevSeedRows`; README, "Models" has the operator's view.

# Prints the overlay body for the model in $1/$2, read from the models.json
# text in $3. A function of its own so model-catalog-overlay.test.ts can run the
# same code the deploy runs against the same heredoc.
model_catalog_overlay_body() {
  local provider=$1 model=$2 models=$3
  jq -n --argjson models "$models" --arg provider "$provider" --arg model "$model" '
    ($models.providers[$provider].models // []
      | map(select(.id == $model)) | first) as $m
    | if $m == null then null else
        {
          provider: $provider,
          modelId: $model,
          reasoning: ($m.reasoning == true),
          reasoningOptions: [{
            type: "effort",
            values: [$m.thinkingLevelMap // {} | to_entries[] | select(.value != null) | .value]
          }],
          reason: "US-only Fireworks router: models.dev lists neither this id nor a fireworks-us provider, so the console could not see or set its reasoning effort. Facts derived from the pi models.json in agent-swarm/host/global-setup-script.sh.",
          verifiedBy: "sync-agent-config.sh",
          expiresWhenUpstreamMatches: false
        }
        + (if $m.name then {name: $m.name} else {} end)
        + (if ($m.contextWindow | type) == "number" then {contextWindow: $m.contextWindow} else {} end)
        + (if ($m.maxTokens | type) == "number" then {maxOutput: $m.maxTokens} else {} end)
        + (if ($m.cost | type) == "object" then
            {pricing: {
              input: $m.cost.input,
              output: $m.cost.output,
              cache_read: $m.cost.cacheRead,
              cache_write: $m.cost.cacheWrite
            } | with_entries(select(.value != null))}
           else {} end)
      end'
}

# The heredoc body out of global-setup-script.sh, which is what the worker's pi
# actually loads (fireworks-residency.test.ts extracts it the same way).
models_json="$(awk '/^cat >"\$PI_MODELS_TMP" <<.PI_MODELS_JSON.$/{on=1; next}
  /^PI_MODELS_JSON$/{on=0} on' global-setup-script.sh 2>/dev/null || true)"
overlay_provider="${LEAD_MODEL%%/*}"
overlay_model="${LEAD_MODEL#*/}"
# The two routers models.json serves: Standard (the container floor render-env.sh
# names) and Spot (the preferred profile's model).
overlay_spot_model="${overlay_model}-spot"
# Not fatal, either way: the setup script, the MCP servers, the profiles and the
# runtime defaults below are what make the agents run at all, so a catalogue row
# that cannot be written is reported and the sync carries on. The write is an
# upsert, so re-running this script is the retry.
if [[ -z "$models_json" ]]; then
  echo "model catalogue overlay: global-setup-script.sh has no readable models.json heredoc; skipped, so the console cannot see $LEAD_MODEL's reasoning effort" >&2
else
  overlay_written=0
  for overlay_model_id in "$overlay_model" "$overlay_spot_model"; do
    overlay_name="$overlay_provider/$overlay_model_id"
    if ! overlay="$(model_catalog_overlay_body "$overlay_provider" "$overlay_model_id" "$models_json")"; then
      echo "model catalogue overlay: could not derive a row for $overlay_name from the models.json heredoc; skipped, so the console cannot see its reasoning effort" >&2
      continue
    fi
    if [[ -z "$overlay" || "$overlay" == null ]]; then
      echo "model catalogue overlay: models.json does not define $overlay_name; skipped, so the console cannot see its reasoning effort" >&2
      continue
    fi
    if out="$(api PUT /api/models-catalog/overlay -d @- <<<"$overlay" 2>&1)"; then
      echo "model catalogue overlay: $overlay_name"
      overlay_written=$((overlay_written + 1))
    else
      echo "model catalogue overlay: the upsert failed for $overlay_name ($out); the agents still run, but the console will show no reasoning effort for it. Re-run this script to retry." >&2
    fi
  done
  # The upsert is keyed on (provider, model id) and never removes the row an
  # earlier pin wrote, and `expiresWhenUpstreamMatches: false` means nothing
  # else removes it either. So without this, a release bump would leave the
  # console listing the retired router at the retired price, which is the
  # US-only-router rule failing where no test looks. Every id the catalogue
  # serves under this provider is an overlay row, because models.dev has no
  # `fireworks-us` section at all, so anything other than the two ids
  # models.json serves (Standard and Spot) is stale by definition. Reported when
  # it cannot run, because a silently skipped prune is how the retired row comes
  # back: never fatal, the agents are about to be pointed at the profiles that
  # were just written.
  if ((overlay_written > 0)); then
    stale=""
    if ! stale="$(api GET /api/models-catalog \
        | jq -r --arg p "$overlay_provider" \
          --arg keep_standard "$overlay_model" --arg keep_spot "$overlay_spot_model" \
          '.providers[$p].models // {} | keys[] | select(. != $keep_standard and . != $keep_spot)')"; then
      stale=""
      echo "model catalogue overlay: could not read the catalogue, so a retired $overlay_provider row may still be listed at its old price; delete it from the model catalogue overlay in the dashboard, or re-run this script" >&2
    fi
    while read -r stale_model; do
      if [[ -n "$stale_model" ]]; then
        if jq -n --arg p "$overlay_provider" --arg m "$stale_model" '{provider: $p, modelId: $m}' \
            | api DELETE /api/models-catalog/overlay -d @- >/dev/null 2>&1; then
          echo "model catalogue overlay: pruned the retired row $overlay_provider/$stale_model"
        else
          echo "model catalogue overlay: could not prune $overlay_provider/$stale_model; delete it from the model catalogue overlay in the dashboard" >&2
        fi
      fi
    done <<<"$stale"
  fi
fi

# --- restart agents before changing their default profile ------------------
#
# models.json is written at container start by the setup hook reading the
# saved SETUP_SCRIPT, so a saved setup-script change (or a new MCP install)
# only takes effect after a restart. This MUST run before sync_model_profiles
# and sync_agent_runtime: those point every agent's default at
# pi-deepseek-spot, and a task claimed before the container has reloaded
# models.json would ask pi for a router it does not list. pi cannot resolve the
# default model, which is not a provider-error class, so the task would not hop
# either. The restart only touches the three agent containers: the API keeps
# serving, and the profile/runtime PATCHes below are API calls, not agent
# container calls.
#
# The marker persists the intent across runs: touched BEFORE the setup-script
# save and before any MCP install POST (wherever `restart=1` is set, so a
# failure between that and here cannot lose it), and removed only after the
# restart succeeds, so a failed or interrupted restart is retried on the next
# run (see the check beside `restart=0` above).
if ((restart == 1)); then
  touch "$RESTART_MARKER"
  docker compose restart lead worker-coder worker-reviewer
  rm -f "$RESTART_MARKER"
  echo "agents: restarted to pick up the setup script and MCP servers"
fi

# --- model profiles ---------------------------------------------------------
#
# The agents prefer the US-only Spot router and fall back to the US-only Standard
# router on a provider error. The swarm does not go through Bifrost, so this uses
# agent-swarm's own feature (v2.21.1, migration 284, runbooks/model-tiers.md
# "Fallbacks on provider errors"): a model profile has a `fallbacks` list of
# other profiles on the same harness. When a provider error ends a task claimed
# under a profile (resolvedProfile), the worker POSTs
# /api/tasks/{id}/supersede {reason: 'provider_fallback', errorClass} and the API
# resumes the same task on the next unvisited fallback profile that passes
# checkProfileForAgent. It is per task lineage: a task that hops to Standard
# stays on Standard, and a new task prefers Spot again. Only the error classes
# classifyProviderError emits trigger a hop (rate_limit, credits, model_window,
# seat, overloaded, server_error, auth, pool_empty); a task failure, a tool
# error or a cancelled task never does.
#
# A raw model has no resolvedProfile, so it never hops. That is why the agents'
# default is a profile (below), not the `model` field: PATCH /runtime with
# `model` sets MODEL_OVERRIDE and clears MODEL_PROFILE.
#
# - pi-deepseek-spot: the default, the Spot router with fallbacks
#   [pi-deepseek-standard].
# - pi-deepseek-standard: the fallback, the Standard router the container env
#   floor names.
#
# Standard is created/updated before Spot on purpose: creating Spot while its
# fallback does not exist is a 400 (modelProfileFallbacksError, "Unknown fallback
# profile"). The profile API is operator-only (models.profiles.write), which the
# API_KEY this script already carries has. Every step is fatal (set -euo
# pipefail): unlike the overlay, a profile or runtime write that silently failed
# would leave the agents on the old model.
PROFILE_STANDARD=pi-deepseek-standard
PROFILE_SPOT=pi-deepseek-spot
PROFILE_TIER_REGULAR=pi-regular
# Literal, like the models.json heredoc; fireworks-residency.test.ts fails if
# these drift from render-env.sh's model or the two served routers.
STANDARD_MODEL="fireworks-us/accounts/fireworks/routers/deepseek-v4p1-flash-1214-us"
SPOT_MODEL="fireworks-us/accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot"
# The container env floor render-env.sh writes is the Standard router; if it
# drifts from this literal the profile fallback and the floor would disagree.
if [[ "$LEAD_MODEL" != "$STANDARD_MODEL" || "$WORKER_MODEL" != "$STANDARD_MODEL" ]]; then
  echo "sync-agent-config: render-env's model overrides ($LEAD_MODEL, $WORKER_MODEL) are not the Standard router ($STANDARD_MODEL)" >&2
  exit 1
fi

# The create body for a model profile. PATCH keeps name and harness fixed and
# only takes model, effort, allowCustomModel, description, credentials and
# fallbacks (src/http/model-profiles.ts at v2.21.1), so upsert_model_profile
# strips name and harness before a PATCH. $5 is a JSON array of fallback names.
model_profile_body() {
  local name=$1 harness=$2 model=$3 description=$4 fallbacks=${5:-[]}
  jq -n --arg n "$name" --arg h "$harness" --arg m "$model" --arg d "$description" \
    --argjson f "$fallbacks" \
    '{name: $n, harness: $h, model: $m, allowCustomModel: true, description: $d, fallbacks: $f}'
}

# The HTTP status of a GET, as a value: 404 means "no profile yet" (POST), 200
# means "update it" (PATCH). curl's exit status still reports a transport
# failure, so an unreachable API is not read as a missing profile.
api_status() {
  curl -sS -o /dev/null -w '%{http_code}' -H @"$AUTH" "$API$1"
}

# Create the profile if GET says 404, else PATCH it to the same values, every
# deploy. Fatal on any failure (the script runs with set -euo pipefail).
upsert_model_profile() {
  local name=$1 body=$2 status
  if ! status="$(api_status "/api/model-profiles/$name")"; then
    echo "model profile $name: GET failed" >&2
    return 1
  fi
  case "$status" in
    200)
      jq -c 'del(.name, .harness)' <<<"$body" \
        | api PATCH "/api/model-profiles/$name" -d @- >/dev/null
      echo "model profile: updated $name"
      ;;
    404)
      api POST /api/model-profiles -d @- <<<"$body" >/dev/null
      echo "model profile: created $name"
      ;;
    *)
      echo "model profile $name: GET answered HTTP $status" >&2
      return 1
      ;;
  esac
}

# Writes both profiles (Standard first) and points the seeded pi-regular
# profile at Spot. A function of its own so model-catalog-overlay.test.ts runs
# the same code the deploy runs.
sync_model_profiles() {
  local fallbacks
  fallbacks="$(jq -cn --arg p "$PROFILE_STANDARD" '[$p]')"
  upsert_model_profile "$PROFILE_STANDARD" \
    "$(model_profile_body "$PROFILE_STANDARD" "$HARNESS" "$STANDARD_MODEL" \
      "US-only Standard Fireworks router for pi (DeepSeek V4.1 Flash 1214), the container floor; fallback when Spot fails on a provider error." '[]')"
  upsert_model_profile "$PROFILE_SPOT" \
    "$(model_profile_body "$PROFILE_SPOT" "$HARNESS" "$SPOT_MODEL" \
      "US-only Spot Fireworks router for pi (DeepSeek V4.1 Flash 1214), preferred at half the Standard price; falls back to pi-deepseek-standard on a provider error." "$fallbacks")"
  # Tier tasks: panel-waves-tick.ts creates its coder tasks with
  # modelTier: 'regular'. On a pi agent that resolves through the seeded
  # 'regular' model group to the seeded pi-regular profile, whose model is
  # openrouter/deepseek/... — a provider this swarm has no key for. Point it at
  # Spot with Standard as its fallback, so tier tasks prefer Spot and hop to
  # Standard too. PATCH only, never POST: it is a boot seed, and a PATCH marks it
  # edited so the boot seed refresh leaves it alone (a missing seed means the API
  # has not seeded profiles, so let the 404 fail the deploy).
  jq -n --arg m "$SPOT_MODEL" --argjson f "$fallbacks" \
    '{model: $m, allowCustomModel: true, fallbacks: $f}' \
    | api PATCH "/api/model-profiles/$PROFILE_TIER_REGULAR" -d @- >/dev/null
  echo "model profile: $PROFILE_TIER_REGULAR now prefers $PROFILE_SPOT, falls back to $PROFILE_STANDARD"
}

# --- agent runtime defaults -------------------------------------------------

# Each agent's default is the Spot profile. PATCH `profile`, never `model`:
# sending `model` sets MODEL_OVERRIDE and clears MODEL_PROFILE (src/http/agents.ts,
# updateAgentRuntimeRoute), which would drop the default profile, and a raw-model
# task has no resolvedProfile so it never hops. The PATCH runs
# checkProfileForAgent and answers 400 {error, check} if a row fails; with
# set -euo pipefail that fails the deploy instead of leaving the old model
# silently. The default applies to the next session, so no restart is needed.
sync_agent_runtime() {
  local pair name agent
  for pair in "lead:$LEAD" "coder:$CODER" "reviewer:$REVIEWER"; do
    IFS=: read -r name agent <<<"$pair"
    jq -n --arg h "$HARNESS" --arg p "$PROFILE_SPOT" \
      '{harness_provider: $h, profile: $p}' \
      | api PATCH "/api/agents/$agent/runtime" -d @- >/dev/null
    echo "$name runtime: $HARNESS, profile $PROFILE_SPOT ($SPOT_MODEL), env floor $WORKER_MODEL"
  done
}

sync_model_profiles
sync_agent_runtime
