import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  bareModels,
  hasModelMetadata,
  refreshPricing,
  servedModels,
  type PricingRefreshGateway,
  type ServedModel,
} from "./pricing-refresh-core";
import { UNMANAGED_PROVIDERS } from "./governance-desired-state";
import { readBifrostConfig } from "../ecs";
import { JanitorFailure } from "./vk-janitor-core";

/**
 * The freshness half: what the workbench set serves, which of those rows the
 * catalog cannot describe, and the one forced sync every run makes.
 *
 * The acceptance criteria this file pins, one per group below:
 *
 * 1. A model the catalog cannot describe is **bare**, and that is the state the
 *    Ergo incident was in: listed with no context window and no price, which
 *    gp-pi renders as 128K / $0.
 * 2. Fireworks rows that share one datasheet row (a catalog-named alias and
 *    the role aliases beside it) are **one group**, so bare role aliases do not
 *    report as a fault forever.
 * 3. A healthy run pulls nothing: the check is reads, and 288 datasheet
 *    downloads a day is the thing the conditional exists to avoid.
 * 4. A refused sync is reported, not thrown: a datasheet without the row yet is
 *    upstream lag, and the re-read is what decides.
 * 5. A bare row that survives the sync is reported with the ids and the missing
 *    rows, not thrown: the run converges, and its `bifrost-pricing-bare` marker
 *    line is what the alarm counts. Throwing it was the shape the review
 *    rejected — a permanent gap in upstream's table would hold the reconciler's
 *    single `Errors` alarm in ALARM and a real failure behind it would tell
 *    nobody.
 */

/** A details row as `GET /api/models/details` returns one with metadata. */
const enriched = (name: string, provider: string) => ({
  name,
  provider,
  context_length: 1_048_576,
  max_input_tokens: 1_048_576,
  max_output_tokens: 393_216,
  input_cost_per_token: 0.00000045,
  output_cost_per_token: 0.0000018,
});

/** The same row with no catalog entry: every metadata field omitted. */
const bare = (name: string, provider: string) => ({ name, provider });

/**
 * The committed file's shape, reduced to what this module reads: a provider, its
 * keys, each key's models, and the aliases that name a wire id.
 */
const CONFIG = JSON.stringify({
  providers: {
    fireworks: {
      keys: [
        {
          name: "fireworks-primary",
          models: [
            "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
            "worker-default",
            "coordinator-default",
          ],
          aliases: {
            "accounts/fireworks/models/deepseek-v4p1-flash-1017-us": {
              model_id: "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
              model_name: "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
            },
            "worker-default": {
              model_id: "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
              model_name: "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
            },
            "coordinator-default": {
              model_id: "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
              model_name: "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
            },
          },
        },
      ],
    },
    bedrock: {
      keys: [
        {
          name: "bedrock-task-role",
          models: ["global.amazon.ergo-1.0", "global.anthropic.claude-sonnet-5-5"],
        },
      ],
    },
  },
});

const harness = (options: {
  rows?: Array<Record<string, unknown>>;
  failSync?: boolean;
  failReadFor?: string;
}) => {
  const syncs: number[] = [];
  let reads = 0;
  const gateway: PricingRefreshGateway = {
    listModelDetails: async (provider, query) => {
      reads++;
      if (options.failReadFor === query) throw new Error("503");
      return (options.rows ?? []).filter(
        (row) => row.provider === provider && row.name === query,
      );
    },
    forcePricingSync: async () => {
      if (options.failSync) throw new Error("500");
      syncs.push(Date.now());
    },
  };
  return { gateway, syncs, reads: () => reads };
};

