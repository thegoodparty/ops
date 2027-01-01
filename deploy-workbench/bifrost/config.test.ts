import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { WORKBENCH_MODELS, bedrockInvokeResources } from "../../utils/bedrock-models";
import { foundryDeploymentNames } from "../../utils/foundry-models";
import {
  UNMANAGED_PROVIDERS,
  isUnmanagedProvider,
} from "./governance-desired-state";
import {
  BIFROST_HEALTH_CHECK,
  BIFROST_MEASURED_BOOT_SECONDS,
  BIFROST_MEASURED_CLI_SECONDS,
  GATEWAY_PLAIN_ENV_NAMES,
  PG_PASSWORD_ENV_NAME,
} from "../ecs";
import { BIFROST_PG_PASSWORD_CONTAINER_PATH } from "../pg-password-image";
import { BIFROST_HOSTNAME } from "../ingress";
import { REGION } from "../network";
import { BIFROST_UPSTREAM_TAG } from "../bifrost-image";

/**
 * The non-secret Bifrost configuration, checked against the properties a
 * review is actually about. Phase 2 item 10 of `docs/bifrost-gateway.md`.
 *
 * The file is the authoring half of item 10: the other half, Pulumi storing it
 * as an SSM SecureString and injecting it as `BIFROST_CONFIG`, edits the ECS
 * task definition and lands separately. Until it does, nothing reads this
 * file, which is why the test can be strict about shape without a deploy.
 *
 * The upstream schema is `transports/config.schema.json` at the pinned
 * `maximhq/bifrost` tag (`v2.9.2`, `deploy-workbench/bifrost-image.ts`), not
 * the docs at a later tag. Two things were checked against it rather than
 * assumed:
 *
 * - `governance.auth_config.disable_auth_on_inference` exists but is marked
 *   deprecated and ignored, so `client.enforce_auth_on_inference` is the only
 *   switch this file sets.
 * - A key's `models` array is deny-by-default in v2 semantics (`version`
 *   omitted), so an empty list is not "all models".
 * - `setup_token` is a *top-level* key (not `governance.setup_token`) and
 *   accepts a literal, `env.NAME` or `vault.path`; `resolveSetupToken` in
 *   `transports/bifrost-http/lib/config.go` falls back to the
 *   `BIFROST_SETUP_TOKEN` environment variable. It arms the first-run claim,
 *   is consumed by the request that creates the first admin account and is
 *   not an API token afterwards.
 * - there is no per-key `base_url`: the only one in the schema is
 *   `network_config.base_url`, per provider, and the Fireworks provider uses
 *   it for every request path (`core/providers/fireworks/fireworks.go`, which
 *   defaults it to the global `https://api.fireworks.ai/inference`). That is
 *   what makes US-only Fireworks inference a config property rather than a
 *   convention: the gateway has no other endpoint to fall back to.
 *
 * Bedrock is on a different rule and a different decision: it serves `global.`
 * cross-region inference profiles, which route by capacity anywhere AWS offers
 * the model. The Bedrock half of the residency story moved on 2026-11-04; see
 * `docs/bifrost-gateway.md`, "Inference residency".
 */

const CONFIG_PATH = path.resolve(__dirname, "config.json");
const FILL_SECRETS_PATH = path.resolve(__dirname, "fill-secrets.sh");
const CONFIG_SOURCE = fs.readFileSync(CONFIG_PATH, "utf8");

type KeyAlias = { model_id: string; model_name?: string; description?: string };

type ProviderKey = {
  name: string;
  value?: string;
  models: string[];
  aliases?: Record<string, KeyAlias>;
  weight: number;
  bedrock_key_config?: Record<string, unknown>;
  azure_key_config?: {
    endpoint?: string;
    client_id?: string;
    client_secret?: string;
    tenant_id?: string;
    [field: string]: unknown;
  };
};

type ProviderConfig = {
  keys: ProviderKey[];
  network_config?: {
    base_url?: string;
    default_request_timeout_in_seconds?: number;
    stream_idle_timeout_in_seconds?: number;
    max_retries?: number;
    retry_backoff_initial?: number;
    retry_backoff_max?: number;
  };
  prompt_cache?: {
    auto_inject?: boolean;
    ttl?: string;
    cache_control_injection_points?: {
      location?: string;
      role?: string;
      index?: number;
    }[];
  };
};

type PostgresStore = {
  enabled?: boolean;
  type?: string;
  config?: Record<string, unknown>;
  retention_days?: number;
};

type RouterTarget = {
  tier: "SIMPLE" | "MEDIUM" | "COMPLEX";
  provider?: string;
  model?: string;
  key_id?: string;
  weight: number;
  fallbacks?: unknown[];
};

type RoutingRuleTarget = {
  provider?: string;
  model?: string;
  key_id?: string;
  provider_key_name?: string;
  weight: number;
  ttft_timeout_ms?: number;
};

type RoutingRuleFallback =
  | string
  | {
      provider: string;
      model?: string;
      key_id?: string;
      provider_key_name?: string;
    };

type RoutingRule = {
  id?: string;
  name: string;
  description?: string;
  enabled?: boolean;
  chain_rule?: boolean;
  cel_expression: string;
  targets: RoutingRuleTarget[];
  fallbacks?: RoutingRuleFallback[];
  scope?: "global" | "team" | "customer" | "virtual_key";
  scope_id?: string | null;
  priority?: number;
};

type ModelRouter = {
  id: string;
  name: string;
  description?: string;
  classifier?: "semantic" | "decision" | "llm";
  decision?: {
    provider?: string;
    model?: string;
    previous_message_count?: number;
    timeout?: string | number;
    min_confidence?: number;
  };
  keywords: {
    simple_keywords: string[];
    medium_keywords: string[];
    complex_keywords: string[];
  };
  targets?: RouterTarget[];
  routing?: {
    enabled: boolean;
    scope: "global" | "team" | "customer" | "virtual_key";
    scope_id?: string | null;
    cel_expression?: string;
    priority: number;
  };
};

type Config = {
  $schema?: string;
  source_of_truth?: string;
  encryption_key?: string;
  setup_token?: string;
  client?: Record<string, unknown>;
  config_store?: PostgresStore;
  logs_store?: PostgresStore;
  model_routers?: ModelRouter[];
  providers?: Record<string, ProviderConfig>;
  governance?: {
    auth_config?: Record<string, unknown>;
    routing_rules?: RoutingRule[];
    virtual_keys?: unknown;
    budgets?: unknown;
    teams?: unknown;
    rate_limits?: unknown;
  };
};

/**
 * Parsed on demand so a malformed file fails a named test instead of crashing
 * the module while the test runner is collecting it.
 */
const loadConfig = (): Config => JSON.parse(CONFIG_SOURCE) as Config;

const provider = (config: Config, name: string): ProviderConfig => {
  const found = config.providers?.[name];
  assert.ok(found, `config.json has no ${name} provider`);
  return found;
};

/** Every string anywhere in the document, for the two whole-file checks. */
const collectStrings = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, out);
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectStrings(entry, out);
    }
  }
  return out;
};

/**
 * The `env.NAME` references in the file. Only the name is ever looked at; the
 * test never resolves one and never sees a value.
 */
const ENV_REFERENCE = /^env\.([A-Z][A-Z0-9_]*)$/;

/**
 * The classes the gateway serves, pinned as literals.
 *
 * Everything else in this file is derived from the files or from
 * `utils/bedrock-models.ts`, and a derivation cannot notice a class that was
 * deleted from both the config and the template at once: it shrinks with them.
 * This list is the independent statement of what the gateway actually serves,
 * so an accidental deletion fails a test instead of quietly reducing what the
 * fleet can reach.
 *
 * Two residency rules live in these literals, and they are different rules:
 * every Bedrock entry is a `global.` cross-region inference profile (the
 * account moved off the `us.` geo profiles on 2026-11-04, about 10% cheaper;
 * see `docs/bifrost-gateway.md`, "Inference residency"), and every Fireworks
 * entry is a US-only router on the US-only endpoint, which is unchanged and
 * still enforced by contract.
 *
 * Eight: DeepSeek V3.2 is gone, and GPT-6.1 Terra joined Sol. Bedrock publishes no
 * `global.deepseek.v3.2` profile and no `us.` one either -- checked with
 * `bedrock:ListInferenceProfiles` in `us-west-2` on 2026-11-04, where the only
 * DeepSeek profile is `us.deepseek.r1-v1:0`, and `GetFoundationModel` reports
 * `inferenceTypesSupported: [ON_DEMAND]` -- so it cannot be served as a
 * profile at all, global or geographic. Removed on 2026-11-04; see
 * `docs/bifrost-gateway.md`, "Inference residency".
 *
 * Kimi K3.1 replaced Kimi K3 on 2026-11-10 and GPT-6.2 Sol replaced GPT-6.1 Sol
 * on 2026-11-17, both as their vendor's successor. Claude Fable 5.2 was
 * proposed for Grok 4.7's slot and held back: the review that opened the set to
 * it asked for the Fable/Astra class to sit behind a tier of its own rather
 * than in the default eight, so Grok 4.7 also stays. Amazon Ergo 1.0 replaced
 * GLM 5.3 on 2026-12-01 in the same slot, and Kimi K3.2 Flash replaced Ergo
 * 1.0 on 2027-01-01: Ergo's chat path fails a multi-turn request once a
 * reasoning block is replayed (`docs/bifrost-gateway.md`, Risks), while K3.2
 * Flash scores higher on the Artificial Analysis Intelligence Index (44
 * against 35) at $0.36 / $1.44 against Ergo's $1.00 / $3.00, with Kimi K3.1
 * still holding the frontier open-weight slot. The class set stays at eight
 * either way, which
 * is the size the weekly review aims for. Opus 5.6 was removed on 2026-12-23:
 * it requires the account's data retention mode to be `aws_review`, and the
 * workbench account is at `inherit` -> `default`, so Opus 5.5 (which needs no
 * such agreement) is the Opus class served.
 *
 * `azure` carries two *specialised* models rather than chat classes: on
 * 2026-12-15 the GPT-6.2-Sol deployment was deprovisioned and the
 * `Microsoft-Decision-1.1` model took its place, deployed as `decision-1-1`
 * (Azure rejects `Microsoft` as a reserved word in a deployment name),
 * reachable on Bifrost's `/v1/decisions` route and not a stand-in for any served
 * chat class; and on 2026-12-16 `gpt-6-luna` (version `2026-09-22`, format
 * `OpenAI`) joined it, the only model Microsoft's Decisions API supports,
 * deployed as `gpt-6-luna`, listed under the classifier-only name
 * `gpt-6-luna-decisions` (pi's catalogue knows that name only as a classifier,
 * so pi registers it as a classifier rather than a chat model), and reachable
 * on the same gateway `/v1/decisions` route via Azure's `/openai/v1/decisions`.
 * Neither is one of the served chat
 * classes. They are listed here because `azure` is the gateway's third
 * configured provider and the class set is now what pins every provider in
 * `config.json`; the agreed set below is the chat fleet and these are the
 * non-chat entries.
 */
