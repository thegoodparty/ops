import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  convergeConfig,
  differingClientFields,
  differingFrameworkFields,
  differingKeyFields,
  differingProviderFields,
  differingRoutingRuleFields,
  liveConfigDesiredState,
  type ConfigGateway,
} from "./config-convergence-core";
import { JanitorFailure } from "./vk-janitor-core";
import {
  BIFROST_BOOT_ONLY_PATHS,
  BIFROST_LIVE_PATHS,
  bifrostConfigClaimedLeaves,
  readBifrostConfig,
} from "../ecs";

/**
 * Step 4's config half: the live subset of `config.json`, diffed against a fake
 * gateway and applied with the request shapes Bifrost's update routes actually
 * take.
 *
 * The acceptance criteria the plan names for this half, each a test below:
 *
 * 1. An edit to the file's live subset reaches the running gateway — one `PUT`
 *    carrying the whole section, because a fragment is how the client config's
 *    other fields get cleared.
 * 2. An unchanged file produces **no** `PUT` at all: diff before write, and
 *    `changed: 0`.
 * 3. The `PUT`, where there is one, is safe against the two replacement-set
 *    traps: `client_config` is sent complete from the server's own view, and a
 *    provider key's body carries only the fields that differed — so a key's
 *    `value` never appears in a request.
 * 4. A section this loop cannot converge (`governance`, which holds `env.`
 *    references only the task can resolve) is reported as skipped rather than
 *    silently dropped, and a provider the gateway does not have is skipped
 *    rather than created.
 * 5. A refused write fails the run, so the deploy's poll cannot read a
 *    half-converged gateway as a converged one.
 */

const CONFIG = {
  $schema: "https://www.getbifrost.ai/schema",
  source_of_truth: "config.json",
  client: {
    enable_logging: true,
    disable_content_logging: true,
    log_retention_days: 90,
  },
  governance: {
    auth_config: {
      admin_username: "env.BIFROST_ADMIN_USERNAME",
      admin_password: "env.BIFROST_ADMIN_PASSWORD",
    },
    routing_rules: [
      {
        name: "role-default-spot",
        cel_expression: 'model == "worker-default"',
        targets: [{ provider: "fireworks", weight: 1 }],
        fallbacks: ["fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us"],
        scope: "global",
        priority: 0,
      },
    ],
  },
  providers: {
    fireworks: {
      network_config: { base_url: "https://us.api.fireworks.ai/inference" },
      keys: [
        {
          name: "fireworks-primary",
          value: "env.FIREWORKS_API_KEY",
          models: ["m-1", "m-2"],
          aliases: { "worker-default": { model_id: "m-1", model_name: "m-1" } },
          weight: 1,
        },
      ],
    },
    bedrock: {
      keys: [
        {
          name: "bedrock-task-role",
          value: "",
          models: ["us.anthropic.claude-sonnet-5-5"],
          weight: 1,
          bedrock_key_config: { region: "us-west-2" },
        },
      ],
      prompt_cache: { auto_inject: true },
    },
  },
};

const configText = (): string => JSON.stringify(CONFIG);

/** The gateway's view of the file, which starts already matching. */
const matchingObserved = () => ({
  client_config: { enable_logging: true, disable_content_logging: true, log_retention_days: 90 },
  framework_config: { pricing_url: "https://example.test/pricing" },
});