describe("the models the file serves", () => {
  it("reads the key's models, and groups them by the row they inherit", () => {
    const models = servedModels(CONFIG);

    assert.deepEqual(
      models.map((entry) => `${entry.provider}/${entry.id}`),
      [
        "fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
        "fireworks/worker-default",
        "fireworks/coordinator-default",
        "bedrock/global.amazon.ergo-1.0",
        "bedrock/global.anthropic.claude-sonnet-5-5",
      ],
      "every listed name, which is what /v1/models shows",
    );
    // The two role aliases resolve to the catalog-named row, which is the one
    // the datasheet has and the one gp-pi copies from. That is what makes them
    // one group rather than three bare ids.
    assert.deepEqual(
      models.map((entry) => entry.source),
      [
        "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
        "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
        "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
        "global.amazon.ergo-1.0",
        "global.anthropic.claude-sonnet-5-5",
      ],
    );
  });

  it("accepts a bare-string alias and a missing alias as the same source", () => {
    const models = servedModels(
      JSON.stringify({
        providers: {
          fireworks: {
            keys: [
              {
                name: "k",
                models: ["legacy-alias", "plain-model"],
                aliases: { "legacy-alias": "wire-model" },
              },
            ],
          },
        },
      }),
    );

    assert.deepEqual(
      models.map((entry) => `${entry.id}=>${entry.source}`),
      ["legacy-alias=>wire-model", "plain-model=>plain-model"],
    );
  });

  it("checks the azure provider too now that it is managed, and still honours UNMANAGED_PROVIDERS", () => {
    // Until 2026-12-15 `azure` was in `UNMANAGED_PROVIDERS` and excluded from
    // the freshness check. The engineer made it a managed provider (with a
    // $100/month cap in the key template) and `UNMANAGED_PROVIDERS` is now
    // empty, so azure's models are checked like any other provider's. The
    // exclusion mechanism stays: a provider named in `UNMANAGED_PROVIDERS` is
    // excluded, and the list is empty today.
    const config = readBifrostConfig();
    assert.deepEqual(
      [...UNMANAGED_PROVIDERS],
      [],
      "azure is a managed provider as of 2026-12-15; re-adding an unmanaged entry would need this test revisited",
    );
    const azureModels = JSON.parse(config).providers.azure.keys.flatMap(
      (key: { models: string[] }) => key.models,
    );
    assert.ok(azureModels.length > 0, "config.json's azure key serves no models");

    const served = servedModels(config);
    assert.ok(
      served.some((entry) => entry.provider === "azure"),
      "a managed provider's models must be in the freshness check",
    );
    const azureEntries = served.filter((entry) => entry.provider === "azure");
    assert.deepEqual(
      azureEntries.map((entry) => entry.id).sort(),
      ["Microsoft-Decision-1.1", "gpt-6-luna-decisions"],
      "config.json's azure key serves the two specialised decisions models",
    );
    assert.deepEqual(
      azureEntries
        .map((entry) => `${entry.id}=>${entry.source}`)
        .sort(),
      ["Microsoft-Decision-1.1=>Microsoft-Decision-1.1", "gpt-6-luna-decisions=>gpt-6-luna"],
      "the azure key's alias model_name must point at the priced datasheet row for each model",
    );
    // Everything managed is there: the loop covers every provider in config.json.
    assert.ok(served.some((entry) => entry.provider === "bedrock"));
    assert.ok(served.some((entry) => entry.provider === "fireworks"));

    // The opt-in complexity-routing alias inherits the catalog-named row the
    // other Fireworks names use, so its bare listing is grouped rather than
    // reported as a fault, and its fail-open requests price from that row.
    const routerEntry = served.find(
      (entry) => entry.provider === "fireworks" && entry.id === "router-default",
    );
    assert.ok(
      routerEntry,
      "config.json's fireworks key must serve router-default, the pilot's opt-in name",
    );
    assert.equal(
      routerEntry.source,
      "accounts/fireworks/models/deepseek-v4p1-flash-1214-us",
      "router-default's model_name must be the catalog-named Fireworks model so the freshness check groups it with its enriched sibling",
    );
  });
});

