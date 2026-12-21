import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  checkModelMetadataOverrides,
  formatModelMetadataProblems,
  METADATA_PARAMS_FIELDS,
  METADATA_PRICING_FIELDS,
  modelMetadataDocument,
  modelMetadataParameterValue,
  reconcileModelMetadata,
  type DatasheetEntryView,
  type ModelMetadataEntry,
  type ModelMetadataGateway,
} from "./model-metadata";
import { JanitorFailure } from "./vk-janitor-core";
import { MODEL_METADATA_OVERRIDES_PATH } from "../model-metadata-parameters";

/**
 * The committed model metadata: the document's own rules, and the lifecycle that
 * makes it temporary.
 *
 * Three behaviours carry the whole feature and each is asserted below: an entry
 * is applied when upstream cannot describe the model, deleted when upstream can
 * and agrees, and reported as drift when upstream can and disagrees.
 */

const entry = (
  overrides: Partial<ModelMetadataEntry> = {},
): ModelMetadataEntry => ({
  provider: "bedrock",
  model: "global.amazon.ergo-1.0",
  mode: "chat",
  is_custom: true,
  pricing_patch: {
    context_length: 1_000_000,
    max_output_tokens: 131_072,
    input_cost_per_token: 0.000001,
  },
  ...overrides,
});

const document = (entries: Array<Record<string, unknown>>): string =>
  JSON.stringify({
    // `$comment` is documentation and is stripped before publication; a
    // document with it must validate.
    $comment: ["why this file exists"],
    // Every entry carries a reason, which the document requires; a test that is
    // about its absence builds its entry by hand.
    entries: entries.map((raw) => ({ reason: "test", ...raw })),
  });

/** The same document with a `retired` list beside its entries. */
const documentWithRetired = (
  retired: Array<Record<string, unknown>>,
  entries: Array<Record<string, unknown>> = [],
): string =>
  JSON.stringify({
    entries: entries.map((raw) => ({ reason: "test", ...raw })),
    retired: retired.map((raw) => ({ reason: "test", ...raw })),
  });

/** One valid document entry, so only the field under test varies. */
const VALID_ENTRY = {
  provider: "bedrock",
  model: "global.amazon.ergo-1.0",
  mode: "chat",
  is_custom: true,
  reason: "Bedrock model card",
  pricing_patch: { context_length: 1_000_000 },
};

/** A written entry, as the fake gateway records it. */
type Written = Parameters<ModelMetadataGateway["saveOverride"]>[0];

const harness = (options: {
  views?: Record<string, DatasheetEntryView | null>;
  readError?: boolean;
  writeError?: boolean;
  deleteError?: boolean;
  listError?: boolean;
  /** What `listOverrides` answers: the stored overrides across all targets. */
  stored?: Array<{ id: string; provider: string; model: string; mode: string }>;
}) => {
  const views = options.views ?? {};
  const written: Written[] = [];
  const deleted: string[] = [];
  const reads: string[] = [];

  const gateway: ModelMetadataGateway = {
    getDatasheetEntry: async (provider, model, mode) => {
      const key = `${provider}/${model}/${mode}`;
      reads.push(key);
      if (options.readError) throw new Error("503");
      return views[key] ?? null;
    },
    saveOverride: async (body) => {
      if (options.writeError) throw new Error("400");
      written.push(body);
    },
    deleteOverride: async (id) => {
      if (options.deleteError) throw new Error("500");
      deleted.push(id);
      return "deleted";
    },
    listOverrides: async () => {
      if (options.listError) throw new Error("503");
      return options.stored ?? [];
    },
  };

  return { gateway, written, deleted, reads };
};