const harness = (options: {
  observedClient?: Record<string, unknown>;
  observedFramework?: Record<string, unknown>;
  providers?: Record<string, Record<string, unknown> | null>;
  keys?: Record<string, Array<Record<string, unknown>> | null>;
  failPutConfig?: boolean;
  failPutProvider?: boolean;
  failPutKey?: boolean;
  failRoutingRule?: boolean;
  failSync?: boolean;
  routingRules?: Array<Record<string, unknown>>;
}) => {
  const configPuts: Array<Record<string, unknown>> = [];
  const providerPuts: Array<{ provider: string; body: Record<string, unknown> }> = [];
  const keyPuts: Array<{ provider: string; id: string; body: Record<string, unknown> }> = [];
  const routingRuleCreates: Array<Record<string, unknown>> = [];
  const routingRuleUpdates: Array<{ id: string; body: Record<string, unknown> }> = [];
  const routingRuleDeletes: string[] = [];
  let routingRules: Array<Record<string, unknown>> =
    options.routingRules ?? [
      {
        id: "rule-role-default-spot",
        name: "role-default-spot",
        description: "",
        enabled: true,
        chain_rule: false,
        cel_expression: 'model == "worker-default"',
        targets: [{ provider: "fireworks", weight: 1 }],
        fallbacks: ["fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us"],
        scope: "global",
        priority: 0,
      },
    ];
  let pricingSyncs = 0;

  const gateway: ConfigGateway = {
    getConfig: async () => ({
      ...matchingObserved(),
      ...(options.observedClient === undefined
        ? {}
        : { client_config: options.observedClient }),
      ...(options.observedFramework === undefined
        ? {}
        : { framework_config: options.observedFramework }),
    }),
    putConfig: async (body) => {
      if (options.failPutConfig) throw new Error("PUT /api/config refused");
      configPuts.push(body);
    },
    getProvider: async (provider) => options.providers?.[provider] ?? null,
    putProvider: async (provider, body) => {
      if (options.failPutProvider) throw new Error("PUT /api/providers refused");
      providerPuts.push({ provider, body });
    },
    // `null` in `options.keys` is the gateway's `404`: a provider the running
    // process does not have answers that way to its key list as well as to the
    // provider read. The fake keeps the two in one option so a test that says
    // "this provider is not there" cannot set one and not the other.
    listProviderKeys: async (provider) =>
      options.keys?.[provider] === null
        ? null
        : options.keys?.[provider] ?? [],
    putProviderKey: async (provider, id, body) => {
      if (options.failPutKey) throw new Error("PUT /api/providers/keys refused");
      keyPuts.push({ provider, id, body });
    },
    listRoutingRules: async () => routingRules,
    createRoutingRule: async (body) => {
      if (options.failRoutingRule) throw new Error("POST /api/routing/rules refused");
      routingRuleCreates.push(body);
      routingRules = [
        ...routingRules,
        { id: `created-${routingRules.length + 1}`, ...body },
      ];
    },
    updateRoutingRule: async (id, body) => {
      if (options.failRoutingRule) throw new Error("PUT /api/routing/rules refused");
      routingRuleUpdates.push({ id, body });
      routingRules = routingRules.map((rule) =>
        rule.id === id ? { ...rule, ...body } : rule,
      );
    },
    deleteRoutingRule: async (id) => {
      if (options.failRoutingRule) throw new Error("DELETE /api/routing/rules refused");
      routingRuleDeletes.push(id);
      routingRules = routingRules.filter((rule) => rule.id !== id);
    },
    forcePricingSync: async () => {
      if (options.failSync) throw new Error("POST /api/pricing/force-sync refused");
      pricingSyncs++;
    },
  };

  return {
    gateway,
    configPuts,
    providerPuts,
    keyPuts,
    routingRuleCreates,
    routingRuleUpdates,
    routingRuleDeletes,
    pricingSyncs: () => pricingSyncs,
  };
};

/** A file whose only live content is the client config, so a test can isolate it. */
const clientOnly = (patch: Record<string, unknown> = {}): string =>
  JSON.stringify({
    client: { enable_logging: true, ...patch },
  });

/**
 * A file whose live content is the framework block, nested the way
 * `config.json` nests it.
 *
 * The nesting is the one difference between the file and the wire and it is
 * pinned here rather than assumed: `framework.pricing.pricing_sync_interval` on
 * disk, flat `framework_config.pricing_sync_interval` in the admin API.
 */
const frameworkOnly = (
  pricing: Record<string, unknown> = { pricing_sync_interval: 3600 },
): string => JSON.stringify({ framework: { pricing } });