describe("what counts as bare", () => {
  it("needs a context window and a price, and reads presence rather than truth", () => {
    assert.equal(
      hasModelMetadata(enriched("m", "bedrock")),
      true,
      "a row with a window and a price is what /v1/models carries",
    );
    assert.equal(
      hasModelMetadata({ name: "m", provider: "bedrock" }),
      false,
      "every metadata field omitted is the incident's entry",
    );
    assert.equal(
      hasModelMetadata({
        name: "m",
        provider: "p",
        context_length: 128_000,
      }),
      false,
      "a window and no price is still $0 logged on every request",
    );
    // A free model is not a fault: the route omits a field it has no value for,
    // so a present 0 is a real price and this must not fight it forever.
    assert.equal(
      hasModelMetadata({
        name: "m",
        provider: "p",
        context_length: 128_000,
        input_cost_per_token: 0,
      }),
      true,
    );
  });

  it("reports a group only when none of its ids carries metadata", () => {
    const models = servedModels(CONFIG);
    const rows = new Map<string, Record<string, unknown> | undefined>([
      [
        "fireworks\u0000accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
        enriched(
          "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
          "fireworks",
        ),
      ],
      [
        "fireworks\u0000worker-default",
        bare("worker-default", "fireworks"),
      ],
      [
        "fireworks\u0000coordinator-default",
        bare("coordinator-default", "fireworks"),
      ],
      ["bedrock\u0000global.amazon.ergo-1.0", bare("global.amazon.ergo-1.0", "bedrock")],
      [
        "bedrock\u0000global.anthropic.claude-sonnet-5-5",
        enriched("global.anthropic.claude-sonnet-5-5", "bedrock"),
      ],
    ]);

    const report = bareModels(models, rows);
    // The Ergo row is the bare one; the two Fireworks role aliases are safe
    // because the catalog-named sibling carries their metadata.
    assert.deepEqual(report.ids, ["global.amazon.ergo-1.0"]);
    assert.deepEqual(report.sources, ["global.amazon.ergo-1.0"]);
  });

  it("reports every id of a group whose one datasheet row is gone", () => {
    // The residual risk: upstream drops or renames the row all three Fireworks
    // names inherit from. The listing is then bare for all three, and the ids
    // are what a person sees.
    const models = servedModels(CONFIG).filter(
      (entry) => entry.provider === "fireworks",
    );
    const report = bareModels(models, new Map());

    assert.deepEqual(report.ids, [
      "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
      "worker-default",
      "coordinator-default",
    ]);
    assert.deepEqual(report.sources, [
      "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
    ]);
  });
});

