import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  MODEL_METADATA_OVERRIDES_PARAMETER_NAME,
  MODEL_METADATA_OVERRIDES_PATH,
  MODEL_METADATA_PARAMETER_STANDARD_TIER_BYTES,
  readModelMetadataOverrides,
} from "./model-metadata-parameters";
import {
  checkModelMetadataOverrides,
  formatModelMetadataProblems,
  METADATA_PRICING_FIELDS,
  modelMetadataParameterValue,
} from "./bifrost/model-metadata";
import { BIFROST_CONFIG_PARAMETER_NAME, BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES } from "./ecs";
import { GOVERNANCE_PARAMETER_STANDARD_TIER_BYTES } from "./governance-parameters";

/**
 * The committed model metadata's parameter: the document a reviewer reads, the
 * value the deploy publishes, and the validation that fails an apply rather than
 * a tick.
 *
 * The three properties this file exists to pin, in the order a change travels
 * through them:
 *
 * - the committed file is valid and small, so a merge cannot publish a document
 *   the reconciler would `400` against every five minutes;
 * - the published value drops the documentation, because the parameter is bytes
 *   under a tier and the `$comment` block is the largest part of the file;
 * - the ceiling is checked before the write, against the same number the other
 *   two documents under it use.
 */

/** A valid entry, so only the field under test varies. */
const VALID_ENTRY = {
  provider: "bedrock",
  model: "global.amazon.ergo-1.0",
  mode: "chat",
  is_custom: true,
  reason: "Bedrock model card",
  pricing_patch: { context_length: 1_000_000 },
};

const documentText = (entry: unknown): string =>
  JSON.stringify({ entries: [entry] });

describe("the model metadata parameter", () => {
  it("is named in the /bifrost family, beside the gateway file and governance", () => {
    assert.equal(MODEL_METADATA_OVERRIDES_PARAMETER_NAME, "/bifrost/model-metadata-overrides");
    assert.ok(BIFROST_CONFIG_PARAMETER_NAME.startsWith("/bifrost/"));
  });

  it("does not let the document shadow the module that reads it", () => {
    // Node's resolver tries `.js` then `.json` before ts-node's `.ts` hook, so a
    // module whose basename matches a sibling `.json` file resolves to the
    // document. That is not theoretical: with the module named
    // `bifrost/model-metadata-overrides.ts`, the Pulumi preview loaded
    // `model-metadata-overrides.json` and failed with
    // "checkModelMetadataOverrides is not a function", while `tsx` (which prefers
    // `.ts`) ran the tests green. The module is `bifrost/model-metadata.ts` for
    // that reason, and this assertion keeps it from being renamed back.
    const moduleDir = path.join(__dirname, "bifrost");
    const jsonSiblings = fs
      .readdirSync(moduleDir)
      .filter((file) => file.endsWith(".json"));
    assert.deepEqual(jsonSiblings.sort(), [
      "config.json",
      "governance-overrides.json",
      "identity-roles.json",
      "model-metadata-overrides.json",
      "vk-mint-template.json",
    ]);
    const moduleNames = fs
      .readdirSync(moduleDir)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => file.replace(/\.ts$/, ""));
    for (const name of moduleNames) {
      assert.ok(
        !jsonSiblings.includes(`${name}.json`),
        `${moduleDir}/${name}.ts is shadowed by ${name}.json under Node's resolver; rename one of them`,
      );
    }
  });

  it("reads the committed file, which validates", () => {
    const text = readModelMetadataOverrides();

    assert.ok(fs.existsSync(MODEL_METADATA_OVERRIDES_PATH));
    assert.deepEqual(checkModelMetadataOverrides(text), []);
  });

  it("publishes a value that drops the documentation and stays far under the tier", () => {
    const text = readModelMetadataOverrides();
    const value = modelMetadataParameterValue(text);

    assert.equal(value.includes("$comment"), false);
    assert.ok(
      Buffer.byteLength(value, "utf8") <
        MODEL_METADATA_PARAMETER_STANDARD_TIER_BYTES,
    );
    // The same standard-tier ceiling the governance documents and `ecs.ts`'s
    // constant record, and the one this parameter stays on. `/bifrost/config`
    // used to share it and is on the Advanced tier since step 1 of
    // `docs/foundry-backup-provider.md`, so "three writers, one number" is now
    // two writers and two numbers, with the standard one exactly as it was.
    assert.equal(
      MODEL_METADATA_PARAMETER_STANDARD_TIER_BYTES,
      BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES,
    );
    assert.equal(
      MODEL_METADATA_PARAMETER_STANDARD_TIER_BYTES,
      GOVERNANCE_PARAMETER_STANDARD_TIER_BYTES,
    );
  });

  it("fits a realistic assertion without approaching the ceiling", () => {
    // The question a reviewer will ask before adding the first entry: does one
    // model's worth of metadata fit? It is about 230 bytes published, so dozens
    // do.
    const value = modelMetadataParameterValue(
      JSON.stringify({
        entries: [
          {
            ...VALID_ENTRY,
            pricing_patch: {
              context_length: 1_000_000,
              max_input_tokens: 1_000_000,
              max_output_tokens: 131_072,
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000003,
              cache_read_input_token_cost: 0.00000003,
            },
          },
        ],
      }),
    );

    assert.ok(Buffer.byteLength(value, "utf8") < 400, value);
  });

  it("refuses a document the reconciler would retry against forever", () => {
    // Each of these is a `400` from `PUT /api/models/datasheet/overrides` on
    // every tick if it reached the parameter. The apply is where they fail.
    const problems = checkModelMetadataOverrides(
      documentText({ ...VALID_ENTRY, pricing_patch: { max_output_token: 1 } }),
    );

    assert.equal(problems.length, 1);
    assert.equal(problems[0].path, "entries[0].pricing_patch.max_output_token");
    assert.match(
      formatModelMetadataProblems(problems),
      /not a field this document may assert/,
    );
    assert.ok(
      (METADATA_PRICING_FIELDS as readonly string[]).includes("max_output_tokens"),
      "the near miss is one s away from a real field, which is why the list is closed",
    );
  });
});