describe("the committed document", () => {
  it("is valid", () => {
    const text = fs.readFileSync(MODEL_METADATA_OVERRIDES_PATH, "utf8");

    assert.deepEqual(checkModelMetadataOverrides(text), []);
    // The published parameter value drops the `$comment` prose, and it has to
    // keep fitting the standard tier: a metadata assertion per model fits
    // without sharing the gateway's own config file, which is a boot document
    // with its own budget.
    assert.ok(modelMetadataParameterValue(text).length < 4096);
  });

  it("asserts the metadata of the Fireworks model the set gained on 2026-12-15", () => {
    // 1214 entered the set one day after Fireworks published it, and Bifrost's
    // datasheet carries no row for it under any fireworks id (checked
    // 2026-12-15: proxied `huggingface/fireworks-ai` and `openrouter` rows only).
    // Without this entry /v1/models lists the model bare, the harness falls back
    // to 128K and $0, and every request logs at $0: the 2026-12-01 Ergo
    // incident. The name is pinned here rather than derived
    // from config.json so that a later repoint fails this test and is told to
    // move or retire the assertion instead of leaving the new model bare.
    const model = "accounts/fireworks/models/deepseek-v4p1-flash-1214-us";
    const config = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "config.json"), "utf8"),
    ) as { providers: { fireworks: { keys: { models: string[] }[] } } };
    const served = config.providers.fireworks.keys.flatMap((key) => key.models);
    assert.ok(
      served.includes(model),
      `${model} is no longer served by config.json; retire this entry with the model`,
    );

    const text = fs.readFileSync(MODEL_METADATA_OVERRIDES_PATH, "utf8");
    const asserted = modelMetadataDocument(text).entries.find(
      (candidate) =>
        candidate.provider === "fireworks" &&
        candidate.model === model &&
        candidate.mode === "chat",
    );
    assert.ok(
      asserted,
      `${model} has no metadata assertion; /v1/models would list it bare (128K, $0)`,
    );
    assert.equal(
      asserted.is_custom,
      true,
      "the datasheet carries no row for this model, so this is the new-model case, not a disagreement with upstream",
    );
    // A window with no price still logs at $0, so every field the harness reads
    // is asserted, not only the window.
    for (const field of [
      "context_length",
      "max_input_tokens",
      "max_output_tokens",
      "input_cost_per_token",
      "output_cost_per_token",
      "cache_read_input_token_cost",
    ]) {
      assert.ok(
        (asserted.pricing_patch[field] ?? 0) > 0,
        `${field} is not asserted for ${model}`,
      );
    }
    // The capability flags, because the datasheet carries no params row for
    // this served model id and the gateway's own request path (compat's
    // allowlist) otherwise sees no capability record. The six flags are the
    // surface Fireworks' 1214 model page and release notes describe; a patch
    // with only supports_reasoning would make compat drop tools once the
    // params row is synthesized from the patch alone.
    assert.deepEqual(asserted.params_patch, {
      supports_reasoning: true,
      supports_function_calling: true,
      supports_tool_choice: true,
      supports_parallel_function_calling: true,
      supports_response_schema: true,
      supports_prompt_caching: true,
    });
  });

  it("prices the Spot catalog name at 50% of the published standard 1214 US row", () => {
    // The role aliases resolve to the US-only Spot router, so the enriched
    // metadata sibling they copy from is the catalog-named Spot alias. Its
    // price is exactly half the standard US numbers: Spot is 50% of Standard
    // (docs.fireworks.ai/guides/spot-serverless.md). Both are the published
    // 2026-12-18 rows: standard $0.1875 / $0.00375 / $0.75 per 1M
    // (1.875e-7 / 3.75e-9 / 7.5e-7 per token) and Spot exactly half
    // (9.375e-8 / 1.875e-9 / 3.75e-7 per token). The old 1.5x policy figures
    // (2.25e-7 / 4.5e-9 / 9e-7 and half of those) were 20% high. The same ratio
    // must hold on every rate the harness reads so the Spot row can never
    // silently drift away from half the standard row.
    const standardModel = "accounts/fireworks/models/deepseek-v4p1-flash-1214-us";
    const spotModel = "accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot";
    const config = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "config.json"), "utf8"),
    ) as { providers: { fireworks: { keys: { models: string[] }[] } } };
    const served = config.providers.fireworks.keys.flatMap((key) => key.models);
    assert.ok(served.includes(spotModel), `${spotModel} is no longer served by config.json`);

    const entries = modelMetadataDocument(
      fs.readFileSync(MODEL_METADATA_OVERRIDES_PATH, "utf8"),
    ).entries;
    const standard = entries.find(
      (candidate) => candidate.provider === "fireworks" && candidate.model === standardModel,
    );
    const spot = entries.find(
      (candidate) => candidate.provider === "fireworks" && candidate.model === spotModel,
    );
    assert.ok(standard, `${standardModel} has no metadata assertion`);
    assert.ok(spot, `${spotModel} has no metadata assertion`);
    assert.equal(standard.is_custom, true);
    assert.equal(spot.is_custom, true);
    // The served catalog names still have no upstream datasheet row, so both
    // stay is_custom: true and do not retire; only the numbers agree with
    // upstream's wire-id rows.
    assert.equal(standard.pricing_patch.context_length, 1048576);
    assert.equal(standard.pricing_patch.max_input_tokens, 1048576);
    assert.equal(standard.pricing_patch.max_output_tokens, 393216);
    assert.equal(standard.pricing_patch.input_cost_per_token, 0.0000001875);
    assert.equal(standard.pricing_patch.output_cost_per_token, 0.00000075);
    assert.equal(standard.pricing_patch.cache_read_input_token_cost, 0.00000000375);
    assert.equal(spot.pricing_patch.context_length, 1048576);
    assert.equal(spot.pricing_patch.max_input_tokens, 1048576);
    assert.equal(spot.pricing_patch.max_output_tokens, 393216);
    assert.equal(spot.pricing_patch.input_cost_per_token, 0.00000009375);
    assert.equal(spot.pricing_patch.output_cost_per_token, 0.000000375);
    assert.equal(spot.pricing_patch.cache_read_input_token_cost, 0.000000001875);
    for (const field of [
      "context_length",
      "max_input_tokens",
      "max_output_tokens",
    ]) {
      assert.equal(spot.pricing_patch[field], standard.pricing_patch[field], `${field} must match the standard row`);
    }
    for (const field of [
      "input_cost_per_token",
      "output_cost_per_token",
      "cache_read_input_token_cost",
    ]) {
      assert.equal(
        spot.pricing_patch[field],
        standard.pricing_patch[field] / 2,
        `${field} must be exactly half the standard row`,
      );
    }
    const raw = JSON.parse(
      fs.readFileSync(MODEL_METADATA_OVERRIDES_PATH, "utf8"),
    ) as { entries: Array<{ model: string; reason?: string }> };
    assert.match(
      raw.entries.find((candidate) => candidate.model === spotModel)?.reason ?? "",
      /50%|half/i,
      "the reason must state the Spot pricing arithmetic",
    );
  });

  it("asserts the same six capability flags on both the standard and Spot served names", () => {
    // The role aliases worker-default and coordinator-default resolve (via their
    // alias model_name) to the served Spot catalog name, so a params_patch on
    // the standard entry alone would leave the Spot served id without a
    // synthesized capability record and the compat allowlist would drop tools
    // for the role defaults. Both entries must carry the identical six flags.
    const standardModel = "accounts/fireworks/models/deepseek-v4p1-flash-1214-us";
    const spotModel = "accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot";
    const entries = modelMetadataDocument(
      fs.readFileSync(MODEL_METADATA_OVERRIDES_PATH, "utf8"),
    ).entries;
    const flags = {
      supports_reasoning: true,
      supports_function_calling: true,
      supports_tool_choice: true,
      supports_parallel_function_calling: true,
      supports_response_schema: true,
      supports_prompt_caching: true,
    };
    for (const model of [standardModel, spotModel]) {
      const asserted = entries.find(
        (candidate) => candidate.provider === "fireworks" && candidate.model === model,
      );
      assert.ok(asserted, `${model} has no metadata assertion`);
      assert.deepEqual(
        asserted.params_patch,
        flags,
        `${model} must assert all six capability flags`,
      );
    }
    const raw = JSON.parse(
      fs.readFileSync(MODEL_METADATA_OVERRIDES_PATH, "utf8"),
    ) as { entries: Array<{ model: string; reason?: string }> };
    for (const model of [standardModel, spotModel]) {
      const reason = raw.entries.find((candidate) => candidate.model === model)?.reason ?? "";
      assert.ok(
        reason.includes("params_patch"),
        `${model}'s reason must explain what its params_patch covers`,
      );
    }
    // Each reason names the served catalog name it describes, not the other.
    assert.match(
      raw.entries.find((candidate) => candidate.model === standardModel)?.reason ?? "",
      /models\/\.\.\.-us\b/,
    );
    assert.match(
      raw.entries.find((candidate) => candidate.model === spotModel)?.reason ?? "",
      /models\/\.\.\.-us-spot\b/,
    );
  });

  it("refuses a field that is not part of the shape, at the path that caused it", () => {
    const problems = checkModelMetadataOverrides(
      document([{ ...entry(), context_length: 1_000_000 }]),
    );

    assert.equal(problems.length, 1);
    assert.equal(problems[0].path, "entries[0].context_length");
    assert.match(problems[0].message, /is not a field of an entry/);
  });

  it("refuses a pricing field the gateway would not patch", () => {
    // The closed list is the wall against a typo that parses, does nothing and
    // looks like a fix.
    const problems = checkModelMetadataOverrides(
      document([{ ...entry(), pricing_patch: { context_window: 1_000_000 } }]),
    );

    assert.deepEqual(problems.map((problem) => problem.path), [
      "entries[0].pricing_patch.context_window",
    ]);
    assert.match(
      formatModelMetadataProblems(problems),
      /not a field this document may assert \(context_length/,
    );
    assert.deepEqual([...METADATA_PRICING_FIELDS].slice(0, 3), [
      "context_length",
      "max_input_tokens",
      "max_output_tokens",
    ]);
  });

  it("refuses a token count that is not whole, and a cost that is not positive", () => {
    const problems = checkModelMetadataOverrides(
      document([
        {
          ...entry(),
          pricing_patch: {
            context_length: 1_000_000.5,
            input_cost_per_token: 0,
          },
        },
      ]),
    );

    assert.deepEqual(problems.map((problem) => problem.path), [
      "entries[0].pricing_patch.context_length",
      "entries[0].pricing_patch.input_cost_per_token",
    ]);
  });

  it("refuses a capability flag the gateway would not define", () => {
    const problems = checkModelMetadataOverrides(
      document([{ ...entry(), params_patch: { supports_reasoing: true } }]),
    );

    assert.deepEqual(problems.map((problem) => problem.path), [
      "entries[0].params_patch.supports_reasoing",
    ]);
    assert.match(
      formatModelMetadataProblems(problems),
      /not a capability flag this document may assert \(supports_reasoning/,
    );
    assert.ok(
      (METADATA_PARAMS_FIELDS as readonly string[]).includes("supports_reasoning"),
    );
  });

  it("refuses an empty params_patch and a non-boolean capability flag", () => {
    const empty = checkModelMetadataOverrides(
      document([{ ...entry(), params_patch: {} }]),
    );
    assert.deepEqual(empty.map((problem) => problem.path), ["entries[0].params_patch"]);

    const nonBoolean = checkModelMetadataOverrides(
      document([{ ...entry(), params_patch: { supports_reasoning: "yes" } }]),
    );
    assert.deepEqual(nonBoolean.map((problem) => problem.path), [
      "entries[0].params_patch.supports_reasoning",
    ]);
  });

  it("requires is_custom and a reason, which are what a reviewer reads", () => {
    const problems = checkModelMetadataOverrides(
      JSON.stringify({
        entries: [
          {
            provider: "bedrock",
            model: "global.amazon.ergo-1.0",
            mode: "chat",
            pricing_patch: { context_length: 1_000_000 },
          },
        ],
      }),
    );

    assert.deepEqual(problems.map((problem) => problem.path), [
      "entries[0].is_custom",
      "entries[0].reason",
    ]);
  });

  it("refuses two entries for one target, because the second would silently win", () => {
    const problems = checkModelMetadataOverrides(
      document([
        { ...entry(), reason: "a" },
        { ...entry(), provider: "Bedrock", reason: "b" },
      ]),
    );

    assert.deepEqual(problems.map((problem) => problem.path), ["entries[1]"]);
    assert.match(problems[0].message, /same \(provider, model, mode\) target/);
  });

  it('refuses a "|" in any of the three identifiers, mode included', () => {
    // Bifrost builds its override identity by joining provider, model and mode
    // with "|", and refuses any of them containing the separator. A mode that
    // slipped through would `400` on every apply and every tick.
    const problems = checkModelMetadataOverrides(
      JSON.stringify({
        entries: [{ ...VALID_ENTRY, mode: "chat|responses" }],
      }),
    );

    assert.deepEqual(problems.map((problem) => problem.path), ["entries[0].mode"]);
    assert.match(problems[0].message, /must not contain/);
  });

  it("refuses a target that is both asserted and retired", () => {
    // One list says the gateway should serve these values, the other says the
    // override should go. A document that says both has no answer, and the
    // reconciler would delete and re-apply on alternate runs.
    const problems = checkModelMetadataOverrides(
      documentWithRetired([{ provider: "bedrock", model: "global.amazon.ergo-1.0", mode: "chat" }], [
        { ...VALID_ENTRY },
      ]),
    );

    assert.deepEqual(problems.map((problem) => problem.path), ["retired[0]"]);
    assert.match(problems[0].message, /still asserts/);
  });

  it("requires a reason on a retired target, and refuses two for one target", () => {
    const problems = checkModelMetadataOverrides(
      JSON.stringify({
        entries: [],
        retired: [
          { provider: "bedrock", model: "m", mode: "chat" },
          { provider: "bedrock", model: "m", mode: "chat", reason: "again" },
        ],
      }),
    );

    assert.deepEqual(problems.map((problem) => problem.path), [
      "retired[0].reason",
      "retired[1]",
    ]);
    assert.match(problems[1].message, /retires the same/);
  });

  it("refuses a retired target carrying a pricing patch", () => {
    // Retiring is a deletion, not an assertion: a patch there would read as
    // desired state and do nothing.
    const problems = checkModelMetadataOverrides(
      JSON.stringify({
        entries: [],
        retired: [
          {
            provider: "bedrock",
            model: "m",
            mode: "chat",
            reason: "upstream published the row",
            pricing_patch: { context_length: 1 },
          },
        ],
      }),
    );

    assert.deepEqual(problems.map((problem) => problem.path), [
      "retired[0].pricing_patch",
    ]);
  });

  it("publishes the retired list, because it is desired state", () => {
    const published = modelMetadataParameterValue(
      documentWithRetired([
        { provider: "bedrock", model: "m", mode: "chat", reason: "for the reviewer" },
      ]),
    );

    assert.deepEqual(JSON.parse(published).retired, [
      { provider: "bedrock", model: "m", mode: "chat" },
    ]);
    assert.equal(published.includes("for the reviewer"), false);
  });

  it("publishes a params_patch and keeps it in the parsed document", () => {
    const text = document([
      { ...entry(), params_patch: { supports_reasoning: true } },
    ]);
    assert.deepEqual(checkModelMetadataOverrides(text), []);
    assert.deepEqual(
      modelMetadataDocument(text).entries[0].params_patch,
      { supports_reasoning: true },
    );
    const published = JSON.parse(modelMetadataParameterValue(text));
    assert.deepEqual(published.entries[0].params_patch, {
      supports_reasoning: true,
    });
  });

  it("requires an explicit entries array, so a typo is not read as empty", () => {
    const problems = checkModelMetadataOverrides(JSON.stringify({ entriesx: [] }));

    assert.deepEqual(problems.map((problem) => problem.path), ["entriesx", "entries"]);
  });

  it("publishes the document without its documentation", () => {
    // `$comment` and each entry's `reason` are for the reviewer reading git; the
    // parameter is bytes, and no consumer reads them.
    const published = modelMetadataParameterValue(
      document([{ ...entry(), reason: "Bedrock model card" }]),
    );

    assert.equal(published.includes("why this file exists"), false);
    assert.equal(published.includes("Bedrock model card"), false);
    assert.deepEqual(JSON.parse(published), {
      retired: [],
      entries: [
        {
          provider: "bedrock",
          model: "global.amazon.ergo-1.0",
          mode: "chat",
          is_custom: true,
          pricing_patch: {
            context_length: 1_000_000,
            max_output_tokens: 131_072,
            input_cost_per_token: 0.000001,
          },
        },
      ],
    });
  });
});

