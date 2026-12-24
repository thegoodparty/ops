# shellcheck shell=bash
# Global SETUP_SCRIPT (swarm config, scope=global). Runs as root at every
# worker container start, before the privilege drop. Installs AWS CLI v2 once
# onto the persistent shared volume and relinks it into /usr/local/bin (which
# is on the worker PATH) on every boot since the container rootfs is ephemeral.
AWS_DIR=/workspace/shared/aws-cli
if [ ! -x "$AWS_DIR/v2/current/bin/aws" ]; then
  (
    flock -w 300 9 || exit 1
    if [ ! -x "$AWS_DIR/v2/current/bin/aws" ]; then
      TMP=$(mktemp -d)
      curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o "$TMP/awscliv2.zip"
      unzip -q "$TMP/awscliv2.zip" -d "$TMP"
      "$TMP/aws/install" --install-dir "$AWS_DIR" --bin-dir /usr/local/bin --update
      rm -rf "$TMP"
    fi
  ) 9>"$AWS_DIR.lock"
fi
ln -sf "$AWS_DIR/v2/current/bin/aws" /usr/local/bin/aws
ln -sf "$AWS_DIR/v2/current/bin/aws_completer" /usr/local/bin/aws_completer

# --- pi harness: Fireworks, US-only, two routers (Standard, Spot) -----------
#
# This script runs as root before the privilege drop, so writing to /root/.pi
# would be invisible to the worker. The pi agent dir is therefore a single
# explicit path, owned by the worker, and PI_CODING_AGENT_DIR in
# docker-compose.yml names the same value (fireworks-residency.test.ts fails if
# the two drift apart). /workspace/personal is the agent's own persistent
# volume and is already chowned to worker by the entrypoint before this hook
# runs.
PI_AGENT_DIR=/workspace/personal/.pi
# This runs as root, and /workspace/personal is the worker's own volume, which
# the worker is free to write to. `install -d` on an existing path applies the
# owner and mode to it, so a symlink planted at .pi could hand root-chowned
# access to another directory. Refuse anything at that path that is not a
# plain directory (or absent), before root touches it.
if [ -L "$PI_AGENT_DIR" ] || { [ -e "$PI_AGENT_DIR" ] && [ ! -d "$PI_AGENT_DIR" ]; }; then
  echo "setup: $PI_AGENT_DIR is not a plain directory; replacing it" >&2
  rm -rf "$PI_AGENT_DIR"
fi
install -d -o worker -g worker -m 755 "$PI_AGENT_DIR"

