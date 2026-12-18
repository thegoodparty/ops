import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { MembershipDirectory, VirtualKey } from "./vk-mint-core";
import { VK_DESCRIPTION } from "./vk-marker";
import {
  JanitorFailure,
  type JanitorGateway,
} from "./vk-janitor-core";
import type { ConfigGateway } from "./config-convergence-core";
import type { PricingRefreshGateway } from "./pricing-refresh-core";
import type {
  DatasheetEntryView,
  ModelMetadataGateway,
} from "./model-metadata";
import { createJanitorHandler, type JanitorDeps } from "./vk-janitor-handler";
import { VK_JANITOR_PRICING_BARE_MARKER } from "./vk-janitor-contract";
import {
  decideInvokeAttempt,
  parseReconcilerSummary,
  type ReconcilerSummary,
} from "./reconciler-summary";

/**
 * The handler's wiring: the summary and per-key lines a run emits, the
 * fail-closed statuses, and the one property decision 3 is emphatic about —
 * no key value and no setup token in a log line.
 */

const NOW = new Date("2026-10-29T12:00:00.000Z");
const SETUP_TOKEN = "setup-token-value-that-must-not-be-logged";
const KEY_VALUE = "sk-bf-the-key-that-must-not-be-logged";

const key = (overrides: Partial<VirtualKey> & { name: string }): VirtualKey => ({
  id: `id-${overrides.name}`,
  value: KEY_VALUE,
  is_active: true,
  expires_at: null,
  delete_after_expire: null,
  description: VK_DESCRIPTION,
  // The governance shape the harness's template converges to, so a test that is
  // about revocation is not also exercising the convergence loop's diff. Every
  // key below is already at its desired state unless it says otherwise.
  calendar_aligned: true,
  provider_configs: [
    {
      provider: "bedrock",
      allowed_models: ["us.anthropic.claude-sonnet-5-5"],
      allow_all_keys: true,
      keys: [],
    },
  ],
  ...overrides,
});

/** One served model plus a client field, for a test about both halves. */
const SERVED_ONE_MODEL_WITH_CLIENT = JSON.stringify({
  client: { enable_logging: true },
  providers: {
    bedrock: {
      keys: [{ name: "bedrock-task-role", models: ["global.amazon.ergo-1.0"] }],
    },
  },
});

/** One served model, so a freshness test says which id it is about. */
const SERVED_ONE_MODEL = JSON.stringify({
  providers: {
    bedrock: {
      keys: [{ name: "bedrock-task-role", models: ["global.amazon.ergo-1.0"] }],
    },
  },
});

/**
 * The committed metadata document in its correct empty state. Every test that is
 * not about the metadata half uses this, so the fake gateway below is never
 * called and the summary reads `applied: 0, removed: 0, drift: 0`.
 */
const EMPTY_METADATA = JSON.stringify({ entries: [] });