describe("the reconcile", () => {
  it("applies an entry upstream cannot describe", async () => {
    // The new-model case the whole mechanism exists for: no row upstream, no
    // override stored, so the gateway is told the window, the cap and the price.
    const { gateway, written, deleted } = harness({ views: {} });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [entry()], retired: [] },
    });

    assert.deepEqual(written, [
      {
        provider: "bedrock",
        model: "global.amazon.ergo-1.0",
        mode: "chat",
        is_custom: true,
        pricing_patch: {
          context_length: 1_000_000,
          max_output_tokens: 131_072,
          input_cost_per_token: 0.000001,
        },
      },
    ]);
    assert.deepEqual(deleted, []);
    assert.deepEqual(result, {
      outcome: "converged",
      applied: [
        {
          provider: "bedrock",
          model: "global.amazon.ergo-1.0",
          mode: "chat",
          fields: [
            "context_length",
            "input_cost_per_token",
            "max_output_tokens",
          ],
        },
      ],
      removed: [],
      drift: [],
      unchanged: 0,
    });
  });

  it("deletes the override once upstream carries the same values", async () => {
    // Upstream adopting: the row is there and says what we said, so our
    // assertion retires and upstream is the source again.
    const { gateway, written, deleted } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: {
            context_length: 1_000_000,
            max_output_tokens: 131_072,
            input_cost_per_token: 0.000001,
          },
          overrides: [
            {
              id: "override-1",
              provider: "bedrock",
              model: "global.amazon.ergo-1.0",
              mode: "chat",
              is_custom: true,
              pricing_patch: entry().pricing_patch,
            },
          ],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [entry()], retired: [] },
    });

    assert.deepEqual(deleted, ["override-1"]);
    assert.deepEqual(written, [], "upstream agrees, so nothing is written");
    assert.equal(result.removed.length, 1);
    assert.deepEqual(result.removed[0].fields, [
      "context_length",
      "input_cost_per_token",
      "max_output_tokens",
    ]);
    assert.equal(result.applied.length, 0);
  });

  it("keeps ours and reports drift when upstream disagrees", async () => {
    // Ours is deliberate, so it wins; the report is what lets a person drop the
    // entry in a review. The reconciler never edits the committed file.
    const { gateway, written, deleted } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: {
            context_length: 868_928,
            max_output_tokens: 131_072,
            input_cost_per_token: 0.000001,
          },
          overrides: [],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [entry()], retired: [] },
    });

    assert.deepEqual(deleted, []);
    assert.equal(written.length, 1, "ours is applied over upstream's row");
    assert.deepEqual(result.drift, [
      {
        provider: "bedrock",
        model: "global.amazon.ergo-1.0",
        mode: "chat",
        fields: ["context_length"],
      },
    ]);
    assert.equal(result.applied.length, 1);
  });

  it("counts a stored, identical override as unchanged and writes nothing", async () => {
    // The steady state for a model upstream has not caught up with: the entry
    // stays in the file, the gateway holds it, and every tick costs one read.
    const { gateway, written, deleted } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: null,
          overrides: [
            {
              id: "override-1",
              provider: "bedrock",
              model: "global.amazon.ergo-1.0",
              mode: "chat",
              is_custom: true,
              pricing_patch: entry().pricing_patch,
            },
          ],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [entry()], retired: [] },
    });

    assert.deepEqual(written, []);
    assert.deepEqual(deleted, []);
    assert.equal(result.unchanged, 1);
    assert.deepEqual(result.applied, []);
  });

  it("rewrites an override somebody edited in the UI", async () => {
    // The file is the source: a UI edit stands until the file says otherwise,
    // and the file saying the same thing is a change the loop owns.
    const { gateway, written } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: null,
          overrides: [
            {
              id: "override-1",
              provider: "bedrock",
              model: "global.amazon.ergo-1.0",
              mode: "chat",
              is_custom: true,
              pricing_patch: { context_length: 128_000 },
            },
          ],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [entry()], retired: [] },
    });

    assert.equal(written.length, 1);
    assert.equal(result.unchanged, 0);
    assert.equal(result.applied.length, 1);
  });

  it("does not delete a mode-wide override that belongs to somebody else", async () => {
    // `ListDatasheetEntries` reports a mode-wide override against every mode of
    // its row. Deleting it because upstream agrees with *our* entry would be
    // this loop editing an assertion it does not own.
    const { gateway, deleted } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: {
            context_length: 1_000_000,
            max_output_tokens: 131_072,
            input_cost_per_token: 0.000001,
          },
          overrides: [
            {
              id: "somebody-elses",
              provider: "bedrock",
              model: "global.amazon.ergo-1.0",
              mode: "",
              is_custom: false,
              pricing_patch: { input_cost_per_token: 0.000002 },
            },
          ],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [entry()], retired: [] },
    });

    assert.deepEqual(deleted, [], "not ours to delete");
    // Nothing of ours was stored, so the target reads as already adopted rather
    // than as a deletion this run did not make.
    assert.equal(result.removed.length, 0);
    assert.equal(result.unchanged, 1);
  });

  it("fails the run on a refused read, a refused write and a refused delete", async () => {
    // The three loud failures. A model is served wrong until the override lands,
    // which is the reason this half exists, so none of them is reported only.
    await assert.rejects(
      reconcileModelMetadata({
        gateway: harness({ readError: true }).gateway,
        document: { entries: [entry()], retired: [] },
      }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "metadata-unavailable",
    );

    await assert.rejects(
      reconcileModelMetadata({
        gateway: harness({ writeError: true }).gateway,
        document: { entries: [entry()], retired: [] },
      }),
      (error: unknown) =>
        error instanceof JanitorFailure &&
        error.code === "metadata-override-failed" &&
        /global\.amazon\.ergo-1\.0/.test(error.message),
    );

    await assert.rejects(
      reconcileModelMetadata({
        gateway: harness({
          deleteError: true,
          views: {
            "bedrock/global.amazon.ergo-1.0/chat": {
              upstream: {
                context_length: 1_000_000,
                max_output_tokens: 131_072,
                input_cost_per_token: 0.000001,
              },
              overrides: [
                {
                  id: "override-1",
                  provider: "bedrock",
                  model: "global.amazon.ergo-1.0",
                  mode: "chat",
                },
              ],
            },
          },
        }).gateway,
        document: { entries: [entry()], retired: [] },
      }),
      (error: unknown) =>
        error instanceof JanitorFailure &&
        error.code === "metadata-override-failed" &&
        /retire/.test(error.message),
    );
  });

  it("fails rather than silently keeping an override it cannot name", async () => {
    // Without an id the delete route cannot be called, and a stored override the
    // loop cannot retire is a wrong model nobody is being told about.
    await assert.rejects(
      reconcileModelMetadata({
        gateway: harness({
          views: {
            "bedrock/global.amazon.ergo-1.0/chat": {
              upstream: {
                context_length: 1_000_000,
                max_output_tokens: 131_072,
                input_cost_per_token: 0.000001,
              },
              overrides: [
                {
                  provider: "bedrock",
                  model: "global.amazon.ergo-1.0",
                  mode: "chat",
                },
              ],
            },
          },
        }).gateway,
        document: { entries: [entry()], retired: [] },
      }),
      (error: unknown) =>
        error instanceof JanitorFailure && /no id/.test(error.message),
    );
  });

  it("fails when an entry claims upstream has a row that upstream does not have", async () => {
    // `is_custom: false` with no upstream row is a patch Bifrost stores and
    // applies to nothing: the model stays bare and the freshness half fails one
    // stage later with a message about the catalog rather than about this file.
    // Named here instead, because the fix is one boolean in the document.
    const { gateway, written } = harness({ views: {} });

    await assert.rejects(
      reconcileModelMetadata({
        gateway,
        document: { entries: [entry({ is_custom: false })], retired: [] },
      }),
      (error: unknown) =>
        error instanceof JanitorFailure &&
        error.code === "metadata-override-failed" &&
        /is_custom: true/.test(error.message),
    );
    assert.deepEqual(written, [], "nothing is stored for a patch that cannot apply");
  });

  it("deletes what this deployment stored on a retired target, and reports it", async () => {
    // The case a reviewer creates by acting on a drift report: removing the
    // entry stops the assertion, and the `retired` list is what removes the
    // override. One list call for the whole run, and the target is named.
    const { gateway, deleted, written } = harness({
      stored: [
        {
          id: "override-1",
          provider: "bedrock",
          model: "global.amazon.ergo-1.0",
          mode: "chat",
        },
      ],
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: {
        entries: [],
        retired: [
          { provider: "bedrock", model: "global.amazon.ergo-1.0", mode: "chat" },
        ],
      },
    });

    assert.deepEqual(deleted, ["override-1"]);
    assert.deepEqual(written, []);
    assert.deepEqual(result.removed, [
      {
        provider: "bedrock",
        model: "global.amazon.ergo-1.0",
        mode: "chat",
        fields: [],
        why: "retired",
      },
    ]);
    assert.equal(result.unchanged, 0);
  });

  it("leaves an override alone when no retired target names it", async () => {
    // The reason retirement is a declared act: the gateway records no owner, so
    // an override on a target nobody named could be a person's hand-made edit.
    // It is a leftover of ours only once a review says so.
    const { gateway, deleted } = harness({
      stored: [
        { id: "somebodys", provider: "openai", model: "gpt-4o", mode: "chat" },
      ],
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: {
        entries: [],
        retired: [
          { provider: "bedrock", model: "global.amazon.ergo-1.0", mode: "chat" },
        ],
      },
    });

    assert.deepEqual(deleted, []);
    assert.deepEqual(result.removed, []);
    assert.equal(result.unchanged, 1, "a retired target with nothing stored is the steady state");
  });

  it("makes no list call when nothing is retired", async () => {
    // The list route is the only reason to read every stored override, and a
    // document with an empty `retired` has no such question.
    let listed = 0;
    const { gateway } = harness({ views: {} });
    const counted: ModelMetadataGateway = {
      ...gateway,
      listOverrides: async () => {
        listed++;
        return [];
      },
    };

    await reconcileModelMetadata({
      gateway: counted,
      document: { entries: [entry()], retired: [] },
    });

    assert.equal(listed, 0);
  });

  it("fails loudly when the retired list cannot be read or a delete is refused", async () => {
    const target = {
      provider: "bedrock",
      model: "global.amazon.ergo-1.0",
      mode: "chat",
    };
    const document = {
      entries: [],
      retired: [target],
    };

    await assert.rejects(
      reconcileModelMetadata({
        gateway: harness({ listError: true }).gateway,
        document,
      }),
      (error: unknown) =>
        error instanceof JanitorFailure && error.code === "metadata-unavailable",
    );

    await assert.rejects(
      reconcileModelMetadata({
        gateway: harness({
          deleteError: true,
          stored: [{ id: "override-1", ...target }],
        }).gateway,
        document,
      }),
      (error: unknown) =>
        error instanceof JanitorFailure &&
        error.code === "metadata-override-failed",
    );
  });

  it("applies a params_patch beside the pricing patch, and lists its fields", async () => {
    const { gateway, written } = harness({ views: {} });
    const withParams = entry({ params_patch: { supports_reasoning: true } });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [withParams], retired: [] },
    });

    assert.deepEqual(written, [
      {
        provider: "bedrock",
        model: "global.amazon.ergo-1.0",
        mode: "chat",
        is_custom: true,
        pricing_patch: withParams.pricing_patch,
        params_patch: { supports_reasoning: true },
      },
    ]);
    assert.deepEqual(result.applied[0].fields, [
      "context_length",
      "input_cost_per_token",
      "max_output_tokens",
      "supports_reasoning",
    ]);
  });

  it("does not retire a params_patch while upstream has no params row to adopt it", async () => {
    // The pricing row agrees, but upstream_params is absent: the capability
    // record is still being synthesized from our patch, so deleting the
    // override would take supports_reasoning away from the gateway.
    const withParams = entry({ params_patch: { supports_reasoning: true } });
    const { gateway, written, deleted } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: withParams.pricing_patch,
          upstream_params: null,
          overrides: [
            {
              id: "override-1",
              provider: "bedrock",
              model: "global.amazon.ergo-1.0",
              mode: "chat",
              is_custom: true,
              pricing_patch: withParams.pricing_patch,
              params_patch: withParams.params_patch,
            },
          ],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [withParams], retired: [] },
    });

    assert.deepEqual(deleted, []);
    assert.deepEqual(written, [], "stored override already matches");
    assert.equal(result.removed.length, 0);
    assert.equal(result.unchanged, 1);
  });

  it("retires a params_patch once upstream carries an agreeing params row", async () => {
    const withParams = entry({ params_patch: { supports_reasoning: true } });
    const { gateway, deleted } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: withParams.pricing_patch,
          upstream_params: { supports_reasoning: true },
          overrides: [
            {
              id: "override-1",
              provider: "bedrock",
              model: "global.amazon.ergo-1.0",
              mode: "chat",
              is_custom: false,
              pricing_patch: withParams.pricing_patch,
              params_patch: withParams.params_patch,
            },
          ],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [withParams], retired: [] },
    });

    assert.deepEqual(deleted, ["override-1"]);
    assert.equal(result.removed.length, 1);
    assert.deepEqual(result.removed[0].fields, [
      "context_length",
      "input_cost_per_token",
      "max_output_tokens",
      "supports_reasoning",
    ]);
  });

  it("reports a params flag as drift even when upstream has no pricing row", async () => {
    // The params datasheet can carry a row for a model with no pricing entry.
    // The drift must not depend on the pricing row being present: a custom
    // entry (no upstream pricing row) whose params row is present and disagrees
    // still reports the disagreement rather than silently keeping ours.
    const { gateway, written } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: null,
          upstream_params: { supports_reasoning: false },
          overrides: [],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: {
        entries: [entry({ params_patch: { supports_reasoning: true } })],
        retired: [],
      },
    });

    assert.equal(written.length, 1);
    assert.deepEqual(result.drift, [
      {
        provider: "bedrock",
        model: "global.amazon.ergo-1.0",
        mode: "chat",
        fields: ["supports_reasoning"],
      },
    ]);
  });

  it("reports a params flag as drift when an upstream params row disagrees", async () => {
    const withParams = entry({ params_patch: { supports_reasoning: true } });
    const { gateway, written } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: withParams.pricing_patch,
          upstream_params: { supports_reasoning: false },
          overrides: [],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [withParams], retired: [] },
    });

    assert.equal(written.length, 1);
    assert.deepEqual(result.drift, [
      {
        provider: "bedrock",
        model: "global.amazon.ergo-1.0",
        mode: "chat",
        fields: ["supports_reasoning"],
      },
    ]);
  });

  it("rewrites an override whose stored params_patch differs from the document", async () => {
    const withParams = entry({ params_patch: { supports_reasoning: true } });
    const { gateway, written } = harness({
      views: {
        "bedrock/global.amazon.ergo-1.0/chat": {
          upstream: null,
          overrides: [
            {
              id: "override-1",
              provider: "bedrock",
              model: "global.amazon.ergo-1.0",
              mode: "chat",
              is_custom: true,
              pricing_patch: withParams.pricing_patch,
              params_patch: { supports_reasoning: false },
            },
          ],
        },
      },
    });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [withParams], retired: [] },
    });

    assert.equal(written.length, 1);
    assert.equal(result.applied.length, 1);
    assert.equal(result.unchanged, 0);
  });

  it("does one read per entry and nothing when the document is empty", async () => {
    const { gateway, reads } = harness({ views: {} });

    const result = await reconcileModelMetadata({
      gateway,
      document: { entries: [], retired: [] },
    });

    assert.deepEqual(reads, []);
    assert.deepEqual(result, {
      outcome: "converged",
      applied: [],
      removed: [],
      drift: [],
      unchanged: 0,
    });
  });
});
