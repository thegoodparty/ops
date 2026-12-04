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
  egressIpConfigKey,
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
const accountName = config.get("accountName") ?? "goodparty-foundry";

const foundry = createFoundry({
  resourceGroupName,
  location,
  accountName,
  // From config, because `deploy-azure.yml` applies on every push to main: a
  // placeholder committed here would be a red deploy on every merge. `deploy.sh`
  // publishes it from `AZURE_NAT_EGRESS_IP`, which comes from the workbench
  // stack's `natEgressIp` output.
  allowedIp: config.get(egressIpConfigKey) ?? undefined,
  // Off unless somebody says otherwise. The account is safe to create on a
  // Tier 0 subscription and the deployment is not (§3.2b), and this workflow
  // applies automatically, so the default has to be the one that cannot turn
  // `main` red.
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
