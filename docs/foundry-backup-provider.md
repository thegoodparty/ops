# Microsoft Foundry as a Bifrost backup provider

> This is the plan for adding Microsoft Azure AI Foundry to the Bifrost gateway
> as a **backup provider**, with no managed virtual key able to reach it. It
> records the decisions, the reasoning, what it costs and what it does not buy.
> Itself, it changes no infrastructure; the PRs that name a step do. Steps 1–4
> have shipped: the SSM tier, the scoped CI role, the project, and the account.
> Step 4's deployment was held back by quota, which was the one half of the step
> left open; the 2026-12-09 revision records why it can now be created, and the
> PR carrying that revision is the one that creates it.
>
> **Amended 2026-12-15:** the engineer reversed the central constraint and
> swapped the deployment. Every Lambda-managed key now carries an `azure` entry
> (with a $100/month per-provider cap) in `vk-mint-template.json` —
> `UNMANAGED_PROVIDERS` is empty — and the `gpt-6.2-sol` deployment was
> deprovisioned in favour of the specialised `Microsoft-Decision-1.1` model
> (version `1`, format `Microsoft`), deployed as `decision-1-1` because Azure
> rejects `Microsoft` as a reserved word in a resource name, served on
> `/v1/decisions` rather than chat. §5.5's `covers: null` illustration is now the
> deployed entry, and `openai.gpt-6.2-sol` is back in `FOUNDRY_PENDING`. Decision
> 1 below, §2, §5.2's headline, §11's budgeting paragraph and step 5's
> "unreachable" premise record the amendment; the step list and its acceptance
> criteria are not rewritten.
>
> **Amended 2026-12-16:** a second specialised decisions deployment joins
> `decision-1-1`: **GPT-6 Luna (`gpt-6-luna`, version `2026-09-22`, format
> `OpenAI`)**, the only model Microsoft's Decisions API supports, deployed as
> `gpt-6-luna`, listed on the gateway as `gpt-6-luna-decisions` (a name pi's
> catalogue knows only as a classifier, so pi registers it as a classifier), served
> on the same gateway `/v1/decisions` route → Azure's `/openai/v1/decisions`, and
> reachable by any managed key through the `azure` entry's `allowed_models`.
> Budget unchanged: `$100/month` per managed key. The
> 250,000 TPM `GlobalStandard` allocation for `gpt-6-luna` (per model and
> version, §3.2b/§5.4) is **confirmed in Foundry**; standard-tier deployments
> assume that allocation going forward, so both deployments are ungated and
> `createDeployments` creates every `FOUNDRY_DEPLOYMENTS` entry.

