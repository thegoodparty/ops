/**
 * The model metadata we assert ourselves: the context window, output cap and
 * price for a model the gateway serves, applied as Bifrost datasheet entry
 * overrides, and retired the moment upstream carries the same values.
 *
 * ## Why this file exists at all
 *
 * `/v1/models` is what a coding harness reads to learn a model's window and its
 * price, and Bifrost answers both from its pricing datasheet. A model the
 * datasheet has no row for is not refused: it is listed bare, the harness falls
 * back to its own defaults (128K, $0), and every request on that model logs at
 * $0. That happened on 2026-12-01 to `global.amazon.ergo-1.0`
 * (`docs/bifrost-gateway.md`, "Model metadata and pricing freshness").
 *
 * The freshness ladder closed the *timing* half of that: metadata is read at
 * boot, forced at every deploy, and force-synced on every janitor tick. This
 * module closes the other half, which no amount of freshness closes: upstream
 * may not carry the row **at all** for a while, and until it does the gateway
 * has nothing to list. So the deployment asserts the values it knows, the moment
 * the model lands in the workbench set, and drops the assertion as soon as the
 * upstream row says the same thing.
 *
 * ## Why a committed file and not `config.json`
 *
 * Bifrost can take datasheet overrides from `config.json`
 * (`datasheet_overrides`, applied at boot by `loadDatasheetOverridesFromFile`)
 * and this deployment would not use that route even though it is one line
 * shorter. Two reasons, both in the task that specified this file:
 *
 * - `config.json` is an SSM `String` parameter against a 4 KiB ceiling with
 *   about 400 bytes of headroom (`ecs.ts`,
 *   `BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES`). A metadata assertion per
 *   new model does not fit there, and the ceiling is not one to raise for a
 *   document that has nothing to do with the gateway's process configuration.
 * - The boot path cannot express "retire this once upstream agrees". A file
 *   entry is applied and then stands until the file changes, which is the
 *   opposite of the lifecycle wanted here.
 *
 * So the document is its own committed file, published as its own SSM parameter
 * (`model-metadata-parameters.ts`) and reconciled against the *running* gateway
 * by this module, on every deploy and on every janitor tick.
 *
 * ## The lifecycle, which is the whole point
 *
 * One entry is one `(provider, model, mode)` target and the fields we assert for
 * it. Each run, per entry:
 *
 * - **Upstream carries the row and every asserted field already equals ours**
 *   → delete our override. Upstream is the source again, and a later upstream
 *   correction lands on the next tick without a deploy. Counted in `removed`.
 * - **Upstream carries the row but disagrees** → apply ours (ours is
 *   deliberate) and report the field names as `drift`. The run stays converged:
 *   a deliberate override that outvotes upstream is the design, and the point of
 *   the report is that a human can drop the entry in a review. The reconciler
 *   never edits the committed file.
 * - **Upstream has no row** (`is_custom`) → apply ours and leave it. This is the
 *   new-model case the whole mechanism exists for.
 * - **Our patch is already stored, byte for byte** → `unchanged`, no write.
 *
 * A failure to read or write throws a `JanitorFailure`, so the invocation fails
 * and step 6's alarm counts it. The reason is the reason this feature exists: a
 * model is wrong until the override lands, so a silently failed apply is the
 * bug with a log line instead of a fix.
 *
 * ## Upstream's own view
 *
 * `GET /api/models/datasheet/entry?provider=&model=&mode=` answers one entry
 * with `upstream` (the synced row, or null for a custom one), `effective` (after
 * overrides) and `overrides` (the rows applied). That is what makes "does
 * upstream carry the value we assert" a question the deployment can ask, rather
 * than an assumption. `GET /api/models/datasheet?overridden_only=true` is the
 * same view for a human, and `docs/bifrost-reconciler.md` says how to read it.
 *
 * Nothing here knows about AWS, `fetch` or a clock: the gateway is an
 * interface, so `model-metadata.test.ts` drives it with a fake and
 * `model-metadata-gateway.test.ts` drives the real adapter over HTTP.
 */

import { JanitorFailure } from "./vk-janitor-core";

