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
 * Steps 3, 4, 4b and 4c of
 * [`docs/foundry-backup-provider.md`](../docs/foundry-backup-provider.md).
 * Step 3 was the project, the stack and the credential chain with no Azure
 * resources. Step 4 adds the Foundry account and its first deployment; 4b makes
 * it a Foundry resource and declares the account identity's role assignment;
 * 4c adds the runtime identity Bifrost authenticates as (§7.1 item 14), which
 * is the one part of this stack that is a *directory* object rather than an ARM
 * resource. `foundry.ts` says what it deliberately does not create, and
 * `runtime.ts` says the same for the app registration.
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
 * The same is true of the **second provider**, `@pulumi/azuread`, which step 4c
 * adds. It is configured in `deploy.sh` too, from the same app registration,
 * the same tenant and the same OIDC token this project already has — one
 * federated credential, not a second one (§7.1). There is no `new
 * azuread.Provider(...)` for that reason, and `deploy.sh` says how the reuse is
 * wired.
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
  WORKBENCH_EGRESS_OUTPUT,
  WORKBENCH_STACK,
} from "./foundry";
import {
  createRuntimeIdentity,
  RUNTIME_APP_NAME_CONFIG_KEY,
  RUNTIME_APP_NAME_DEFAULT,
} from "./runtime";
import {
  ACTION_GROUP_LOCATION,
  createRoleAssignmentActionGroup,
  createRoleAssignmentAlert,
  DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID_CONFIG_KEY,
  requireDeployServicePrincipalObjectId,
  ROLE_ASSIGNMENT_ALERT_EMAIL_CONFIG_KEY,
  WORKBENCH_ALERT_EMAIL,
} from "./alerts";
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
 * **Resolved before anything is constructed, and that ordering is the point.**
 * Pulumi applies resources as the program registers them rather than in one
 * batch after it finishes, so a guard that only ran inside
 * `createRoleAssignmentAlert` would throw with the Foundry account and its
 * role assignment already created, leaving a half-applied stack behind. Reading
 * it here means an unset value fails before the first resource exists — on every
 * `preview` as well as every `up`, because it is stack config rather than a
 * resource field.
 */
const deployServicePrincipalObjectId = requireDeployServicePrincipalObjectId(
  config.get(DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID_CONFIG_KEY),
);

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
  // Off unless somebody says otherwise. The account is safe to create with no
  // deployment quota and a deployment is not (§3.2b), and this workflow applies
  // automatically, so the default has to be the one that cannot turn `main` red
  // when a fact outside the repository changes.
  createDeployments: config.getBoolean(createDeploymentsConfigKey) ?? false,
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
 * Bifrost's runtime identity (§7.1 item 14).
 *
 * The app registration's display name is stack config with a default, like the
 * account's, because the name is what an Entra sign-in log shows beside the app
 * id somebody is chasing at 3am (§7.2). Nothing derives from it, so changing it
 * is a rename of an object rather than a credential rotation — the client id
 * Bifrost holds does not move.
 */
const runtimeAppName =
  config.get(RUNTIME_APP_NAME_CONFIG_KEY) ?? RUNTIME_APP_NAME_DEFAULT;

const runtime = createRuntimeIdentity({
  subscriptionId,
  // The account, not the resource group: §7.1 item 14 scopes the runtime role
  // to the account, and `account.id` is already an Output this stack has.
  accountId: foundry.account.id,
  appDisplayName: runtimeAppName,
});

/**
 * The compensating control for the deploy SP's unpinned `roleAssignments/write`
 * (§5.0, §10 item 5a's deferral). `alerts.ts` carries the reasoning; the wiring
 * here is the receiver's address, which has a default, and the caller's object
 * id, which is the one value this stack cannot derive.
 *
 * **The deploy SP's object id is config, and an unset value stops the apply.**
 * It is resolved near the top of this file, before the first resource is
 * registered, because Pulumi applies resources as the program registers them
 * rather than in one batch: a guard that only ran inside
 * `createRoleAssignmentAlert` would throw with the Foundry account and its role
 * assignment already created. The alternative to failing is a rule that matches
 * every caller — it would apply green, read as the control in review, and never
 * say which of the two happened. The bootstrap identity is not readable from
 * this stack (the deploy app registration is a human bootstrap, §7.1), so
 * config is the only honest source for it, and `deploy.sh` is where the
 * workflow's repository variable reaches it.
 *
 * **The address is config with a default**, like the account name, and the
 * default is the workbench alias mirrored in `alerts.ts` — `deploy-azure/`
 * cannot import `deploy-workbench/`'s constant, and the module says why.
 */