const SERVED_MODEL_CLASSES: Record<string, string[]> = {
  azure: ["decision-1-1", "gpt-6-luna"],
  bedrock: [
    "global.anthropic.claude-sonnet-5-6",
    "global.anthropic.claude-opus-5-5",
    "global.moonshotai.kimi-k3.1",
    "global.openai.gpt-6.2-sol",
    "global.openai.gpt-6.1-terra",
    "global.anthropic.claude-haiku-5-5",
    "global.xai.grok-4.7",
    "global.moonshotai.kimi-k3.2-flash",
  ],
  fireworks: [
    // Fireworks' documented US-only ids are
    // `accounts/fireworks/routers/<model>-us`
    // (https://docs.fireworks.ai/serverless/us-only-serverless.md).
    //
    // The dated `1214` release, not the undated
    // `.../deepseek-v4p1-flash-us`: the undated id is a separate model entry
    // (model library `createTime` 2026-09-10), not a version-tracking alias.
    // Fireworks tracks versions with `*-latest` aliases, and there is no
    // US-only `-latest` router, so naming the undated id would freeze the
    // gateway on the September release. Pinning the dated id means the next
    // release is a reviewed edit here, which is the trade this list makes on
    // purpose.
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
    // The US-only Spot router the role aliases resolve to; Spot is the same
    // model at 50% of Standard, US-only on the same endpoint.
    "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot",
  ],
};

/** The profile prefix every Bedrock entry must carry: `global.`, not `us.`. */
const SERVED_BEDROCK_PREFIX = "global.";

/** A US-only Fireworks router id, and nothing else: not a global model id. */
const US_FIREWORKS_ROUTER = /^accounts\/fireworks\/routers\/[a-z0-9.-]+-us$/;

/**
 * The one US-only Spot router this deployment allows. A Spot model id is still a
 * US-only router (`-us-spot`); the list is pinned to this one id so a global
 * `-spot` router or an unrelated Spot model cannot slip in as a fallback.
 */
const US_FIREWORKS_SPOT_ROUTER =
  "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot";

/** A US-only Fireworks router id, Standard or the allowed Spot router. */
const isUsOnlyFireworksRouter = (id: string): boolean =>
  US_FIREWORKS_ROUTER.test(id) || id === US_FIREWORKS_SPOT_ROUTER;

/**
 * The wire id a served model name is sent to the provider as: the alias's
 * `model_id` when the name is a key alias, the name itself otherwise. Residency
 * is a property of this id, not of the name a client sees (`routing` resolves
 * the alias after key selection, `core/bifrost.go` at v2.3.0, unchanged at v2.4.0).
 */
const wireId = (key: ProviderKey, name: string): string =>
  key.aliases?.[name]?.model_id ?? name;

const envReferences = (config: Config): string[] =>
  collectStrings(config).flatMap((value) => {
    const match = ENV_REFERENCE.exec(value);
    return match ? [match[1]] : [];
  });

/**
 * Reads one `NAME=(...)` array from `fill-secrets.sh`. The script is the source
 * of the key names, so this test fails on a rename in either direction rather
 * than carrying a second copy of the list.
 */
const fillSecretsArray = (name: string): string[] => {
  const source = fs.readFileSync(FILL_SECRETS_PATH, "utf8");
  const match = source.match(new RegExp(`^${name}=\\(\\n([\\s\\S]*?)\\n\\)`, "m"));
  assert.ok(match, `fill-secrets.sh has no ${name} array`);
  return match[1]
    .split("\n")
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter((line) => line.length > 0);
};

/**
 * Shapes that are a credential on sight. Kept narrow: a false positive is a
 * test that has to be argued with, and the generic rule below catches the
 * shapeless case.
 */
const SECRET_SHAPES: Array<[string, RegExp]> = [
  ["an sk- API key", /^sk-[A-Za-z0-9_-]{8,}$/],
  ["a Bifrost virtual key", /^sk-bf-/],
  ["an AWS access key id", /^(AKIA|ASIA)[0-9A-Z]{16}$/],
  ["a Slack token", /^xox[baprs]-/],
  ["a GitHub token", /^gh[pousr]_[A-Za-z0-9]{20,}$/],
  ["a JWT", /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./],
];

/**
 * A long unbroken alphanumeric run is what a generated secret looks like once
 * it is not a known prefix. URLs (`:`, `/`) and model names (`/`, `.`) are
 * deliberately excluded by the character class.
 */
const looksGenerated = (value: string): boolean =>
  !value.includes("/") && /^[A-Za-z0-9+=_-]{32,}$/.test(value);

const noSecretLiteral = (config: Config) => {
  for (const value of collectStrings(config)) {
    for (const [shape, pattern] of SECRET_SHAPES) {
      assert.ok(
        !pattern.test(value),
        `config.json contains a value shaped like ${shape}`,
      );
    }
    assert.ok(
      !looksGenerated(value),
      "config.json contains a long unbroken value that looks like a generated secret",
    );
  }
};


const allKeys = (value: unknown, out: string[] = []): string[] => {
  if (Array.isArray(value)) {
    for (const entry of value) allKeys(entry, out);
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out.push(key);
      allKeys(entry, out);
    }
  }
  return out;
};

