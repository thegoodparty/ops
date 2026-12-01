/**
 * Pricing freshness: the models the workbench set serves, checked for the bare
 * rows Bifrost lists when its datasheet has no entry for them, and a forced
 * sync when one is found.
 *
 * ## Why this is not the deploy's sync
 *
 * The deploy already forces one sync (`config-convergence-core.ts`) and that is
 * the immediate path for a change this repository makes: add a model to
 * `config.json`, the apply converges it and the same run reloads the datasheet.
 * What it cannot cover is a model the datasheet gained *after* the last apply,
 * which is the direction the incident ran in. The gateway's own interval is the
 * other half, and at the pinned tag it is clamped: `pricing_sync_interval` below
 * `MinimumPricingSyncIntervalSec` (3600) is refused by `PUT /api/config` and
 * clamped by `ResolveFrameworkPricingConfig`, and the sync worker's tick is an
 * hour anyway ("the actual frequency = max(syncWorkerTickerPeriod,
 * SyncInterval)"). So the freshness ladder has four rungs and this module is the
 * third:
 *
 * 1. at boot, from the injected file;
 * 2. at every `deploy-workbench` apply, from the reconciler's forced sync;
 * 3. within one janitor tick (5 minutes) of a datasheet row appearing, from
 *    this module — **only when a served model is bare**. That condition is true
 *    on every tick while a row is missing upstream, so the gap costs a 5.1 MB
 *    datasheet pull every five minutes (up to 288 a day, some 1.5 GB of gateway
 *    egress), and it is bounded by the `bifrost-vk-janitor-pricing-bare` alarm
 *    at thirty minutes, not by `Errors`. Accepted because the alternative is the
 *    gateway's own hourly worker, which is up to a day of $0 requests;
 * 4. at most an hour by the gateway's own interval, for everything else.
 *
 * ## What "bare" means, and why it is grouped
 *
 * A model is bare when the catalog gives it no context window **and** no price:
 * `GET /api/models/details` omits both when it has no capability entry for the
 * row, which is what gp-pi renders as 128K / $0. Presence rather than
 * truthiness is the test, so a genuinely free model (a price of `0`) is not
 * something this loop would fight forever.
 *
 * The grouping is the load-bearing part. `config.json` serves three Fireworks
 * rows for one wire id — the catalog-named `models/...-us` id and the two role
 * aliases `worker-default` and `coordinator-default` — and only the catalog-named
 * one has a datasheet row; the other two are bare **by design** and gp-pi copies
 * the window and price across from the sibling sharing their alias target
 * (`docs/bifrost-fireworks-model-metadata.md`, "The bug", and decision 9 of
 * `docs/bifrost-model-aliases.md`). A check that required every listed name to
 * be enriched would fail on every tick for a state the deployment intends. So
 * ids are grouped by the row they are expected to inherit — an alias's
 * `model_name`, which is also what `resolvePricing` uses for cost — and a group
 * is bare only when **no** member carries metadata. That is the state the
 * Ergo incident was in, and it is also what a dropped or renamed upstream row
 * looks like later.
 *
 * ## Report, and never throw for the catalog's own state
 *
 * Neither a refused sync nor a row that is still bare is thrown. The reason is
 * the one this whole step exists for — an upstream datasheet that has not
 * published a row yet is lag, not our breakage, and a tick that went red for it
 * would be red for a fact nobody here can change in the gateway's favour.
 *
 * It is also a masking bug, which is why this changed. A permanently missing
 * upstream row used to throw on every tick, and the janitor's `Errors` alarm
 * counts three consecutive failing runs: one model the datasheet does not
 * describe would hold that alarm in ALARM forever, so a later governance or
 * revocation failure -- the things that alarm is *for* -- would send no new
 * notification. A persistent gap in someone else's table is its own alarm, not
 * a thrown failure of the reconciler.
 *
 * So the run converges, reports `bareAfter` with every affected served id and
 * the datasheet rows whose absence caused it, and the handler writes a
 * `bifrost-pricing-bare` marker line that a metric filter counts to raise a
 * separate alarm (`bifrost-vk-janitor.ts`, "the model-pricing alarm"). The one
 * thing that still throws is a refused catalog *read* (`config-unavailable`),
 * because that is a gateway outage and not an answer about the catalog.
 *
 * Nothing here knows about AWS, `fetch` or a clock: the gateway is an interface,
 * so `pricing-refresh-core.test.ts` drives it with a fake.
 */

