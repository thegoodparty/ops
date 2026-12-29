# Why the gateway serves no model metadata for Fireworks, and what this repo can fix

> Findings for one observed bug, with the evidence for each hop. It is a sibling
> of [`bifrost-gateway.md`](./bifrost-gateway.md) and changes only
> `deploy-workbench/bifrost/config.json`, the virtual-key template and their tests.
>
> Verified against: transports/v2.10.0

> The source excerpts and line references below were read at `v2.3.0`, the tag
> they were checked against when this was written, and re-checked at `v2.4.0`,
> `v2.7.0`, `v2.9.1`, `v2.9.2` and again at `v2.10.0`, the tag now pinned. Every hop of the analysis is unchanged
> across all six: the Fireworks adapter's `/v1/models` construction still comes
> from the key's `models` and `aliases` rather than a live call
> (`listModelsByKey` keeps its comment and its `ToBifrostListModelsResponse`
> call), the enrichment is still `ModelCatalog.EnrichListModelsResponse` →
> `GetPricingEntryForModel` → `ApplyModelInfo`, and the alias fallback
> (`entry == nil && model.Alias != nil`) is still there. The line numbers in this
> document are the `v2.4.0` ones and will have moved.

> **One claim below changed at `v2.7.0`, and it is the one that matters.** The
> document used to say there is no way to set a context window or an output cap
> from outside the datasheet. `v2.6.0` introduced datasheet entry overrides and
> `v2.7.0` (pinned at the time; now `v2.10.0`) completes them, so `context_length`, `max_input_tokens`,
> `max_output_tokens` and the cost fields are all patchable, and a row for a model
> the datasheet does not carry can be synthesized (`is_custom`). That mechanism
> is what `deploy-workbench/bifrost/model-metadata-overrides.json` and the
> reconciler's model-metadata half use; it is unchanged at `v2.10.0` (the
> `framework/modelcatalog/datasheet` diff since `v2.7.0` only adds pricing-rate
> fields: realtime avatar rates in `v2.9.1`, deferred-tier and regional-uplift
> rates in `v2.9.2`, and the RoutingInfo cost signature and parameter-row index
> in `v2.10.0`). See
> [`bifrost-reconciler.md`](./bifrost-reconciler.md), "Committed model metadata".
> It does not make the Fireworks gap self-closing, because an alias's window is
> still inherited from the row it names, but it does mean a row that upstream
> drops can be asserted here instead of served bare.

## The bug

`GET https://bifrost.workbench.goodparty.org/v1/models`, with a minted virtual
key, returned eight models on 2026-10-30. The seven Bedrock entries carried
`normalized_name`, `context_length`, `max_input_tokens`, `max_output_tokens` and
`pricing`. The one Fireworks entry was bare:

```json
{"id":"fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
 "name":"Accounts/Fireworks/Routers/Deepseek V4p1 Flash 1017 Us"}
```

`gp-pi` maps a missing `context_length` to 128 000, a missing `max_output_tokens`
to 16 384 and a missing price to 0, so `pi --list-models` shows the fleet's only
Fireworks model as 128K context and cost 0. Hop 4 (that mapping) is known good:
the Bedrock entries prove it on live data. `gp-pi` carries no model ids and no
metadata, and nothing here changes it.

## Per-hop verdict

| Hop | Verdict | Evidence |
|---|---|---|
| 1. Fireworks' own `/v1/models` | **Partly present, and not the cause.** | below |
| 2. Bifrost's Fireworks adapter parses it | **Never asked.** The adapter does not call Fireworks. | below |
| 3. The model catalog has a row to enrich from | **This is where it drops.** No row for the router id. | below |

