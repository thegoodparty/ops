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
 * Step 4 creates exactly `FOUNDRY_DEPLOYMENTS` — one entry today, `gpt-6.2-sol`.
 * Each later promotion is its own PR that moves one class from
 * `FOUNDRY_PENDING` into `FOUNDRY_DEPLOYMENTS`, which is why the pending list
 * exists at all: a two-state test would be red on the commit that introduces it.
 */

import { WORKBENCH_MODELS } from "./bedrock-models";

/** A deployment this project creates. */
export type FoundryDeployment = {
  /** The Azure deployment name. This is the wire id in `config.json`, not the model id. */
  deployment: string;
  /** The catalogue model and its version, for the human reading the list. */
  model: string;
  version: string;
  /**
   * The served class this stands in for, or `null` for a specialised model.
   * A `null` entry is reachable only by a client that sends its own request
   * type; the plan's Microsoft-Decision illustration is the case, and it is
   * why this field is nullable from the start rather than retrofitted.
   */
  covers: string | null;
  /**
   * `covered` or `narrowed`. A gap has no deployment, so it cannot be a value
   * here — it is a `FoundryGap`. `unverified` is likewise absent: an unverified
   * class has no entry until somebody confirms the deployment exists, which is
   * what step 4 does for Sol.
   */
  verdict: "covered" | "narrowed";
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
 * Sol first, and deliberately first: it is the one model §5.2 says is certainly
 * deployable, and its deployment is what step 4's apply proves the project,
 * the credential chain and the account component all work.
 *
 * The deployment name is the wire id. **Step 5** adds the `config.json` Azure
 * key carrying exactly these names, and a test beside the class assertions holds
 * the two together then; until that lands there is no gateway entry to compare
 * against, which is why nothing here asserts one. Renaming a deployment after
 * step 5 is a red suite rather than a gateway listing a deployment that does not
 * exist.
 */
export const FOUNDRY_DEPLOYMENTS: FoundryDeployment[] = [
  {
    deployment: "gpt-6.2-sol",
    model: "gpt-6.2-sol",
    version: "2026-11-17",
    covers: "openai.gpt-6.2-sol",
    verdict: "covered",
    note: "the certain half of §5.2's mapping; deployed first because a deployment that cannot be created is not a way to answer a question",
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
    covers: "anthropic.claude-sonnet-5-5",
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
    // the alias maps it to the dated `-1017` *router*, which is what a request
    // actually calls. The class is the model (see `config.test.ts:185-200`: the
    // undated id is a different, older release).
    //
    // It cannot come from `bedrock-models.ts` because it is a Fireworks model,
    // so a test compares this list against `config.json` rather than trusting
    // the comment.
    covers: "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
    deployment: "DeepSeek-V4.1-Flash",
    because:
      "§5.2 unverified, and §5.0 narrowed it further: until the account became a Foundry resource (kind AIServices) no non-OpenAI family could be deployed at all, so its being Preview and absent from the region tables was not the only obstacle. Pending a catalogue and quota check with the account at AIServices; sold by Azure, so no partner terms apply",
  },
];

/**
 * The deployment names the gateway's Azure key must carry.
 *
 * Exists so that when step 5 adds that key, the two can be compared rather than
 * kept in sync by hand; until then this is the list a reviewer reads. Ordering
 * follows `FOUNDRY_DEPLOYMENTS` so a diff reads as a list of deployments, not a
 * sort artefact.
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
