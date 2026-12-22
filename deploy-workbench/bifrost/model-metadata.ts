/**
 * The model metadata we assert ourselves: the context window, output cap,
 * price and (optionally) capability flags for a model the gateway serves,
 * applied as Bifrost datasheet entry overrides, and retired the moment
 * upstream carries the same values.
 *
 * ## Capability flags (`params_patch`) and `/v1/models`
 *
 * The pricing patch is what `/v1/models` shows for window and price, and a
 * capability patch goes through Bifrost's separate `params_patch` into the
 * model-parameters capability blob (`schemas.ModelCapabilities`): the thing
 * that decides how the gateway treats a request (`plugins/compat`'s allowlist,
 * `ModelCaps` in the providers) and what `GetModelInfo` answers.
 *
 * At the pinned tag (`transports/v2.7.0`) and at `transports/v2.9.1` the list
 * endpoint never publishes it: `EnrichListModelsResponse` -> `enrichModel`
 * only calls `ApplyModelInfo`, which copies window, price, architecture and
 * name, and never sets `SupportedParameters` or `Reasoning` (only
 * `GetModelInfo` sets `SupportedParameters`, and it is not on the `/v1/models`
 * path). So a params patch makes the gateway's own reasoning handling treat
 * the model as a reasoning model, but a coding harness reading `/v1/models`
 * still sees no `reasoning` or `supported_parameters` field. `"Model metadata
 * and pricing freshness"` in `docs/bifrost-gateway.md` records what this means
 * for a harness whose own catalogue has no row for the model yet.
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
 * - `config.json` is the gateway's own SSM parameter. A metadata assertion per
 *   new model does not belong there: the two have different lifecycles, and
 *   this document is one the reconciler retires an entry from while the gateway
 *   file is the boot configuration. (The gateway file's ceiling used to be the
 *   reason: a 4 KiB standard tier with about 400 bytes of headroom. Step 1 of
 *   `docs/foundry-backup-provider.md` moved that parameter to the Advanced tier,
 *   so the number is no longer the argument, and this parameter stays on
 *   standard, `MODEL_METADATA_PARAMETER_STANDARD_TIER_BYTES`.)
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
 *   the report is that a human can decide in a review whether to keep ours or
 *   retire the target. The reconciler never edits the committed file.
 * - **Upstream has no row** (`is_custom`) → apply ours and leave it. This is the
 *   new-model case the whole mechanism exists for.
 * - **Our patch is already stored, byte for byte** → `unchanged`, no write.
 *
 * Two things that look like retirement and are not: deleting an entry stops
 * asserting the target, and *stops nothing else* — the override already stored
 * stays applied, because the reconciler has no record that it wrote it. Removing
 * what this deployment stored is the `retired` array's job, a declared act in a
 * reviewable file, and it is why the document has a second list.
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

/**
 * The capability flags this document may assert through Bifrost's `params_patch`
 * (a JSON merge patch over the model-parameters capability blob,
 * `schemas.ModelCapabilities`).
 *
 * Another closed list, for the same reason as the pricing one: Bifrost merges
 * the patch into the blob and silently ignores keys its struct does not know,
 * so a typo here would be stored and do nothing.
 *
 * `supports_reasoning` is the flag `extractSupportedParams` turns into the
 * `reasoning` request parameter the compat plugin's allowlist gates on, and
 * `ModelCaps.SupportsReasoning` reads on the request path.
 *
 * The other five are here because of how Bifrost synthesizes a params row for a
 * model the params datasheet does not list (it builds the blob from the patch
 * alone, `patchParamsBlob(nil, ...)`): once that row exists, the compat plugin
 * starts dropping every request parameter not in its derived allowlist, and the
 * allowlist only includes `tools`, `tool_choice`, `parallel_tool_calls`,
 * `response_format`, `text` and the prompt-caching keys when the corresponding
 * `supports_*` flag is true. A patch carrying only `supports_reasoning` would
 * therefore make the gateway drop tools for this model. Assert the surface the
 * model actually has (Fireworks' 1214 model page lists function calling,
 * tool_choice, response_format and prompt caching; the 1214 release notes name
 * parallel tool calling). Extend this list in a review when a new flag is
 * actually needed and verified against the pinned tag.
 */
export const METADATA_PARAMS_FIELDS = [
  "supports_reasoning",
  "supports_function_calling",
  "supports_tool_choice",
  "supports_parallel_function_calling",
  "supports_response_schema",
  "supports_prompt_caching",
] as const;