describe("the desired state, from the committed file", () => {
  it("takes the live sections and names the two it refuses", () => {
    const desired = liveConfigDesiredState(configText());

    assert.deepEqual(Object.keys(desired.client ?? {}).sort(), [
      "disable_content_logging",
      "enable_logging",
      "log_retention_days",
    ]);
    assert.deepEqual(
      desired.providers.map((entry) => entry.provider),
      ["fireworks", "bedrock"],
      "both have a block the file declares: fireworks a network_config, bedrock a prompt_cache",
    );
    assert.deepEqual(
      desired.keys.map((entry) => `${entry.provider}/${entry.name}`),
      ["fireworks/fireworks-primary", "bedrock/bedrock-task-role"],
    );
    // The value is never part of the desired state. Decision 2 of the plan: a
    // provider key's value is boot-only, and a converger that held it would have
    // to hold every provider credential.
    assert.ok(!JSON.stringify(desired).includes("FIREWORKS_API_KEY"));
    assert.ok(!JSON.stringify(desired).includes("BIFROST_ADMIN_PASSWORD"));

    assert.deepEqual(
      desired.skipped.map((entry) => `${entry.path}:${entry.reason}`),
      ["$schema:no-runtime-effect", "governance.auth_config:env-reference"],
    );
    assert.equal(desired.routingRules?.length, 1, "routing_rules is converged through its own routes");
    assert.deepEqual(desired.routingRules?.[0].fallbacks, [
      "fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us",
    ]);
  });

  it("carries the key fields the plan's split table names, and no value", () => {
    const desired = liveConfigDesiredState(configText());
    const fireworks = desired.keys.find((entry) => entry.name === "fireworks-primary");
    assert.ok(fireworks);
    assert.deepEqual(Object.keys(fireworks.fields).sort(), [
      "aliases",
      "models",
      "name",
      "weight",
    ]);
    assert.equal("value" in fireworks.fields, false);
  });
});

/**
 * The live path list (step 1) and this loop's coverage, cross-checked against
 * each other and against the committed file.
 *
 * The point is to make one real gap loud rather than silent. \`BIFROST_LIVE_PATHS\`
 * classifies \`governance\` live, so editing it registers no new revision; this
 * loop refuses it, because its only content is \`env.\` references. Those two
 * facts together mean an edit to \`config.json\`'s \`governance\` block applies
 * nowhere: no restart, and no converge. It is a step 1 classification question
 * rather than a step 4 one -- moving the section to the boot-only list would roll
 * the task on such an edit, which is the cheap direction of the asymmetry -- so
 * this test pins the tension instead of quietly resolving it in one direction.
 */
describe("the live path list and this loop agree, except where they cannot", () => {
  const claimed = (rules: typeof BIFROST_LIVE_PATHS): Set<string> =>
    new Set(bifrostConfigClaimedLeaves(readBifrostConfig(), rules));

  it("names the one section whose classification and convergence disagree", () => {
    const desired = liveConfigDesiredState(readBifrostConfig());
    assert.deepEqual(
      desired.skipped.find((entry) => entry.path === "governance.auth_config"),
      { path: "governance.auth_config", reason: "env-reference" },
      "config.json's governance.auth_config block holds env. references only the task resolves",
    );
    // Step 1's list says live; this loop refuses. Both statements are true, and
    // the consequence is that an edit to the block applies nowhere. Pinned here
    // so the gap is a failing test if either side changes, and reported in the
    // PR body as a decision rather than quietly fixed in this one.
    assert.ok(
      [...claimed(BIFROST_LIVE_PATHS)].some((path) => path.startsWith("governance.")),
      "step 1 classifies governance live: an edit registers no new revision",
    );
    const file = JSON.parse(readBifrostConfig()) as {
      governance?: { auth_config?: Record<string, unknown> };
    };
    for (const value of Object.values(file.governance?.auth_config ?? {})) {
      if (typeof value !== "string") continue;
      assert.match(
        value,
        /^env\./,
        "if a governance value stops being an env. reference this refusal is wrong and the section should be converged",
      );
    }
  });

  it("converges the framework block the file declares, nested on disk and flat on the wire", () => {
    // The committed file's coverage half for the section this change adds: the
    // leaf is live, the desired state carries it, and the name it is compared
    // under is the flat one the admin API uses. A rule that classified
    // `framework` live while this loop read a different key would be a section
    // that registers no new revision and also never converges.
    const live = [...claimed(BIFROST_LIVE_PATHS)];
    assert.ok(
      live.includes("framework.pricing.pricing_sync_interval"),
      "config.json's pricing sync interval must be live, or editing it rolls the task and never applies",
    );

    const desired = liveConfigDesiredState(readBifrostConfig());
    assert.deepEqual(
      desired.framework,
      { pricing_sync_interval: 3600 },
      "the file nests the block under framework.pricing; the comparison and the PUT use the flat field name",
    );
  });

  it("converges or names every provider key leaf, and never the value", () => {
    const live = claimed(BIFROST_LIVE_PATHS);
    const boot = bifrostConfigClaimedLeaves(readBifrostConfig(), BIFROST_BOOT_ONLY_PATHS);
    // The leaf that forces the list to be paths rather than top-level keys.
    assert.ok(boot.includes("providers.fireworks.keys[0].value"));
    assert.ok(!live.has("providers.fireworks.keys[0].value"));

    const desired = liveConfigDesiredState(readBifrostConfig());
    const key = desired.keys.find((entry) => entry.name === "fireworks-primary");
    assert.ok(key);
    // Every non-value leaf the live list claims for that key is a field the
    // desired state carries, so the diff actually compares it.
    for (const path of live) {
      if (!path.startsWith("providers.fireworks.keys[")) continue;
      // Only the key's own fields: a leaf below one of them (an alias's
      // `model_id`, a model list's entry) is part of the value the field
      // carries, not a field of its own.
      const segments = path.split(".");
      if (segments.length !== 4) continue;
      const field = (segments[3] ?? "").replace(/\[\d+\]$/, "");
      if (field === "name" || field === "value") continue;
      assert.ok(
        field in key.fields,
        path + " is live but the desired state for the key does not carry " + field,
      );
    }
  });
});

