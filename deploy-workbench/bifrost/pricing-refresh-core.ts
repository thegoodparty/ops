/**
 * Pricing freshness: one forced datasheet sync per run, then the check that the
 * models the workbench set serves are no longer listed bare.
 *
 * ## Why every run forces a sync
 *
 * The deploy already forces one sync (`config-convergence-core.ts`), and that is
 * the immediate path for a change this repository makes: add a model to
 * `config.json`, the apply converges it and the same run reloads the datasheet.
 * What no deploy can cover is upstream moving under a model that is already
 * served — a price correction, a new context window, a row published for a model
 * this repository added last week. The gateway's own interval is no help: at the
 * pinned tag `MinimumPricingSyncIntervalSec` (3600) refuses anything smaller on
 * `PUT /api/config`, the sync worker's own ticker is 5 minutes but the effective
 * frequency is `max(syncWorkerTickerPeriod, SyncInterval)`, and the unset
 * default is 24 hours (`DefaultSyncInterval`). So the freshness ladder has four
 * rungs and this module owns the third:
 *
 * 1. at boot, from the injected file;
 * 2. at every `deploy-workbench` apply, from the reconciler's forced sync;
 * 3. at every janitor tick (5 minutes), from this module: **one forced sync,
 *    unconditionally**. That is up to 288 datasheet pulls a day, some 1.5 GB of
 *    gateway egress against a 5.1 MB datasheet;
 * 4. at most an hour by the gateway's own interval, which only matters if the
 *    janitor is off.
 *
 * Rung 3 used to be conditional — one pull only when a served model was bare.
 * That condition was true on every tick while a row was missing upstream, so it
 * bought less than it looked like it did, and it can only ever *discover* a
 * missing row, never notice that upstream corrected a price on a model that
 * already had one. "A model is wrong until the next deploy" is the thing this
 * whole ladder exists to remove. The cost is real — 288 pulls a day, roughly
 * 1.5 GB of gateway egress — and it is accepted, because the alternative is
 * being wrong for up to an hour after upstream moves. The bare check stays
 * because a pull that silently changed nothing is exactly the failure the
 * 2026-12-01 incident was, and the check is what turns a pull into a verdict.
 *
 * ## What the extra pulls cost the task, measured as far as a container can
 *
 * The pull is performed by the gateway process, on the one task that also serves
 * requests, so the review of this change asked for its cost rather than its
 * byte count. The datasheet is 5.09 MB of JSON and 8,489 rows (measured
 * 2026-12-01): the whole document parses in 16.5 ms of CPU in V8, best of five
 * runs on this worker, and the HTTP transfer dominates it by two orders of
 * magnitude. At 288 pulls a day that is under six seconds of parse CPU a day, or
 * 0.007% of the task's CPU; what is left is the row upsert, which is the
 * gateway's own hourly work done twelve times as often.
 *
 * What could not be measured from here is one forced sync's wall time against
 * the live RDS instance — the reviewer is right about that, and it is the one
 * number to read off CloudWatch after the first deploy (`docs/bifrost-gateway.md`,
 * "Committed model metadata"). Two things bound the risk in the meantime: the
 * pull is one per run rather than one per served model, and the whole half runs
 * under one deadline — the run's shared `GATEWAY_HALVES_BUDGET_MS` clock, capped
 * shorter by `PRICING_REFRESH_BUDGET_MS`, on top of the 60s per-call bound
 * `GATEWAY_REQUEST_TIMEOUT_MS` — so a slow gateway ends in a named
 * `config-unavailable` failure rather than in an invocation the platform kills
 * at 120s.
 *
 * ## What "bare" means, and why it is grouped
 *
 * A model is bare when the catalog gives it no context window **and** no price:
 * `GET /api/models/details` omits both when it has no capability entry for the
 * row, which is what gp-pi renders as 128K / $0. Presence rather than
 * truthiness is the test, so a genuinely free model (a price of `0`) is not
 * something this loop would fight forever.
 *
 * The grouping is the load-bearing part. `config.json` serves Fireworks
 * catalog-named rows for two wire ids — `models/...-us` and `models/...-us-spot`
 * — with role aliases sharing each wire id (the role defaults resolve to Spot
 * and `router-default` to the standard US router), and only the catalog-named
 * row of each wire id has a datasheet row under the served name; the role
 * aliases are bare **by design** and gp-pi copies the window and price across
 * from the sibling sharing their alias target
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
 * Neither a refused sync nor a row that is still bare is thrown. A datasheet the
 * gateway cannot reach is not evidence that our metadata is wrong, and a row
 * upstream has not published is a gap in someone else's table — neither is a
 * failure of this function, and a tick that went red for either would be red for
 * a fact nobody here can change.
 *
 * Throwing the bare row was also a masking bug, which is why it changed: the
 * janitor's `Errors` alarm counts three consecutive failing runs, so one model
 * the datasheet does not describe held that alarm in ALARM forever and a later
 * governance or revocation failure sent no new notification. A persistent gap is
 * its own alarm now: the run converges, the handler logs `bareAfter` with the
 * affected ids and the missing rows, and a metric filter on that line raises
 * `bifrost-vk-janitor-pricing-bare` (decision 20 of `docs/bifrost-reconciler.md`).
 *
 * The one thing that still throws is a refused catalog *read*
 * (`config-unavailable`), because that is a gateway outage rather than an answer
 * about the catalog.
 *
 * With the committed model metadata in place (`model-metadata.ts`) a bare row
 * that survives the pull means neither upstream **nor** this deployment describes
 * the model, which is exactly the state an entry in
 * `model-metadata-overrides.json` is for.
 *
 * ## One sync per run, and what bounds it
 *
 * The pull is this module's job only when nothing else in the run has already
 * done it. A deploy's config half forces one (`config-convergence-core.ts`) and
 * this module passes `alreadySynced`, so a deploy fetches once and a tick
 * fetches once; two fetches in one run would be paying for the same bytes twice.
 *
 * **One deadline for the half, not one per call.** The pull is bounded at 60s and
 * so is each catalog read, but a tick makes fifteen of those calls — one sync,
 * then one `GET /api/models/details` per served model — and fifteen bounds add up
 * past the function's 120s timeout. The run then dies at the platform's kill,
 * which counts toward the three-in-a-row `Errors` alarm with no `failed` line to
 * read. So `refreshPricing` takes the run's `AbortSignal` for the half (the
 * handler combines the shared `GATEWAY_HALVES_BUDGET_MS` clock, armed at handler
 * entry, with this half's own `PRICING_REFRESH_BUDGET_MS` cap before passing it
 * here), checks it before each read and hands it to every call, and a deadline
 * that expires is the same `config-unavailable` a refused read is: the catalog
 * did not answer, which is not a verdict about any model. A signal rather than a
 * clock keeps this module free of time; the test arms one with
 * `AbortSignal.timeout(50)`.
 *
 * `reservedConcurrentExecutions: 1` on the function means two ticks cannot
 * overlap, so the tick path is one sync at a time by construction. A deploy's
 * invoke can collide with a tick, and the gateway offers nothing to skip on: at
 * the pinned tag `POST /api/pricing/force-sync` takes no lock
 * (`ForceReloadPricing` calls `runPricingSync` and then reloads the overrides),
 * so two invocations that both ask for a sync both fetch, and neither is told
 * the other is running. The bound is therefore ours rather than the gateway's:
 * at most one force-sync per invocation.
 *
 * Nothing here knows about AWS, `fetch` or a clock: the gateway is an interface,
 * so `pricing-refresh-core.test.ts` drives it with a fake.
 */

