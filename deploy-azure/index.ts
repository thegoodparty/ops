import * as pulumi from "@pulumi/pulumi";

/**
 * The Azure project.
 *
 * Stack: `organization/azure/main`. Deployed by
 * `.github/workflows/deploy-azure.yml`, which declares
 * `environment: azure-deploy` and assumes `github-actions-azure-deploy`.
 * Neither name is cosmetic: the environment name is the subject of the Entra
 * federated credential, and the workflow filename is pinned in that role's
 * trust (`deploy/components/ci-roles/policies.ts`). Renaming either fails at
 * the token exchange rather than somewhere quieter.
 *
 * Steps 3 and 4 of [`docs/foundry-backup-provider.md`](../docs/foundry-backup-provider.md).
 * Step 3 was the project, the stack and the credential chain with no Azure
 * resources. Step 4 adds the Foundry account and its first deployment, and
 * nothing else: see `foundry.ts` for what it deliberately does not create.
 *
 * **Why there is no `new azure.Provider(...)` here.** Unlike `deploy-workbench/`
 * and `deploy-infrastructure/`, this project does not cross into another AWS
 * account, so the default `azure-native` provider is the right one and
 * `deploy.sh` configures it. What it configures is the subscription, and that
 * is a precondition of this stack rather than a resource in it: quota and RBAC
 * are scoped to a subscription, and the billing role that could create one is
 * not authority this pipeline should hold (plan section 3.2). So the value
 * arrives as config and the program refuses to run without it.
 *
 * **The resource group is not created here either.** The deploy service
 * principal holds `Cognitive Services Contributor` at `rg-foundry`'s scope,
 * which cannot create a group; §7.1 item 3 is the human act that makes it.
 */

const config = new pulumi.Config("azure-native");

// `require`, not a default. A missing subscription is a run that resolves
// nothing and would be an apply that either fails half-way or aims at whatever
// the provider's ambient default happened to be.
const subscriptionId = config.require("subscriptionId");
const location = config.get("location") ?? "westus3";
const tenantId = config.get("tenantId");

import {
  createDeploymentsConfigKey,
  createFoundry,
  createRoleAssignmentConfigKey,
  WORKBENCH_EGRESS_OUTPUT,
  WORKBENCH_STACK,
} from "./foundry";
import { FOUNDRY_DEPLOYMENTS } from "../utils/foundry-models";

/**
 * The resource group and account name.
 *
 * `rg-foundry` and `goodparty-foundry` are the names §7.1 uses. Both are
 * stack config with defaults rather than constants, because the account name is
 * also the `customSubDomainName` — i.e. part of a URL that token-based auth
 * validates — so renaming it later is not a rename.
 */
const resourceGroupName = config.get("resourceGroupName") ?? "rg-foundry";

/**
 * The resource group's ARM id.
 *
 * Assembled from the two values this stack already has, rather than read with
 * an `azure-native` `get`: the group is created by hand (§7.1 item 3) and this
 * project neither creates nor manages it, so a read would add an authority for
 * a value that is already here. It is the scope of the one role assignment the
 * stack writes.
 */
const resourceGroupId = pulumi.interpolate`/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}`;
const accountName = config.get("accountName") ?? "goodparty-foundry";

/**
 * The address the Foundry account's network ACL allows.
 *
 * Read from the workbench stack rather than from a repository variable, so a
 * recreated NAT updates the ACL on the next apply instead of leaving a pin
 * nobody re-reads. `requireOutput` is deliberate: an absent output is a stack
 * that was never applied, which is a failure worth naming rather than an
 * `undefined` that reaches `ipRules` and becomes an unhelpful API error.
 */
const workbench = new pulumi.StackReference(WORKBENCH_STACK);
const egressIp = workbench.requireOutput(WORKBENCH_EGRESS_OUTPUT) as pulumi.Output<string>;

const foundry = createFoundry({
  resourceGroupName,
  subscriptionId,
  resourceGroupId,
  location,
  accountName,
  // From the workbench stack's output, so the value cannot go stale. Applied
  // here rather than passed as config because config would be a copy.
  allowedIp: egressIp,
  // Off unless somebody says otherwise. The account is safe to create on a
  // Tier 0 subscription and the deployment is not (§3.2b), and this workflow
  // applies automatically, so the default has to be the one that cannot turn
  // `main` red.
  createDeployments: config.getBoolean(createDeploymentsConfigKey) ?? false,
  // Off until a human has made the deploy service principal's Azure grant
  // (§7.1). `deploy-azure.yml` pins it to `0`, so a push to this project no
  // longer plans a role assignment the deploy SP cannot write — that plan is
  // what failed run 47875998173 on 2026-12-07.
  createRoleAssignment: config.getBoolean(createRoleAssignmentConfigKey) ?? false,
  tags: {
    Project: "foundry-backup",
    ManagedBy: "pulumi",
    // Named so the cost of this resource is findable, which §11's cost blind
    // spot (an unpriced deployment exports `cost = 0`) does not otherwise
    // solve.
    Purpose: "bifrost-backup-provider",
  },
});

/**
 * The subscription this stack's resources are created in.
 *
 * Exported because it is the value somebody checks when a run resolves the
 * wrong subscription, before there is anything to look at in Azure.
 */
export const subscription = subscriptionId;

/** The region the account and its deployments are created in. */
export const resourceLocation = location;

/** The directory the deploy service principal signs in to, when configured. */
export const tenant = tenantId ?? "";

/** The account's resource id, for a runbook or an `az` command. */
export const foundryAccountId = foundry.account.id;

/**
 * The account's system-assigned identity, as a directory object id.
 *
 * The principal the role assignment names, and the one value nothing else in
 * this repository can derive. Exported so an operator running an `az` command
 * reads the id the account actually has rather than one copied out of a portal
 * blade three days ago.
 */
export const foundryIdentityPrincipalId = foundry.identityPrincipalId;

/**
 * The identity's role assignment, as its Pulumi resource id.
 *
 * Exported so a reader can see in `pulumi stack output` that the assignment is
 * a managed resource of this stack rather than something a runbook did. The
 * grant itself is not an output: it is at `rg-foundry` scope and is named by
 * the role assignment's own ARM name.
 *
 * Empty when `azure-native:createRoleAssignment` is false, which is the state
 * until §7.1's bootstrap grant exists. An empty output is the honest answer to
 * "does the stack own this assignment": it does not, yet.
 */
export const foundryIdentityRoleAssignmentName = foundry.identityRoleAssignment
  ? foundry.identityRoleAssignment.name
  : pulumi.output("");

/**
 * The deployments that exist, by name.
 *
 * Exported rather than inferred from the gateway: this is the list step 5's
 * config must carry, and `utils/foundry-models.ts` is where it comes from.
 */
export const foundryDeployments = foundry.deployments.map(
  (deployment) => deployment.name,
);

/** How many were asked for, so a partial apply is visible in the outputs. */
export const foundryDeploymentCount = FOUNDRY_DEPLOYMENTS.length;