describe("the diff", () => {
  it("compares only the client fields the file names", () => {
    assert.deepEqual(
      differingClientFields({ enable_logging: true }, { enable_logging: true }),
      [],
    );
    assert.deepEqual(
      differingClientFields({ enable_logging: true }, { enable_logging: false }),
      ["enable_logging"],
    );
    // A field the gateway has and the file does not is not drift this loop
    // fights, the same rule `vk-janitor-core.ts` applies to `rate_limit`.
    assert.deepEqual(
      differingClientFields({ enable_logging: true }, {}),
      ["enable_logging"],
    );
  });

  it("compares only the framework fields the file names", () => {
    assert.deepEqual(
      differingFrameworkFields(
        { pricing_sync_interval: 3600 },
        { pricing_sync_interval: 3600, pricing_url: "https://example.test/p" },
      ),
      [],
      "a field the gateway carries and the file does not is not this loop's drift",
    );
    assert.deepEqual(
      differingFrameworkFields(
        { pricing_sync_interval: 3600 },
        { pricing_sync_interval: 86400 },
      ),
      ["pricing_sync_interval"],
      "the interval is a number on both sides, and 86400 is the upstream default this change shortens",
    );
  });

  it("ignores the one field the provider response adds to network_config", () => {
    assert.deepEqual(
      differingProviderFields(
        { provider: "fireworks", network_config: { base_url: "https://a" } },
        {
          network_config: {
            base_url: "https://a",
            extra_headers_secret_vars: { Authorization: { value: "<redacted>" } },
          },
        },
      ),
      [],
      "extra_headers_secret_vars is response-only; comparing it would rewrite every provider every deploy",
    );
  });

  it("treats a key's aliases as one value, in either wire shape", () => {
    const desired = {
      provider: "fireworks",
      name: "k",
      fields: { aliases: { "worker-default": { model_id: "m-1" } } },
    };
    // The legacy shape, a bare string, is the same alias.
    assert.deepEqual(
      differingKeyFields(desired, { name: "k", aliases: { "worker-default": "m-1" } }),
      [],
    );
    assert.deepEqual(
      differingKeyFields(desired, { name: "k", aliases: { "worker-default": "m-2" } }),
      ["aliases"],
    );
  });

  it("treats a routing rule's targets and fallbacks as comparable sets", () => {
    const desired = {
      name: "role-default-spot",
      description: "spot then standard",
      enabled: true,
      chain_rule: false,
      cel_expression: 'model == "worker-default"',
      targets: [{ provider: "fireworks", weight: 1 }],
      fallbacks: ["fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us"],
      scope: "global",
      priority: 0,
    };
    assert.deepEqual(
      differingRoutingRuleFields(desired, {
        name: "role-default-spot",
        description: "spot then standard",
        enabled: true,
        chain_rule: false,
        cel_expression: 'model == "worker-default"',
        targets: [{ provider: "fireworks", weight: 1 }],
        fallbacks: ["fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us"],
        scope: "global",
        priority: 0,
      }),
      [],
      "the gateway's echo of the same rule must not differ every deploy",
    );
    assert.deepEqual(
      differingRoutingRuleFields(desired, {
        cel_expression: 'model == "worker-default"',
        targets: [{ provider: "fireworks", weight: 1 }],
        fallbacks: [],
      }),
      ["description", "fallbacks"],
      "a missing fallback chain is a difference, and an echoed default description is not a match",
    );
    // A rule pointing at the Spot name target differs from the same rule without
    // an explicit model, which keeps the incoming name.
    assert.deepEqual(
      differingRoutingRuleFields(
        { ...desired, targets: [{ provider: "fireworks", model: "worker-default", weight: 1 }] },
        { ...desired },
      ),
      ["targets"],
    );
  });

  it("does not count a key's resolved alias extras as a difference", () => {
    // The gateway carries an alias's resolved region and provider sub-configs,
    // none of which git owns. Only the fields the file names are compared.
    const desired = {
      provider: "bedrock",
      name: "k",
      fields: {
        aliases: { "us.anthropic.claude-sonnet-5-5": { model_id: "m", model_name: "m" } },
      },
    };
    assert.deepEqual(
      differingKeyFields(desired, {
        name: "k",
        aliases: {
          "us.anthropic.claude-sonnet-5-5": {
            model_id: "m",
            model_name: "m",
            description: "resolved",
            region: "us-west-2",
          },
        },
      }),
      [],
    );
  });
});

