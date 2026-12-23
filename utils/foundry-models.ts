/**
 * The Azure deployments this project creates, and the served classes they
 * stand in for.
 *
 * One reviewed module, imported by the Pulumi program that creates the
 * deployments and by the tests that hold the gateway's config to them. It is
 * the Azure analogue of [`utils/bedrock-models.ts`](./bedrock-models.ts): one
 * list, so the resource and the gateway cannot disagree about which
 * deployments exist.
 *
 * Why a module rather than a JSON file beside the config: the same reason
 * `bedrock-models.ts` gives. Two lists for one decision is a second place to
 * forget, and the failure it produces reads like an outage rather than a typo.
 *
 * Plan: docs/foundry-backup-provider.md, sections 5.2 and 5.5. The three lists
 * partition the served classes (`deploy-azure/foundry.test.ts`), so a served
 * class is in exactly one of: deployed here, a declared gap with a reason, or
 * pending a deployment of its own.
 *
 * Step 4 creates exactly `FOUNDRY_DEPLOYMENTS`. On 2026-12-15 the entry
 * changed from the `gpt-6.2-sol` deployment to the specialised
 * `Microsoft-Decision-1.1` model (`covers: null`), deployed as `decision-1-1`
 * because Azure rejects `Microsoft` as a reserved word in a resource name. The
 * GPT deployment was deprovisioned and the plan's own illustration of a
 * specialised model took its place. `openai.gpt-6.2-sol`
 * is therefore back in `FOUNDRY_PENDING` rather than deployed. On 2026-12-16 a
 * second specialised deployment joined it: `gpt-6-luna` (format `OpenAI`,
 * version `2026-09-22`), the only model Microsoft's Decisions API supports and
 * an Azure OpenAI model. Both entries carry `covers: null` because they answer
 * Bifrost's decision request type rather than standing in for one of the nine
 * served chat classes. Each later promotion of a served class is its own PR
 * that moves it from `FOUNDRY_PENDING` into `FOUNDRY_DEPLOYMENTS`, which is why
 * the pending list exists at all: a two-state test would be red on the commit
 * that introduces it.
 *
 * Every entry here is ungated: `createDeployments` creates all of them, and
 * `foundryDeploymentNames()` returns all of them. The quota prerequisite for a
 * `GlobalStandard` deployment is assumed satisfied for standard-tier models:
 * the 250,000 TPM allocation for `gpt-6-luna` was confirmed in Foundry on
 * 2026-12-16 (`docs/foundry-backup-provider.md` §3.2b, §10 item 7), and new
 * models on standard tier are assumed to have that allocation going forward.
 */

import { WORKBENCH_MODELS } from "./bedrock-models";

/** A deployment this project creates. */
export type FoundryDeployment = {
  /**
   * The Azure deployment name. This is the wire id in `config.json`, not the
   * model id: Azure rejects a deployment resource name containing a reserved
   * word such as `Microsoft`, so `Microsoft-Decision-1.1` is deployed as
   * `decision-1-1`.
   */
  deployment: string;
  /** The catalogue model and its version, for the human reading the list. */
  model: string;
  version: string;
  /**
   * The deployment model's `format`, as Azure's `deployment create` takes it:
   * `OpenAI` for the Azure OpenAI family, `Microsoft` for Microsoft's own
   * specialised models (the Decision family).
   */
  format: "OpenAI" | "Microsoft";
  /**
   * The served class this stands in for, or `null` for a specialised model.
   * A `null` entry answers its own request type rather than substituting for a
   * served chat class; the plan's Microsoft-Decision illustration and the
   * GPT-6 Luna Decisions deployment are the cases, and it is why this field is
   * nullable from the start rather than retrofitted.
   */
  covers: string | null;
  /**
   * `covered`, `narrowed` or `specialised`. A gap has no deployment, so it
   * cannot be a value here — it is a `FoundryGap`. `unverified` is likewise
   * absent: an unverified class has no entry until somebody confirms the
   * deployment exists, which is what step 4 does for Sol. `specialised` is a
   * deployment with `covers: null`: it answers its own request type rather than
   * standing in for one of the served chat classes.
   */
  verdict: "covered" | "narrowed" | "specialised";
  // There is deliberately no per-deployment gate field: every entry is created
  // whenever the stack's `createDeployments` flag is on, and the quota for a
  // standard-tier deployment is assumed available (250,000 TPM `GlobalStandard`;
  // confirmed for `gpt-6-luna` on 2026-12-16 and assumed for new standard-tier
  // models going forward).
  note?: string;
};

/** A served class with no Azure-sold destination. Declared, not omitted. */
export type FoundryGap = { covers: string; why: string };

/** Mapped to an Azure model, but the deployment is not built yet. */
export type FoundryPending = {
  covers: string;
  deployment: string;
  because: string;
};