const alertEmail =
  config.get(ROLE_ASSIGNMENT_ALERT_EMAIL_CONFIG_KEY) ?? WORKBENCH_ALERT_EMAIL;

const roleAssignmentActionGroup = createRoleAssignmentActionGroup({
  resourceGroupName,
  emailAddress: alertEmail,
  // `global`, not the stack's `location`. The action group is created in a
  // region Azure accepts for regional processing, and `westus3` is not one of
  // them — see `ACTION_GROUP_LOCATION` for the list and what a rejection does
  // mid-apply. The resource group's location is still what the account and the
  // deployments use, a few lines up.
  location: ACTION_GROUP_LOCATION,
  tags: {
    Project: "foundry-backup",
    ManagedBy: "pulumi",
    Purpose: "foundry-role-assignment-alert",
  },
});

const roleAssignmentAlert = createRoleAssignmentAlert({
  resourceGroupName,
  // The same id the account identity's role assignment is scoped to: the
  // group, not the subscription, and assembled rather than read.
  resourceGroupId,
  actionGroupId: roleAssignmentActionGroup.id,
  deployServicePrincipalObjectId,
  tags: {
    Project: "foundry-backup",
    ManagedBy: "pulumi",
    Purpose: "foundry-role-assignment-alert",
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
 */
export const foundryIdentityRoleAssignmentName = foundry.identityRoleAssignment.name;

/**
 * The runtime app registration's client id.
 *
 * The first of the three values Bifrost's secret carries (§7.2), and it is not
 * a secret: it identifies the app in a sign-in log and in an `az` command. It is
 * exported because it is the value the engineer reads out of
 * `pulumi stack output` to write that secret by hand — there is no automated
 * path to the secret in this PR, deliberately (§7.2).
 */
export const foundryRuntimeClientId = runtime.application.clientId;

/**
 * The tenant the app lives in, as the directory provider sees it.
 *
 * The second of the three values, and the one worth reading here rather than
 * from repository config: it is the directory the objects above were actually
 * written to, so a run that somehow authenticated against the wrong tenant
 * cannot export a tenant id that disagrees with the resources it created.
 */
export const foundryRuntimeTenantId = runtime.tenantId;

/**
 * The runtime **service principal's** object id.
 *
 * The third value, and the one that is easy to get wrong: an app registration
 * and its service principal are different directory objects with different
 * object ids, and this is the one Azure RBAC assigns roles to — §7.1's bootstrap
 * command warns about exactly this confusion for the deploy SP. Exporting it
 * means the operator narrowing the deploy SP's grant to a `PrincipalId` clause
 * (§5.0, step 4b) reads the id the stack created instead of a portal blade's
 * copy.
 *
 * Not a secret: an object id is an identifier, and §7.1's own bootstrap command
 * takes one on the command line.
 */
export const foundryRuntimeServicePrincipalObjectId =
  runtime.servicePrincipal.objectId;

/**
 * The runtime grant, as its Pulumi resource id.
 *
 * Exported for the same reason the account identity's assignment name is: so a
 * reader can see in `pulumi stack output` that the runtime role is a managed
 * resource rather than something a runbook did. The scope and role definition
 * are not outputs; they are named by the resource's own id — which is how a
 * reader confirms the grant is `Foundry User` after an apply.
 */
export const foundryRuntimeRoleAssignmentName = runtime.roleAssignment.name;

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

/**
 * The role-assignment alert and its action group, as Pulumi resource ids.
 *
 * Exported so `pulumi stack output` shows both are this stack's — the point of
 * a declared compensating control rather than a portal rule is that its
 * existence is visible from a command, not from somebody remembering to look.
 * The receiver's address is **not** exported as an output: it is in the
 * resource's state either way, and an output puts it in the preview comment on
 * every PR.
 */
export const roleAssignmentAlertName = roleAssignmentAlert.name;

export const roleAssignmentActionGroupName = roleAssignmentActionGroup.name;