describe("the loop", () => {
  it("writes nothing when the gateway already matches, and says so", async () => {
    const { gateway, configPuts } = harness({});
    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(configText()),
    });

    assert.equal(result.outcome, "converged");
    assert.equal(result.changed, 0);
    // The client config matches; the one provider write is skipped because the
    // fake lists no providers, and both keys come back not-present.
    assert.deepEqual(configPuts, []);
    assert.equal(result.unchanged, 2, "the client config and the routing rule already match");
    assert.deepEqual(
      result.skipped.filter((entry) => entry.reason === "not-present").length,
      4,
      "two providers and two keys the fake gateway does not have",
    );
  });

  it("applies a live client edit inside one run, as a complete body", async () => {
    const { gateway, configPuts } = harness({
      observedClient: { enable_logging: false, log_retention_days: 30 },
    });
    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(clientOnly()),
    });

    assert.equal(result.changed, 1);
    assert.deepEqual(result.applied, [
      { section: "client", fields: ["enable_logging"] },
    ]);
    assert.equal(configPuts.length, 1);
    // The body is the server's own view with the file's field overlaid, never a
    // fragment: `PUT /api/config` assigns several client fields
    // unconditionally, so a body carrying only `enable_logging` would clear
    // `log_retention_days`.
    assert.deepEqual(configPuts[0].client_config, {
      enable_logging: true,
      log_retention_days: 30,
    });
    // And the framework config the server returned goes back untouched, because
    // `PUT /api/config` takes it as a value too.
    assert.deepEqual(configPuts[0].framework_config, {
      pricing_url: "https://example.test/pricing",
    });
  });

  it("never writes the admin account back, even when the server returns one", async () => {
    // The one key the echo must not carry. `GET /api/config` includes
    // `auth_config` whenever the admin row exists (bifrost/README.md, citing
    // `getConfig`), and `config.json` provisions that row with `is_enabled:
    // false`, so this gateway's read path returns it on every run. Echoing it
    // would make every deploy a write to the admin block -- the thing the
    // `governance` skip exists to refuse -- and what such a write does with a
    // masked password is pinned nowhere in this repo.
    //
    // The fake returns a redacted block deliberately: a real one would carry the
    // password, and the point is that neither shape reaches the PUT.
    const { gateway, configPuts } = harness({
      observedClient: { enable_logging: false },
    });
    const observedWithAuth = {
      ...matchingObserved(),
      client_config: { enable_logging: false },
      auth_config: {
        admin_username: "admin",
        // Masked, hashed, or real -- the loop writes none of them.
        admin_password: "********",
        is_enabled: false,
      },
    };
    const withAuth: ConfigGateway = {
      ...gateway,
      getConfig: async () => observedWithAuth,
    };

    await convergeConfig({
      gateway: withAuth,
      desired: liveConfigDesiredState(clientOnly()),
    });

    assert.equal(configPuts.length, 1, "the client edit still converges");
    assert.ok(
      !("auth_config" in configPuts[0]),
      `the PUT body must not carry auth_config: ${JSON.stringify(Object.keys(configPuts[0]))}`,
    );
    // And the rest of the echo is intact: dropping the admin block must not be a
    // licence to drop the settings the file does not name, which is why this is
    // an echo at all.
    assert.deepEqual(configPuts[0].framework_config, {
      pricing_url: "https://example.test/pricing",
    });
    assert.deepEqual(configPuts[0].client_config, {
      enable_logging: true,
    });
    // Nothing of the admin credential reaches the body in any other spelling.
    assert.doesNotMatch(JSON.stringify(configPuts[0]), /admin_password/);
  });

  it("applies a provider edit by merging onto the stored block", async () => {
    const { gateway, providerPuts } = harness({
      providers: {
        fireworks: {
          network_config: {
            base_url: "https://old.test",
            extra_headers_secret_vars: { Authorization: { value: "<redacted>" } },
          },
          concurrency_and_buffer_size: { concurrency: 4, buffer_size: 8 },
        },
      },
    });

    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(
        JSON.stringify({
          providers: {
            fireworks: {
              network_config: { base_url: "https://new.test" },
            },
          },
        }),
      ),
    });

    assert.equal(result.changed, 1);
    assert.equal(providerPuts.length, 1);
    // Merged, so the file's one field does not wipe the stored block; the
    // response-only field is not echoed back; and the concurrency block is
    // passed through because the route refuses a zero one.
    assert.deepEqual(providerPuts[0], {
      provider: "fireworks",
      body: {
        network_config: { base_url: "https://new.test" },
        concurrency_and_buffer_size: { concurrency: 4, buffer_size: 8 },
      },
    });
  });

  it("patches a provider key with only the fields that differed, never its value", async () => {
    const { gateway, keyPuts } = harness({
      keys: {
        fireworks: [
          {
            id: "key-id-1",
            name: "fireworks-primary",
            value: "sk-the-live-credential",
            models: ["m-1"],
            weight: 1,
          },
        ],
      },
    });

    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(
        JSON.stringify({
          providers: {
            fireworks: {
              keys: [
                {
                  name: "fireworks-primary",
                  value: "env.FIREWORKS_API_KEY",
                  models: ["m-1", "m-2"],
                  weight: 1,
                },
              ],
            },
          },
        }),
      ),
    });

    assert.equal(result.changed, 1);
    assert.deepEqual(keyPuts, [
      {
        provider: "fireworks",
        id: "key-id-1",
        body: { models: ["m-1", "m-2"] },
      },
    ]);
    // The credential is in the gateway's response and must not reach a request
    // built from it: `decodeKeyUpdate` keeps an omitted value.
    assert.ok(!JSON.stringify(keyPuts).includes("sk-the-live-credential"));
  });

  it("applies a framework-only edit in one complete body, not a fragment", async () => {
    // The reason this section is not its own smaller request: `PUT /api/config`
    // assigns several client fields from the payload unconditionally, so a body
    // carrying only `framework_config` would clear them. The client config goes
    // back exactly as the server reported it.
    const { gateway, configPuts } = harness({
      observedClient: { enable_logging: true, disable_content_logging: true },
      observedFramework: {
        pricing_url: "https://example.test/pricing",
        pricing_sync_interval: 86400,
      },
    });

    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(frameworkOnly()),
    });

    assert.equal(result.outcome, "converged");
    assert.equal(result.changed, 1);
    assert.deepEqual(result.applied, [
      { section: "framework", fields: ["pricing_sync_interval"] },
    ]);
    assert.equal(configPuts.length, 1);
    assert.deepEqual(configPuts[0], {
      client_config: { enable_logging: true, disable_content_logging: true },
      framework_config: {
        pricing_url: "https://example.test/pricing",
        pricing_sync_interval: 3600,
      },
    });
  });

  it("carries a client edit and a framework edit in one body, from one read", async () => {
    // Both sections are compared against the same `GET`, so they have to travel
    // together: a second body built from the same read would write the first
    // one's stale half back.
    const { gateway, configPuts } = harness({
      observedClient: { enable_logging: false },
      observedFramework: { pricing_sync_interval: 86400 },
    });

    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(
        JSON.stringify({
          client: { enable_logging: true },
          framework: { pricing: { pricing_sync_interval: 3600 } },
        }),
      ),
    });

    assert.equal(result.changed, 2, "two sections, one write, both counted");
    assert.deepEqual(result.applied, [
      { section: "client", fields: ["enable_logging"] },
      { section: "framework", fields: ["pricing_sync_interval"] },
    ]);
    assert.equal(configPuts.length, 1);
    assert.deepEqual(configPuts[0].client_config, { enable_logging: true });
    assert.deepEqual(configPuts[0].framework_config, {
      pricing_sync_interval: 3600,
    });
  });

  it("forces exactly one pricing sync per run, however much else moved", async () => {
    // Not a diff and not a `changed` entry: the force-sync is an action a
    // deploy takes every time, so a converged run with nothing to write still
    // forces one and still reports `changed: 0`.
    const { gateway, pricingSyncs } = harness({});

    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(clientOnly()),
    });

    assert.equal(pricingSyncs(), 1);
    assert.deepEqual(result.pricingSync, { outcome: "synced" });
    assert.equal(
      result.changed,
      0,
      "the sync must not read as a config change the file asked for",
    );
  });

  it("reports a refused pricing sync on the result, so the caller can log first", async () => {
    // A stale datasheet is wrong cost attribution and a bare model entry in
    // `/v1/models`, so a refused sync is a failed invocation rather than a
    // reported one. At the pinned tag there is no benign failure to confuse
    // this with: the endpoint has no lock and therefore no "a sync is already
    // running", and it only answers `503` when there is no config store at all.
    //
    // It is reported rather than thrown here, because the sections this loop
    // already wrote are logged by the caller: the throw lives there, after
    // `logConfig`, so a deploy that changed config and then had its sync refused
    // still names what it wrote (the review's finding on this PR).
    const { gateway, pricingSyncs } = harness({ failSync: true });

    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(clientOnly()),
    });

    assert.deepEqual(result.pricingSync, { outcome: "failed" });
    assert.equal(pricingSyncs(), 0);
  });

  it("fails the run when a write is refused, rather than reporting a partial converge", async () => {
    const { gateway } = harness({
      observedClient: { enable_logging: false },
      failPutConfig: true,
    });

    await assert.rejects(
      convergeConfig({
        gateway,
        desired: liveConfigDesiredState(clientOnly()),
      }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "convergence-failed",
    );
  });

  it("fails the run when a read is refused", async () => {
    const failing: ConfigGateway = {
      ...harness({}).gateway,
      getProvider: async () => {
        throw new Error("503");
      },
    };

    await assert.rejects(
      convergeConfig({
        gateway: failing,
        desired: liveConfigDesiredState(configText()),
      }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "config-unavailable",
    );
  });

  it("creates, updates and deletes routing rules to match the file", async () => {
    const declared = liveConfigDesiredState(
      JSON.stringify({
        governance: {
          routing_rules: [
            {
              name: "role-default-spot",
              cel_expression: 'model == "worker-default"',
              targets: [{ provider: "fireworks", weight: 1 }],
              fallbacks: ["fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us"],
              priority: 0,
            },
          ],
        },
      }),
    );

    const created = harness({ routingRules: [] });
    const createResult = await convergeConfig({ gateway: created.gateway, desired: declared });
    assert.equal(createResult.changed, 1);
    assert.deepEqual(created.routingRuleCreates, [
      {
        name: "role-default-spot",
        description: "",
        enabled: true,
        chain_rule: false,
        cel_expression: 'model == "worker-default"',
        targets: [{ weight: 1, provider: "fireworks" }],
        fallbacks: ["fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us"],
        scope: "global",
        priority: 0,
      },
    ]);

    const updated = harness({
      routingRules: [
        {
          id: "rule-1",
          name: "role-default-spot",
          description: "",
          enabled: true,
          chain_rule: false,
          cel_expression: 'model == "worker-default"',
          targets: [{ provider: "fireworks", weight: 1 }],
          fallbacks: [],
          scope: "global",
          priority: 0,
        },
      ],
    });
    const updateResult = await convergeConfig({ gateway: updated.gateway, desired: declared });
    assert.equal(updateResult.changed, 1);
    assert.equal(updated.routingRuleUpdates.length, 1);
    assert.equal(updated.routingRuleUpdates[0].id, "rule-1");
    assert.deepEqual(updated.routingRuleUpdates[0].body.fallbacks, [
      "fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us",
    ]);

    const unchanged = harness({
      routingRules: [
        {
          id: "rule-1",
          name: "role-default-spot",
          description: "",
          enabled: true,
          chain_rule: false,
          cel_expression: 'model == "worker-default"',
          targets: [{ provider: "fireworks", weight: 1 }],
          fallbacks: ["fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us"],
          scope: "global",
          priority: 0,
        },
      ],
    });
    const unchangedResult = await convergeConfig({ gateway: unchanged.gateway, desired: declared });
    assert.equal(unchangedResult.changed, 0);
    assert.equal(unchangedResult.unchanged, 1);
    assert.deepEqual(unchanged.routingRuleUpdates, []);

    const pruned = harness({
      routingRules: [
        {
          id: "rule-old",
          name: "old-rule",
          cel_expression: "true",
          targets: [{ provider: "fireworks", weight: 1 }],
          scope: "global",
          priority: 0,
        },
      ],
    });
    const prunedResult = await convergeConfig({ gateway: pruned.gateway, desired: declared });
    assert.equal(prunedResult.changed, 2, "one delete and one create");
    assert.deepEqual(pruned.routingRuleDeletes, ["rule-old"]);
    assert.equal(pruned.routingRuleCreates.length, 1);
  });

  it("never creates a provider or a key", async () => {
    const { gateway, providerPuts, keyPuts } = harness({});
    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(configText()),
    });

    // Nothing was written at all, and every absence is a skip. Decision 7: the
    // reconciler converges what exists and grants nothing.
    assert.deepEqual(providerPuts, []);
    assert.deepEqual(keyPuts, []);
    assert.equal(
      result.skipped.filter((entry) => entry.reason === "not-present").length,
      4,
    );
  });
});

