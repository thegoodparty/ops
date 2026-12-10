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
 * The **runtime app registration, its service principal and its grant**: those
 * are `runtime.ts`'s, since step 4c (§7.1 item 14), and they are deliberately a
 * sibling module rather than something this component grows — the account is an
 * ARM resource and the identity is a directory object reached through a
 * different provider, and one module that needed both would make the ARM
 * provider's shape depend on the Graph one's.
 *
 * The **runtime credential** (§7.2) and the **quota** the deployment's capacity
 * is carved from. The credential is not a resource in any module, deliberately:
 * a client secret in a Pulumi program is a client secret in state (§7.3), so it
 * is minted in Entra and written to the gateway's secret by hand. Quota is an
 * ARM/support-plane act with no Pulumi resource; the portal is the only route,
 * and capacity below must match what the subscription actually holds or the
 * apply is refused with an error that does not name the ceiling.
 */

/**
 * The workbench stack this project reads one value from.
 *
 * A `StackReference`, which `docs/workbench-account.md` "Cross-project
 * dependencies" rules out for *constants* and re-admits for upstream values
 * that genuinely move. The NAT gateway's elastic IP is the second kind: it
 * changes if the NAT is ever recreated, and the Foundry account's network ACL
 * has to allow the address the Bifrost task actually egresses from. A copy in a
 * repository variable is a copy that goes stale silently, and the symptom is an
 * Azure 403 at the network layer that reads like a credential fault (§11).
 *
 * What this costs, stated where somebody reading the workflow will find it:
 * `deploy-azure` now needs `organization/workbench/main` to have been applied
 * at least once. It does not wait for it and does not trigger it — Pulumi never
 * does across stacks — so a first-ever `deploy-azure` run against an unapplied
 * workbench stack fails on a missing output, and `requireOutput` makes that
 * failure name the output rather than surfacing `undefined` at the ARM call.
 * `deploy.sh` has no check of its own any more; it stopped needing one when the
 * value stopped arriving as environment.
 */
export const WORKBENCH_STACK = "organization/workbench/main";

/** The output on that stack which carries the NAT's elastic IP. */
export const WORKBENCH_EGRESS_OUTPUT = "natEgressIp";

/**
 * Whether the model deployments are created.
 *
 * `azure-native:createDeployments`, true once the subscription holds Foundry
 * quota. `deploy-azure.yml` passes `1` since the subscription moved to Tier 1
 * (§3.2b), so the deployed state creates the deployments.
 *
 * The default is still **false**, and the reason it was introduced survives the
 * tier change: the account — its ACLs and `disableLocalAuth` — is the
 * security-relevant half and can be created on a subscription with no quota,
 * while a deployment cannot. A flag whose default flipped with a fact outside
 * the repository would turn a stale default into a red `main` on every merge
 * for a reason no code change fixes.
 */
export const createDeploymentsConfigKey = "createDeployments";

/**
 * **Foundry Owner**, by role definition id rather than by name.
 *
 * Microsoft's Foundry RBAC page says so explicitly: these roles were recently
 * renamed — `Foundry Owner` was `Azure AI Owner` — and "use the role definition
 * ID (GUID) instead of the role name in your code to avoid issues during the
 * rename rollout". The ids are unchanged by the rename; only the names moved,
 * and a lookup by name is the thing that breaks.
 *
 * **Foundry Owner over the narrower `Foundry User`**: the account's identity
 * manages the projects *under* the account, which is account-scope work. `Foundry
 * User` is the role for a person or a project identity that builds inside a
 * project, and the plan's earlier draft named `Azure AI Developer` — which the
 * RBAC page says is an Azure Machine Learning role ("for Foundry project access,
 * use the Foundry User or Foundry Owner roles instead"). This is the correct one
 * for an account identity and it is the narrowest that does the job.
 */
export const FOUNDRY_OWNER_ROLE_GUID = "c883944f-8b7b-4483-af10-35834be79c4a";