/**
 * The pricing fields this document may assert, which is the subset of Bifrost's
 * `TableModelPricing` a workbench model actually needs.
 *
 * Deliberately a closed list rather than "anything the gateway accepts": every
 * key here is one `PUT /api/models/datasheet/overrides` will merge into the
 * synced row, and a typo outside the list is refused at apply time instead of
 * stored as an override that silently does nothing. The cost fields are the
 * three `resolvePricing` reads for a normal chat call; a tiered or premium rate
 * that this list does not name is a reason to extend the list in a review, not
 * to pass it through.
 */
export const METADATA_PRICING_FIELDS = [
  "context_length",
  "max_input_tokens",
  "max_output_tokens",
  "input_cost_per_token",
  "output_cost_per_token",
  "cache_read_input_token_cost",
  "cache_creation_input_token_cost",
] as const;

/** The fields that count tokens, and so must be integers. */
const TOKEN_FIELDS: ReadonlySet<string> = new Set([
  "context_length",
  "max_input_tokens",
  "max_output_tokens",
]);

/** Top-level keys that are documentation rather than desired state. */
export const MODEL_METADATA_METADATA_FIELDS = ["$comment"] as const;

/** Per-entry keys that are documentation rather than desired state. */
export const MODEL_METADATA_ENTRY_METADATA_FIELDS = ["reason"] as const;

/** A problem with a document, at the path in the document that caused it. */
export type ModelMetadataProblem = { path: string; message: string };