describe("a provider the running gateway does not have", () => {
  /**
   * The two reads have to answer a `404` the same way, and this is the test that
   * says so at the loop rather than at the adapter.
   *
   * `getProvider` has always mapped `404` to `null`, so the provider loop skips a
   * provider that is only in the file. `listProviderKeys` threw on the same
   * `404`, so the keys loop one step later surfaced `config-unavailable` and
   * failed the whole invocation: a boot-only change, which the plan's split
   * table says is what adding a provider is, turned into a failed deploy. The
   * adapter half of the fix is in `config-convergence-gateway.test.ts`; this is
   * the half that proves the loop does the right thing with `null`.
   */
  it("skips its keys as not-present instead of failing the invocation", async () => {
    const { gateway, keyPuts } = harness({
      // Nothing about either provider exists on the gateway: the provider read
      // and the key list both come back as the `404`'s `null`.
      providers: {},
      keys: { fireworks: null, bedrock: null },
    });

    const result = await convergeConfig({
      gateway,
      desired: liveConfigDesiredState(configText()),
    });

    assert.equal(result.outcome, "converged");
    assert.deepEqual(keyPuts, [], "convergence never creates a key");
    // Both providers, both their keys, plus the two sections the file names and
    // the loop refuses. Nothing is `unchanged`, because nothing was found.
    const notPresent = result.skipped.filter((entry) => entry.reason === "not-present");
    assert.deepEqual(
      notPresent.map((entry) => entry.path),
      [
        "providers.fireworks",
        "providers.bedrock",
        "providers.fireworks.keys[name=fireworks-primary]",
        "providers.bedrock.keys[name=bedrock-task-role]",
      ],
    );
    assert.equal(result.changed, 0);
    assert.equal(result.unchanged, 2, "the client config and the routing rule still match");
  });

  it("still fails the run on a 5xx from the key list, which is an outage", async () => {
    // The other half of the rule: only a `404` is "not there". A `503` is the
    // gateway refusing to answer, and a deploy that read it as `not-present`
    // would go green over a loop that never ran.
    const failing: ConfigGateway = {
      ...harness({}).gateway,
      listProviderKeys: async () => {
        throw new Error("503");
      },
    };

    await assert.rejects(
      convergeConfig({
        gateway: failing,
        desired: liveConfigDesiredState(configText()),
      }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "config-unavailable",
    );
  });
});