/**
 * The Foundry Owner role definition id, in **subscription scope**.
 *
 * The id above identifies a built-in role, which Azure publishes at the
 * tenant root as `/providers/Microsoft.Authorization/roleDefinitions/<guid>`.
 * A role assignment created with that form reads back subscription-scoped,
 * `/subscriptions/<sub>/providers/Microsoft.Authorization/roleDefinitions/<guid>`,
 * because that is how ARM stores a built-in assignment's `roleDefinitionId`.
 * Passing the tenant-root form as the input therefore never matches what is
 * read back, and `roleDefinitionId` is not an updatable property of a role
 * assignment: Pulumi plans a delete-and-create on every later apply instead of
 * reporting no changes.
 *
 * So the id is built in the same scope the resource is written at, from the
 * subscription this stack already requires. Pinning the guid separately keeps
 * the "by id, not by name" decision visible: renaming this back to a role name
 * is a change to a constant with a Microsoft citation on it, not an edit to a
 * string nobody looks at twice.
 */
export const foundryOwnerRoleId = (subscriptionId: pulumi.Input<string>) =>
  pulumi.interpolate`/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${FOUNDRY_OWNER_ROLE_GUID}`;

/**
 * The quota the deployment asks for, in capacity units of **1,000 TPM**.
 *
 * The unit is the trap, so it is stated rather than inferred: a `capacity` of
 * `250` on a `GlobalStandard` deployment is 250,000 tokens per minute, not 250.
 * Every figure below is in TPM, and the constant's name says which side of the
 * conversion it is on.
 *
 * `250` is the whole of what this subscription holds, and that is deliberate
 * rather than a round number. The `WorkBench` subscription is on Foundry
 * **Tier 1** (auto-upgraded 2026-12-07, §3.2b) and its allocation for
 * `gpt-6.2-sol` on `GlobalStandard` is 250,000 TPM, so `250` takes all of it:
 *
 * - **`GlobalStandard` bills per token consumed, not per TPM reserved.** The
 *   capacity is a ceiling Azure enforces, not a purchase, so an allocation that
 *   mostly goes unused costs nothing. Provisioned throughput is the SKU where
 *   the reservation is the billing, and this is not that.
 * - **The pool is per model and version**, not per subscription: Microsoft's
 *   quota page says deployments of the same model and version share one pool
 *   across all regions in a subscription. Taking all of Sol's does not take any
 *   of the §5.2 classes that have not been deployed yet.
 * - **`WorkBench` is dedicated to this purpose**, per the engineer: it is the
 *   inner-loop subscription, not a product one, so nothing with a product's
 *   claim on capacity is drawing on Sol's pool. §3.2a keeps the quota-isolation
 *   argument anyway, because that argument is about ownership — the pool is
 *   shared by construction, and a future workload in `WorkBench` draws on it.
 *
 * The engineer's measured peak is about 220 tokens/second, or roughly 13,200
 * TPM, so this is some 19x headroom over the load it is being sized for. That
 * is the argument for taking the pool rather than a fraction of it: a fallback
 * that rate-limits is not a fallback.
 *
 * Capacity is mutable in place — unlike the deployment's SKU name, which §4
 * makes a new deployment — so a figure that needs revisiting is a one-line
 * change that rolls nothing.
 */
export const DEPLOYMENT_CAPACITY_TPM_THOUSANDS = 250;

export type FoundryAccountArgs = {
  resourceGroupName: string;
  /**
   * The subscription the account and its role assignment live in.
   *
   * Needed beside `resourceGroupName` because the role assignment's
   * `roleDefinitionId` has to be subscription-scoped to match what Azure reads
   * back (see `foundryOwnerRoleId`), and this stack's config is the only place
   * that value comes from.
   */
  subscriptionId: pulumi.Input<string>;
  /**
   * The resource group's ARM id, which is the scope the identity's role
   * assignment is written at.
   *
   * Passed in rather than read with a `get`: the group is the human's (§7.1
   * item 3) and this project never creates or manages it, so a read would be a
   * second authority for a value `index.ts` already has from its own config.
   */
  resourceGroupId: pulumi.Input<string>;
  location: string;
  /** The account name, which is also the `customSubDomainName`'s stem. */
  accountName: string;
  /** The one source allowed through the network ACL. See `WORKBENCH_EGRESS_OUTPUT`. */
  allowedIp?: pulumi.Input<string>;
  /**
   * Whether to create the model deployments.
   *
   * `false` creates the account — its ACLs and `disableLocalAuth` — and nothing
   * under it, which is what a run without quota can still do. `deploy-azure.yml`
   * applies on every push to `main` and passes `1` since the subscription's tier
   * moved, so the deployed state is the full one.
   */
  createDeployments: boolean;
  tags?: Record<string, string>;
};

