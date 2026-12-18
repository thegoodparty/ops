/**
 * Config convergence: the live subset of `bifrost/config.json`, diffed against
 * what the running gateway reports, and `PUT` where they disagree.
 *
 * Step 4 of `docs/bifrost-reconciler.md`, and the half of the plan that makes
 * the digest split (step 1) mean something. Step 1 stopped a live-subset edit
 * from registering a new task-definition revision, which removed the restarts
 * but left the edit with nowhere to land unless something applies it to the
 * process that is already running. This is that something, and its caller is
 * the deploy's `RequestResponse` invoke, because the moment that matters is the
 * one where an apply has just reported success.
 *
 * **Only the deploy's invoke, not the schedule.** Decision 16 of the plan bounds
 * config convergence at one deploy, and decision 4 gives the scheduled rule
 * governance and revocation. The handler enforces that (`runConfigConvergence`),
 * so a tick reports `not-run` for this half; here it matters only because it is
 * why this loop does not need to tolerate running against a task that started
 * from the file anyway.
 *
 * ## Why it reads the server's own view before it writes
 *
 * The same reason `bifrost/bootstrap.sh` does, and it is the trap that file
 * documents at length: `PUT /api/config` takes `client_config` as a **value**,
 * and the handler assigns several of its fields unconditionally. A body
 * synthesised from `config.json` therefore drops every setting the store holds
 * that the file does not name. So the write is always `GET /api/config` with the
 * file's live fields overlaid, never a fragment. `PUT /api/providers/{provider}`
 * has the same shape for `network_config` (it is not one of the blocks the
 * handler reads "only when carried"), so that one is merged the same way.
 *
 * A provider key's update is the opposite and is used as such: `decodeKeyUpdate`
 * preserves every field the body omits, so the key `PUT` carries **only** the
 * fields that differ. That is what makes a diff-before-write loop safe here: an
 * omitted `value` keeps the stored credential, which is also the one field this
 * module must never hold (decision 2 of the reconciler plan).
 *
 * ## What it converges, and the one thing it refuses
 *
 * Every leaf `BIFROST_LIVE_PATHS` claims:
 *
 * - `client` → `PUT /api/config`, field by field, merged onto the server's view.
 * - `framework.pricing` → the same `PUT /api/config`, as `framework_config`.
 *   The file nests the block (`framework.pricing.pricing_sync_interval`) and
 *   the admin API is flat (`framework_config.pricing_sync_interval`,
 *   `TableFrameworkConfig` at the pinned tag), so the desired state is the
 *   file's `framework.pricing` object and the comparison is against the flat
 *   one. Both sections travel in **one** body: the route assigns several client
 *   fields from the payload unconditionally, so a body carrying the framework
 *   block without the client config would clear settings (`disable_content_logging`,
 *   `allow_direct_keys` and `required_headers` among them), and two
 *   sequential bodies built from one `GET` would have the second one write the
 *   *stale* half of the first back. One read, one write, whatever moved.
 * - `providers.*.network_config`, `providers.*.prompt_cache` →
 *   `PUT /api/providers/{provider}`.
 * - `providers.*.keys[].name`, `.models`, `.aliases`, `.weight`,
 *   `.blacklisted_models`, `.bedrock_key_config` →
 *   `PUT /api/providers/{provider}/keys/{key_id}`, matched by name.
 * - `governance.routing_rules` → `GET /api/routing/rules` and then
 *   `POST /api/routing/rules`, `PUT /api/routing/rules/{rule_id}` or
 *   `DELETE /api/routing/rules/{rule_id}`, matched by `(name, scope, scope_id)`.
 *   Boot merges the file's rules into the store (`mergeGovernanceConfig`), and
 *   the running node only reloads a rule through these routes; without this
 *   loop a `routing_rules` edit would apply nowhere, because `governance` is
 *   classified live for the digest and a deploy does not roll the task.
 * - `$schema` is live and has no runtime effect, so it is named as skipped
 *   rather than pretended to be converged.
 *
 * ## The one write that is not a diff: the pricing sync
 *
 * `convergeConfig` ends with `POST /api/pricing/force-sync`, because the
 * pricing datasheet is what makes a model's context window and its price right
 * in `/v1/models`, and the gateway otherwise reads it at boot and then at most
 * once per sync interval (`framework/modelcatalog/main.go`,
 * `DefaultSyncInterval` = 24h at the pinned tag). A row added to the datasheet
 * after a task booted used to wait a day, which is what left
 * `bedrock/global.amazon.ergo-1.0` listed bare: a 128K window and $0 in gp-pi,
 * and every request logged at $0, for up to a day after the model was in the
 * workbench model set.
 *
 * It is unconditional on a deploy rather than diffed, because there is nothing
 * to diff: the endpoint forces a fetch, and the gateway keeps no readable
 * "what the datasheet says now" to compare against. It is therefore **not** in
 * `changed` — a deploy with nothing to converge must still read `changed: 0` —
 * and it is reported as its own field (`pricingSync`) and its own count
 * (`pricingSyncs` in the summary). A refusal fails the invocation: a stale
 * datasheet is wrong cost attribution, and at the pinned tag the endpoint has no
 * benign error case (no lock, so no "a sync is already running"; a `503` only
 * when the deployment has no config store, which this one always has). What a
 * `200` cannot promise is freshness: `SyncFromURL` falls back to the rows
 * already in the database and still answers success when the fetch fails, and
 * the fetch itself carries no cache-buster — see `docs/bifrost-gateway.md`,
 * "Model metadata and pricing freshness".
 *
 * `governance.auth_config` is the refusal, and it is worth stating because the
 * plan's split table calls governance live. It is live in the sense that
 * `PUT /api/config` accepts `auth_config`. What the file actually holds there is
 * `admin_username: "env.BIFROST_ADMIN_USERNAME"` and
 * `admin_password: "env.BIFROST_ADMIN_PASSWORD"` — `env.` references only the
 * task can resolve, exactly like a provider key's value. A reconciler that
 * wanted to write them would have to hold the admin password, which is the same
 * security decision decision 2 refuses for provider credentials, and for the
 * same reason. The block is provisioned at boot from the file and by the claim
 * container, so it is applied today; this loop names it in `skipped` with
 * `env-reference` rather than silently dropping it. The rest of the governance
 * section the file declares — today `routing_rules` — is converged through its
 * own routes rather than through `PUT /api/config`.
 *
 * And that refusal has to reach the client-config write, not only the skip list.
 * `GET /api/config` includes `auth_config` whenever the admin row exists, so the
 * echo that keeps the client config complete would otherwise carry the block
 * every deploy — writing the admin account from a convergence loop, with a
 * masked password of unknown meaning. `configBody` drops the key; see its
 * comment. The refusal and the echo have to agree, or the loop does the thing it
 * says it will not.
 *
 * ## Why the diff is a counted number here too
 *
 * Decision 6's argument does not change with the caller. An unconditional
 * rewrite of the client config on every deploy would rewrite the store and
 * republish the configuration for a file that had not moved, and `changed: 0`
 * is what makes "this apply had nothing to converge" a fact a run log can state
 * rather than a reader having to trust.
 *
 * Nothing in this module knows about AWS, `fetch` or a clock: the gateway is an
 * interface, so `config-convergence-core.test.ts` drives it with a fake, the
 * same way `vk-janitor-core.test.ts` drives the governance loop.
 */

