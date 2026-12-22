import * as aws from "@pulumi/aws";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  checkModelMetadataOverrides,
  formatModelMetadataProblems,
  modelMetadataParameterValue,
} from "./bifrost/model-metadata";

/**
 * The committed model metadata, published as an SSM parameter.
 *
 * The same shape as `governance-parameters.ts`, and deliberately the same
 * argument: git is the source, the parameter is built from a committed file on
 * every apply, so a console edit is overwritten by the next one. What differs is
 * who reads it and what it drives. The governance documents are the desired
 * state of *virtual keys*; this one is the desired state of *model metadata*, and
 * the reconciler applies it to the gateway's datasheet table rather than to a
 * key (`bifrost/model-metadata.ts`).
 *
 * ## Why its own parameter
 *
 * Three reasons, and only the first is about a byte limit — this parameter is
 * on the standard tier, at 4 KiB, and stays there:
 *
 * - Bifrost *can* read datasheet overrides from `config.json`, and that route
 *   cannot express a per-model assertion with a lifecycle: the gateway file's
 *   budget belongs to the process configuration, and a metadata assertion per
 *   new model is a different document. `config.json` is on the Advanced tier
 *   since step 1 of `docs/foundry-backup-provider.md`, so the number is no
 *   longer what separates the two; what separates them is the lifecycle.
 * - The governance documents are about keys and this is about model rows; a
 *   combined parameter would mean a reviewer of a per-person budget change also
 *   reviews the model catalog, and the reconciliation loops are separate.
 * - A parameter per concern is what `RECONCILER_PARAMETER_NAMES` already states:
 *   the grant is one list of named parameters, and a fourth entry here is one
 *   line in the policy rather than a wildcard.
 *
 * ## Where the validation runs
 *
 * Here, over the committed text, as the Pulumi program is evaluated: an unknown
 * override field, a non-integer token count, a missing `reason` or a duplicated
 * target fails a preview, which is the earliest a reviewer can be told. The
 * gateway would refuse most of the same problems with a `400` on every tick, and
 * a tick that fails for a document a preview could have refused is the failure
 * mode this check exists to prevent.
 */

/**
 * The parameter's name.
 *
 * Beside the gateway's own `/bifrost/config` and the two governance documents,
 * so the reconciler's grant names one family. Naming it here rather than in the
 * janitor module is the `governance-parameters.ts` pattern: the module that
 * creates the parameter owns its name, and the policy imports it.
 */
export const MODEL_METADATA_OVERRIDES_PARAMETER_NAME =
  "/bifrost/model-metadata-overrides";

/** The committed document, read from the repo rather than a copy in state. */
export const MODEL_METADATA_OVERRIDES_PATH = path.resolve(
  __dirname,
  "bifrost/model-metadata-overrides.json",
);

/**
 * The standard tier's content limit, in bytes.
 *
 * Named rather than repeated: `governance-parameters.ts` pins the same ceiling
 * for its two documents, and this module is the third writer under it. A
 * published entry is roughly 200 bytes with its patch, so the parameter holds
 * dozens; past the ceiling the apply fails (an over-limit `PutParameter` is
 * rejected, not truncated) and the fix is `tier: "Advanced"`.
 */
export const MODEL_METADATA_PARAMETER_STANDARD_TIER_BYTES = 4096;

export const readModelMetadataOverrides = (): string =>
  fs.readFileSync(MODEL_METADATA_OVERRIDES_PATH, "utf8");

/**
 * The parameter, and the validation that gates it.
 *
 * `ssm.Parameter` rather than a `getParameter` because this is ours to write,
 * and `String` rather than `SecureString` because a reviewed file in git holds
 * no secret: nothing here is a credential, and a `SecureString` would need
 * `kms:Decrypt` in the reconciler's policy for no confidentiality.
 */
export const createModelMetadataOverridesParameter = (args: {
  provider: aws.Provider;
  tags: Record<string, string>;
}): aws.ssm.Parameter => {
  const { provider, tags } = args;

  const text = readModelMetadataOverrides();

  const problems = checkModelMetadataOverrides(text);
  if (problems.length > 0) {
    throw new Error(
      `${MODEL_METADATA_OVERRIDES_PATH} has ${
        problems.length
      } problem${problems.length === 1 ? "" : "s"}:\n${formatModelMetadataProblems(
        problems,
      )}`,
    );
  }

  const value = modelMetadataParameterValue(text);
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes >= MODEL_METADATA_PARAMETER_STANDARD_TIER_BYTES) {
    throw new Error(
      `${MODEL_METADATA_OVERRIDES_PARAMETER_NAME} would be ${bytes} bytes, and the standard tier holds ${MODEL_METADATA_PARAMETER_STANDARD_TIER_BYTES}; move the parameter to tier: "Advanced" (8 KiB, and charged) in the same change`,
    );
  }

  return new aws.ssm.Parameter(
    "bifrostModelMetadataOverrides",
    {
      name: MODEL_METADATA_OVERRIDES_PARAMETER_NAME,
      type: "String",
      value,
      description:
        "Model metadata (context window, output cap, price, and optional capability flags) this deployment asserts for a model Bifrost's pricing datasheet does not describe yet; edit deploy-workbench/bifrost/model-metadata-overrides.json (docs/bifrost-reconciler.md).",
      tags,
    },
    { provider },
  );
};