const harness = (options: {
  keys?: VirtualKey[];
  members?: readonly string[];
  userIds?: Record<string, string | null>;
  directoryError?: Error;
  tokenError?: Error;
  governanceError?: Error;
  configError?: Error;
  template?: Record<string, unknown>;
  overrides?: Record<string, unknown>;
  /** The committed file's text. Defaults to one the fake gateway already matches. */
  configText?: string;
  /** The gateway's own `GET /api/config` view. */
  observedConfig?: Record<string, unknown>;
  /** Replaces the whole config gateway, for a test about its writes. */
  configGateway?: (
    base: ConfigGateway & PricingRefreshGateway,
  ) => ConfigGateway & PricingRefreshGateway;
  /** `GET /api/models/details` answers, keyed by `provider/id`. */
  modelDetails?: Record<string, Array<Record<string, unknown>>>;
  /** The committed metadata document's text. Defaults to the empty document. */
  metadataText?: string;
  metadataError?: Error;
  /** `GET /api/models/datasheet/entry` answers, keyed by `provider/model/mode`. */
  datasheetEntries?: Record<string, DatasheetEntryView | null>;
  /** Replaces the whole metadata gateway, for a test about its writes. */
  metadataGateway?: (base: ModelMetadataGateway) => ModelMetadataGateway;
  /** Overridable so a test can prove the shared clock without waiting 95s. */
  gatewayHalvesBudgetMs?: number;
  /** Overridable so a test can prove the failure margin without waiting 25s. */
  gatewayHalvesFailureMarginMs?: number;
  /**
   * How long the revocation half's key list takes. The model halves' clock is
   * armed at handler entry, so a slow earlier phase is what proves the clock is
   * anchored there rather than at the moment the halves start.
   */
  gatewayListDelayMs?: number;
  /** What `listOverrides` answers, for a test about the `retired` list. */
  storedOverrides?: Array<{
    id: string;
    provider: string;
    model: string;
    mode: string;
  }>;
}) => {
  const logs: Record<string, unknown>[] = [];
  // The seam is two shapes, and the alarm reads the raw one: a structured entry
  // is written as JSON and a string is written as it stands (`logPricing`'s
  // marker). Captured separately so a test can assert on the exact line
  // CloudWatch tokenises rather than on a re-serialisation of it.
  const lines: string[] = [];
  const updates: Array<{ id: string; body: Record<string, unknown> }> = [];
  const configPuts: Array<Record<string, unknown>> = [];
  const overrideWrites: Array<Record<string, unknown>> = [];
  const overrideDeletes: string[] = [];
  let pricingSyncs = 0;

  const directory: MembershipDirectory = {
    getUserId: async (email) => options.userIds?.[email] ?? null,
    listMemberUserIds: async () => options.members ?? ["user-1"],
  };
  const gateway: JanitorGateway = {
    list: async () => {
      if (options.gatewayListDelayMs) {
        await new Promise((resolve) =>
          setTimeout(resolve, options.gatewayListDelayMs),
        );
      }
      return { keys: options.keys ?? [], totalCount: options.keys?.length ?? 0 };
    },
    update: async (id, body) => {
      updates.push({ id, body });
      return key({ name: "updated", id });
    },
  };

  // The gateway's config view and the committed file agree, so a test that is
  // not about config convergence gets an empty diff and no write. `client`
  // carries one field the file also carries; `governance` is in the file and
  // deliberately not converged (`env-reference`), which is what the default
  // summary's `skipped: 2` counts.
  const observedConfig = options.observedConfig ?? {
    client_config: { enable_logging: true },
    framework_config: {},
  };
  const configText =
    options.configText ??
    JSON.stringify({ client: { enable_logging: true }, governance: { auth_config: {} } });

  const modelDetails = options.modelDetails ?? {};
  const baseConfigGateway: ConfigGateway & PricingRefreshGateway = {
    getConfig: async () => observedConfig,
    putConfig: async (body) => {
      configPuts.push(body);
    },
    getProvider: async () => null,
    putProvider: async () => {},
    listProviderKeys: async () => [],
    putProviderKey: async () => {},
    listRoutingRules: async () => [],
    createRoutingRule: async () => {},
    updateRoutingRule: async () => {},
    deleteRoutingRule: async () => {},
    forcePricingSync: async () => {
      pricingSyncs++;
    },
    // Keyed by `provider/id`; a missing entry is the row the catalog does not
    // have, which is what a bare model looks like from here.
    listModelDetails: async (provider, query) =>
      modelDetails[`${provider}/${query}`] ?? [],
  };

  const baseMetadataGateway: ModelMetadataGateway = {
    getDatasheetEntry: async (provider, model, mode) =>
      options.datasheetEntries?.[`${provider}/${model}/${mode}`] ?? null,
    saveOverride: async (body) => {
      overrideWrites.push(body);
    },
    deleteOverride: async (id) => {
      overrideDeletes.push(id);
      return "deleted";
    },
    listOverrides: async () => options.storedOverrides ?? [],
  };

  const deps: JanitorDeps = {
    readSetupToken: async () => {
      if (options.tokenError) throw options.tokenError;
      return SETUP_TOKEN;
    },
    readGovernance: async () => {
      if (options.governanceError) throw options.governanceError;
      return {
        // The shape every key is already at, so a test that is not about
        // convergence gets an empty diff and an empty write log.
        template: (options.template ?? {
          provider_configs: [
            { provider: "bedrock", allowed_models: ["us.anthropic.claude-sonnet-5-5"], key_ids: ["*"] },
          ],
          calendar_aligned: true,
        }) as never,
        overrides: (options.overrides ?? {}) as never,
      };
    },
    readConfig: async () => {
      if (options.configError) throw options.configError;
      return configText;
    },
    createDirectory: async () => {
      if (options.directoryError) throw options.directoryError;
      return directory;
    },
    createGateway: () => gateway,
    readModelMetadata: async () => {
      if (options.metadataError) throw options.metadataError;
      return options.metadataText ?? EMPTY_METADATA;
    },
    createMetadataGateway: () =>
      options.metadataGateway
        ? options.metadataGateway(baseMetadataGateway)
        : baseMetadataGateway,
    createConfigGateway: () =>
      options.configGateway
        ? options.configGateway(baseConfigGateway)
        : baseConfigGateway,
    log: (entry) => {
      if (typeof entry === "string") {
        lines.push(entry);
        return;
      }
      logs.push(entry);
    },
    now: () => NOW,
    gatewayHalvesBudgetMs: options.gatewayHalvesBudgetMs,
    gatewayHalvesFailureMarginMs: options.gatewayHalvesFailureMarginMs,
  };

  return {
    handler: createJanitorHandler(deps),
    logs,
    lines,
    updates,
    configPuts,
    overrideWrites,
    overrideDeletes,
    pricingSyncs: () => pricingSyncs,
  };
};