import { JanitorFailure } from "./vk-janitor-core";

/**
 * Where a config divergence was found, in the terms the run log and the file
 * use. `applied` entries are one line per section rather than per field: a
 * field's name is the diagnosis, and the section is the write.
 */
export type ConfigSection =
  | "client"
  | "framework"
  | `provider:${string}`
  | `key:${string}/${string}`
  | `routing-rule:${string}`;

/** Why a live part of the file was not written by this loop. */
export type ConfigSkipReason =
  /** The section holds `env.` references only the task can resolve. */
  | "env-reference"
  /** Live per the path list, with no runtime effect to converge. */
  | "no-runtime-effect"
  /** A provider or key the gateway does not have. Convergence never creates. */
  | "not-present";

export type ConfigConvergenceResult = {
  /**
   * `converged` is the only value a run that converged returns: a failed write
   * throws a `JanitorFailure`, so the invocation fails and step 6's alarm has
   * something to count (decision 15). The deploy's poll reads this field, and
   * anything else in it is a run that did not converge.
   *
   * `not-run` is the scheduled tick, which does not converge config at all. See
   * `configConvergenceFor` for why the trigger decides that rather than the loop
   * running everywhere.
   */
  outcome: "converged" | "not-run";
  /** Why the loop did not run, when it did not. */
  reason?: "not-this-trigger";
  /** How many sections the gateway was told about. The honest "changed". */
  changed: number;
  /** How many live sections already matched. */
  unchanged: number;
  applied: Array<{ section: ConfigSection; fields: string[] }>;
  skipped: Array<{ path: string; reason: ConfigSkipReason }>;
  /**
   * The pricing sync this run forced, or why it did not run one.
   *
   * Its own field rather than a `changed` entry because there is nothing to
   * diff: the force-sync is an action the deploy takes every time, and folding
   * it into `changed` would make a deploy with nothing to converge read
   * `changed: 1` forever. The header says why it exists at all.
   */
  pricingSync: PricingSyncResult;
};

/**
 * The deploy's forced pricing sync, in the states this loop can report.
 *
 * `not-run` is the scheduled tick's answer, the same way `outcome` is: this half
 * runs on the deploy only. The tick's own pricing work is the freshness half
 * (`pricing-refresh-core.ts`), which forces one sync on every run: the deploy's
 * job is the model set this repository just changed, and the tick's is upstream
 * moving afterwards — a row published, or a price or window corrected on a row
 * that already looked right.
 *
 * `failed` does not make a converged run: the caller throws `pricing-sync-failed`
 * on it. It is reported on the result rather than thrown here because the
 * sections this loop already wrote are logged by the caller, so a throw from this
 * far down would drop the record of which sections and fields the gateway was
 * just told about — the same lost-audit problem `logRevocation`, `logConvergence`
 * and `logConfig` exist to prevent. A deploy that changed real config and then
 * had its sync refused would otherwise leave nothing behind, and the retry finds
 * those sections converged and calls them `unchanged`.
 */
export type PricingSyncResult = {
  outcome: "synced" | "not-run" | "failed";
};

/** The live client config, as `config.json` declares it. */
export type LiveClientConfig = Record<string, unknown>;

/**
 * The live framework config, flattened from the file's `framework.pricing`.
 *
 * The nesting differs between the two shapes and the difference is not
 * cosmetic: `config.json` carries `framework: { pricing: { ... } }`
 * (`transports/config.schema.json`, `pricing_config`), while `GET` and `PUT
 * /api/config` carry the same fields flat under `framework_config`
 * (`TableFrameworkConfig` at the pinned tag). The desired state is therefore
 * the file's `pricing` object, and the wire body is that object merged onto the
 * flat `framework_config` the gateway reports.
 *
 * Today the file names one field, `pricing_sync_interval`. The others
 * (`pricing_url`, `model_parameters_url`, the MCP library pair,
 * `live_models_sync_interval`) are left to the gateway's defaults, and a field
 * the file does not name is not drift this loop fights — the same rule the
 * client config follows.
 */
export type LiveFrameworkConfig = Record<string, unknown>;

export type LiveProviderConfig = {
  provider: string;
  network_config?: Record<string, unknown>;
  prompt_cache?: Record<string, unknown>;
};

/**
 * One provider key as far as the live subset is concerned: everything the key
 * update can set except `value`, which is boot-only and must never be held here.
 */