/** Top-level keys that are documentation rather than desired state. */
export const MODEL_METADATA_METADATA_FIELDS = ["$comment"] as const;

/**
 * The page size for the `retired` list's override sweep: the route's own maximum
 * (`datasheetMaxLimit` in `handlers/providers.go`), so an ordinary deployment
 * needs one request.
 */
export const ORPHAN_PAGE_SIZE = 500;

/** The document as the reconciler reads it. */
export type ModelMetadataDocument = {
  entries: ModelMetadataEntry[];
  retired: RetiredTarget[];
};

/** Per-entry keys that are documentation rather than desired state. */
export const MODEL_METADATA_ENTRY_METADATA_FIELDS = ["reason"] as const;

/** A problem with a document, at the path in the document that caused it. */
export type ModelMetadataProblem = { path: string; message: string };

/**
 * One target to stop asserting **and** to delete from the gateway.
 *
 * A separate list rather than an absence, because the gateway's override store
 * has no owner field: an override on a target the file does not name could be a
 * leftover of ours or somebody's hand-made edit, and a reconciler that deleted
 * every unclaimed override would destroy the second without a trace. Deleting an
 * entry therefore only stops asserting; deleting a target from `entries` **and**
 * naming it here is what removes the stored override.
 *
 * The target stays here until a review removes it: nothing on the gateway says
 * the override was ours, so this list is the only record that it is safe to
 * delete. A target with nothing stored is the steady state and costs one list
 * call per run, not a write.
 */