import { JanitorFailure } from "./vk-janitor-core";

/**
 * One name the gateway serves, and the datasheet row it is expected to take its
 * metadata from.
 *
 * `source` is the alias's `model_name` where the file declares one, and `id`
 * itself otherwise. Two ids with the same provider and `source` are one group.
 */
export type ServedModel = {
  provider: string;
  id: string;
  source: string;
};

/** What is bare, with the ids a reader would see in `/v1/models`. */
export type BareReport = {
  /** The served ids with no context window and no price. */
  ids: string[];
  /** The datasheet rows whose absence made them bare, deduplicated. */
  sources: string[];
};

/**
 * The gateway side of this module: one read and one write, both already used by
 * the config half.
 *
 * `listModelDetails` answers the rows matching `query` for `provider`, the shape
 * `GET /api/models/details` returns. It is a search, not a lookup, so the caller
 * matches the name exactly — a fuzzy match is the route's own behaviour and a
 * near miss must not read as "the row is there".
 */
export type PricingRefreshGateway = {
  listModelDetails: (
    provider: string,
    query: string,
  ) => Promise<Array<Record<string, unknown>>>;
  forcePricingSync: () => Promise<void>;
};

/**
 * One run's answer about pricing freshness.
 *
 * `bareBefore` and `bareAfter` are counts of served **ids** rather than of
 * groups, because that is what a person sees in `/v1/models` and what the
 * failure message names. A group of three alias rows missing one upstream row
 * therefore reads as 3.
 *
 * `synced` is a count in the same style as `changed`: 0 is the common, healthy
 * case (nothing was bare, so nothing was pulled), and 1 is a run that forced a
 * datasheet fetch.
 */