describe("bifrost config.json", () => {
  it("is valid JSON and names the pinned upstream schema", () => {
    assert.doesNotThrow(() => JSON.parse(CONFIG_SOURCE));
    assert.equal(
      loadConfig().$schema,
      "https://www.getbifrost.ai/schema",
      "config.json must carry $schema so editors validate it",
    );
  });

  it("makes the file authoritative for the sections it declares", () => {
    // Present sections converge to the repo on redeploy; omitted sections
    // (item 14's teams/budgets/virtual keys) are left alone. That asymmetry is
    // why the governance test below asserts absence rather than emptiness.
    assert.equal(loadConfig().source_of_truth, "config.json");
  });

  it("declares both providers the plan requires, each with a key", () => {
    const config = loadConfig();
    for (const name of ["fireworks", "bedrock"]) {
      const configured = provider(config, name);
      assert.ok(configured.keys.length > 0, `${name} has no key`);
      for (const key of configured.keys) {
        assert.ok(key.name.length > 0, `${name} key has no name`);
        assert.ok(
          key.models.length > 0,
          `${name} key ${key.name} allows no models; v2 semantics read that as deny all`,
        );
        assert.ok(!key.models.includes("*"), `${name} must not allow "*"`);
        assert.ok(
          !key.models.some((model) => model.startsWith("regex:")),
          `${name} must name models, not regexes`,
        );
      }
    }
  });

  it("references every credential by a name the deployment actually provides", () => {
    const config = loadConfig();
    const filled = new Set([
      ...fillSecretsArray("HUMAN_KEYS"),
      ...fillSecretsArray("REQUIRED_KEYS"),
      // The task definition's own environment and the RDS-managed secret's ARN,
      // which are provided by `ecs.ts` rather than by the filler. The password
      // itself is not an `env.` reference any more: it is what the stores'
      // `password_command` prints.
      ...GATEWAY_PLAIN_ENV_NAMES,
    ]);
    const referenced = envReferences(config);
    assert.ok(referenced.length > 0, "config.json references no env vars");
    for (const name of referenced) {
      assert.ok(
        filled.has(name),
        `env.${name} is not a name the deployment provides (neither fill-secrets.sh nor the task definition); the reference would resolve to nothing`,
      );
    }

    // The eight keys the gateway container receives from `bifrost/gateway`:
    // the five the deployment has always had, and step 5 of
    // ` docs/foundry-backup-provider.md`'s three `AZURE_*` names.
    for (const name of [
      "BIFROST_ENCRYPTION_KEY",
      "BIFROST_ADMIN_USERNAME",
      "BIFROST_ADMIN_PASSWORD",
      "BIFROST_SETUP_TOKEN",
      "FIREWORKS_API_KEY",
      "AZURE_CLIENT_ID",
      "AZURE_CLIENT_SECRET",
      "AZURE_TENANT_ID",
    ]) {
      assert.ok(
        referenced.includes(name),
        `config.json no longer references env.${name}`,
      );
    }

    // The encryption key must be a reference, never a passphrase in git.
    assert.equal(config.encryption_key, "env.BIFROST_ENCRYPTION_KEY");

    // And the password is not a reference at all any more. Both stores resolve
    // it with a `password_command` (step 6 of
    // `docs/bifrost-zero-downtime-deploys.md`), because an injected
    // `PG_PASSWORD` is read once at process start and an RDS rotation left the
    // running gateway on the previous value.
    assert.ok(
      !referenced.includes(PG_PASSWORD_ENV_NAME),
      "config.json must not resolve env.PG_PASSWORD; the stores resolve the password per connection",
    );
  });

  it("contains no literal that looks like a key or a token", () => {
    noSecretLiteral(loadConfig());
  });

  it("arms the one-time first-run claim with a setup token reference", () => {
    // Phase 2 item 11. At the pinned tag the setup token is a *top-level*
    // `setup_token` (`transports/config.schema.json`: literal, `env.NAME` or
    // `vault.path`), and `resolveSetupToken` in
    // `transports/bifrost-http/lib/config.go` falls back to the
    // `BIFROST_SETUP_TOKEN` environment variable. Both point at the same
    // Secrets Manager key, so the claim works whether or not item 10's
    // `BIFROST_CONFIG` injection has landed yet.
    //
    // Without it, a fresh instance with no admin account answers every /api
    // call with 403 and its setup page cannot be completed by anyone: the
    // bootstrap path this deployment is claimed through is simply absent.
    // Afterwards it is not a bearer token — automation signs in as the admin
    // account — but it still has to exist for the claim and for a restore.
    const config = loadConfig();
    assert.equal(
      config.setup_token,
      "env.BIFROST_SETUP_TOKEN",
      "config.json must resolve the setup token from env.BIFROST_SETUP_TOKEN, never carry it",
    );
    // It is top-level at the pinned tag; nesting it under governance would be
    // ignored, which reads as configured while leaving the API locked.
    assert.ok(
      !("setup_token" in (config.governance ?? {})),
      "setup_token is a top-level key at the pinned tag, not governance.setup_token",
    );
    // And the reference has to be one the script actually writes, which is the
    // same guarantee the loop above enforces for every other reference.
    assert.ok(
      fillSecretsArray("REQUIRED_KEYS").includes("BIFROST_SETUP_TOKEN"),
      "fill-secrets.sh does not write BIFROST_SETUP_TOKEN, so the reference would resolve to nothing",
    );
  });

  it("authenticates Bedrock as the ECS task role, with no stored credentials", () => {
    const config = loadConfig();
    const bedrock = provider(config, "bedrock");
    for (const key of bedrock.keys) {
      assert.equal(
        key.value,
        "",
        `bedrock key ${key.name} carries a value; the task role is the credential`,
      );
      assert.ok(
        key.bedrock_key_config,
        `bedrock key ${key.name} has no bedrock_key_config, so it has no region`,
      );
      assert.equal(
        key.bedrock_key_config.region,
        REGION,
        "the Bedrock key must sign in the region the task runs in",
      );
      for (const forbidden of [
        "access_key",
        "secret_key",
        "session_token",
        "role_arn",
        "external_id",
      ]) {
        assert.ok(
          !(forbidden in key.bedrock_key_config),
          `bedrock key ${key.name} sets ${forbidden}; inherited IAM role is the only supported auth here`,
        );
      }
    }
  });

  it("serves every model from a global Bedrock profile or a US-only Fireworks router", () => {
    const config = loadConfig();

    // The two providers are on opposite rules, and this test is where the
    // difference is enforced rather than described.
    //
    // Bedrock: every served id is a `global.` cross-region inference profile.
    // No `us.` profile and no bare foundation-model id, which is not a profile
    // at all and which several of these models cannot be invoked as. The
    // reason is cost, not residency; it is recorded in
    // `docs/bifrost-gateway.md`, "Inference residency".
    const served = provider(config, "bedrock").keys.flatMap((key) => key.models);
    assert.ok(served.length > 0, "the bedrock key serves no models; empty is deny-by-default");
    for (const value of collectStrings(config)) {
      if (value.startsWith("global.") || value.startsWith("us.")) {
        assert.ok(
          served.includes(value) ||
            WORKBENCH_MODELS.some((model) => model.invokeId === value),
          `config.json carries "${value}", which is an inference profile that is neither served here nor named in utils/bedrock-models.ts`,
        );
      }
    }
    for (const key of provider(config, "bedrock").keys) {
      for (const model of key.models) {
        assert.ok(
          model.startsWith(SERVED_BEDROCK_PREFIX),
          `bedrock model ${model} is not a global. inference profile; the gateway serves global. profiles only`,
        );
        assert.ok(
          !model.startsWith("us."),
          `bedrock model ${model} is a us. geo profile; the account permits only global. profiles`,
        );
      }
    }

    // Fireworks is unchanged and stays strict: every served name resolves on
    // the wire to a US-only router id.
    for (const key of provider(config, "fireworks").keys) {
      for (const model of key.models) {
        assert.ok(
          isUsOnlyFireworksRouter(wireId(key, model)),
          `fireworks model ${model} is sent as ${wireId(key, model)}, which is not a US-only router id; use accounts/fireworks/routers/<model>-us or the allowed -us-spot id`,
        );
      }
      // An alias that is not served is dead config, and one whose target is not
      // a router would be a way to reach a global model by a harmless-looking name.
      for (const [name, alias] of Object.entries(key.aliases ?? {})) {
        assert.ok(key.models.includes(name), `alias ${name} is not in the key's models, so it is never served`);
        assert.ok(
          isUsOnlyFireworksRouter(alias.model_id),
          `alias ${name} points at a non-US id ${alias.model_id}`,
        );
      }
    }
  });

  it("points Fireworks at the US-only endpoint", () => {
    const config = loadConfig();
    // The provider defaults `network_config.base_url` to
    // https://api.fireworks.ai/inference (the global endpoint), so leaving it
    // unset is what a global request looks like in this file. Setting it is the
    // control; the path matches the default so every request path the provider
    // appends (`/v1/chat/completions`, `/v1/messages`) still resolves.
    const baseUrl = provider(config, "fireworks").network_config?.base_url;
    assert.equal(
      baseUrl,
      "https://us.api.fireworks.ai/inference",
      "the Fireworks provider must point at the US-only endpoint",
    );
    assert.equal(
      new URL(baseUrl as string).host,
      "us.api.fireworks.ai",
      "the Fireworks endpoint must be the US-only host, not the global api.fireworks.ai",
    );

    // No other provider may carry an endpoint override: one that did would be
    // an endpoint no decision in this repo covers. Bedrock's endpoint is the
    // region in `bedrock_key_config`, and a global profile is still invoked
    // from that source region.
    for (const [name, configured] of Object.entries(config.providers ?? {})) {
      if (name === "fireworks") continue;
      assert.ok(
        configured.network_config?.base_url === undefined,
        `${name} carries a base_url override; only the Fireworks endpoint is a reviewed decision`,
      );
    }
  });

  it("waits longer than a thinking model takes to answer, and retries a transient failure", () => {
    const config = loadConfig();

    // The provider default is 120s of silence on a stream, and on 2026-12-07 that
    // default was what returned 475 `500`s in a week: every one of them sat at
    // 120.6s on an Anthropic-shaped request that had simply not started talking
    // yet, logged against `stream idle timeout: no data received within
    // configured window`. A reasoning model at high effort routinely thinks for
    // longer than two minutes. The ALB already waits an hour for the first byte
    // (`ALB_IDLE_TIMEOUT_SECONDS`), so the gateway's own budget was the binding
    // constraint and the one thing sized wrong.
    //
    // This is a timeout, not a fix for a slow model: 300s is chosen to clear the
    // observed distribution (the failures clustered at exactly 120s) without
    // letting a genuinely dead stream hold an ECS task slot for the full ALB
    // budget. `default_request_timeout_in_seconds` is the non-streaming bound and
    // the wait for response headers, so it is the more generous of the two.
    //
    // `max_retries` was absent outright, which made every transient upstream
    // fault a user-visible error even when the same request would have succeeded
    // a second later. Two attempts with a bounded backoff is the smallest change
    // that stops a blip from costing a turn.
    for (const name of ["bedrock", "fireworks"]) {
      const network = provider(config, name).network_config;
      assert.ok(network, `${name} carries no network_config, so it takes the 120s stream default`);

      assert.ok(
        (network.stream_idle_timeout_in_seconds ?? 120) >= 300,
        `${name} allows ${network.stream_idle_timeout_in_seconds ?? 120}s of stream silence; a reasoning model can exceed that before its first token`,
      );
      // The upstream schema caps this at 3600, so the header wait can never be
      // longer than the ALB's own idle timeout and must not be shorter than the
      // stream budget it fronts.
      assert.ok(
        (network.default_request_timeout_in_seconds ?? 0) >= network.stream_idle_timeout_in_seconds!,
        `${name} waits less for response headers than for stream silence, which inverts the order the two cover`,
      );
      assert.ok(
        (network.default_request_timeout_in_seconds ?? 0) <= 3600,
        `${name} asks for a header wait past the ALB's idle timeout, so the load balancer would answer first`,
      );
      // Zero is a valid value and it means no retry, which is the state this test
      // exists to prevent.
      assert.ok((network.max_retries ?? 0) >= 1, `${name} does not retry a transient upstream failure`);
      assert.ok(
        network.retry_backoff_initial! >= 100 && network.retry_backoff_max! > network.retry_backoff_initial!,
        `${name} has an unbounded or inverted retry backoff`,
      );
    }
  });

  // This is now an exact match in both directions, and that is the change this
  // PR makes. It used to allow the IAM list to be wider than what the gateway
  // serves, because `bedrockInvokeResources()` also carried each entry's
  // outgoing `us.` profile and the bare foundation-model id, and `WorkbenchAccess`
  // held the same grant as a person's direct path. Neither is true any more:
  // the resources name exactly the `global.` profiles the gateway serves, and
  // the subscription script is the only other reader of the list and works from
  // the foundation-model ids rather than from these ARNs. A model reachable
  // through IAM that no key can ask for is dead weight at best; a model a key
  // can ask for that IAM refuses is an outage. Equality is the only shape that
  // makes both impossible.
  it("lists exactly the Bedrock profiles the task role's IAM allows", () => {
    const config = loadConfig();
    const configured = provider(config, "bedrock").keys.flatMap((key) => key.models);

    // `taskRolePolicyDocument(bedrockInvokeResources())` in the ECS module is
    // built from `utils/bedrock-models.ts`, so anything here without a matching
    // resource is an AccessDenied.
    const globalProfiles = [
      ...new Set(
        WORKBENCH_MODELS.filter((model) =>
          model.invokeId.startsWith(SERVED_BEDROCK_PREFIX),
        ).map((model) => model.invokeId),
      ),
    ].sort();

    assert.deepEqual(
      [...configured].sort(),
      globalProfiles,
      "config.json's Bedrock models drifted from the global. profiles in utils/bedrock-models.ts; a missing one is a class the fleet cannot reach",
    );

    // The policy's inference-profile ARNs, which is the half a key can reach.
    // Equality, not a subset: the model allowlist is the resource list.
    const resources = bedrockInvokeResources();
    const permittedProfiles = resources
      .filter((resource) => resource.includes(":inference-profile/"))
      .map((resource) => resource.slice(resource.lastIndexOf("/") + 1))
      .sort();
    assert.deepEqual(
      permittedProfiles,
      [...configured].sort(),
      "the task role's inference-profile resources drifted from the models the gateway serves; that is the allowlist in both directions",
    );
    for (const model of configured) {
      assert.ok(
        resources.some(
          (resource) =>
            resource.includes(":inference-profile/") &&
            resource.endsWith(`/${model}`),
        ),
        `${model} has no inference-profile IAM resource in bedrockInvokeResources()`,
      );
    }
    // And no `us.` geo profile survives there at all. The 2026-11-04 rollover
    // used `transitionalInvokeIds` to permit each entry's outgoing `us.`
    // profile; that field is gone, and this is where a reintroduction would
    // show up.
    assert.equal(
      resources.some((resource) => resource.includes(":inference-profile/us.")),
      false,
      "the task role permits a us. geo inference profile; only the global. profile of each model is served or granted",
    );
  });

  it("serves exactly the agreed model classes, per provider", () => {
    const config = loadConfig();
    for (const [name, expected] of Object.entries(SERVED_MODEL_CLASSES)) {
      // Classes are what the names resolve to on the wire, so an alias is the
      // same class as its router and not a ninth one.
      const configured = [
        ...new Set(
          provider(config, name).keys.flatMap((key) =>
            key.models.map((model) => wireId(key, model)),
          ),
        ),
      ];
      assert.deepEqual(
        [...configured].sort(),
        [...expected].sort(),
        `${name}'s classes drifted from the agreed set; a class added is a residency and cost decision and one removed is a class the fleet loses`,
      );
    }
    // And no provider outside those decided on: every provider in the file is
    // one whose classes this test pins, or one declared unmanaged by decision.
    // Since 2026-12-15 `azure` is in `SERVED_MODEL_CLASSES` (the specialised
    // Decision-1.1 model), and `UNMANAGED_PROVIDERS` is empty; the check stays
    // generic so it still catches a provider added with no decision behind it.
    const unmanaged = new Set<string>(UNMANAGED_PROVIDERS);
    for (const name of Object.keys(config.providers ?? {})) {
      assert.ok(
        name in SERVED_MODEL_CLASSES || unmanaged.has(name),
        `${name} is a provider config.json declares with no decision behind it: neither a class set in SERVED_MODEL_CLASSES nor a member of UNMANAGED_PROVIDERS`,
      );
    }
    // And every provider the model decision covers is still in the file, in
    // both directions, so a deletion cannot shrink the served set silently.
    for (const name of Object.keys(SERVED_MODEL_CLASSES)) {
      assert.ok(
        name in (config.providers ?? {}),
        `config.json no longer declares the ${name} provider`,
      );
    }
  });

  it("declares azure as a configured provider serving the decision deployments", () => {
    // The provider exists, carries the Entra service-principal credential and
    // names exactly the deployments `utils/foundry-models.ts` creates. Since
    // 2026-12-15 it is a managed provider too (see `vk-mint-template.json`), so
    // the old `isUnmanagedProvider("azure")` assertion is gone: `azure` is no
    // longer in `UNMANAGED_PROVIDERS`.
    const config = loadConfig();
    assert.equal(isUnmanagedProvider("azure"), false, "azure is a managed provider now; the template gives every key a $100/mo azure entry");
    const azure = provider(config, "azure");
    assert.ok(azure.keys.length > 0, "the azure provider has no key, so it serves nothing");

    for (const key of azure.keys) {
      // `validateKey` at the pinned tag refuses an Azure key with no
      // `azure_key_config`, and one whose endpoint resolves to the empty
      // string. Both would be a boot failure rather than a request failure.
      const azureKeyConfig = key.azure_key_config;
      assert.ok(azureKeyConfig, `azure key ${key.name} has no azure_key_config, so Bifrost refuses it at boot`);

      // The endpoint is a literal, deliberately: it is a `SecretVar` that
      // accepts one, it is a public hostname, and putting it in `config.json`
      // keeps the gateway secret to the three credentials (plan §7.2).
      assert.equal(
        azureKeyConfig.endpoint,
        "https://goodparty-foundry.services.ai.azure.com",
        "the Azure endpoint must be the Foundry account's own resource host, as a literal in this reviewed file",
      );
      assert.match(
        String(azureKeyConfig.endpoint),
        /^https:\/\/[a-z0-9-]+\.services\.ai\.azure\.com$/,
        "the endpoint must be a bare https origin: the adapter appends /openai/v1 itself",
      );

      // The credential is the Entra service principal (§7.2), and each of its
      // three parts is a reference rather than a value. The client secret is
      // *only* a reference — the one value of the three that must never appear
      // in this file.
      for (const [field, envName] of [
        ["client_id", "AZURE_CLIENT_ID"],
        ["client_secret", "AZURE_CLIENT_SECRET"],
        ["tenant_id", "AZURE_TENANT_ID"],
      ] as const) {
        assert.equal(
          azureKeyConfig[field],
          `env.${envName}`,
          `azure_key_config.${field} must resolve env.${envName}; a literal here is a credential in git`,
        );
      }
      // The key's own `value` is the API-key auth path, and it is set to the
      // client-secret *reference* on purpose rather than left empty. It is
      // non-empty so the adapter never falls through to
      // `DefaultAzureCredential`: the `env.AZURE_CLIENT_SECRET` reference
      // resolves to the service principal's secret, so the credential path is
      // the explicit one. Measured on the pinned image with the sentinel in
      // place, that path fails with `AADSTS90002` from Entra rather than
      // reaching for an ambient credential, and a virtual key with no `azure`
      // entry never gets that far at all (`provider_blocked`).
      // `disableLocalAuth: true` on the account is what closes API-key auth,
      // so this reference is a credential path and not a bypass: the same
      // secret, resolved the same way, through the Entra flow.
      assert.equal(
        key.value,
        "env.AZURE_CLIENT_SECRET",
        "the azure key's value is the service principal's secret reference, not a literal",
      );

      // The deployment names the gateway sends to Azure come from the module
      // that creates them, so the gateway cannot name a deployment the Pulumi
      // program did not build. Like the Fireworks key, the listed name is the
      // model's catalogue name and the alias's `model_id` is the wire id
      // (the deployment name), so /v1/models keeps the datasheet row. For
      // `Microsoft-Decision-1.1` is aliased to `decision-1-1` because Azure
      // rejects `Microsoft` as a reserved word in a deployment name.
      // `gpt-6-luna` is listed under `gpt-6-luna-decisions`, a name pi's
      // catalogue knows only as a classifier, and aliased to the `gpt-6-luna`
      // deployment so pi registers it as a classifier rather than a chat model;
      // the alias's `model_name` keeps the priced `azure/gpt-6-luna` datasheet
      // row.
      const wireIds = key.models.map((model) => wireId(key, model));
      assert.deepEqual(
        [...wireIds].sort(),
        [...foundryDeploymentNames()].sort(),
        "the azure key's deployments drifted from FOUNDRY_DEPLOYMENTS: a wire id here is a deployment that exists, and one missing is a class the fallback cannot reach",
      );
      assert.deepEqual(
        [...key.models].sort(),
        ["Microsoft-Decision-1.1", "gpt-6-luna-decisions"],
        "the azure key's served model names drifted from the two specialised decisions models",
      );
      const expectedAliases: Record<string, { model_id: string; model_name: string }> = {
        "Microsoft-Decision-1.1": {
          model_id: "decision-1-1",
          model_name: "Microsoft-Decision-1.1",
        },
        "gpt-6-luna-decisions": {
          model_id: "gpt-6-luna",
          model_name: "gpt-6-luna",
        },
      };
      for (const model of key.models) {
        const alias = key.aliases?.[model];
        assert.ok(alias, `azure model ${model} has no alias, so it would be priced and listed bare`);
        const expected = expectedAliases[model];
        assert.ok(expected, `azure model ${model} has no expected alias mapping`);
        assert.equal(
          alias.model_id,
          expected.model_id,
          `azure alias ${model} must send the ${expected.model_id} deployment name to Azure`,
        );
        assert.equal(
          alias.model_name,
          expected.model_name,
          `azure alias ${model} must name the canonical model the datasheet prices`,
        );
      }
      assert.ok(
        key.models.length > 0,
        "an empty model list is deny-by-default in v2 semantics, so the provider would serve nothing",
      );
    }
  });

  it("reaches Fireworks with the key fill-secrets.sh writes", () => {
    const config = loadConfig();
    const fireworks = provider(config, "fireworks");
    for (const key of fireworks.keys) {
      assert.equal(
        key.value,
        "env.FIREWORKS_API_KEY",
        `fireworks key ${key.name} must reference env.FIREWORKS_API_KEY`,
      );
    }
    assert.ok(
      fireworks.keys.some((key) =>
        key.models.some(
          (model) =>
            wireId(key, model) ===
            "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
        ),
      ),
      "the fleet's Fireworks model is no longer allowed; add the replacement in the same change",
    );
    // The 1017 release this set replaced on 2026-12-15 is no longer served, so a
    // list that still names it is the revert this assertion catches. The
    // class-set test above pins the dated id; this one names the failure as
    // "back on the previous release" rather than only "no Fireworks model".
    assert.ok(
      !fireworks.keys.some((key) =>
        key.models.some(
          (model) =>
            wireId(key, model) ===
            "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
        ),
      ),
      "the Fireworks list is back on the 1017 release, which 1214 replaced on 2026-12-15",
    );
  });

  it("turns on Bedrock prompt caching for clients that send no markers", () => {
    // Zero cache reads on Bedrock Claude sessions through the gateway is the
    // bug this block fixes. Bifrost never injects a marker on its own
    // (`PromptCacheInjectionEnabled`, `core/providers/utils/promptcache.go`), so
    // without a provider `prompt_cache` block a harness that sends no
    // `cache_control` gets no Bedrock `cachePoint` and pays the fresh-input
    // rate on every turn of an agent loop.
    //
    // Shape checked against `transports/config.schema.json` at the pinned tag
    // (`prompt_cache`, `cache_control_injection_point`) and the page at
    // docs.getbifrost.ai/features/prompt-caching: `auto_inject` stays true
    // because points REPLACE the default first-block strategy rather than
    // merely adding to it, and a point may set role, index or both.
    const promptCache = provider(loadConfig(), "bedrock").prompt_cache;
    assert.ok(promptCache, "the bedrock provider has no prompt_cache block, so no cache point is ever injected");
    assert.equal(promptCache.auto_inject, true);
    // The 1h TTL is deliberately absent: it doubles the cache-write cost, and
    // an agent loop's turns are seconds apart, not minutes.
    assert.equal(promptCache.ttl, undefined);
    const points = promptCache.cache_control_injection_points;
    assert.ok(points && points.length > 0, "bedrock names no injection points");
    // The two markers an agent loop wants: the system prompt (the prefix every
    // turn replays) and the last message (everything up to the newest turn).
    assert.deepEqual(points, [
      { location: "message", role: "system" },
      { location: "message", index: -1 },
    ]);
    // Bedrock's four-marker ceiling, and the budget a role-only point spends
    // in one go, is why neither point is bare: `role: "user"` alone would
    // mark every user turn.
    assert.ok(points.length <= 4, "more than four points exceeds the Anthropic/Bedrock marker ceiling");
    for (const point of points) {
      assert.equal(point.location, "message", "only message targets are supported at the pinned tag");
      assert.ok(
        point.role !== undefined || point.index !== undefined,
        "a point with neither role nor index matches nothing",
      );
    }
  });

  it("leaves Fireworks without prompt_cache, because Fireworks caches the prefix server-side", () => {
    // Not an omission: Fireworks' serverless endpoint caches a repeated request
    // prefix automatically, so there is no marker to place and nothing for
    // Bifrost to inject. A block here would at best be a no-op and at worst
    // spend a marker whose write premium is billed for nothing.
    assert.equal(
      provider(loadConfig(), "fireworks").prompt_cache,
      undefined,
      "fireworks caches prefixes implicitly; a prompt_cache block there is a no-op that reads like a fix",
    );
  });

  it("keeps both stores in the RDS instance, not in the container", () => {
    // The reason the admin account kept disappearing: with no `config_store`
    // the gateway creates a SQLite file inside the container, and a task
    // replacement - every deploy - takes it with it. Phase 2 item 10 puts both
    // stores in item 7's Postgres instance, which is the one durable piece of
    // state this deployment has.
    const config = loadConfig();
    for (const name of ["config_store", "logs_store"] as const) {
      const store = config[name];
      assert.ok(store, `config.json has no ${name}`);
      assert.equal(store.enabled, true, `${name} is disabled`);
      assert.equal(store.type, "postgres", `${name} is not Postgres`);
      const connection = store.config;
      assert.ok(connection, `${name} has no config`);
      // Every connection field is a reference: the values live in the task
      // definition, sourced from rds.ts, so a connection string cannot drift
      // in a JSON file nobody diffs against the database. The password is the
      // exception in shape, not in spirit: it is a `password_command`, not a
      // `password`, because the value has to be resolved per physical
      // connection.
      assert.equal(connection.host, "env.PG_HOST");
      assert.equal(connection.port, "env.PG_PORT");
      assert.equal(connection.user, "env.PG_USER");
      assert.equal(connection.db_name, "env.PG_DATABASE");
      assert.ok(
        !("password" in connection),
        `${name}.config.password must be absent: the schema's oneOf makes password and password_command exclusive`,
      );
      // The instance is private and in the same VPC, but RDS still requires
      // TLS for the master credential; `require` is the plan's value.
      assert.equal(connection.ssl_mode, "require");
      // A connection string must not be spelled as a literal.
      for (const field of ["host", "user", "db_name"]) {
        assert.ok(
          String(connection[field]).startsWith("env."),
          `${name}.config.${field} is a literal; it belongs in the task definition`,
        );
      }
      // And the command is the executable the derived image installs, with the
      // TTL that bounds how long a rotated-away password can be reused and the
      // timeout that bounds one resolution. The timeout is 30s, not the pinned
      // tag's 10s default: a cold `aws-cli` start on the task's ~1 vCPU is not
      // the same measurement as a warm one on a build machine, and a timeout
      // here fails store init and exits Bifrost. The budget is in the timeout
      // test below, held against the health check's start period.
      const command = connection.password_command as Record<string, unknown>;
      assert.ok(command, `${name} has no password_command`);
      assert.deepEqual(Object.keys(command).sort(), [
        "cache_ttl",
        "command",
        "timeout",
      ]);
      assert.equal(command.command, BIFROST_PG_PASSWORD_CONTAINER_PATH);
      assert.equal(command.timeout, "30s");
      assert.equal(command.cache_ttl, "60s");
      // The two must be a Go duration: the schema's pattern is
      // `^[1-9][0-9]*(ns|us|µs|ms|s|m|h)$`, and Bifrost parses it with
      // `time.ParseDuration`.
      for (const field of ["timeout", "cache_ttl"]) {
        assert.match(String(command[field]), /^[1-9][0-9]*(ns|us|µs|ms|s|m|h)$/);
      }
      // The TTL is what heals a rotation without a restart, so it has to stay
      // well under the rotation interval. RDS's default rotation is every seven
      // days; a minute is three orders of magnitude shorter and is the pinned
      // tag's own default.
      assert.ok(
        Number(String(command.cache_ttl).replace("s", "")) <= 300,
        "cache_ttl must stay well below the rotation interval, or a rotated password fails connections until it expires",
      );
    }
    // Retention is explicit rather than defaulted, per "Persistence, backup and
    // upgrade": a log store that never prunes is the one value certainly wrong.
    assert.equal(config.logs_store?.retention_days, 90);
  });

  it("moves both stores to the password command in one change, never one", () => {
    // The schema makes `password` and `password_command` a mutually exclusive
    // `oneOf` per store (`transports/config.schema.json` at
    // `transports/v2.4.0`: `config_store.config.anyOf[1].then` and
    // `logs_store.config.oneOf[1].then`, each with
    // `additionalProperties: false`), so a half-migrated config is a validation
    // error rather than two stores disagreeing about the password. Moving one
    // and not the other would also leave one store on a credential that a
    // rotation can strand.
    const config = loadConfig();
    const stores = [config.config_store, config.logs_store] as PostgresStore[];
    for (const store of stores) {
      assert.ok(store, "config.json is missing a store");
      const connection = store.config as Record<string, unknown>;
      assert.ok("password_command" in connection, "a store is still on `password`");
      assert.ok(
        !("password" in connection),
        "`password` and `password_command` are exclusive in the schema; both must be absent or exactly one present",
      );
    }
    assert.deepEqual(
      config.config_store?.config?.password_command,
      config.logs_store?.config?.password_command,
      "the two stores must resolve the credential the same way; two pools resolving it differently is the disagreement this removes",
    );
  });

  it("turns on the client controls the plan calls data-boundary controls", () => {
    const client = loadConfig().client;
    assert.ok(client, "config.json has no client block");
    // Inference auth is mandatory: a gateway that forwards anonymous traffic
    // to a provider key is worse than no gateway.
    assert.equal(client.enforce_auth_on_inference, true);
    // Content logging is off, and the per-request header cannot turn it back
    // on. Metadata logging and its retention stay explicit.
    assert.equal(client.disable_content_logging, true);
    assert.equal(client.allow_per_request_content_storage_override, false);
    assert.equal(client.enable_logging, true);
    assert.equal(client.log_retention_days, 90);
    // x-bf-direct-key would bypass the virtual-key credential model.
    assert.equal(client.allow_direct_keys, false);
    assert.ok(
      (client.allowed_origins as string[]).includes(`https://${BIFROST_HOSTNAME}`),
      "allowed_origins must name the gateway's own public origin",
    );
  });

  it("turns Bifrost's own dashboard auth off and leaves item 14's governance entities absent", () => {
    // The decided shape: oauth2-proxy plus the email allowlist is the only gate
    // a human meets, so the shared OSS admin login is off. The admin account
    // is still provisioned from this block at boot (`loadAuthConfig` hashes the
    // password and writes the account), which is the state a store with auth
    // disabled is in: it needs proof of operator control before anyone turns
    // auth back on, and the setup token above is that proof.
    //
    // The references stay even though nothing authenticates with them today:
    // dropping them would make re-enabling auth a config-shape change as well
    // as a decision, and the account would have no credential to be re-enabled
    // with.
    const governance = loadConfig().governance;
    assert.ok(governance, "config.json has no governance block");
    const auth = governance.auth_config;
    assert.ok(auth, "governance has no auth_config");
    assert.equal(auth.is_enabled, false);
    assert.equal(auth.admin_username, "env.BIFROST_ADMIN_USERNAME");
    assert.equal(auth.admin_password, "env.BIFROST_ADMIN_PASSWORD");
    // The schema marks this deprecated and ignored (v2.3.0 through v2.4.0); the client flag is
    // the control, and setting both would suggest the file can override it.
    assert.ok(
      !("disable_auth_on_inference" in auth),
      "governance.auth_config.disable_auth_on_inference is deprecated and ignored at the pinned tag",
    );

    // Item 14 adds the engineering team, its budget and the first virtual
    // keys. Under source_of_truth: "config.json" a *present* empty array is
    // authoritative and prunes stored rows, so the structure is ready but
    // absent, not empty.
    for (const section of [
      "virtual_keys",
      "budgets",
      "teams",
      "rate_limits",
    ] as const) {
      assert.ok(
        !(section in governance),
        `governance.${section} belongs to item 14; an empty section here would prune rows created later`,
      );
    }
  });

  // ---------------------------------------------------------------------------
  // Fireworks model metadata. docs/bifrost-fireworks-model-metadata.md
  // ---------------------------------------------------------------------------

  it("does not invent per-model metadata keys the pinned tag would ignore", () => {
    // There is no per-model metadata key on a provider or a key: the Fireworks
    // adapter builds /v1/models from the key's `models` and `aliases` alone, and
    // enrichment reads the catalog. A key like these would parse, do nothing,
    // and look like a fix. See the findings document.
    //
    // Since v2.7.0 there *is* a way to assert a window or a cap from a file —
    // the root-level `datasheet_overrides` block — and this deployment
    // deliberately does not use it: a file entry is applied and then stands,
    // which cannot express retiring an entry once upstream agrees, and the
    // gateway file is a boot document with its own byte budget rather than the
    // place for a per-model assertion. The committed metadata lives in
    // `model-metadata-overrides.json` and is applied
    // by the reconciler instead (`model-metadata.test.ts`,
    // `docs/bifrost-reconciler.md` "Committed model metadata"). A `pricing` key
    // on a model or a key is still nothing at any tag, which is what the scan
    // below is for.
    //
    // `framework` is excluded because it is the opposite case: it is upstream's
    // own section (the schema's `framework` → `$defs/pricing_config`), it sits
    // at the root rather than on a model or a key, and the gateway reads it at
    // boot (`ResolveFrameworkPricingConfig`). Its `pricing` key is the section's
    // name there, not a per-model price table invented here — which is the
    // thing this test is about, so the scan stays on the rest of the file.
    const { framework: _framework, ...rest } = loadConfig() as Record<
      string,
      unknown
    >;
    const forbidden = new Set([
      "context_length",
      "context_window",
      "max_input_tokens",
      "max_output_tokens",
      "model_metadata",
      "model_info",
      "pricing",
    ]);
    for (const key of allKeys(rest)) {
      assert.ok(
        !forbidden.has(key),
        `config.json carries "${key}", which Bifrost ${BIFROST_UPSTREAM_TAG} does not read for model metadata`,
      );
    }
  });

  it("asks the gateway to re-read the pricing datasheet hourly, not daily", () => {
    // The incident this section exists for: a model row added to the datasheet
    // after a task booted used to wait up to 24 hours, because
    // `DefaultSyncInterval` is a day and the fetch happens at boot and then on
    // that interval. `framework.pricing.pricing_sync_interval` is the knob
    // (`transports/config.schema.json`, `$defs/pricing_config`: minimum 3600,
    // default 86400), and 3600 is the floor because the sync worker's tick is
    // also an hour — a smaller number would parse and change nothing.
    //
    // The file is not the whole fix and this test does not claim it is: the
    // database row wins over the file (`ResolveFrameworkPricingConfig`, "DB >
    // config.json > built-in defaults"), so the value reaches a running gateway
    // through the reconciler's `PUT /api/config`
    // (`config-convergence-core.ts`). Both halves are asserted, here and there.
    const config = loadConfig() as {
      framework?: { pricing?: { pricing_sync_interval?: number } };
    };
    assert.equal(
      config.framework?.pricing?.pricing_sync_interval,
      3600,
      "config.json must set framework.pricing.pricing_sync_interval to the schema's one-hour floor",
    );
  });

  it("keeps the findings document honest about the Bifrost tag it was verified against", () => {
    // The statements in docs/bifrost-fireworks-model-metadata.md are facts about
    // one tag's source. A bump has to re-check them (the catalog may gain the
    // router ids, or the Fireworks adapter may start passing metadata
    // through), so the document names the tag and this fails when the pin moves.
    const doc = fs.readFileSync(
      path.resolve(__dirname, "../../docs/bifrost-fireworks-model-metadata.md"),
      "utf8",
    );
    assert.ok(
      doc.includes(`Verified against: transports/${BIFROST_UPSTREAM_TAG}`),
      `docs/bifrost-fireworks-model-metadata.md was verified against a different tag than ${BIFROST_UPSTREAM_TAG}; re-check it and the alias before bumping`,
    );
  });

  it("lists the Fireworks model under a catalog name, so /v1/models carries its context window and price", () => {
    // /v1/models enriches each entry from the datasheet by the *listed name*,
    // then by the alias's wire id (`enrichListModelsResponse`,
    // transports/bifrost-http/handlers/inference.go at v2.4.0). A name served
    // raw is priced from its own id, and the datasheet has no row for a router
    // id, so the router's own entry would be bare (128K, $0 in pi). Listing the
    // model under a catalog name with the router as the alias target gives pi
    // one enriched entry while requests still go to the router.
    //
    // For 1214 the datasheet has no row under either name yet (checked
    // 2026-12-15: proxied `huggingface/fireworks-ai` and `openrouter` rows only),
    // so the enrichment comes from `model-metadata-overrides.json`: context
    // 1,048,576, output 393,216, $0.1875/M in, $0.75/M out, $0.00375/M cached
    // input (the published 2026-12-18 US row, 1.25x not 1.5x). 1M in + 1M out
    // through the alias costs $0.9375.
    // `model-metadata.test.ts` ties that entry to this name.
    const key = provider(loadConfig(), "fireworks").keys[0];
    const alias = key.aliases?.["accounts/fireworks/models/deepseek-v4p1-flash-1214-us"];
    assert.ok(alias, "the catalog-named alias is missing; /v1/models would list only the bare router entry");
    assert.equal(alias.model_id, "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us");
    assert.ok(
      key.models.includes("accounts/fireworks/models/deepseek-v4p1-flash-1214-us"),
      "the alias name must be in the key's models: key selection checks the requested name, and the listing is built from this list",
    );
    // model_name is what request cost resolves first, so the logged price is
    // the catalog name's own US-only row rather than $0.
    assert.equal(alias.model_name, "accounts/fireworks/models/deepseek-v4p1-flash-1214-us");
  });

  it("serves every Fireworks name as an alias with a model_name, and every non-catalog name beside an enriched sibling", () => {
    // Two silent failures, both with the entry present and requests working:
    // - a name served raw (not an alias) is priced from its own id, which has no
    //   catalog row, so it logs at \$0 and lists with no context window or price;
    // - a role alias lists bare too, because /v1/models enriches by the listed
    //   name and then the alias target, and neither has a row for it. That one
    //   is only safe because gp-pi copies the metadata from a served entry that
    //   shares its alias target (docs/bifrost-model-aliases.md), so the target
    //   must have an enriched, catalog-named sibling in the same list.
    // A catalog-named served name: the standard `-us` model or its US-only Spot
    // counterpart (`-us-spot`), which the role aliases resolve to so gp-pi can
    // copy metadata across.
    const catalogNamed = /^accounts\/fireworks\/models\/[a-z0-9.-]+-us(-spot)?$/;
    const unsafe = (key: ProviderKey): string[] =>
      key.models.filter((model) => {
        const alias = key.aliases?.[model];
        if (alias === undefined || !alias.model_name?.trim()) return true;
        if (catalogNamed.test(model)) return alias.model_name !== model;
        return !key.models.some(
          (other) =>
            catalogNamed.test(other) &&
            key.aliases?.[other]?.model_id === alias.model_id &&
            key.aliases?.[other]?.model_name === other,
        );
      });
    const key = provider(loadConfig(), "fireworks").keys[0];
    assert.deepEqual(unsafe(key), [], "a served Fireworks name would list bare and cost \$0 with nothing to copy from");

    // The detector itself.
    const router = "accounts/fireworks/routers/x-us";
    const named = "accounts/fireworks/models/x-us";
    const good: ProviderKey = {
      name: "k",
      models: [named, "role"],
      aliases: {
        [named]: { model_id: router, model_name: named },
        role: { model_id: router, model_name: named },
      },
      weight: 1,
    };
    assert.deepEqual(unsafe(good), [], "the good shape must not be reported");
    assert.deepEqual(unsafe({ ...good, models: [named, "role", router] }), [router], "a router served raw is not an alias");
    assert.deepEqual(
      unsafe({ ...good, models: [named, "role", "stray"] }),
      ["stray"],
      "a served name that is not an alias at all is reported (the silent case)",
    );
    assert.deepEqual(
      unsafe({ ...good, aliases: { ...good.aliases, role: { model_id: router } } }),
      ["role"],
      "an alias without model_name is priced from the router id, which has no row",
    );
    assert.deepEqual(
      unsafe({ ...good, aliases: { ...good.aliases, role: { model_id: router, model_name: " " } } }),
      ["role"],
      "a blank model_name is no model_name",
    );
    assert.deepEqual(
      unsafe({ ...good, models: ["role"], aliases: { role: good.aliases!.role } }),
      ["role"],
      "a role alias with no catalog-named sibling has nothing to copy from",
    );
  });

  it("declares the opt-in router-default alias as a US-only router with a catalog model_name", () => {
    // The complexity-routing pilot's opt-in name. A harness selects
    // `router-default` to go through the `complexity-pilot` router; every other
    // name stays on its existing path because the router's condition matches
    // only this name. It shares the same US-only wire id and catalog
    // `model_name` as the other Fireworks names so fail-open requests (when the
    // classifier cannot produce a tier) stay on DeepSeek and cost resolves from
    // the catalog row.
    const key = provider(loadConfig(), "fireworks").keys[0];
    assert.ok(
      key.models.includes("router-default"),
      "router-default is not in the fireworks key's models, so key selection would refuse the opt-in name",
    );
    const alias = key.aliases?.["router-default"];
    assert.ok(alias, "router-default has no alias, so it would list bare and cost $0");
    assert.equal(
      alias.model_id,
      "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
      "router-default must send the US-only router id the other Fireworks names use",
    );
    assert.ok(isUsOnlyFireworksRouter(alias.model_id));
    assert.equal(
      alias.model_name,
      "accounts/fireworks/models/deepseek-v4p1-flash-1214-us",
      "router-default's model_name must be the catalog-named Fireworks model so pricing and enrichment resolve from its row",
    );
    const siblings = key.models.filter(
      (model) =>
        model !== "router-default" &&
        key.aliases?.[model]?.model_id === alias.model_id,
    );
    assert.ok(
      siblings.length > 0,
      "router-default has no sibling sharing its wire id, so it would have nothing to copy metadata from",
    );
  });

  it("declares the Spot catalog alias and a role rule that falls back to the standard US router", () => {
    // The Spot catalog name is served under its own datasheet/override row so
    // the role aliases (which resolve to Spot) have an enriched sibling sharing
    // their model_id for gp-pi to copy metadata from.
    const config = loadConfig();
    const key = provider(config, "fireworks").keys[0];
    const spotName = "accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot";
    const spotAlias = key.aliases?.[spotName];
    assert.ok(spotAlias, "the catalog-named Spot alias is missing");
    assert.ok(key.models.includes(spotName), "the Spot catalog name must be served for /v1/models enrichment");
    assert.equal(spotAlias.model_id, "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot");
    assert.equal(spotAlias.model_name, spotName);

    // The rule fires for both role names (the model string the gateway receives
    // for gp-pi's `fireworks/<role>` ids, after provider-prefix splitting) and
    // leaves the name unchanged; the key alias then resolves it to Spot. When
    // Spot is unavailable the fallback chain names the served standard US
    // catalog alias, which resolves through its alias to the standard router.
    const rules = config.governance?.routing_rules ?? [];
    const roleRule = rules.find(
      (rule) => rule.cel_expression.includes("worker-default") || rule.cel_expression.includes("coordinator-default"),
    );
    assert.ok(roleRule, "config.json has no routing rule for the role aliases");
    assert.equal(roleRule.enabled ?? true, true);
    assert.equal(roleRule.scope ?? "global", "global");
    assert.equal(roleRule.priority ?? 0, 0);
    assert.ok(roleRule.cel_expression.includes('model == "worker-default"'));
    assert.ok(roleRule.cel_expression.includes('model == "coordinator-default"'));
    for (const target of roleRule.targets) {
      assert.equal(target.provider, "fireworks");
      assert.equal(target.model, undefined, "the target keeps the incoming role name so its alias resolves to Spot");
      assert.equal(target.weight, 1);
    }
    assert.deepEqual(roleRule.fallbacks, [
      "fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us",
    ]);
    const rawFallback = String(roleRule.fallbacks![0]);
    assert.ok(rawFallback.startsWith("fireworks/"), "the fallback names the fireworks provider");
    const fallbackModel = rawFallback.slice("fireworks/".length);
    assert.ok(key.models.includes(fallbackModel), "the fallback must name a served Fireworks name");
    assert.equal(
      key.aliases?.[fallbackModel]?.model_id,
      "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us",
      "the fallback resolves through its alias to the standard US router",
    );
    // Only the declared rule is served; no extra rule can shadow the pilot.
    assert.equal(rules.length, 1);
  });

  it("declares one opt-in complexity router whose condition matches only router-default", () => {
    // Top-level `model_routers` is the v2.9.1 routers feature (`$defs/model_router`
    // in `transports/config.schema.json`). Every router needs all three keyword
    // arrays even when the classifier is the decision model; the schema requires
    // them, so they are minimal here and classification is the decision model's
    // job, not keyword scoring.
    const config = loadConfig();
    const routers = config.model_routers;
    assert.ok(Array.isArray(routers) && routers.length === 1, "config.json must declare exactly one pilot router");
    const router = routers[0];
    assert.equal(router.id, "complexity-pilot");
    assert.equal(router.name, "Complexity Pilot");
    assert.equal(router.classifier, "decision", "the pilot uses the decision-model classifier, not keyword/semantic scoring");
    for (const list of [
      router.keywords?.simple_keywords,
      router.keywords?.medium_keywords,
      router.keywords?.complex_keywords,
    ]) {
      assert.ok(Array.isArray(list) && list.length >= 1, "every router keyword array is required by the schema and must have at least one entry");
      assert.ok(list.every((item) => typeof item === "string" && item.length > 0));
    }

    // Routing: opt-in only, global scope, priority 0, on. The condition is an
    // exact match on the served alias name, so an existing model name can never
    // fall into the router by accident.
    const routing = router.routing;
    assert.ok(routing, "the router has no routing block, so it would start off");
    assert.equal(routing.enabled, true);
    assert.equal(routing.scope, "global");
    assert.equal(routing.scope_id, undefined, "a global router must not carry a scope_id");
    assert.equal(routing.priority, 0);
    const fireworks = provider(config, "fireworks").keys.flatMap((key) => key.models);
    assert.ok(
      fireworks.includes("router-default"),
      "the router's CEL condition names router-default, which must be a served Fireworks name",
    );
    assert.equal(
      routing.cel_expression,
      'model == "router-default"',
      "the router's condition must match exactly the opt-in alias and nothing else",
    );
  });

  it("routes every tier to a served, template-allowed model and uses an existing decision model", () => {
    // A target naming a model the gateway does not serve is a 404 at request
    // time, and one the managed-key template does not allow is refused by
    // governance for every minted key. The decision classifier's provider and
    // model must likewise exist on that provider's key, or every classification
    // fails and the router silently falls open.
    const config = loadConfig();
    const router = config.model_routers![0];
    const served = new Set<string>();
    for (const [providerName, configured] of Object.entries(config.providers ?? {})) {
      for (const key of configured.keys) {
        for (const model of key.models) served.add(`${providerName}/${model}`);
        // A fallback names the provider once (`fireworks/<served name>`), while
        // key selection receives the bare served name and resolves its alias.
        for (const model of key.models) served.add(model);
      }
    }
    const template = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "vk-mint-template.json"), "utf8"),
    ) as {
      provider_configs?: Array<{ provider: string; allowed_models: string[] }>;
    };
    const allowed = new Set<string>();
    for (const entry of template.provider_configs ?? []) {
      for (const model of entry.allowed_models) allowed.add(`${entry.provider}/${model}`);
    }

    const targets = router.targets ?? [];
    const byTier = new Map(targets.map((target) => [target.tier, target]));
    assert.deepEqual([...byTier.keys()].sort(), ["COMPLEX", "MEDIUM", "SIMPLE"], "the router must target all three tiers");
    const expected: Record<string, { provider: string; model: string }> = {
      SIMPLE: { provider: "fireworks", model: "worker-default" },
      MEDIUM: { provider: "bedrock", model: "global.openai.gpt-6.2-sol" },
      COMPLEX: { provider: "bedrock", model: "global.anthropic.claude-opus-5-5" },
    };
    for (const [tier, want] of Object.entries(expected)) {
      const target = byTier.get(tier as RouterTarget["tier"])!;
      assert.equal(target.provider, want.provider, `${tier} target provider drifted`);
      assert.equal(target.model, want.model, `${tier} target model drifted`);
      assert.equal(target.weight, 1, `${tier} target weight must be 1 (weights in a tier sum to 1)`);
      assert.ok(
        served.has(`${target.provider}/${target.model}`),
        `${tier} target ${target.provider}/${target.model} is not a served model on that provider's key`,
      );
      assert.ok(
        allowed.has(`${target.provider}/${target.model}`),
        `${tier} target ${target.provider}/${target.model} is not allowed by the managed-key template, so minted keys would be refused`,
      );
    }
    for (const target of targets) {
      assert.ok(target.provider && target.model, "a target leaving provider or model empty would keep the requested model rather than route to its tier");
      assert.equal(target.key_id, undefined, "the pilot does not pin a provider key");
      if (target.tier === "SIMPLE") {
        // The SIMPLE tier routes to `worker-default`, which the role rule below
        // sends to the US-only Spot router; when Spot capacity is unavailable
        // the router target's fallback chain replaces the caller's with the
        // standard US catalog name.
        assert.deepEqual(
          target.fallbacks,
          ["fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us"],
          "the SIMPLE target must fall back to the standard US router when Spot is unavailable",
        );
      } else {
        assert.equal(
          target.fallbacks,
          undefined,
          "only the SIMPLE target needs a fallback; the pilot's Bedrock tiers have no second route",
        );
      }
    }
    for (const fallback of router.targets?.find((target) => target.tier === "SIMPLE")?.fallbacks ?? []) {
      const raw = String(fallback);
      assert.ok(raw.startsWith("fireworks/"), "the SIMPLE fallback stays on Fireworks");
      const fallbackModel = raw.slice("fireworks/".length);
      assert.ok(
        served.has(fallbackModel),
        `the SIMPLE fallback ${raw} is not a served name, so governance or key selection would refuse it`,
      );
      assert.ok(
        allowed.has(`fireworks/${fallbackModel}`),
        `the SIMPLE fallback ${raw} is not allowed by the managed-key template`,
      );
    }

    const decision = router.decision;
    assert.ok(decision, "a decision classifier needs a decision block");
    assert.equal(decision.provider, "azure");
    assert.equal(decision.model, "Microsoft-Decision-1.1");
    assert.equal(decision.previous_message_count, 1);
    assert.equal(decision.timeout, "2s");
    const azureKey = provider(config, "azure").keys[0];
    assert.ok(
      azureKey.models.includes(decision.model),
      `the decision model ${decision.model} is not on the azure key, so classification would fail on every routed request`,
    );
    assert.equal(
      azureKey.aliases?.[decision.model]?.model_id,
      "decision-1-1",
      "the decision model must resolve through the azure key alias to the decision-1-1 deployment",
    );
  });

  it("declares the two role names gp-pi pins, as aliases of the same wire id", () => {
    // gp-pi pins these two names, so a rename strands it. Other aliases are
    // allowed (the catalog-named one), so this asserts presence, not equality.
    // Both role aliases resolve to the US-only Spot router and share their
    // metadata with the catalog-named Spot sibling.
    const key = provider(loadConfig(), "fireworks").keys[0];
    for (const name of ["coordinator-default", "worker-default"]) {
      const alias = key.aliases?.[name];
      assert.ok(alias, `the role alias ${name} is missing; gp-pi pins it`);
      assert.ok(key.models.includes(name), `${name} is not in the key's models, so key selection would refuse it`);
      assert.equal(
        alias.model_id,
        "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot",
        `${name} must prefer the US-only Spot router`,
      );
      assert.equal(
        alias.model_name,
        "accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot",
        `${name}'s metadata sibling is the catalog-named Spot alias sharing its wire id`,
      );
    }
    const key2 = provider(loadConfig(), "bedrock").keys;
    assert.ok(
      key2.every((k) => !Object.keys(k.aliases ?? {}).length),
      "the role aliases are declared on the Fireworks key; moving one is a change to the template test as well",
    );
  });

  it("serves the router id under no name of its own", () => {
    // A name whose /v1/models entry has no context window or price is a trap in
    // the picker even though requests on it work, so the router appears as an
    // alias target (model_id) and never as a served name.
    const key = provider(loadConfig(), "fireworks").keys[0];
    for (const name of key.models) {
      assert.ok(
        !US_FIREWORKS_ROUTER.test(name),
        `${name} is a router id served under its own name; it would list bare`,
      );
    }
  });

});

