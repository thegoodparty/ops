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
import { JanitorFailure } from "./vk-janitor-core";

/**
 * The freshness half: what the workbench set serves, which of those rows the
 * catalog cannot describe, and the one forced sync when one is bare.
 *
 * The acceptance criteria this file pins, one per group below:
 *
 * 1. A model the catalog cannot describe is **bare**, and that is the state the
 *    Ergo incident was in: listed with no context window and no price, which
 *    gp-pi renders as 128K / $0.
 * 2. The three Fireworks rows that share one datasheet row are **one group**, so
 *    the two role aliases — bare by design — do not report as a fault forever.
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

  it("pulls nothing when every served model is described", async () => {
    // The healthy five-minute tick. This is the answer to "288 datasheet pulls a
    // day": the check is five small reads, and the download only happens when a
    // row is missing.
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
      bareBefore: 0,
      bareAfter: 0,
      synced: 0,
      ids: [],
      sources: [],
    });
    assert.equal(syncs.length, 0);
    assert.equal(reads(), 5, "one read per listed name, and no write");
  });

  it("syncs once when a row is bare, and reports both counts", async () => {
    // The gateway's own sequence: the catalog has no row for the model, the
    // forced sync fetches the datasheet that now has one, and the second read
    // finds it. That is the Ergo incident with the sync in the right place.
    let call = 0;
    const gateway: PricingRefreshGateway = {
      listModelDetails: async (provider, query) => {
        call++;
        return call === 1 ? [] : [enriched(query, provider)];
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
      bareBefore: 1,
      bareAfter: 0,
      synced: 1,
      ids: [],
      sources: [],
    });
    assert.equal(call, 2, "one read to find it, one to prove the sync fixed it");
  });

  it("reports a refused sync rather than throwing it", async () => {
    // A datasheet without the row yet is upstream lag. The sync failing is news,
    // but the re-read is what decides whether the deployment is serving a bare
    // row — and here it is not, so the run converges and names the sync it
    // managed without.
    let call = 0;
    const gateway: PricingRefreshGateway = {
      listModelDetails: async (provider, query) => {
        call++;
        return call <= 1 ? [] : [enriched(query, provider)];
      },
      forcePricingSync: async () => {
        throw new Error("500");
      },
    };

    const result = await refreshPricing({
      gateway,
      models: [{ provider: "bedrock", id: "m", source: "m" }],
    });

    assert.deepEqual(result, {
      bareBefore: 1,
      bareAfter: 0,
      synced: 0,
      ids: [],
      sources: [],
    });
  });

  it("reports a bare row that survives the sync, and does not throw", async () => {
    // A row upstream has not published is not this function's failure: nothing
    // here can make the datasheet carry it, and a thrown error on every tick
    // would hold the janitor's single `Errors` alarm in ALARM, masking a real
    // governance or revocation failure behind it. So the run converges, names
    // the ids and the missing rows, and a metric filter on the line is what
    // raises the alarm (`bifrost-vk-janitor.ts`).
    const { gateway, syncs } = harness({ rows: [] });

    const result = await refreshPricing({
      gateway,
      models: [
        { provider: "bedrock", id: "global.amazon.ergo-1.0", source: "global.amazon.ergo-1.0" },
      ],
    });

    assert.deepEqual(result, {
      bareBefore: 1,
      bareAfter: 1,
      synced: 1,
      ids: ["global.amazon.ergo-1.0"],
      sources: ["global.amazon.ergo-1.0"],
    });
    assert.equal(syncs.length, 1, "it still tried the sync before reporting");
  });

  it("names every served id that inherits one missing row", async () => {
    // The three Fireworks names over one datasheet row: the report has to name
    // what `/v1/models` shows *and* the row whose absence caused it.
    const { gateway } = harness({ rows: [] });

    const result = await refreshPricing({
      gateway,
      models: fireworksAndBedrock(),
    });

    // The committed file serves two Bedrock ids and three Fireworks names over
    // one row; with nothing in the catalog every one of them is bare, and the
    // three Fireworks names share one source.
    assert.equal(result.bareAfter, result.ids.length);
    assert.ok(result.ids.includes("worker-default"));
    assert.ok(result.ids.includes("coordinator-default"));
    assert.ok(result.ids.includes("accounts/fireworks/models/deepseek-v4p1-flash-1017-us"));
    assert.ok(result.sources.includes("accounts/fireworks/models/deepseek-v4p1-flash-1017-us"));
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
        // The bare check sees the exact row in second place; had it taken the
        // first row, the model would have read as bare and been synced.
        void provider;
        void query;
        return [
          enriched("global.amazon.ergo-1.0-mini", "bedrock"),
          enriched("global.amazon.ergo-1.0", "bedrock"),
        ];
      },
      forcePricingSync: async () => {
        throw new Error("should not be called");
      },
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
      bareBefore: 0,
      bareAfter: 0,
      synced: 0,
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