> Written 2026-11-30, revised 2026-12-02 (three further review points: the
> subscription boundary, the project name, and budgeting), and again 2026-12-04
> against what steps 1–4 actually did: the portal's immutable-subject trap, the
> `azure/login` ordering correction, the lockfile sizing, the deferral of the
> Policy assignments, the shared subscription the engineer chose, and the
> Foundry quota tier a shared subscription arrived with. Revised again on
> 2026-12-04 with the identity's role assignment: it is declared in Pulumi, and
> the deploy SP is given one ABAC-conditioned Azure grant rather than a
> role-assignment action in its AWS IAM policy — which the AWS policy validator
> rejects (§5.0). **Revised 2026-12-09:** the subscription auto-upgraded to
> Foundry's Tier 1 on 2026-12-07, after §3.2b was written, so the tier
> prerequisite is satisfied rather than outstanding; the section's support-case
> remedy is corrected to the automatic upgrade Microsoft documents, and the
> same PR lifts the deployment gate and sizes the deployment to the allocation.
> **Revised 2026-12-10:** Bifrost's runtime app registration moves out of the
> portal and into `deploy-azure/` (§7.1 item 14, step 4c) — the same argument
> that moved the account identity's role assignment off the runbook, and the
> self-reference rule that keeps the *deploy* app registration a human
> bootstrap is now written down rather than implied. Two costs come with it and
> are recorded rather than discovered: a second Pulumi provider
> (`@pulumi/azuread`, because app registrations are Graph objects and
> `azure-native` is the ARM API) and a Graph application permission on the
> deploy SP, which is a **new human bootstrap that blocks the merge**. The
> client secret stays a hand-minted value outside state, and §7.2, §7.3 and
> step 6 say what that means for rotation. **Revised again the same day, before
> the step applied:** the runtime grant is `Foundry User`, not
> `Cognitive Services OpenAI User`. §5.0 makes the account a
> `kind: "AIServices"` Foundry resource so that §5.2's Grok and DeepSeek rows
> can be deployed onto it, and the OpenAI-only role's data actions are all
> `Microsoft.CognitiveServices/accounts/OpenAI/...` — Microsoft's own Foundry
> Entra ID page says it "grants only access to OpenAI models". A grant chosen
> for the wider account would have made every non-OpenAI deployment unreachable
> the day it existed, and choosing the right one now costs nothing while a
> later correction costs a delete-and-recreate. The deploy SP's condition still
> admits **two** role definitions (Foundry Owner plus `Foundry User`), so the
> bootstrap costs one GUID substitution and no extra step — §7.1's widening had
> not been run when the role changed. The two real differences between the
> roles are recorded in §5.0, §7.1 item 14 and `runtime.ts` rather than glossed.
> **Revised 2026-12-10, after the step applied:** the first live call through
> the gateway showed that a Foundry deployment's wire name is not addressable
> on its own — `gpt-6.2-sol` does not resolve, and `azure/gpt-6.2-sol` does —
> because Bedrock serves `global.openai.gpt-6.2-sol` beside it. §5.2 records the
> collision and the prefix rule, [`runbooks.md`](./runbooks.md)'s smoke test
> sends the prefixed form, and the deployment itself is unchanged.
> **Revised the same day, by decision:** the `PrincipalId` re-run of the deploy
> SP's ABAC condition is deferred rather than done, so §5.0, §7.1 and §10 item 5a
> now record an accepted residual, with an Activity Log alert as its only
> compensating control. That alert is **declared**, not a paragraph about one:
> `deploy-azure/alerts.ts` creates the `ActivityLogAlert` and its action group,
> the deploy SP's `Monitoring Contributor` at `rg-foundry` is the grant that lets
> `main` apply it (§7.1's RBAC table), and [`runbooks.md`](./runbooks.md) carries
> the procedure — OTP verification **before** the first apply, then the
> real-trigger check that proves the `caller` filter matches an event.
> Repository facts were
> read at `main` (`67a85d4`) and upstream facts at the pinned tag,
> `maximhq/bifrost@transports/v2.4.0`
> ([`deploy-workbench/bifrost/gateway.Dockerfile:39`](../deploy-workbench/bifrost/gateway.Dockerfile)).
> Azure platform facts were read from Microsoft Learn on 2026-11-30, and the
> subscription-creation and quota facts on 2026-12-02, and are cited where they
> carry weight; anything that needs the Azure portal to settle is marked
> **portal** rather than asserted. The directory-plane facts in §7.1 — the ARM/Graph
> split, what `Application.ReadWrite.OwnedBy` can and cannot do, and the two role
> definition GUIDs — were read from Microsoft Learn and the pinned providers'
> own schema and source on 2026-12-10, and each carries its source.

## What this document decides

Four decisions of record, and they are not open for relitigation in review:

1. **No managed virtual key may reach Azure.** Access is granted only later, as
   a separate deliberate change, or by manually minting a key outside the
   Lambda's governance. The minting Lambda and its template never carry an Azure
   entry. This is the plan's central constraint. **Amended 2026-12-15:** the
   engineer made the separate deliberate change — `azure` is in
   `vk-mint-template.json` for every managed key, with a $100/month
   per-provider budget, and `UNMANAGED_PROVIDERS` is empty. The permit gate
   that made this constraint real (§2) is unchanged; what changed is the
   template's list.
2. **The Azure resources are defined as Pulumi infrastructure in `ops`**, in the
   `goodparty-workbench` spirit: encapsulated in one project, least privilege,
   applied only by CI. **Amended 2026-12-04: "policy-enforced" no longer holds
   as written.** The Policy assignments are deferred (§7.1 item 4, §3.2a), so the
   enforcement at step 4 is RBAC scope, `disableLocalAuth` and the network ACL —
   all of them resource properties — rather than a Policy layer. The engineer has
   approved the full IaC
   path ("let's do it the right way") and will arrange the identities and
   credentials; §7 says exactly what to create and where it lands.
3. **Global Standard, not Data Zone.** Prompts and responses may be processed in
   any Azure region where the model exists. Recorded in §4 with the consequence
   stated plainly and the compensating controls named.
4. **Azure-sold models only**, aiming at a comparable spread rather than a
   like-for-like identity, with partner/Marketplace models deferred rather than
   rejected. §5 is the mapping, and it is uncomfortable: four of the nine served
   classes have no Azure destination at all, and they include every Claude
   class.

A fifth is a prerequisite rather than a decision about Azure: **the boot config
moves off SSM's 4 KiB standard tier first** (§8). It is phase 0, and it is the
reason the byte-budget landmine in the earlier research stops being a decision.

## 1. Intent, and the constraint that shapes everything else

The gateway today serves two providers: Bedrock through the ECS task role and
Fireworks through a static key ([`deploy-workbench/bifrost/config.json`](../deploy-workbench/bifrost/config.json)).
A third is a fallback: when a provider is degraded, a rate limit is in the way,
or a model class disappears, there is somewhere else to point a request. Nobody
expects it to carry the fleet. It exists so that "the provider is down" stops
being "the fleet is down".

**The decisive property is that no managed virtual key can reach it.** Every
person's key is minted from one template by a Lambda and converged by a janitor
every five minutes
([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md),
[`bifrost-reconciler.md`](./bifrost-reconciler.md)). The template carries
`provider_configs` for `bedrock` and `fireworks` and nothing else
([`vk-mint-template.json`](../deploy-workbench/bifrost/vk-mint-template.json)).
A key reaches a provider **only** if that provider is in the key's own list, so
"no managed key has an Azure entry" is not a policy about intent — it is the
whole of the access control (§2).

**Amended 2026-12-15, extended 2026-12-16:** the template now carries an
`azure` entry as well — `allowed_models: ["Microsoft-Decision-1.1", "gpt-6-luna-decisions"]`,
`key_ids: ["*"]`, `budgets: [{ "max_limit": 100, "reset_duration": "1M" }]` — so
every managed key can reach Azure up to $100 per calendar month. The
enforcement trace in §2 is what still makes that safe: a key reaches the gateway's Azure provider only
because its own list names it, and any key minted before the template change
picks the entry up within one janitor tick.

That buys a specific and unusual thing: **the gateway can hold Azure
credentials and serve Azure models without granting anyone access to them.**
The blast radius of a mistake in the Azure account is therefore not "the fleet
gets routed somewhere new". It is "the fallback does not work when we reach for
it".

The two ways access can later be granted are the only two:

- **A separate deliberate change.** Add `azure` to the template. That is one
  reviewed JSON edit, and because the janitor's `provider_configs` is a
  replacement set sent in full on every tick
  ([`governance-desired-state.ts:1025-1028`](../deploy-workbench/bifrost/governance-desired-state.ts)),
  it takes effect within five minutes on every existing key, with no re-mint
  ([`vk-janitor-contract.ts:83`](../deploy-workbench/bifrost/vk-janitor-contract.ts)).
  Cheap to do deliberately, which is exactly why it has to be a separate
  decision.
- **A hand-minted key.** Create a key in the dashboard with an Azure
  `provider_configs` entry. It carries no Lambda marker, so the janitor will
  never touch it
  ([`vk-marker.ts`](../deploy-workbench/bifrost/vk-marker.ts)) — the marker is
  what keeps a hand-made key out of a job that deactivates things, and here that
  is a feature rather than a hazard. This is the mechanism the fallback actually
  uses: one key, held by whoever is on call, pointing at Azure and nothing else.

The second is what makes this plan shippable without ever touching the template.
It is also the reason §11 spends so long on rotation and cold starts: a
credential nobody exercises is a credential nobody notices is wrong.

**Amended 2026-12-15:** both mechanisms were used. The first (adding `azure` to
the template) was done by the engineer, with its own $100/month cap; the second
(hand-minted key) remains documented in the runbook.

## 2. Why configuring Azure is safe: the enforcement trace

This is the section a reviewer should test hardest, so it is a trace rather than
an argument. Every line was checked at the pinned tag, and the three files named
are vendored into the image at that tag, not into this repository.

**A permit is built from the key's own provider list, and from nothing else.**
`LocalGovernanceStore.permitForVirtualKey` appends one `ProviderPermit` per
`vk.ProviderConfigs` entry and stops
(`plugins/governance/store.go:1538-1547`). The deployment's providers are not an
input to it. There is one branch that widens the permit, and it is gated on the
key's own column:

```go
if vk.AllowAllProviders && gs.inMemoryStore != nil {
    providerPermits = AppendAllProviderPermits(providerPermits, gs.inMemoryStore.GetConfiguredProviderNames())
}
```

`plugins/governance/store.go:1549-1551`.

**That column is false, everywhere, and defaults false.** The model column is
`AllowAllProviders bool `gorm:"default:false" json:"allow_all_providers"`
(`framework/configstore/tables/virtualkey.go:281`). A grep of this repository
finds `allow_all_providers` exactly once, in prose
([`bifrost-reconciler.md:462`](./bifrost-reconciler.md)); no document, template,
override or code path sets it. It is also not in `RECONCILED_FIELDS`
([`governance-desired-state.ts:888-893`](../deploy-workbench/bifrost/governance-desired-state.ts)),
so the janitor never sends it and cannot set it by accident — which is the
desired direction, and also means a human who toggles it in the dashboard is not
corrected back. §11 carries that residual.

**The refusal is decisive and it is in the request path.** `allowsProvider`
returns `false` for a nil permit, walks the permit's `ProviderPermits`, and its
last line is the only widening:

```go
return p.AllowsAllProviders()
```

`framework/grant/permit.go:254-263`. It surfaces as a hard refusal in the
resolver, before any provider call:

```go
if !skipProviderCheck && ... && !access.IsProviderAllowed(string(provider)) {
    return &EvaluationResult{Decision: DecisionProviderBlocked, ...}
}
```

`plugins/governance/resolver.go:115-120`. `DecisionProviderBlocked` is not a
soft failure and is not retried against another provider.

**So: adding Azure to `config.json` alone grants no key access.** The gateway
serves the provider — the provider exists, its models are listed, a request that
names it and holds no permit is refused. There is no window, because there is no
step at which the provider becomes reachable by default.

**The same gate runs on every attempt, including a fallback attempt.** This
matters more than it first looks, because Bifrost has a fallback mechanism of
its own: the model-catalog resolver can *infer* a chain that promotes every
other provider serving a bare model (`core/bifrost.go:5799-5851`), and each
fallback attempt goes back through `tryRequest` → the plugin pre-hook pipeline
(`core/bifrost.go:6453-6494`). `GovernancePlugin.PreLLMHook` re-evaluates
`provider` and `model` from the attempt's own request
(`plugins/governance/main.go:1179-1290`), so a fallback to Azure is refused by
the same `IsProviderAllowed` gate as a primary call would be. **An inferred
chain is therefore not a way around a key's provider list** — which is the one
hole worth checking, since an operator never writes an inferred chain and so
never sees it in a config review. Verified by reading the path, not by
exercising it; step 5's negative test is the empirical confirmation.

**And it is a converged invariant, not a one-time mint property** — with one
exception that took a review round to find, and it is a real hole rather than a
wording problem. The janitor runs every five minutes
(`VK_JANITOR_INTERVAL_MINUTES = 5`,
[`vk-janitor-contract.ts:83`](../deploy-workbench/bifrost/vk-janitor-contract.ts)),
recomputes each managed key's complete desired governance from template plus
per-person override, and sends `provider_configs` in full **for every key whose
governance differs from it** — a key that already matches is not written. On Bifrost's wire that
field is a **replacement set** — a supplied entry is created or updated and an
entry the request omits is deleted
([`bifrost-reconciler.md`](./bifrost-reconciler.md), "A full copy of the
composition, never a patch"). So a key that acquired an Azure entry by a
dashboard edit, by a bad merge or by a stale mint body loses it within one tick.
"Every managed key lacks Azure" is a property that holds continuously, not a
property that held once at mint time.

**The exception is a per-person override, and `provider_configs` is a
replacement set in the other direction too.** `composeGovernanceDesiredState`
keeps the template's list only when the override leaves the field out or sets it
to `"inherit"`; when the override *names* a list, that list becomes the
composition wholesale
([`governance-desired-state.ts:823-841`](../deploy-workbench/bifrost/governance-desired-state.ts)).
Nothing in the validator rejects a provider name: `checkProviderConfig` checks
that `provider` is a non-empty string and moves on
([`:409-433`](../deploy-workbench/bifrost/governance-desired-state.ts)). So one
line in `governance-overrides.json` — `"provider_configs": [{ "provider":
"azure", … }]` — would not merely *survive* a tick. The janitor would send it
back in full on every tick, actively maintaining it.

That is one of the two ways the central constraint can be defeated by a reviewed
file; the other is the template itself. The template is the default
`provider_configs` of every managed key, and the override validator never reads
it — `governance-parameters.ts:151` validates the overrides text alone — so one
`azure` entry in `vk-mint-template.json` would be minted into every new key and
re-sent by the janitor on every tick, with no override anywhere. The template
path is closed by the parity test §2 proposes, which now asserts that no
provider the template names is in `UNMANAGED_PROVIDERS`; this override path is
not covered by that test — the template can omit Azure and the override can add
it. The plan therefore adds a **real guard that is not an enforcement layer**,
because the enforcement is still Bifrost's: **override validation refuses any
provider in `UNMANAGED_PROVIDERS`**, with a test, beside the existing
`checkProviderConfig` refusals. Without it the invariant is "no managed key has
Azure, unless somebody writes an override", which is not the invariant this plan
claims. It goes in step 5, not later, because until it exists a single override
line defeats the thing the whole document is about.

### The correction worth carrying

An earlier session suspected that keys inherit the deployment's providers. They
do not. The test whose name suggests it — "uses the deployment's provider keys"
([`vk-mint-template.test.ts:260-270`](../deploy-workbench/bifrost/vk-mint-template.test.ts)) —
is about `key_ids: ["*"]`, which is *which credential* a key may use, not *which
providers* a key may reach. The distinction matters here because it is the
difference between "Azure is safe to configure" and "Azure is reachable the
moment it exists". It is the former. Nothing else in this plan depends on that
test, so nothing else changes if the test is ever rewritten.

### The two tests that currently make this state inexpressible

The desired state is not merely unimplemented. It cannot be written down today,
because two tests assert parity in **both** directions:

- [`config.test.ts:616-620`](../deploy-workbench/bifrost/config.test.ts) — the
  set of providers in `config.json` must equal the keys of
  `SERVED_MODEL_CLASSES` (`:174-201`). A provider in the file that the model
  decision does not cover fails with "config.json declares a provider the model
  decision does not cover".
- [`vk-mint-template.test.ts:204-208`](../deploy-workbench/bifrost/vk-mint-template.test.ts) —
  the template's provider set must equal `config.json`'s, in both directions,
  because a provider missing from the template narrows a person's access and one
  the template has and the file does not is a key Bifrost cannot route.

Both were true for a world where every configured provider is also a managed
one. Azure breaks that equation on purpose, so the contract has to change rather
than be worked around. **The change is a statement about where the real control
lives, not a new enforcement layer** — Bifrost already refuses the request (§2).
The proposal:

```
managed template ⊆ config.json, managed template ∩ UNMANAGED_PROVIDERS = ∅,
and every configured-but-unmanaged provider is declared as such in one place,
with a comment saying why.
```

Concretely, in step 5:

- `config.test.ts`'s provider-set assertion becomes: every provider in
  `SERVED_MODEL_CLASSES` is in the file, and every provider in the file is
  either in `SERVED_MODEL_CLASSES` or in a new, explicit `UNMANAGED_PROVIDERS`
  list. The model-class assertion (`:596-613`) keeps comparing the *managed*
  providers to their agreed classes, and gains a parallel assertion for Azure so
  its deployment names cannot drift either.
- `vk-mint-template.test.ts:204-208` becomes three assertions: every provider
  the template names is in `config.json` (the direction that catches a typo or
  a removed provider); **no provider the template names is in
  `UNMANAGED_PROVIDERS`**; and every provider in `config.json` is either in the
  template or in `UNMANAGED_PROVIDERS`. The middle one is the one this plan
  needs, and the other two do not imply it: once step 5 puts `azure` in
  `config.json`, a template that added `azure` would pass both inclusion
  checks, and the override refusal would never see it, because
  `checkGovernanceOverrides` reads the overrides text alone
  (`governance-parameters.ts:151`). The template is the other source of
  `provider_configs` — both the mint path and the janitor's desired state
  compose from it — so that one line would give every managed key Azure and the
  janitor would re-send it on every tick, the same hole the override refusal
  closes. The failure message names the reason: "unmanaged by decision — a
  managed key must not reach this provider
  (docs/foundry-backup-provider.md)".
- `UNMANAGED_PROVIDERS` is a constant with one entry, `"azure"`, and a comment
  citing this document. It is not a general escape hatch: adding a second name
  is a diff a reviewer sees beside the template, which is where the decision
  belongs.

Plus the one guard that is not a parity test: **the override validator refuses
any provider in `UNMANAGED_PROVIDERS`.** `checkProviderConfig`
([`governance-desired-state.ts:409-433`](../deploy-workbench/bifrost/governance-desired-state.ts))
currently accepts any non-empty provider string, and `provider_configs` in an
override replaces the template's list wholesale (`:823-841`). So without this the
contract above holds for the template and leaks through the overrides document,
which is the argument §2 makes at length. The refusal is three lines and a test
beside the existing ones, and it is the only place this plan asks for a new
run-time check — because it is the only place the enforcement is *not* already
Bifrost's.

That is the whole contract change. It is smaller than the comment it needs.

## 3. The trust boundary in Azure

### 3.1 What is being encapsulated

One `Microsoft.CognitiveServices/accounts` resource (a Foundry resource), the
model deployments under it, and **the account identity's one role assignment**
at `rg-foundry` (§5.0). Nothing else *in the stack*: the resource group is the
human bootstrap identity's (§7.1 item 3), and the Policy assignments are
deferred (§7.1 item 4, §3.2a) — **corrected 2026-12-04** on both counts, because
the role assignment moved into the stack and the Policy assignments stayed out.
No networking, no storage, no Key Vault in step 4 — a key vault is a real option
for the client secret (§7.2) and is deliberately not part of the first apply.

### 3.2 Dedicated subscription or a resource group in an existing one

**Recommendation: a dedicated subscription under the existing billing account,
with one resource group.** This is the closest honest analogue to the workbench
account, and the workbench reasoning transfers nearly intact: the point of a
separate account there was that an identity mistake in the inner loop cannot
reach product data ([`workbench-account.md`](./workbench-account.md), "Why a
separate account"). Azure has no SCP, so the *enforcement* is different, but the
*shape* is the same and buys the same three things:

- **Quota is per subscription, per region.** Azure OpenAI quota is assigned to
  the *subscription*, per region, per model, per deployment type, in TPM
  ([Microsoft Learn, "Manage Azure OpenAI in Microsoft Foundry Models
  quota"](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/quota),
  read 2026-12-02). Sharing a subscription with anything else means a quota
  conversation is a conversation about someone else's capacity too, and a
  fallback provider is exactly the thing that gets the smallest quota nobody
  defends. A dedicated subscription makes the fallback's empty quota pool a
  fact about one subscription rather than a surprise inside another team's.
- **Blast radius is legible.** The deploy identity's RBAC is scoped to a
  subscription that holds nothing else, so "the deploy identity can delete
  everything in this subscription" is a sentence with no product in it.
- **Cost is separable without tags.** §11's cost blind spot is easier to close
  when the subscription *is* the fallback.

**What a resource group would and would not bound, because it is the obvious
cheaper answer.** A resource group is an authorization and visibility boundary:
RBAC assigned on the group applies to everything in it, and the group is a
complete inventory of what it holds — which is why item 3 of §7.1 creates one and
§3.3's RBAC rows are scoped to it. It is **not** a quota boundary. Quota is
assigned to the subscription, and no resource-group edge moves or partitions it,
so a resource group in a host subscription gives the deploy SP a legible blast
radius and gives cost views a filter while leaving the two things this section is
buying untouched: the fallback still competes for TPM with whatever else is in
that subscription, and the fallback's unspent allocation is still the first thing
offered up when the host workload asks for more. That is the whole argument for
the subscription, and it is why §7.1 keeps **item 1 (the subscription)** and
**item 13 (the quota request)** as separate items: the first decides who may
allocate capacity inside this boundary, the second asks for the capacity itself.

**Can Pulumi create the subscription?** Factually yes, and it still does not make
the subscription an IaC act this repo can own. `@pulumi/azure-native` exposes
`azure-native.subscription.Alias`, the `Microsoft.Subscription/aliases` resource,
with `aliasName`, `billingScope`, `displayName` and `workload`
([Pulumi Registry, `azure-native.subscription.Alias`](https://www.pulumi.com/registry/packages/azure-native/api-docs/subscription/alias/),
v3.32.0, read 2026-12-02). It is an ARM call authorised by a **billing-scope
role**, not by the subscription it creates: Microsoft documents it as needing an
owner, contributor or Azure subscription creator role on an invoice section, or
owner/contributor on a billing profile or billing account, and the new
subscription lands in the **root management group**, where
`azure-native.management.ManagementGroupSubscription` can associate it elsewhere
([Microsoft Learn, "Programmatically create Azure subscriptions for a Microsoft
Customer Agreement with the latest
APIs"](https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/programmatically-create-subscription-microsoft-customer-agreement),
read 2026-12-02).

**So the subscription is a precondition of the stack, not a resource in it**, and
three things make that true — any one of them is enough:

- The deploy SP is scoped to a resource group *inside* the subscription (§7.1's
  RBAC table). Before the subscription exists there is nothing to scope it to, so
  the identity that would run the stack cannot exist yet either.
- The role that may call the alias is a **billing** role. Granting it to the
  deploy SP would put subscription-creation authority into a pipeline that is
  meant to hold one resource family, which is the opposite of what §7.1's RBAC
  table is built for.
- The stack's AWS role, workflow and environment are created by PRs in this repo
  (§7.1), and every one of those has to be configured with a subscription id. A
  stack that creates its own subscription cannot supply the id its own
  configuration needs.

It therefore stays a **human act before step 3's first apply**: `az account alias
create` under a billing role, or the portal's subscription-creation form
(**portal**), recorded in the runbook with the alias name and the resulting
subscription id. Which of the two, and which agreement type the billing account
is (**portal** — MCA, EA and MPA each have their own role page), is the
engineer's to confirm; nothing in this plan depends on the answer beyond the id
landing in a repository variable (§7.1's workflow bullets). What *would* change
the answer is giving the pipeline a billing role and a separate tenant-scoped
stack to hold the alias — a grant wider than everything else this plan asks for,
and not proposed here.

The cost is real and is not hidden: a subscription is an ownership and billing
decision (who is the account owner, which billing account it rolls up to, which
support plan), and it is not something this repository's stack can create. It is
item 1 of the checklist in §7.1 and the first thing the engineer must settle.

### 3.2a What was actually chosen: `WorkBench`, a shared subscription

**Decision, 2026-12-04: the Foundry resources live in the existing `WorkBench`
subscription (`5a6b3a19-c607-4789-86ea-3c07d751956d`), under a dedicated
`rg-foundry` resource group.** That is §3.2's second option, taken knowingly
rather than by drift, and this section records what it costs so the trade is a
fact in the document rather than an argument in a review thread.

The three things a dedicated subscription buys (§3.2) are all traded away:

- **Quota isolation.** TPM now competes with whatever else is in that
  subscription. More sharply: the subscription arrived on Foundry's **Free Tier
  (Tier 0)** on 2026-12-04, which held **0 TPM for current models and could not
  request an increase** — a Free Tier subscription is not eligible. That is not
  a property of `rg-foundry` and no resource-group edge moves it. It is the
  strongest argument for the dedicated subscription in this document, and it was
  discovered at step 4 rather than at step 1. **The arrival state lasted three
  days:** the subscription auto-upgraded to Tier 1 on 2026-12-07, and holds
  250,000 TPM for `gpt-6.2-sol` on `GlobalStandard` (§3.2b). The argument is a
  claim about the reasoning — the pool is shared by construction, and a future
  workload in `WorkBench` draws on it — so it stays, dated rather than deleted,
  and the tier itself stops being the sharp edge of it.
- **Blast radius.** The deploy identity's RBAC is still scoped to one resource
  group, so "the deploy identity can delete everything in this subscription" is
  false — but "everything this subscription holds is somebody else's too" is now
  true, and it is why §7.1 item 4's Policy assignments are deferred rather than
  applied at subscription scope (below).
- **Cost separability.** Cost views still filter by resource group, and §7.1
  item 3's tags carry the rest. This is the cheapest of the three to give up.

The compensating control that remains is `Cognitive Services Contributor` on
`rg-foundry`, plus the one conditional Azure grant the account identity's own
role assignment needs (§5.0, §7.1): `Role Based Access Control Administrator` at
the same group, ABAC-conditioned to the Foundry Owner role definition and to
service-principal recipients. The deploy SP cannot create a resource group,
cannot write a policy assignment, cannot assign any role other than that one,
and cannot assign it to a user or a group. Against a *pipeline* mistake that is
a real boundary; against a *human* with `Owner` on the subscription it is not,
and §3.3 already says the answer there is audit rather than architecture.

### 3.2b The quota tier is a prerequisite, not a parameter

**Added 2026-12-04; corrected 2026-12-09 after the subscription moved.** §7.1
item 13 used to say quota is "the longest lead time". That understates it.
Foundry assigns every subscription to one of seven **quota tiers**, and the
assignment follows the subscription's offer, usage history and commercial
relationship (EA/MCA-E included) — not anything this repository controls. The
rule this section exists for is the one about the bottom tier: **Tier 0 holds 0
TPM for current models and is not eligible to request an increase**, so a
subscription on it cannot deploy a current model at all, in any region, on any
SKU. That is a fact about the tier and it is unchanged; whether it is a fact
about *this* subscription is the part that moved.

**That was the state on 2026-12-04, and it is history rather than the current
state.** The subscription arrived on Free Tier when it was created for step 4,
and it was **auto-upgraded to Tier 1 on 2026-12-07T06:19:12Z** — three days
later, without a support case, a ticket or anything this repository did. The
evidence is a control-plane read of the subscription, which is the only way to
see the tier at all (below).

**Global Standard deployments of the same model share one quota pool across all
regions in the subscription**, so "try another region" does not route around a
0-TPM allocation for this deployment type. That is still true, and it is what
makes the tier's move legible as one number rather than a per-region lottery:
Tier 1 allocates **250,000 TPM** to `gpt-6.2-sol` on `GlobalStandard`, in the
one pool every US region draws from.

**The remedy, and the correction to what this section first said.** This
section used to say: *"The remedy is a tier assignment, not a quota request. A
support case has to ask for the tier to be reviewed, naming the agreement
(`Azure Plan`/MCA), because the quota blade refuses a Tier 0 subscription before
a request can be made."* **Superseded 2026-12-09.** It was wrong in the way that
only measurement corrects: the subscription left Tier 0 with no support case
filed at all, so "has to" was describing a path nobody took. Microsoft's
[Foundry quotas and limits page](https://learn.microsoft.com/en-us/azure/foundry/openai/quotas-limits)
("Quota tiers", read 2026-12-09) describes what actually happened: automatic
tier upgrades depend primarily on **consumption trends** across Foundry Models
over time, and the system also considers the **Microsoft relationship** — EA and
MCA-E customers are assigned higher tiers — plus **payment history**. Upgrades
are automatic, and the documentation offers an *opt-out* rather than an opt-in:
`tierUpgradePolicy: NoAutoUpgrade`, PATCHed on the same `quotaTiers/default`
resource, for customers using quota to manage billing.

So the path is **auto-upgrade first, and a support case only as the fallback**
for a subscription stuck on Tier 0 where an upgrade is not arriving. The
support case still asks for the *tier* rather than a quota request, and still
names the agreement, because a Tier 0 subscription is ineligible for a quota
increase until the tier moves. What changed is that it is no longer the expected
route, and it is not what this subscription needed.

**How the tier is read, because there is no portal for it.** Microsoft's
documentation gives no portal path, and neither portal shows the tier name — the
Foundry quota blade shows the allocation for a model, which is not the tier.
The control plane is the only surface, and this is the call, verbatim:

```bash
az rest --method get \
  --url "https://management.azure.com/subscriptions/5a6b3a19-c607-4789-86ea-3c07d751956d/providers/Microsoft.CognitiveServices/quotaTiers?api-version=2025-10-01-preview" \
  --query 'value[0].properties'
```

which returns the tier name, its `assignmentDate` and its `tierUpgradePolicy`:

```json
{
  "assignmentDate": "2026-12-07T06:19:12.0092438Z",
  "currentTierName": "Tier 1",
  "tierUpgradePolicy": "OnceUpgradeIsAvailable"
}
```

`OnceUpgradeIsAvailable` is the default policy and means auto-upgrade is on;
`NoAutoUpgrade` is the opt-out the documentation describes.

Two consequences for the step sequence, which are now **historical**, and worth
keeping because they describe the failure mode a subscription *on* Tier 0 still
has in front of it:

- **Step 4 can create the account and cannot create the deployment** on a Tier 0
  subscription. The failure is `InsufficientQuota ... available capacity '0'`,
  and `capacity: 0` is rejected rather than accepted as a placeholder.
- **A quota request cannot be made from Tier 0 at all**, so on a Tier 0
  subscription the remedy is the tier and not the request. The tier moves by
  auto-upgrade, and a support case is what is left when it does not.

**What the tier implies for capacity, which is the operative number.** Tier 1
allocates **250,000 TPM** to `gpt-6.2-sol` on `GlobalStandard`. Step 4 asked for
**1,000 TPM** — one capacity unit, 0.4% of the allocation — sized to fail with
one error rather than two on a subscription whose pool nobody could read. The
same change that lifted the gate raised it to the full pool: capacity is in units
of 1,000 TPM, `GlobalStandard` bills per token consumed rather than per TPM
reserved, and the pool is per model and version, so taking all of Sol's starves
nothing else in §5.2. At the measured ~220 tokens/second peak, 250,000 TPM is
about 19x headroom. `deploy-azure/foundry.ts` carries the reasoning where the
number is read.

**Amended 2026-12-16: quota for the second decisions deployment is
confirmed.** `gpt-6-luna` is a different model and version (`2026-09-22`) from
`Microsoft-Decision-1.1`, so it draws on its own per-model, per-version
`GlobalStandard` pool (§3.2b's rule above: the pool is per model and version,
shared across regions). The engineer confirmed on 2026-12-16 that the
**250,000 TPM `GlobalStandard` allocation for `gpt-6-luna` is visible in
Foundry**, and that allocation is **assumed going forward for new models on
standard tier**; no per-deployment quota gate is needed. The constant
`DEPLOYMENT_CAPACITY_TPM_THOUSANDS = 250` is the same 250,000 TPM request this
stack asks for every deployment. There is deliberately no gate field on
`FoundryDeployment` and no per-deployment config key: `createDeployments`
creates every `FOUNDRY_DEPLOYMENTS` entry, and `foundryDeploymentNames()`
returns all of them (see §10 item 7).

**The alternative, and why it is second.** A resource group in an existing
subscription is one afternoon instead of one procurement cycle, and RBAC scopes
identically (a resource group is a valid assignment scope for everything used
here except subscription-scope Policy assignments, which stay at subscription
scope). What it loses: quota is shared, so a capacity conversation for the
fallback becomes a capacity conversation for the host workload; the subscription
owner is somebody else; and the deploy identity's "everything in this
subscription" sentence now has product in it. Choose it only if the subscription
cannot be arranged, and if so, record that the quota and blast-radius arguments
were consciously traded away.

### 3.3 What the boundary is made of

Ordered by how much each actually enforces, because the ones that read strongest
are not always the ones that bind:

| Control | Enforceable | What it actually does |
|---|---|---|
| **Azure Policy: allowed locations, effect Deny, explicit US list** | Yes, as a resource (`Microsoft.Authorization/policyAssignments`) | Blocks creating the account outside the list. Enforces *where the resource is*, not where inference runs |
| **Azure Policy: permitted deployment SKUs** | Yes | The layer that actually controls processing region, because the deployment SKU decides it (§4). Pin the set to the decided SKU rather than forbidding it |
| **RBAC: no `Microsoft.MarketplaceOrdering/*`, ever** | Yes — it is an absence, and absences are enforceable | The direct analogue of withholding `aws-marketplace` (§6). Stops any identity that can create deployments from signing a partner offer |
| **`disableLocalAuth: true` on the account** | Yes, if Entra auth is used | Kills the API-key path entirely. The credential becomes a token, and tokens appear in Entra sign-in logs |
| **`Cognitive Services Contributor` at the resource group, not `Contributor` at the subscription** | Yes | `Contributor` is the wrong answer here: it grants `*/write` on everything in scope and carries `Microsoft.Authorization/*/read` plus resource-group management. `Cognitive Services Contributor` is the narrow built-in for this resource family, and it does not include role-assignment writes — which is why the one role assignment the pipeline writes needs its own grant (§7.1) rather than riding on this one |
| **Network: IP allowlist on the NAT EIP** | Yes, with a caveat | `networkAcls.ipRules` with `defaultAction: Deny`. The EIP is the workbench NAT's ([`network.ts:196-211`](../deploy-workbench/network.ts)), and it changes if that NAT is ever recreated — so the rule is a pin that needs a re-pin step, not a constant (§11) |
| **Built-in "approved Registry Models" policy** | Yes, but **preview** | Would restrict the catalogue to an approved list. Pin the API version, expect churn, and do not make it load-bearing |
| **Portal-created resources** | No | Convention only. Pulumi never sees them, and `refresh` does not delete them. The only defence is that the deploy identity is the only writer and humans hold no standing write (§7.1) |

Two things this table makes obvious and worth saying out loud:

- **There is no Azure equivalent of the SCP.** An SCP binds every principal in an
  AWS account including administrators. A Policy assignment binds every principal
  in a subscription *and* an exclusion list can be edited by anyone holding
  `Resource Policy Contributor` — which is the identity that applies it. So the
  boundary against a determined administrator is audit and review, not
  architecture. That is not a reason not to build it; it is a reason not to
  describe it as stronger than it is.
- **The Bedrock pattern the engineer wants to mirror has no exact analogue.**
  Bedrock's boundary is account separation plus a per-model IAM policy, and both
  are enforced by AWS (the policy by denying `bedrock:InvokeModel` on any ARN
  the list does not build — [`bedrock-models.ts:151-179`](../utils/bedrock-models.ts)).
  On Azure the equivalent is a Policy layer *you* build and a data-plane RBAC
  assignment, and the model restriction is a property of what you deployed rather
  than of what you may invoke. Different mechanism, similar outcome, and the
  difference is exactly why §3.4 exists.

### 3.4 Why the account and its deployments live in one Pulumi project

The account and the deployments have a shared fate that reads wrong in two
stacks: a deployment is a child of the account, the account's
`disableLocalAuth` decides what credential the deployment accepts, and the
network ACL on the account is what makes the deployment reachable from one
place. Splitting them means the object that decides "who may call this" lands in
a different apply from the object that decides "where it is" — which is the class
of split that produced the `DEPLOY`-ordering paragraphs in
[`workbench-account.md`](./workbench-account.md).

So: one project, **`deploy-azure/`**, one stack, `organization/azure/main`, and
one component module that owns the account, its deployments and nothing else.
The model list is imported rather than declared (§5.5), for the same reason
`bedrockInvokeResources` imports from `utils/bedrock-models.ts`: one list that
both the resource and the gateway read cannot drift from itself. **Since step 4c
there is a second module beside it**, `runtime.ts`, for Bifrost's app
registration and its one grant — the same project and the same stack, but a
directory object reached through a different provider, which is why it is a
sibling component rather than a corner of `foundry.ts` (§7.1 item 14).

### 3.5 Why `deploy-azure/` and not `deploy-foundry/`

**Recommendation: name the tree, the workflow and the GitHub environment after
the cloud — `deploy-azure/`, `.github/workflows/deploy-azure.yml`,
`environment: azure-deploy` — not after the one service this plan buys.** §7.1
pins the Entra federated credential's subject to the environment name, so the
name chosen here is also a credential's subject: renaming the workflow later is
a credential change, not a rename, and it lands with a token-exchange failure
that reads like a trust bug (**§7.1's trap three** is the same shape, and
`deploy-workbench.yml`'s header records what a rename costs when the filename is
pinned in a role).

The argument is that the tree already is an Azure tenant presence, not a Foundry
project. It holds the Entra app registrations, the resource group, the Policy
assignments that bound the subscription (§3.3), one subscription id in the stack
configuration and one scoped AWS role — none of which is a property of Foundry.

- **Under `deploy-azure/`, a second Azure-sold service** (an Azure OpenAI
  endpoint, a Log Analytics workspace, a Key Vault) is another component module
  in the same project or a sibling project under the same tree, using the same
  deploy SP, the same environment and the same role. The credential, the
  subscription and the boundary are already there; the new service adds
  resources and, if it needs its own RBAC, a row in §7.1's table.
- **Under `deploy-foundry/`, the same second service** either lives in a project
  named for something it is not — after which "what is in `deploy-foundry/`" has
  no answer that survives a reading of the directory — or forces the rename,
  which rotates the environment name, the federated credential's subject, the
  AWS role's trust and the workflow filename, all in a change that creates no
  capability. The cheap path is the wrong one, and it is chosen by default if the
  name is `-foundry`.

The cost is naming precision today: the project does one service, and the name
says two. That is the trade this plan takes, because the alternative is a
credential rotation the first time the answer to "could we put something else on
Azure?" is yes. `organization/azure/main` follows for the same reason — Pulumi
state paths are keyed by project name (`ci-roles/policies.ts:609-648`), so the
stack name is as load-bearing as the workflow's.

## 4. Residency: Global Standard, decided

**The decision of record is Global Standard.** Under it, prompts and responses
may be processed in **any Azure region where the model is deployed**; the
resource's location bounds where data is stored at rest (in the designated
geography) and bounds nothing about processing
([Microsoft Learn, "Understanding deployment types"](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/deployment-types),
read 2026-11-30). That is the single sentence a reviewer needs, and it is the
sentence that makes "we pinned the resource to `westus3`" a weaker claim than it
sounds.

**Why the resource region still matters, and is still enforced.** Not because it
bounds processing — it does not — but because the resource has to be *somewhere*
and a wrong choice there is unrecoverable without a rebuild:

- `eastasia` is physically in **Hong Kong** (`Microsoft Learn`, "Azure regions
  list": East Asia → Hong Kong), and Hong Kong sits inside Microsoft's China
  scope for CSP. Azure OpenAI is not deployable in `eastasia` today — but
  "not deployable today" is not the control, because the account can be created
  anywhere and the *deployment* is what fails.
- `chinaeast`/`chinanorth` are a **separate sovereign cloud** (21Vianet), not
  reachable from a commercial subscription at all. This is the same argument the
  Bedrock plan makes (`aws-cn` is a separate partition,
  [`bifrost-gateway.md`](./bifrost-gateway.md), "Inference residency"), and it
  holds here for the same reason.

So the Policy assignment in §3.3 exists to keep the *resource* in an explicit US
list, and it is worth having precisely because it is the one region fact that is
cheap to enforce and expensive to get wrong. What it must not do is pretend to
control processing. A second, optional Policy pins the permitted deployment SKU
to the decided one — which *is* the processing control, and is the right place
for it when the decision changes.

### The precedent this mirrors, and the one place it does not transfer

Bedrock moved every entry to `global.` cross-region inference profiles on
2026-11-04, for cost, knowing that prompts and outputs may leave the United
States ([`bifrost-gateway.md`](./bifrost-gateway.md), "Inference residency";
[`bedrock-models.ts:161-168`](../utils/bedrock-models.ts) for the region
wildcard and why a region list is not a control there). Choosing Global Standard
is the same trade: cheaper, broader quota, newest models first, and a residency
guarantee given up deliberately.

**Where the analogy breaks, and it must not be smoothed over.** The Bedrock
decision is acceptable *because of where it runs*: the workbench account exists
so coding agents run somewhere other than the account holding product and voter
data, and coding traffic carries none of it — source code and tool output
([`bifrost-gateway.md`](./bifrost-gateway.md), "Why it is acceptable here
specifically"). **The gateway this plan adds a fallback to is, today, scoped to the same kind of
traffic** — and that is a fact about `main`, not a reassurance. Its published
purpose is coding harnesses ([`bifrost-gateway.md`](./bifrost-gateway.md),
Objective: "move coding harnesses off direct provider access"), and the
clients it lists are `gp-pi`, Claude Code, Codex CLI, OpenCode and Gemini CLI
(`:338-343`). Nothing in the tree routes the delegate worker or the Slack
Delegate swarm through it: `delegate/` reaches Bedrock directly, and
`agent-swarm/` holds its own Fireworks key
([`agent-swarm/README.md:538-565`](../agent-swarm/README.md)). So the
workbench's data-class argument currently transfers.

**What does not transfer is the guarantee that it stays that way.** The gateway
is one endpoint in one account, and nothing stops the next workstream from
pointing a delegate or a product-adjacent caller at it — at which point a
`global.` decision made for coding traffic would be silently covering a
different data class. `docs/delegate-harness-migration.md:1028-1037` already
records that the workbench residency reasoning does not transfer to the
delegate's account without being restated; the same discipline applies here in
the other direction.

So this plan records the region decision and **does not claim the data-class
argument on the gateway's behalf**. Two things follow, and both are cheap:

- §12's first open question is not "what data traverses the gateway today" —
  today's answer is "coding traffic", and it is verifiable — but **"what is
the rule for what may be pointed at it, and where is it written down"**. If the
  answer is "nothing is written down", the residency claim is a snapshot rather
  than a property, and Data Zone Standard is the way to make it one. §4's exit
  path is that option, and it is not one line (§4).
- The fallback runbook (§9 phase 4) carries one sentence: this provider was
  chosen under a coding-traffic residency decision, and pointing product or
  voter-adjacent traffic at the gateway invalidates it.

### The exit path, and why the choice is asymmetric

**The deployment SKU cannot be changed in place.** Moving to Data Zone Standard
means creating a new deployment and repointing `config.json`'s model list at its
new name; it is not an attribute update. Two consequences:

- The decision is cheap to reverse *in configuration* (one config line per
  model, one new deployment, one apply) and expensive to reverse *in billing and
  quota*: Data Zone Standard's default quota is lower than Global Standard's, and
  deployment types ship Global → Data Zone → geography-based, with
  geography-based types having no guaranteed availability date. A model that is
  GA on Global Standard may be unavailable, or preview-only, on Data Zone
  Standard for months. **Portal** to confirm per model.
- Because the SKU is immutable, the *safe* order is: create the Data Zone
  deployment alongside, verify it serves, then flip the config and delete the
  Global one. Doing it as a rename is an outage. That sequence belongs in the
  runbook, not in a future session's head.

Data Zone Standard (US) remains the recommendation **if** the data-class answer
in §12 makes residency load-bearing. The mechanism to get there is one
deployment and one config line; the thing that is not one line is the quota.

## 5. The model set: Azure-sold only

**Decision of record: Azure-sold models only. No partner or Marketplace models.
The intent is a comparable spread and range, not a like-for-like identity, and
partner models are deferred to a later date — deferred, not rejected.** §6 is
what "later" costs, in full.

### 5.0 The resource type, which decides what is deployable at all

**Added 2026-12-04, after step 4 applied and the account came up as classic
Azure OpenAI.**

`deploy-azure/foundry.ts` created the account with `kind: "OpenAI"`, which is
classic Azure OpenAI, and an `OpenAI` account **deploys only the Azure OpenAI
family**. Every non-OpenAI row in §5.2's mapping — Grok, Llama, DeepSeek,
Mistral, Qwen — is undeployable on it regardless of what the catalogue lists or
which region the resource is in. The catalogue shows them; the resource type
refuses them. The portal surfaces the same thing as a banner offering to
"upgrade your resource type to Foundry".

**Decision of record: the account is a Foundry resource, `kind: "AIServices"`.**
Three properties change together, and all three are Pulumi-declared rather than
clicked in the portal:

| Property | Value | Why |
| --- | --- | --- |
| `kind` | `AIServices` | A Foundry resource. `OpenAI` is the restriction above |
| `identity` | `SystemAssigned` | A managed identity on the resource is the upgrade's documented prerequisite, and it is the principal every Foundry role is assigned to |
| `properties.allowProjectManagement` | `true` | Without it the account cannot hold a project, which is the state "upgrade to Foundry" means to leave |

**In place, not a replacement.** No input on `azure-native:cognitiveservices:Account`
is replace-on-change, so the account keeps its resource id, endpoint, custom
domain, tags, network ACL and any existing deployments. Microsoft's upgrade page
lists the preserved state explicitly, and the rollback path stays open: deleting
projects and non-OpenAI deployments returns the resource to Azure OpenAI.

**Why Pulumi does the flip and not the portal banner.** The banner is the same
`kind` change, made outside this repository. If it is clicked:

- Pulumi's next `deploy-azure` apply sees `kind: "OpenAI"` in the program and
  `AIServices` in Azure, and resolves that in favour of the program — the
  upgrade is undone silently, and the apply reports success;
- the portal's flow also creates a *default project* as an ARM child resource
  this program does not declare, so the next apply has state it did not author.

The banner is a symptom to read, not a button to press.

**The identity's role assignment is the pipeline's — corrected 2026-12-04, and
it was a human act for one commit.** The earlier version of this section said
the grant had to stay manual because the deploy principal holds `Cognitive
Services Contributor`, which cannot write a role assignment. That is still true
of that role. What makes the assignment the pipeline's is a **separate Azure
grant to the deploy service principal**, made once by a human and recorded in
§7.1: `Role Based Access Control Administrator` at `rg-foundry`, with an ABAC
condition limiting it to the Foundry Owner role definition *and to
service-principal recipients*. With that in place
`deploy-azure/foundry.ts` declares the assignment against
`account.identity.principalId`, and Pulumi keeps it.

**The AWS role is not the grant, and cannot be.** `github-actions-azure-deploy`
is an AWS IAM role: its policy is attached with `aws.iam.RolePolicy`, and AWS
IAM only ever grants AWS API calls. Azure decides what `azure/login`'s Entra
token may do from role assignments on the service principal, and nothing in
this repository creates those. An Azure action string placed in that IAM policy
would grant nothing in Azure *and* would be rejected by IAM, which requires
`service:action` actions and ARN resources:

```
$ aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY \
    --policy-document file://azure-deploy-policy.json
ERROR INVALID_ACTION     The action Microsoft.Authorization/roleAssignments/write does not exist.
ERROR INVALID_ACTION     The action Microsoft.Authorization/roleAssignments/delete does not exist.
ERROR MISSING_ARN_FIELD  Resource ARNs must include at least 6 fields ...
```

Run 2026-12-04 against the `githubActionsAzureDeploy` document as it stood in
`efe9ab0`, which carried exactly that statement. `ci-roles-azure.test.ts` now
asserts the shape (`service:action` actions, ARN-or-`*` resources) so the same
mistake fails the suite instead of the ci-roles apply.

The argument for manual was reproducibility, and it cuts the other way: a
runbook step is one a rebuild does not reproduce and Azure drift does not
correct, and the identity that manages Foundry projects is the account's own,
which makes the assignment a property of the account rather than a
deploy-time decision.

**The residual, stated rather than implied: an identity that can write a role
assignment can assign a wider role than the one intended, and can assign one
to itself.** That is what `roleAssignments/write` means. It is accepted
deliberately, and it is bounded — by the bootstrap grant in §7.1, whose ABAC
condition constrains *both* the role definition and the principal type, and by
the scope:

- **the ABAC condition's first clause** restricts the deploy SP to writing and
  deleting assignments of *this one role definition*, so `Owner`, `Contributor`,
  `User Access Administrator` and anything policy-shaped are refused at the
  Azure API rather than caught at review;
- **the condition's second clause** restricts the recipient to
  `ServicePrincipal`, so the SP cannot grant Foundry Owner to a human user or a
  group;
- **the scope** is one resource group, so nothing outside `rg-foundry` is
  reachable, and `policyAssignments` is a different action on a different role,
  so the Policy assignments in §7.1 item 4 stay a human act and stay deferred;
- **the assignment itself** is one reviewed resource in a Pulumi diff rather
  than an unbounded capability.

**What the condition does not pin, and the decision not to pin it — taken
2026-12-10.** It constrains the principal *type*, not the principal *id*. The
deploy SP can therefore grant `Foundry Owner` or `Foundry User` at `rg-foundry`
to **any service principal in the tenant**, not just the two this stack creates
— including another app registration, or the deploy SP's own. A `PrincipalId`
clause would close that, and it cannot be used for the initial bootstrap: the
account identity does not exist until the first apply creates the account, so a
condition naming its object id could never be created at all.

**The re-run that would have closed it afterwards is deliberately deferred, not
pending.** The widening was taken — both role definitions, `ServicePrincipal`
recipients, as §7.1 records — and the `PrincipalId` pinning is **not** going to
happen now. That is the decision of record, and it is written as an accepted
residual rather than an open item because the difference matters: an open item
reads as a control that will arrive, and this one will not.

**What compensates for it is a declared resource, not a paragraph.**
`deploy-azure/alerts.ts` creates an `azure-native:monitor`
`ActivityLogAlert` at `rg-foundry` whose condition is category
`Administrative`, operationName `Microsoft.Authorization/roleAssignments/write`,
status `Succeeded`, and caller = **the deploy service principal's object id** —
plus the action group whose one email receiver is
`aws-workbench@goodparty.org`.

**The action group is created in `global`, not in the stack's `westus3` —
corrected 2026-12-11.** An action group can be processed regionally, but only in
the regions Microsoft lists for it (East US, West US, East US 2, West US 2,
South Central US, North Central US, Sweden Central, Germany West Central, India
Central, India South; ["Global and regional action group
processing"](https://learn.microsoft.com/en-us/azure/azure-monitor/alerts/action-groups),
read 2026-12-11). `westus3` is not on that list, and an ARM rejection there is
`LocationNotAvailableForResourceType` **mid-apply** — after the Foundry account
is registered, and before the alert, which depends on the action group's id. The
result would be a red `main` on every merge *and* no compensating control, which
is the one outcome this section exists to prevent. `global` does not depend on
the list at all: the action group service picks the storage regions, persists in
at least two, and processes anywhere. Nothing in §4 makes a claim about where
alert metadata is stored — §4 is about prompt processing.

**It detects; it does not prevent, and it is not equivalent to the pin.** The
assignment is written before Activity Log has an event to match, so what the
alert buys is that the write this stack should never make reaches a mailbox
without anybody watching a dashboard. The pinned condition refuses the write.
Night and day, and no sentence here or in the runbook may say the alert closes
the residual: it makes the residual observable, and it makes the one write
visible in a reviewed diff if somebody deletes the rule. That is why §10 item 5a
keeps the row as the decision of record rather than deleting it: the re-run is
still what would *close* the residual, it is deferred rather than done, and
deleting the row would erase the thing a later reader needs to find.

**And it is the only compensating control, which is the number to hold onto.**
Nothing else in this deployment watches `roleAssignments/write`: the ABAC
condition bounds *which* role and *what type of recipient*, the scope bounds
*where*, and neither of them says anything about a write that stayed inside
those bounds and should not have happened. Combined with the admin-consented
Graph permission `Application.ReadWrite.OwnedBy` (§7.1), which can create an
app registration and its service principal without either appearing in Pulumi
state, an apply that has gone wrong could mint a principal, grant it Foundry
Owner, and leave both behind after the originating commit is reverted. Reverting
a commit reverts a diff; it does not revert a directory object. The alert is
what turns that into a mail.

**Two things the alert needs from a human before it is worth anything**, both in
the runbook and neither of them a Pulumi change: the receiver has to be
**OTP-verified before the first apply** (Microsoft's action group docs: verified
by one-time passcode within 30 minutes of the group being saved, persisting
across action groups in the tenant, and "an unverified receiver can't receive
alert or test notifications"), and the `caller` filter has to be **proven with a
real write**, not by reading the resource, because a filter on the app
registration's client id instead of its service principal's object id is created
successfully, reads as correctly configured, and never matches. Both orderings
are in [`runbooks.md`](./runbooks.md), "A role assignment was written by the
deploy service principal".

**A real write means a write that succeeded, so the test principal needs the
conditioned role for the length of the test — corrected in review, 2026-12-11.**
The alert matches `status` `Succeeded` and nothing else (§7.1's
`ROLE_ASSIGNMENT_WRITE_STATUS`), and a principal with no role at `rg-foundry`
gets `AuthorizationFailed` on `roleAssignments/write`: no `Succeeded` event is
recorded, no mail arrives, and the silence is indistinguishable from a filter
that never matched. So the runbook's test grants its throwaway writer
`Role Based Access Control Administrator` at `rg-foundry` with **the same ABAC
condition §7.1 gives the deploy SP** — two role definitions, `ServicePrincipal`
recipients — and removes that grant in its cleanup step along with both
throwaway principals. The grant is temporary and holds at the resource group,
which is the same authority §7.1's own bootstrap gives the deploy SP; it is not
a new standing grant and nothing in this plan's RBAC table changes.

The residual is broader than the role set suggests, and the second half of it is
what a reader should take away. Held together with the admin-consented
`Application.ReadWrite.OwnedBy` on the same identity, anything running as the
deploy SP can:

1. **create an app registration and its service principal** — neither is a
   Pulumi resource, so nothing in this stack's state records them and nothing
   here reaps them;
2. **grant that principal `Foundry Owner`** at `rg-foundry`, because the role is
   pinned and the recipient type is pinned but the recipient is not;
3. **leave both in place when the commit that created them is reverted.** A
   `git revert` that removes a `deploy-azure/` change removes the declared
   resources; it cannot remove a directory object or a role assignment the
   pipeline made outside state, and the condition does not stop the assignment
   from being re-made by hand or by a later run.

So the exposure is not "one role, mis-assigned". It is **a path to a durable
principal with owner-level data-plane access on the account**, reachable by
whoever holds the deploy identity, and the Azure resources involved outlive the
repository change that produced them. It does not reach outside `rg-foundry`;
the role set and the scope do hold. That bound is real, and it is the whole of
what the condition buys.

**The compensating control is an Activity Log alert on
`roleAssignments/write` at `rg-foundry`, and it is the only one.** The decision
relies on that alert existing. **It is declared in this repository as of
2026-12-11** — `deploy-azure/alerts.ts` creates the `ActivityLogAlert` and its
action group, `index.ts` wires them, and `alerts.test.ts` pins the four
conditions and the caller guard. That is a change from the state this paragraph
described when the decision was recorded, and it was a separate change on
purpose: the deferral was decided first and the resource landed after it.

**Declared is not verified, and the gap that remains is smaller and specific.**
No `pulumi preview` or apply of the stack has been run, so whether
`main` accepts the template is unobserved; the receiver's one-time passcode has
not been completed, so mail is not yet proven to arrive; and the `caller` filter
has not been matched against a real event — which is the only thing that proves
it is not filtered on the client id by mistake. The first two are prerequisites
the runbook puts before the first apply and after it, and the third is its
real-trigger check. The mechanism's own limit is worth
saying in the same breath: it notices a write *after* it happens and prevents
nothing, so it converts a silent escalation into a noisy one — which is the
honest description of the trade.

**Step 4c widened the condition by one role definition, and the residual with
it — added 2026-12-10.** The runtime identity's `Foundry User` grant is declared
by the same pipeline, so the deploy SP's condition admits both role definitions,
`c883944f-8b7b-4483-af10-35834be79c4a` (Foundry Owner) and
`53ca6127-db72-4b80-b1b0-d745d6d5456d` (Foundry User). The residual described
above is therefore two roles rather than one, at this one resource group, to any
service principal in the tenant. The set's size is unchanged by the choice,
which is why swapping the second GUID was a substitution rather than a new
bootstrap — and it is the reason the second role adds no new kind of exposure:
a `Foundry User` recipient gets the account's whole data plane, which
`Foundry Owner` already carries.

**As of 2026-12-10 that re-run is deferred (§10 item 5a), so the two-role
residual is the live state and the alert above is what watches it.**
**And the runtime grant is `Foundry User`, which is the consequence of this
section's `kind` decision rather than a separate one — decided 2026-12-10.**
The account is a Foundry resource so that §5.2's Grok and DeepSeek rows are
deployable onto it, and `Cognitive Services OpenAI User`'s data actions are all
`Microsoft.CognitiveServices/accounts/OpenAI/...`: it reaches the **OpenAI
surface only**, which Microsoft's Foundry Entra ID page states in as many words
("Cognitive Services OpenAI User grants only access to OpenAI models"). A
runtime identity holding it would make every non-OpenAI deployment unreachable,
and the grant is the thing that would have to change later on a live path.
`Foundry User` (`53ca6127-db72-4b80-b1b0-d745d6d5456d`) carries
`dataActions: ["Microsoft.CognitiveServices/*"]` with no `notDataActions`, so it
is a strict superset on the data plane: one grant for every model family the
account serves, present and future.

Two differences are real rather than a relabelling, and they are recorded here
because a reviewer will find them:

- **it adds `Microsoft.CognitiveServices/accounts/listkeys/action`**, which the
  OpenAI-only role does not carry. This is **latent, not live**: the account has
  `disableLocalAuth: true` (§2), so a key does not authenticate and the action
  buys nothing today. **If local auth is ever turned back on, this grant becomes
  key access** — that is the pair to read together, and it is a reason the flag
  is not a setting to flip casually;
- **it omits the OpenAI-only role's `notDataActions`**, so it permits
  `Microsoft.CognitiveServices/accounts/OpenAI/stored-completions/read`, which
  that role explicitly denies. This is the one action where "superset" is a
  genuinely new capability rather than a wider label.

Neither is a control-plane escalation: `Foundry User`'s
`Microsoft.CognitiveServices` actions are all `/read`, and it cannot assign a
role. **Granting both roles would add nothing** — ARM unions assignments and the
union is `Microsoft.CognitiveServices/*` either way — so there is one grant and
it is this one.

What is *not* true is that the grant lets the SP assign an arbitrary role to an
arbitrary principal at `rg-foundry`: the role is pinned, and the recipient type
is pinned. What is true is that the recipient *id* is not, and the decision is
that it stays that way — the paragraph above is the residual that leaves, stated
as accepted rather than as a control still to come.

What remains is that the pipeline may delete this one assignment and recreate
it, which is what keeping a declared resource means. Narrowing it further would
take a custom role, and nothing here needs one.

**What Foundry Owner itself carries, since the roles it may assign are part of
the bound rather than outside it.** Microsoft's built-in-role page for
`c883944f-8b7b-4483-af10-35834be79c4a` (read 2026-12-04) lists
`Microsoft.Authorization/roleAssignments/write` and `/delete` among its actions,
with a condition — the definition ships its own ABAC clause — limiting them to
four role definitions: Foundry User, Container Registry Contributor and Data
Access Configuration Administrator, Container Registry Repository Writer, and
Log Analytics Reader. So **the account's identity can itself grant those four at
`rg-foundry`, and nothing else**; it cannot grant Owner, Contributor, or a role
outside that list. That is a property of the role Microsoft publishes, not
something this stack chose, and it is recorded here so the answer does not have
to be re-derived from the role page in a later review. It is also the reason
"the pipeline identity could escalate arbitrarily" is the wrong frame: the
ceiling on what the *identity* can do is a conditioned write, and the ceiling on
what the *deploy SP* can do is the conditioned write in §7.1.

**What this does not change.** §4's residency decision (`GlobalStandard`, with
processing in any Azure region where the model exists) is unaffected by the
resource type. So is §6's Marketplace stance: §5.0 makes *Azure-sold*
non-OpenAI models deployable, and leaves partner models exactly where they were.

### 5.1 What the fleet actually serves

Nine classes, from `config.json` and `utils/bedrock-models.ts` (which is the
Bedrock allowlist and the same list the IAM policy is built from):

| Served class | Provider | What the repo says it is for |
|---|---|---|
| `global.anthropic.claude-sonnet-5-5` | Bedrock | The delegate reviewer's subagent model ([`delegate-harness-migration.md:385,410,422`](./delegate-harness-migration.md)) |
| `global.anthropic.claude-opus-5-5` | Bedrock | The same reviewer's orchestrator model (`:385`) |
| `global.anthropic.claude-haiku-5-5` | Bedrock | The cheap Claude class; no repo-level statement of which workload selects it |
| `global.openai.gpt-6.2-sol` | Bedrock | Frontier general/coding, newest in the Sol line ([`bedrock-models.ts:114-124`](../utils/bedrock-models.ts)) |
| `global.openai.gpt-6.1-terra` | Bedrock | The Terra sibling the Sol entry replaced; still served |
| `global.xai.grok-4.7` | Bedrock | Specialist/alternate frontier; "not sold through Marketplace, IAM only" ([`bedrock-models.ts:137-142`](../utils/bedrock-models.ts)) |
| `global.moonshotai.kimi-k3.1` | Bedrock | Open-weight long-context reasoning, 1M context (`:101-113`) |
| `global.zai.glm-5.3` | Bedrock | **Retired 2026-12-01**, replaced by `amazon.ergo-1.0`. The list is §5.1's snapshot; the served set today is `utils/bedrock-models.ts` |
| `global.amazon.ergo-1.0` | Bedrock | Amazon's own open-weight coding model, swapped in for GLM 5.3 on 2026-12-01. No Azure-sold destination (§5.2) |
| `accounts/fireworks/routers/deepseek-v4p1-flash-1017-us` | Fireworks | **The fleet default.** `worker-default` and `coordinator-default` are aliases of it ([`config.json`](../deploy-workbench/bifrost/config.json), `config.test.ts:1005-1018`) |

### 5.2 The mapping

Candidates were read from Microsoft's "Foundry Models sold by Azure" catalogue
and its per-deployment-type region availability tables on 2026-11-30. The
version column is the catalogue's, not an inference.

| Class | Azure-sold candidate (version) | Verdict | Why |
|---|---|---|---|
| Sonnet 5.5 | — | **gap** | Anthropic is a *partner* in Foundry, billed through Azure Marketplace, and therefore not "sold by Azure". §6 |
| Opus 5.5 | — | **gap** | Same |
| Haiku 5.5 | — | **gap** | Same |
| gpt-6.2-sol | `gpt-6.2-sol` (2026-11-17) | **covered** | Present in the Global Standard US tables, but **absent in `eastus2`** — a region-footprint narrowing, not a capability one. **Pending again 2026-12-15:** its Azure deployment was deprovisioned to host Microsoft-Decision-1.1; the class moved back to `FOUNDRY_PENDING` |
| gpt-6.1-terra | `gpt-6.1-terra` (2026-10-26) | **covered** | Same footprint as Sol, including the `eastus2` gap |
| grok-4.7 | `grok-4.7` (version `1`) | **covered** | Listed under "SpaceXAI models sold by Azure" with tool calling and a 500K combined context. Note the contrast with Bedrock's note that Grok is not a Marketplace model: on Azure it is sold by Azure, so no partner terms apply |
| kimi-k3.1 | `Kimi-K3.1-Pro` | **narrowed** | A named *Pro* SKU is a different release from the base `k3.1` the Bedrock profile names, so behaviour and cadence differ even where capability is comparable (1M input, 262K output, tool calling). It does not appear in the region-availability tables read, so its deployment type and regions are **portal** |
| deepseek-v4p1-flash | `DeepSeek-V4.1-Flash` | **unverified** | Listed on the sold-by-Azure page as **Preview**, and *absent* from the region-availability tables, which carry V3.2 / V4-Flash / V4-Flash-0731 / V4-Pro instead. Preview status is itself a narrowing: no SLA, and a retirement date we do not control. **Portal** to confirm it can be deployed at all, in which region, and on which SKU |
| amazon.ergo-1.0 | — | **gap** | A first-party Amazon model; the Foundry catalogue sells no Amazon models. Added 2026-12-04: Ergo replaced GLM 5.3 on the Bedrock allowlist on 2026-12-01, and the first review of step 4 found the list still naming the retired class |
| glm-5.3 | — | **gap** | Retired on the Bedrock side, so no longer a served class at all. There is no Z.ai/GLM collection on the sold-by-Azure catalogue either; that remains §6's decision for a partner model nobody serves |
| Microsoft-Decision-1.1 | `Microsoft-Decision-1.1` (version `1`) | **specialised** | Not one of the nine chat classes: a decision model on the System One shape, served on `/v1/decisions` → Azure `/providers/microsoft/v1/systemone`. GA, sold by Azure, 32K input, text and image, billed per input token. **Deployed 2026-12-15** as `decision-1-1` (Azure rejects `Microsoft` as a reserved word in a deployment name) in place of `gpt-6.2-sol`; `covers: null` in `FOUNDRY_DEPLOYMENTS` (§5.5) |
| gpt-6-luna (Decisions) | `gpt-6-luna` (version `2026-09-22`, format `OpenAI`) | **specialised** | Not one of the nine chat classes: the only model Microsoft's Decisions API supports (`learn.microsoft.com/azure/foundry/openai/how-to/decisions`, read 2026-12-16), served by Bifrost on `/v1/decisions` → Azure's `/openai/v1/decisions` (OpenAI's decisions wire shape, `core/providers/azure/azure.go:785-845` at the pinned tag). GA (2026-09-22), sold by Azure, 1,050,000 context (`922,000` input + `128,000` output), text and image; the deployment name is the model name (`gpt-6-luna`), and the request's `model` is the deployment name. Region availability: the Global Standard table lists `westus3` ✅ and `eastus`/`eastus2` ✅; the Decisions API page notes East US 2 is excluded from the *rollout of the API*, so `westus3` (the stack's region) is the deployment region in use. **Added to `FOUNDRY_DEPLOYMENTS` 2026-12-16** as `gpt-6-luna`, ungated; `covers: null`; its 250,000 TPM `GlobalStandard` quota allocation is **confirmed** (see §3.2b and §10 item 7) |

**Amended 2026-12-15: the deployment changed.** The headline below described the
original one-model fallback; the deployed models are now the two specialised
decision models above, `Microsoft-Decision-1.1` (deployed as `decision-1-1`) and
`gpt-6-luna` (deployed as `gpt-6-luna`, added 2026-12-16), and `gpt-6.2-sol` is
pending again. The mapping's verdicts for the nine chat classes are unchanged.

**Headline: 3 covered, 1 narrowed, 1 unverified, 4 gaps, of nine served
classes — five mapped deployments in total, which is the figure §8's byte
arithmetic uses.** (Still nine after 2026-12-01: `amazon.ergo-1.0` replaced
`glm-5.3` on the Bedrock allowlist and is a gap for the same reason, so the
tables carry ten rows — one of them retired — and the served set is nine.)
 The gaps are not evenly distributed: they are all three Anthropic
classes, and Anthropic is what the delegate reviewer runs. The
unverified one is the fleet's default model. So the honest one-line summary is
that **an Azure fallback built to this decision can substitute the OpenAI, xAI
and (probably) Moonshot classes, and cannot substitute any Claude class or,
until it is confirmed, the fleet's own default.**

**A deployment's wire name is not globally unique on this gateway, and the
prefix is the caller's job — established 2026-12-10, on the first deployment.**
[`utils/foundry-models.ts`](../utils/foundry-models.ts)'s `deployment` field is
the id `config.json` routes to, and the deployment that existed on 2026-12-10,
`gpt-6.2-sol`, sat beside a Bedrock class with a similar name: `config.json`
listed `gpt-6.2-sol` under `azure` and `global.openai.gpt-6.2-sol` under
`bedrock`. Those are different strings, so a request naming the bare deployment
is not a name the router can settle on a provider from, and the gateway refuses
it **after** governance has allowed it:

```
400 {"is_bifrost_error":false,"error":{"message":"could not auto resolve a
provider for the request, please specify a provider explicitly"},
"extra_fields":{"routing_info":{},"original_model_requested":"gpt-6.2-sol",
"resolved_model_used":"gpt-6.2-sol","request_type":"chat_completion"}}
```

The same key and body with `"model": "azure/gpt-6.2-sol"` succeeded against the
live gateway. A `provider/` prefix is Bifrost's documented disambiguation —
`/v1`'s `model` is `provider/model` — and it is what
[`runbooks.md`](./runbooks.md)'s Foundry smoke test now sends. **The prefixed
form is not a second deployment and the deployment does not change for it**:
the name stays the wire id that `foundryDeploymentNames()` gives the gateway
key, and prefixing happens on the caller's side of the wire.

What is **observed** is the pair above: unprefixed fails, prefixed succeeds, on
the live gateway, with the key's allowlist unchanged. What is **not** observed
is the catalogue state behind the refusal. A pinned-image boot on 2026-12-10 did
resolve the same bare name to `azure` once the key permitted that provider — it
reached the adapter and failed on the sentinel credential — so the bare name is
not categorically unresolvable; it depends on what the live model catalogue
lists at the time. That is precisely why the prefix is the rule and not a
workaround for one bad catalogue entry: it removes the question.

**This is a routing failure, and a `provider_blocked` is a governance one, which
makes them opposites that read alike.** `provider_blocked` means the virtual key
is not permitted to reach `azure` at all: the request never reaches routing and
the fix is the key's `provider_configs`. The auto-resolve error means the key
*is* permitted, governance allowed the request, and the router then found no
single provider for the name — nothing was called either time, which is why the
two are easy to conflate at 3am, but only one of them is about the credential.
[`runbooks.md`](./runbooks.md)'s failure table draws the same distinction, and
it draws it because this happened.

**The question is not specific to Sol.** Every row above whose Azure deployment
name equals or resembles a served Bedrock class lands in the same place:
`grok-4.7` is served as `global.xai.grok-4.7`, so a promotion of it should
expect its clients to name `azure/grok-4.7` rather than the bare deployment, and
its smoke test should be written with the prefix rather than discovered without
it. The check that settles a row is `config.json`: where a Foundry deployment
name and a Bedrock class both appear, the bare name is not addressable and the
prefix is required. **`gpt-6-luna` is not such a collision:** `config.json`'s
Azure key lists `gpt-6-luna-decisions` and the Bedrock key lists `global.*`
profiles (no `gpt-6-luna-decisions`), so the bare name has one provider, but the
smoke test still sends `azure/gpt-6-luna-decisions` by the same prefix
convention the others follow.

### 5.3 "Equivalent" means nearby capability, not the same weights

This is not a footnote. A deployment named `gpt-6.2-sol` on Azure, the Bedrock
`global.openai.gpt-6.2-sol` profile and any Fireworks-hosted sibling are three
different releases behind the same marketing name: different weights snapshots,
different serving stacks, different context ceilings, different tool-calling
quirks, and independent retirement dates. The repo already carries this lesson
for one model — the Fireworks `1017` dated router versus the undated `-us`
entry, where choosing the wrong id would have frozen the gateway on the
September release ([`config.test.ts:185-200`](../deploy-workbench/bifrost/config.test.ts)).

Generalised, and true for every row above: **a fallback that fires on a
capability boundary will change behaviour, and a fallback that fires on an
availability boundary will mostly not.** Prompt-level evals and the reviewer's
own eval corpus
([`delegate/review/eval/README.md`](../delegate/review/eval/README.md)) move with
the model, so a fallback exercised for the first time during an incident is a
fallback whose quality nobody has measured. §11 counts that as an accepted cost
or it is not honest.

### 5.4 What "gap" means operationally

A class with no Azure destination does not fall back. It fails, and the failover
degrades rather than substitutes:

- **Sonnet / Opus / Haiku**: nothing on *this* gateway. The delegate reviewer
  is the workload that runs them, and it does not go through Bifrost — it calls
  Bedrock directly with its own task role (`delegate/` carries no gateway base
  URL, and `docs/bifrost-gateway.md` lists only coding harnesses as clients).
  So the "gap" is a gap in the gateway's coverage, not an outage: a gateway
  incident that made somebody reach for Azure would not have carried reviewer
  traffic in the first place. This is a correction to an earlier draft, which
  claimed the reviewer would stop reviewing.
- **amazon.ergo-1.0**: a first-party Amazon model, so there is no Azure-sold
  destination for it. Nothing selects it as a default on the gateway side; it
  replaced GLM 5.3 as a Bedrock option.
- **DeepSeek V4.1 Flash**: this is the one that matters, because it *is* the
  fleet's default and it *does* run through the gateway
  (`worker-default`/`coordinator-default`). If Azure cannot serve it, the
  fallback misses the class the fleet uses most, and the rationale narrows to
  "the OpenAI and xAI classes have a backup".

  **Amendment, 2026-12-04: this is a *pending* class, not a gap.** §5.0's
  resource-type decision is what changes it. Microsoft lists
  `DeepSeek-V4.1-Flash` in the *Azure-sold* collection — so it bills to the
  subscription, which §6 permits — and the only thing that made it
  undeployable was `kind: "OpenAI"`. It is therefore a candidate like Grok and
  Llama rather than a structural gap, and its status becomes *pending a
  deployment* (`FOUNDRY_PENDING`) instead of *a declared gap* (`FOUNDRY_GAPS`).

  What has **not** been established: whether the fleet's exact version exists in
  the account's region, and at what quota for the classes beyond `gpt-6.2-sol`.
  Both are console facts (zero quota was confirmed as of 2026-12-04 and stopped
  being true on 2026-12-07, §3.2b), so the first follow-up after §5.0 applies is
  a catalogue sweep with the account at `AIServices` — the step that could not be
  done while the resource refused the family. **That sweep is no longer
  quota-blocked**, because quota was its stated blocker, and it still has not
  been run: nothing in this document or in `utils/foundry-models.ts` records a
  sweep result, and the entries here stay `FOUNDRY_PENDING` until one does.
  Until then `utils/foundry-models.ts` keeps it out of `FOUNDRY_DEPLOYMENTS`, for
  the original reason: a deployment that cannot be created is not a way to answer
  the question.
- **gpt-6-luna (Decisions, 2026-12-16):** in `FOUNDRY_DEPLOYMENTS` as a
  specialised, ungated entry (`covers: null`), deployed as `gpt-6-luna`, format
  `OpenAI`, version `2026-09-22`. It is **not** a pending chat class: it is the
  one model Microsoft's Decisions API supports and it is added for
  `/v1/decisions`. Its **250,000 TPM `GlobalStandard` allocation is confirmed**
  in Foundry (§3.2b), and standard-tier deployments assume that allocation
  going forward. Region: `westus3` (the stack's region) is listed for
  `gpt-6-luna` in the Global Standard availability table; the Decisions API
  documentation excludes East US 2 from the API rollout and does not mention
  `westus3` as excluded. The runbook's smoke call is written but not yet run;
  it will be run after the deploy that creates the deployment.

### 5.5 Where the list lives, and why it is a module

One reviewed module, `utils/foundry-models.ts`, mirroring
[`utils/bedrock-models.ts`](../utils/bedrock-models.ts): an exported array of
deployment descriptors, a function that returns the deployed names the gateway
config must carry, and nothing else.

Shape, not the file. Note the **two** lists: a gap has no deployment, so it
cannot be an entry in a list whose entries require one — a first draft of this
plan had a single array and a `gap` verdict in the type, which is unrepresentable
and would have forced the coverage test to either fail on the four known gaps or
silently drop the gap half of its job.

```ts
export type FoundryDeployment = {
  /** The Azure deployment name. This is the wire id in config.json, not the model id. */
  deployment: string;
  /** The catalogue model and its fixed version, for the human reading the list. */
  model: string;
  version: string;
  /** The served class this stands in for, or null for a specialised model. */
  covers: string | null;
  /** covered | narrowed | unverified, with the reason in a note. A gap is not here. */
  verdict: "covered" | "narrowed" | "unverified";
  note?: string;
};