# Written every container start, into a temp file and renamed, so a rerun is
# idempotent and a half-written file is never read. Only models.json is
# touched: settings.json, sessions/ and the rest of the agent dir are left
# alone.
#
# US-only inference needs BOTH halves (docs/bifrost-gateway.md, "Inference
# residency"): the endpoint must be the US host, and the model id must be a
# US-only router. Either alone is wrong.
#
# Why a second provider id instead of listing the models under the built-in
# `fireworks` provider: in pi 1.5.0 a `models` entry on a built-in provider is
# ADDED to that provider's catalog, not substituted for it, so declaring only
# the US routers under `fireworks` still leaves every global Fireworks model
# selectable. The containment below is what actually works: `fireworks-us`
# lists only the two US-only routers of the 1214 release, Standard and Spot,
# and the built-in `fireworks` provider is left with no usable credential (its
# apiKey is a variable nothing sets), so no global-id model can be resolved or
# run. Verified with `pi --list-models` and an explicit `--model` run, which
# fails with "No API key found for fireworks". That is also why the built-in
# block below pins the US base URL: if a future change ever does give it a
# key, it still cannot reach the global endpoint.
#
# Both entries are the same 1214 model on the same US-only router shape, with
# the Spot router billed at half the Standard rate. Cost is the published
# 2026-12-18 US rows for 1214, not the base global price or the older 1.5x
# US-only policy rate: the 1214 release's $0.15 in / $0.003 cached / $0.60 out
# per 1M is billed at $0.1875 / $0.00375 / $0.75 per 1M Standard (1.25x, not
# 1.5x) and exactly half that for Spot, $0.09375 / $0.001875 / $0.375 per 1M
# (Fireworks Spot is 50% of Standard; docs/bifrost-fireworks-model-metadata.md
# and deploy-workbench/bifrost/model-metadata-overrides.json, whose Spot entry
# asserts 9.375e-8 per token). This block is the only place the pair is priced
# at all: pi's catalogue (1.5.2 through 1.7.0, checked 2026-12-15) carries no
# 1214 entry at all, and its nearest figures for the family (.3/.006/1.2, on
# the -1017 entries) are the global rate of the previous release.
#
# Deliberately plain JSON, not JSONC: agent-swarm reads this file with
# JSON.parse in writeSessionModelsJson, so a comment here would make it drop
# the provider blocks it composes. The rationale lives in this comment instead.
PI_MODELS_TMP=$(mktemp "$PI_AGENT_DIR/.models.json.XXXXXX")
cat >"$PI_MODELS_TMP" <<'PI_MODELS_JSON'
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "fireworks": {
      "baseUrl": "https://us.api.fireworks.ai/inference",
      "apiKey": "$FIREWORKS_WORKER_DISABLED_UNSET"
    },
    "fireworks-us": {
      "name": "Fireworks (US-only)",
      "baseUrl": "https://us.api.fireworks.ai/inference",
      "api": "anthropic-messages",
      "apiKey": "$FIREWORKS_API_KEY",
      "models": [
        {
          "id": "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
          "name": "DeepSeek V4.1 Flash 1214 US",
          "api": "anthropic-messages",
          "reasoning": true,
          "thinkingLevelMap": {
            "off": "none",
            "minimal": null,
            "low": "low",
            "medium": null,
            "high": "high",
            "xhigh": null,
            "max": "max"
          },
          "input": ["text", "image"],
          "inputLimits": {
            "images": {
              "resize": {
                "maxWidth": 2000,
                "maxHeight": 2000,
                "maxBytes": 4718592,
                "jpegQuality": 80
              }
            }
          },
          "cost": {
            "input": 0.1875,
            "output": 0.75,
            "cacheRead": 0.00375,
            "cacheWrite": 0
          },
          "contextWindow": 1000000,
          "maxTokens": 384000,
          "compat": {
            "allowEmptySignature": true,
            "sendSessionAffinityHeaders": true,
            "supportsEagerToolInputStreaming": false,
            "supportsCacheControlOnTools": false,
            "supportsLongCacheRetention": false,
            "forceAdaptiveThinking": true
          }
        },
        {
          "id": "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot",
          "name": "DeepSeek V4.1 Flash 1214 US (Spot)",
          "api": "anthropic-messages",
          "reasoning": true,
          "thinkingLevelMap": {
            "off": "none",
            "minimal": null,
            "low": "low",
            "medium": null,
            "high": "high",
            "xhigh": null,
            "max": "max"
          },
          "input": ["text", "image"],
          "inputLimits": {
            "images": {
              "resize": {
                "maxWidth": 2000,
                "maxHeight": 2000,
                "maxBytes": 4718592,
                "jpegQuality": 80
              }
            }
          },
          "cost": {
            "input": 0.09375,
            "output": 0.375,
            "cacheRead": 0.001875,
            "cacheWrite": 0
          },
          "contextWindow": 1000000,
          "maxTokens": 384000,
          "compat": {
            "allowEmptySignature": true,
            "sendSessionAffinityHeaders": true,
            "supportsEagerToolInputStreaming": false,
            "supportsCacheControlOnTools": false,
            "supportsLongCacheRetention": false,
            "forceAdaptiveThinking": true
          }
        }
      ]
    }
  }
}
PI_MODELS_JSON
chown worker:worker "$PI_MODELS_TMP"
chmod 644 "$PI_MODELS_TMP"
mv -f "$PI_MODELS_TMP" "$PI_AGENT_DIR/models.json"

# A stale per-session catalog cache would keep the provider list from before
# this file existed. It is regenerated from pi.dev, so removing it is safe and
# only costs a refresh.
rm -f "$PI_AGENT_DIR/models-store.json"