export type LiveProviderKey = {
  provider: string;
  name: string;
  fields: {
    name?: string;
    models?: string[];
    blacklisted_models?: string[];
    weight?: number;
    aliases?: Record<string, unknown>;
    bedrock_key_config?: Record<string, unknown>;
  };
};

/** One weighted target of a routing rule, as `config.json` declares it. */
export type LiveRoutingRuleTarget = {
  provider?: string;
  model?: string;
  key_id?: string;
  provider_key_name?: string;
  weight: number;
  ttft_timeout_ms?: number;
};

/** One fallback entry of a routing rule: the `provider/model` string or its object form. */
export type LiveRoutingRuleFallback =
  | string
  | {
      provider: string;
      model?: string;
      key_id?: string;
      provider_key_name?: string;
    };

/** A routing rule under `governance.routing_rules`, as the file declares it. */
export type LiveRoutingRule = {
  name: string;
  description?: string;
  enabled?: boolean;
  chain_rule?: boolean;
  cel_expression: string;
  targets: LiveRoutingRuleTarget[];
  fallbacks?: LiveRoutingRuleFallback[];
  scope?: string;
  scope_id?: string | null;
  priority?: number;
};

/** The whole desired state this loop converges. */
export type ConfigDesiredState = {
  client?: LiveClientConfig;
  framework?: LiveFrameworkConfig;
  providers: LiveProviderConfig[];
  keys: LiveProviderKey[];
  routingRules?: LiveRoutingRule[];
  skipped: Array<{ path: string; reason: ConfigSkipReason }>;
};

/**
 * The gateway, as config convergence uses it: the reads the diff needs and the
 * three writes it may make.
 *
 * Every method returns the parsed response body, or throws a `GatewayFailure`
 * carrying only a status. `getProvider` answers `null` for a provider the
 * gateway does not have, because convergence does not create providers: adding
 * one is a boot-only change in `config.json` that rolls the task, and minting
 * access is the mint's (decision 7). `listProviderKeys` answers `null` for the
 * same `404`, so the two reads cannot disagree about a provider that is only in
 * the file: the keys loop below skips it as `not-present` rather than surfacing
 * `config-unavailable` and failing the invocation.
 */
export type ConfigGateway = {
  getConfig: () => Promise<Record<string, unknown>>;
  putConfig: (body: Record<string, unknown>) => Promise<void>;
  getProvider: (provider: string) => Promise<Record<string, unknown> | null>;
  putProvider: (provider: string, body: Record<string, unknown>) => Promise<void>;
  listProviderKeys: (
    provider: string,
  ) => Promise<Array<Record<string, unknown>> | null>;
  putProviderKey: (
    provider: string,
    keyId: string,
    body: Record<string, unknown>,
  ) => Promise<void>;
  /** `GET /api/routing/rules`, returning the stored rule objects. */
  listRoutingRules: () => Promise<Array<Record<string, unknown>>>;
  /** `POST /api/routing/rules`. The gateway generates the rule id. */
  createRoutingRule: (body: Record<string, unknown>) => Promise<void>;
  /** `PUT /api/routing/rules/{rule_id}`. */
  updateRoutingRule: (id: string, body: Record<string, unknown>) => Promise<void>;
  /** `DELETE /api/routing/rules/{rule_id}`. */
  deleteRoutingRule: (id: string) => Promise<void>;
  /**
   * `POST /api/pricing/force-sync`: the one unconditional write in this module.
   *
   * No argument and no return value, because the pinned endpoint takes neither:
   * it forces the fetch and answers `{"status":"success"}` on success. A non-2xx
   * throws, and `convergeConfig` turns that into a failed invocation rather than
   * a reported one (`pricingSync` in this file's header says why).
   */
  forcePricingSync: () => Promise<void>;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const record = (value: unknown): Record<string, unknown> =>
  isPlainObject(value) ? value : {};

/**
 * The sections of the file this loop cannot converge, with the reason. Named
 * here, once, so `liveConfigDesiredState` and the coverage test read the same
 * list and a section that stops being refused is a visible edit rather than a
 * silent omission.
 */
export const UNCONVERGED_LIVE_SECTIONS: ReadonlyArray<{
  path: string;
  reason: ConfigSkipReason;
}> = [
  {
    path: "$schema",
    reason: "no-runtime-effect",
  },
  {
    path: "governance.auth_config",
    reason: "env-reference",
  },
];

/** The client config fields, in the order the file declares them. */
const clientFields = (client: Record<string, unknown>): LiveClientConfig => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(client)) out[key] = value;
  return out;
};

/**
 * The desired state, from the committed file's text.
 *
 * Parsed rather than read as bytes for the reason step 1's digest parses:
 * whitespace and key order are not configuration, and the question is which
 * values the running process should hold.
 *
 * A provider key is identified by its `name`, which is how the gateway's key
 * list identifies one too, and the association is by provider. A key with no
 * name is skipped rather than guessed at: the update route needs an id, and an
 * unnamed key is a config.json mistake the drift test in `config.test.ts`
 * already governs.
 */