/** Served classes with no Azure-sold destination. Declared, not omitted. */
export type FoundryGap = { covers: string; why: string };

/** Mapped, but the deployment is not built yet. Distinct from a gap. */
export type FoundryPending = { covers: string; deployment: string; because: string };

export const FOUNDRY_DEPLOYMENTS: FoundryDeployment[] = [ /* §5.2's non-gap rows */ ];
export const FOUNDRY_GAPS: FoundryGap[] = [ /* §5.2's four gap rows */ ];
export const FOUNDRY_PENDING: FoundryPending[] = [ /* rest of §5.2, until promoted */ ];
export const foundryDeploymentNames = (): string[] => …;
```

**`FOUNDRY_PENDING` exists because the plan's own rollout contradicts a two-state
test, and that took a review round to notice.** Step 4 ships one deployment
(`gpt-6.2-sol`) and the rest are promoted later one PR at a time, so at the end
of step 5 four mapped classes are in neither `FOUNDRY_DEPLOYMENTS` nor
`FOUNDRY_GAPS` — and a test
demanding exactly one of two would be red on the very commit that introduces it.
The fix is a third state rather than a looser assertion, because the alternative
is worse: putting those four in `FOUNDRY_GAPS` would be false and would corrupt
the runbook's list of classes that genuinely do not fail over. `FOUNDRY_PENDING`
is a class that *has* an Azure destination and does not have a deployment yet,
which is a different fact from either, and it is deleted entry by entry as each
promotion PR lands, before step 7 can close (§9). The test asserts all three
lists partition the served classes, so a stale pending entry is red.

Four consumers, and that is the point of a module rather than a JSON file:

1. `deploy-azure/` creates exactly `FOUNDRY_DEPLOYMENTS` — so a name in the
   list is a deployment that exists.
2. `config.json`'s Azure key carries exactly `foundryDeploymentNames()` —
   enforced by a test beside the existing class assertions.
3. `deploy-azure/foundry.test.ts`'s coverage assertion requires every *served*
   class to appear in **exactly one** of `FOUNDRY_DEPLOYMENTS[].covers`,
   `FOUNDRY_GAPS[].covers` and `FOUNDRY_PENDING[].covers`, and the union of the
   three to equal what `utils/bedrock-models.ts` and the gateway's
   `config.json` actually serve. Exactly one, in both directions: a class in two
   is a contradiction, a class in none is an unrecorded loss, and a class moving
   between lists must leave the old entry deleted in the same diff. That is what
   makes the §5.2 table unable to go stale without a red suite.
   **Corrected 2026-12-04**, twice: the file is not `config.test.ts`, and the
   coverage half compares against the served set rather than only checking for
   duplicates — which is how `amazon.ergo-1.0` was found missing.
   The `config.json` half (item 2 above) lands with step 5, not step 4.
4. The gap list is also the **fallback runbook's** source (§9 phase 4): it is
   the machine-readable answer to "which classes do not fail over", which is the
   question somebody asks at 3am.

`covers: null` is how a specialised model enters. **The illustration the
engineer asked for is the Microsoft-Decision family**, and it is a good one
because it shows that "one entry and one config line" is necessary but not
sufficient. Bifrost's Azure provider already routes decisions: a deployment that
serves decisions is handled on `/providers/microsoft/v1/systemone`, and an OpenAI
decisions deployment on `/openai/v1/decisions`
(`core/providers/azure/azure.go:781-845` at the pinned tag), with a `Decision`
request type of its own. So adding one is: one `FOUNDRY_DEPLOYMENTS` entry with
`covers: null`, one config line, and **a client that sends a decision request** —
which no harness here does today, so the entry is dead config until one exists.
That is the whole mechanism, and it is the reason the list is built for
`covers: null` from the start rather than retrofitted. **On 2026-12-15 this
became the deployed entry:** the `Microsoft-Decision-1.1` model replaced
`gpt-6.2-sol` as the one deployment, under the Azure resource name `decision-1-1`
(Azure rejects `Microsoft` as a reserved word), with `covers: null`, `verdict:
"specialised"` and `format: "Microsoft"` (Azure rejects a Decision deployment
statically declared as `OpenAI`). **On 2026-12-16 a second specialised entry
joined it:** `gpt-6-luna` (version `2026-09-22`, format `OpenAI`), deployed as
`gpt-6-luna`, with `covers: null`, `verdict: "specialised"`. It is the only
model Microsoft's Decisions API supports and Bifrost routes an OpenAI decisions
deployment to Azure's `/openai/v1/decisions` (same gateway `/v1/decisions`
route). The two deployments answer **different wire shapes**: `decision-1-1`
takes the System One shape (`/providers/microsoft/v1/systemone`) and
`gpt-6-luna` takes OpenAI's decisions shape (`/openai/v1/decisions`); the
gateway's `/v1/decisions` normalizes both. The
client-side caveat is now live rather than hypothetical: a request to either
deployment must use the decisions API (`/v1/decisions`), not chat completions.

## 6. Marketplace: the precedent we already have, and the difference that matters

**Engineer's ruling, 2026-12-04: Marketplace is technically available; what is
not acceptable is billing that falls outside the Azure subscription.** §5.0 is
therefore the enforcement point, not this section. Concretely:

- **Azure-sold models** bill to the subscription through Microsoft's own meters,
  and Azure Prepayment can pay for them. Deployable, and the only kind this plan
  deploys (see the table in §6.2).
- **Partner and community models, including all Claude classes**, bill through
  Azure Marketplace. Cost Management shows those meters *under the resource
  group* rather than on the Foundry resource, some appear under "Global
  resources", and **Azure Prepayment does not apply**. Whether they land on the
  same invoice or a separate one depends on the billing profile; either way they
  are not prepayment-eligible, which is the property the ruling turns on.

The enforcement is an **absence**: `github-actions-azure-deploy` never holds
`Microsoft.MarketplaceOrdering/*`, so no deploy in this plan can sign a partner
offer. That is stronger than a policy statement, because the identity that would
have to misbehave cannot perform the action at all. A future decision to use a
partner model therefore needs both a code change *and* a new RBAC grant, which
is exactly the pair of visible diffs it should need.


The engineer is right that this repository already does something like this for
Bedrock, and the resemblance is worth reading closely because it is a *control*
that should be reused almost verbatim — and then the resemblance stops.

### 6.1 The precedent, which is a control

[`deploy/components/identity-center/policies.ts:335-340`](../deploy/components/identity-center/policies.ts):

> Deliberately no `aws-marketplace` permissions anywhere in this set. Those are
> what Bedrock needs to auto-subscribe on first use, and withholding them is what
> stops an agent pulling in a model nobody chose. The cost is that somebody has to
> subscribe out of band, which is what step 11's script does with an admin role.

And the SCP's region exemption carries `aws-marketplace` for the same reason —
the subscribing script walks four regions, so without the exemption the guardrail
would break our own pipeline in three of them
([`deploy-org/policies.ts:63-80`](../deploy-org/policies.ts), with the incident
recorded in [`workbench-account.md:1054`](./workbench-account.md): that entry
"would have bitten").

The pattern, stated so it can be reused rather than re-derived: **withhold the
ordering right from everything automatic, and make ordering a deliberate human
act.** On Azure the equivalent action family is
`Microsoft.MarketplaceOrdering/agreements/offers/plans/sign/action` (with
`…/read` and the `Microsoft.Marketplace/…/agreements/read` siblings) — the set
Microsoft documents as required to deploy third-party models. Withholding it is
an *absence*, and an absence is the strongest thing on §3.3's table: no identity
in the subscription may sign a partner offer, so no deployment of one can be
created, however the request arrives.

### 6.2 The difference, which is why Azure Marketplace is not the same animal

In **Bedrock**, Marketplace is only the *subscription mechanism* for models AWS
itself sells. Once subscribed, the charge is an AWS charge on the AWS bill,
processed by AWS under the AWS DPA. There is no third-party vendor in the
picture and no terms beyond the AWS ones already in place. That is why "subscribe
out of band, once, with an admin role" is a complete answer there.

In **Azure**, Marketplace means the **publisher is the seller**. The model is a
"Non-Microsoft Product" under the Product Terms, the publisher sets its own
terms, the publisher is the party with a data-handling role for that model, and
it is a separate bill line. That is a **second vendor relationship**, not a
different button on the same vendor. So the Bedrock precedent transfers as a
control and does not transfer as a risk assessment, and this section does not
present it as if it did.

### 6.3 What that implies, concretely

- **Contractual.** Non-Microsoft Products under the Product Terms; the publisher
  sets terms and is the processor for that model. This is a legal review, not an
  engineering one, and it is why §6 is a section rather than a footnote.
- **Billing.** Billed through Azure Marketplace, not the Azure OpenAI meter. The
  Azure prepayment / monetary commitment cannot be applied to Marketplace
  purchases, so this spend is new money outside any commitment already bought.
  It appears as a Marketplace line rather than in the Foundry cost views an
  engineer would naturally open. And a Marketplace subscription has its **own
  lifecycle**: deleting the deployment does not necessarily end the subscription
  or the charge.
- **Cost observability, which compounds.** Partner models do not appear in
  Foundry cost panels, and Bifrost prices from its own catalogue — a deployment
  name it cannot price exports a zero in the `cost` column
  ([`usage-export-contract.ts:293-302`](../deploy-workbench/bifrost/usage-export-contract.ts)),
  which is the number the per-key Bedrock budget is enforced against. Two blind
  spots, not one, and the second one silently reports "free".
- **Access control.** Requires the agreement-signing permissions, so withholding
  them is enforceable — this is the strong lever, and §7.1's RBAC list is built
  to keep it.
- **Procurement/eligibility.** Availability depends on the billing account's
  country and its type; student, free-trial and CSP subscriptions are excluded
  from some partner offers. Another reason the subscription decision in §3.2 is
  the engineer's.
- **The model-class consequence, which is the crux of §5.** Anthropic models are
  not sold by Azure, so the Claude classes have **no permitted Azure equivalent**
  under the decision of record. Changing that is a Marketplace decision with
  every item above attached to it. That is the trade the decision made, and it
  was made knowingly.

## 7. The credentials, and exactly what to create

Two separate credential stories. They are separate because they have different
lifetimes, different owners and different failure modes, and conflating them is
how a CI secret ends up in a container.

**Amended 2026-12-10: they are separate in *ownership*, not in *declaration*.**
Both identities are now described by this repository — the deploy app
registration in this section (still a human bootstrap, for the self-reference
reason below) and the runtime app registration as a Pulumi resource (§7.1 item
14, step 4c). What stays separate is the secret: the deploy app's credential is
an Entra federated credential the pipeline never sees as a secret, and the
runtime app's client secret is a stored value that is not in Pulumi state. The
sentence above is still the right rule, narrowed to what it was always about.

### 7.1 CI: the `@pulumi/azure-native` project

**Recommendation: an Entra app registration with a service principal, created
out of band, never managed by Pulumi.** Not a user-assigned managed identity,
and the reason is the repo's own reasoning about its deploy role

> The trust is therefore the whole control, and it names one principal […] every
> additional name here is a door that bypasses those two considered paths.

[`deploy-workbench/deploy-role.ts:20-45`](../deploy-workbench/deploy-role.ts).
A UAMI has two problems that a service principal does not: it is an *Azure
resource*, so it lives in the subscription Pulumi manages and Pulumi could grant
it more authority (self-management, which the same comment rejects explicitly);
and it is only reachable from workloads Azure can attach it to, so a GitHub
Actions job would still need a federated credential on it — the same mechanism,
with a resource that can be deleted by the thing it authenticates.

**And this app registration is the one Azure identity that stays manual, for a
reason that is a rule rather than a preference — so it is stated here, because
it is the question the next reviewer asks.** The deploy app registration is the
credential the apply authenticates as. **A stack cannot create the identity it
authenticates with**: no `pulumi up` can run before it exists, and a stack that
could create it could also **delete** it — the pipeline's own identity, in the
hands of the pipeline. That is the self-reference rule, and it is the reason the
rule is not "anything with a credential is manual". The runtime app
registration (§7.1 item 14) is a credential too, and it *is* stack-owned, because
the plane is different: the deploy SP authenticates the **apply** (ARM control
plane plus, now, Graph directory writes), while the runtime SP authenticates
**inference calls** (the account's data plane). Nothing about a credential being
involved makes it bootstrap; whether the apply itself runs as it does.

**The same rule answers step 8's preview app registration.** That one is also a
pipeline credential, presented by a `pull_request` run, so it is also bootstrap
and stays deferred with step 8 — not because it is a secret, and not because PR
previews are unimportant, but because the identity a `pulumi preview`
authenticates as is on the same side of the line as the one `pulumi up` uses.

**Federated credential: which subject, and why not the obvious one.** The AWS
side pins two conditions on the GitHub token, and they do different jobs
([`ci-roles/policies.ts:83-101`](../deploy/components/ci-roles/policies.ts)):

- `sub` = `repo:thegoodparty/ops:ref:refs/heads/main` — "a run this repo's main",
  which excludes `refs/pull/N/merge` and therefore excludes unreviewed branches.
- `job_workflow_ref` =
  `thegoodparty/ops/.github/workflows/deploy.yml@refs/heads/main` — "*which*
  workflow file", because `sub` is identical for every workflow on main, so a
  new workflow file added to the repo would otherwise be believed
  ([`ci-roles/policies.ts:425-463`](../deploy/components/ci-roles/policies.ts)).

Entra federated identity credentials match **issuer + subject only**; there is no
`job_workflow_ref` equivalent, so the Azure analogue cannot pin the workflow
file. The nearest equivalent in effect is an **environment** subject:

> **Recommendation: `repo:thegoodparty/ops:environment:azure-deploy`**, with
> issuer `https://token.actions.githubusercontent.com` and audience
> `api://AzureADTokenExchange`, and a GitHub environment named `azure-deploy`
> whose deployment-branch policy admits `main` only.

Why that rather than `:ref:refs/heads/main`:

- A job that declares the environment presents the environment subject
  *instead of* the ref, so the credential is not assumable by an ordinary `main`
  run of an existing workflow. A new workflow that wants it must declare
  `environment: azure-deploy`, which is a visible, reviewed line — weaker than
  AWS's file pin, but the same shape of protection.
- It gives the apply an approval gate, which is the only place a reviewer can
  stand in front of a provider that is meant to be dormant.
- It mirrors `omni:environment:production` in the existing AWS trust
  ([`ci-roles/policies.ts:114-121`](../deploy/components/ci-roles/policies.ts)),
  so the analogue is drawn from this repo rather than invented.

**And say the weakness out loud**: `sub` is no longer pinned to a ref, so a
workflow run in a *different* branch that also declares the environment would
present the same subject. The environment's branch policy is what closes that,
which is why it is part of the recommendation rather than a nicety.

**RBAC**: the narrowest built-in that does the job, at resource-group scope, with
the Policy assignments deliberately *outside* its authority.

| Identity | Role | Scope | Why this one |
|---|---|---|---|
| Deploy SP | `Cognitive Services Contributor` | the Foundry resource group | Creates and updates the account and its deployments. Cannot create a role assignment, cannot touch another resource group |
| Deploy SP | `Role Based Access Control Administrator`, **ABAC-conditioned to (Foundry Owner and Foundry User, service-principal recipients)** | the Foundry resource group | The one grant that lets the pipeline write *both* role assignments this stack declares: the account identity's `Foundry Owner` (§5.0) and the runtime SP's `Foundry User` (§7.1 item 14, step 4c). Two clauses bound it: only assignments of those two role definitions at `rg-foundry` — not `Owner`, not a policy assignment, not another role — **and only to a `ServicePrincipal` recipient**. It is not pinned to the recipients' own object ids, so the SP could still grant either role to *another* service principal in the tenant. **Decided 2026-12-10: the `PrincipalId` re-run that would have pinned them is deferred, not pending, and §5.0 records the accepted residual** — the deploy SP can write a role assignment to a principal it invented, and the `Application.ReadWrite.OwnedBy` row below is what lets it invent one. The compensating control the decision relies on is an Activity Log alert on `roleAssignments/write` at `rg-foundry`, **declared in `deploy-azure/alerts.ts` as of 2026-12-11** and not yet verified against a real event (§5.0 says which parts are observed and which are not). This is a **one-time human bootstrap**, not a CI permission (`az role assignment create` below) |
| Deploy SP | `Monitoring Contributor` | the Foundry resource group | **Added 2026-12-10, and it exists for one resource pair and nothing else**: the Activity Log alert and the action group in `deploy-azure/alerts.ts`, the compensating control for the deferred `PrincipalId` re-run (§5.0, §10 item 5a). It is **broader than the one action this needs, and that is a stated choice rather than an oversight**: Azure's built-in-role page (read 2026-12-10) lists `*/read` over all control-plane information plus `*` actions over every Azure Monitor family — action groups, activity log alerts, metric and scheduled-query rules, data collection rules, diagnostic settings, workbooks — and there is no narrower built-in that writes an alert and an action group. Two things bound it where it matters: it carries **no `Microsoft.Authorization/*/write`**, so it cannot touch the deploy SP's own grant or either Foundry role assignment, and its actions are an enumerated list rather than `*`, so the Foundry resource family is untouched. **The residual it brings is that it could edit or disable the alert this PR declares** — which is why the alert is a reviewed resource rather than a portal rule, and why `deploy-azure/` (unlike `/deploy/`, `/deploy-org/`, `/deploy-workbench/` and `/deploy-infrastructure/`) is **not** on `.github/CODEOWNERS`'s de-own list: every change to it needs a human on `@thegoodparty/gp-contrib`, and the reviewer bot's approval cannot merge one. Granted in the portal by the engineer, standing, the way §7.1's other Azure grants are; unlike the `Role Based Access Control Administrator` row it needs **no re-run** |
| Deploy SP | Microsoft Graph application permission `Application.ReadWrite.OwnedBy`, **admin-consented** | tenant (Graph) | The only directory authority the pipeline holds, and the one thing an Azure RBAC role cannot give it: an app registration is a **Graph** object, so creating one needs a Graph permission, not a role assignment. `OwnedBy` is the least-privileged choice — it can create applications and fully manage the ones it owns, and cannot touch any app it does not — where `Application.ReadWrite.All` can manage every app in the tenant. `Application.ReadWrite.OwnedBy` is the *least privileged* permission for both `POST /applications` and `POST /servicePrincipals` on Microsoft's own API pages. **Admin consent is required** (the permission reference lists `AdminConsentRequired: Yes`), so this too is a one-time human act, and it blocks step 4c's merge |
| Deploy SP | ~~`Resource Policy Contributor`~~ | — | **Rejected by step 4.** It can assign policy and therefore also *undo* it, which is the residual below; and once the assignments are the human bootstrap identity's, the deploy SP has no reason to hold it |
| Preview SP | `Reader` | the Foundry resource group | `pulumi preview` needs to read what exists and nothing more. Never `Contributor` |
| Human bootstrap (one-off) | `Owner` **via a time-boxed PIM activation** | subscription | Creates the resource group, the policy assignments, the deploy app registration, **and the deploy SP's one conditional `Role Based Access Control Administrator` grant** (§7.1's command). **The preview app registration too**, when step 8 is wanted, for the self-reference reason above. It does **not** create the runtime app registration any more — that is `deploy-azure/runtime.ts` (§7.1 item 14, step 4c). Nothing standing. No row in this table is granted a billing-role action for the subscription itself — that is the human's pre-step act in §3.2, not part of this table |
| Human bootstrap (one-off) | **Global Administrator** (or Privileged Role Administrator), for one consent | tenant | Grants **admin consent** to `Application.ReadWrite.OwnedBy` on the deploy app registration. A Graph application permission is not an RBAC role and nothing in this repository can grant it: `az role assignment create` writes ARM, and the permission is a directory consent. It is a one-time act per app registration, and it is the second half of why step 4c needs a human before it merges |

`Contributor` is the wrong answer for the deploy identity in both places it is
tempting: at subscription scope it carries `*/write` over everything, and it
carries resource-group management, which is how an ephemeral second RG appears.
`Cognitive Services Contributor` is the family-scoped built-in and is what the
account and its deployments need.

**The role-assignment grant, exactly and reproducibly.** This is a prerequisite
of the merge that makes `deploy-azure/foundry.ts` and `deploy-azure/runtime.ts`
able to write their assignments, and **the PR that declares them does not
perform it** — no Pulumi resource creates it, and no AWS policy can. It is run
once by a human holding `Owner` at subscription scope, the same time-boxed
bootstrap identity §7.1's table describes. Substitute the deploy app
registration's principal object id (the app's *service principal* object id, not
the app registration's), which the person running it reads from the portal or
with `az ad sp show --id <client-id> --query id -o tsv`:

```bash
SUBSCRIPTION=5a6b3a19-c607-4789-86ea-3c07d751956d
RG=rg-foundry
DEPLOY_SP_OBJECT_ID='<the azure-deploy app registration's service principal object id>'
FOUNDRY_OWNER_ID=c883944f-8b7b-4483-af10-35834be79c4a
FOUNDRY_USER_ID=53ca6127-db72-4b80-b1b0-d745d6d5456d