export type PricingRefreshResult = {
  bareBefore: number;
  bareAfter: number;
  synced: number;
  /**
   * The served ids that are still bare after the sync, and the datasheet rows
   * whose absence made them bare. Empty when the run is healthy.
   *
   * Here rather than only in a thrown message because the run now converges: the
   * ids are what an operator reads in the log line, and the sources are what
   * tells them whether to ask upstream for a row or to stop serving the model.
   */
  ids: string[];
  sources: string[];
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const record = (value: unknown): Record<string, unknown> =>
  isPlainObject(value) ? value : {};

/**
 * The models the committed file serves, one entry per listed name.
 *
 * Read from `providers.*.keys[].models` rather than from the gateway's model
 * list, because the question is what *this deployment intends to serve*: the
 * gateway's own list also carries datasheet rows for models no key allows, and
 * checking those would report every unpriced model in the catalog as a fault.
 *
 * An alias's `source` is its `model_name` — the field `resolvePricing` reads
 * first, and the one `docs/bifrost-fireworks-model-metadata.md` names as what
 * gp-pi copies from. Both alias wire shapes are accepted (`{model_id,
 * model_name}` and a bare string), the same normalisation
 * `config-convergence-core.ts` applies.
 */
export const servedModels = (configText: string): ServedModel[] => {
  const config = record(JSON.parse(configText) as unknown);
  const out: ServedModel[] = [];

  for (const [provider, rawProvider] of Object.entries(
    record(config.providers),
  )) {
    const keys = record(rawProvider).keys;
    if (!Array.isArray(keys)) continue;
    for (const rawKey of keys) {
      const key = record(rawKey);
      const aliases = record(key.aliases);
      const models = Array.isArray(key.models) ? key.models : [];
      for (const entry of models) {
        if (typeof entry !== "string") continue;
        out.push({ provider, id: entry, source: aliasSource(aliases, entry) });
      }
    }
  }

  return out;
};

/** The row a listed name inherits from: its alias target, or itself. */
const aliasSource = (
  aliases: Record<string, unknown>,
  id: string,
): string => {
  const alias = aliases[id];
  if (typeof alias === "string") return alias;
  if (isPlainObject(alias)) {
    for (const field of ["model_name", "model_id"]) {
      const value = alias[field];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return id;
};

/**
 * Whether a details row carries the metadata `/v1/models` needs: a context
 * window and a price.
 *
 * Presence, not magnitude. The route omits a field the catalog has no entry for
 * (`ModelDetailsResponse`'s `omitempty`), so `0` is a real price and `undefined`
 * is "no row" — which is the distinction the incident turned on ($0 logged on
 * every request, and a window gp-pi defaulted to 128K).
 */
export const hasModelMetadata = (row: Record<string, unknown>): boolean => {
  const window = row.context_length ?? row.max_input_tokens;
  const priced =
    row.input_cost_per_token !== undefined ||
    row.output_cost_per_token !== undefined;
  return typeof window === "number" && window > 0 && priced;
};

/** The ids in one group: same provider, same expected datasheet row. */
const groupKey = (model: ServedModel): string =>
  `${model.provider}\u0000${model.source}`;

/**
 * The served ids that are still bare, given what the catalog reports for them.
 *
 * `rowsByModel` is keyed by `${provider}\u0000${id}` — exactly one row per listed
 * name, which the adapter guarantees by matching the name out of the search
 * result. A name with no row at all is bare: a model the gateway lists and the
 * catalog cannot describe.
 */
export const bareModels = (
  models: readonly ServedModel[],
  rowsByModel: Map<string, Record<string, unknown> | undefined>,
): BareReport => {
  const groups = new Map<string, { source: string; ids: string[] }>();
  for (const model of models) {
    const key = groupKey(model);
    const group = groups.get(key);
    if (group) group.ids.push(model.id);
    else groups.set(key, { source: model.source, ids: [model.id] });
  }

  const ids: string[] = [];
  const sources: string[] = [];
  for (const [key, group] of groups) {
    const enriched = group.ids.some((id) => {
      const row = rowsByModel.get(`${key.split("\u0000")[0]}\u0000${id}`);
      return row !== undefined && hasModelMetadata(row);
    });
    if (enriched) continue;
    ids.push(...group.ids);
    sources.push(group.source);
  }

  return { ids, sources };
};

/**
 * The check, the sync, and the check again.
 *
 * A run with nothing bare does **no** write: that is the answer to "288 datasheet
 * pulls a day", and it is why the cheap read comes first. A run that finds a
 * bare row forces one sync, re-reads, and reports both counts.
 *
 * A refused sync is reported rather than thrown (`synced: 0`), and the re-read
 * decides: if the row is there afterwards the run converged and the sync it
 * managed without is named in the counts; if it is not, the run fails below.
 * A refused *read* throws `config-unavailable`, because that is an outage rather
 * than an answer about the catalog, and it is the same code the config half uses.
 */
export const refreshPricing = async (args: {
  gateway: PricingRefreshGateway;
  models: readonly ServedModel[];
}): Promise<PricingRefreshResult> => {
  const { gateway, models } = args;

  const read = async (): Promise<Map<string, Record<string, unknown> | undefined>> => {
    const byModel = new Map<string, Record<string, unknown> | undefined>();
    for (const model of models) {
      const key = `${model.provider}\u0000${model.id}`;
      if (byModel.has(key)) continue;
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await gateway.listModelDetails(model.provider, model.id);
      } catch {
        throw new JanitorFailure(
          "config-unavailable",
          `could not read the model catalog (${model.provider}/${model.id})`,
        );
      }
      byModel.set(
        key,
        rows.find(
          (row) =>
            row.name === model.id && row.provider === model.provider,
        ),
      );
    }
    return byModel;
  };

  const before = bareModels(models, await read()).ids;
  if (before.length === 0) {
    return { bareBefore: 0, bareAfter: 0, synced: 0, ids: [], sources: [] };
  }

  let synced = 0;
  try {
    await gateway.forcePricingSync();
    synced = 1;
  } catch {
    // Reported, not thrown. See the header: a datasheet without the row yet is
    // lag, and the re-read below is what decides whether anything is wrong.
  }

  const after = bareModels(models, await read());
  // Reported, not thrown, and for the reason the header gives: a row upstream
  // has not published is not a failure of this function, and throwing it would
  // hold the janitor's `Errors` alarm in ALARM so that a real convergence
  // failure behind it pages nobody. The ids and the missing rows travel in the
  // result, the handler logs them, and a metric filter on that line is the
  // alarm.
  return {
    bareBefore: before.length,
    bareAfter: after.ids.length,
    synced,
    ids: after.ids,
    sources: after.sources,
  };
};
