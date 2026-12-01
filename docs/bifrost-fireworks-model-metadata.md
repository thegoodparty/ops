# Why the gateway serves no model metadata for Fireworks, and what this repo can fix

> Findings for one observed bug, with the evidence for each hop. It is a sibling
> of [`bifrost-gateway.md`](./bifrost-gateway.md) and changes only
> `deploy-workbench/bifrost/config.json`, the virtual-key template and their tests.
>
> Verified against: transports/v2.7.0

> The source excerpts and line references below were read at `v2.3.0`, the tag
> they were checked against when this was written, and re-checked at `v2.4.0` and
> again at `v2.7.0`, the tag now pinned. Every hop of the analysis is unchanged
> across all three: the Fireworks adapter's `/v1/models` construction still comes
> from the key's `models` and `aliases` rather than a live call
> (`listModelsByKey` keeps its comment and its `ToBifrostListModelsResponse`
> call), the enrichment is still `ModelCatalog.EnrichListModelsResponse` →
> `GetPricingEntryForModel` → `ApplyModelInfo`, and the alias fallback
> (`entry == nil && model.Alias != nil`) is still there. The line numbers in this
> document are the `v2.4.0` ones and will have moved.

> **One claim below changed at `v2.7.0`, and it is the one that matters.** The
> document used to say there is no way to set a context window or an output cap
> from outside the datasheet. `v2.6.0` introduced datasheet entry overrides and
> `v2.7.0` (now pinned) completes them, so `context_length`, `max_input_tokens`,
> `max_output_tokens` and the cost fields are all patchable, and a row for a model
> the datasheet does not carry can be synthesized (`is_custom`). That mechanism
> is what `deploy-workbench/bifrost/model-metadata-overrides.json` and the
> reconciler's model-metadata half use; see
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

**Hop 2.** `core/providers/fireworks/fireworks.go` at `transports/v2.4.0`,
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
[`bifrost-model-aliases.md`](./bifrost-model-aliases.md). Both have the same
`model_id` and `model_name`, so `/v1/models` lists three Fireworks rows for one
wire id. Only the catalog-named row is enriched, as below. The two role rows
come back **without metadata** (no row exists for them in the datasheet, and
the lookup is by listed name, then by the alias's wire id), so on their own they
show as 128K / $0 in pi. They are safe only because `gp-pi` copies the context
window and price from the catalog-named sibling that shares their `alias` value
(decision 9 and item I of that plan). Run on the v2.3.0 code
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
deploy-workbench/bifrost/config.json` reports **3,608 bytes**, which is **488
bytes** of headroom. That buys room, not an absence of limits: the ceiling is
still 4 KiB, and the next governance block or provider that wants more than 488
bytes needs `tier: "Advanced"` (8 KiB, charged) or another pass like this one.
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
  What changed on 2026-12-01 is *when* something looks and *what* can be
  asserted. The gateway syncs at boot, on every `deploy-workbench` apply, and on
  every five-minute janitor tick (the tick's pull is unconditional, so an
  upstream correction to a row that already exists lands within five minutes too;
  only the gateway's own interval, an hour at its floor, is slower and only
  matters if the janitor is off). The tick reads `GET /api/models/details` per
  served name, groups the three Fireworks names by their shared row, and fails the
  run naming the ids when the group is still bare after that pull, so a dropped
  row is a red reconciler within five minutes rather than a silent 128K / $0.
  And the row can now be asserted: an entry in
  `deploy-workbench/bifrost/model-metadata-overrides.json` with
  `is_custom: true` gives the datasheet-less model a real window, output cap and
  price, and the reconciler retires the entry once upstream carries the same
  values ([`bifrost-reconciler.md`](./bifrost-reconciler.md), "Committed model
  metadata"). Three aliases over one missing row still need one assertion on the
  row they inherit, which is the alias target and not the alias name.
- **Overrides used to patch cost only, and do not any more.** At `v2.4.0` the
  pricing override tables patched cost alone (`patchPricing`). At `v2.7.0` a
  datasheet entry override is an RFC 7386 merge over the whole synced row
  (`framework/modelcatalog/datasheet/entryoverrides.go`), so `context_length`,
  `max_input_tokens`, `max_output_tokens` and the cost fields are all assertable,
  and `is_custom` synthesizes a row the datasheet does not carry. What is still
  missing is a *config.json-only* way to do it: the block exists
  (`datasheet_overrides`), and this deployment deliberately does not use it (the
  gateway file is 3,689 bytes against a 4,096-byte tier, and a file entry cannot
  express "retire this once upstream agrees"). That is why the metadata lives in
  its own file and its own SSM parameter, applied by the reconciler.
- **A tag bump was the fix, and the Fireworks adapter was not what moved.**
  `transports/v2.7.0` changes the Fireworks provider only by a `disable_store`
  flag and enrichment still uses `GetPricingEntryForModel`; what the jump to the
  2.6/2.7 line adds is the override mechanism above, which is why
  `deploy-workbench/bifrost-image.ts` now pins it. Upstream #8914 and #9201 (open,
  unmerged) are about the live-response path of OpenAI-compatible providers,
  which Fireworks does not use.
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
