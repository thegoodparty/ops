import * as pulumi from "@pulumi/pulumi";
import * as azure from "@pulumi/azure-native";
import {
  FOUNDRY_DEPLOYMENTS,
  type FoundryDeployment,
} from "../utils/foundry-models";

// The enum values live under the provider's `types` namespace rather than on
// the `cognitiveservices` service namespace. Destructured so the call sites
// below read as constants rather than as a three-level path.
const { NetworkRuleAction, PublicNetworkAccess, DeploymentModelVersionUpgradeOption } =
  azure.types.enums.cognitiveservices;

/**
 * The Foundry account and its deployments.
 *
 * One component owning the account, the deployments under it and nothing else,
 * for the reason §3.4 gives: the account's `disableLocalAuth` decides what
 * credential a deployment accepts, and the account's network ACL decides where
 * it is reachable from. Splitting those into two applies is the class of split
 * that produced the `DEPLOY`-ordering paragraphs in
 * [`workbench-account.md`](./workbench-account.md).
 *
 * ## What this does *not* create, and why
 *
 * The **resource group**. The deploy service principal holds `Cognitive
 * Services Contributor` at that group's scope, which cannot create a group;
 * a stack that tried would fail authorization, and the only fix would be to
 * widen the SP to `Contributor` at subscription scope. The group is
 * `rg-foundry`, created by hand in the plan's §7.1 item 3.
 *
 * The **Policy assignments**. §7.1 item 4 originally had them at subscription
 * scope, created by the human bootstrap identity and only *verified* here. They
 * are deferred (§12), and the reason is specific to this deployment: the
 * subscription is `Workbench`, not a dedicated Foundry subscription, so a
 * subscription-scope location Deny would bind workloads that have nothing to do
 * with Foundry. At resource-group scope the only identity that can write is
 * this deploy SP, which is already bounded by RBAC to one resource family — so
 * the policy would constrain an identity that is already constrained. The
 * residual is stated in the plan: nothing stops a human with `Owner` on this
 * subscription from creating a Foundry resource elsewhere, or a deployment on
 * a different SKU, and Azure's own audit trail is the control.
 *
 * The **runtime credential** (§7.2) and the **quota** the deployment's capacity
 * is carved from. Quota is an ARM/support-plane act with no Pulumi resource;
 * the portal is the only route, and capacity below must match what the
 * subscription actually holds or the apply is refused with an error that does
 * not name the ceiling.
 */

/**
 * The NAT EIP the workbench task egresses through.
 *
 * A literal, and that is a considered choice rather than laziness. The other
 * option is a `StackReference` to `organization/workbench/main`, which would
 * make this project depend on that one having applied — a new ordering
 * constraint between two workflows that are deliberately independent (§7.1:
 * a Foundry change should not queue behind the delegate image build).
 *
 * The cost of the literal is that it goes stale if the NAT is ever recreated,
 * and the symptom is an Azure 403 on a network rule that reads like a
 * credential fault. That is why §11 lists a rotated EIP as an accepted risk
 * with a re-pin runbook step, and why the plan calls this "a pin that needs a
 * re-pin step, not a constant".
 *
 * `null` until the address is supplied, and **supplied as stack config rather
 * than edited into this file** — see `egressIpConfigKey`. The reason is that a
 * `push` to `main` applies automatically (`deploy-azure.yml`), so a placeholder
 * committed here is a red deploy on every merge until somebody replaces it. The
 * address arrives from `AZURE_NAT_EGRESS_IP` instead, and `deploy.sh` refuses to
 * run without it.
 *
 * A missing address fails the apply loudly rather than opening the account to
 * every source: the alternative default — `defaultAction: Allow` — would be a
 * security-relevant guess.
 */
export const NAT_EGRESS_IP: string | null = null;

/**
 * TPM allocated to each deployment.
 *
 * Small on purpose for the first apply: the subscription is on Foundry's Free
 * Tier (Tier 0), which holds 0 TPM for current models and cannot request more,
 * so any figure above zero is an assumption until the tier moves. A small
 * number makes the apply succeed when quota exists and fails with the quota
 * error — rather than a capacity error — when it does not. Raising it is a
 * one-line change and does not roll anything.
 *
 * 1 unit = 1,000 TPM on a `GlobalStandard` deployment.
 */