describe("the password command's timeout budget", () => {
  /**
   * The timeout is not a taste: it fails store init, and a failed store init
   * is Bifrost exiting, so it has to be measured against two things at once.
   *
   * - **Long enough for a cold start.** Two `aws-cli` processes can start on
   *   the same boot (the two stores have separate caches, so a miss in each is
   *   two forks), and Bifrost reserves 0.96 vCPU of the task's 1 vCPU — 0.44
   *   when this budget was chosen. Measured in the build container,
   *   one `aws secretsmanager get-secret-value` costs 0.62-0.88 s wall and 71
   *   MiB peak RSS with a warm page cache on four cores; a cold container also
   *   faults in the ~116 MiB of `aws-cli` plus `python3` from the image layer,
   *   and two of them contend for less than half a core. 30 s is over 30x the
   *   measured warm path, which covers that cold and contended case with an
   *   order of magnitude to spare.
   * - **Short enough to stay inside the health check's start period.** The
   *   check ignores failures for `BIFROST_HEALTH_CHECK.startPeriod` (90 s),
   *   and a boot that is slow because it is migrating is not a boot to
   *   restart. The slowest boot this deployment has measured is 23.1 s of
   *   store migrations, so a timeout of 30 s leaves the whole boot at 53.1 s,
   *   inside 90 s with 37 s spare. A timeout at or above the start period would
   *   turn "the CLI was slow" into a failed task, which is strictly worse than
   *   the slow dial it was trying to bound.
   *
   * 10 s was the pinned tag's own default and is not enough for the cold case:
   * it gives the second of two contended cold forks about 5 s of headroom over
   * a warm measurement on a machine nine times the task's CPU share.
   */
  const PASSWORD_COMMAND_TIMEOUT_SECONDS = 30;

  it("is 30s, and a Go duration the schema accepts", () => {
    const config = loadConfig();
    for (const name of ["config_store", "logs_store"] as const) {
      const command = config[name]?.config?.password_command as Record<
        string,
        unknown
      >;
      assert.ok(command, `${name} has no password_command`);
      assert.equal(
        command.timeout,
        `${PASSWORD_COMMAND_TIMEOUT_SECONDS}s`,
        `${name}.config.password_command.timeout must be ${PASSWORD_COMMAND_TIMEOUT_SECONDS}s: see the budget in this test`,
      );
      assert.match(
        String(command.timeout),
        /^[1-9][0-9]*(ns|us|µs|ms|s|m|h)$/,
      );
    }
  });

  it("stays comfortably inside the health check's start period", () => {
    // The arithmetic, as an assertion rather than a comment: a working-but-slow
    // boot must not be a failed task. `startPeriod` is the window in which ECS
    // ignores failing container health checks, so the CLI's timeout plus the
    // rest of a measured boot has to fit inside it.
    const startPeriod = BIFROST_HEALTH_CHECK.startPeriod;
    const measuredBootSeconds = BIFROST_MEASURED_BOOT_SECONDS;
    assert.ok(
      PASSWORD_COMMAND_TIMEOUT_SECONDS < startPeriod,
      `a ${PASSWORD_COMMAND_TIMEOUT_SECONDS}s timeout at or above the ${startPeriod}s start period turns a slow CLI into a failed task`,
    );
    assert.ok(
      PASSWORD_COMMAND_TIMEOUT_SECONDS + measuredBootSeconds < startPeriod,
      `a full slow boot is ${PASSWORD_COMMAND_TIMEOUT_SECONDS} + ${measuredBootSeconds} = ${
        PASSWORD_COMMAND_TIMEOUT_SECONDS + measuredBootSeconds
      }s, which must stay inside the ${startPeriod}s start period`,
    );
    // And the timeout is generous against the measured cold path rather than
    // sized to it: 30 s is over 30x the 0.88 s warm measurement.
    assert.ok(
      PASSWORD_COMMAND_TIMEOUT_SECONDS >= 10 * BIFROST_MEASURED_CLI_SECONDS,
      "the timeout must leave a wide margin over a single warm CLI start",
    );
  });
});