describe("the refresh", () => {
  const fireworksAndBedrock = (): ServedModel[] => servedModels(CONFIG);

  it("pulls once even when every served model is described", async () => {
    // The healthy five-minute tick, and the change this half made on
    // 2026-12-01: the pull is unconditional, because a conditional one can only
    // discover a missing row and never an upstream price correction on a row
    // that already exists. The cost is a datasheet fetch per tick; the check
    // after it is what turns the fetch into a verdict.
    const { gateway, syncs, reads } = harness({
      rows: fireworksAndBedrock().map((model) =>
        enriched(model.id, model.provider),
      ),
    });

    const result = await refreshPricing({
      gateway,
      models: fireworksAndBedrock(),
    });

    assert.deepEqual(result, {
      bareAfter: 0,
      synced: 1,
      ids: [],
      sources: [],
    });
    assert.equal(syncs.length, 1, "one pull per run");
    assert.equal(reads(), 5, "one read per listed name, after the pull");
  });

  it("does not pull a second time when the caller already did", async () => {
    // A deploy's config half ends with the same `POST`, seconds earlier. A
    // second fetch would read the same bytes and could make two halves of one
    // run report different catalog states.
    const { gateway, syncs } = harness({
      rows: [enriched("m", "bedrock")],
    });

    const result = await refreshPricing({
      gateway,
      models: [{ provider: "bedrock", id: "m", source: "m" }],
      alreadySynced: true,
    });

    assert.deepEqual(result, {
      bareAfter: 0,
      synced: 0,
      ids: [],
      sources: [],
    });
    assert.equal(syncs.length, 0);
  });

  it("reads the catalog after its own sync, and reports a row that is still missing", async () => {
    // The gateway's own sequence: the pull fetches a datasheet that has no row
    // for the model, and the one read after it finds nothing. That is the Ergo
    // incident with the sync in the right place and the row genuinely absent.
    let reads = 0;
    const gateway: PricingRefreshGateway = {
      listModelDetails: async () => {
        reads++;
        return [];
      },
      forcePricingSync: async () => {},
    };

    const result = await refreshPricing({
      gateway,
      models: [
        {
          provider: "bedrock",
          id: "global.amazon.ergo-1.0",
          source: "global.amazon.ergo-1.0",
        },
      ],
    });

    assert.equal(result.bareAfter, 1, "reported, not thrown");
    assert.deepEqual(result.ids, ["global.amazon.ergo-1.0"]);
    assert.equal(reads, 1, "one read, after the pull: not a check before and after");
  });

  it("reports a refused sync rather than throwing it, and the read decides", async () => {
    // An unreachable datasheet is not evidence that our metadata is wrong. The
    // sync failing is reported (`synced: 0`), and the read after it is what
    // decides whether the deployment is serving a bare row — here it is not, so
    // the run converges and says the pull did not happen.
    const gateway: PricingRefreshGateway = {
      listModelDetails: async (provider, query) => [enriched(query, provider)],
      forcePricingSync: async () => {
        throw new Error("500");
      },
    };

    const result = await refreshPricing({
      gateway,
      models: [{ provider: "bedrock", id: "m", source: "m" }],
    });

    assert.deepEqual(result, {
      bareAfter: 0,
      synced: 0,
      ids: [],
      sources: [],
    });
  });

  it("reports a bare row that survives the sync, naming the ids", async () => {
    // Reported, not thrown: the gateway keeps listing the model at a 128K window
    // and $0, which is a gap in upstream's table rather than a failed run. The
    // ids and the missing rows travel in the result so the handler can log them
    // and a metric filter can alarm on them (decision 20 of
    // `docs/bifrost-reconciler.md`).
    const { gateway, syncs } = harness({ rows: [] });

    const result = await refreshPricing({
      gateway,
      models: [
        { provider: "bedrock", id: "global.amazon.ergo-1.0", source: "global.amazon.ergo-1.0" },
      ],
    });

    assert.deepEqual(result, {
      bareAfter: 1,
      synced: 1,
      ids: ["global.amazon.ergo-1.0"],
      sources: ["global.amazon.ergo-1.0"],
    });
    assert.equal(syncs.length, 1, "it pulled before it reported");
  });

  /**
   * `/api/models/details` is a *search*, and the grouped check must not read a
   * near miss as "the row is there". Both directions, because the failure is
   * asymmetric: an enriched near miss counted as the model's row hides a bare
   * model and the tick never syncs, which is the incident happening silently.
   */
  it("does not accept a near miss as the model's own row", async () => {
    const gateway: PricingRefreshGateway = {
      listModelDetails: async () => [
        // An enriched sibling — another Ergo version — returned first because
        // the route matched fuzzily.
        enriched("global.amazon.ergo-1.0-mini", "bedrock"),
        bare("global.amazon.ergo-1.0", "bedrock"),
      ],
      forcePricingSync: async () => {},
    };

    const result = await refreshPricing({
      gateway,
      models: [
        {
          provider: "bedrock",
          id: "global.amazon.ergo-1.0",
          source: "global.amazon.ergo-1.0",
        },
      ],
    });

    assert.equal(result.bareAfter, 1, "a near miss is not the model's row");
  });

  it("finds the model's own row when it is not the first one returned", async () => {
    let calls = 0;
    const gateway: PricingRefreshGateway = {
      listModelDetails: async (provider, query) => {
        calls++;
        // The bare check sees the exact row in second place, after an enriched
        // near miss; had it taken the first row, the model would have read as
        // bare and failed the run.
        void provider;
        void query;
        return [
          enriched("global.amazon.ergo-1.0-mini", "bedrock"),
          enriched("global.amazon.ergo-1.0", "bedrock"),
        ];
      },
      forcePricingSync: async () => {},
    };

    const result = await refreshPricing({
      gateway,
      models: [
        {
          provider: "bedrock",
          id: "global.amazon.ergo-1.0",
          source: "global.amazon.ergo-1.0",
        },
      ],
    });

    assert.deepEqual(result, {
      bareAfter: 0,
      synced: 1,
      ids: [],
      sources: [],
    });
    assert.equal(calls, 1);
  });

  it("does not accept another provider's row of the same name", async () => {
    const gateway: PricingRefreshGateway = {
      listModelDetails: async () => [
        enriched("global.amazon.ergo-1.0", "openai"),
      ],
      forcePricingSync: async () => {},
    };

    const result = await refreshPricing({
      gateway,
      models: [
        {
          provider: "bedrock",
          id: "global.amazon.ergo-1.0",
          source: "global.amazon.ergo-1.0",
        },
      ],
    });

    assert.equal(result.bareAfter, 1, "another provider's row is not this model's");
  });

  it("does not pull a second time when the caller already did", async () => {
    // A deploy's config half ends with the same `POST`, seconds earlier. A second
    // fetch would read the same bytes and could make two halves of one run
    // report different catalog states. The bare row it reports is still reported,
    // and still not thrown.
    const { gateway, syncs } = harness({ rows: [] });

    const result = await refreshPricing({
      gateway,
      models: [
        {
          provider: "bedrock",
          id: "global.amazon.ergo-1.0",
          source: "global.amazon.ergo-1.0",
        },
      ],
      alreadySynced: true,
    });

    assert.equal(syncs.length, 0, "the config half already pulled");
    assert.deepEqual(result, {
      bareAfter: 1,
      synced: 0,
      ids: ["global.amazon.ergo-1.0"],
      sources: ["global.amazon.ergo-1.0"],
    });
  });

  it("fails the run on a refused catalog read, which is an outage not an answer", async () => {
    const { gateway } = harness({ failReadFor: "global.amazon.ergo-1.0" });

    await assert.rejects(
      refreshPricing({
        gateway,
        models: [
          { provider: "bedrock", id: "global.amazon.ergo-1.0", source: "global.amazon.ergo-1.0" },
        ],
      }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "config-unavailable",
    );
  });
});

describe("the run's deadline", () => {
  it("hands one deadline to the sync and to every catalog read", async () => {
    // One bound for the half, not one per call: the adapter combines it with its
    // own 60s per-call bound, and the caller only has to know about this one.
    const deadline = new AbortController().signal;
    const seen: Array<AbortSignal | undefined> = [];
    const gateway: PricingRefreshGateway = {
      forcePricingSync: async (signal) => {
        seen.push(signal);
      },
      listModelDetails: async (provider, query, signal) => {
        seen.push(signal);
        return [enriched(query, provider)];
      },
    };

    await refreshPricing({
      gateway,
      models: [
        { provider: "bedrock", id: "a", source: "a" },
        { provider: "bedrock", id: "b", source: "b" },
      ],
      deadline,
    });

    assert.equal(seen.length, 3, "one sync and two reads");
    for (const signal of seen) assert.equal(signal, deadline);
  });

  it("stops at the deadline instead of starting a read with no budget left", async () => {
    // A read started at the deadline would spend the adapter's full 60s per-call
    // bound, which is the platform kill this deadline exists to avoid.
    let reads = 0;
    const gateway: PricingRefreshGateway = {
      forcePricingSync: async () => {},
      listModelDetails: async (provider, query) => {
        reads++;
        return [enriched(query, provider)];
      },
    };

    await assert.rejects(
      refreshPricing({
        gateway,
        models: [
          { provider: "bedrock", id: "a", source: "a" },
          { provider: "bedrock", id: "b", source: "b" },
        ],
        deadline: AbortSignal.abort(),
      }),
      (error: unknown) => {
        assert.ok(error instanceof JanitorFailure);
        assert.equal(error.code, "config-unavailable");
        assert.match(error.message, /time budget/);
        return true;
      },
    );
    assert.equal(reads, 0, "nothing was read after the deadline");
  });

  it("reports a read in flight as out of time rather than as a bare row", async () => {
    // The dishonest alternative is a verdict it never reached: a read abandoned
    // at the deadline says nothing about whether the model is bare.
    const controller = new AbortController();
    const gateway: PricingRefreshGateway = {
      forcePricingSync: async () => {},
      listModelDetails: (_provider, _query, deadline) =>
        new Promise((_resolve, reject) => {
          deadline?.addEventListener("abort", () =>
            reject(new Error("the operation was aborted")),
          );
        }),
    };

    const started = Date.now();
    const refresh = refreshPricing({
      gateway,
      models: [{ provider: "bedrock", id: "a", source: "a" }],
      deadline: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);

    await assert.rejects(refresh, (error: unknown) => {
      assert.ok(error instanceof JanitorFailure);
      assert.equal(error.code, "config-unavailable");
      assert.match(error.message, /time budget/);
      return true;
    });
    assert.ok(
      Date.now() - started < 5_000,
      "the deadline ended the read, not the test",
    );
  });

  it("still reports a refused sync that a healthy deadline did not touch", async () => {
    // The deadline changes nothing about decision 20's semantics: a sync the
    // gateway refuses is `synced: 0` and the read after it decides.
    const { gateway } = harness({ failSync: true, rows: [] });

    const result = await refreshPricing({
      gateway,
      models: [
        { provider: "bedrock", id: "global.amazon.ergo-1.0", source: "global.amazon.ergo-1.0" },
      ],
      deadline: AbortSignal.timeout(5_000),
    });

    assert.deepEqual(result, {
      bareAfter: 1,
      synced: 0,
      ids: ["global.amazon.ergo-1.0"],
      sources: ["global.amazon.ergo-1.0"],
    });
  });
});