/**
 * The deployments this project creates.
 *
 * Two entries, both specialised decision models, as of 2026-12-16. On
 * 2026-12-15 the `gpt-6.2-sol` deployment was deprovisioned and the
 * `Microsoft-Decision-1.1` model took its place, deployed as `decision-1-1`.
 * Its `covers: null` marks it as a specialised model — served on Bifrost's
 * decision request type (`/v1/decisions`, routed to Azure's
 * `/providers/microsoft/v1/systemone`), not as a stand-in for any served chat
 * class — and `openai.gpt-6.2-sol` is back in `FOUNDRY_PENDING`. On 2026-12-16
 * `gpt-6-luna` joined it: the only model Microsoft's Decisions API supports,
 * deployed as `gpt-6-luna` with format `OpenAI` and version `2026-09-22`, and
 * routed by Bifrost to Azure's `/openai/v1/decisions`. It is `covers: null` too:
 * it answers the Decisions API rather than any of the served chat classes.
 *
 * Every entry is ungated — `createDeployments` creates all of them, and
 * `foundryDeploymentNames()` returns all of them; the quota prerequisite is
 * assumed satisfied for standard-tier deployments (250,000 TPM `GlobalStandard`,
 * confirmed for `gpt-6-luna` on 2026-12-16 and assumed for new standard-tier
 * models going forward; `docs/foundry-backup-provider.md` §3.2b, §10 item 7).
 *
 * The deployment name is the wire id. `config.json`'s Azure key carries exactly
 * these names, and a test beside the class assertions holds the two together;
 * renaming a deployment is a red suite rather than a gateway listing a
 * deployment that does not exist.
 */
export const FOUNDRY_DEPLOYMENTS: FoundryDeployment[] = [
  {
    // The model id is `Microsoft-Decision-1.1`; the resource name is
    // `decision-1-1` because Azure rejects `Microsoft` as a reserved word in a
    // deployment name (`ContainsReservedWord`).
    deployment: "decision-1-1",
    model: "Microsoft-Decision-1.1",
    version: "1",
    format: "Microsoft",
    covers: null,
    verdict: "specialised",
    note: "the plan's Microsoft-Decision illustration (§5.5), deploying the Microsoft-Decision-1.1 model as decision-1-1 on 2026-12-15 in place of the GPT-6.2-Sol deployment; serves decisions on /providers/microsoft/v1/systemone, not chat",
  },
  {
    // The only model Microsoft's Decisions API supports. The catalogue names
    // the model `gpt-6-luna` (2026-09-22); the model-router table lists its
    // format as `OpenAI`. Microsoft's Decisions how-to uses `gpt-6-luna` as its
    // deployment name too and notes the request's `model` is the deployment
    // name, so the deployment, the model and the wire id are the same string.
    deployment: "gpt-6-luna",
    model: "gpt-6-luna",
    version: "2026-09-22",
    format: "OpenAI",
    covers: null,
    verdict: "specialised",
    note: "the GPT-6 Luna Decisions deployment (the only model Microsoft's Decisions API supports), deployed as gpt-6-luna on 2026-12-16 with its 250,000 TPM GlobalStandard quota allocation confirmed in Foundry; serves decisions on /openai/v1/decisions (gateway /v1/decisions), not one of the served chat classes",
  },
];

/**
 * Served classes with no Azure-sold destination.
 *
 * All three Anthropic classes are here for one reason, and it is worth keeping
 * in the list rather than in prose: Anthropic is a *partner* in Foundry, billed
 * through Azure Marketplace, not "sold by Azure" (§6). The delegate reviewer
 * runs Claude, so an Azure fallback built to this list cannot substitute the
 * reviewer's own model.
 */
export const FOUNDRY_GAPS: FoundryGap[] = [
  {
    covers: "anthropic.claude-sonnet-5-6",
    why: "Anthropic is a partner in Foundry, billed through Azure Marketplace, not sold by Azure (§6)",
  },
  {
    covers: "anthropic.claude-opus-5-6",
    why: "Anthropic is a partner in Foundry, billed through Azure Marketplace, not sold by Azure (§6)",
  },
  {
    covers: "anthropic.claude-opus-5-5",
    why: "Anthropic is a partner in Foundry, billed through Azure Marketplace, not sold by Azure (§6)",
  },
  {
    covers: "anthropic.claude-haiku-5-5",
    why: "Anthropic is a partner in Foundry, billed through Azure Marketplace, not sold by Azure (§6)",
  },
  {
    // Ergo replaced GLM 5.3 on the Bedrock side on 2026-12-01
    // (`utils/bedrock-models.ts`), and it is Amazon's own model, so there is no
    // Azure-sold destination for it. The class is a gap for the same reason the
    // old entry was: nothing to deploy.
    covers: "amazon.ergo-1.0",
    why: "a first-party Amazon model; the Foundry catalogue sells no Amazon models",
  },
];