# Role Based Access Control Administrator, constrained to the two role
# definitions the pipeline may assign, and to service-principal recipients.
#
# Four things about this string, each of them load bearing:
#   - both actions need their own clause: the attribute source is Request for
#     write and Resource for delete, and Microsoft documents that the two cannot
#     share one expression;
#   - RoleDefinitionId is what stops the SP granting Owner, Contributor or a
#     policy-related role. It is a *set* and both ids are in it since step 4c:
#     Foundry Owner for the account identity's assignment (§5.0) and Foundry
#     User for the runtime identity's (§7.1 item 14). It is Foundry User rather
#     than the OpenAI-only Cognitive Services OpenAI User because the account is
#     `AIServices` and the narrower role reaches the OpenAI surface only —
#     §5.0 records that, and the set is still two ids either way.
#     `ForAnyOfAnyValues:GuidEquals` is true when the requested role matches
#     any value in the set, so adding the second id widens the condition by
#     exactly one role definition and nothing else;
#   - PrincipalType {'ServicePrincipal'} is what stops it granting either role
#     to a user or a group. Without this clause the condition constrains only
#     *which* role may be assigned, not *to whom*, and the deploy SP could hand
#     Foundry Owner to any principal in the tenant — including an app
#     registration outside this project. Microsoft's "constrain roles and
#     principal types" template is the source for it;
#   - it is deliberately NOT pinned to foundryIdentityPrincipalId, and it will
#     not be: the identity does not exist until the first apply creates the
#     account, so a PrincipalId clause naming an id that does not exist yet
#     would make the bootstrap unrunnable — and the later re-run that would have
#     added the clause is deferred by decision (2026-12-10), not pending. See
#     §5.0 for the accepted residual, which includes principals the deploy SP
#     can create itself through the Graph permission in the row above.
#
# **This is a replacement, not an edit.** A role assignment's condition is a
# property of the assignment, and `az role assignment create` generates a fresh
# GUID name each run — so running this against an existing grant creates a
# *second* assignment rather than changing the first, and the old, narrower one
# keeps its authority. Delete the existing assignment first (the `az role
# assignment delete` below), then create this one. There is a window between the
# two where the deploy SP cannot write a role assignment: it holds one Azure
# grant, and a bootstrap that replaced it without the gap would need
# `az role assignment update --role-assignment <json>`, which takes the whole
# assignment body and is the route to use if the window matters. It does not
# matter for a merge that follows the bootstrap.
CONDITION="((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {$FOUNDRY_OWNER_ID, $FOUNDRY_USER_ID} AND @Request[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {$FOUNDRY_OWNER_ID, $FOUNDRY_USER_ID} AND @Resource[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}))"

# The pre-step, only when an assignment from before step 4c exists. Find it by
# name, so the delete cannot miss and cannot take the wrong one:
az role assignment list --assignee "$DEPLOY_SP_OBJECT_ID" \
  --scope "/subscriptions/$SUBSCRIPTION/resourceGroups/$RG" \
  --query '[?roleDefinitionName==`Role Based Access Control Administrator`].{name:name,condition:condition}' -o table
# az role assignment delete --ids "/subscriptions/$SUBSCRIPTION/resourceGroups/$RG/providers/Microsoft.Authorization/roleAssignments/<name>"

az role assignment create \
  --assignee-object-id "$DEPLOY_SP_OBJECT_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Role Based Access Control Administrator" \
  --scope "/subscriptions/$SUBSCRIPTION/resourceGroups/$RG" \
  --condition "$CONDITION" \
  --condition-version "2.0" \
  --description "azure-deploy may assign Foundry Owner and Foundry User at rg-foundry to service principals"
```

The condition text is Microsoft's "constrain roles and principal types" template
([delegate role assignments with
conditions](https://learn.microsoft.com/en-us/azure/role-based-access-control/delegate-role-assignments-examples),
read 2026-12-04), with the role set narrowed to the two guids and the principal
type set to `ServicePrincipal`. `Role Based Access Control Administrator` is the
role Microsoft designed for this: it holds
`Microsoft.Authorization/roleAssignments/write` and `/delete` and `*/read`, and
unlike `User Access Administrator` it holds no `Microsoft.Authorization/*`, so
it cannot touch policy assignments. The one thing it *can* do beyond this
project's intent is read control-plane metadata for every resource type in
`rg-foundry`, not just Cognitive Services — that is the `*/read` in the role
definition, bounded by the resource-group scope. The group holds only the Foundry
account, so this is stated for accuracy rather than treated as a hazard.

**The `Application.ReadWrite.OwnedBy` grant, which is not a role.** The second
half, and the one no `az role assignment` can do: creating an app registration is
a **Microsoft Graph** write, so the deploy SP needs a Graph *application
permission*, admin-consented — not an Azure role. `Application.ReadWrite.OwnedBy`
is the least privileged of the two that work, and it is sufficient for both
objects this stack creates:

- `POST /applications` — Microsoft's [create application
  page](https://learn.microsoft.com/en-us/graph/api/application-post-applications)
  lists `Application.ReadWrite.OwnedBy` as an application permission for it;
- `POST /servicePrincipals` — the [create service principal
  page](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-post-serviceprincipals)
  lists it as the *least privileged* application permission, and the service
  principal of an app the caller owns is exactly the case it describes.

The provider's own documentation states the requirement from its side too: for
`azuread.Application`, "when using the `Application.ReadWrite.OwnedBy`
application role, you should ensure that the principal being used to run
Terraform is included in the `owners` property", and for
`azuread.ServicePrincipal` it "must be an owner of *both* the linked application
registration, *and* the service principal being managed". `deploy-azure/runtime.ts`
declares the owner on both objects for that reason — an ownerless object is one
the next apply may not be allowed to read.

**What it cannot do, which is the reason it is the choice.** It cannot add an
owner to an app it created: Microsoft's [add
owner](https://learn.microsoft.com/en-us/graph/api/application-post-owners) page
carries the note "`Application.ReadWrite.OwnedBy` isn't sufficient to add
another owner. Consent also to `Application.ReadWrite.All`" — so this grant
does *not* let the pipeline hand ownership of the runtime app to a human, and
that is deliberate. If a human needs to own it, `az ad app owner add` is a
one-off with the administrator's own credentials, or `Application.ReadWrite.All`
is the widening and it is not taken here. It also cannot grant a permission or
assign a role. **It is not read-only on credentials, though**, and that is the
one capability a reader should not be surprised by: Microsoft's [add
password](https://learn.microsoft.com/en-us/graph/api/application-addpassword)
page lists `Application.ReadWrite.OwnedBy` as an application permission, so the
deploy SP *could* mint a client secret on an app it owns. It does not, because
the secret would then be in `organization/azure/main`'s state (§7.2), and that
is enforced in the program rather than by the permission: `runtime.ts` declares
no password resource and `runtime.test.ts` pins its absence. "Anything with a
credential is manual" is not this section's rule — the runtime identity is
proof of that — so the boundary is drawn by what the program declares.

The command, run by a human with `Global Administrator` or `Privileged Role
Administrator` — `az ad app permission admin-consent` requires the former
according to its own help text, and the permission reference lists
`AdminConsentRequired: Yes` for it:

```bash
DEPLOY_CLIENT_ID='<the azure-deploy app registration's client id>'
GRAPH_APP_ID=00000003-0000-0000-c000-000000000000
APPLICATION_READWRITE_OWNEDBY=18a4783c-866b-4cc7-a460-3d5e5662c884

# 1. Declare the permission on the deploy app. `Role`, not `Scope`: this is an
#    application permission (an app role), which is what an app-only caller
#    gets; `Scope` would be a delegated permission and needs a signed-in user.
az ad app permission add \
  --id "$DEPLOY_CLIENT_ID" \
  --api "$GRAPH_APP_ID" \
  --api-permissions "$APPLICATION_READWRITE_OWNEDBY=Role"

# 2. Consent it. A permission added but not consented grants nothing at run
#    time, and the failure is a 403 from Graph at the apply — which reads like
#    a bug in deploy-azure/ rather than a missing consent. `az ad app permission
#    add` prints this reminder itself.
az ad app permission admin-consent --id "$DEPLOY_CLIENT_ID"
```

The permission id `18a4783c-866b-4cc7-a460-3d5e5662c884` is Microsoft's own,
from the [Graph permissions
reference](https://learn.microsoft.com/en-us/graph/permissions-reference)
("Manage apps that this app creates or owns", `AdminConsentRequired: Yes`), read
2026-12-10 — not from memory.

**Verify both halves took**, before merging. The role grant, which must show the
*widened* condition:

```bash
az role assignment list --assignee "$DEPLOY_SP_OBJECT_ID" \
  --scope "/subscriptions/$SUBSCRIPTION/resourceGroups/$RG" \
  --query '[].{role:roleDefinitionName,condition:condition}' -o table
```

And the Graph permission, which must list it as granted rather than merely
requested:

```bash
az ad app permission list --id "$DEPLOY_CLIENT_ID" \
  --query "[?resourceAppId=='$GRAPH_APP_ID'].resourceAccess[].id" -o tsv
# then, for the consent itself:
az ad app permission list-grants --id "$DEPLOY_CLIENT_ID" -o table
```

**If it is skipped, the apply fails closed.** `deploy-azure/foundry.ts` declares
the account identity's `RoleAssignment` unconditionally, and
`deploy-azure/runtime.ts` declares the runtime app, its service principal and the
second assignment. So the first `main` apply after this merges fails — with
`AuthorizationFailed` on `Microsoft.Authorization/roleAssignments/write` at
`rg-foundry` if the condition was not widened, or with a Graph 403 on
`POST /applications` if the permission was not consented. Either way the run
reports a failed apply rather than a green one that quietly did nothing, and the
fix is to run the commands above, not to add anything to `deploy/` — an Azure or
Graph permission cannot reach Azure through the AWS role this workflow assumes.

**The residual, and why the plan's answer is to take it off the pipeline.** The
identity that applies a Policy assignment can also exclude or remove it, so a
Policy is only a control against an identity that does not hold that authority.
Keeping the assignments a human act (§7.1 item 4) is what makes them a boundary
against the deploy identity rather than a promise it makes about itself. Step 4
does not create them (they are deferred, §3.2a); when they are created, a human
creates them and the stack only verifies them.

That decision has a cost worth naming: it is a manual step per environment, so a
rebuild does not reproduce the guardrails without somebody following the
runbook. The alternative — the assignments in the stack — buys reproducibility
and gives up the boundary, because the deploy SP would then hold
`Resource Policy Contributor` and could remove what it applied. §12.4 keeps that
door open and nothing blocks on it. What is *not* true any more is that the
residual applies to today's design: with the assignments out of the pipeline, the
only residual is Azure's own audit trail, not a permission the deploy identity
holds.

**The workflow.** `.github/workflows/deploy-azure.yml`:

- `on: push, branches: ["main"], paths: ["deploy-azure/**",
  ".github/workflows/deploy-azure.yml", "utils/foundry-models.ts"]` — the last
  entry for the same reason `deploy-workbench.yml` lists
  `utils/bedrock-models.ts`: editing the model list must re-apply the stack.
- **No `pull_request` trigger**, like the other deploy workflows: the environment
  subject above is a `main` subject, so a pull_request run would fail the token
  exchange with an error that reads like a config mistake.
- `environment: azure-deploy`, `permissions: { contents: read, id-token: write }`.
- Steps: `azure/login` with `client-id`/`tenant-id` **and
  `allow-no-subscriptions: true` instead of `subscription-id`**, then `npm ci`,
  then `./deploy-azure/deploy.sh`. The Azure login and the AWS role are both
  needed: Pulumi state lives in S3 (§ below). **Since step 4c the Deploy step
  also passes `AZURE_CLIENT_ID`**, so `deploy.sh` can point the second provider
  (`@pulumi/azuread`) at the same app registration the login step exchanges a
  token for. It is the same repository variable, read twice, not a second
  credential.

  **Corrected 2026-12-04, and this bullet contradicted the plan's own ordering.**
  Step 3 runs before §7.1 item 8 grants the deploy SP any RBAC, and `az login`
  with a `subscription-id` and no role in that subscription fails with
  "No subscriptions found" — not because the credential is wrong, but because
  the token has no subscription to select. The tenant-level login is what lets
  step 3's token exchange pass, and the subscription reaches the provider by
  stack config (`azure-native:subscriptionId`) instead. Verified on the first
  successful run: the login succeeded and `pulumi up` created the stack with the
  subscription recorded as an output.

  The three ids stay repository variables rather than secrets — the client and
  tenant ids identify the app, and the subscription id identifies the
  subscription.
- **Its relationship to `deploy-workbench.yml`**: none structurally, and that is
  the point of a separate file. Different stack, different lock, different cloud,
  and a Foundry change should not queue behind the delegate image build — the
  same argument `deploy-workbench.yml` makes for itself over `deploy.yml`.

**The AWS side of the same workflow, which is easy to miss and has three traps
in it.** Pulumi state is `s3://goodparty-iac-state` with a passphrase read from
SSM ([`deploy-workbench/deploy.sh:95-129`](../deploy-workbench/deploy.sh)), so
the Azure apply also needs an AWS identity — for state and the passphrase only.

**Trap one: the state paths are project-scoped, so an existing role is denied.**
`pulumiBackendStatements(project)` grants object access on
`.pulumi/{stacks,locks,backups,history}/<project>/*` and the single
`meta.yaml`/passphrase pair
([`ci-roles/policies.ts:609-648`](../deploy/components/ci-roles/policies.ts)).
The workbench role holds `pulumiBackendStatements("workbench")` and nothing else
([`:924`](../deploy/components/ci-roles/policies.ts)), so a stack at
`organization/azure/main` is outside every object statement it holds and
`pulumi login` fails with S3 `AccessDenied`. Adding the filename to that trust is
necessary and not sufficient.

**Trap two: that role also reaches into the workbench account.**
`githubActionsWorkbenchDeploy` carries `AssumeWorkbenchDeployRole`
([`:918-923`](../deploy/components/ci-roles/policies.ts)), so a workflow
borrowing it gets a path into the workbench account's `pulumi-deploy` role —
considerably more than "state and the passphrase only".

**Trap three, and it is not about permissions at all: the two subjects are
incompatible.** Every scoped deploy role's trust pins
`sub = repo:thegoodparty/ops:ref:refs/heads/main` (`OPS_MAIN_SUBJECT`,
[`policies.ts:424`](../deploy/components/ci-roles/policies.ts),
[`:436-463`](../deploy/components/ci-roles/policies.ts)). A job declaring
`environment: azure-deploy` presents
`repo:thegoodparty/ops:environment:azure-deploy` **instead of** the ref, so it
cannot assume any of them as written. The Azure federated credential wants the
environment subject because Entra has no `job_workflow_ref` pin; the AWS trust
wants the ref subject because AWS does. One job cannot present both, and this is
the finding that makes the earlier "one-line trust edit" recommendation wrong.