describe("the janitor handler", () => {
  /**
   * The convergence summary one run emits. Every revocation test below sees it,
   * because the same invocation now does both jobs; a test that is about
   * revocation names it here rather than repeating it. `changed: 0` is the
   * assertion those tests are really making about the second job: the fake
   * gateway's keys are already converged.
   */
  /**
   * The run's own summary, emitted last on every successful invocation. Its
   * shape is the contract the deploy's poll reads (`reconciler-summary.ts`), and
   * every test below sees it, so it is written here once.
   *
   * `config.unchanged: 1` and `config.skipped: 2` are the harness's default file:
   * one client field that already matches, plus the two sections config
   * convergence names and refuses ($schema, governance). `config.pricingSyncs`
   * is 1 on every deploy, because the sync is an action rather than a diff, and
   * 0 on a tick, which does not run the half at all.
   */
  const runSummary = (overrides: {
    revocation?: Record<string, unknown>;
    governance?: Record<string, unknown>;
    config?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    pricing?: Record<string, unknown>;
    outcome?: string;
    trigger?: string;
  } = {}) => ({
    event: "reconciler-run",
    outcome: overrides.outcome ?? "converged",
    trigger: overrides.trigger ?? "unknown",
    revocation:
      overrides.revocation ??
      { outcome: "ok", kept: 0, deactivated: 1, skipped: 0 },
    governance:
      overrides.governance ??
      { outcome: "converged", changed: 0, unchanged: 0, skipped: 1 },
    // The default is the scheduled tick's answer: decision 16 makes the deploy
    // the trigger that owns config convergence, so a tick reports `not-run`
    // rather than doing it. Every test that expects a config write passes
    // `trigger: "deploy"`.
    config:
      overrides.config ??
      { outcome: "not-run", changed: 0, unchanged: 0, skipped: 0, pricingSyncs: 0 },
    // The metadata half runs on both triggers. The default document is empty, so
    // there is nothing to assert and nothing to retire.
    metadata:
      overrides.metadata ??
      { outcome: "converged", applied: 0, removed: 0, drift: 0, unchanged: 0 },
    // The freshness half runs on every trigger and pulls once per run: on a
    // deploy the config half has already forced it, and on a tick (or an
    // unrecognised event, which does not run the config half) this half does, so
    // the count is 0 or 1 by trigger rather than a constant.
    pricing: overrides.pricing ?? {
      outcome: "converged",
      bareAfter: 0,
      synced: (overrides.trigger ?? "unknown") === "deploy" ? 0 : 1,
    },
  });

  const reconcilerSummary = (managedKeys: number, unchanged: number) => ({
    event: "vk-reconciler",
    outcome: "converged",
    members: 1,
    managedKeys,
    changed: 0,
    unchanged,
    skipped: 0,
    minted: 0,
  });

  it("logs a summary and one deactivation line, and nothing secret", async () => {
    const { handler, logs, updates } = harness({
      keys: [key({ name: "gone@goodparty.org" })],
      members: ["user-1"],
      userIds: { "gone@goodparty.org": "user-9" },
    });

    const result = await handler({ action: "reconcile" });

    assert.equal(result.revocation.deactivated.length, 1);
    assert.equal(updates.length, 1);
    assert.deepEqual(logs, [
      {
        event: "vk-janitor",
        outcome: "ok",
        members: 1,
        managedKeys: 1,
        kept: 0,
        deactivated: 1,
        skipped: 0,
      },
      {
        event: "vk-janitor",
        outcome: "deactivated",
        name: "gone@goodparty.org",
        reason: "not-a-member",
      },
      // Not a member, so convergence skips it too: a deactivated key is not
      // converged to a shape its departing owner would keep.
      {
        event: "vk-reconciler",
        outcome: "converged",
        members: 1,
        managedKeys: 1,
        changed: 0,
        unchanged: 0,
        skipped: 1,
        minted: 0,
      },
      {
        event: "vk-reconciler",
        outcome: "skipped",
        name: "gone@goodparty.org",
        reason: "not-a-member",
      },
      runSummary(),
    ]);
    // Decision 3's rule, applied to this job too: a key appears in a response
    // body and must not appear in a log line. The setup token is worse.
    const logged = JSON.stringify(logs);
    assert.ok(!logged.includes(KEY_VALUE));
    assert.ok(!logged.includes(SETUP_TOKEN));
  });

  it("leaves a member's key alone and says how many it kept", async () => {
    const { handler, logs, updates } = harness({
      keys: [key({ name: "jeff@goodparty.org" })],
      members: ["user-1"],
      userIds: { "jeff@goodparty.org": "user-1" },
    });

    await handler({ action: "reconcile" });

    assert.deepEqual(updates, []);
    assert.deepEqual(logs, [
      {
        event: "vk-janitor",
        outcome: "ok",
        members: 1,
        managedKeys: 1,
        kept: 1,
        deactivated: 0,
        skipped: 0,
      },
      reconcilerSummary(1, 1),
      runSummary({
        revocation: { outcome: "ok", kept: 1, deactivated: 0, skipped: 0 },
        governance: { outcome: "converged", changed: 0, unchanged: 1, skipped: 0 },
      }),
    ]);
  });

  it("logs and skips a key whose name is not an email, without failing the run", async () => {
    const { handler, logs, updates } = harness({
      keys: [key({ name: "jdoe" })],
      members: ["user-1"],
      userIds: { jdoe: "user-1" },
    });

    await handler({ action: "reconcile" });

    assert.deepEqual(updates, []);
    // Both halves name it: the shape mismatch is a human's to fix, so neither
    // job leaves it to a count.
    const skipped = logs.filter((entry) => entry.outcome === "skipped");
    assert.deepEqual(skipped, [
      { event: "vk-janitor", outcome: "skipped", name: "jdoe", reason: "owner-not-an-email" },
      {
        event: "vk-reconciler",
        outcome: "skipped",
        name: "jdoe",
        reason: "owner-not-an-email",
      },
    ]);
  });

  it("uses the injected clock for the retention deadline", async () => {
    const { handler, updates } = harness({
      keys: [key({ name: "gone@goodparty.org" })],
      members: ["user-1"],
      userIds: {},
    });

    await handler({ action: "reconcile" });

    assert.equal(updates[0].body.expires_at, "2027-01-27T12:00:00Z");
  });

  it("logs an abort for an empty group and does not throw", async () => {
    const { handler, logs, updates } = harness({
      keys: [key({ name: "jeff@goodparty.org" })],
      members: [],
    });

    const result = await handler({ action: "reconcile" });

    assert.equal(result.revocation.outcome, "aborted");
    assert.deepEqual(updates, []);
    assert.deepEqual(logs, [
      { event: "vk-janitor", outcome: "aborted", reason: "group-empty", members: 0 },
      // The config half still ran: it reads no group, and an unrelated directory
      // read must not decide whether a config change landed.
      runSummary({
        outcome: "not-converged",
        revocation: { outcome: "aborted", kept: 0, deactivated: 0, skipped: 0 },
        governance: { outcome: "aborted", changed: 0, unchanged: 0, skipped: 0 },
      }),
    ]);
  });

  it("fails the invocation, with a reason, when the reader role cannot be assumed", async () => {
    const { handler, logs } = harness({
      directoryError: new Error("AccessDenied"),
    });

    await assert.rejects(
      handler({ action: "reconcile" }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "membership-unavailable",
    );
    assert.deepEqual(logs, [
      {
        event: "vk-janitor",
        outcome: "failed",
        reason: "membership-unavailable",
        trigger: "unknown",
      },
    ]);
  });

  it("fails the invocation when the setup token cannot be read", async () => {
    const { handler, logs } = harness({ tokenError: new Error("no secret") });

    await assert.rejects(
      handler({ action: "reconcile" }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "gateway-unavailable",
    );
    assert.deepEqual(logs, [
      {
        event: "vk-janitor",
        outcome: "failed",
        reason: "gateway-unavailable",
        trigger: "unknown",
      },
    ]);
  });

  it("keeps the revocation audit when the convergence half fails afterwards", async () => {
    // The key is deactivated before the convergence half's read fails. The name
    // and reason must still reach the log: on the next tick that key carries its
    // deletion timer, is counted as `already-inactive`, and never appears again,
    // so losing this line loses the only record of who was revoked and why.
    const { handler, logs } = harness({
      keys: [key({ name: "gone@goodparty.org" })],
      members: ["user-1"],
      userIds: {},
      // The revocation loop reads the group and the keys; this fails later, in
      // the convergence half's desired-state read.
      overrides: { "gone@goodparty.org": { budgets: [{ max_limit: 1, reset_duration: "1M" }] } },
      governanceError: new Error("AccessDenied on /bifrost/governance-overrides"),
    });

    await assert.rejects(
      handler({ action: "reconcile" }),
      (error: unknown) =>
        error instanceof JanitorFailure &&
        error.code === "desired-state-unavailable",
    );

    // The audit lines come first, then the failure. The order is the assertion:
    // revocation logged what it did before the run went red.
    assert.deepEqual(logs, [
      {
        event: "vk-janitor",
        outcome: "ok",
        members: 1,
        managedKeys: 1,
        kept: 0,
        deactivated: 1,
        skipped: 0,
      },
      {
        event: "vk-janitor",
        outcome: "deactivated",
        name: "gone@goodparty.org",
        reason: "owner-unresolved",
      },
      {
        event: "vk-janitor",
        outcome: "failed",
        reason: "desired-state-unavailable",
        trigger: "unknown",
      },
    ]);
  });

  it("fails the invocation when a governance document cannot be read, after revocation has run", async () => {
    const { handler, logs } = harness({
      // No managed key, so revocation writes nothing and the only write the run
      // could make is a convergence one — which it never reaches.
      keys: [],
      members: ["user-1"],
      userIds: {},
      governanceError: new Error("AccessDenied on /bifrost/governance-overrides"),
    });

    await assert.rejects(
      handler({ action: "reconcile" }),
      (error: unknown) =>
        error instanceof JanitorFailure &&
        error.code === "desired-state-unavailable",
    );
    // Revocation ran and said so; convergence then failed the run. A parameter
    // the deploy has not written yet is a red invocation rather than a guess at
    // the fleet's shape, and step 6's alarm counts it.
    assert.deepEqual(logs, [
      {
        event: "vk-janitor",
        outcome: "ok",
        members: 1,
        managedKeys: 0,
        kept: 0,
        deactivated: 0,
        skipped: 0,
      },
      {
        event: "vk-janitor",
        outcome: "failed",
        reason: "desired-state-unavailable",
        trigger: "unknown",
      },
    ]);
    // The parameter's value is never in a log line, and neither is the error's
    // message: the reason is a code.
    assert.doesNotMatch(JSON.stringify(logs), /AccessDenied/);
  });

  it("converges a key whose governance differs, and logs the fields that did", async () => {
    const { handler, logs, updates } = harness({
      // Already at the harness template, so the only difference the overrides
      // introduce is the budget.
      keys: [key({ name: "jeff@goodparty.org" })],
      members: ["user-1"],
      userIds: { "jeff@goodparty.org": "user-1" },
      overrides: {
        "jeff@goodparty.org": { budgets: [{ max_limit: 250, reset_duration: "1M" }] },
      },
    });

    const result = await handler({ action: "reconcile" });

    assert.equal(result.governance.outcome, "converged");
    assert.equal(result.governance.changed, 1);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].body.budgets, [
      { max_limit: 250, reset_duration: "1M" },
    ]);
    assert.deepEqual(logs.at(-2), {
      event: "vk-reconciler",
      outcome: "converged",
      name: "jeff@goodparty.org",
      fields: ["budgets"],
    });
    assert.deepEqual(logs.at(-1), runSummary({
      revocation: { outcome: "ok", kept: 1, deactivated: 0, skipped: 0 },
      governance: { outcome: "converged", changed: 1, unchanged: 0, skipped: 0 },
    }));
    // Still no key value anywhere in the log.
    assert.ok(!JSON.stringify(logs).includes(KEY_VALUE));
  });

  /**
   * Step 4's half, through the handler rather than the core: the parameter's
   * text reaches the loop, a change to it is one `PUT`, and a refused write
   * fails the invocation so the deploy's poll cannot read it as converged.
   */
  it("converges the gateway's live config from the parameter, in one write, then forces a sync", async () => {
    const { handler, logs, configPuts, pricingSyncs } = harness({
      keys: [],
      members: ["user-1"],
      configText: JSON.stringify({ client: { enable_logging: true } }),
      observedConfig: { client_config: { enable_logging: false } },
    });

    const result = await handler({ action: "reconcile", trigger: "deploy" });

    assert.equal(result.config.outcome, "converged");
    assert.equal(result.config.changed, 1);
    assert.deepEqual(result.config.pricingSync, { outcome: "synced" });
    assert.equal(pricingSyncs(), 1, "one forced pricing sync per deploy");
    assert.deepEqual(configPuts, [
      { client_config: { enable_logging: true }, framework_config: {} },
    ]);
    // The summary line, then the per-section lines, then the run's summary: they
    // name fields rather than values.
    assert.deepEqual(logs.at(-3), {
      event: "bifrost-config-reconciler",
      outcome: "converged",
      changed: 1,
      unchanged: 0,
      skipped: 2,
      pricingSync: "synced",
    });
    assert.deepEqual(logs.at(-2), {
      event: "bifrost-config-reconciler",
      outcome: "converged",
      section: "client",
      fields: ["enable_logging"],
    });
    assert.deepEqual(logs.at(-1), runSummary({
      trigger: "deploy",
      revocation: { outcome: "ok", kept: 0, deactivated: 0, skipped: 0 },
      governance: { outcome: "converged", changed: 0, unchanged: 0, skipped: 0 },
      config: {
        outcome: "converged",
        changed: 1,
        unchanged: 0,
        skipped: 2,
        pricingSyncs: 1,
      },
    }));
    assert.equal(result.summary.outcome, "converged");
    assert.equal(result.summary.trigger, "deploy");
  });

  it("does not converge config on a scheduled tick, and says so", async () => {
    // Decision 16 bounds config convergence at a deploy. A tick that converged
    // it anyway would be a different promise than the plan makes, and it would
    // erase a dashboard edit within five minutes with no deploy behind it.
    let configGatewayBuilt = 0;
    const { handler, configPuts } = harness({
      keys: [],
      members: ["user-1"],
      configText: JSON.stringify({ client: { enable_logging: true } }),
      observedConfig: { client_config: { enable_logging: false } },
      configGateway: (base) => {
        configGatewayBuilt++;
        return base;
      },
    });

    const result = await handler({ action: "reconcile", trigger: "schedule" });

    assert.equal(result.config.outcome, "not-run");
    assert.equal(result.config.reason, "not-this-trigger");
    assert.deepEqual(configPuts, []);
    assert.equal(
      configGatewayBuilt,
      1,
      "one build, and it is the freshness half's: the config half returned not-run without building a client, while the freshness half reads the same parameter and lists models on every trigger",
    );
    // A scheduled tick with nothing else to do is still `converged`: the config
    // half is not its job, which is exactly why the summary records `not-run`
    // rather than failing the tick.
    assert.equal(result.summary.outcome, "converged");
    assert.equal(result.summary.config.outcome, "not-run");
  });

  /**
   * The freshness half, which runs on both triggers. Two things it owns: one
   * forced datasheet pull per run, so an upstream correction to a model that
   * already looks right lands within five minutes, and the check that a served
   * model is described at all after that pull.
   */
  it("checks the served models on a tick and pulls nothing when they are described", async () => {
    const { handler, pricingSyncs, logs, lines } = harness({
      keys: [],
      members: ["user-1"],
      configText: SERVED_ONE_MODEL,
      modelDetails: {
        "bedrock/global.amazon.ergo-1.0": [
          {
            name: "global.amazon.ergo-1.0",
            provider: "bedrock",
            context_length: 868_928,
            max_input_tokens: 868_928,
            max_output_tokens: 131_072,
            input_cost_per_token: 0.000001,
            output_cost_per_token: 0.000003,
          },
        ],
      },
    });

    const result = await handler({ action: "reconcile", trigger: "schedule" });

    // The pull is the whole point of rung 3: a conditional one could only ever
    // find a missing row, never an upstream price correction.
    assert.equal(pricingSyncs(), 1, "every tick pulls the datasheet once");
    assert.deepEqual(result.pricing, { bareAfter: 0, synced: 1, ids: [], sources: [] });
    assert.deepEqual(result.summary.pricing, {
      outcome: "converged",
      bareAfter: 0,
      synced: 1,
    });
    // Nothing to report on a healthy run, so no line: this runs every five
    // minutes.
    assert.ok(!logs.some((entry) => entry.event === "bifrost-pricing-refresh"));
    // And no marker, which is the line the alarm counts: a healthy tick is a
    // published zero from `defaultValue`, not a marker the filter would count.
    assert.deepEqual(lines, []);
  });

  it("logs the governance change before a later half fails, so it is not lost", async () => {
    // `logConvergence` used to sit after the try, which was fine while
    // governance was the last half to write. It is not any more: a pricing
    // failure threw past it, and the per-key line naming what governance just
    // changed was never written — and the next tick finds those keys converged
    // and calls them `unchanged`, so the names never appear again. Logged
    // immediately, as `logRevocation` is.
    const { handler, logs } = harness({
      keys: [key({ name: "jeff@goodparty.org" })],
      members: ["user-1"],
      userIds: { "jeff@goodparty.org": "user-1" },
      overrides: {
        "jeff@goodparty.org": { budgets: [{ max_limit: 250, reset_duration: "1M" }] },
      },
      configText: SERVED_ONE_MODEL,
      // A refused catalog read: the freshness half still throws for that (it is
      // an outage, not an answer), and it throws after governance has written.
      configGateway: (base) => ({
        ...base,
        listModelDetails: async () => {
          throw new Error("503");
        },
      }),
    });

    await assert.rejects(
      handler({ action: "reconcile", trigger: "schedule" }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "config-unavailable",
    );

    const governance = logs.filter(
      (entry) => entry.event === "vk-reconciler" && entry.name === "jeff@goodparty.org",
    );
    assert.deepEqual(governance, [
      {
        event: "vk-reconciler",
        outcome: "converged",
        name: "jeff@goodparty.org",
        fields: ["budgets"],
      },
    ]);
    // And it comes before the failure line, which is the record of the throw.
    assert.equal(logs.at(-1)?.reason, "config-unavailable");
  });

  it("logs the config half before the freshness half can fail on a deploy", async () => {
    // The same loss, one half later: `logConfig` used to run in `finishRun`,
    // after the freshness half. A deploy that writes the config and then finds a
    // bare model threw past it, so the sections it changed were named nowhere and
    // the next run reads them as already converged.
    const { handler, logs, configPuts } = harness({
      keys: [],
      members: ["user-1"],
      configText: SERVED_ONE_MODEL_WITH_CLIENT,
      observedConfig: { client_config: { enable_logging: false } },
      configGateway: (base) => ({
        ...base,
        listModelDetails: async () => {
          throw new Error("503");
        },
      }),
    });

    await assert.rejects(
      handler({ action: "reconcile", trigger: "deploy" }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "config-unavailable",
    );

    assert.equal(configPuts.length, 1, "the config write happened before the throw");
    // The summary line and the section line, and not the `not-present` skip
    // lines, which carry a path rather than a section.
    assert.deepEqual(
      logs
        .filter(
          (entry) =>
            entry.event === "bifrost-config-reconciler" &&
            (entry.section !== undefined || entry.pricingSync !== undefined),
        )
        .map((entry) => entry.section ?? "summary"),
      ["summary", "client"],
    );
    assert.equal(logs.at(-1)?.reason, "config-unavailable");
  });

  it("logs the config half before a refused pricing sync, which the deploy fails on", async () => {
    // The same loss inside one half: `convergeConfig` writes the sections and
    // then forces the sync, so a refused sync threw past the log of what it had
    // just written, and the retry found those sections converged and called them
    // `unchanged` -- their names never appeared in any log. The sync failure is
    // reported on the result now, the log runs, and the throw follows it.
    const { handler, logs, configPuts } = harness({
      keys: [],
      members: ["user-1"],
      configText: SERVED_ONE_MODEL_WITH_CLIENT,
      observedConfig: { client_config: { enable_logging: false } },
      configGateway: (base) => ({
        ...base,
        forcePricingSync: async () => {
          throw new Error("503");
        },
      }),
    });

    await assert.rejects(
      handler({ action: "reconcile", trigger: "deploy" }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "pricing-sync-failed",
    );

    assert.equal(configPuts.length, 1, "the config write happened before the throw");
    // The summary line and the section line, and not the `not-present` skip
    // lines, which carry a path rather than a section.
    assert.deepEqual(
      logs
        .filter(
          (entry) =>
            entry.event === "bifrost-config-reconciler" &&
            (entry.section !== undefined || entry.pricingSync !== undefined),
        )
        .map((entry) => entry.section ?? "summary"),
      ["summary", "client"],
    );
    // The summary is the record of the refusal, written before the throw.
    const summary = logs.find((entry) => entry.pricingSync !== undefined);
    assert.equal(summary?.pricingSync, "failed");
    assert.equal(summary?.outcome, "converged", "the sections did converge");
    assert.equal(logs.at(-1)?.reason, "pricing-sync-failed");
  });

  it("reports a bare model on the tick instead of failing the invocation", async () => {
    // The behaviour change and its reason: a bare row is a gap in upstream's
    // table, and throwing it held the janitor's single `Errors` alarm in ALARM,
    // so a real governance failure behind it paged nobody. The run converges,
    // the summary line carries `bareAfter` and the ids, and a marker line is
    // what the metric filter counts (`bifrost-vk-janitor.test.ts`).
    const { handler, logs, lines } = harness({
      keys: [],
      members: ["user-1"],
      configText: SERVED_ONE_MODEL,
      modelDetails: {},
    });

    const result = await handler({ action: "reconcile", trigger: "schedule" });

    assert.equal(result.summary.outcome, "converged");
    assert.equal(result.pricing.bareAfter, 1);
    assert.deepEqual(result.summary.pricing, {
      outcome: "converged",
      bareAfter: 1,
      synced: 1,
    });
    const line = logs.find((entry) => entry.event === "bifrost-pricing-refresh");
    assert.deepEqual(line, {
      event: "bifrost-pricing-refresh",
      outcome: "converged",
      bareAfter: 1,
      synced: 1,
      ids: ["global.amazon.ergo-1.0"],
      sources: ["global.amazon.ergo-1.0"],
    });
    // No `failed` line and no throw: `Errors` is not incremented, which is the
    // whole point of the split.
    assert.ok(!logs.some((entry) => entry.outcome === "failed"));
    // The marker the alarm counts, as the line CloudWatch tokenises: the phrase
    // first, then the facts an operator needs. It is raw rather than JSON because
    // the filter is a quoted phrase, and a phrase tokenises the whole line
    // whatever prefix the Lambda runtime put in front of it.
    assert.equal(lines.length, 1, "exactly one marker line on a bare run");
    const [markerLine] = lines;
    assert.ok(
      markerLine.startsWith(`${VK_JANITOR_PRICING_BARE_MARKER} `),
      "the marker is the first token, which is what a phrase filter finds",
    );
    const marker = JSON.parse(
      markerLine.slice(VK_JANITOR_PRICING_BARE_MARKER.length + 1),
    );
    assert.deepEqual(marker, {
      bareAfter: 1,
      ids: ["global.amazon.ergo-1.0"],
      sources: ["global.amazon.ergo-1.0"],
    });
    // Precisely one kind of line: the run-summary line for the same tick does not
    // contain the marker, so `"<marker>"` selects the marker and nothing else
    // this handler writes.
    assert.ok(
      !JSON.stringify(logs).includes(VK_JANITOR_PRICING_BARE_MARKER),
      "the summary line does not carry the marker",
    );
  });

  it("fails the invocation when the gateway refuses a config write", async () => {
    const { handler, logs } = harness({
      keys: [],
      members: ["user-1"],
      configText: JSON.stringify({ client: { enable_logging: true } }),
      observedConfig: { client_config: { enable_logging: false } },
      configGateway: (base) => ({
        ...base,
        putConfig: async () => {
          throw new Error("PUT /api/config refused");
        },
      }),
    });

    await assert.rejects(
      handler({ action: "reconcile", trigger: "deploy" }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "convergence-failed",
    );
    // No summary was returned, which is what the platform reports as a
    // FunctionError; the failure line is the record that it was this loop.
    assert.deepEqual(logs.at(-1), {
      event: "vk-janitor",
      outcome: "failed",
      reason: "convergence-failed",
      trigger: "deploy",
    });
  });

  it("fails the invocation when /bifrost/config cannot be read", async () => {
    const { handler, logs } = harness({
      keys: [],
      members: ["user-1"],
      configError: new Error("AccessDenied on /bifrost/config"),
    });

    await assert.rejects(
      handler({ action: "reconcile", trigger: "deploy" }),
      (error: unknown) =>
        error instanceof JanitorFailure &&
        error.code === "desired-state-unavailable",
    );
    assert.deepEqual(logs.at(-1), {
      event: "vk-janitor",
      outcome: "failed",
      reason: "desired-state-unavailable",
      trigger: "deploy",
    });
    assert.doesNotMatch(JSON.stringify(logs), /AccessDenied/);
  });

  it("abandons the metadata half at the run deadline instead of running past it", async () => {
    // The metadata half makes one read per entry; a gateway that answers slowly
    // but never fails would otherwise walk the invocation past the function
    // timeout, and the platform would kill it with no `failed` line to read.
    const metadataText = JSON.stringify({
      entries: [
        {
          provider: "fireworks",
          model: "accounts/fireworks/models/a",
          mode: "chat",
          is_custom: true,
          pricing_patch: { context_length: 128000 },
          reason: "deadline test",
        },
        {
          provider: "fireworks",
          model: "accounts/fireworks/models/b",
          mode: "chat",
          is_custom: true,
          pricing_patch: { context_length: 128000 },
          reason: "deadline test",
        },
      ],
    });
    const hang = (deadline?: AbortSignal) =>
      new Promise<never>((_, reject) => {
        deadline?.addEventListener(
          "abort",
          () => reject(new Error("aborted at the deadline")),
          { once: true },
        );
      });
    const { handler } = harness({
      keys: [],
      members: ["user-1"],
      metadataText,
      gatewayHalvesBudgetMs: 50,
      metadataGateway: (base) => ({
        ...base,
        getDatasheetEntry: async (_p, _m, _mode, deadline) => hang(deadline),
      }),
    });
    let timer: NodeJS.Timeout;
    const hung = new Promise((resolve) => {
      timer = setTimeout(() => resolve("hung"), 2_000);
    });
    const settled = await Promise.race([
      handler({ action: "reconcile", trigger: "schedule" }).then(
        () => null,
        (error) => error,
      ),
      hung,
    ]);
    clearTimeout(timer!);
    assert.notEqual(
      settled,
      "hung",
      "the run must stop at the deadline, not hang the invocation",
    );
    assert.equal((settled as { code?: string }).code, "metadata-deadline");
  });

  it("spends the model halves' clock from handler entry, not from the moment they start", async () => {
    // The platform's 120s covers the whole invocation, so a slow earlier phase
    // (here the revocation half's key list) has to come out of the same budget.
    // Started where the halves run rather than at handler entry -- the shape
    // this test exists to refuse -- the metadata half would still get its full
    // 300ms and the run would settle past the invocation's own deadline, which
    // in production is the platform's kill with no `failed` line.
    const metadataText = JSON.stringify({
      entries: [
        {
          provider: "fireworks",
          model: "accounts/fireworks/models/a",
          mode: "chat",
          is_custom: true,
          pricing_patch: { context_length: 128000 },
          reason: "anchoring test",
        },
      ],
    });
    const hang = (deadline?: AbortSignal) =>
      new Promise<never>((_, reject) => {
        deadline?.addEventListener(
          "abort",
          () => reject(new Error("aborted at the deadline")),
          { once: true },
        );
      });
    const startedAt = Date.now();
    const { handler } = harness({
      keys: [],
      members: ["user-1"],
      metadataText,
      // An earlier phase that consumes most of the invocation. The revocation
      // half lists the keys once and the governance half lists them again, so
      // two 200ms reads is ~400ms of a 300ms budget: by the time the metadata
      // half runs, there is nothing left.
      gatewayListDelayMs: 200,
      gatewayHalvesBudgetMs: 300,
      metadataGateway: (base) => ({
        ...base,
        getDatasheetEntry: async (_p, _m, _mode, deadline) => hang(deadline),
      }),
    });
    let timer: NodeJS.Timeout;
    const hung = new Promise((resolve) => {
      timer = setTimeout(() => resolve("hung"), 2_000);
    });
    const settled = await Promise.race([
      handler({ action: "reconcile", trigger: "schedule" }).then(
        () => null,
        (error) => error,
      ),
      hung,
    ]);
    clearTimeout(timer!);
    assert.notEqual(
      settled,
      "hung",
      "the run must stop at the shared clock, not wait out a fresh one",
    );
    assert.equal(
      (settled as { code?: string }).code,
      "metadata-deadline",
      "the run settles with a named failure rather than an overrun",
    );
    // Measured and not just named: a clock armed where the halves start would
    // hand the stalled metadata read its full 300ms *after* the 400ms earlier
    // phase, settling at ~700ms. Anchored at handler entry it is already
    // expired by then, so the run ends with the earlier phase.
    assert.ok(
      Date.now() - startedAt < 600,
      "the earlier phase came out of the halves' budget instead of being added to it",
    );
  });

  it("caps the shared clock at Lambda's own remaining time less the failure margin", async () => {
    // A context that is handed a lease with less than a full budget left is the
    // other half of the anchoring fix: the clock must shorten to
    // `remaining - margin`, so the `failed` line and the reply still have room
    // after the halves stop.
    const metadataText = JSON.stringify({
      entries: [
        {
          provider: "fireworks",
          model: "accounts/fireworks/models/a",
          mode: "chat",
          is_custom: true,
          pricing_patch: { context_length: 128000 },
          reason: "context test",
        },
      ],
    });
    const hang = (deadline?: AbortSignal) =>
      new Promise<never>((_, reject) => {
        deadline?.addEventListener(
          "abort",
          () => reject(new Error("aborted at the deadline")),
          { once: true },
        );
      });
    const startedAt = Date.now();
    const { handler } = harness({
      keys: [],
      members: ["user-1"],
      metadataText,
      gatewayHalvesBudgetMs: 60_000,
      gatewayHalvesFailureMarginMs: 40,
      metadataGateway: (base) => ({
        ...base,
        getDatasheetEntry: async (_p, _m, _mode, deadline) => hang(deadline),
      }),
    });
    let timer: NodeJS.Timeout;
    const hung = new Promise((resolve) => {
      timer = setTimeout(() => resolve("hung"), 1_000);
    });
    const settled = await Promise.race([
      handler(
        { action: "reconcile", trigger: "schedule" },
        { getRemainingTimeInMillis: () => 140 },
      ).then(
        () => null,
        (error) => error,
      ),
      hung,
    ]);
    clearTimeout(timer!);
    assert.notEqual(settled, "hung", "the context's countdown must end the run");
    assert.equal((settled as { code?: string }).code, "metadata-deadline");
    assert.ok(
      Date.now() - startedAt < 500,
      "the clock is remaining-minus-margin, not the configured 60s budget",
    );
  });
});

/**
 * The contract the deploy's poll actually depends on: the handler's **real
 * return value**, JSON-serialised the way `aws lambda invoke` writes it to the
 * outfile, read back by `parseReconcilerSummary`.
 *
 * This test exists because the defect it covers could not be seen from either
 * side alone. `reconciler-summary.test.ts` fed the parser a bare
 * `ReconcilerSummary`, and the tests above assert on `result.summary`; both were
 * green while the two never met, because the handler returns a `JanitorRun` and
 * the parser read only the top level. Every deploy's converge step failed with
 * "the run returned no summary", including a fully converged one.
 *
 * So it drives the real handler and passes its real reply through the
 * serialisation boundary, not a hand-written fixture.
 */
describe("the reply the deploy's poll reads", () => {
  it("parses the handler's own return value, serialised, as converged", async () => {
    const { handler } = harness({ keys: [], members: ["user-1"] });

    const run = await handler({ action: "reconcile", trigger: "deploy" });
    const decision = decideInvokeAttempt({
      kind: "ok",
      payload: JSON.stringify(run),
    });

    assert.equal(
      decision.kind,
      "converged",
      `a converged run must not read as "no summary": ${JSON.stringify(decision)}`,
    );
    assert.equal(parseReconcilerSummary(JSON.stringify(run))?.trigger, "deploy");
  });

  it("reads a scheduled tick's reply too, which is the same shape", async () => {
    // The tick returns the same `JanitorRun`, so the shape is one contract
    // rather than a deploy-only one. Its config half is `not-run`, and a tick is
    // allowed to say that where a deploy is not.
    const { handler } = harness({ keys: [], members: ["user-1"] });

    const run = await handler({ action: "reconcile", trigger: "schedule" });
    const summary = parseReconcilerSummary(JSON.stringify(run));

    assert.equal(summary?.outcome, "converged");
    assert.equal(summary?.trigger, "schedule");
    assert.equal(summary?.config.outcome, "not-run");
  });

  it("reads the wrapper's counts, so the failure line names the loop", async () => {
    // `not-converged` from a deploy whose config half never ran: the parse has to
    // survive to the counts, because `formatFailure` and the failure line print
    // them. A parse that returned the wrapper's outline without its loops would
    // get a summary the poll then dereferenced.
    const { handler } = harness({ keys: [], members: [] });

    const run = await handler({ action: "reconcile", trigger: "deploy" });
    const decision = decideInvokeAttempt({
      kind: "ok",
      payload: JSON.stringify(run),
    });

    assert.equal(decision.kind, "not-converged");
    assert.equal(
      (decision as { summary?: ReconcilerSummary }).summary?.governance.outcome,
      "aborted",
      "the poll's failure message reads governance.outcome off the parsed summary",
    );
  });
});