export const liveConfigDesiredState = (
  configText: string,
): ConfigDesiredState => {
  const parsed: unknown = JSON.parse(configText);
  const config = record(parsed);

  const providers: LiveProviderConfig[] = [];
  const keys: LiveProviderKey[] = [];
  const routingRules: LiveRoutingRule[] = [];

  for (const [provider, raw] of Object.entries(record(config.providers))) {
    const providerConfig = record(raw);
    const desired: LiveProviderConfig = { provider };
    if (isPlainObject(providerConfig.network_config)) {
      desired.network_config = providerConfig.network_config;
    }
    if (isPlainObject(providerConfig.prompt_cache)) {
      desired.prompt_cache = providerConfig.prompt_cache;
    }
    if (desired.network_config || desired.prompt_cache) providers.push(desired);

    const rawKeys = Array.isArray(providerConfig.keys) ? providerConfig.keys : [];
    for (const entry of rawKeys) {
      const key = record(entry);
      const name = typeof key.name === "string" ? key.name : undefined;
      if (!name) continue;
      const fields: LiveProviderKey["fields"] = { name };
      if (Array.isArray(key.models) && key.models.every((m) => typeof m === "string")) {
        fields.models = key.models as string[];
      }
      if (
        Array.isArray(key.blacklisted_models) &&
        key.blacklisted_models.every((m) => typeof m === "string")
      ) {
        fields.blacklisted_models = key.blacklisted_models as string[];
      }
      if (typeof key.weight === "number") fields.weight = key.weight;
      if (isPlainObject(key.aliases)) fields.aliases = key.aliases;
      if (isPlainObject(key.bedrock_key_config)) {
        fields.bedrock_key_config = key.bedrock_key_config;
      }
      keys.push({ provider, name, fields });
    }
  }

  const governance = record(config.governance);
  if (Array.isArray(governance.routing_rules)) {
    for (const raw of governance.routing_rules) {
      const rule = record(raw);
      if (typeof rule.name !== "string" || !rule.name.trim()) continue;
      const targets = (Array.isArray(rule.targets) ? rule.targets : []).map(
        (entry) => {
          const target = record(entry);
          const normalized: LiveRoutingRuleTarget = {
            weight: typeof target.weight === "number" ? target.weight : 0,
          };
          if (typeof target.provider === "string") normalized.provider = target.provider;
          if (typeof target.model === "string") normalized.model = target.model;
          if (typeof target.key_id === "string") normalized.key_id = target.key_id;
          if (typeof target.provider_key_name === "string") {
            normalized.provider_key_name = target.provider_key_name;
          }
          if (typeof target.ttft_timeout_ms === "number") {
            normalized.ttft_timeout_ms = target.ttft_timeout_ms;
          }
          return normalized;
        },
      );
      const routingRule: LiveRoutingRule = {
        name: rule.name,
        cel_expression: typeof rule.cel_expression === "string" ? rule.cel_expression : "",
        targets,
      };
      if (typeof rule.description === "string") routingRule.description = rule.description;
      if (typeof rule.enabled === "boolean") routingRule.enabled = rule.enabled;
      if (typeof rule.chain_rule === "boolean") routingRule.chain_rule = rule.chain_rule;
      if (Array.isArray(rule.fallbacks)) {
        routingRule.fallbacks = rule.fallbacks as LiveRoutingRuleFallback[];
      }
      if (typeof rule.scope === "string") routingRule.scope = rule.scope;
      if (typeof rule.scope_id === "string" || rule.scope_id === null) {
        routingRule.scope_id = rule.scope_id as string | null;
      }
      if (typeof rule.priority === "number") routingRule.priority = rule.priority;
      routingRules.push(routingRule);
    }
  }

  const desired: ConfigDesiredState = {
    providers,
    keys,
    skipped: [...UNCONVERGED_LIVE_SECTIONS],
  };
  if (Array.isArray(governance.routing_rules)) {
    desired.routingRules = routingRules;
  }
  if (isPlainObject(config.client)) desired.client = clientFields(config.client);
  // The file nests it under `pricing`; the admin API does not. See
  // `LiveFrameworkConfig`.
  const framework = record(config.framework);
  if (isPlainObject(framework.pricing)) {
    desired.framework = clientFields(framework.pricing);
  }
  return desired;
};

/** Two values as the config API would report them, for an equality test. */
const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => sameValue(entry, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key, i) => key === bKeys[i] && sameValue(a[key], b[key]));
  }
  return false;
};

/**
 * The client fields the file names that the gateway reports differently.
 *
 * Only the fields the file names are compared, which is the same rule
 * `vk-janitor-core.ts` applies to `rate_limit`: a setting the file does not
 * mention is not drift this loop fights, because removing it would be a change
 * nobody asked for and `PUT /api/config` would be the place it silently
 * happened.
 */
export const differingClientFields = (
  desired: LiveClientConfig,
  observed: unknown,
): string[] => {
  const observedConfig = record(observed);
  return Object.keys(desired)
    .filter((field) => !sameValue(desired[field], observedConfig[field]))
    .sort();
};

/**
 * The framework fields the file names that the gateway reports differently.
 *
 * The same rule as the client config, and the same shape: only what the file
 * names is compared, so the gateway's own defaults for the fields it does not
 * (`pricing_url`, `model_parameters_url`, the MCP library pair,
 * `live_models_sync_interval`) are not drift this loop fights. Where the two
 * differ is the nesting: the file's `framework.pricing` is already flat here
 * (`LiveFrameworkConfig`), and the comparison is against the flat
 * `framework_config` the admin API reports.
 *
 * One field matters today and it is the whole point of the section:
 * `pricing_sync_interval`, which the gateway reads at boot and then never
 * re-reads from the file — the database row wins (`ResolveFrameworkPricingConfig`
 * at the pinned tag, "DB > config.json > built-in defaults"), so the file alone
 * is a silent no-op on a running gateway. That is why this section is converged
 * rather than left to the boot path.
 */
export const differingFrameworkFields = (
  desired: LiveFrameworkConfig,
  observed: unknown,
): string[] => {
  const observedConfig = record(observed);
  return Object.keys(desired)
    .filter((field) => !sameValue(desired[field], observedConfig[field]))
    .sort();
};

/**
 * The provider blocks that differ.
 *
 * Compared whole, because both are replacement blocks on the wire: a supplied
 * `network_config` overwrites the stored one entirely rather than merging field
 * by field.
 */