> **Recommendation: give `deploy-azure.yml` its own scoped AWS role, and say
> plainly that this is the one new role the plan creates.** It contradicts "one
> deploy role, one pull-request role"
> ([`deploy-role-trust.md`](./deploy-role-trust.md), "One deploy role, one
> pull-request role") — the rule this document quotes elsewhere — and the plan
> records the exception rather than bending the rule to fit. The role is spelled
> the way the existing scoped ones are: `opsWorkflowTrust("deploy-azure.yml")`
> for the trust, permissions `...pulumiBackendStatements("azure")` plus **one
> read-only statement on the workbench stack file**, and nothing else. No
> cross-account assume, no administrator policy, and no write outside the
> `azure` project.
>
> That read is a **correction, 2026-12-04**: this paragraph used to say "no
> workbench state paths", and step 4's egress address needs exactly one. Keeping
> a copy of the NAT's elastic IP in a repository variable was the first attempt
> and it failed on `main` because nobody set it; the address is a value that
> genuinely moves, which is the condition
> [`workbench-account.md`](./workbench-account.md) "Cross-project dependencies"
> sets for allowing a `StackReference`. The grant is `s3:GetObject` on
> `.pulumi/stacks/workbench/*` (`Sid: PulumiWorkbenchStateRead`), and it ships in
> its own PR ahead of the consumer — grant then consumer, per "Apply ordering
> between workflows" — because `deploy.yml` and `deploy-azure.yml` fire on the
> same push and nothing orders them. Both files it lands in are already human-owned
> ([`.github/CODEOWNERS:176-177`](../.github/CODEOWNERS)), so this role needs no
> re-own — unlike the guard two paragraphs down. The trust also needs the environment subject beside the
> ref subject, which `opsWorkflowTrust` does not currently express and which is a
> small, reviewed extension of it.
>
> The alternative — drop the GitHub environment so the ref subject works — costs
> the approval gate and the one protection standing in for Entra's missing
> `job_workflow_ref` pin. That is trading a control for a convention, and if a
> second role is genuinely unacceptable it is the trade to make explicitly.
> §12 carries it as a question either way.
>
> The stack **must** be `organization/azure/main` with `azure` state paths
> granted; reusing `workbench` paths is not an option, because two stacks
> sharing one state path collide on the lock.

**`package.json` gains `@pulumi/azure-native`.** Two consequences to state
plainly rather than discover:

- `package.json`, `package-lock.json` and `tsconfig.json` are CODEOWNERS-owned
  ([`.github/CODEOWNERS:136-139`](../.github/CODEOWNERS)), and for a good reason
  the same comment gives: *one* `package.json` builds every image, so a
  dependency added for one service installs into the delegate worker too — the
  worker whose container holds the GitHub App token
  ([`delegate/worker/Dockerfile`](../delegate/worker/Dockerfile), `npm ci
  --omit=dev`). So this needs a technical owner review, and the review question
  is "what does an Azure SDK do in an image that holds a GitHub token?" The
  answer is "nothing, it is never imported there", and the mitigation is that the
  worker image's import graph is unchanged — but it is a real widening of what is
  installed beside a credential, and CODEOWNERS exists to make somebody say that
  out loud rather than accept it in a diff.
- The lockfile grows by one package. **Corrected 2026-12-04:** the first draft
  said "tens of megabytes", which was wrong. `@pulumi/azure-native` adds **one**
  lock entry with a single dependency, 11 lines in `package-lock.json`; the 136 MB
  is its generated API surface on disk, not in the lock. It is also a
  **devDependency**, so the worker image's `npm ci --omit=dev` does not install
  it at all — which answers the technical-owner question rather than deferring
  it to a build-time measurement. The fallback (a separate
  `deploy-azure/package.json`) is therefore not needed.

**`package.json` gains a second provider, `@pulumi/azuread` — added
2026-12-10, and it is the cost step 4c's decision actually carries.** The short
version: `azure-native` cannot create this resource. Its README says what it is
— "This provider uses the Azure Resource Manager REST API directly and therefore
provides full access to the ARM API" — and an app registration is a directory
object, not an ARM one. Entra's own [application and service principal
objects](https://learn.microsoft.com/en-us/entra/identity-platform/app-objects-and-service-principals)
page is explicit that they are created with `POST /applications` and
`POST /servicePrincipals` on Microsoft Graph, and `azuread` exposes exactly
those as `azuread.Application` and `azuread.ServicePrincipal`. There is no ARM
resource type to point `azure-native` at, so "use the provider we already have"
is not an option that exists.

What it costs, in the same two terms the `azure-native` bullet uses:

- **The technical-owner review is owed again**, for the same CODEOWNERS reason
  and with the same answer. `@pulumi/azuread` is a devDependency, its one lock
  entry pulls `@pulumi/pulumi` which is already there, and the worker image's
  `npm ci --omit=dev` does not install it — so the image that holds the GitHub
  App token gains nothing. The review question is "what does a Graph SDK do in
  an image that holds a GitHub token", and the answer is "it is not in that
  image". It is stated here rather than left implicit because a new dependency
  beside a credential is exactly what CODEOWNERS exists to make somebody say out
  load.
- **No second credential, and this is the decision of record.** The provider is
  configured in `deploy-azure/deploy.sh` from the *same* app registration, the
  same tenant and the same OIDC token the `azure-native` provider already uses:
  one Entra app registration, one federated credential, one subject
  (`repo:thegoodparty/ops:environment:azure-deploy`). The reuse was
  checked rather than assumed, in the provider's own source: `azuread:useOidc`
  sets `EnableAuthenticationUsingOIDC` **and** `EnableAuthenticationUsingGitHubOIDC`,
  which reads `ACTIONS_ID_TOKEN_REQUEST_TOKEN`/`_URL` — the two variables GitHub
  Actions sets for the job — and requests its token with audience
  `api://AzureADTokenExchange`, the same audience the existing federated
  credential pins and the same subject the `azure/login` exchange presents.
  `azuread:useCli` is this provider's default and falls back to
  `az account get-access-token` against the session `azure/login` established,
  which is what `azure-native` already rides on every run. Both are set
  explicitly so neither depends on a default a later upgrade could change.
  **A second app registration, a second federated credential or a second subject
  was considered and rejected**: it would be a second thing to rotate and a
  second door in a trust whose whole argument is that it names one principal.

**CODEOWNERS: one new tree needs no line, and one existing tree does.** The new
one first. `*` already owns everything
([`.github/CODEOWNERS:163`](../.github/CODEOWNERS)), so `deploy-azure/` gets a
human on `@thegoodparty/gp-contrib` with **no new line** — the opt-out list is
opt-out precisely so a new tree cannot land unowned. What it needs is a statement
in review that it stays that way: do not add it to the opt-out list. A tree
holding the only Azure credential in the organisation should not merge on a bot
approval, and the four de-opted trees were de-opted on evidence this one does not
have.

**The second one is the finding that took two review rounds to surface, and it
is the sharper of the two.** The plan's only *new* run-time guard for its central
constraint — the override-validator refusal, plus `UNMANAGED_PROVIDERS`, the
template, `governance-overrides.json` and the two parity tests, one of which
now also asserts that the template names no provider in `UNMANAGED_PROVIDERS`
(§2) — lives under `deploy-workbench/bifrost/`, and `/deploy-workbench/` is one
of the four owner-less entries
([`.github/CODEOWNERS:166`](../.github/CODEOWNERS)). So a PR deleting the
refusal and the constant could merge on a bot approval alone, and the next PR
adding `azure` to `governance-overrides.json` could too — after which the
janitor writes Azure into every key on every tick (§2). The same two-PR route
works through the template: delete the disjointness assertion, then add `azure`
to `vk-mint-template.json`, which the override refusal cannot see. The bot's
approval record is the only thing standing between those PRs and the hole, and
one PR can be approved and the other can be, with no human in either.

So step 5 carries a **CODEOWNERS re-own, scoped by directory** — and both halves
of that are the correction of an earlier draft, which listed individual files.

**Directory, not files, because this file says so.** The rule at
[`.github/CODEOWNERS:144-149`](../.github/CODEOWNERS) is "scope by directory. A
file-scoped opt-out leaves the same hole one file over", and a file-scoped
re-own has exactly that defect in reverse: a new file beside
`governance-desired-state.ts` would land bot-approvable while every listed file
stayed owned.

The `deploy-workbench/` root is the deliberate exception, and it is not the
same hole. Re-owning `/deploy-workbench/` whole would reverse the 2026-10-29
de-own for the whole project and put every workbench PR back under human
review, which this plan has no basis to do. For the composition path the files
that can put `azure` into a managed key are enumerable, and they are the ones
listed: the Pulumi program (`index.ts`), the two modules that set the Lambda
entry points, the validator and its callers, and the documents they read. A new
root file reaches a key only through one of those owned files — an import in
`index.ts`, an entry point in a Lambda module, or a call from a re-owned script
— so the file-scoped re-own does not leave the "next file over" hole the
directory rule exists to prevent. It is the same kind of exception the header
already makes for a repository-root file: name the file when no directory can
be scoped without widening the change past its purpose.

**And the file list was incomplete in the way that mattered most.** The validator
is only the first link. `checkGovernanceOverrides` is called from
[`governance-parameters.ts:151`](../deploy-workbench/governance-parameters.ts)
and [`scripts/preflight-governance.ts:84`](../deploy-workbench/scripts/preflight-governance.ts)
(`:127`, `:332`, `:348`), and its behaviour is pinned at
[`governance-parameters.test.ts:592`](../deploy-workbench/governance-parameters.test.ts) —
but the code that actually *builds and sends* `provider_configs` on every tick
is elsewhere, and none of it was on the list:
[`vk-janitor-core.ts`](../deploy-workbench/bifrost/vk-janitor-core.ts) (the
replacement set, sent on every `PUT`),
[`vk-janitor-handler.ts`](../deploy-workbench/bifrost/vk-janitor-handler.ts),
[`vk-mint-core.ts`](../deploy-workbench/bifrost/vk-mint-core.ts),
[`vk-mint-handler.ts`](../deploy-workbench/bifrost/vk-mint-handler.ts) and
[`vk-governance-observed.ts`](../deploy-workbench/bifrost/vk-governance-observed.ts).
A bot-approved PR that made the janitor's core append an `azure` entry, or ignore
the validator's result, would touch no listed file and would need no override
entry at all — and the janitor would write Azure into every key.

The same is true one level further out, of the files that decide *which* code
runs at all: `bifrost-vk-janitor.ts` sets the janitor's esbuild entry point
(`bifrost/vk-janitor-handler.ts`, `:387`) and the template/overrides parameter
names it reads (`:257-258`), `bifrost-vk-mint.ts` sets the mint's entry point
(`bifrost/vk-mint-handler.ts`, `:281`), and `index.ts:607` is the only call site
of `createBifrostGovernanceParameters`. A bot-approved PR could point either
Lambda's entry point at a new handler at `deploy-workbench/` root that appends
an `azure` entry, skips the validator or reads a different parameter, and touch
none of the files above — the same bypass, one directory up.

**No test pins the call, and that is a finding rather than a footnote.** An
earlier draft said two tests "pin the guard"; they do not, and a reviewer was
right to check. Every existing test calls `checkGovernanceOverrides` **directly**
(`governance-parameters.test.ts:592`, `:735`;
`preflight-governance.test.ts:301`), and nothing calls
`createBifrostGovernanceParameters`, asserts that `index.ts` still calls it, or
runs the preflight script end to end — so every call site could be deleted and
the suite would stay green. That is exactly the bot-approved bypass the re-own
exists to prevent, which means **step 5 adds three tests, not just ownership**:

- `createBifrostGovernanceParameters` with a bad overrides document throws —
  pinning `governance-parameters.ts:151`.
- `index.ts` still calls `createBifrostGovernanceParameters` — a source-level
  assertion in the existing `INDEX_SOURCE` style
  (`bifrost-vk-mint.test.ts:54`, `:176`; `bifrost-vk-janitor.test.ts:70`,
  `:259`; `alarms.test.ts:80`, `:381`), in `bifrost-vk-mint.test.ts` beside its
  assertions on what the parameters publish. It pins the `index.ts:607` call the
  first test cannot see: deleting the call would leave that test green.
- the preflight script on a bad document exits non-zero — pinning
  `scripts/preflight-governance.ts:84`, `:127`, `:332`, `:348`. This one needs
  a small change to the script: `overridesPath()` is hard-wired to the committed
  file (`:72-74`, read at `:329`), so the script gains an `--overrides <path>`
  argument defaulting to `overridesPath()`, and the test spawns it against a
  temporary bad document and asserts the non-zero exit and the refusal message.
  Without that argument the test could only rewrite the committed file, which a
  credential-free `npm test` must not do.

With those, the ownership below is backed by something; without them it is a
permission over files that no longer prove anything.

**And four tests sit outside the `bifrost/` directory**, which is a directory
scope's last gap: `governance-parameters.test.ts` and
`preflight-governance.test.ts` at `deploy-workbench/` root, where the first and
third new call-site tests above belong; plus
[`bifrost-vk-mint.test.ts`](../deploy-workbench/bifrost-vk-mint.test.ts) and
[`bifrost-vk-janitor.test.ts`](../deploy-workbench/bifrost-vk-janitor.test.ts).
The mint test is also where the second new test goes — it already reads
`index.ts` as `INDEX_SOURCE` (`:54`, `:176`) — and both are owned for a weaker
and different reason: **neither references `checkGovernanceOverrides`.** They
are worth owning because they assert on `governance-parameters.ts`'s published
resources
([`bifrost-vk-mint.test.ts:190-194`](../deploy-workbench/bifrost-vk-mint.test.ts)),
so they are where a change to *what the parameters contain* would land.

So the re-own is **`/deploy-workbench/bifrost/`**, plus
`deploy-workbench/governance-parameters.ts`,
`deploy-workbench/governance-parameters.test.ts`,
`deploy-workbench/scripts/preflight-governance.ts`,
`deploy-workbench/preflight-governance.test.ts`,
`deploy-workbench/bifrost-vk-mint.ts`,
`deploy-workbench/bifrost-vk-janitor.ts`,
`deploy-workbench/index.ts`,
`deploy-workbench/bifrost-vk-mint.test.ts` and
`deploy-workbench/bifrost-vk-janitor.test.ts`, placed after the owner-less
lines. That is ten patterns — a directory and nine files — and it covers the
validator, both callers, the Lambda entry points and the `index.ts` call that
wires them, the janitor's and mint's cores and handlers, the observed-state
module, the two documents, and the four tests: `governance-parameters.test.ts`
and `preflight-governance.test.ts` gain the two call-site tests, and
`bifrost-vk-mint.test.ts` gains the `index.ts` wiring assertion; it and
`bifrost-vk-janitor.test.ts` are also owned for asserting on what the parameters
publish. It is a security-sensitive edit in the file that grants the bot its
authority, which is why it is reviewed rather than appended to a refusal — and
it means §2's claim that the override guard is "not an enforcement layer" is
doing less work than it sounds: the guard *is* the enforcement, and CODEOWNERS
is what makes it survive a merge.

**And the re-own updates the test that pins the shipped file.**
`delegate/review/codeowners.test.ts:35-45` asserts that
`deploy-workbench/index.ts` and `deploy-workbench/bifrost/vk-reader.ts` resolve
to `unowned`; both become `owned`, so step 5 replaces them in the de-owned list
with paths that stay unowned (`deploy-workbench/Pulumi.yaml` and
`deploy-workbench/discovery.ts`) and adds an `owned` block for the re-owned
paths, in the style of the carve-out test at `:48-63`. That block is what pins
the new patterns *and* their position after the owner-less lines: move the
re-own above `/deploy-workbench/` and the last-match rule silently resolves it
back to unowned, which is the failure the file's own header says the test
exists for. The test file is under `delegate/`, already human-owned, so it
needs no pattern of its own.

**The same PR updates the three prose descriptions of the opt-out list, because
all three become false the moment it lands.** `.github/CODEOWNERS`'s header says
"`deploy-workbench/` is the fourth. All four are no longer owned" and presents
`deploy/` as the only carve-out; `CLAUDE.md`'s "Review and approval" says "Four
Pulumi trees are de-owned" and "`deploy/` is de-owned **except for a named
carve-out**"; and `docs/plan-gated-merges.md`'s "The carve-out" says "`deploy/`
is de-owned except for the reviewer's own logic and authority" and describes
the resolver test as "each de-owned tree resolves to unowned, each carved-out
path to owned". Step 5 updates all three to say `deploy-workbench/` is de-owned
except for the same kind of named carve-out, lists the re-owned paths, and
gives the reason — the managed-key guard's call chain — so the file, the test
and the three descriptions agree.

And `UNMANAGED_PROVIDERS` **must live in a production module** that both the
validator and the tests import, not in a test file. `governance-desired-state.ts`
is the obvious home: it already holds the validator, it is imported by both
callers, and a constant in a test would have the runtime importing from a test —
which this repo does nowhere.

**Pulumi state and bootstrap order.** Same backend
(`pulumi login s3://goodparty-iac-state`), new stack `organization/azure/main`,
created by CI with `--create` exactly as
[`deploy-workbench/deploy.sh:117-129`](../deploy-workbench/deploy.sh) does.
Bootstrap order is **identity before project**, and here it comes from **merge
staging**, not from the mechanism. The precedent in this repo is that a scoped
role's trust is merged one PR *ahead* of the workflow it names, so until the
workflow exists nothing can assume the credential
([`ci-roles/policies.ts:466-476`](../deploy/components/ci-roles/policies.ts)). This
plan cannot use that trick, because the role and the workflow are the same
change: the workflow name has to exist for the trust to name it, and the trust
has to be applied before the workflow runs. So the order is explicit and it is
two PRs (`deploy/` first, then `deploy-azure/`), with `deploy.yml` applying the
role before the second one merges — the same grant-then-consumer rule as
[`workbench-account.md`](./workbench-account.md), "Apply ordering between
workflows". `deploy.yml` runs on every push to `main` and the new workflow fires
on the same merge, so a single PR would race the two with nothing ordering them.

**And the same rule applies twice more now, to step 4c, and it is the reason
step 4c cannot merge before its bootstrap is in place.** The two grants in the
row above are made by a human in Azure, so nothing applies them and no workflow
order can: they are *before the merge* or the merge is a failed apply. The order
is:

1. **Widen the deploy SP's `Role Based Access Control Administrator`
   condition** to admit `Foundry User`'s role definition
   (§7.1's command). The existing assignment is replaced, not edited, because a
   role assignment's condition is a property of the assignment and a fresh
   `az role assignment create` mints a new name.
2. **Add and admin-consent `Application.ReadWrite.OwnedBy`** on the deploy app
   registration (§7.1's second command). Without it the apply cannot create the
   app at all, and the failure is a Graph 403 that names no resource.
3. **Then merge step 4c.** `deploy-azure.yml` applies on that push, creates the
   app, the service principal and the assignment, and the merge is the apply.

Reversed, the merge is a red `main`: the workflow fires, the directory write is
refused, and the pipeline's own credential chain is the thing that has to be
fixed before it can recover. That is why both commands are written as exact,
copyable blocks rather than prose — a bootstrap somebody has to reconstruct
from a description is one that gets skipped.

### The ordered checklist: what to create, and where it lands

Every item names what it blocks. "Phase N" refers to §9.

1. **Subscription** (§3.2). **Settled 2026-12-04: the existing `WorkBench`
   subscription, `5a6b3a19-c607-4789-86ea-3c07d751956d`, under a dedicated
   `rg-foundry`.** No new subscription was created, so the billing-scope
   question is moot and §3.2a records what that choice costs — including the
   Foundry quota tier it arrived with (§3.2b).
   *Blocks*: everything, and it is no longer outstanding.
2. **Resource providers registered** on that subscription:
   `Microsoft.CognitiveServices`, `Microsoft.Authorization`, `Microsoft.Resources`,
   and `Microsoft.ManagedIdentity` only if item 6's identity becomes a UAMI.
   *How*: `az provider register --namespace Microsoft.CognitiveServices`.
   *Blocks*: step 4 — a resource whose provider is unregistered fails the apply
   with a message about the namespace, not about the resource.
3. **Resource group** `rg-foundry`, one US region (`westus3` unless the policy
   list says otherwise), created **by the human bootstrap identity**, not by the
   stack. *Why not in the stack*: the deploy SP holds `Cognitive Services
   Contributor` at resource-group scope, which cannot create a resource group —
   so a stack that tried would fail authorization, and the only way to make it
   work would be to widen the SP to `Contributor` at subscription scope, which
   §3.3 rejects. *Blocks*: step 4.
4. **Policy assignments**, deferred on 2026-12-04 and **not blocking**. In this
   order, when they are wanted: (a) allowed locations, Deny, explicit US list;
   (b) permitted deployment SKUs, pinned to `GlobalStandard`; (c) optionally, the
   preview "approved Registry Models" definition with its API version pinned.
   *Where*: **`rg-foundry`, not the subscription.** *Who*: the human bootstrap
   identity (§7.1). Moving them into the pipeline is §12.4's open question.

   **Why deferred, and why the scope changed.** The original item put them at
   subscription scope, which was written for the dedicated Foundry subscription
   §3.2 recommended. The subscription in use is `WorkBench`, shared (§3.2a), so a
   subscription-scope location Deny would bind workloads that have nothing to do
   with Foundry — a live risk to somebody else's resources, not a theoretical
   one. At `rg-foundry` scope the assignments still cover the account and its
   deployments, which is the whole intent, and the only identity that can write
   there is the deploy SP, already bounded by RBAC to one resource family. The
   policy would therefore constrain an identity that is already constrained.

   **The residual, stated rather than implied:** nothing stops a human with
   `Owner` on the subscription from creating a Foundry resource elsewhere, or a
   deployment on a SKU other than `GlobalStandard`. Azure's own audit trail is
   the control against that, which is what §3.3 already says for
   portal-created resources. Adding the assignments later is purely additive:
   nothing in the stack depends on them.
5. **Deploy app registration + service principal**, out of band. Record
   `client_id`, `tenant_id`, `subscription_id`. *Blocks*: step 3.
6. **Federated identity credential** on that app: issuer
   `https://token.actions.githubusercontent.com`, audience
   `api://AzureADTokenExchange`, subject
   `repo:thegoodparty/ops:environment:azure-deploy`. *Blocks*: step 3.
   *Verify*: it is created successfully even when the subject is wrong, and the
   error only appears at token exchange — so the first `pulumi up` is the test.
   **Trap, added 2026-12-04 after it cost a merged-and-failed run:** the portal's
   *GitHub Actions deploying Azure resources* flow now defaults to the
   **immutable, ID-based subject** —
   `repo:thegoodparty@49046593/ops@1150112015:environment:azure-deploy`. GitHub
   presents the name-based form unless the repository has opted into immutable
   subject claims, and this one has not (`use_immutable_subject: false`), so the
   generated credential can never match and the failure is
   `AADSTS700213: No matching federated identity record found`. Read the
   **Subject identifier** field before saving and make sure it has no `@` in it.
   Do **not** fix this by enabling immutable subjects on the repository: that
   changes the `sub` for every workflow, and the AWS roles' trusts pin the
   name-based form.
7. **The `azure-deploy` GitHub environment**: deployment branch policy `main`
   only; required reviewers optional but recommended. *Blocks*: step 3.
8. **RBAC**: `Cognitive Services Contributor` for the deploy SP on `rg-foundry`;
   `Reader` for the preview SP (§7.1's table). **Plus two grants for the deploy
   SP, and a fourth row that is a permission rather than a role:**

   - `Role Based Access Control Administrator` at `rg-foundry`,
     ABAC-conditioned to **two role definitions** — Foundry Owner and
     `Foundry User` — and to `ServicePrincipal` recipients.
     It is what lets the stack write the account identity's assignment (§5.0)
     *and* the runtime identity's (§7.1 item 14, step 4c). **It is a
     replacement, not an edit:** the existing assignment's condition cannot be
     changed in place through `az role assignment create`, which mints a fresh
     assignment name — so the narrow one is deleted and the widened one created.
     **Still two ids, and one substitution.** Which runtime role the set admits
     changed on 2026-12-10 (`Foundry User` in place of `Cognitive Services
     OpenAI User`, §5.0); it is the same two-element literal list either way,
     and because this widening has not been run the substitution costs no
     second delete-and-recreate.
   - **Microsoft Graph application permission `Application.ReadWrite.OwnedBy`,
     admin-consented**, on the deploy app registration. This is the one
     authority an Azure role cannot provide: creating an app registration is a
     Graph write, not an ARM one, so without it the pipeline cannot create the
     runtime app at all.

   **Both answers the obvious questions about the permission, and they are worth
   having on the record.** It is enough for both objects this stack creates — both
   Graph create pages list it, and the create-service-principal page lists it as
   the *least privileged* application permission — and the provider's own docs
   require the running principal to be in `owners` on both `azuread.Application`
   and `azuread.ServicePrincipal`, which `runtime.ts` declares. It is **not**
   read-only on credentials, though: it can add a password to an app it owns,
   which is why "no credential material" is a property of the program pinned by
   `runtime.test.ts` rather than something the permission prevents. It cannot add
   an owner (`Application.ReadWrite.All` is required for that), grant a
   permission, or assign a role.

   Both are **one-time human bootstraps and prerequisites of step 4c's merge**,
   not something the PR performs; the exact commands are in §7.1, including the
   pre-step that lists and deletes the old assignment. *Blocks*: step 4b's
   `RoleAssignment` (the single-role condition already covers it), and **step
   4c**, where both halves are required — without them that apply fails closed
   with `AuthorizationFailed` on `roleAssignments/write`, or a Graph 403 on
   `POST /applications`.
9. **Preview app registration + federated credential**, subject
   `repo:thegoodparty/ops:pull_request`, if PR previews are wanted — **and the
   `azure` entry in the preview role's
   `pulumiBackendReadStatements(["ops","org","workbench","infrastructure"])`**
   ([`ci-roles/policies.ts:1238-1245`](../deploy/components/ci-roles/policies.ts)),
   merged and **applied** before the `pulumi-preview.yml` matrix entry, or the
   preview dies at `pulumi login` with S3 `AccessDenied`. *Note*: that subject
   is the one AWS deliberately refuses, so this is a real widening and it is
   why the preview SP holds `Reader` and nothing else. *Blocks*: step 8, and
   step 8 is deferrable.
10. **`deploy-azure.yml`** with the `azure-deploy` environment. *Blocks*:
    step 3.
11. **A new scoped AWS role for that workflow** — `opsWorkflowTrust` extended to
    admit the environment subject beside `OPS_MAIN_SUBJECT`, and permissions a
    single `...pulumiBackendStatements("azure")` plus the one read-only
    workbench-stack statement the egress pin needs (§7.1), in
    [`ci-roles/policies.ts`](../deploy/components/ci-roles/policies.ts). Merged
    and **applied** before the first workflow run — the grant/consumer ordering
    rule from [`workbench-account.md`](./workbench-account.md), "Apply ordering
    between workflows". Not the workbench role: its state paths are
    `workbench`-scoped and it carries `AssumeWorkbenchDeployRole`
    (§7.1). *Blocks*: step 3's first run. *Needs a decision*: this is the one
    new role, and §12.6 is where it is objected to if it is objected to.
12. **`@pulumi/azure-native` in `package.json`**, with the technical-owner review
    its CODEOWNERS entry requires. *Blocks*: step 3.
13. **Quota**: TPM for each chosen deployment, on Global Standard.
    *Where*: the allocation is per subscription, per model, per deployment type,
    and it moves with the subscription's tier; the tier itself is **API-only**
    (§3.2b has the `az rest` call). *Blocks*: step 4's deployments actually
    serving.

    **Corrected 2026-12-04: the quota *tier* is the gate, not the request.**
    A subscription on Foundry's Free Tier (Tier 0) holds 0 TPM for current models
    and is **not eligible to submit any quota request**, so on such a subscription
    this item is not a long lead time — it is a hard block with a different
    remedy. See §3.2b. Check the tier before promising a step-4 deployment; the
    account will create and the deployment will not. That was this subscription's
    state on 2026-12-04, and it is kept as the rule a Tier 0 subscription is
    under rather than as a description of this one.

    **Settled 2026-12-09: the tier moved, without a request.** The subscription
    is on **Tier 1** as of 2026-12-07, auto-upgraded, and holds **250,000 TPM**
    for `gpt-6.2-sol` on `GlobalStandard`. So this item is satisfied for the one
    deployment step 4 creates. The 2026-12-04 note above is kept because it is
    still the description of a Tier 0 subscription, not of this one; the remedy
    it names is corrected in §3.2b, and it is an auto-upgrade with a support
    case as the fallback rather than a support case first. **Confirmed
    2026-12-16 for `gpt-6-luna`:** its 250,000 TPM `GlobalStandard` allocation
    is visible in Foundry, and standard-tier deployments assume that allocation
    going forward. **Per-model allocation for the remaining §5.2 promotions is
    assumed** on standard tier — the §5.4 catalogue sweep has not been run.
14. **Runtime app registration + service principal** for Bifrost, with
    `disableLocalAuth: true` on the account and **`Foundry User`** on it —
    the role that reaches every model family the `AIServices` account serves,
    not `Cognitive Services OpenAI User`, whose data actions are the OpenAI
    surface only (§5.0 records the choice and its two real differences).
    **Owned by the stack as of 2026-12-10**: `deploy-azure/runtime.ts`
    declares the app registration, its service principal and the assignment on
    the account, so this is no longer a portal act — it needs §7.1 item 8's two
    deploy-SP grants (the widened ABAC condition and the admin-consented Graph
    permission) before it applies. **The client secret is still manual**, and
    still the engineer's: it is minted in Entra on the Pulumi-created app and
    written into `bifrost/gateway` by hand (§7.2, §7.3, step 6). That split is
    deliberate and is §7.2's first paragraph. *Blocks*: step 4c (for the
    resources), then step 6 (for the secret).
15. **The three runtime secrets**, written into `bifrost/gateway` out of band by
    `fill-secrets.sh` (§7.2). The two ids are stack outputs from step 4c
    (`foundryRuntimeClientId`, `foundryRuntimeTenantId`); the secret is minted
    on the app registration step 4c creates, and nothing in this repository
    writes it. *Blocks*: step 5 (as the sentinel) and step 6 (as the real values).

### 7.2 Runtime: what Bifrost itself uses

**Recommendation: an Entra service principal (`client_id` / `client_secret` /
`tenant_id`) with `disableLocalAuth: true` on the account.** The alternative is
an API key in `keys[].value`. The reasons to prefer the service principal are the
ones a reviewer will accept, in order of how much they matter:

1. **An API key cannot be scoped.** It grants the whole account. A service
   principal can hold exactly `Foundry User` on one account, and nothing else —
   one role definition, one account, no control-plane writes (§5.0).
2. **An API key cannot be rotated independently of full replacement.** Rotating
   it is `regenerateKey`, which invalidates every holder at once, with no overlap
   window. A client secret can be added as a second credential, rolled, and the
   old one removed.
3. **It does not appear in Entra sign-in audit.** Key-based calls appear nowhere;
   token-based calls are in the sign-in log with an app id. For a credential that
   is supposed to sit dormant and then work during an incident, "was it even
   tried" is the first question anybody asks.
4. **`disableLocalAuth: true` is only meaningful with a token credential.** With
   API-key auth in use the flag has to stay false, and the key path stays open to
   anybody who can read the secret.

**Where the identity comes from now, and why the secret is not with it.** As of
2026-12-10 the app registration, its service principal and its
`Foundry User` grant on the account are **Pulumi resources**
(`deploy-azure/runtime.ts`, §7.1 item 14, step 4c). The `client_id` and
`tenant_id` are stack outputs — `foundryRuntimeClientId` and
`foundryRuntimeTenantId` — because they identify the app and are not secrets.

The `client_secret` is **not** a stack output, and this is the part to read
before suggesting otherwise. A credential the stack creates is a credential in
`organization/azure/main`'s state file, and §7.1 item 9 gives the preview
service principal `Reader` on `rg-foundry` plus a read of the `azure` state
prefix. **State readability must not become secret readability.** So the split
is: the stack owns the identity and ends at the non-secret identifiers; the
engineer mints the client secret in Entra, on the app registration the stack
created, and writes all three values into `bifrost/gateway` by hand.

**Why the stack does not even *observe* the secret.** `runtime.ts` sets
`ignoreChanges: ["password"]` on the app registration. Without it the program's
unconfigured `password` block would plan to *remove* whatever credential the
portal minted, and an apply that silently deletes the runtime credential is an
outage with no deploy to blame — the failure shape §7.3 describes. With it, the
credential is not Pulumi's to see, a session that adds a second one during a
rotation does not make an apply want to remove it, and §7.3's rotation reads the
way it now does.

**That reasoning is tested in the unit sense and unobserved in the command
sense, as of 2026-12-10.** `runtime.test.ts` pins the absence of a `password`
block and the presence of the ignore, so the program cannot quietly change shape.
What has not happened is the observation that settles it: a `pulumi preview` on
`organization/azure/main` run **after** the real secret was minted, reporting no
changes. That check belongs to step 4c's acceptance and step 6's, and neither
has been run, because this repository has no `pulumi` binary — previews for the
stack arrive at the next `deploy-azure` apply or with step 8's PR previews,
whichever is first. Until one of those reports it, the claim that an apply will
not plan to remove the hand-minted credential rests on the mechanism and its
test, and §7.3 and §11 say the same rather than speaking as though the check had
passed.

**That hand-write is the current state of the world, not the destination.** A
safe way to get a minted secret from Entra to `bifrost/gateway` without it
touching state or a terminal is being built elsewhere, and **it is not in this
step**: step 4c adds the identity and the outputs, and adding a half-built
path here — a dormant workflow, a TODO in the program, a resource that would
mint it — would be the thing this paragraph exists to rule out. Until that
machinery lands, the operation is the manual one §7.3 and step 6 describe.

**Endpoint: a literal in `config.json`, not a secret.** `azure_key_config.endpoint`
is a `SecretVar` (`core/schemas/account.go:804-815`) and accepts a plain string,
so the public hostname belongs in the reviewed file beside
`network_config.base_url`, not in the gateway secret. Only the three credentials
go in the secret. This also keeps the byte budget down (§8).

**A Fargate task has no Azure managed-identity path, so the credential is
stored.** That is the honest statement, and it has a price: a rotation
obligation, a cold-start failure mode, and a new secret to account for.

*Is that avoidable?* **No, not without building a credential broker.** Worked
through so the answer is auditable rather than assumed:

- Bifrost's Azure adapter supports four authentication paths, in this precedence:
  the client-secret triplet, a token on the request context, an API key, and
  `DefaultAzureCredential` when `value` is empty
  (`core/providers/azure/azure.go:108-183`). Only the first and third are
  reachable from a plain HTTP client.
- Entra **does** support workload identity federation for non-Azure workloads:
  issuer + subject + audience `api://AzureADTokenExchange`, exactly what GitHub
  Actions uses for item 6. So the federation *mechanism* exists.
- `azidentity`'s `WorkloadIdentityCredential` reads `AZURE_FEDERATED_TOKEN_FILE`
  — a file someone else keeps fresh, which is what a Kubernetes service-account
  projection does. **Nothing on Fargate rotates that file**, and Entra access
  tokens last about an hour while the Bifrost process runs for days.
- AWS now offers the other half: `sts:GetWebIdentityToken` mints a 60–3600 s
  signed JWT from an AWS identity for exactly this kind of exchange, which means
  the task role *could* present a verifiable identity to Entra.
- But Bifrost has no hook to call it and refresh the file, and the
  `DefaultAzureCredential` path is reached only when `value` is empty and no
  client secret is set — where it would first probe IMDS, fail, and then consult
  the file. A sidecar that refreshed the file would be a bespoke credential
  broker in the inference path, unexercised by upstream and by us.

**So: a stored client secret, and a named rotation obligation.** The thing that
would change the answer is upstream support for an asserted-token credential
source (or an ECS-native projected token), and neither exists at the pinned
tag. This is recorded so the next session does not re-open it as an idea.

**Exact names and where they are written.** Using the existing mechanism, not a
new one:

| Name | Written by | Pinned by |
|---|---|---|
| `AZURE_TENANT_ID` | `fill-secrets.sh`: `HUMAN_KEYS` **and** the `collect_human` call | `GATEWAY_SECRET_KEYS` ([`ecs.ts:369-375`](../deploy-workbench/ecs.ts)) and its literal ([`ecs.test.ts:585-591`](../deploy-workbench/ecs.test.ts)) |
| `AZURE_CLIENT_ID` | same | same |
| `AZURE_CLIENT_SECRET` | same | same |

**Six places change, and two of them are the easy ones to miss — so easy that
this plan missed both in its early drafts.** `HUMAN_KEYS` is only the
*allow-list* for `--env-file` parsing
([`fill-secrets.sh:287-290`](../deploy-workbench/bifrost/fill-secrets.sh)). What
the script actually prompts for and writes is the hard-coded argument list at
`collect_human` ([`:535`](../deploy-workbench/bifrost/fill-secrets.sh)).
Extending only `HUMAN_KEYS` leaves the tests green — `config.test.ts` reads that
array and `ecs.test.ts` checks its own pinned literal — while the script never
writes the keys, the preflight check then fails the step 5 deploy
(`missingSecretKeys`, `preflight-secrets.ts:565-598`), and the failure arrives
as a red apply rather than as a red suite. So the six places are:

1. `GATEWAY_SECRET_KEYS` gains the three names (`ecs.ts:369-375`). ECS then
   resolves them from `bifrost/gateway` into the container's environment.
2. `fill-secrets.sh`'s `HUMAN_KEYS` gains the three (they are human-supplied, and
   never taken from argv — the comment at `:55-56` says why).
3. `fill-secrets.sh`'s `collect_human` call at `:535` gains the three. Step 5
   adds the test for it (§9), which the repo's existing stub harness makes
   possible — an earlier draft said nothing could cover this, and that was
   wrong.
4. `ecs.test.ts:585-591`'s literal gains the three, or the suite fails on the
   pinned list.
5. `REQUIRED_KEYS` (`:68-77`) gains the three. The list is what `--check` and
   the required-keys sweep treat as mandatory (`:407-420`), so leaving them out
   would let a secret that has never held an Azure key pass `--check` — and
   `--check` is the thing somebody runs before a deploy. Add them and `--check`
   exits non-zero until they are written, which is the correct direction: the
   same failure `missingSecretKeys` gives at the apply, surfaced earlier.
6. **`fill-secrets.test.ts`'s fixtures and counts move with it**, and the plan
   missed this until a review round found it. The test runs the real script
   against a stub `aws`, and its `GATEWAY_KEYS` fixture
   ([`:80-86`](../deploy-workbench/bifrost/fill-secrets.test.ts)) has no
   `AZURE_*` entries. Adding them to `REQUIRED_KEYS` makes `--check` report
   three unset keys, so the "every required key is present" cases stop returning
   0 and the `Still unset (1)` / `Still unset (5)` counts at `:179` and `:189`
   change. Step 5's "npm test green" acceptance is unachievable until this file
   changes, which is why it is a place in the list rather than a footnote.
   It should also gain the case asserting `--check` exits non-zero when the Azure
   keys are absent, since that is the behaviour item 5 relies on.

`config.test.ts:326-345` then needs nothing: it requires every `env.NAME` in
`config.json` to be one `fill-secrets.sh` declares or one the task definition
supplies, and it reads `HUMAN_KEYS` from the script rather than carrying a copy
(`:229-235`). So item 2 is what makes the config reference legal, and item 3 is
what makes it *exist*.

`CLIENT_SECRET` is the one value that must not be in `config.json`: it is
`env.AZURE_CLIENT_SECRET`, resolved by the task at start, exactly like
`FIREWORKS_API_KEY`.

### 7.3 Rotation: the trap, and the decision

**The trap, concretely.** The credential is read when the task starts. Rotating
the client secret changes no `config.json`, registers no new task revision, and
moves no SSM parameter — so the running task keeps working on the old secret
until something restarts it, and the *first cold start* after the rotation is an
outage with no deploy to blame. This is the same shape as the 2026-11-02 Postgres
event that produced `password_command`
([`pg-password.sh:1-20`](../deploy-workbench/bifrost/pg-password.sh),
[`bifrost-gateway.md`](./bifrost-gateway.md)): a credential rotated behind a
process that had already read it.

The difference, and it is not a small one: Postgres could be fixed by reading the
password per connection. **Bifrost's Azure adapter has no equivalent** — there is
no command hook for a provider credential, and adding one is upstream work.

**Decision: rotation puts `--force-new-deployment` into the runbook, and it is
the recommended lever.** The gateway is a single Fargate task with a
stop-before-start rollout (`minimumHealthyPercent: 0`), so a forced deployment is
a restart measured in a minute or two — the exact cost the sizing change already
pays ([`bifrost-gateway.md`](./bifrost-gateway.md), "Sizing was raised on measured
CPU"). A planned one-minute restart in a window somebody chose is strictly better
than an unplanned one at the next cold start.

**What one rotation is, now that the app registration is stack-owned — added
2026-12-10.** The *procedure* is unchanged and the *ownership* of the app is not
part of it, which is worth saying because it looks as though it should be. The
app registration's lifetime is Pulumi's; the secret's is not. So a rotation is
still three acts in this order:

1. **Append a credential in Entra** on the app registration `deploy-azure/runtime.ts`
   creates — `az ad app credential reset --id "$CLIENT_ID" --append` (or the
   portal's *Certificates & secrets → New client secret*), which leaves the
   existing one valid. This is the overlap window, and it is the whole point of
   a client secret over an API key (§7.2 reason 2). The command prints the secret
   once and **not** its `keyId`, so read that from
   `az ad app credential list --id "$CLIENT_ID"` — the runbook has the command.
2. **Write the new value** into `bifrost/gateway` through `fill-secrets.sh
   --force` and force the task, exactly as before.
3. **Delete the old credential** once the smoke call passes — by its
   `keyId`, not "the oldest", so a rotation run twice does not delete the wrong
   one.

**`ignoreChanges` is what keeps an apply from reverting a hand-minted secret,
and it is why step 1 does not need a Pulumi change.** Before step 4c the app
registration was not in state at all; now it is, and a program that declared no
`password` block would plan to remove every credential the portal holds — on the
next apply, presumably days after the rotation, as a diff nobody connected to it.
`runtime.ts` ignores the property, so appending and deleting credentials is an
operation Pulumi neither sees nor reverts. **Anything that touches credentials on
this app must stay outside the stack**: a `password` block, a
`azuread.ApplicationPassword`, or a `rotateWhenChanged` wiring are all the same
mistake, and `runtime.test.ts` pins their absence.

**The rotation above has never been run end to end, and the check that proves
`ignoreChanges` works has not been run either — as of 2026-12-10.** Both
statements are about the same gap and it is worth being exact about what is
missing, because a plan that overstates this is a plan whose next reader trusts
a procedure nobody has exercised:

- **No rotation has been carried through this section's three acts** against the
  live gateway. The ordering is believed correct from the repository — the
  credential is built when the task starts (`NewAzureProvider` constructs the
  clients at boot and `getOrCreateAuth` is what reaches
  `azidentity.NewClientSecretCredential`), `fill-secrets.sh --force` is the only
  path that rewrites an existing key, and `--force-new-deployment` is what rolls
  the task — and the failure it guards is understood. Understanding a failure
  mode is not the same as having survived one, and `runbooks.md` says the same
  where an operator will meet it.
- **`pulumi preview` on `organization/azure/main` has not been observed to
  report no changes after a secret was minted.** That observation is the whole
  proof of `ignoreChanges`: the mechanism and the unit test that pins the absence
  of a `password` block are tested, the command's verdict on a real state file
  is not. It arrives at the next `deploy-azure` apply, or when previews are wired
  for this stack in step 8 — whichever is first. Until then the claim in this
  paragraph and in §11 is **unproven in practice**, which is why both say it.

The undecided half is unchanged by that: a credential exists and works (§7.2), a
rotation is not rehearsed, and the first real rotation is the rehearsal.

The trap itself is unchanged and so is the lever: the credential is read at task
start, so **writing the secret without `--force-new-deployment` is the silent
failure** — nothing rolls, `--check` passes, and the outage arrives at the next
cold start. The order inside the runbook (secret first, then forced deployment)
is deliberate: the new secret is valid before the task that reads it starts, and
the old one is still valid until step 3.

The alternative — "rotation is not performed, the secret is set once and lives
until something forces it" — is defensible for a dormant fallback and it is
**rejected**, because it is the failure mode this repository writes plans about:
everything green, and the thing that was supposed to work when needed is the
thing that did not. If a reviewer prefers it, the plan needs the sentence "we
accept that this credential may be expired at the moment of first use" written
down and a pre-flight step in the fallback runbook that proves the credential
works *before* it is needed.

Either way, the fallback runbook (§9 phase 4) starts with a **smoke test**, not
with a routing change: mint nothing, call one Azure model with the hand-minted
key, and only then point anything at it.

## 8. Phase 0: take the boot config off the 4 KiB ceiling

The Azure provider block does not fit. That is the short version, and it is worth
being precise about why, because the earlier research treated it as "fit by a
hair or pay for Advanced" and the arithmetic says neither.

### 8.1 The current path, exactly

- `BIFROST_CONFIG` is an SSM `String` parameter named `/bifrost/config`
  (`ecs.ts:756-757`), created with `type: "String"` and **the file's bytes
  verbatim** (`value: bifrostConfig`, `ecs.ts:1605-1613`), then injected as a
  `secrets` entry and written to `/app/data/config.json` by the container's entry
  point (`ecs.ts:1855-1862`, `:1118-1165`).
- Standard tier holds 4,096 bytes: `BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES`
  (`ecs.ts:769`). `config.json` is **3,604 bytes**, so **492 bytes** of headroom,
  asserted by exact equality at
  [`ecs.test.ts:1877-1881`](../deploy-workbench/ecs.test.ts).
- The ceiling is not theoretical: the file was 4,085 bytes — 11 bytes under —
  until three alias descriptions moved out into
  [`bifrost-fireworks-model-metadata.md`](./bifrost-fireworks-model-metadata.md)
  on 2026-11-10 (`ecs.ts:736-745`).

**Measured, not estimated** (I built each variant from the committed file and
counted bytes):

| Variant | Bytes | Headroom |
|---|---|---|
| Today | 3,604 | 492 |
| + Azure block, Entra triplet, **one** deployment | 4,061 | **35** |
| + the same with **three** deployments | 4,114 | **−18** |
| + the same with **five** deployments (§5.2's mapped list) | 4,178 | **−82** |
| + Azure block with an API key instead of the triplet, one deployment | 3,933 | 163 |

**Superseded for the current state:** the parameter is on the Advanced tier
since step 1, and the file is 4,952 bytes on 2026-12-16 (3,240 bytes of headroom
under 8 KiB) with two specialised decisions deployments in the Azure key
(`decision-1-1` and `gpt-6-luna-decisions`, the latter aliased to the
`gpt-6-luna` deployment). The table above is the measurement that
drove step 1; it is kept as the reason the tier changed.

So "fit by a hair" is available only for a *single* deployment. The model set
this plan proposes does not fit at all, and a fallback with one model is not a
fallback — §5.4 already says the classes that matter most have no Azure
destination, so a one-deployment Azure entry buys almost nothing.

**The other config blobs, checked because the question was asked:**

| Blob | Where | Size / limit | Shares the problem? |
|---|---|---|---|
| `/bifrost/config` | `ecs.ts:756`, standard tier | 3,604 / 4,096 | **Yes** — this is the one |
| `/bifrost/vk-mint-template` | [`governance-parameters.ts:60`](../deploy-workbench/governance-parameters.ts) | 1,047 on disk, **788 published**, / 4,096 | **No, but not for the obvious reason.** It is published *minified and comment-stripped* by `parameterValue` (`:103-125`), so the number that matters is 788. The azure entry landed 2026-12-15 and pushed it from 628 to 765; the `gpt-6-luna` entry on 2026-12-16 pushed it to 778, and the rename of its served name to `gpt-6-luna-decisions` pushed it to 788. Nowhere near |
| `/bifrost/governance-overrides` | `governance-parameters.ts:63-64` | 3,620 on disk, **2 bytes published** (only a `$comment`), / 4,096 | **No.** The published form of the empty document is `{}`; the 3,620 bytes are the explanatory comment, stripped at publish (`:88-111`). Real pressure here is per-person overrides, which is a separate budget with its own working figure of 3 KiB (`governance-parameters.test.ts:706-716`) |
| `pulumi-state-config-passphrase`, `/group-sync/pairs` | `deploy-workbench/deploy.sh:100`, `deploy-infrastructure/group-sync-lambda.ts:227` | tiny | No |

So exactly one document is against the ceiling, and the reason the governance
pair is not is worth carrying into the decision: **they are minified at publish
and `config.json` is not.** That is not a coincidence to preserve, it is a lever
(§8.2, option E).

### 8.2 The options

| Option | Headroom | Cost | What it adds | Verdict |
|---|---|---|---|---|
| **A. SSM Advanced tier** | 8 KiB | ~$0.05/parameter/month plus API charges | Nothing. Same name, same type, same value, same reader, same injection | **Recommended** |
| **B. S3 object fetched at boot** | effectively unbounded | ~$0 | A fetch in the entrypoint, a new `s3:GetObject` grant on the **task** role (today the entrypoint reads an injected variable resolved by the *execution* role), and the same change in the reconciler Lambda | Viable, and what to do if 8 KiB is ever crossed |
| **C. Secrets Manager** | 64 KiB | ~$0.40/secret/month plus API | Rotation hooks we do not use, and a second credential container for a document that is in git | Rejected — it buys policy we do not want (the file holds no secret by construction, `ecs.ts:721-725`) |
| **D. AWS AppConfig** | large, validated, staged | AppConfig feature charges | A whole deployment strategy, validators and a new SDK path for one JSON document | Rejected — more machinery than the problem |
| **E. Minify the published value** | +1,071 (2,533 total) | 0 | Nothing, but it breaks `describe-parameter` as a way to read the reviewed file (`ecs.ts:731-734`) | Rejected alone, and worth knowing it exists |
| **Bifrost's own `config_store`** | n/a | n/a | — | **Not a candidate, confirmed.** It stores *governance* state (providers as the running gateway knows them, virtual keys, budgets), which is knowledge the gateway accumulates, not the boot file it must be told. The digest and the reconciler exist precisely because those are two different things (`docs/bifrost-reconciler.md`, "The split") |

**Recommendation: option A, SSM Advanced tier.**

The reasoning, in the order it should be weighed:

1. **It is one field and one test.** `tier: "Advanced"` on the parameter
   (`ecs.ts:1605-1613`) and `BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES` becomes
   8,192 with a new exact-headroom assertion. No reader changes: the ECS agent
   resolves an Advanced parameter exactly as it resolves a standard one, the
   reconciler's `ssm:GetParameter` is unchanged, and the reference in
   `secrets[].valueFrom` is still an ARN.
2. **It adds no runtime dependency.** Option B puts the first *container-side*
   network call into container start. Today the entrypoint writes a variable ECS
   already resolved, so a boot needs no network beyond what the agent does
   before the container exists. Trading that for headroom we will not use for
   years is a bad trade — and the failure mode is "task cannot start", which is
   an outage rather than a degraded feature.
3. **It is honest about what it is.** This moves the cliff; it does not remove
   it. 8 KiB holds the Azure block (4,178 measured) with ~3.9 KB to spare, which
   is several more providers. The plan says "moved", not "solved", and the test
   keeps the same exact-headroom shape so the next crossing is a red suite
   instead of a failed apply.
4. **The cost is a rounding error and it is visible.** A few cents a month, on a
   bill the org already reads. Option B saves that and costs a network path.

**And the reason to reject E, since a reviewer will raise it:** minifying would
fit the whole thing today and costs nothing, but the parameter's readability is
an operational property the repo deliberately keeps — *"`describe-parameter`
stays a way to see what the gateway is actually running with"* (`ecs.ts:731-734`).
Making the deployed document unreadable to save bytes, in the same change that
adds a provider, is the wrong direction. If the ceiling is ever crossed again,
B is the answer, not E.

### 8.3 What the migration touches, and the failure mode it can hide

This is the part that can go quietly wrong, so it is a list rather than a
paragraph:

1. **The boot/live split and the digest.** `BIFROST_BOOT_ONLY_PATHS`
   (`ecs.ts:820-826`) and `BIFROST_LIVE_PATHS` (`:846-857`) partition every leaf
   of the file, enforced at build time
   ([`ecs.test.ts:1522-1541`](../deploy-workbench/ecs.test.ts)). The digest
   (`bifrostConfigVersion`, `ecs.ts:1085-1095`) hashes only the boot-only leaves
   and is what registers a new task revision when one changes — because
   `secrets[].valueFrom` names an ARN, and **an ARN does not change when the
   value does** (`ecs.ts:860-914`).
2. **The reconciler's convergence.** `liveConfigDesiredState` reads the same file
   to work out which live fields to `PUT`, and it *does not create providers*:
   a provider the running gateway lacks is reported as `not-present` and skipped
   (`config-convergence-core.ts:154-172`, `:646-657`).
3. **The tests that pin bytes.** `ecs.test.ts:1860-1882` (the 492), and
   `governance-parameters.test.ts:685-716` (which asserts the governance limit
   *equals* `BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES`, `:690-693`) — so
   changing the constant changes that test's meaning too, and the two documents'
   limits are no longer the same number.
4. **`fill-secrets.sh`** — not the config, but its sibling secrets carry the same
   cold-start property (§7.3).
5. **The task definition's references** (`ecs.ts:1846-1862`, `:1605-1613`).
6. **The reconciler Lambda's read** of `/bifrost/config`
   ([`vk-janitor-handler.ts:851`](../deploy-workbench/bifrost/vk-janitor-handler.ts))
   and its grant (`bifrost-vk-janitor.ts:288-296`, `:364`).

**The failure mode to name, because it is silent in every direction:** a config
change that updates the store and never reaches the running gateway, while every
check stays green. That is what happens if a leaf is unclassified — the digest
treats unclaimed leaves as *live*
([`ecs.ts:1029-1033`](../deploy-workbench/ecs.ts)), the reconciler refuses the
section it cannot converge, and the parameter changes under a task that never
restarts. The suite is the only thing that catches it, which is why the split is
asserted rather than documented.

**In option A this failure mode is unchanged** — that is the strongest argument
for A and should be stated as one: the migration moves no leaf between lists, so
the classification work the Azure provider needs (§9 step 5) happens once, in
the change that adds the provider, rather than twice.

### 8.4 One PR or two, and the ordering consequence

**Recommendation: one PR, and understand that it is one-way.** The usual
argument for expand/contract is that the old and new mechanisms must coexist
during a rollout; here there is nothing to coexist. An Advanced-tier parameter
has the same name, the same type, the same value, the same injection and the
same reader as a standard one, so one PR changes the tier, the constant, the
assertion and the comment together, and a split would only disable the
exact-headroom assertion for the window between two PRs.

**What that costs is a rollback, and the first draft of this plan claimed one it
does not have.** SSM does not downgrade an Advanced parameter to Standard in
place — the documented route back is to delete and recreate it — which means:

- `pulumi preview` on a revert either fails or plans a *replacement* of the
  fixed-name `/bifrost/config`. The task definition's `secrets[].valueFrom` and
  the janitor's read grant both name that parameter, and a parameter that is
  absent while a task starts is a task that cannot resolve its config — the
  outage §8 names.
- Once the Azure block lands and the file passes 4,096 bytes, recreating it as
  Standard is rejected outright. At that point there is no rollback at all, only
  a forward fix.

So "revert. Nothing has migrated." is withdrawn. Phase 0 is a **one-way door**
and the plan says so: it merges with the file still under 4 KiB, where
delete-and-recreate would work in principle, and after that the way back is
forward. This is an argument *for* doing it first, not against: the same change
made later, under pressure, with a config that must fit Azure, has no safe
revert at all.

**Portal** to confirm the downgrade behaviour against the live API before the
first apply — I could not confirm it from the documentation, and the point about
a file over 4 KiB holds either way.

If a reviewer prefers option B, that *is* two PRs and it should be: PR 1 writes
the object and boots from it while still writing the parameter (expand, no
behaviour change, rollback = revert); PR 2 removes the parameter and the
injection path (contract). The reason the same split does not help A is that A has
no second mechanism to expand into.

**The ordering consequence, which is the point of doing this first.** With 8 KiB
available, the Azure provider block has no byte budget worth a decision: 4,178
measured against 8,192. So **two of the research's landmines collapse into one**:
the 4 KiB ceiling stops being a design constraint, and the boot/live
classification becomes the only thing in `config.json` that can bite. §9's step 5
therefore carries one genuinely dangerous change (classification) instead of two.

## 9. Implementation plan

One step per pull request — except step 6, which has none (§9 explains how its
status is recorded). Ten steps, and two phases are split on purpose. Step 4b was
added on 2026-12-04 rather than reopening 4, which is merged, and step 4c on
2026-12-10 for the same reason — 4, 4b and the 2026-12-09 gate lift have all
applied, and reopening a merged step would relabel work that is already done.
Phase 1 is steps 2 and 3 because `deploy/` has to apply before the workflow that
assumes it exists. Phase 3 is steps 5 and 6 because the provider has to be
provably unreachable before the credential is real.
Both splits exist for the same reason — nothing orders two workflows that fire on
one merge — and each is explained where it happens. A PR names this plan and its
step in its body, each on its own line:

```
Plan: docs/foundry-backup-provider.md
Step: 3
```

Status is derived from those PRs and is never written back into this document
(decision 11 of [`plan-gated-merges.md`](./plan-gated-merges.md)). Note that any
PR touching `docs/` cannot be bot-approved (case 4), which is the correct
behaviour for a plan that changes what the plan says.

**Phase 0 — the config store ceiling. `deploy-workbench/` only.**

1. **Raise `/bifrost/config` to the Advanced tier.** `tier: "Advanced"` on the
   parameter; `BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES` split into a
   standard-tier constant the governance pair keeps and an 8,192 ceiling this
   parameter gets; the exact-headroom assertion recomputed;
   `governance-parameters.test.ts:690-693`'s equality loosened to the
   standard-tier constant it actually means; the comment blocks in `ecs.ts` and
   `bifrost/README.md` corrected.
   **Acceptance:** `npm test` green; `pulumi preview` for the workbench stack
   shows the parameter's `tier` changing and **no** task-definition replacement,
   because no boot-only leaf moved; the apply succeeds and
   `aws ssm get-parameter --name /bifrost/config` returns the same value;
   `describe-parameter` still shows the reviewed file verbatim.
   **Rollback:** there isn't one, and §8.4 says why — SSM does not downgrade in
   place. Reverting plans a replacement of the fixed-name parameter, and the
   janitor's grant and the task's `valueFrom` both name it. The merge is safe
   because the file is still under 4 KiB and the value is unchanged; after the
   Azure block lands it would not be. Treat it as a one-way door and say so in
   the PR body.

**Phase 1 — identity and an empty stack. No Azure resources yet.**

**Two steps, and the split is not stylistic.** `deploy.yml` applies
`ci-roles/policies.ts` and nothing sequences it against a new workflow that
fires on the same merge. One PR would race the role's apply against the job that
assumes it, and the loser gets an S3 `AccessDenied` that reads like a code
fault. So `deploy/` lands and applies first — the grant-then-consumer rule from
[`workbench-account.md`](./workbench-account.md), "Apply ordering between
workflows" — and the consumer lands once it is applied.

2. **The scoped AWS role, and nothing that uses it.**
   `opsWorkflowTrust("deploy-azure.yml")` extended to admit the environment
   subject beside `OPS_MAIN_SUBJECT`, and permissions
   `...pulumiBackendStatements("azure")` and nothing else, in
   [`ci-roles/policies.ts`](../deploy/components/ci-roles/policies.ts).
   **Acceptance:** merged, `deploy.yml` applied, and
   `aws iam get-role --role-name <the new role>` shows the trust with both
   subjects and the inline policy with exactly the azure state paths — **and,
   after step 4's indented amendment below, one more statement.** Nothing has run
   against it, because nothing can yet.

   **Amended 2026-12-04:** this role gains one more statement later, in step 4
   and in its own PR — `s3:GetObject` on the workbench stack file, so the
   account's network ACL can name the NAT's live address instead of a copy in a
   repository variable. Grant first, consumer second, for the same
   nothing-orders-two-workflows reason this step exists.

   **Rollback:** delete the role. Nothing uses it.

3. **The project and its workflow, now that the role exists.** `deploy-azure/`
   with `Pulumi.yaml`, `deploy.sh` copied from the workbench shape,
   `.github/workflows/deploy-azure.yml` with the `azure-deploy` environment,
   and `@pulumi/azure-native` added. The stack contains one output (the
   resolved subscription id) and no resources.
   **Acceptance:** the workflow runs on `main`, exchanges the GitHub token for an
   Entra token, logs in to Pulumi's S3 backend, and `pulumi up` succeeds having
   created nothing. A second run succeeds and is a no-op. Deliberately breaking
   the subject (one character) produces a token-exchange failure, which proves
   the credential is real rather than tolerated.
   **§7.1 items 5–7 must be live before this merges**: the app
   registration, the federated credential and the `azure-deploy` environment.
   **Rollback:** delete the workflow and the federated credential. No Azure
   resource exists.

**Phase 2 — the account, one deployment, and the policy that bounds them.**
*(Superseded in part: the stack now creates the two specialised decisions
deployments in `FOUNDRY_DEPLOYMENTS`, `decision-1-1` and `gpt-6-luna`; the step's
text below is the plan as written.)*

4. **`utils/foundry-models.ts` + the encapsulation.** The model module with one
   entry (the `covered` class that is most certainly deployable — `gpt-6.2-sol`),
   the account component with `disableLocalAuth: true`, `customSubDomainName`,
   `networkAcls` restricted to the NAT EIP with `defaultAction: Deny`, SKU `S0`,
   and the deployment at `GlobalStandard` with its capacity. **The Policy
   assignments are not in this stack and are not part of this step** — they are
   §7.1 item 4, deferred on 2026-12-04 (§3.2a). The reasons they are not the
   stack's to own survive that deferral: the deploy SP holds `Cognitive Services
   Contributor` on the resource group, which cannot create
   `Microsoft.Authorization/policyAssignments`, and §12.4 leaves the residual —
   that the identity applying a policy can remove it — as an open decision.

   **Acceptance:** `pulumi up` green; the account exists with
   `disableLocalAuth: true` and a `networkAcls` whose `defaultAction` is `Deny`
   with one `ipRules` entry; `pulumi preview` on a second run reports no
   changes; and, once the change that lifts the gate has applied, the
   `gpt-6.2-sol` deployment exists on `GlobalStandard` at `capacity: 250` —
   250,000 TPM — read back with
   `az cognitiveservices account deployment show -n gpt-6.2-sol -g rg-foundry
   --account-name goodparty-foundry`, not inferred from a green apply. The
   egress address is resolved from `organization/workbench/main`'s
   `natEgressIp` output through a `StackReference` — **corrected 2026-12-04**;
   it was a repository variable for one merge, and a variable is a copy that goes
   stale the moment the NAT is recreated. This is the exception
   `docs/workbench-account.md` "Cross-project dependencies" allows: a value that
   genuinely moves. The cost is stated in the workflow header and is real —
   `deploy-azure` now needs the workbench stack applied at least once, because
   Pulumi resolves no dependency across stacks and reads that state directly.
   The role therefore gains one read-only grant on the workbench stack file
   (`Sid: PulumiWorkbenchStateRead`) and no write on it.

   **The account was created as classic Azure OpenAI, and that is the correction
   §5.0 records (2026-12-04).** Step 4 shipped `kind: "OpenAI"`, so the account
   applied cleanly and could deploy only the Azure OpenAI family. Every
   non-OpenAI row in §5.2 was undeployable on it, which the catalogue does not
   say and the resource type does. Step 4b is the flip; the acceptance checks
   below were all satisfied by an account that could not serve most of §5.2, so
   "the apply succeeded" was not the same claim as "the account can serve what
   §5 promises".

   **The deployments were gated, and that is a correction (2026-12-04), lifted
   2026-12-09.** They are created only when `azure-native:createDeployments` is
   true, which the workflow sets from a committed `AZURE_CREATE_DEPLOYMENTS`,
   not a repository variable. The flag was introduced with the value `"0"`: this
   workflow applies automatically, and a deployment that a Tier 0 subscription
   refuses (§3.2b) would have left `main` red on every merge for a reason no code
   change fixes. The account — its ACLs and `disableLocalAuth` — is the
   security-relevant half and was created either way. **The tier moved to Tier 1
   on 2026-12-07, so the flag is `"1"`, and the merge that set it is the apply
   that creates the `gpt-6.2-sol` deployment.**

   **The capacity came with it.** `DEPLOYMENT_CAPACITY_TPM_THOUSANDS` was `1`
   while the pool was unreadable, deliberately small so the apply would fail with
   the quota error rather than a second, confusing capacity error. The same
   change raised it to `250` — units of 1,000 TPM, so the whole 250,000 TPM that
   Tier 1 allocates to this model on `GlobalStandard`. The file carries the
   reasoning; the short version is that `GlobalStandard` bills per token
   consumed, so an allocation that goes unused costs nothing.

   **The deployment was the part that could fail on quota, and that risk is
   gone.** On a Tier 0 subscription the account created and the deployment was
   refused (§3.2b); that is the failure mode a future subscription in the same
   position still has, and it is no longer this one's. The ACLs are the
   security-relevant half and they never depended on quota.

   **What is deliberately not asserted here: that a call succeeds.** After this
   step the only identity in the subscription is the deploy SP, holding a
   control-plane role that cannot make an inference call, and the runtime SP and
   its `Foundry User` grant are §7.1 item 14 — step 4c creates
   the identity, and step 6 is where it gets a secret and proves the allow.
   A positive-path check would need a data-plane identity with a credential that
   does not exist yet, so the **positive half moves to step 6**, where a real
   credential and a hand-minted key exist. That leaves this step proving the
   denial (no local auth, and a default-deny network ACL) and step 6 proving the
   allow, which is the honest split rather than a check that would silently pass
   by failing.

   **Rollback:** `pulumi destroy` in the new stack. It removes the account, its
   deployments and anything else in the stack — and **not** the resource group,
   which is the human's (item 3). Deleting the resource group is a separate
   `az group delete`, deliberate and by hand, and the runbook says so: a
   destroy that silently left a billable account behind would be worse than one
   that leaves an empty group.

4b. **The resource type: classic Azure OpenAI becomes a Foundry resource.**
   Added 2026-12-04, after step 4 applied, and it is the smallest step in this
   plan with the largest effect on what the account can do.

   **Amended 2026-12-04: this step's original text forbade what the last two
   paragraphs now do, deliberately.** The earlier draft made the identity's
   Foundry role a runbook step and said the PR must not perform it. That is
   reversed here, and the reversal is the point of the amendment: the assignment
   is now a declared resource of the stack, and the human act moved to the
   deploy SP's conditional grant, which is a different grant made once rather
   than a step per rebuild. §5.0 carries the argument and §12.4 records the
   decision.

   Three Pulumi inputs in `deploy-azure/foundry.ts`, all in place:
   `kind: "AIServices"`, `identity: { type: "SystemAssigned" }`, and
   `properties.allowProjectManagement: true`. §5.0 carries the reasoning, the
   preserved-state list and why the portal banner is not the way to do it.

   **The identity's role assignment ships with it, and needs a human grant that
   is not in this PR.** The stack declares an `azure-native` `RoleAssignment` of
   Foundry Owner to `account.identity.principalId` at `rg-foundry`, so the
   assignment is a reviewed resource a rebuild reproduces (§5.0). What makes it
   work in CI is an Azure-side grant to the deploy service principal —
   `Role Based Access Control Administrator` at `rg-foundry`, ABAC-conditioned
   to the Foundry Owner role definition — made once by a human and recorded in
   §7.1, *including the exact command*. **It is a prerequisite of the merge:**
   without it the first `main` apply fails closed with `AuthorizationFailed`.

   **Acceptance:**

   - `pulumi preview` shows an **update** on the account and **no replacement**;
     anything else means an input is replace-on-change and the step stops.
   - after the apply, the portal shows the resource type as **Foundry** (not
     "Azure OpenAI"), and `pulumi stack output foundryIdentityPrincipalId`
     prints the same id as the account's Identity blade.
   - the account keeps its endpoint and its `ipRules` entry: the network ACL is a
     preserved property, and an allowlist that silently emptied would make the
     account unreachable at the network layer with a 403 that reads like a
     credential fault (§11).
   - `az cognitiveservices account show -n goodparty-foundry -g rg-foundry`
     with `--query kind` reports `AIServices`.
   - **The account's role assignment exists and is Pulumi's**: `pulumi preview`
     on the next run reports no changes, and `az role assignment list --scope
     /subscriptions/5a6b3a19-c607-4789-86ea-3c07d751956d/resourceGroups/rg-foundry
     -o table` shows `Foundry Owner` for the identity's principal id. The second
     half is the check that catches the role-definition-id drift: the id is
     built subscription-scoped (`/subscriptions/<sub>/providers/Microsoft.Authorization/roleDefinitions/<guid>`)
     because that is the form Azure reads back, and passing the tenant-root form
     made every later apply plan a replacement.
   - **The deploy SP's grant is a prerequisite, granted before the merge.**
     `Cognitive Services Contributor` covers the `kind` write but holds only
     `Microsoft.Authorization/*/read`, so the `RoleAssignment` needs its own
     grant: `Role Based Access Control Administrator` at `rg-foundry`,
     ABAC-conditioned to the Foundry Owner role definition and to
     `ServicePrincipal` recipients (§7.1 has the exact `az role assignment
     create`). **The PR does not perform it, and cannot** —
     it is a human bootstrap, and if it is skipped the apply fails closed with
     `AuthorizationFailed` on `roleAssignments/write` rather than skipping the
     resource. Running `deploy.yml` cannot substitute: that policy is an AWS IAM
     document and AWS IAM grants no Azure permission (§5.0).

   **The one control this step does not close, and it is now an accepted
   residual rather than an acceptance item.** The bootstrap condition pins the
   role definition and the recipient *type*, not the recipient *id*, so the
   deploy SP can grant Foundry Owner at `rg-foundry` to another service
   principal, including itself (§5.0). The re-run that would have pinned the
   ids with a `PrincipalId` clause — Microsoft's "constrain roles and specific
   principals" template — **is deferred by decision on 2026-12-10, not pending**,
   and §5.0 records what that leaves: a deploy SP that can mint a principal
   through its Graph permission, grant it Foundry Owner or `Foundry User`, and
   leave both behind. The compensating control the decision relies on is an
   Activity Log alert on `roleAssignments/write` at `rg-foundry`, which nothing
   in this repository declares and nobody has verified from it; §5.0 says so in
   as many words rather than implying the alert is in place.

   **What this step did not do:** no deployments. The account was then on a
   subscription with zero quota, as of 2026-12-04, so `createDeployments` was
   false and the catalogue sweep that picks the narrow set became a follow-up
   with the account at `AIServices` — the sweep could not be done before this,
   because the resource type refused the families it would have listed (§5.4).
   **The deployment landed in the 2026-12-09 change instead,** once the
   subscription's tier moved; the sweep is still the follow-up, and it is now
   blocked on Azure access rather than on quota.

   **Rollback:** revert the three inputs and apply. Microsoft documents rollback
   as available, gated on deleting projects and any non-OpenAI deployments first —
   which is not a constraint, because there are none of either: the only
   deployment that will exist, `gpt-6.2-sol`, is in the OpenAI family. The
   identity's role
   assignment goes with the stack on `pulumi destroy`; the deploy SP's own
   conditional grant is the human bootstrap's and is removed by
   `az role assignment delete`, deliberately.

   **Human-owned:** yes — `docs/` is owned, and `deploy-azure/` is de-owned, so a
   single PR touching both needs a human on `@thegoodparty/gp-contrib` anyway.
   That is why this is one PR rather than the plan's usual "plan first" shape.

4c. **The runtime identity becomes a Pulumi resource.** Added 2026-12-10. §7.1
   item 14 made Bifrost's app registration a portal act, and the engineer's
   judgement is that this is wrong for the same reason the account identity's
   role assignment was wrong: *"IaC is significantly less useful if manual steps
   are required."* This step declares it, and stops where the credential starts.

   **What the stack creates.** In a new module, `deploy-azure/runtime.ts`,
   following the shape `foundry.ts` already has — one component, stack config for
   the one name, `pulumi.interpolate` for ids assembled from values the stack
   already holds:

   - `azuread.Application` — the app registration, `signInAudience:
     AzureADMyOrg`, `preventDuplicateNames: true` so an existing registration of
     the same name is a failed apply rather than an object this stack silently
     adopts, and `owners: [<the deploy SP's object id>]` because
     `Application.ReadWrite.OwnedBy` only reaches objects the caller owns (the
     provider's own docs say so, §7.1);
   - `azuread.ServicePrincipal` — the enterprise application, also owned by the
     deploy SP, and the object a role assignment names. Its **`objectId`, never
     the app registration's**, is what the role goes on;
   - `azure.authorization.RoleAssignment` — `Foundry User`
     (`53ca6127-db72-4b80-b1b0-d745d6d5456d`, verified against Microsoft's
     built-in-roles page for AI + machine learning on 2026-12-10) at **the
     account's** ARM id, not the resource group's. The OpenAI-only
     `Cognitive Services OpenAI User` was the module's first choice and is the
     wrong one here: its data actions are
     `Microsoft.CognitiveServices/accounts/OpenAI/...`, and §5.0 made the account
     `AIServices` so that the non-OpenAI rows of §5.2 are deployable. `Foundry
     User` is `dataActions: ["Microsoft.CognitiveServices/*"]` with no
     `notDataActions` — one grant for every model family, and §5.0 records the
     two differences that are real rather than a relabelling.

   **What it deliberately does not create, and the reason is state.** No
   `password` block, no `azuread.ApplicationPassword`, nothing secret in an
   output. A credential the stack creates is a credential in
   `organization/azure/main`'s state file, and §7.1 item 9 gives the preview SP a
   read of that prefix — so state readability would become secret readability.
   The app registration carries `ignoreChanges: ["password"]` instead: without
   it, a program that declares no credential would plan to **remove** the one
   the engineer mints, and an apply that deletes the runtime credential is an
   outage with no deploy to blame (§7.3). **There is no automated path from
   Entra to `bifrost/gateway` in this PR** — the engineer writes the three values
   by hand, and the machinery to do it safely is being built elsewhere (§7.2).

   **The second provider, and what it costs.** `@pulumi/azuread` is a new
   devDependency. It is unavoidable rather than chosen: `azure-native` is the ARM
   API and an app registration is a Graph object (§7.1). The CODEOWNERS review is
   owed again and the answer is the same — devDependency, `npm ci --omit=dev`
   does not install it, the worker image's import graph is unchanged. **No second
   credential:** `deploy-azure/deploy.sh` configures `azuread:clientId`,
   `azuread:tenantId`, `azuread:useOidc` and `azuread:useCli` from the same app
   registration, the same two repository variables and the same OIDC token the
   existing provider already uses, and `.github/workflows/deploy-azure.yml`
   passes `AZURE_CLIENT_ID` to the script for it. The reuse was checked in the
   provider's source rather than assumed: `useOidc` sets
   `EnableAuthenticationUsingGitHubOIDC`, which reads the
   `ACTIONS_ID_TOKEN_REQUEST_*` variables Actions sets and requests its token at
   `api://AzureADTokenExchange` — the audience the existing federated credential
   pins. One app registration, one federated credential, one subject.

   **The two human bootstraps, and they block this merge.** Grant first,
   consumer second — the same rule as phase 1, applied twice in §7.1 item 8:
   the deploy SP's `Role Based Access Control Administrator` condition is
   **replaced** with one admitting both Foundry Owner and `Foundry User`
   (the existing assignment cannot be edited, so it is listed and
   deleted, then recreated), and `Application.ReadWrite.OwnedBy` is added to the
   deploy app registration and **admin-consented**. Exact commands, with the
   load-bearing clauses commented, are in §7.1. **The PR performs neither** —
   they are Azure and Entra acts by a human holding the tenant authority, and no
   Pulumi resource and no AWS policy can make them.

   **Acceptance:**

   - `npm test` green and `tsc --noEmit` clean, including the new
     `deploy-azure/runtime.test.ts`, which pins the two things that fail
     oppositely: the identity is declared, and **no credential material is**
     (no `password` block, no password resource, no `clientSecret`).
   - `pulumi preview` for `organization/azure/main` shows **three creates** and
     no update or replacement to anything already in the stack: the
     `azuread:index/Application`, the `azuread:index/ServicePrincipal`, and the
     `azure-native:authorization:RoleAssignment` scoped to the account's id.
     **It must not show** a change to the Foundry account, the existing identity
     assignment, the deployments, or anything in `rbac`: the runtime identity is
     additive. A preview that plans a replacement of the account is a signal that
     something in the new module reached into `foundry.ts`'s resources, and the
     step stops there.
   - After the apply, `pulumi stack output foundryRuntimeClientId`,
     `foundryRuntimeTenantId` and `foundryRuntimeServicePrincipalObjectId` all
     print values, and none of them is marked secret; the app registration exists
     in Entra at the display name the stack configured, with an empty
     *Certificates & secrets* list (the stack created no credential).
   - `az role assignment list --scope <the account's ARM id> -o table` shows
     `Foundry User` for the service principal's object id —
     read back, not inferred from a green apply. A second `pulumi preview` reports
     no changes, which is the check that the role definition id is
     subscription-scoped and does not drift.
   - **The second preview check, and it is the one that matters for §7.3:** with
     a client secret minted in Entra after the apply, `pulumi preview` still
     reports **no changes**. If it plans to remove a credential, `ignoreChanges`
     is not doing its job and the step is not done.

   **Rollback:** revert the module, apply, and the three resources go. The app
   registration goes with them — **including any client secret minted on it**, so
   a rollback after step 6 is the credential going dark, not just a code revert.
   `az ad app credential delete` on the minted credential first, a revert and an
   apply second, and `bifrost/gateway` back to the sentinel third (§7.3). The
   deploy SP's widened condition and the Graph permission are the human
   bootstrap's and are removed by hand.

   **Human-owned:** yes, twice over — `docs/` is owned, `deploy-azure/` is
   de-owned, and `package.json`/`package-lock.json` are owned for the
   technical-owner review. One PR anyway, for the reason step 4b gives.

**Phase 3 — the provider in the gateway, staged so the proof lands before the
reachable state. This is the phase that changes the two parity tests.**

The staging matters more than the steps, and an earlier draft of this plan got
it wrong: as a single PR it put a live Global Standard deployment, the real
`AZURE_*` credential, and an unproven enforcement claim together, with no spend
cap at all (and an unpriced deployment name exports `cost = 0`, §6.3). If the §2
trace is wrong — and §11 says it was read, not run — then every managed key
reaches Azure with no cap the moment the task is replaced, and the only recovery
is a revert that stops the one gateway task. Phase 3 is therefore **two steps** —
5 (the provider, provably unreachable) and 6 (the credential) — and 6 is the one
that makes Azure reachable. The Azure budget and its alerting are out of this
plan (see §11's cost section): the spend cap is *not* a prerequisite the ordering
turns on any more, so the phase rests on the negative test in step 5 rather than
on a budget existing first. **Do not read step 6 as authorised to go live until
step 5's acceptance has been run and captured** — with no budget in front of it,
the negative test is the only thing in the sequence standing between a wrong §2
trace and uncapped spend.

5. **The provider exists and is unreachable.** The Azure provider block in
   `config.json` carrying a **visibly fake, non-empty** credential — the
   deployment names from the module, the `azure_key_config` classification,
   `GATEWAY_SECRET_KEYS`/`HUMAN_KEYS`/`collect_human`/`REQUIRED_KEYS`/the pinned
   literal (§7.2's six places), `UNMANAGED_PROVIDERS` plus the **override
   validator refusal** from §2 and its test, the two parity-test rewrites — the
   template one carrying the new assertion that no provider it names is in
   `UNMANAGED_PROVIDERS` (§2) — the new `collect_human` test, and the
   **CODEOWNERS re-own** from §7.1, with the
   `delegate/review/codeowners.test.ts` update and the `.github/CODEOWNERS`
   header, `CLAUDE.md` and `docs/plan-gated-merges.md` text that describe the
   opt-out list.

   **Amended 2026-12-15:** this step shipped as written, then the engineer
   reversed its premise — `azure` was added to the template with a $100/month
   cap and `UNMANAGED_PROVIDERS` was emptied. The guard machinery and the
   CODEOWNERS re-own remain; see §1 and §11.

   That last one is not housekeeping, and it covers the **whole call chain**
   (§7.1): the refusal, `UNMANAGED_PROVIDERS`, the template, the overrides
   document, the parity tests, the two callers that make the validator run —
   `governance-parameters.ts`, `scripts/preflight-governance.ts` — and the
   Lambda wiring that decides which code runs at all:
   `bifrost-vk-mint.ts`, `bifrost-vk-janitor.ts` and the `index.ts` call — plus
   all four tests from §7.1 (`governance-parameters.test.ts`,
   `preflight-governance.test.ts`, `bifrost-vk-mint.test.ts`,
   `bifrost-vk-janitor.test.ts`), which now include the **three call-site
   tests** that do not exist today: a bad overrides document makes
   `createBifrostGovernanceParameters` throw, `index.ts` still calls it, and
   the preflight script exits non-zero on a bad document (§7.1). **Ten patterns
   in total: the `deploy-workbench/bifrost/` directory and nine files.** All of
   it lives under `deploy-workbench/`, one of the four owner-less trees
   ([`.github/CODEOWNERS:166`](../.github/CODEOWNERS)). The same PR updates
   `delegate/review/codeowners.test.ts`, which pins the shipped file, and the
   three prose descriptions of the opt-out list — `.github/CODEOWNERS`'s header,
   `CLAUDE.md` and `docs/plan-gated-merges.md` — because all three currently say
   all four trees are owner-less and `deploy/` is the only carve-out.
   Without the re-own there is a two-PR route with no human review either way:
   delete the *call*, then add `azure` to `governance-overrides.json`. Neither PR
   touches the validator, and the janitor writes Azure into every key on every
   tick (§2). The same route works through the wiring: repoint a Lambda entry
   point at a new root handler, then add the `azure` entry there. The re-own
   goes in the same PR because the guard is not worth shipping unprotected, and
   it is the security-sensitive half of the diff.
   `UNMANAGED_PROVIDERS` itself lives in `governance-desired-state.ts`, a
   production module both the validator and the tests import — not in a test.

   Step 5 also writes the **`docs/runbooks.md` Foundry section**: the sentinel
   swap, the `--force-new-deployment` rotation, the EIP re-pin, and the
   hand-minted key. Steps 6 and 7 both say step 5 writes it, so it is named here
   as a deliverable and in the acceptance list — a `Step: 5` PR that shipped
   without it would leave step 6 closing on a runbook nobody wrote, which is the
   circularity this ordering exists to avoid. A `docs/` edit cannot be
   bot-approved, which is what makes it visible in review.

   **The placeholder is a sentinel, not an empty value, and that is a correction.**
   `fill-secrets.sh` cannot write an empty value: `ask()` returns on empty input
   without supplying the key (`:250-257`), `read_env_file` drops `KEY=` lines as
   "empty value" (`:287-294`), and `collect_human` says a key with no value is
   "left absent, never written empty" (`:319-321`). Meanwhile
   `missingSecretKeys` (`preflight-secrets.ts:565-571`) fails the deploy when a
   key declared in `GATEWAY_SECRET_KEYS` is absent from `bifrost/gateway`. So an
   empty value either fails preflight or needs a hand edit nobody recorded. The
   sentinel — `PLACEHOLDER-not-a-credential` for all three, written through
   `fill-secrets.sh --env-file` — is non-empty, passes preflight, and is
   obviously not a secret in a diff or a dashboard.

   **The sentinel is written from the PR branch, before the merge.** `--env-file`
   only accepts keys this PR adds to `HUMAN_KEYS`, and `missingSecretKeys` fails
   the deploy that follows, so the order is: branch, write the sentinel, then merge.
   The test that covers `collect_human` is automated (§9 step 5's acceptance) and
   does not depend on this ordering, which is why it is not a manual
   pre-merge step.

   **What "cannot serve an Azure request" then rests on** is two mechanisms, and
   neither is an assumption about credential parsing: the permit gate refuses the
   request *before any provider call* (§2), and the credential itself is invalid.
   The one case that would defeat the second — Bifrost's fall-through to
   `DefaultAzureCredential` when `value` is empty (§7.2) — cannot happen, because
   the value is not empty. Add an acceptance check that the gateway boots healthy
   with the sentinel in place, which also answers the question of what Bifrost
   does with a credential it cannot use.

   **Acceptance for step 5** — every one of these is a test against a gateway
   that cannot serve an Azure request even if permitted:
   - `npm test` green, including the classification drift test, both rewritten
     parity tests, the new override refusal (an override naming `azure` is
     rejected, with a test that a legitimate override still passes), and the
     three call-site tests that pin the guard's wiring, the `index.ts` call
     included. The template parity test is also exercised against a template
     that adds `azure` after `config.json` does: it must fail on the
     `UNMANAGED_PROVIDERS` disjointness assertion, because the two inclusion
     checks alone would pass it.
   - `delegate/review/codeowners.test.ts` is updated with the re-own: the two
     replacement paths (`deploy-workbench/Pulumi.yaml`,
     `deploy-workbench/discovery.ts`) resolve `unowned`, and every re-owned
     path resolves `owned`, which also pins the block's position after the
     owner-less lines.
   - `docs/runbooks.md` carries the Foundry section, and a reader who has never
     seen this plan could follow the sentinel swap from it.
   - `pulumi preview` shows a **task-definition replacement** — the digest moved,
     which is the proof the classification is on the boot side. This is the one
     assertion that cannot be made later.
   - The gateway boots healthy with the sentinel, and `GET /api/providers` lists
     `azure` with its key.
   - An Azure request from a minted key is refused with `provider_blocked`
     **before any Azure call** — a statement about the permit, not the
     credential. Capture it.
   - **The convergence test:** after a janitor tick (≤5 minutes) the same key's
     `provider_configs` is byte-identical to before, the run log shows no Azure
     entry and no `changed`, and a key with an Azure override is now **refused by
     validation** rather than composed.
   - **An automated test for the `collect_human` list, which the repo can
     already run.** An earlier draft called this untestable and specified a
     manual `--dry-run` instead; that was wrong.
     [`fill-secrets.test.ts`](../deploy-workbench/bifrost/fill-secrets.test.ts)
     already runs the real script against a stub `aws` that serves the secrets
     from fixtures and satisfies the account guard
     ([`fill-secrets.sh:134-139`](../deploy-workbench/bifrost/fill-secrets.sh)),
     and it already drives `--dry-run` that way (`:201-213`). So the test is: run
     `--env-file <tmp> --dry-run` against a fixture `bifrost/gateway` without the
     three keys, assert the gateway pass reads all three and they appear on the
     would-write line (`:364`), and assert the oauth2-proxy pass does not offer
     them. No live account, no TTY, and — unlike the manual check — no dependence
     on whether the sentinel has been written yet.
   - **A pre-merge boot of the candidate config, and this is a correction.** The
     "boots healthy with the sentinel" check above happens *after* the merge, and
     nothing before it runs the pinned image against the candidate file. Run the
     gateway image locally against the new `config.json` with the sentinel in
     place, and confirm it starts, lists the provider and refuses an Azure
     request — the same assertions, before they can cost an outage.

   **Rollback, and why the obvious one does not work.** Step 5 rewrites
   `/bifrost/config` **in place** before the new task definition is registered,
   and `secrets[].valueFrom` names an ARN that does not change when the value
   does (`ecs.ts:864-871`). So the ECS circuit breaker
   (`minimumHealthyPercent: 0`, `ecs.ts:168`) rolling back to the previous
   *task definition* boots the **same, new** config — the container it starts
   reads whatever the parameter holds now. A failed boot is therefore not
   self-healing, and recovery is a git revert plus a full apply during an
   outage. That is the argument for the pre-merge boot above: it is the only
   place this step can fail without taking the gateway down. An earlier draft had
   no rollback entry here at all.

6. **The credential goes live.** **Mint the secret for the Pulumi-created app,
   write the three values, then force a new deployment.** The app registration
   is step 4c's, not a portal act (2026-12-10): its client id and tenant id are
   `pulumi stack output foundryRuntimeClientId` and `foundryRuntimeTenantId`, and
   the client secret is minted **on that app** — `az ad app credential reset
   --id "$CLIENT_ID" --append` or the portal's *Certificates & secrets → New
   client secret*. Then the real `AZURE_*` values overwrite the sentinel in
   `bifrost/gateway` — `fill-secrets.sh --env-file … --force` — followed by
   **`aws ecs update-service --force-new-deployment`**, because §7.3's whole
   point is that writing the secret rolls no task and the running task keeps the
   old value until something restarts it.

   **The three values, and where each comes from.** `AZURE_CLIENT_ID` and
   `AZURE_TENANT_ID` are the two stack outputs named above; `AZURE_CLIENT_SECRET`
   is the minted secret and exists nowhere in this repository, in Pulumi state or
   in the stack's outputs — deliberately (§7.2). **Writing them is manual in this
   step, and that is the current state of the world**: the machinery that would
   move a minted secret into `bifrost/gateway` safely is being built elsewhere and
   is not part of step 4c or this one. Nothing here should grow a half-measure
   for it — no workflow, no Pulumi resource, no script that writes a secret into
   state.

   **`--force` is broader than it sounds, and the step says what else moves.**
   It regenerates every generated key whose `ensure_generated` third argument is
   1: `BIFROST_ADMIN_PASSWORD` (`:503`), `BIFROST_SETUP_TOKEN` (`:532`, the
   OSS setup lock's proof of operator control) and
   `OAUTH2_PROXY_COOKIE_SECRET` (`:553`, which signs everyone out of the admin
   surface once). None of the three breaks *inference*, and all three are re-read
   at container start — the two gateway keys by the gateway, the cookie secret by
   the `oauth2-proxy` sidecar — which the forced redeploy provides.

   **The setup token has a window the other two do not, and it is worth the
   sentence.** `vk-mint` and `vk-janitor` read `BIFROST_SETUP_TOKEN` from that
   same secret (`bifrost-vk-mint.ts:68-69`, `:119`) and fail closed against a
   gateway holding the old one. So between the `put-secret-value` and the task
   replacement, a janitor tick can fail — and it runs every five minutes, so the
   window is real, bounded by how fast the redeploy lands. Two acceptable
   answers: accept a possible failed tick (the janitor is idempotent and the next
   one succeeds), or order it as redeploy-then-write, which is not possible with
   `--force` because one script does both. The plan recommends accepting the
   failed tick and saying so in the runbook, because a failed janitor run is a
   red alarm nobody has to act on, while a hand-edited secret is a mechanism the
   repo does not otherwise have.

   If the broader regeneration is unwanted at all, the narrower route is a hand
   write that **merges**, and the merge is the part that is easy to get wrong:
   `aws secretsmanager get-secret-value` on `bifrost/gateway`, set only the three
   `AZURE_*` keys with `jq`, and `put-secret-value` the **full object** back,
   then `--force-new-deployment`. `put-secret-value` replaces the entire
   `SecretString`, so a payload holding only the `AZURE_*` keys would drop
   `BIFROST_ENCRYPTION_KEY`,
   `BIFROST_ADMIN_USERNAME`, `BIFROST_ADMIN_PASSWORD`, `BIFROST_SETUP_TOKEN` and
   `FIREWORKS_API_KEY` — and losing the encryption key loses every stored
   provider key with it. It is recoverable from `AWSPREVIOUS` for the recovery
   window, which is not a thing to rely on in a runbook. `fill-secrets.sh` gets
   this right by fetching and merging before it writes (`commit()`, `:361-372`);
   a hand route has to reproduce that, which is a reason to prefer `--force`
   unless the setup token genuinely must not move.

   **This step has no PR, and that needs saying because §9's status rule assumes
   one.** Decision 11 of [`plan-gated-merges.md`](./plan-gated-merges.md) derives a
   step from the PRs that name it, and names the exception: an operational step
   that is not a PR is recorded in ClickUp, which is the only thing git cannot
   express. Step 6 is that case, and so is phase 0's item 1 if it turns out to
   need a support case. Its status is a ClickUp entry naming the step, the date,
   and the run id of the `--force-new-deployment`, written when it is executed —
   not by this document, which carries no status.

   The artifact that *does* land in the repo is `docs/runbooks.md`'s Foundry
   section, written in **step 5** alongside the sentinel rather than in step 7:
   the procedure has to exist before somebody follows it, and step 7 then *tests*
   it rather than authoring it. That ordering is the correction to a circularity
   the first draft had — step 6 closing on a runbook step 7 writes from step 6.

   **Acceptance for step 6:** the app registration exists and is Pulumi's
   (step 4c's outputs resolve), a client secret minted on it works, one Azure
   call succeeds through the gateway using the hand-minted key, `usage-export`'s
   `cost` column is non-zero for it or a pricing override is added until it is,
   and a *minted* key is refused with `provider_blocked` again — now against a
   provider that really is reachable. That pair is the whole proof, and it is the
   one thing this plan cannot establish by reading. Two more, specific to the app
   now being stack-owned: **`pulumi preview` reports no changes after the secret
   is minted** (the `ignoreChanges` check from step 4c's acceptance, re-run here
   with the real credential in place), and `az ad app credential list --id
   "$CLIENT_ID" --query '[].keyId' -o tsv` names the credential that is in use, so
   the next rotation has something to delete by id rather than by guess (§7.3).
   **That preview check is unverified as of 2026-12-10**: no `pulumi preview` on
   this stack has been run since the secret was minted, and §7.2's note says what
   that leaves unproven. The step's status is the ClickUp record above, not this
   paragraph.

   **Rollback:** blank the secret to the sentinel, `--force-new-deployment`, and
   the gateway is back to step 5's state. A git revert does none of that, which
   is why this step has no PR to revert. **The app registration is not part of
   this rollback and must not be**: it is step 4c's resource, so reverting it
   means reverting step 4c, and that steps 4c's rollback covers — including the
   fact that deleting the app deletes the credential with it. There is no budget
   to delete, because budgeting and forecasting are out of this plan (§11) — the
   credential is still the last step of the phase, and step 5's negative test is
   what stands in front of it.

The classification decision, stated because it is the trap: every leaf of
`providers.azure.keys[].azure_key_config.*` is claimed by **neither**
`BIFROST_BOOT_ONLY_PATHS` nor `BIFROST_LIVE_PATHS` today (verified: all four
leaves report "claimed by neither list" against a config with the block added).
Unclaimed is treated as *live* by the digest (`ecs.ts:1029-1033`) and the
reconciler **cannot create providers** (`config-convergence-core.ts:160-172`) —
so the wrong fix is a config change that updates the parameter, never rolls the
task, and leaves every check green. It must be **boot-only**:
`{ path: "providers.*.keys[].azure_key_config", subtree: true }` in
`BIFROST_BOOT_ONLY_PATHS`, beside `value`, and nothing in the live list.
`endpoint` is boot-only for the same reason `value` is: it is read when the
provider is constructed.

One more thing step 6 must assert, because only one of the two failure modes is
reachable: a missing *secret key* cannot be tested — the preflight check fails
the deploy before the task is replaced (`missingSecretKeys`,
`preflight-secrets.ts:565-598`), deliberately, since ECS would otherwise discover
it after draining the running task. A **deleted deployment** or **reclaimed
quota** is reachable: the provider is configured, the secret resolves, and the
first call fails at Azure. Assert that Bedrock and Fireworks requests still
succeed while an Azure one fails, and that the gateway stays healthy rather than
restarting.

**Phase 4 — make it actually usable, and make it observable.**

7. **The fallback runbook, executed.** The hand-minted-key procedure
   (dashboard, Azure `provider_configs` only, no Lambda marker, an owner and an
   expiry), the pre-flight smoke call, the `--force-new-deployment` rotation
   procedure, and the EIP-allowlist re-pin step. This step does not *write* the
   runbook — step 5 does, because the procedure has to exist before it is
   followed — it **executes it end to end and records what actually happened**.
   **Acceptance:** the runbook has been *executed once* end to end by whoever
   will execute it under pressure — mint a key, call a model, confirm
   `usage-export`'s `cost` column is non-zero for it, rotate the secret with
   `--force-new-deployment`, call again.
   **If the smoke call fails, the phase does not close**, and the answer is
   whether Azure is worth keeping rather than a note in the runbook.

**Phase 5 — deferrable, and deliberately last.**

8. **PR previews for the Azure stack.** The preview app registration and
   federated credential (`:pull_request` subject), the `pulumi-preview.yml`
   matrix entry, and the AWS preview role's read of the `azure` state prefix.
   The last one is easy to miss: `pulumi-preview.yml` assumes the AWS
   `PREVIEW_ROLE` before `./deploy.sh` (`:198`), and every matrix project reads
   its state through `githubActionsPulumiPreview`, whose backend access is
   `pulumiBackendReadStatements(["ops","org","workbench","infrastructure"])`
   ([`ci-roles/policies.ts:1238-1245`](../deploy/components/ci-roles/policies.ts)).
   Add `azure` to that list in `policies.ts`, merged and **applied** before the
   matrix entry, or the `azure` preview fails at `pulumi login` with S3
   `AccessDenied` — §7.1 trap one, for the preview role instead of the deploy
   role.
   **Acceptance:** a PR touching `deploy-azure/**` gets a preview comment and
   no credentials it should not have; the fork skip in `pulumi-preview.yml`
   covers the new project; and the preview role's `azure` state read is applied
   before the matrix entry, so the preview reaches `organization/azure/main`
   rather than failing at `pulumi login`.
   **Deferrable because** it is review ergonomics, not a control, and because
   the `pull_request` subject is the one AWS refuses.

**The remaining deployments are not in phase 5, and that is a correction.** An
earlier draft put them here as "deferrable", which contradicts §8.1 in the same
document: *"a fallback with one model is not a fallback"*, and four of the nine
served classes can never be covered. A phase that closes on `gpt-6.2-sol` alone
would ship an Azure entry whose only useful property is that it exists. So the
rest of §5.2's mapped list is a **phase 3 obligation, promoted one class at a
time from `FOUNDRY_PENDING`**, with a gate:

> **Step 7 does not close until `FOUNDRY_PENDING` is empty**, or every class
> still in it is moved to `FOUNDRY_GAPS` with a reason the engineer has accepted
> — the honest statements being "quota refused" or "the model is not generally
> available on the decided SKU". An empty `FOUNDRY_PENDING` and a populated
> `FOUNDRY_GAPS` are both closed states; a pending entry nobody looks at is the
> state this gate exists to prevent.

Each promotion is its own PR — module entry moves from `FOUNDRY_PENDING` to
`FOUNDRY_DEPLOYMENTS`, the stack creates the deployment, `config.json` gains the
name. A promotion does **not** roll the task: `providers.*.keys[].models` is on
the live list (`ecs.ts:853`) and the reconciler converges it
(`config-convergence-core.ts:261`, compared at `:432`), which is exactly what
that split is for. So promotions are cheap to apply and cheap to review, and
the count below is a base plus one per class rather than a single figure.

**Effort, stated plainly.** Phase 0 is a day. Phase 1 is a day plus whatever the
Azure subscription takes. Phase 2 is a day of Pulumi, plus step 4c's day for the
runtime identity and the second provider, and the quota wait that was
in nobody's control **is over** — the tier upgraded itself on 2026-12-07
(§3.2b), which is the whole reason step 4's second half is a one-line change
rather than a procurement cycle. Phase 3 is three to four days across its two
steps, most of it the negative test, the override refusal and the classification.
Phase 4 is a day, and it is the one that decides whether this was worth doing.
Phase 5 is a day. **Eight PRs plus one per promoted model class, and multi-week
elapsed time**, with the calendar dominated by the subscription and the review
rounds rather than by code — which is the honest shape of "managed as IaC" for a
cloud this repo has never deployed to.

**And the asymmetry worth naming:** a *config-only* Azure addition — no Pulumi,
no CI identity, resources made in the portal — is one or two PRs and an
engineer-day, and it would satisfy §2's constraint just as well, because the
constraint is about the template and not about how the account was made. The
engineer has chosen the IaC path knowing that. This plan records the choice, not
a warning about it, and the difference between the two numbers is what §10's
checklist is paying for.

## 10. What the engineer must supply

Three tiers. Nothing in tier 1 can be deferred, because the config is not valid
without it; tier 2 is what makes it usable; tier 3 is genuinely optional.

### Tier 1 — needed for the config to be valid

| # | Item | Blocking? | Blocks |
|---|---|---|---|
| 1 | **The subscription decision**: new dedicated subscription or a resource group in an existing one (§3.2) | **Blocking** | Steps 2–8 entirely, and the RBAC scope in every one. This is also the pre-step act §3.2 describes: the subscription exists before the stack, and its id is the variable item 2 supplies |
| 2 | **Tenant id, deploy app's client id, subscription id**, and the federated credential on `repo:thegoodparty/ops:environment:azure-deploy` | **Blocking** | Step 3's first apply |
| 3 | **Resource providers registered** on the subscription (`Microsoft.CognitiveServices` at minimum) | **Blocking** | Step 4 |
| 4 | ~~**Policy assignments in place** before the first account~~ — **deferred 2026-12-04** (§7.1 item 4, §3.2a). When they are wanted: allowed locations (Deny, US list) and the permitted deployment SKU, at `rg-foundry` scope, not the subscription | **Not blocking** | Nothing today; the residual is stated in §7.1 item 4 |
| 5 | **The runtime app registration** with a client secret, and `Foundry User` on the account. **Split on 2026-12-10:** the registration, its service principal and the grant are **satisfied by step 4c** (they are stack resources now); what remains in this row is the **client secret**, which the engineer mints on that app and writes by hand (§7.2, §7.3) | **Satisfied for the identity by step 4c**; the secret is **blocking** | Step 4c for the identity, step 6 for the secret. Step 4 still cannot assert the positive path, which needs a credential rather than an identity |
| 5a | **The deploy SP's two grants**: the `Role Based Access Control Administrator` condition widened to admit `Foundry User`, and Microsoft Graph `Application.ReadWrite.OwnedBy` admin-consented on the deploy app registration. **Satisfied 2026-12-10; the item is kept as the decision of record rather than deleted.** The widening was taken — both role definitions, `ServicePrincipal` recipients — and the permission was consented. What was **not** taken is the `PrincipalId` re-run that would have pinned the recipients, and that is now a **deliberate deferral, decided 2026-12-10, not an outstanding item**: the deploy SP can grant `Foundry Owner` or `Foundry User` at `rg-foundry` to any service principal in the tenant, which with the Graph permission means it can create such a principal, grant it, and leave both behind a reverted commit. **The compensating control is an Activity Log alert on `roleAssignments/write` at `rg-foundry`, declared in `deploy-azure/alerts.ts` as of 2026-12-11** — the decision relies on that alert, and §5.0 records which parts of it are observed and which are not | **Satisfied, nothing blocking** | Nothing. Neither the apply nor any later step waits on it; §5.0 carries the accepted residual |
| 6 | **The deployment names** confirmed against the portal, because they are wire ids in `config.json` | **Blocking** | Step 5 |
| 7 | **Quota** for those deployments on Global Standard. **Satisfied 2026-12-09 for `gpt-6.2-sol`:** Tier 1, 250,000 TPM, allocated 2026-12-07 (§3.2b). **Confirmed 2026-12-16 for `gpt-6-luna`:** its 250,000 TPM `GlobalStandard` allocation is visible in Foundry; per model and version, so it is its own pool, and standard-tier deployments assume that allocation going forward. No per-deployment quota gate exists: the apply creates every `FOUNDRY_DEPLOYMENTS` entry when `createDeployments` is on | **Satisfied for step 4's deployments** (250,000 TPM confirmed for `gpt-6-luna`, assumed for new standard-tier models going forward) | Nothing for step 4's deployments or step 6's smoke call; phase 3's promotions assume the same standard-tier allocation |

**Item 5a carries a deferral, and it is a decision of record rather than an
outstanding task — recorded 2026-12-10.** The item above is the two grants the
stack needs to apply. The **third** thing attached to 5a is the `PrincipalId`
clause on the `Role Based Access Control Administrator` condition, the re-run
§5.0 and step 4b describe: it pins the two recipient ids instead of admitting
any service principal, and it is what would *prevent* the deploy SP granting
Foundry Owner or `Foundry User` to a principal nobody meant to have it.

- **What was deferred:** the `PrincipalId` re-run — the bootstrap command being
  re-issued with `PrincipalId` clauses naming
  `foundryIdentityPrincipalId` and `foundryRuntimeServicePrincipalObjectId`
  together (§5.0), so the condition stops admitting any service principal in the
  tenant.
- **When:** decided on 2026-12-10, deliberately, with the residual understood.
  It is not waiting on a dependency and it is not blocked by anything.
- **Why:** the engineer's call. The plan records the choice and does not
  argue it; the `PrincipalId` clause has a present cost (a bootstrap re-run that
  has to be done once, with both ids, against a live grant) and the alert below
  covers the window in which it is absent.
- **What compensates for it:** `deploy-azure/alerts.ts`, the **only**
  compensating control — an Activity Log alert at `rg-foundry` on
  `Microsoft.Authorization/roleAssignments/write` with status `Succeeded` by the
  deploy SP's object id, mailing `aws-workbench@goodparty.org` through its own
  action group. **It detects, it does not prevent**, and it is therefore not
  equivalent to the pin: the pin refuses the write, the alert reports it after
  the fact. §5.0 states the residual in full and §7.1's table carries the
  `Monitoring Contributor` grant the alert needs.
- **What it does not do:** it blocks nothing. Re-running the bootstrap later
  with the `PrincipalId` clause is still the fix; this row is where the choice
  is found, not a reason to leave it unmade.

### Tier 2 — needed before it is usable

| # | Item | Blocking? | Blocks |
|---|---|---|---|
| 8 | The **hand-minted key** decision: who holds it, where it is stored, how it is revoked | **Blocking** | Step 5 and step 6 — this *is* the access path |
| 9 | The **data-class answer** (§12 question 1) | Blocking for keeping Global Standard | §4's decision, if the answer is not "coding only" |
| 10 | The **residency sign-off**, if counsel wants one, given Global Standard | Not blocking to build; blocking to enable | Step 6 |

### Tier 3 — genuinely deferrable

| # | Item | Blocking? |
|---|---|---|
| 11 | Preview app registration, the preview role's `azure` state read, and PR previews (step 8) | No — but the `azure` backend read must be applied before the matrix entry |
| 12 | A Key Vault for the client secret, and rotation automation | No — the runbook covers it |
| 13 | Private connectivity to Azure | No, and see the correction in §11: it is a different project, not a deferred one |
| 14 | Partner/Marketplace models | No — deferred by §5 |
| 15 | Data Zone Standard | No — it is the exit path, not the plan |
| 16 | ~~The remaining model deployments~~ | **Moved into phase 3** — step 7 gates on `FOUNDRY_PENDING` being empty, because a one-model fallback contradicts §8.1 |

Budgeting and forecasting are deliberately absent from all three tiers: they
were step 6 in an earlier draft and are now handled separately, after this plan.

## 11. Risks, and the costs we are accepting

**The backup is untested until it is needed.** The first real request is the first
test. Everything above proves the *negative* — that nobody can reach it — and
almost nothing proves the positive until phase 4's smoke call. Accepted, with the
mitigation that phase 4 does not close until the smoke call has been run by the
person who will run it under pressure.

**Since 2026-12-10 the positive half has one real data point, and only one.** The
engineer's hand-minted call to `gpt-6.2-sol` through the live gateway succeeded,
addressed as `azure/gpt-6.2-sol`, and `usage-export` recorded a non-zero `cost`
for it. That is enough to show the credential chain, the network path, the
`azure` permit and the OpenAI surface of the `Foundry User` grant all work; it is
not enough to say the fallback has been exercised, because nothing has been
failed over *to* it. Two claims that look settled and are not: **no rotation has
been run end to end**, and **the `ignoreChanges` check — a `pulumi preview`
reporting no changes after the secret was minted — has not been observed**. §7.2
and §7.3 record both, and the runbook says the same where an operator meets
them.

**Every claim in §2 about the enforcement path is read from the pinned tag, not
run.** The two that would hurt if they are wrong are the per-attempt re-check
(a fallback could otherwise reach Azure) and the converged-invariant argument
(a key could otherwise keep an entry). Both are settled empirically by §9 phase
3's two tests — the negative call and the post-tick comparison — and neither is
worth building the rest of the plan before. Say so rather than implying the
reading is the proof.

**Cold-start failure modes, enumerated because they are all different:**

- *Expired client secret* — §7.3. Mitigated by the rotation runbook and the
  pre-flight smoke call.
- *Rotated EIP* — the network ACL pins the NAT EIP
  ([`network.ts:196-211`](../deploy-workbench/network.ts)), and the EIP changes if
  that NAT is ever recreated. The symptom is a 403 from Azure at the network
  layer, which reads like an auth failure. The runbook's first step is "check the
  rule matches the current EIP".
- *Deleted deployment* — deleting a deployment in the portal destroys the name
  `config.json` refers to, and Pulumi's next apply re-creates it, so the window
  is between the human action and the apply. `pulumi refresh` shows it; nothing
  alerts on it.
- *Reclaimed quota* — Azure can reclaim unused quota. A dormant provider is
  exactly the workload that loses it. This is the most likely denial in the whole
  plan, and the mitigation is a documented re-request, not a control.
- *Quota tier, which is not a parameter we set* (added 2026-12-04, **closed
  2026-12-09**). The subscription arrived on Foundry's Free Tier (Tier 0), which
  held 0 TPM for current models and was **not eligible to request an increase**.
  Unlike the reclaimed-quota case there was no re-request to document, because
  the remedy was a tier assignment rather than a quota request. **It resolved
  itself:** the tier auto-upgraded to Tier 1 on 2026-12-07 and allocated 250,000
  TPM to `gpt-6.2-sol` on `GlobalStandard` (§3.2b). The lesson the plan keeps is
  the cheap one — read the tier at step 1, since it is one API call and no
  portal shows it — not the alarm the original entry carried. What stays open is
  the *reclaimed* quota above, which is a different failure with a different
  remedy, and per-model allocation for the classes §5.4 has not swept.
- *Portal drift generally* — Pulumi does not correct resources created outside
  it. The only defence is that the deploy SP is the only writer and humans hold
  no standing write, which §7.1's RBAC + PIM model provides.
- *A credential the stack does not see* (added 2026-12-10). The runtime app is
  a Pulumi resource and its client secret is not, so the one thing an apply could
  get wrong is wanting to **remove** a secret somebody minted. `runtime.ts` sets
  `ignoreChanges: ["password"]` for exactly that, and step 4c's acceptance has a
  `pulumi preview` that plans no changes both before and after a secret exists
  (§7.3). The residual is a future edit that drops the ignore — `runtime.test.ts`
  pins it, which is the cheapest available control.
- *A service principal nobody owns* (added 2026-12-10). The runtime app is
  created by a pipeline, so the failure this class of object usually has — no
  human owner, and nobody to fix it when the creator is retired — is real. The
  deploy SP is declared the owner, which is what
  `Application.ReadWrite.OwnedBy` requires and is not a person. Transferring
  ownership is a one-off with an administrator's own credentials, and the
  permission that would let the pipeline do it (`Application.ReadWrite.All`)
  is deliberately not held (§7.1).
- *Local auth switched back on, which turns a data-plane grant into key access*
  (added 2026-12-10). The runtime grant is `Foundry User`, and unlike the
  OpenAI-only role the module first named, it carries
  `Microsoft.CognitiveServices/accounts/listkeys/action` (§5.0). With
  `disableLocalAuth: true` on the account that action authenticates nothing, so
  the grant is only inference. **Turn local auth back on — to debug a key path,
  or because some tool wants a key — and the same role becomes read access to
  the account's keys.** The flag is the control, not the role, which is why
  `foundry.ts` sets it as a declared property rather than leaving it to a
  default, and why this is listed as a failure mode rather than a footnote.

**The secret-rotation trap** — §7.3. Decision: `--force-new-deployment` in the
runbook. Unchanged by step 4c, except that `ignoreChanges` is now what keeps an
apply from reverting the hand-minted secret, and a preview that plans a change to
the app registration after a mint is a bug rather than a rotation. **That last
claim is unverified in practice as of 2026-12-10**: no `pulumi preview` on
`organization/azure/main` has been observed after a secret was minted, and no
rotation has been run end to end. §7.3 states the gap and the runbook repeats it
where an operator will meet it; the mechanism is tested, the observation is not.

**The cost blind spot, which is worse than "the AWS budget cannot see Azure
spend".** Three separate gaps:

1. The AWS budget in [`deploy-workbench/index.ts:339`](../deploy-workbench/index.ts)
   is account-scoped and cannot see a different cloud at all.
2. A Marketplace purchase would not appear in the Foundry cost views an engineer
   would open (§6.3) — moot today, and the reason the deferral in §5 is a real
   decision rather than a formality.
3. Bifrost prices from its own catalogue, and a deployment name it cannot price
   produces no cost to record: `calculateBaseCost` returns `nil` when
   `resolvePricing` finds nothing (`framework/modelcatalog/datasheet/cost.go:686-703`
   at the pinned tag), which surfaces as a zero in the export's `cost` column
   ([`usage-export-contract.ts:293-302`](../deploy-workbench/bifrost/usage-export-contract.ts)
   is the column's *schema*, not the pricing path — corrected here, since an
   earlier draft cited it for the claim). So the gateway's own per-key numbers —
   the ones the Bedrock cap is enforced against — would report an Azure request
   as free.

**Budgeting and forecasting are deliberately out of this plan, and the three
gaps above are the reason that is a stated risk rather than an omission.** An
earlier draft made an Azure budget with alerts a prerequisite and a step of its
own, ahead of the real `AZURE_*` values. The engineer has taken it out to handle
separately and later, so this plan does not build one and does not depend on one.
What that leaves is worth stating plainly, because it is the cost the ordering
change pays: until the budget lands, a provider that is dormant and unpriced in
the gateway is also invisible to the only budget we have, so overspend would be
discovered on the invoice. Nothing in §9's sequence is therefore gated on a spend
cap, and step 6's credential is gated only on step 5's negative test — which is
why that test's capture is not optional (§9).

**Amended 2026-12-15:** the gateway-side cap the earlier draft wanted has landed,
though the Azure Budget resource has not. `vk-mint-template.json` now gives the
`azure` provider entry its own `[{ "max_limit": 100, "reset_duration": "1M" }]`,
so a managed key's Azure spend is capped at **$100 per calendar month** by the
gateway's own budget check (`docs/bifrost-reconciler.md`, decision 18) — the
same mechanism that caps Bedrock at $1500. This is Bifrost's per-key budget, not
an Azure Budget: an Azure Cost Management budget/alert on the Foundry resource is
still not built, and the billing-invoice blind spot above is still what remains
of it.

**The Decision-1.1 price row was measured on 2026-12-15:** the public datasheet
(`https://getbifrost.ai/datasheet`) carries `azure/Microsoft-Decision-1.1`
(the model behind the `decision-1-1` deployment, reached through the key's
alias `model_name`)
(`max_input_tokens` 32,768, `input_cost_per_token` 4.2e-8 = $0.042 per 1M input
tokens, `output_cost_per_token` 0, `mode: decisions`), plus `azure/us`,
`azure/eu` and `azure/apac` rows for the zone uplifts. That is the row the
gateway's decision lookup (`decisions` mode first) and the budget cost
accounting use, so the $100 cap has a rate to apply; it has not yet been
confirmed by a live `/v1/decisions` call through the gateway (see
`docs/runbooks.md`).

**The `gpt-6-luna` price row was measured on 2026-12-16, and no metadata
override is needed.** The same datasheet carries `azure/gpt-6-luna` and
`azure/gpt-6-luna-2026-09-22` as **chat** rows (`mode: "chat"`,
`supports_decisions: true`, `max_input_tokens` 922,000, `max_output_tokens`
128,000, `input_cost_per_token` 1e-7 = $0.10 per 1M,
`input_cost_per_token_above_272k_tokens` 2e-7 = $0.20 per 1M,
`output_cost_per_token` 5e-7 = $0.50 per 1M, plus Azure's regional uplifts),
and no `azure` row filed under `decisions`. Bifrost's decision lookup tries the
`decisions` mode and then retries the `chat` mode
(`chatResponsesFallbackMode` in `framework/modelcatalog/datasheet/types.go`; the
`gpt-6-luna` alias's `model_name` is `gpt-6-luna`), so a decision call is priced
from that chat row. The measured Azure retail prices for westus3 (the stack's
region) agree: `6-luna ShortCo Inp Std Gl` $0.10 per 1M and `LongCo Inp Std Gl`
$0.20 per 1M — the same two tiers the chat row carries — and the Decisions API
example reports `output_tokens: 0`. `model-metadata-overrides.json` therefore
needs no `azure/gpt-6-luna` entry: a `decisions`-mode custom row would take
precedence over the chat fallback and would lose the >272k tier, because the
override field list is closed and has no above-272k field. That rate is **not**
confirmed by a live `/v1/decisions` call through the gateway (see
`docs/runbooks.md`).

The other side of the same trade is that the **cost column is still a
prerequisite for the fallback being usable in a budget sense**, independent of
Azure Budgets: step 6's acceptance requires `usage-export`'s `cost` to be non-zero
for the smoke call or a pricing override added until it is. That is what makes
the gateway's own per-key numbers — the ones the existing AWS budget is enforced
against — continue to mean something for Azure traffic. It is not a replacement
for an Azure budget; it is the part that does not wait for one.

**The invariant has three ways to break, and a review round found the second.**
Listed together because they are the same question asked of three documents:

**Amended 2026-12-15:** the invariant below was "no managed key reaches Azure".
The guard machinery it describes (the template parity test, the override
refusal, `composeGovernanceDesiredState`'s runtime refusal) is still in the code
and still tested, but `UNMANAGED_PROVIDERS` is now empty because `azure` is a
managed provider; the three paths are described as they were for the original
constraint.

- *The template.* Azure must not be in `vk-mint-template.json`. Tested (§2):
  the rewritten `vk-mint-template.test.ts` asserts that no provider the
  template names is in `UNMANAGED_PROVIDERS`, so a template that added `azure`
  fails even though `config.json` now contains it. The override refusal does
  not cover this path — the validator reads the overrides document alone — and
  the mint path and the janitor both compose from the template, so this is the
  assertion that keeps one line in a reviewed file from reaching every key.
- *A per-person override.* `provider_configs` in an override **replaces** the
  template's list, and the validator accepts any provider name
  (`governance-desired-state.ts:823-841`, `:409-433`). This was missing from the
  first draft of this plan and is the most likely of the three to happen, because
  an override is how somebody deliberately widens one person's access. Step 5
  adds the refusal.
- *`allow_all_providers`.* Not reconciled, so a human toggling it in the
  dashboard persists and would grant every managed key every configured provider
  — including Azure. Accepted, with a hardening proposed in step 5 (not built
  here): have the janitor *observe* the field and report drift on it. That is
  **not** free, and an earlier draft called it cheap — nothing in the repo reads
  this column today (`vk-governance-observed.ts` has no field for it, and
  `RECONCILED_FIELDS` deliberately excludes it), so the work is a new observed
  field, a new comparison, and a way to report a drift the janitor must not
  correct — it cannot unset the column without re-minting every key's governance
  in one tick. Small, but a change with a design question in it, which is why it
  is proposed rather than assumed.

**The EIP pin is a fragility, not a control.** Stated above; it is listed again
because it is the kind of thing that gets described as a security boundary and is
really a regex against an address that can change.

**Nothing in this plan has been exercised against Azure.** Every Azure fact in
§3, §4, §5 and §6 comes from Microsoft's documentation on 2026-11-30, and a
handful of them are marked **portal** precisely because the documentation does
not settle them: whether `DeepSeek-V4.1-Flash` can be deployed and where,
`Kimi-K3.1-Pro`'s deployment type and regions, and the per-model quota. Two
things have since been read from the subscription rather than from the docs — its
quota tier, and the allocation for `gpt-6.2-sol` (§3.2b) — and those are the
narrow facts this plan now rests on rather than the whole of them. The first step
that touches Azure is step 4, which deliberately created one deployment so that
a wrong assumption costs one deployment rather than five; a second specialised
decisions deployment (`gpt-6-luna`) was added on 2026-12-16 and its 250,000 TPM
`GlobalStandard` quota allocation was confirmed in Foundry the same day; new
models on standard tier are assumed to have that allocation going forward
(§3.2b).

**One correction to the earlier research, recorded rather than smoothed.** The
design research described this as *the first long-lived third-party secret in a
path that today has none, because Bedrock uses the task role*. Bedrock does, but
**Fireworks does not**: `FIREWORKS_API_KEY` is a static key in the same
`bifrost/gateway` secret and has been since the gateway existed
([`ecs.ts:374`](../deploy-workbench/ecs.ts)). So Azure is the **second**
long-lived third-party credential, not the first. What is genuinely new is that
this one has a *lifecycle* — an expiry somebody must act on — where the Fireworks
key does not. That is a smaller claim than the research made and it is the true
one, and the rotation obligation in §7.3 is unchanged by the correction.

**A second correction: a private endpoint is not deferrable, it is infeasible
without a different project.** Azure Private Endpoints are reachable only from an
Azure VNet, and the gateway runs in a workbench VPC in AWS. There is no
cross-cloud private path short of a site-to-site VPN or ExpressRoute into Azure,
which is its own project with its own cost. So the network posture is
"public endpoint with an IP allowlist", permanently, and describing a private
endpoint as a later phase would be misleading.

## 12. Open questions for review

Each is somebody else's decision, and the plan does not proceed past the named
phase without an answer. Questions 1, 2, 3, 6 and 7 are the ones that gate a
step; 4 and 5 are recorded so a choice is not made by accident later.

1. **What is the rule for what may be pointed at this gateway, and where is it
   written down?** Today's answer is "coding traffic" and it is verifiable
   (§4) — the delegate and the Slack swarm do not use the gateway. The question
   is not the snapshot, it is the rule: if nothing states that this endpoint
   carries coding traffic only, then the residency decision is a fact about
   today rather than a property, and the next caller to be pointed at it
   invalidates Global Standard silently. If the rule cannot be written down,
   §4's exit path is mandatory before step 6, and it is not one line (§4).
   **Blocks step 6 — the credential going live — and the answer is a sentence in
   this document rather than a code change.**
2. **Is an untested fallback worth maintaining, or is a documented
   switch-over runbook with a rehearsal the better shape?** The alternative is
   honest and cheaper: no Azure provider in the gateway, a runbook that says,
   "here is how to add one in an afternoon if Bedrock and Fireworks are both
   down", and a rehearsal that proves the runbook. It satisfies the intent
   ("somewhere else to point a request") without a dormant credential, a
   permanent policy layer and an unexercised path. It also has a real cost the
   IaC path does not: the account does not exist, so the first person to need it
   starts from a subscription rather than a config line. If the answer is "the
   runbook is enough", steps 2–8 disappear and the effort estimate
   returns to an engineer-day. **Blocks step 2.**
3. **Which subscription, and who owns it?** §3.2 recommends a dedicated one; that
   is a billing and ownership decision, not an engineering one.
   **Blocks step 2.**
4. **Do the Policy assignments stay a human act forever?** **Partly answered on
   2026-12-04, and the two halves turned out to be different decisions.** The
   *role assignment* half is settled: the account identity's Foundry role is
   declared in Pulumi, and the deploy SP holds one ABAC-conditioned Azure grant
   that lets it write that assignment — the Foundry Owner role definition, to a
   service-principal recipient (§5.0, §7.1). **It is not pinned to that
   assignment only**: the condition has no `PrincipalId` clause, so the SP can
   grant Foundry Owner at `rg-foundry` to another service principal, itself
   included. That is stated in §5.0 rather than glossed, and **the follow-up that
   would close it was deliberately dropped on 2026-12-10** — the accepted
   residual is §5.0's now, with an Activity Log alert on `roleAssignments/write`
   as the control the decision relies on. **As of 2026-12-10 the condition
   admits two role definitions rather than one**, because step 4c's runtime
   assignment is the pipeline's too — so the residual is now "either of two roles,
   to any service principal in the tenant" rather than "one role, to any service
   principal". The two are Foundry Owner and `Foundry User` — the runtime grant
   §5.0 argues for — and the set's size is unchanged by that choice, which is why
   swapping the second GUID is a substitution rather than a new bootstrap. The *Policy
   assignment* half is
   **still open and still manual**, for two reasons that did not apply to the
   role assignment: a policy assignment needs `policyAssignments/write`, a
   different action and a different grant; and a policy the pipeline can write is
   a policy the pipeline can **delete** — a control over what anyone may create
   at `rg-foundry`, not just over the pipeline's own identity. Granting it now
   would be authority ahead of a control §7.1 item 4 deliberately defers. The
   *mechanics* are settled: they are created by the human bootstrap identity when
   they are created at all, because the deploy SP cannot create them without a
   role it should not hold. They are deferred as of 2026-12-04 (§3.2a), which
   moves this question later without answering it. Moving them into the pipeline
   later still means granting `Resource Policy Contributor` and accepting the
   residual recorded in §7.1, that the identity applying a policy can remove it.
   Nothing blocks on the answer today; it is recorded so the choice is not made by
   accident in a later PR. **Not blocking, and now visibly separate from the role
   assignment, which is settled.**
5. **Given §5, is a fallback that cannot serve the two classes the fleet uses
   most worth building at all?** Concretely: no Claude class, and the fleet's
   default model is unverified on Azure. The plan's answer is "yes, because it
   covers the OpenAI and xAI classes and because the alternative to a partial
   fallback is none" — but that is a judgement about risk appetite, and if the
   answer is "no", §5's deferral of partner models is the thing to revisit first,
   with every consequence in §6 attached.
6. **Is a second AWS role acceptable for the Azure workflow?** §7.1 recommends
   one, because the three obvious alternatives each fail: the workbench role is
   denied `azure` state paths *and* carries a workbench-account assume; the
   admin deploy role is wrong for a read-state job; and any existing scoped role
   pins the ref subject while the Azure federated credential needs the
   environment subject. "One deploy role, one pull-request role" is the repo's
   decision, so overriding it is the engineer's, not this plan's. If the answer
   is no, the fallback is to drop the GitHub environment — which loses the
   approval gate and the only protection standing in for Entra's missing
   `job_workflow_ref` pin. **Blocks step 2.**
7. **Confirm the cloud-shaped name, `deploy-azure/` rather than
   `deploy-foundry/`?** §3.5 recommends it, and the reason is not cosmetic: the
   Entra federated credential's subject is the GitHub environment name, so the
   name is a credential, and renaming later rotates it. A second Azure-sold
   service is a component module under the same tree and the same environment,
   with no credential touched; under `-foundry` it is either a rename or a
   directory whose name stops being true. The plan is written for `-azure`; if
   the answer is `-foundry`, §3.5 and every occurrence it lists change together,
   and the rotation is recorded as an accepted cost. **Blocks step 2**, because
   the workflow, environment and role are named by it.