import { JanitorFailure } from "./vk-janitor-core";
import { UNMANAGED_PROVIDERS } from "./governance-desired-state";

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
    /**
     * The run's deadline, already aborting when the budget has run out. The
     * adapter combines it with its own per-call bound, whichever comes first.
     */
    deadline?: AbortSignal,
  ) => Promise<Array<Record<string, unknown>>>;
  forcePricingSync: (deadline?: AbortSignal) => Promise<void>;
};

/**
 * One run's answer about pricing freshness.
 *
 * `bare` is a count of served **ids** rather than of groups, because that is
 * what a person sees in `/v1/models` and what the failure message names. A group
 * of three alias rows missing one upstream row therefore reads as 3, and a bare
 * count of 0 is the healthy case.
 *
 * `synced` is a count in the same style as `changed`: 1 is a run that forced its
 * datasheet fetch, 0 is one that did not. Two cases reach 0 and they mean
 * different things, which is why the caller's `alreadySynced` matters to the
 * message the bare-row failure builds: a deploy's config half has already pulled
 * the same datasheet (`alreadySynced`), while a tick that reports 0 had its pull
 * refused.
 */
export type PricingRefreshResult = {
  /** How many served ids the catalog could not describe after this run's pull. */
  bareAfter: number;
  /**
   * How many datasheet pulls this run forced: 1 when it pulled, 0 when the
   * caller's config half had already pulled the same datasheet seconds earlier.
   *
   * A refused pull is not a third value; it is `synced: 0` with `bareAfter` read
   * afterwards, which is why the failure message (there is none any more) and the
   * log line both say which of the two happened rather than inferring it here.
   */
  synced: number;
  /**
   * The served ids that are still bare, and the datasheet rows whose absence
   * made them bare. Empty when the run is healthy.
   *
   * Here rather than in a thrown message because the run converges: a row
   * upstream has not published is a gap in someone else's table, so failing the
   * invocation would hold the janitor's single `Errors` alarm in ALARM and mask a
   * real convergence failure behind it. The ids are what an operator reads in the
   * log line, and `bareAfter` is what the metric filter matches
   * (`bifrost-vk-janitor.ts`).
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
 * **A provider in `UNMANAGED_PROVIDERS` is not served, so it is not checked.**
 * That list is **empty as of 2026-12-15**: `azure` was in it (step 5 of
 * `docs/foundry-backup-provider.md` kept every managed key away from it) and was
 * removed when the engineer made `azure` a managed provider with a $100/month
 * cap in the key template. Its models (`Microsoft-Decision-1.1`, aliased to the
 * `decision-1-1` deployment, since the same day; `gpt-6-luna` added
 * 2026-12-16, served as `gpt-6-luna-decisions`; previously `gpt-6.2-sol`) are
 * therefore checked like any other provider's,
 * and any future unmanaged provider is excluded by being named in that list —
 * the check reads the list, not the name `azure`. The alarm-cost argument was
 * never the premise.
 *
 * **The Decision-1.1 row was measured on 2026-12-15, and it is priced.** The
 * public datasheet at `https://getbifrost.ai/datasheet` carries four rows for it
 * — `azure/Microsoft-Decision-1.1` (the Global Standard one: `max_input_tokens`
 * 32,768, `input_cost_per_token` 4.2e-8 = $0.042 per 1M input tokens,
 * `output_cost_per_token` 0, `mode: "decisions"`) plus `azure/us` (4.6e-8),
 * `azure/eu` (5e-8) and `azure/apac` (5e-8) for the zone uplifts. That satisfies
 * `hasModelMetadata` (a positive window and a price presence), so the freshness
 * check finds it enriched and the budget's cost accounting has a rate to apply.
 * Two caveats worth keeping beside the measurement: the datasheet lookup for a
 * `DecisionRequest` first looks in `decisions` mode and then falls back to the
 * `chat` mode (the `azure/Microsoft-Decision-1.1` row is filed under
 * `decisions`, so the direct lookup hits); and `getBifrost.ai`'s snapshot moves,
 * so the `pricing-refresh-core.test.ts` assertion that azure is in the served
 * set and that a missing row would be reported is what catches a later removal.
 * The row was **not** checked against a live `/v1/decisions` call through the
 * gateway — that smoke call is still unrun (see `docs/runbooks.md`).
 *
 * **The gpt-6-luna row was measured on 2026-12-16.** The datasheet carries
 * `azure/gpt-6-luna` and `azure/gpt-6-luna-2026-09-22` only as **chat** rows
 * (`max_input_tokens` 922,000, `max_output_tokens` 128,000, input 1e-7 = $0.10
 * per 1M and above-272k input 2e-7 = $0.20 per 1M, output 5e-7 = $0.50 per 1M,
 * `supports_decisions: true`); there is no `decisions`-mode row for it. The
 * decision lookup retries the chat row (`chatResponsesFallbackMode`), so it is
 * already non-bare and priced from that row (Azure's westus3 retail prices
 * agree: short-context input $0.10 per 1M, long-context input $0.20 per 1M;
 * the Decisions API example reports output_tokens 0). No metadata override is
 * needed — a `decisions`-mode custom row would outrank the chat fallback and
 * lose the >272k tier. The served name is `gpt-6-luna-decisions` (a name pi's
 * catalogue knows only as a classifier), aliased to the `gpt-6-luna` deployment
 * with `gpt-6-luna` as `model_name`, so the pricing source is the `gpt-6-luna`
 * row. `pricing-refresh-core.test.ts` pins the azure served set as both models.
 *
 * `pricing-refresh-core.test.ts` pins both the empty list and that azure is
 * covered.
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
  const unmanaged = new Set<string>(UNMANAGED_PROVIDERS);

  for (const [provider, rawProvider] of Object.entries(
    record(config.providers),
  )) {
    if (unmanaged.has(provider)) continue;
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
 * A read the run could not complete, in the one code the contract gives a
 * catalog outage.
 *
 * `outOfTime` only changes the sentence: an expired deadline and a refused call
 * are both the catalog not answering, and the next tick asks again.
 */
const catalogUnavailable = (
  model: ServedModel,
  outOfTime: boolean,
): JanitorFailure =>
  new JanitorFailure(
    "config-unavailable",
    outOfTime
      ? `the model catalog read ran out of the run's time budget (${model.provider}/${model.id})`
      : `could not read the model catalog (${model.provider}/${model.id})`,
  );

/**
 * The sync, then the check.
 *
 * One forced sync per run, then one read, then the verdict. The order is the
 * whole change from the conditional version: a pull that only happens when
 * something already looks broken can never pick up a correction to a model that
 * looks fine, and picking those up is what rung 3 is for.
 *
 * A refused sync is reported rather than thrown (`synced: 0`) and the read still
 * decides, because an unreachable datasheet is not evidence that our metadata is
 * wrong. A bare row after the pull is reported too (`bareAfter`, `ids`,
 * `sources`), for the reason the header gives. A refused *read* throws
 * `config-unavailable`, because that is an outage rather than an answer about the
 * catalog, and it is the same code the config half uses.
 */
export const refreshPricing = async (args: {
  gateway: PricingRefreshGateway;
  models: readonly ServedModel[];
  /**
   * Whether the caller has already forced a sync in this run.
   *
   * True on a deploy, whose config half ends with the same `POST` seconds
   * earlier (`config-convergence-core.ts`). Skipping it here is not an
   * optimisation to save one fetch: a second pull in the same run would read the
   * same datasheet and, if it disagreed with the first, would make the two
   * halves of one run report different catalog states.
   */
  alreadySynced?: boolean;
  /**
   * The deadline for this half, aborted by the caller.
   *
   * One bound for the run rather than one per call: `alreadySynced` is false on a
   * tick, so the half makes one force-sync and then one catalog read per served
   * model. Each of those is already bounded on its own (60s), and the sum of
   * those bounds is past the function's 120s timeout — the run would be killed
   * by the platform instead of naming what went wrong, and that kill counts
   * toward the three-in-a-row `Errors` alarm. With this signal the same slowness
   * is `config-unavailable`, the code a refused read already uses, because a
   * catalog that did not answer is an outage rather than a verdict about a model.
   *
   * Omitted means unbounded here (the adapter's per-call bound still applies),
   * which is what the fake gateways in `pricing-refresh-core.test.ts` use.
   */
  deadline?: AbortSignal;
}): Promise<PricingRefreshResult> => {
  const { gateway, models, alreadySynced = false, deadline } = args;

  const read = async (): Promise<Array<Record<string, unknown>>> => {
    const rows: Array<Record<string, unknown>> = [];
    for (const model of models) {
      // The next read would start with no budget left, and the adapter's per-call
      // bound would let it spend another 60s: stop here instead.
      if (deadline?.aborted) throw catalogUnavailable(model, true);
      try {
        rows.push(
          ...(await gateway.listModelDetails(model.provider, model.id, deadline)),
        );
      } catch {
        throw catalogUnavailable(model, deadline?.aborted === true);
      }
    }
    return rows;
  };

  let synced = 0;
  try {
    if (!alreadySynced) {
      await gateway.forcePricingSync(deadline);
      synced = 1;
    }
  } catch {
    // Reported, not thrown. See the header: a datasheet the gateway cannot
    // reach is not evidence that anything in this deployment is wrong, and the
    // read below is what decides whether a served model is actually bare. A
    // pull abandoned by the deadline lands here too, and the read below then
    // fails as out-of-time rather than reporting a verdict it never reached.
  }

  const rows = await read();
  const byModel = new Map<string, Record<string, unknown> | undefined>();
  for (const model of models) {
    const key = `${model.provider}\u0000${model.id}`;
    if (byModel.has(key)) continue;
    byModel.set(
      key,
      rows.find(
        (row) => row.name === model.id && row.provider === model.provider,
      ),
    );
  }

  const bare = bareModels(models, byModel);
  // Reported, not thrown, and never a `JanitorFailure`: a row upstream has not
  // published is not a failure of this function, and throwing it would hold the
  // janitor's single `Errors` alarm in ALARM for as long as the gap lasted, so a
  // governance or revocation failure behind it would notify nobody. The ids and
  // the missing rows travel in the result, the handler logs them, and a metric
  // filter on that line is the alarm (`bifrost-vk-janitor.ts`,
  // `VK_JANITOR_PRICING_ALARM_NAME`).
  return {
    bareAfter: bare.ids.length,
    synced,
    ids: bare.ids,
    sources: bare.sources,
  };
};