/** One asserted target: the fields the gateway is told to serve for it. */
export type ModelMetadataEntry = {
  provider: string;
  model: string;
  mode: string;
  /**
   * Bifrost's own marker for "the datasheet has never carried this row".
   *
   * Required rather than defaulted, because it is the field a reviewer checks:
   * `true` says "we are ahead of upstream", `false` says "upstream has the row
   * and we disagree with it", and the two mean different things when the run
   * reports drift or a bare row.
   */
  is_custom: boolean;
  pricing_patch: Record<string, number>;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * The document's entries, assuming it validated.
 *
 * Parsing and validation are two functions for the reason
 * `governance-desired-state.ts` splits them: the apply-time check reports every
 * problem at once, and the runtime path reads a document a preview already
 * refused to publish if it were wrong.
 */
export const modelMetadataEntries = (text: string): ModelMetadataEntry[] => {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  return entries.map((raw) => {
    const entry = raw as Record<string, unknown>;
    const patch: Record<string, number> = {};
    for (const [key, value] of Object.entries(
      isPlainObject(entry.pricing_patch) ? entry.pricing_patch : {},
    )) {
      patch[key] = value as number;
    }
    return {
      provider: entry.provider as string,
      model: entry.model as string,
      mode: entry.mode as string,
      is_custom: entry.is_custom === true,
      pricing_patch: patch,
    };
  });
};

/**
 * Every problem with a committed document, at the path that caused it.
 *
 * Throws nothing: the caller (`model-metadata-parameters.ts`) turns a non-empty
 * list into a failed apply, so an unknown field or a non-integer token count
 * fails a preview rather than a Lambda invocation every five minutes. This is
 * the same contract as `checkGovernanceOverrides`.
 */
export const checkModelMetadataOverrides = (
  text: string,
): ModelMetadataProblem[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return [
      {
        path: "document",
        message: `is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      },
    ];
  }
  if (!isPlainObject(parsed)) {
    return [{ path: "document", message: "must be a JSON object" }];
  }

  const problems: ModelMetadataProblem[] = [];
  for (const key of Object.keys(parsed)) {
    if (key === "entries") continue;
    if ((MODEL_METADATA_METADATA_FIELDS as readonly string[]).includes(key)) {
      continue;
    }
    problems.push({
      path: key,
      message: `is not a field of this document (${[
        "entries",
        ...MODEL_METADATA_METADATA_FIELDS,
      ].join(", ")})`,
    });
  }

  if (!Array.isArray(parsed.entries)) {
    problems.push({
      path: "entries",
      message:
        'is required and must be an array; "entries": [] is the correct empty state',
    });
    return problems;
  }

  const seen = new Map<string, string>();

  parsed.entries.forEach((raw, index) => {
    const path = `entries[${index}]`;
    if (!isPlainObject(raw)) {
      problems.push({ path, message: "must be a JSON object" });
      return;
    }
    const allowed = [
      "provider",
      "model",
      "mode",
      "is_custom",
      "pricing_patch",
      ...MODEL_METADATA_ENTRY_METADATA_FIELDS,
    ];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        problems.push({
          path: `${path}.${key}`,
          message: `is not a field of an entry (${allowed.join(", ")})`,
        });
      }
    }

    for (const field of ["provider", "model", "mode"] as const) {
      const value = raw[field];
      if (!isNonEmptyString(value)) {
        problems.push({
          path: `${path}.${field}`,
          message: "must be a non-empty string",
        });
        continue;
      }
      if (value.includes("|")) {
        // Bifrost refuses a '|' in all three, not just the first two: it is the
        // separator its override identity is built from (`ParseEntryOverride`),
        // so a mode with one in it passes validation here and is a `400` on
        // every apply and every tick.
        problems.push({
          path: `${path}.${field}`,
          message: 'must not contain "|"',
        });
      }
    }

    if (typeof raw.is_custom !== "boolean") {
      problems.push({
        path: `${path}.is_custom`,
        message:
          "is required and must be true or false; true marks a row the datasheet does not carry yet",
      });
    }

    if (!isNonEmptyString(raw.reason)) {
      problems.push({
        path: `${path}.reason`,
        message:
          "is required: one line on where the asserted values come from (the model card or the provider's pricing page), for the reviewer who will delete this entry",
      });
    }

    const patch = raw.pricing_patch;
    if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
      problems.push({
        path: `${path}.pricing_patch`,
        message: `must be a non-empty object of the fields this entry asserts (${METADATA_PRICING_FIELDS.join(", ")})`,
      });
    } else {
      for (const [field, value] of Object.entries(patch)) {
        if (!(METADATA_PRICING_FIELDS as readonly string[]).includes(field)) {
          problems.push({
            path: `${path}.pricing_patch.${field}`,
            message: `is not a field this document may assert (${METADATA_PRICING_FIELDS.join(", ")})`,
          });
          continue;
        }
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          problems.push({
            path: `${path}.pricing_patch.${field}`,
            message: "must be a positive number",
          });
          continue;
        }
        if (TOKEN_FIELDS.has(field) && !Number.isInteger(value)) {
          problems.push({
            path: `${path}.pricing_patch.${field}`,
            message: "must be a whole number of tokens",
          });
        }
      }
    }

    if (
      isNonEmptyString(raw.provider) &&
      isNonEmptyString(raw.model) &&
      isNonEmptyString(raw.mode)
    ) {
      // Case-insensitive on the provider, the way the gateway's own override
      // identity folds it; the model and mode are compared as written.
      const target = `${raw.provider.trim().toLowerCase()}|${raw.model.trim()}|${raw.mode.trim()}`;
      const first = seen.get(target);
      if (first) {
        problems.push({
          path,
          message: `sets the same (provider, model, mode) target as ${first}`,
        });
      } else {
        seen.set(target, path);
      }
    }
  });

  return problems;
};

export const formatModelMetadataProblems = (
  problems: readonly ModelMetadataProblem[],
): string =>
  problems.map((problem) => `  ${problem.path}: ${problem.message}`).join("\n");

/**
 * The document as the SSM parameter publishes it: metadata stripped, no
 * formatting.
 *
 * Same argument as `parameterValue` in `governance-parameters.ts`: `$comment`
 * and each entry's `reason` are for the reviewer reading the file in git, no
 * consumer of the parameter reads them, and the parameter is bytes against a 4
 * KiB ceiling. The gateway never sees this text either way; the reconciler
 * parses it and sends individual overrides.
 */
export const modelMetadataParameterValue = (text: string): string => {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  return JSON.stringify({
    entries: entries.map((raw) => {
      const entry = raw as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(entry)) {
        if ((MODEL_METADATA_ENTRY_METADATA_FIELDS as readonly string[]).includes(key)) {
          continue;
        }
        out[key] = value;
      }
      return out;
    }),
  });
};

/* -------------------------------------------------------------------------
 * The reconcile
 * ---------------------------------------------------------------------- */

/**
 * One datasheet entry, as `GET /api/models/datasheet/entry` answers it.
 *
 * Only the fields this module reads are typed. `upstream` is null for a custom
 * row (the datasheet has no row, so there is nothing to compare); `overrides`
 * are the stored edits applied to it, which is how the loop finds the one it
 * wrote last time.
 */
export type DatasheetEntryView = {
  provider?: string;
  model?: string;
  mode?: string;
  is_custom?: boolean;
  upstream?: Record<string, unknown> | null;
  effective?: Record<string, unknown> | null;
  overrides?: Array<Record<string, unknown>>;
};

/**
 * The gateway side of this module: one read, one apply, one delete.
 *
 * `getDatasheetEntry` answers `null` for the `404` a target with neither a
 * pricing row nor an override produces, because that is an answer about the
 * catalog ("nothing here yet") rather than an outage. Every other non-2xx is the
 * adapter's to throw, and `GatewayFailure` carries only a status so no error
 * path can put a body in a log.
 */
export type ModelMetadataGateway = {
  getDatasheetEntry: (
    provider: string,
    model: string,
    mode: string,
  ) => Promise<DatasheetEntryView | null>;
  saveOverride: (body: {
    provider: string;
    model: string;
    mode: string;
    is_custom: boolean;
    pricing_patch: Record<string, number>;
  }) => Promise<void>;
  deleteOverride: (id: string) => Promise<"deleted" | "absent">;
};

/** One target this run touched, and the field names that made it a change. */
export type MetadataChange = {
  provider: string;
  model: string;
  mode: string;
  fields: string[];
};

/**
 * One run's answer about the committed metadata.
 *
 * The counts are the same idiom as the config half's `changed`: `applied` and
 * `removed` are how many targets the gateway was told about, `drift` is how many
 * of them upstream disagrees with, and `unchanged` is the healthy steady state
 * (nothing to do). `removed` is the one a reader should want to see exactly once
 * per entry, on the run after upstream publishes the row: that is upstream
 * taking over.
 */
export type ModelMetadataResult = {
  outcome: "converged";
  applied: MetadataChange[];
  removed: MetadataChange[];
  drift: MetadataChange[];
  unchanged: number;
};

const sameNumber = (a: unknown, b: unknown): boolean =>
  typeof a === "number" && typeof b === "number" && a === b;

/** The asserted fields upstream already agrees with. */
const matchingFields = (
  upstream: Record<string, unknown>,
  patch: Record<string, number>,
): string[] =>
  Object.keys(patch).filter((field) => sameNumber(upstream[field], patch[field]));

/** Whether a stored override already asserts exactly this patch. */
const sameOverride = (
  stored: Record<string, unknown>,
  entry: ModelMetadataEntry,
): boolean => {
  if ((stored.is_custom === true) !== entry.is_custom) return false;
  const byName = (value: unknown): Record<string, unknown> =>
    isPlainObject(value) ? value : {};
  const storedPatch = byName(stored.pricing_patch);
  const storedFields = Object.keys(storedPatch).sort();
  const desiredFields = Object.keys(entry.pricing_patch).sort();
  if (storedFields.length !== desiredFields.length) return false;
  return desiredFields.every(
    (field, index) =>
      storedFields[index] === field &&
      sameNumber(storedPatch[field], entry.pricing_patch[field]),
  );
};

/**
 * Whether a stored override is the one this document owns.
 *
 * The target must match as written, not folded the way Bifrost folds a provider
 * for pricing (`bedrock_mantle` onto `bedrock`): an override another target
 * writes is another entry's or a person's, and deleting it because upstream
 * happens to agree would be this loop editing somebody else's assertion. A
 * mode-wide override (`mode: ""`) is never ours either, since every entry in
 * this document names its mode.
 */
const isOurOverride = (
  stored: Record<string, unknown>,
  entry: ModelMetadataEntry,
): boolean =>
  typeof stored.mode === "string" &&
  stored.mode === entry.mode &&
  typeof stored.model === "string" &&
  stored.model === entry.model &&
  typeof stored.provider === "string" &&
  stored.provider.toLowerCase() === entry.provider.toLowerCase();

/**
 * The loop: read the target, then delete, apply or leave alone.
 *
 * One read per entry and at most one write, in the order the document declares
 * them. A failed read or write throws rather than continuing, for the reason the
 * header gives: the run's whole value is that a model is not served wrong, so a
 * gateway that refused the apply is not a gateway to carry on against.
 */
export const reconcileModelMetadata = async (args: {
  gateway: ModelMetadataGateway;
  entries: readonly ModelMetadataEntry[];
}): Promise<ModelMetadataResult> => {
  const { gateway, entries } = args;
  const result: ModelMetadataResult = {
    outcome: "converged",
    applied: [],
    removed: [],
    drift: [],
    unchanged: 0,
  };

  for (const entry of entries) {
    const name = `${entry.provider}/${entry.model}`;
    const fields = Object.keys(entry.pricing_patch).sort();

    let view: DatasheetEntryView | null;
    try {
      view = await gateway.getDatasheetEntry(entry.provider, entry.model, entry.mode);
    } catch {
      throw new JanitorFailure(
        "metadata-unavailable",
        `could not read the datasheet entry for ${name}`,
      );
    }

    const upstream = isPlainObject(view?.upstream) ? view.upstream : null;
    const matching = upstream ? matchingFields(upstream, entry.pricing_patch) : [];
    const adopted = upstream !== null && matching.length === fields.length;

    if (upstream === null && !entry.is_custom) {
      // The entry says upstream has the row and `is_custom: true` says it does
      // not. Bifrost would store this override and apply nothing, because a
      // non-custom patch only ever lands on a row that exists, so the model
      // would stay bare and the freshness check would fail one half later with a
      // message about the catalog rather than about this file.
      throw new JanitorFailure(
        "metadata-override-failed",
        `the datasheet has no row for ${name} and the entry does not set is_custom: true; set it, or drop the entry`,
      );
    }

    if (adopted) {
      // Upstream carries the row and says what we say. Delete ours so upstream
      // is the source again: the next upstream correction then lands on its own.
      const ours = (view?.overrides ?? []).filter((stored) =>
        isOurOverride(stored, entry),
      );
      for (const stored of ours) {
        const id = typeof stored.id === "string" ? stored.id : "";
        if (!id) {
          throw new JanitorFailure(
            "metadata-override-failed",
            `the gateway reports no id for the override of ${name}; it cannot be retired`,
          );
        }
        try {
          await gateway.deleteOverride(id);
        } catch {
          throw new JanitorFailure(
            "metadata-override-failed",
            `could not retire the override for ${name}`,
          );
        }
      }
      if (ours.length > 0) {
        result.removed.push({
          provider: entry.provider,
          model: entry.model,
          mode: entry.mode,
          fields,
        });
      } else {
        // Upstream agrees and there is nothing of ours to delete: an entry that
        // is already redundant. Counted as unchanged rather than removed,
        // because reporting a deletion that did not happen would be the log
        // lying about what the gateway holds.
        result.unchanged++;
      }
      continue;
    }

    if (upstream !== null) {
      // Upstream has the row and disagrees. Ours wins and the disagreement is
      // reported, so a person can decide whether to drop the entry.
      const drifted = fields.filter((field) => !matching.includes(field));
      if (drifted.length > 0) {
        result.drift.push({
          provider: entry.provider,
          model: entry.model,
          mode: entry.mode,
          fields: drifted,
        });
      }
    }

    const existing = (view?.overrides ?? []).find((stored) =>
      isOurOverride(stored, entry),
    );
    if (existing && sameOverride(existing, entry)) {
      result.unchanged++;
      continue;
    }

    try {
      await gateway.saveOverride({
        provider: entry.provider,
        model: entry.model,
        mode: entry.mode,
        is_custom: entry.is_custom,
        pricing_patch: entry.pricing_patch,
      });
    } catch {
      throw new JanitorFailure(
        "metadata-override-failed",
        `could not apply the committed metadata for ${name}`,
      );
    }
    result.applied.push({
      provider: entry.provider,
      model: entry.model,
      mode: entry.mode,
      fields,
    });
  }

  return result;
};