export const differingProviderFields = (
  desired: LiveProviderConfig,
  observed: Record<string, unknown>,
): string[] => {
  const differ: string[] = [];
  if (
    desired.network_config !== undefined &&
    !sameValue(desired.network_config, stripResponseOnly(record(observed.network_config)))
  ) {
    differ.push("network_config");
  }
  if (
    desired.prompt_cache !== undefined &&
    !sameValue(desired.prompt_cache, record(observed.prompt_cache))
  ) {
    differ.push("prompt_cache");
  }
  return differ;
};

/**
 * `providerNetworkConfigResponse` in Bifrost adds one field the request shape
 * does not take: `extra_headers_secret_vars`, the same headers as readable
 * `SecretVar` objects. Echoing it back would be an unknown field on the update
 * path at best, and it is never a difference worth a write, so it is dropped
 * before the comparison and before the merge.
 */
const stripResponseOnly = (
  networkConfig: Record<string, unknown>,
): Record<string, unknown> => {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(networkConfig)) {
    if (key === "extra_headers_secret_vars") continue;
    copy[key] = value;
  }
  return copy;
};

/**
 * A JSON value with object keys sorted, so two maps that mean the same thing
 * compare equal. Exists for the alias comparison, whose sides are built from
 * different key orders.
 */
const sortObject = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortObject);
  if (!isPlainObject(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) sorted[key] = sortObject(value[key]);
  return sorted;
};

/**
 * The comparison form of an alias map, with the fields the file names kept and
 * every other field dropped.
 *
 * Dropping the rest is deliberate and it is the diff's whole job: the gateway
 * carries an alias's resolved `region`/`project` and its provider sub-configs,
 * and none of those is git's to own. Whether an alias the file does not name
 * exists at all is a difference (that is the replacement-set rule), which the
 * key sets handle.
 */
/**
 * One key's aliases as a comparable value.
 *
 * Bifrost accepts and emits two wire shapes for a key's aliases: a bare string
 * (`{"my-model": "provider-model-id"}`) and an object
 * (`{"my-model": {"model_id": ..., ...}}`). The committed file uses the object
 * form; the gateway may emit either, so a bare string is normalised to
 * `{model_id}` here or a key with a string alias would differ on every deploy
 * and be rewritten forever.
 */