/**
 * Mapped to an Azure model, with no deployment yet.
 *
 * Every entry here is a class that *has* an Azure destination and is waiting
 * for its own PR. Step 7 does not close until this list is empty or an entry
 * has moved to `FOUNDRY_GAPS` with an accepted reason (§9). That gate exists
 * because a fallback with one model is not a fallback, and a pending entry
 * nobody looks at is exactly the state it prevents.
 */
export const FOUNDRY_PENDING: FoundryPending[] = [
  {
    // Was the deployed class until 2026-12-15, when its deployment was
    // deprovisioned in favour of the Microsoft-Decision-1.1 model (deployed as
    // decision-1-1). Same mapping as
    // §5.2's covered row; pending until somebody promotes it again.
    covers: "openai.gpt-6.2-sol",
    deployment: "gpt-6.2-sol",
    because:
      "§5.2 covered; the Azure deployment was deprovisioned on 2026-12-15 to host the Microsoft-Decision-1.1 model (deployed as decision-1-1), and this class is promoted back as its own PR",
  },
  {
    covers: "openai.gpt-6.1-terra",
    deployment: "gpt-6.1-terra",
    because: "§5.2 covered; same footprint as Sol, promoted after Sol proves the stack",
  },
  {
    covers: "xai.grok-4.7",
    deployment: "grok-4.7",
    because: "§5.2 covered; sold by Azure, so no partner terms apply",
  },
  {
    covers: "moonshotai.kimi-k3.1",
    deployment: "Kimi-K3.1-Pro",
    because:
      "§5.2 narrowed; the Azure catalogue's named Pro SKU is a different release from the base k3.1 the Bedrock profile names",
  },
  {
    // The model id, which is what `config.json` lists in the key's `models` —
    // the alias maps it to the dated `-1214` *router*, which is what a request
    // actually calls. The class is the model (see `config.test.ts:185-235`: the
    // undated id is a different, older release).
    //
    // It cannot come from `bedrock-models.ts` because it is a Fireworks model,
    // so a test compares this list against `config.json` rather than trusting
    // the comment.
    covers: "accounts/fireworks/models/deepseek-v4p1-flash-1214-us",
    deployment: "DeepSeek-V4.1-Flash",
    because:
      "§5.2 unverified, and §5.0 narrowed it further: until the account became a Foundry resource (kind AIServices) no non-OpenAI family could be deployed at all, so its being Preview and absent from the region tables was not the only obstacle. Pending a catalogue and quota check with the account at AIServices; sold by Azure, so no partner terms apply",
  },
];

/**
 * The deployment names the gateway's Azure key must carry.
 *
 * Every entry is ungated, so this is the deployment list for the gateway's
 * Azure key (`config.json`), compared against it by a test rather than kept in
 * sync by hand. Ordering follows `FOUNDRY_DEPLOYMENTS` so a diff reads as a
 * list of deployments, not a sort artefact.
 */
export const foundryDeploymentNames = (): string[] =>
  FOUNDRY_DEPLOYMENTS.map(({ deployment }) => deployment);

/**
 * Every class `utils/bedrock-models.ts` serves, which is what the three lists
 * above have to account for.
 *
 * Imported rather than copied: the served set is the Bedrock allowlist, and a
 * model added there without a Foundry verdict is exactly the drift
 * `deploy-azure/foundry.test.ts` exists to catch. That is how
 * `amazon.ergo-1.0` was found missing from these lists on the first review of
 * this step.
 *
 * The Fireworks class is served too and is deliberately *not* here: it is a
 * model id in `deploy-workbench/bifrost/config.json`, not an entry in the
 * Bedrock allowlist, and importing the gateway's config into a Pulumi program
 * would pull the workbench tree in to answer a question about one string.
 * `deploy-azure/foundry.test.ts` reads that config and compares both directions
 * instead.
 */
export const bedrockServedClasses = (): string[] =>
  WORKBENCH_MODELS.map(({ id }) => id);

/**
 * Every served class this module accounts for, once.
 *
 * Used by `deploy-azure/foundry.test.ts`, which requires the three lists to
 * partition the served classes: a class in two is a contradiction, a class in
 * none is an unrecorded loss. That test is also where the coverage half lives:
 * it compares these three lists against `utils/bedrock-models.ts` and the
 * gateway's `config.json`, in both directions.
 */
export const foundryServedClasses = (): string[] => [
  ...FOUNDRY_DEPLOYMENTS.map(({ covers }) => covers).filter(
    (covers): covers is string => covers !== null,
  ),
  ...FOUNDRY_GAPS.map(({ covers }) => covers),
  ...FOUNDRY_PENDING.map(({ covers }) => covers),
];