**Hop 1.** Called with the engineer's own Fireworks key on 2026-10-30 (never
printed or stored). `GET https://us.api.fireworks.ai/inference/v1/models` and
the global endpoint both returned HTTP 200 and 29 models, identical bodies.
Each entry has `context_length` (1 048 576 for
`accounts/fireworks/models/deepseek-v4p1-flash-1017`), and the keys are
`context_length, created, id, kind, object, owned_by, supports_chat,
supports_image_input, supports_tools`. There is **no `max_output_tokens` and no
pricing** on any entry. **No `-us` router id is listed at all**, including the
one the gateway serves. Fireworks documents the US routers
(<https://docs.fireworks.ai/serverless/us-only-serverless.md>) but its model
list does not enumerate them. So even a perfect passthrough could deliver a
context window and nothing else, and could deliver that for the base model only.

**Hop 2.** `core/providers/fireworks/fireworks.go` at `transports/v2.4.0` (the
line numbers here are that tag's; the file is unchanged by the `v2.7.0` re-check
below),
`ListModels`/`listModelsByKey` (lines 80-98, unchanged from `v2.3.0`): "Fireworks serverless has no
usable OpenAI-style /v1/models endpoint ... so models are sourced from config
rather than a live API call". It passes the key's `models`, `blacklisted_models`
and `aliases` to `OpenAIListModelsResponse{}.ToBifrostListModelsResponse` with
an empty response, so every entry comes from `BackfillModels`
(`core/providers/utils/models.go:350`), which sets only `ID`, `Name` and
`Alias`. I reproduced it by running `listModelsByKey` from the v2.3.0 checkout
with this repo's key config; it returns exactly the bare entry above.
`ToBifrostListModelsResponse` (`core/providers/openai/models.go:11-51`) would
copy `context_window` from a live response, but this provider never has one.
The upstream passthrough work (issue #8914, PR #9201, both open) is about that
live-response path and is not merged, so it would not reach this provider even
after a bump.

**Hop 3.** The only thing that fills a Fireworks entry is
`ModelCatalog.EnrichListModelsResponse`
(`transports/bifrost-http/handlers/inference.go:1043`, the method at
`framework/modelcatalog/modelinfo.go:49`), a fill-only backfill: it looks the
entry up with
`catalog.GetPricingEntryForModel(<listed name>, fireworks)`, then with the
alias value, and applies `ApplyModelInfo`
(`framework/modelcatalog/modelinfo.go:92`). The catalog is the public
datasheet <https://getbifrost.ai/datasheet> (`DefaultURL`,
`framework/modelcatalog/datasheet/store.go:19`), synced into the config store
every 24 hours. I downloaded it on 2026-10-30 (5 641 rows) and loaded it
through the v2.3.0 `datasheet.Store`:

| Fireworks id | pricing row | context |
|---|---|---|
| `accounts/fireworks/routers/deepseek-v4p1-flash-1017-us` (served) | **none** | |
| `accounts/fireworks/models/deepseek-v4p1-flash-1017-us` | yes, $0.45/$1.80 | 1 048 576 |
| `accounts/fireworks/models/deepseek-v4p1-flash-1017` | yes, $0.30/$1.20 | 1 048 576 |
| `accounts/fireworks/routers/deepseek-v4p1-flash-us` | yes, $0.45/$1.80 | 1 048 576 |

The catalog has the model under three neighbouring ids and not under the exact
router id the gateway serves and the residency test requires. Lookup is an exact
match on `model|provider|mode` (`datasheet/store.go:182`), so a near miss is a
miss. That is the whole bug. The seven Bedrock profiles each have a row
(`bedrock/us.moonshotai.kimi-k3` and the other six), which is why they are rich.
That was measured while the Bedrock entries were `us.` profiles; they are
`global.` profiles since 2026-11-04 (`docs/bifrost-gateway.md`, "Inference
residency"), and the enrichment mechanism is unchanged either way — it is the
row existing, not the prefix, that made them rich. Nothing in this document's
conclusion depends on which profile the list names.

The datasheet was re-downloaded on 2026-11-04 and the same gap is there (5 714
rows): `fireworks_ai/accounts/fireworks/models/deepseek-v4p1-flash-1017-us` is a
row with $0.45 / $1.80 per 1M, 1 048 576 context and 393 216 max output, and
`.../routers/deepseek-v4p1-flash-1017-us` is still absent.

Catalog sync URL: `framework.pricing.pricing_url` is a supported config.json key
(and accepts `file://`, `datasheet/sync.go:262`), so issue #3238's "hardcoded,
no override" is out of date for the pricing datasheet at this tag. It is the
heavy hook (replace the whole catalog, including Bedrock's rows with a file that
goes stale until rebuilt), and it was not used.

## What the same gap does to cost

Cost has the same gap. With no row, `resolvePricing`
(`datasheet/cost.go:2479`) finds no base price and returns nil, so a request on
the router id is logged at cost 0 with no error. Reproduced on the v2.3.0 code:
1M input + 1M output tokens on the router id prices at **$0** from the catalog
alone. The gateway's per-key cost attribution has been recording zero for every
Fireworks request.

## What changed

One edit to `deploy-workbench/bifrost/config.json`, and the matching one to the
virtual-key template. `/v1/models` is enriched by the *listed name*, and the
datasheet has a row for `accounts/fireworks/models/deepseek-v4p1-flash-1017-us`
and none for the router id. So the key now serves that name, as a key alias
whose `model_id` is the router:

```
models:  [ models/deepseek-v4p1-flash-1017-us ]
aliases: models/deepseek-v4p1-flash-1017-us ->
           model_id   routers/deepseek-v4p1-flash-1017-us
           model_name models/deepseek-v4p1-flash-1017-us
```

The router id is no longer served under its own name. That is the shape of the
change this document records. The key also serves the two role aliases
`worker-default` and `coordinator-default`, added on top of it by the plan in
[`bifrost-model-aliases.md`](./bifrost-model-aliases.md). Since the Spot
amendment below they resolve to the US Spot router
(`accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot` is their catalog
sibling) and `router-default` stays on the standard US wire id. Only the
catalog-named row of each wire id is enriched, as below. The role rows come back
**without metadata** (no row exists for them in the datasheet, and the lookup is
by listed name, then by the alias's wire id), so on their own they show as 128K /
$0 in pi. They are safe only because `gp-pi` copies the context window and price
from the catalog-named sibling that shares their `alias` value (decision 9 and
item I of that plan). Run on the v2.3.0 code
(`listModelsByKey`, then the lookup and `ApplyModelInfo` the handler uses, over
the 2026-10-30 datasheet), the entry is:

```json
{"id":"fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
 "normalized_name":"Deepseek V4.1 Flash 1017 Us",
 "alias":"accounts/fireworks/routers/deepseek-v4p1-flash-1017-us",
 "context_length":1048576,"max_input_tokens":1048576,"max_output_tokens":393216,
 "pricing":{"prompt":"0.0000004500","completion":"0.0000018000","input_cache_read":"0.0000000090"}}
```

That is every field `gp-bifrost.ts` reads, with the right numbers, so the
catalog-named entry needs **no change to the `gp-pi` extension**. The role names
do not get this entry; they rely on item I, above.

**Cost is fixed by the same edit.** Request cost resolves the alias's
`model_name` first (`resolvePricing`, `datasheet/cost.go:2479`), so a request
for the alias is priced from the catalog's own row for the `models/...-us` id.
Measured on the v2.3.0 code: 1M in + 1M out through the alias costs **$2.25**
($0.45 + $1.80), from $0, with no pricing override. That row is the US-only
1.5x rate (Fireworks lists the model at $0.30 / $1.20 and the US router at
$0.45 / $1.80, <https://docs.fireworks.ai/serverless/pricing.md>,
2026-10-30). The earlier revision of this change also added a
`governance.pricing_overrides` entry for the router id; it is gone, because
nothing now sends a request under the router's own name, so nothing needed it.

**Residency is unchanged.** The alias resolves *after* key selection
(`core/bifrost.go:8178`), and the provider is sent the router id. Fireworks
answers a request for the `models/...-us` name itself with 404 ("Model not
found"); I called it with a real key on 2026-10-30: the router id returns 200
(served by `deepseek-v4p1-flash-1017`), the `models/...-us` name returns 404.
So the global-looking name cannot be reached by accident. The tests check
residency against the **wire id**, so an alias to a non-US id fails them.

## What the three alias descriptions said

Each alias in `config.json` carried the same words that would have gone in a
comment beside the JSON, and the only place a comment could sit was inside the
SSM parameter's byte budget. All three strings were removed from
`deploy-workbench/bifrost/config.json` on 2026-11-10 and are recorded here. The
`description` field stays optional in the key-alias shape (`config.test.ts`'s
`KeyAlias` type, and the schema this tag validates against), so the config is
still valid without them. Nothing in this repository reads the field: no test
or reconciler asserts it, and the drift test that provoked an overlap by
claiming the `aliases` subtree as boot-only now names a `model_name` leaf as its
witness. Whether Bifrost surfaces an alias description on `/v1/models` is not
something this PR checked, and nothing here depends on the answer.

The catalog name, `accounts/fireworks/models/deepseek-v4p1-flash-1017-us`:

> Catalog name for the US-only router: gives /v1/models the context window and
> price Bifrost's datasheet holds for this row. Requests are sent to model_id.

`worker-default`:

> gp-pi worker default. Lists without metadata by itself; gp-pi copies it from
> the entry sharing this alias target.

`coordinator-default`:

> gp-pi coordinator default. Lists without metadata by itself; gp-pi copies it
> from the entry sharing this alias target.

The `by itself` phrase is the load-bearing part of the last two: the row lists
bare when nothing shares its metadata, and it is safe only because the sibling
it shares an `alias` value with is the one the datasheet has a row for (item I
of [`bifrost-model-aliases.md`](./bifrost-model-aliases.md)). The first revision
of the 2026-11-10 change took it out to buy 20 bytes at the ceiling; here it is
back, because the byte pressure it answered is gone.

The budget is the reason this section exists. `config.json` sat at 4,085 bytes
against the standard tier's 4 KiB, 11 bytes of headroom, and every addition was
a negotiation with that number. With the three descriptions out, `wc -c
deploy-workbench/bifrost/config.json` reported **3,608 bytes**, and it is **3,689
bytes** today after the 2026-12-01 model swaps and the `framework.pricing` block,
which is **407 bytes** of headroom under the 4 KiB ceiling. That buys room, not an
absence of limits: the ceiling is still 4 KiB, and the next governance block or
provider that wants more than 407 bytes needs `tier: "Advanced"` (8 KiB, charged)
or another pass like this one.
`deploy-workbench/ecs.test.ts` pins the headroom, so the comment numbers and the
file move together.

## Tests

`config.test.ts` and `vk-mint-template.test.ts`:

- every served Fireworks name is an alias with a non-empty `model_name`. A name
  that is itself a catalog row must have `model_name` equal to it; any other
  name (the two role aliases) must share its `model_id` with such a
  catalog-named sibling that is also served, because that sibling is what
  `gp-pi` copies metadata from. A negative test of that detector covers a
  router served directly, a served name that is not an alias, an alias with a
  missing or blank `model_name`, and a role alias with no catalog-named
  sibling: the silent case is an entry that is present, succeeds, and lists as
  128K / $0;
- the two role names `coordinator-default` and `worker-default` exist, and the
  router id is served under no name of its own;
- residency on the wire id, for the config and for the template;
- the template's Fireworks list equals the config's;
- an invented `context_length` / `max_*_tokens` / `pricing` key is refused:
  v2.3.0 has no config key for them, so it would parse, do nothing and look
  fixed;
- this document names the pinned tag, so a bump has to re-check it.

## What this does not do

- **A request for the router id now fails.** `accounts/fireworks/routers/...-us`
  is no longer in the key's `models`, so anything still naming it gets a refusal
  from the gateway. That is deliberate and is the container's change to make
  (`gp-pi`'s default id), not this repository's.
- **Existing virtual keys do not get the new names.** The mint applies the
  template on create only, so a key minted before this deploys can neither list
  nor call them. Key refresh is being handled separately.
- **It depends on the datasheet.** If upstream drops or renames the
  `models/...-us` row, the entry lists bare again and costs $0 — and so do
  `worker-default` and `coordinator-default`, because the row all three inherit
  is the missing one. Only a live `/v1/models` check can see that, and the clean
  fix is a datasheet row for the router id on their side; then the alias can go.
  What changed on 2026-12-01 is *when* something looks: the gateway now syncs at
  boot, on every `deploy-workbench` apply, within one five-minute janitor tick of
  a served model going bare, and at most hourly otherwise
  ([`bifrost-gateway.md`](./bifrost-gateway.md), "Model metadata and pricing
  freshness"). The tick reads `GET /api/models/details` per served name, groups
  the three Fireworks names by their shared row, and reports the ids when the
  group is still bare after a forced sync — so a dropped row is a red alarm
  within five minutes rather than a silent 128K / $0. The run converges and its
  `bifrost-pricing-bare` marker line is what the alarm counts, because a gap in
  someone else's table is not this reconciler throwing. It still cannot fix it:
  nothing here can make upstream publish a row.
- **"Overrides patch cost only" is no longer true, and this is what the bump
  fixed.** It read `patchPricing` (`datasheet/overrides.go`) and concluded there
  was no way to set a context window or an output cap from outside the datasheet.
  `v2.6.0` added `datasheet/entryoverrides.go` and `v2.7.0` (the pin at the
  time; now `v2.10.0`) exposes the routes that apply one (`PUT`/`DELETE
  /api/models/datasheet/overrides`), so a window, a cap and a price are all
  assertable from `bifrost/model-metadata-overrides.json`, and a row upstream has
  never carried can be synthesized with `is_custom: true`.
- **A tag bump did not fix the Fireworks gap, and was not taken for that.**
  `transports/v2.4.0` changed the Fireworks provider only by a `disable_store`
  flag, and enrichment still uses `GetPricingEntryForModel` — that is still true
  at `v2.7.0`, `v2.9.1`, `v2.9.2` and `v2.10.0`. The bump to `v2.7.0` was for the entry-override mechanism above,
  not for enrichment. Upstream #8914 and #9201 (open, unmerged) are about the
  live-response path of OpenAI-compatible providers, which Fireworks does not
  use.
- **Billing is not reconciled.** The price is Fireworks' published rate through
  Bifrost's catalog, not an invoice, so `bifrost-gateway.md` item 16 is still
  owed.

## What the engineer must do to see it live

1. Merge, then let `deploy-workbench` deploy: `config.json` is an SSM parameter
   injected as `BIFROST_CONFIG`, and the task re-reads it on restart.
2. `GET /v1/models` with a **new** virtual key and look for
   `fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1017-us` with
   `context_length` 1048576 and a `pricing` block. Then make one request on
   that name and read the logged cost (about $0.45 / $1.80 per 1M). **I could not
   run this**: the gateway is an ECS deployment, the container has no cgo for a
   real `LoadConfig`, and verifiable-live status is a rollout gate, not
   something to assert from here.
3. Land the `gp-pi` default-id change in step with the deploy, since the router
   id stops being served.

## Reproducing

All of this used the v2.3.0 source at `transports/v2.3.0` (commit
`9237ec06672406e437b3cb33fc793ffd0403b3ae`), the 2026-10-30 public datasheet
and Go 1.27.3. The probes were throwaway tests in a scratch clone, since
removed; the ones that matter are: `listModelsByKey` with the old and the new key
config; `Store.GetPricingEntryForModel`/`GetCapabilityEntry` over the downloaded
datasheet for the four ids above; the handler's lookup and `ApplyModelInfo` for
the alias; `Store.CalculateCost` for a response routed through the alias (with
and without `ResolvedKeyAlias`); and the real `ConfigData` parser plus
`KeyAliases.Validate` over the new `config.json`.


The re-check for `v2.10.0` on 2026-12-29 repeated the same parts at the new tag:
`core/providers/fireworks/fireworks.go`, `framework/modelcatalog/modelinfo.go`,
`framework/modelcatalog/datasheet/entryoverrides.go`, `overrides.go` and
`types.go` are byte-identical to `v2.9.2`, so `listModelsByKey`,
`ToBifrostListModelsResponse`, `ModelCatalog.EnrichListModelsResponse`,
`GetPricingEntryForModel`, `ApplyModelInfo` and the alias fallback
(`entry == nil && model.Alias != nil`) are unchanged. The datasheet diff since
`v2.9.2` changes `CalculateCostForUsage`/`CalculateCostBreakdownForUsage` to
take `schemas.RoutingInfo` (so partial usage on failed or cancelled requests
served through an alias prices with the resolved model) and re-indexes
parameter rows in `store.go`; neither changes the listing or alias resolution.
`transports/config.schema.json`'s alias shape
(`$defs/base_key.properties.aliases`) is identical, and the injected
`config.json` validates with the same single pre-existing result as at
`v2.9.2`.

The re-check for `v2.9.2` on 2026-12-19 repeated the same parts at the new tag:
`core/providers/fireworks/fireworks.go`, `framework/modelcatalog/modelinfo.go`,
`pricing.go` and the datasheet `store.go`/`entryoverrides.go` are identical to
`v2.9.1`, so `listModelsByKey`, `ToBifrostListModelsResponse`,
`ModelCatalog.EnrichListModelsResponse`, `GetPricingEntryForModel`,
`ApplyModelInfo` and the alias fallback (`entry == nil && model.Alias != nil`)
are unchanged; the datasheet diff since `v2.9.1` only adds deferred-tier and
regional-uplift pricing fields (`cost.go`, `overrides.go`, `types.go`), which
the override patcher carries, and `transports/config.schema.json`'s alias shape
(`$defs/base_key.properties.aliases`) is identical; the injected `config.json`
validates with the same single pre-existing result as at `v2.9.1`.

The re-check for `v2.9.1` on 2026-12-15 repeated the same parts at the new tag:
`listModelsByKey` and `ToBifrostListModelsResponse` in
`core/providers/fireworks/fireworks.go` are unchanged apart from removing an
unsupported `Decision` stub, `ModelCatalog.EnrichListModelsResponse`,
`GetPricingEntryForModel`, `ApplyModelInfo` and the alias fallback are unchanged,
and `transports/config.schema.json`'s provider, `prompt_cache` and alias shapes
are unchanged; the injected `config.json` validates identically at `v2.7.0` and
`v2.9.1`.
The re-check for `v2.7.0` on 2026-12-01 repeated the same parts at the new tag and
added the one thing the bump was for: `listModelsByKey`,
`ToBifrostListModelsResponse`, `ModelCatalog.EnrichListModelsResponse` (it
replaced the private handler method in `v2.4.0` and still shares one enrichment
between the integration and native list routes), `GetPricingEntryForModel`,
`ApplyModelInfo` and `enrichModel`'s alias fallback, all read at
`transports/v2.7.0`; plus `datasheet/entryoverrides.go`,
`framework/configstore/tables/modelpricing.go` and
`framework/configstore/tables/datasheetoverride.go` for the override fields, and
`transports/config.schema.json` at both tags to confirm the injected `config.json`
is still valid (`additionalProperties: false`, and nothing this file sets was
removed).

The re-check for `v2.4.0` on 2026-11-04 repeated the parts that could have moved:
the datasheet (downloaded fresh), `listModelsByKey`, `BackfillModels`,
`ToBifrostListModelsResponse`, `ModelCatalog.GetPricingEntryForModel` and
`ApplyModelInfo` read at `transports/v2.4.0`, and the `config.json` provider and
alias shape against that tag's `config.schema.json` (`providers.fireworks` and
`$defs/provider` are byte-identical to `v2.3.2` apart from an added, unused
`passthrough` block). `v2.4.0` also changed the list-models plumbing: the
handler's private `enrichListModelsResponse` became
`ModelCatalog.EnrichListModelsResponse`, so the integration and native list
routes now share one enrichment. The lookup order is the same.

## Amendment, 2026-12-15: 1214 enters the set with an asserted row

The workbench set moved from `-1017` to `-1214` on 2026-12-15, the day after
Fireworks published the release. For 1017 the datasheet carried a row for
`accounts/fireworks/models/deepseek-v4p1-flash-1017-us` and for its router,
which is why that model needed no assertion. It carries no row for 1214 under
any fireworks id: `https://getbifrost.ai/datasheet` on 2026-12-15 had
`huggingface/fireworks-ai/deepseek-ai/DeepSeek-V4.1-Flash-1214` and
`openrouter/deepseek/deepseek-v4.1-flash-1214`, neither of which enriches a
`fireworks` listing, and no `fireworks_ai/accounts/fireworks/...` row at all.
`https://docs.fireworks.ai/serverless/pricing.md` likewise has no 1214 line yet.

**Correction, 2026-12-21.** The figures this amendment originally recorded
($0.225 / $0.0045 / $0.90 per 1M and, for Spot, $0.1125 / $0.00225 / $0.45)
were the 1.5x US-only policy rate applied by hand, before the pricing table
published a 1214 US line. The published 2026-12-18 rows are $0.1875 / $0.00375
/ $0.75 per 1M for standard (1.875e-7 / 3.75e-9 / 7.5e-7 per token, 1.25x) and
exactly half for Spot (9.375e-8 / 1.875e-9 / 3.75e-7 per token), and the
overrides, the swarm `models.json` and delegate's pricing table were corrected
to them on 2026-12-21. The old figures were 20% high.

So the new model is exactly the case this document describes: one entry in
`deploy-workbench/bifrost/model-metadata-overrides.json` with
`is_custom: true`, asserting context and `max_input_tokens` 1,048,576, output
393,216, and the published 2026-12-18 standard US row: $0.1875/M input
(1.875e-7 per token), $0.00375/M cached input (3.75e-9 per token) and $0.75/M
output (7.5e-7 per token). A second entry, added 2026-12-18 for the Spot
amendment, asserts the same window and exactly half those rates
($0.09375 / $0.001875 / $0.375 per 1M, or 9.375e-8 / 1.875e-9 / 3.75e-7 per
token) for the served Spot catalog name; the datasheet's Spot wire-id row is at
the same figures. The base rates are Fireworks' published $0.15 / $0.003 /
$0.60 per 1M for 1214, read off its model page
(`https://fireworks.ai/models/deepseek-ai/deepseek-v4p1-flash-1214`, created
2026-12-14, which also shows function calling supported and a `1040k` window,
the same display 1017's page carries). The US-only row is the published 1.25x
figure from the serverless pricing table (checked 2026-12-18), not the older
1.5x [us-only-serverless](https://docs.fireworks.ai/serverless/us-only-serverless.md)
policy rate. The datasheet's own proxied row for the weights agrees on the base
price and on a 1,048,576 window, which is the second source for both.

`max_output_tokens` is inherited from the 1017 row for the same 1M-context
family because Fireworks publishes no 1214 figure for it yet; the entry's
`reason` says so, and the reconciler reports `drift` naming the fields if
upstream later disagrees.

The check that the `-1214-us` router is real, since the published US-only table
still lists only 1017: an unauthenticated one-token POST to
`https://us.api.fireworks.ai/inference/v1/chat/completions` answers `401`
UNAUTHORIZED for a name that resolves and `404` NOT_FOUND for one that does
not. Run again on 2026-12-15 with one shared body:
`accounts/fireworks/routers/deepseek-v4p1-flash-1214-us` 401,
`...-1017-us` 401, `...-1214` (global) 401, and `...-1214-us-us`,
`...-1214-use`, `...-1214-usp`, `...-1017-usx` and
`...kimi-k3-zzz-us` 404.

## Amendment, 2026-12-15: the 1214 params row and reasoning on /v1/models

The 1214 entry in `deploy-workbench/bifrost/model-metadata-overrides.json` also
carries a `params_patch`. Two separate facts made that necessary, and both are
worth reading before the next model bump.

First, a coding harness reads `/v1/models` for capabilities, not only price and
window. pi's `gp-bifrost` reads `entry.reasoning` or `entry.supported_parameters`
and falls back to pi's own bundled catalogue, which on 2026-12-15 had Fireworks
rows only through `1017` (`~/.pi/agent/bifrost-models.log` from the live gateway:
`no catalogue row for 3 models: fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us, fireworks/coordinator-default, fireworks/worker-default`),
so pi clamped the configured `max` thinking level to `off`. `GET /v1/models` on
the live gateway the same day showed the three Fireworks entries with no
`reasoning` field and no `supported_parameters`.

Second, Bifrost at `transports/v2.7.0` (the pin) and through `transports/v2.9.1`
cannot change that from a datasheet override: `EnrichListModelsResponse` ->
`enrichModel` -> `ApplyModelInfo` copies window, price, architecture and name
only, and never sets `SupportedParameters` or `Reasoning`; `GetModelInfo` sets
`SupportedParameters` but is not on the list route, and Fireworks refuses
`/v1/models/{model}` with `400 unsupported_operation`.

What `params_patch` does is the gateway's request path: it merges into the
model-parameters capability blob (`schemas.ModelCapabilities`),
`supports_reasoning` becomes the `reasoning` request parameter in
`extractSupportedParams`, and the compat plugin and `ModelCaps` read it. Because
`fireworks_ai/accounts/fireworks/models/deepseek-v4p1-flash-1214-us` has no
params row (the sheet has the undecorated `1214` model and the `-1214-us`
router), Bifrost synthesizes the row from the patch alone, which also becomes
the compat allowlist — so the patch carries all six flags the model supports
(`supports_reasoning`, `supports_function_calling`, `supports_tool_choice`,
`supports_parallel_function_calling`, `supports_response_schema`,
`supports_prompt_caching`), not `supports_reasoning` alone, or the gateway would
drop tools for it.

Verified read-only against the live gateway and the pinned source on 2026-12-15;
no admin write was made to the gateway (the datasheet routes sit behind the
oauth2-proxy and need the setup token, which a swarm container does not hold).
The reconciler applies the entry on the next deploy or janitor tick.

## Amendment, 2026-12-18: the role defaults prefer the US Spot router

The role aliases `worker-default` and `coordinator-default` now resolve to
`accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot`, with the served
catalog name `accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot` as
their metadata sibling. Fireworks Spot is 50% of Standard, best-effort, and
returns 429 or 503 when capacity is unavailable
(`docs.fireworks.ai/guides/spot-serverless.md`). A global routing rule matches
the two role names and falls back to the standard served catalog name
(`fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us`) after
exhausting the provider retry budget, so the gateway prefers Spot per request
and fails over to the standard US router without a gp-pi change. The Spot entry
asserts the published Spot row, exactly half the published standard 1214 US row:
$0.09375 input / $0.001875 cached / $0.375 output per 1M (9.375e-8 / 1.875e-9 /
3.75e-7 per token, 0.00000009375 / 0.000000001875 / 0.000000375). On 2026-12-18
the datasheet carries
`fireworks_ai/accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot` at
9.375e-8 / 1.875e-9 / 3.75e-7 (50% of the published standard US row) and
`.../routers/deepseek-v4p1-flash-1214-us` at 0.1875 / 0.00375 / 0.75 per 1M, but
neither is under the served `models/...` name, so both overrides stay
`is_custom: true` and do not retire until upstream carries the served names;
their numbers now agree with upstream's wire-id rows.

### Checked 2026-12-21: the role aliases list at the wire-id row, not the Spot override

`GET /v1/models` on 2026-12-21 showed the served catalog names carrying the
override values (`models/...-1214-us` 1.875e-7 / 3.75e-9 / 7.5e-7 and
`models/...-1214-us-spot` 9.375e-8 / 1.875e-9 / 3.75e-7 after the correction;
before it, 2.25e-7 / 4.5e-9 / 9e-7 and 1.125e-7 / 2.25e-9 / 4.5e-7), but the
two role aliases `fireworks/worker-default` and
`fireworks/coordinator-default` listing the upstream Spot wire-id row instead:

```json
{"id":"fireworks/worker-default","normalized_name":"Accounts/Fireworks/Routers/Deepseek V4.1 Flash 1214 Us Spot","alias":"accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot","context_length":1048576,"max_input_tokens":1048576,"max_output_tokens":393216,"pricing":{"prompt":"0.0000000938","completion":"0.0000003750","input_cache_read":"0.0000000019"}}
```

(and the same pricing for `fireworks/coordinator-default`; `fireworks/router-default`
lists the standard wire-id row at 1.875e-7 / 3.75e-9 / 7.5e-7). At the pinned
Bifrost tag (`transports/v2.10.0`, `framework/modelcatalog/modelinfo.go`),
`enrichModel` resolves a listed id by its own name and then by `model.Alias`,
which is the wire id from the key alias's `model_id`. It never reads the alias
`model_name`. So the role aliases cannot see an override keyed on the served
catalog name; they only see the upstream row keyed on the wire id
`accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot` (9.375e-8 /
1.875e-9 / 3.75e-7, 50% of the published standard US row). Request cost is a
different path: `resolvePricing` tries `AliasModelName` first, which is the
served Spot catalog name, so logged request cost should use the override
(9.375e-8 / 1.875e-9 / 3.75e-7, the same as the upstream wire-id row now that
the override was corrected). The role aliases listing and the cost path
therefore disagree until an override also targets the wire id or upstream
agrees with the served name; recorded here, not fixed in this change.

Both entries also carry the same six-flag `params_patch` (2026-12-21): the
datasheet carries no params row under either served `models/...` catalog name
(the rows it has are for the `routers/...` wire ids and the undecorated model),
and the role aliases `worker-default` and `coordinator-default` resolve to the
Spot catalog name through their alias `model_name`, so both served ids need the
synthesized capability record. The `params_patch` section above (2026-12-15)
applies to the standard entry and equally to the Spot entry.