const aliasMapKey = (
  aliases: Record<string, unknown>,
  only: readonly string[] | undefined,
): string => {
  const entries: Array<[string, string]> = [];
  for (const [source, value] of Object.entries(aliases)) {
    let comparable: Record<string, unknown> =
      typeof value === "string" ? { model_id: value } : record(sortObject(value));
    if (only) {
      const filtered: Record<string, unknown> = {};
      for (const field of only) {
        if (comparable[field] !== undefined) filtered[field] = comparable[field];
      }
      comparable = filtered;
    }
    entries.push([source, JSON.stringify(comparable)]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
};

/** The fields of one provider key the gateway reports differently. */
export const differingKeyFields = (
  desired: LiveProviderKey,
  observed: Record<string, unknown>,
): string[] => {
  const differ: string[] = [];
  const { fields } = desired;

  if (fields.name !== undefined && fields.name !== observed.name) {
    differ.push("name");
  }
  if (
    fields.models !== undefined &&
    !sameValue(fields.models, observed.models ?? [])
  ) {
    differ.push("models");
  }
  if (
    fields.blacklisted_models !== undefined &&
    !sameValue(fields.blacklisted_models, observed.blacklisted_models ?? [])
  ) {
    differ.push("blacklisted_models");
  }
  if (
    fields.weight !== undefined &&
    !sameValue(fields.weight, observed.weight ?? 0)
  ) {
    differ.push("weight");
  }
  if (fields.aliases !== undefined) {
    const desiredAlias = fields.aliases as Record<string, unknown>;
    // The fields the file names on each entry are the ones compared, so the
    // gateway's resolved extras cannot make this differ every run.
    const only = [
      ...new Set(
        Object.values(desiredAlias).flatMap((entry) =>
          isPlainObject(entry) ? Object.keys(entry) : [],
        ),
      ),
    ].sort();
    if (
      aliasMapKey(desiredAlias, only) !==
      aliasMapKey(record(observed.aliases), only)
    ) {
      differ.push("aliases");
    }
  }
  if (
    fields.bedrock_key_config !== undefined &&
    !sameValue(fields.bedrock_key_config, record(observed.bedrock_key_config))
  ) {
    differ.push("bedrock_key_config");
  }

  return differ;
};

/**
 * The `PUT /api/config` body: the server's own view with the file's live client
 * and framework fields overlaid.
 *
 * Never a fragment, and **one body for both sections**. See the header: the
 * handler assigns several client fields unconditionally, so a body carrying only
 * what `config.json` names would clear everything else the store holds — and that
 * is true of a body carrying only `framework_config` too, which is why the
 * framework half is not a second, smaller request. Both sections' comparisons run
 * against one `GET`, so they also have to travel together: two bodies built from
 * the same read would have the second write the first one's stale half back.
 *
 * A section the file does not declare is still echoed, unchanged: that is the
 * difference between "the file says nothing" and "the file says empty".
 *
 * **`auth_config` is dropped, and it is the one key that is not an echo.**
 * `GET /api/config` includes `auth_config` whenever the admin row exists
 * (`bifrost/README.md`, "Bifrost's login is off", citing `handlers/config.go`'s
 * `getConfig`), and `config.json` provisions that row with
 * `is_enabled: false`, so on this gateway every deploy-triggered convergence
 * would carry it. `PUT /api/config` decodes `auth_config` whenever the body
 * carries it, which would make every deploy a write to the admin-account block —
 * the exact thing this module's header says the loop refuses to do, and the
 * reason `governance.auth_config` is skipped as `env-reference` rather than
 * converged.
 *
 * What that write would do is not pinned by anything in this repo: if the read
 * path masks `admin_password`, the echo stores the mask as the credential; if the
 * write path runs the password policy or a setup-token check, every deploy fails.
 * Neither is a risk worth carrying for a block this loop has no business writing.
 * An omitted block is left alone (`PUT /api/config` updates each field only when
 * the raw body carried it, the rule the header already relies on for
 * `network_config`), so dropping it is free.
 *
 * `bootstrap.sh` is the path that *does* write `auth_config`, deliberately, when
 * claiming a store with no admin row. That is a human decision behind the setup
 * token, not a convergence.
 */
export const configBody = (
  observedConfig: Record<string, unknown>,
  desired: { client?: LiveClientConfig; framework?: LiveFrameworkConfig },
): Record<string, unknown> => {
  const { auth_config: _authConfig, ...rest } = observedConfig;
  // Both sections are always carried, whether or not the file names them:
  // a spread of `undefined` is a no-op, and the point of the echo is that the
  // body is complete rather than minimal.
  return {
    ...rest,
    client_config: { ...record(observedConfig.client_config), ...desired.client },
    framework_config: {
      ...record(observedConfig.framework_config),
      ...desired.framework,
    },
  };
};

/**
 * The `PUT /api/providers/{provider}` body: the stored `network_config` with the
 * file's overlaid, the stored concurrency block passed back unchanged (the route
 * refuses a zero one), and `prompt_cache` only when the file names it — that
 * block is one of the "only when carried" ones, so sending it unconditionally
 * would clear a block the file does not mention.
 */
export const providerBody = (
  observedProvider: Record<string, unknown>,
  desired: LiveProviderConfig,
): Record<string, unknown> => {
  const body: Record<string, unknown> = {};
  if (desired.network_config !== undefined) {
    body.network_config = {
      ...stripResponseOnly(record(observedProvider.network_config)),
      ...desired.network_config,
    };
  }
  if (isPlainObject(observedProvider.concurrency_and_buffer_size)) {
    body.concurrency_and_buffer_size = observedProvider.concurrency_and_buffer_size;
  }
  if (desired.prompt_cache !== undefined) {
    body.prompt_cache = desired.prompt_cache;
  }
  return body;
};

/**
 * The `PUT /api/providers/{provider}/keys/{key_id}` body: only the fields that
 * differed.
 *
 * The one body in this module that is a patch rather than a replacement, and
 * that is what the route implements (`decodeKeyUpdate`: a field the body leaves
 * out keeps its stored value). It is also what keeps the key's `value` out of
 * the request entirely.
 */
export const providerKeyBody = (
  desired: LiveProviderKey,
  fields: readonly string[],
): Record<string, unknown> => {
  const body: Record<string, unknown> = {};
  for (const field of fields) {
    const value = (desired.fields as Record<string, unknown>)[field];
    if (value !== undefined) body[field] = value;
  }
  return body;
};

/** One routing rule target in its comparable form: only the fields the rule API owns. */
const comparableRoutingTarget = (raw: unknown): string => {
  const target = record(raw);
  const out: Record<string, unknown> = {};
  if (typeof target.provider === "string" && target.provider !== "") {
    out.provider = target.provider;
  }
  if (typeof target.model === "string" && target.model !== "") {
    out.model = target.model;
  }
  if (typeof target.key_id === "string" && target.key_id !== "") {
    out.key_id = target.key_id;
  }
  if (typeof target.provider_key_name === "string" && target.provider_key_name !== "") {
    out.provider_key_name = target.provider_key_name;
  }
  out.weight = typeof target.weight === "number" ? target.weight : 0;
  if (typeof target.ttft_timeout_ms === "number" && target.ttft_timeout_ms > 0) {
    out.ttft_timeout_ms = target.ttft_timeout_ms;
  }
  return JSON.stringify(out);
};

/** One routing rule fallback in its comparable form: `provider/model` plus any pin. */
const comparableRoutingFallback = (raw: unknown): string => {
  let provider = "";
  let model = "";
  let keyId = "";
  let providerKeyName = "";
  if (typeof raw === "string") {
    const slash = raw.indexOf("/");
    if (slash === -1) {
      provider = raw;
    } else {
      provider = raw.slice(0, slash);
      model = raw.slice(slash + 1);
    }
  } else {
    const fallback = record(raw);
    if (typeof fallback.provider === "string") provider = fallback.provider;
    if (typeof fallback.model === "string") model = fallback.model;
    if (typeof fallback.key_id === "string") keyId = fallback.key_id;
    if (typeof fallback.provider_key_name === "string") {
      providerKeyName = fallback.provider_key_name;
    }
  }
  return JSON.stringify({
    provider,
    model,
    ...(keyId ? { key_id: keyId } : {}),
    ...(providerKeyName ? { provider_key_name: providerKeyName } : {}),
  });
};

const routingRuleIdentity = (
  rule: { name?: unknown; scope?: unknown; scope_id?: unknown },
): string => {
  const scope = typeof rule.scope === "string" && rule.scope !== "" ? rule.scope : "global";
  const scopeId =
    scope === "global" || typeof rule.scope_id !== "string" ? "" : rule.scope_id;
  return `${String(rule.name ?? "")}\u0000${scope}\u0000${scopeId}`;
};

/** The fields of one routing rule the gateway reports differently. */
export const differingRoutingRuleFields = (
  desired: LiveRoutingRule,
  observed: Record<string, unknown>,
): string[] => {
  const differ: string[] = [];
  const desiredDescription = desired.description ?? "";
  const observedDescription =
    typeof observed.description === "string" ? observed.description : "";
  if (desiredDescription !== observedDescription) differ.push("description");

  const desiredEnabled = desired.enabled ?? true;
  const observedEnabled = observed.enabled === undefined ? true : Boolean(observed.enabled);
  if (desiredEnabled !== observedEnabled) differ.push("enabled");

  const desiredChain = desired.chain_rule ?? false;
  const observedChain = observed.chain_rule === true;
  if (desiredChain !== observedChain) differ.push("chain_rule");

  const observedCel = typeof observed.cel_expression === "string" ? observed.cel_expression : "";
  if (desired.cel_expression !== observedCel) differ.push("cel_expression");

  const desiredTargets = (desired.targets ?? []).map(comparableRoutingTarget).sort();
  const observedTargets = (Array.isArray(observed.targets) ? observed.targets : [])
    .map(comparableRoutingTarget)
    .sort();
  if (!sameValue(desiredTargets, observedTargets)) differ.push("targets");

  const desiredFallbacks = (desired.fallbacks ?? []).map(comparableRoutingFallback);
  const observedFallbacks = (Array.isArray(observed.fallbacks) ? observed.fallbacks : []).map(
    comparableRoutingFallback,
  );
  if (!sameValue(desiredFallbacks, observedFallbacks)) differ.push("fallbacks");

  const desiredScope = desired.scope ?? "global";
  const observedScope =
    typeof observed.scope === "string" && observed.scope !== "" ? observed.scope : "global";
  if (desiredScope !== observedScope) differ.push("scope");

  const desiredScopeId = desiredScope === "global" ? null : desired.scope_id ?? null;
  const observedScopeId =
    observedScope === "global" || observed.scope_id === undefined
      ? null
      : (observed.scope_id as string | null);
  if (desiredScopeId !== observedScopeId) differ.push("scope_id");

  const desiredPriority = desired.priority ?? 0;
  const observedPriority = typeof observed.priority === "number" ? observed.priority : 0;
  if (desiredPriority !== observedPriority) differ.push("priority");

  return differ;
};

/**
 * The create/update body for one routing rule. Complete for every field the rule
 * API accepts, because an omitted field on a PUT is preserved rather than
 * cleared; `fallbacks: []` is how a rule with no fallback chain clears one.
 */
export const routingRuleBody = (desired: LiveRoutingRule): Record<string, unknown> => {
  const scope = desired.scope ?? "global";
  const body: Record<string, unknown> = {
    name: desired.name,
    description: desired.description ?? "",
    enabled: desired.enabled ?? true,
    chain_rule: desired.chain_rule ?? false,
    cel_expression: desired.cel_expression,
    targets: (desired.targets ?? []).map((target) => {
      const out: Record<string, unknown> = { weight: target.weight };
      if (target.provider !== undefined) out.provider = target.provider;
      if (target.model !== undefined) out.model = target.model;
      if (target.key_id !== undefined) out.key_id = target.key_id;
      if (target.provider_key_name !== undefined) {
        out.provider_key_name = target.provider_key_name;
      }
      if (target.ttft_timeout_ms !== undefined) {
        out.ttft_timeout_ms = target.ttft_timeout_ms;
      }
      return out;
    }),
    fallbacks: desired.fallbacks ?? [],
    scope,
    priority: desired.priority ?? 0,
  };
  if (scope !== "global" && desired.scope_id) body.scope_id = desired.scope_id;
  return body;
};

/**
 * The result a run reports for a half it did not attempt.
 *
 * Exported so the handler's "the schedule does not converge config" branch is one
 * call rather than an object literal in a `catch`-adjacent block, and so a test
 * can assert the shape the summary reads.
 */
export const configConvergenceNotRun = (): ConfigConvergenceResult => ({
  outcome: "not-run",
  reason: "not-this-trigger",
  changed: 0,
  unchanged: 0,
  applied: [],
  skipped: [],
  pricingSync: { outcome: "not-run" },
});

/**
 * The loop: one `GET` and at most one `PUT` per live section, in the order the
 * file declares them.
 *
 * Every read happens before the section's write, and a failed write throws
 * rather than continuing: a gateway that just refused a `PUT` is not a gateway
 * to carry on converging against, which is the same rule both halves of
 * `vk-janitor-core.ts` apply.
 *
 * The two `PUT /api/config` sections are the one exception to "a write per
 * section": they share one read and one body, because the route takes the whole
 * client and framework config as values and two bodies from one read would undo
 * each other (`configBody`). They are still counted, and reported, per section.
 *
 * The pricing sync comes last and is not a diff: it is the write that makes the
 * model metadata the just-converged configuration names actually priced, so a
 * model added to the file in this apply is in the catalog before the run
 * returns.
 */
export const convergeConfig = async (args: {
  gateway: ConfigGateway;
  desired: ConfigDesiredState;
}): Promise<ConfigConvergenceResult> => {
  const { gateway, desired } = args;
  const result: ConfigConvergenceResult = {
    outcome: "converged",
    changed: 0,
    unchanged: 0,
    applied: [],
    skipped: [...desired.skipped],
    pricingSync: { outcome: "not-run" },
  };

  const fail = (what: string): never => {
    throw new JanitorFailure("convergence-failed", what);
  };

  if (desired.client || desired.framework) {
    let observed: Record<string, unknown>;
    try {
      observed = await gateway.getConfig();
    } catch {
      throw new JanitorFailure(
        "config-unavailable",
        "could not read the gateway's config",
      );
    }
    const clientFields = desired.client
      ? differingClientFields(desired.client, observed.client_config)
      : [];
    const frameworkFields = desired.framework
      ? differingFrameworkFields(desired.framework, observed.framework_config)
      : [];
    if (clientFields.length === 0 && frameworkFields.length === 0) {
      result.unchanged += (desired.client ? 1 : 0) + (desired.framework ? 1 : 0);
    } else {
      try {
        await gateway.putConfig(configBody(observed, desired));
      } catch {
        fail("could not apply the live client or framework config");
      }
      if (clientFields.length > 0) {
        result.applied.push({ section: "client", fields: clientFields });
        result.changed++;
      }
      if (frameworkFields.length > 0) {
        result.applied.push({ section: "framework", fields: frameworkFields });
        result.changed++;
      }
    }
  }

  for (const provider of desired.providers) {
    let observed: Record<string, unknown> | null;
    try {
      observed = await gateway.getProvider(provider.provider);
    } catch {
      throw new JanitorFailure(
        "config-unavailable",
        `could not read the provider (${provider.provider})`,
      );
    }
    if (observed === null) {
      // Adding a provider needs its key values, which are boot-only, so a
      // provider the running gateway does not have is a boot change and a
      // restart. Named rather than silent: a file that gained a provider and a
      // gateway that did not is worth seeing in the run log.
      result.skipped.push({
        path: `providers.${provider.provider}`,
        reason: "not-present",
      });
      continue;
    }
    const fields = differingProviderFields(provider, observed);
    if (fields.length === 0) {
      result.unchanged++;
    } else {
      try {
        await gateway.putProvider(provider.provider, providerBody(observed, provider));
      } catch {
        fail(`could not apply a provider's live config (${provider.provider})`);
      }
      result.applied.push({
        section: `provider:${provider.provider}`,
        fields,
      });
      result.changed++;
    }
  }

  for (const key of desired.keys) {
    let observedKeys: Array<Record<string, unknown>> | null;
    try {
      observedKeys = await gateway.listProviderKeys(key.provider);
    } catch {
      throw new JanitorFailure(
        "config-unavailable",
        `could not list a provider's keys (${key.provider})`,
      );
    }
    if (observedKeys === null) {
      // The provider itself is not in the running gateway, so neither are its
      // keys. That is the same `not-present` the provider loop names above, and
      // it must not be the one difference that fails a deploy: a `404` here is
      // an answer about the configuration, not an outage. A provider "not
      // present" is a boot-only change (`docs/bifrost-reconciler.md`, the split
      // table), so it is named and skipped, and the provider loop's own entry
      // for it is already in `skipped`.
      result.skipped.push({
        path: `providers.${key.provider}.keys[name=${key.name}]`,
        reason: "not-present",
      });
      continue;
    }
    const observed = observedKeys.find((entry) => entry.name === key.name);
    if (!observed) {
      result.skipped.push({
        path: `providers.${key.provider}.keys[name=${key.name}]`,
        reason: "not-present",
      });
      continue;
    }
    const id = typeof observed.id === "string" ? observed.id : undefined;
    if (!id) {
      throw new JanitorFailure(
        "config-unavailable",
        `the gateway reports no id for a provider key (${key.provider}/${key.name})`,
      );
    }
    const fields = differingKeyFields(key, observed);
    if (fields.length === 0) {
      result.unchanged++;
      continue;
    }
    try {
      await gateway.putProviderKey(key.provider, id, providerKeyBody(key, fields));
    } catch {
      fail(`could not apply a provider key's live config (${key.provider}/${key.name})`);
    }
    result.applied.push({
      section: `key:${key.provider}/${key.name}`,
      fields,
    });
    result.changed++;
  }

  if (desired.routingRules) {
    let observedRules: Array<Record<string, unknown>>;
    try {
      observedRules = await gateway.listRoutingRules();
    } catch {
      throw new JanitorFailure(
        "config-unavailable",
        "could not list the gateway's routing rules",
      );
    }
    // Match declared rules by (name, scope, scope_id), the identity boot uses
    // for a rule that omits an id, and prune any stored rule the file does not
    // declare before writing: a renamed or replacement rule usually reuses the
    // priority the old row is vacating.
    const matched = new Set<number>();
    const matches: Array<{ index: number; rule: LiveRoutingRule }> = [];
    for (const rule of desired.routingRules) {
      const identity = routingRuleIdentity(rule);
      const index = observedRules.findIndex(
        (observed, i) => !matched.has(i) && routingRuleIdentity(observed) === identity,
      );
      if (index === -1) {
        matches.push({ index: -1, rule });
      } else {
        matched.add(index);
        matches.push({ index, rule });
      }
    }
    for (let i = 0; i < observedRules.length; i++) {
      if (matched.has(i)) continue;
      const observed = observedRules[i];
      const id = typeof observed.id === "string" ? observed.id : undefined;
      if (!id) continue;
      try {
        await gateway.deleteRoutingRule(id);
      } catch {
        fail(`could not delete an undeclared routing rule (${String(observed.name ?? id)})`);
      }
      result.applied.push({
        section: `routing-rule:${String(observed.name ?? id)}`,
        fields: ["deleted"],
      });
      result.changed++;
    }
    for (const { index, rule } of matches) {
      if (index === -1) {
        try {
          await gateway.createRoutingRule(routingRuleBody(rule));
        } catch {
          fail(`could not create a routing rule (${rule.name})`);
        }
        result.applied.push({
          section: `routing-rule:${rule.name}`,
          fields: ["created"],
        });
        result.changed++;
        continue;
      }
      const observed = observedRules[index];
      const fields = differingRoutingRuleFields(rule, observed);
      if (fields.length === 0) {
        result.unchanged++;
        continue;
      }
      const id = typeof observed.id === "string" ? observed.id : undefined;
      if (!id) {
        throw new JanitorFailure(
          "config-unavailable",
          `the gateway reports no id for a routing rule (${rule.name})`,
        );
      }
      try {
        await gateway.updateRoutingRule(id, routingRuleBody(rule));
      } catch {
        fail(`could not apply a routing rule (${rule.name})`);
      }
      result.applied.push({
        section: `routing-rule:${rule.name}`,
        fields,
      });
      result.changed++;
    }
  }

  // The one unconditional write, and the reason this loop exists for pricing at
  // all: the gateway reads the datasheet at boot and then at most once per sync
  // interval, so a model row published after the task booted is otherwise
  // missing for a day — listed bare, at a 128K window and $0. See this file's
  // header for why a refusal fails the run rather than being reported.
  try {
    await gateway.forcePricingSync();
    result.pricingSync = { outcome: "synced" };
  } catch {
    // Reported, not thrown: the caller logs the sections above and then throws
    // `pricing-sync-failed` (`PricingSyncResult` says why the order matters).
    result.pricingSync = { outcome: "failed" };
  }

  return result;
};