/**
 * Creates the account and one deployment per `FOUNDRY_DEPLOYMENTS` entry.
 *
 * Returns the account so a caller can add outputs, and the deployments so a
 * test or a runbook can name them.
 */
export const createFoundry = ({
  resourceGroupName,
  subscriptionId,
  resourceGroupId,
  location,
  accountName,
  allowedIp,
  createDeployments,
  tags,
}: FoundryAccountArgs) => {
  if (allowedIp === undefined) {
    throw new Error(
      "Foundry needs the NAT egress IP for its network ACL, and none was " +
        "supplied. It comes from " +
        `${WORKBENCH_STACK}'s ${WORKBENCH_EGRESS_OUTPUT} output` +
        ". An account with no ipRules and a Deny default is unreachable.",
    );
  }

  // The emptiness check has to happen *inside* the Output, not before it. A
  // Pulumi `Output` is always truthy, so a plain `if (!allowedIp)` here would
  // never fire for the caller that passes one; the value it wraps is not known
  // until apply, and an empty string reaches `ipRules` as an opaque Azure API
  // error. `apply` runs against the resolved value, so this catches the case
  // the message above describes — a producer whose output exists but is empty.
  //
  // The failure is closed rather than open either way: `defaultAction` is
  // `Deny`, so an empty rule list leaves an unreachable account, not an open
  // one. This makes it a named error instead of an API response.
  const resolvedIp: pulumi.Output<string> = pulumi.output(allowedIp).apply((ip) => {
    if (!ip) {
      throw new Error(
        `${WORKBENCH_STACK}'s ${WORKBENCH_EGRESS_OUTPUT} resolved to an empty ` +
          "value. Check that the workbench stack has been applied and still " +
          "exports it; the address changes if the NAT gateway is recreated.",
      );
    }
    return ip;
  });

  const account = new azure.cognitiveservices.Account(accountName, {
    accountName,
    resourceGroupName,
    location,
    // `AIServices` is a Microsoft Foundry resource; `OpenAI` is classic Azure
    // OpenAI. The difference is not cosmetic: an `OpenAI` account deploys only
    // the Azure OpenAI family, so every non-OpenAI model in §5.2's mapping is
    // undeployable on it no matter what the catalogue lists. That is the whole
    // reason for this upgrade — the portal's "upgrade your resource type"
    // banner is the same flip, done ambiently, which is why the PR does it
    // instead.
    //
    // In-place: no input on this resource is replace-on-change, so the account
    // keeps its id, endpoint, custom domain and deployments, and the plan is an
    // in-place update rather than a replacement. Microsoft's upgrade page lists
    // the preserved state explicitly.
    kind: "AIServices",
    // Standard, not Free. A Free (F0) account holds no deployable quota and
    // cannot be upgraded in place, so it would be a resource that can never
    // serve — and the subscription already carries a stray F0 account from the
    // portal that had to be deleted.
    sku: { name: "S0" },
    // Required by the upgrade: `allowProjectManagement` is what lets the
    // account hold Foundry *projects*, and the upgrade is documented as needing
    // a managed identity on the resource. System-assigned, so its lifetime is
    // the account's and there is no separate credential to rotate.
    //
    // The principal this produces is where every Foundry role goes. The one
    // role the pipeline assigns is the account's own Foundry Owner (§5.0).
    //
    // What bounds the pipeline here is narrower than "this project cannot widen
    // its own authority", so do not read that sentence into it. The deploy SP's
    // Azure grant is conditioned to the Foundry Owner role definition and to
    // service-principal recipients, but **not to this principal's id**: until
    // §5.0's follow-up pins `PrincipalId`, the SP can grant Foundry Owner at
    // `rg-foundry` to itself or to another service principal. That residual is
    // accepted and tracked in §5.0, not absent. What *is* ruled out is granting
    // any role other than Foundry Owner, or granting it to a user or group.
    identity: { type: "SystemAssigned" },
    properties: {
      // Containers for access management, data isolation and cost inside the
      // account. `false` would leave a Foundry resource that cannot hold a
      // project, which is the state the upgrade exists to leave.
      allowProjectManagement: true,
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
        ipRules: [{ value: resolvedIp }],
      },
      publicNetworkAccess: PublicNetworkAccess.Enabled,
    },
    tags,
  });

  const deployments = createDeployments
    ? FOUNDRY_DEPLOYMENTS.map(
        (entry: FoundryDeployment) =>
          new azure.cognitiveservices.Deployment(entry.deployment, {
            accountName: account.name,
            resourceGroupName,
            deploymentName: entry.deployment,
            // The SKU carries both the deployment type and the TPM.
            // `GlobalStandard` is the plan's decision of record (§4), and the
            // capacity is what the model's quota pool is asked to cover.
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
              // Pin the version rather than letting Azure pick one: §5.3's
              // lesson is that a model name is not a release, and a silent
              // version bump is a behaviour change nobody reviewed.
              versionUpgradeOption:
                DeploymentModelVersionUpgradeOption.NoAutoUpgrade,
            },
          }),
      )
    : [];

  /**
   * The account's system-assigned identity, when Azure has assigned one.
   *
   * Exported so a test can assert the identity is declared at all, and so an
   * operator has an output to compare against the portal's Identity blade.
   * `undefined` before the first apply, because Azure assigns the principal; it
   * is an Output, not a literal, so a caller cannot accidentally hardcode a
   * directory object id.
   */
  const identityPrincipalId = account.identity.apply(
    (identity) => identity?.principalId,
  );

  /**
   * The role the account's own identity needs, declared rather than runbooked.
   *
   * §12.4's question was whether this stays a human act; it does not. A
   * runbook step is a step a rebuild does not reproduce and Azure drift does
   * not correct, and the identity that manages Foundry projects is the account's
   * own, which makes the assignment a property of the account rather than a
   * deployment-time decision.
   *
   * **It is conditional on the identity existing.** `allowProjectManagement` is
   * what creates the project the role is for, and the principal is assigned by
   * Azure, so a stack that created this assignment without the identity would
   * be naming nothing. `principalId` is an `apply` over the account's identity,
   * so Pulumi orders the assignment after the identity exists.
   *
   * **The scope is the resource group**, which is the narrowest scope that
   * covers the account and its projects, and it is the same scope the deploy
   * service principal is limited to. The subscription is shared (§3.2a).
   *
   * **The deploy principal needs an Azure grant to write it**, which is a
   * human bootstrap step, not a CI permission: `Role Based Access Control
   * Administrator` at `rg-foundry`, ABAC-conditioned to this one role
   * definition. Without it the apply fails closed with `AuthorizationFailed`.
   * The command is in `docs/foundry-backup-provider.md` §7.1.
   */
  const identityRoleAssignment = new azure.authorization.RoleAssignment(
    "foundryIdentityOwner",
    {
      principalId: identityPrincipalId.apply((id) => {
        if (!id) {
          throw new Error(
            "The Foundry account has no system-assigned identity to grant a " +
              "role to. §5.0 makes the identity part of the resource type " +
              "upgrade; an account without one is an account that cannot hold " +
              "a project.",
          );
        }
        return id;
      }),
      principalType: "ServicePrincipal",
      // Subscription-scoped, not the tenant-root form: see `foundryOwnerRoleId`.
      roleDefinitionId: foundryOwnerRoleId(subscriptionId),
      // The resource group's id, assembled from the values this stack already
      // has rather than read with a `get`: the group is the human's (§7.1 item
      // 3), so a read would be a second authority this project does not need.
      scope: resourceGroupId,
    },
  );

  return {
    account,
    deployments,
    identityPrincipalId,
    identityRoleAssignment,
  };
};