export const DEPLOYMENT_CAPACITY_TPM_THOUSANDS = 1;

export type FoundryAccountArgs = {
  resourceGroupName: string;
  location: string;
  /** The account name, which is also the `customSubDomainName`'s stem. */
  accountName: string;
  /** The one source allowed through the network ACL. See `NAT_EGRESS_IP`. */
  allowedIp?: string;
  tags?: Record<string, string>;
};

/**
 * Where the egress address comes from.
 *
 * `azure-native:egressIp`, set by `deploy.sh` from `AZURE_NAT_EGRESS_IP`. Config
 * rather than the constant above, because the constant cannot be filled until
 * somebody reads the address from the workbench stack, and a merge that applies
 * automatically must not carry a placeholder.
 */
export const egressIpConfigKey = "egressIp";

/**
 * Creates the account and one deployment per `FOUNDRY_DEPLOYMENTS` entry.
 *
 * Returns the account so a caller can add outputs, and the deployments so a
 * test or a runbook can name them.
 */
export const createFoundry = ({
  resourceGroupName,
  location,
  accountName,
  allowedIp,
  tags,
}: FoundryAccountArgs) => {
  if (!allowedIp) {
    throw new Error(
      "Foundry needs the NAT egress IP for its network ACL; set " +
        "AZURE_NAT_EGRESS_IP so deploy.sh can publish azure-native:egressIp. " +
        "An account with no ipRules and a Deny " +
        "default is unreachable, and one with an Allow default is open to " +
        "everything, which is not a default this stack may pick silently.",
    );
  }

  const account = new azure.cognitiveservices.Account(accountName, {
    accountName,
    resourceGroupName,
    location,
    kind: "OpenAI",
    // Standard, not Free. A Free (F0) account holds no deployable quota and
    // cannot be upgraded in place, so it would be a resource that can never
    // serve — and the subscription already carries a stray F0 account from the
    // portal that had to be deleted.
    sku: { name: "S0" },
    properties: {
      // The API-key path, off. The credential is an Entra service principal
      // (§7.2), so a key that grants the whole account should not exist.
      disableLocalAuth: true,
      // Required for token-based auth: Entra-issued tokens are validated
      // against this subdomain, and without it the account has no
      // `openai.azure.com`-shaped endpoint to call.
      customSubDomainName: accountName,
      // The network posture, permanently: a public endpoint with an IP
      // allowlist. A private endpoint is infeasible rather than deferred,
      // because Azure Private Endpoints are only reachable from an Azure VNet
      // and this gateway runs in an AWS VPC (§11's correction).
      networkAcls: {
        defaultAction: NetworkRuleAction.Deny,
        ipRules: [{ value: allowedIp }],
      },
      publicNetworkAccess: PublicNetworkAccess.Enabled,
    },
    tags,
  });

  const deployments = FOUNDRY_DEPLOYMENTS.map(
    (entry: FoundryDeployment) =>
      new azure.cognitiveservices.Deployment(entry.deployment, {
        accountName: account.name,
        resourceGroupName,
        deploymentName: entry.deployment,
        // The SKU carries both the deployment type and the TPM. `GlobalStandard`
        // is the plan's decision of record (§4), and the capacity is what the
        // subscription's quota pool is asked to cover.
        sku: {
          name: "GlobalStandard",
          capacity: DEPLOYMENT_CAPACITY_TPM_THOUSANDS,
        },
        properties: {
          model: {
            format: "OpenAI",
            name: entry.model,
            version: entry.version,
          },
          // Pin the version rather than letting Azure pick one: §5.3's lesson
          // is that a model name is not a release, and a silent version bump
          // is a behaviour change nobody reviewed.
          versionUpgradeOption: DeploymentModelVersionUpgradeOption.NoAutoUpgrade,
        },
      }),
  );

  return { account, deployments };
};