export type RetiredTarget = {
  provider: string;
  model: string;
  mode: string;
};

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
  /** Capability flags merged into the model-parameters blob, when asserted. */
  params_patch?: Record<string, boolean>;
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
export const modelMetadataDocument = (text: string): ModelMetadataDocument => {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const retired = Array.isArray(parsed.retired)
    ? parsed.retired.map((raw) => {
        const target = raw as Record<string, unknown>;
        return {
          provider: target.provider as string,
          model: target.model as string,
          mode: target.mode as string,
        };
      })
    : [];
  const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const entries = rawEntries.map((raw) => {
    const entry = raw as Record<string, unknown>;
    const patch: Record<string, number> = {};
    for (const [key, value] of Object.entries(
      isPlainObject(entry.pricing_patch) ? entry.pricing_patch : {},
    )) {
      patch[key] = value as number;
    }
    const paramsPatch: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(
      isPlainObject(entry.params_patch) ? entry.params_patch : {},
    )) {
      paramsPatch[key] = value as boolean;
    }
    const parsedEntry: ModelMetadataEntry = {
      provider: entry.provider as string,
      model: entry.model as string,
      mode: entry.mode as string,
      is_custom: entry.is_custom === true,
      pricing_patch: patch,
    };
    if (Object.keys(paramsPatch).length > 0) {
      parsedEntry.params_patch = paramsPatch;
    }
    return parsedEntry;
  });
  return { entries, retired };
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
    if (key === "entries" || key === "retired") continue;
    if ((MODEL_METADATA_METADATA_FIELDS as readonly string[]).includes(key)) {
      continue;
    }
    problems.push({
      path: key,
      message: `is not a field of this document (${[
        "entries",
        "retired",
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
  const retiredSeen = new Map<string, string>();

  const targetKey = (provider: string, model: string, mode: string): string =>
    `${provider.trim().toLowerCase()}|${model.trim()}|${mode.trim()}`;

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
      "params_patch",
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

    if (raw.params_patch !== undefined) {
      const paramsPatch = raw.params_patch;
      if (!isPlainObject(paramsPatch) || Object.keys(paramsPatch).length === 0) {
        problems.push({
          path: `${path}.params_patch`,
          message: `must be a non-empty object of the capability flags this entry asserts (${METADATA_PARAMS_FIELDS.join(", ")})`,
        });
      } else {
        for (const [field, value] of Object.entries(paramsPatch)) {
          if (!(METADATA_PARAMS_FIELDS as readonly string[]).includes(field)) {
            problems.push({
              path: `${path}.params_patch.${field}`,
              message: `is not a capability flag this document may assert (${METADATA_PARAMS_FIELDS.join(", ")})`,
            });
            continue;
          }
          if (typeof value !== "boolean") {
            problems.push({
              path: `${path}.params_patch.${field}`,
              message: "must be true or false",
            });
          }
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
      const target = targetKey(raw.provider, raw.model, raw.mode);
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

  if (parsed.retired !== undefined && !Array.isArray(parsed.retired)) {
    problems.push({
      path: "retired",
      message:
        'must be an array of { provider, model, mode, reason }; omit it when there is nothing to retire',
    });
    return problems;
  }

  (parsed.retired as unknown[] | undefined)?.forEach((raw, index) => {
    const path = `retired[${index}]`;
    if (!isPlainObject(raw)) {
      problems.push({ path, message: "must be a JSON object" });
      return;
    }
    const allowed = ["provider", "model", "mode", "reason"];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        problems.push({
          path: `${path}.${key}`,
          message: `is not a field of a retired target (${allowed.join(
            ", ",
          )}); an entry that retires carries no patch`,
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
        problems.push({
          path: `${path}.${field}`,
          message: 'must not contain "|"',
        });
      }
    }
    if (!isNonEmptyString(raw.reason)) {
      problems.push({
        path: `${path}.reason`,
        message:
          "is required: one line on why this deployment's override is being removed, for the reviewer",
      });
    }
    if (
      isNonEmptyString(raw.provider) &&
      isNonEmptyString(raw.model) &&
      isNonEmptyString(raw.mode)
    ) {
      const target = targetKey(raw.provider, raw.model, raw.mode);
      const first = retiredSeen.get(target);
      if (first) {
        problems.push({
          path,
          message: `retires the same (provider, model, mode) target as ${first}`,
        });
      } else {
        retiredSeen.set(target, path);
      }
      // A target cannot be asserted and retired at once: one says the gateway
      // should serve these values, the other says the override should go, and a
      // document that says both has no answer.
      const asserted = seen.get(target);
      if (asserted) {
        problems.push({
          path,
          message: `retires a target ${asserted} still asserts; remove it from one of the two lists`,
        });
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
  const strip = (raw: unknown): Record<string, unknown> => {
    const source = isPlainObject(raw) ? raw : {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if ((MODEL_METADATA_ENTRY_METADATA_FIELDS as readonly string[]).includes(key)) {
        continue;
      }
      out[key] = value;
    }
    return out;
  };
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const retired = Array.isArray(parsed.retired) ? parsed.retired : [];
  // `retired` is desired state, not commentary: the reconciler reads it from
  // this value, so it has to travel. Only the `reason` is dropped, exactly as an
  // entry's is.
  return JSON.stringify({
    entries: entries.map(strip),
    retired: retired.map(strip),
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
  /**
   * The model-parameters blob `GET /api/models/datasheet/entry` reports before
   * and after overrides, absent when upstream carries no params row. Used to
   * decide whether a `params_patch` can retire.
   */
  upstream_params?: Record<string, unknown> | null;
  effective_params?: Record<string, unknown> | null;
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
  /**
   * The trailing `deadline` is the run's shared budget, when the caller has
   * one. The adapter bounds each call on its own as well; passing the deadline
   * means a call that starts with little budget left is abandoned with it
   * instead of spending another full per-call timeout the invocation does not
   * have.
   */
  getDatasheetEntry: (
    provider: string,
    model: string,
    mode: string,
    deadline?: AbortSignal,
  ) => Promise<DatasheetEntryView | null>;
  saveOverride: (
    body: {
      provider: string;
      model: string;
      mode: string;
      is_custom: boolean;
      pricing_patch: Record<string, number>;
      params_patch?: Record<string, boolean>;
    },
    deadline?: AbortSignal,
  ) => Promise<void>;
  deleteOverride: (
    id: string,
    deadline?: AbortSignal,
  ) => Promise<"deleted" | "absent">;
  /**
   * Every override the gateway holds, across every target.
   *
   * `GET /api/models/datasheet?overridden_only=true`, paged to the end by the
   * adapter. Only the `retired` list needs it, so a run with nothing retired
   * makes no such call. It is what lets retirement be a declared act: the
   * per-entry read can only ever see a target the document still names.
   */
  listOverrides: (deadline?: AbortSignal) => Promise<
    Array<{ id: string; provider: string; model: string; mode: string }>
  >;
};

/** One target this run touched, and the field names that made it a change. */
export type MetadataChange = {
  provider: string;
  model: string;
  mode: string;
  fields: string[];
  /**
   * Why an override was removed, for the log line: upstream now carries the
   * values (`upstream-adopted`), or a review retired the target (`retired`).
   * Only set on a `removed` change; the summary counts both the same way.
   */
  why?: "upstream-adopted" | "retired";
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

const sameBoolean = (a: unknown, b: unknown): boolean =>
  typeof a === "boolean" && typeof b === "boolean" && a === b;

/** The asserted pricing fields upstream already agrees with. */
const matchingFields = (
  upstream: Record<string, unknown>,
  patch: Record<string, number>,
): string[] =>
  Object.keys(patch).filter((field) => sameNumber(upstream[field], patch[field]));

/** The asserted capability flags upstream already agrees with. */
const matchingParamsFields = (
  upstream: Record<string, unknown>,
  patch: Record<string, boolean>,
): string[] =>
  Object.keys(patch).filter((field) => sameBoolean(upstream[field], patch[field]));

/** Whether two patch objects carry the same fields and values. */
const samePatch = (
  stored: unknown,
  desired: Record<string, number | boolean>,
  sameValue: (a: unknown, b: unknown) => boolean,
): boolean => {
  const storedPatch = isPlainObject(stored) ? stored : {};
  const storedFields = Object.keys(storedPatch).sort();
  const desiredFields = Object.keys(desired).sort();
  if (storedFields.length !== desiredFields.length) return false;
  return desiredFields.every(
    (field, index) =>
      storedFields[index] === field &&
      sameValue(storedPatch[field], desired[field]),
  );
};

/** Whether a stored override already asserts exactly these patches. */
const sameOverride = (
  stored: Record<string, unknown>,
  entry: ModelMetadataEntry,
): boolean => {
  if ((stored.is_custom === true) !== entry.is_custom) return false;
  if (!samePatch(stored.pricing_patch, entry.pricing_patch, sameNumber)) {
    return false;
  }
  return samePatch(
    stored.params_patch,
    entry.params_patch ?? {},
    sameBoolean,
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
  stored: { provider?: unknown; model?: unknown; mode?: unknown },
  entry: { provider: string; model: string; mode: string },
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
/**
 * The run's deadline, as a named failure.
 *
 * This half makes one read per entry and a write per entry that changed, plus
 * one list call and a delete per retired target. Each of those is bounded on its
 * own by the adapter's per-call timeout, and the caller bounds the half as a
 * whole with the run's shared deadline. Without that second bound, a gateway
 * that answers slowly but never fails walks the invocation past the function
 * timeout, and the platform kills it with no `failed` line to read -- the
 * outcome the shared deadline exists to replace. So an abort is its own code and
 * not `metadata-unavailable`: the gateway did answer, the run ran out of time.
 */
const outOfTime = (what: string): JanitorFailure =>
  new JanitorFailure(
    "metadata-deadline",
    `${what} was abandoned at the run's deadline`,
  );

export const reconcileModelMetadata = async (args: {
  gateway: ModelMetadataGateway;
  document: ModelMetadataDocument;
  /** The run's deadline for this half, aborted by the caller. */
  deadline?: AbortSignal;
}): Promise<ModelMetadataResult> => {
  const { gateway, deadline } = args;
  const { entries, retired } = args.document;
  const result: ModelMetadataResult = {
    outcome: "converged",
    applied: [],
    removed: [],
    drift: [],
    unchanged: 0,
  };

  for (const entry of entries) {
    const name = `${entry.provider}/${entry.model}`;
    const paramsPatch = entry.params_patch ?? {};
    const fields = [
      ...Object.keys(entry.pricing_patch),
      ...Object.keys(paramsPatch),
    ].sort();

    let view: DatasheetEntryView | null;
    if (deadline?.aborted) throw outOfTime(`the read of ${name}`);
    try {
      view = await gateway.getDatasheetEntry(
        entry.provider,
        entry.model,
        entry.mode,
        deadline,
      );
    } catch {
      if (deadline?.aborted) throw outOfTime(`the read of ${name}`);
      throw new JanitorFailure(
        "metadata-unavailable",
        `could not read the datasheet entry for ${name}`,
      );
    }

    const upstream = isPlainObject(view?.upstream) ? view.upstream : null;
    const upstreamParams = isPlainObject(view?.upstream_params)
      ? view.upstream_params
      : null;
    const pricingFields = Object.keys(entry.pricing_patch);
    const matching = upstream ? matchingFields(upstream, entry.pricing_patch) : [];
    const pricingAdopted =
      upstream !== null && matching.length === pricingFields.length;
    // A params assertion retires only when upstream carries the params row and
    // agrees with every flag too. With no upstream params row the override is
    // synthesizing the capability record (`is_custom` territory), so it stays.
    const paramsFields = Object.keys(paramsPatch);
    const matchingParams =
      upstreamParams !== null
        ? matchingParamsFields(upstreamParams, paramsPatch)
        : [];
    const paramsAdopted =
      paramsFields.length === 0 ||
      (upstreamParams !== null && matchingParams.length === paramsFields.length);
    const adopted = pricingAdopted && paramsAdopted;

    if (upstream === null && !entry.is_custom) {
      // The entry says upstream has the row and `is_custom: true` says it does
      // not. Bifrost would store this override and apply nothing, because a
      // non-custom patch only ever lands on a row that exists, so the model
      // would stay bare and the freshness check would fail one half later with a
      // message about the catalog rather than about this file.
      throw new JanitorFailure(
        "metadata-override-failed",
        `the datasheet has no row for ${name} and the entry does not set is_custom: true; set it, or move the target to the document's "retired" list so its override is removed`,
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
        if (deadline?.aborted) throw outOfTime(`the retirement of ${name}`);
        try {
          await gateway.deleteOverride(id, deadline);
        } catch {
          if (deadline?.aborted) throw outOfTime(`the retirement of ${name}`);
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
          why: "upstream-adopted",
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

    if (upstream !== null || upstreamParams !== null) {
      // Upstream has the row (or at least the params row) and disagrees. Ours
      // wins and the disagreement is reported, so a person can decide whether
      // to keep ours, retire the target, or drop the entry (which stops the
      // assertion only). A params assertion counts as drift whenever an
      // upstream params row exists to disagree, whether or not a pricing row
      // accompanies it; no params row yet means the override is supplying it.
      const drifted =
        upstream !== null
          ? pricingFields.filter((field) => !matching.includes(field))
          : [];
      if (upstreamParams !== null) {
        drifted.push(
          ...paramsFields.filter((field) => !matchingParams.includes(field)),
        );
      }
      drifted.sort();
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

    if (deadline?.aborted) throw outOfTime(`the apply for ${name}`);
    try {
      await gateway.saveOverride(
        {
          provider: entry.provider,
          model: entry.model,
          mode: entry.mode,
          is_custom: entry.is_custom,
          pricing_patch: entry.pricing_patch,
          ...(paramsFields.length > 0 ? { params_patch: paramsPatch } : {}),
        },
        deadline,
      );
    } catch {
      if (deadline?.aborted) throw outOfTime(`the apply for ${name}`);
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

  await retireTargets(gateway, retired, result, deadline);
  return result;
};

/**
 * The `retired` list: delete what this deployment stored on each target.
 *
 * One list call for the whole run, and only when something is retired. A stored
 * override is deleted when its target matches a retired entry exactly, which is
 * the same identity `isOurOverride` uses for the adoption path, so an override
 * on any other target — a person's hand-made edit, or a leftover nobody has
 * declared yet — is left alone. A retired target with nothing stored is
 * `unchanged`: that is the steady state once the deletion has landed, and it is
 * why an entry stays in the list until a review removes it (nothing on the
 * gateway records that the override was ours).
 */
const retireTargets = async (
  gateway: ModelMetadataGateway,
  retired: readonly RetiredTarget[],
  result: ModelMetadataResult,
  deadline?: AbortSignal,
): Promise<void> => {
  if (retired.length === 0) return;

  let stored: Array<{
    id: string;
    provider: string;
    model: string;
    mode: string;
  }>;
  if (deadline?.aborted) throw outOfTime("the list of stored overrides");
  try {
    stored = await gateway.listOverrides(deadline);
  } catch {
    if (deadline?.aborted) throw outOfTime("the list of stored overrides");
    throw new JanitorFailure(
      "metadata-unavailable",
      "could not list the datasheet overrides to retire a target",
    );
  }

  for (const target of retired) {
    const matches = stored.filter((row) => isOurOverride(row, target));
    if (matches.length === 0) {
      result.unchanged++;
      continue;
    }
    for (const row of matches) {
      const targetName = `${target.provider}/${target.model}`;
      if (deadline?.aborted) throw outOfTime(`the retirement of ${targetName}`);
      try {
        await gateway.deleteOverride(row.id, deadline);
      } catch {
        if (deadline?.aborted) throw outOfTime(`the retirement of ${targetName}`);
        throw new JanitorFailure(
          "metadata-override-failed",
          `could not retire the override for ${targetName}`,
        );
      }
    }
    result.removed.push({
      provider: target.provider,
      model: target.model,
      mode: target.mode,
      fields: [],
      why: "retired",
    });
  }
};
