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
 * Step 3 of [`docs/foundry-backup-provider.md`](../docs/foundry-backup-provider.md)
 * is the project, the stack and the credential chain, and deliberately no
 * Azure resources. Step 4 adds the account, its first deployment and the
 * policy that bounds them.
 *
 * **Why there is no `new azure.Provider(...)` here.** Unlike `deploy-workbench/`
 * and `deploy-infrastructure/`, this project does not cross into another AWS
 * account, so the default `azure-native` provider is the right one and
 * `deploy.sh` configures it. What it configures is the subscription, and that
 * is a precondition of this stack rather than a resource in it: quota and RBAC
 * are scoped to a subscription, and the billing role that could create one is
 * not authority this pipeline should hold (plan section 3.2). So the value
 * arrives as config and the program refuses to run without it.
 */

const config = new pulumi.Config("azure-native");

// `require`, not a default. A missing subscription is a run that resolves
// nothing and, once step 4 lands, would be an apply that either fails
// half-way or aims at whatever the provider's ambient default happened to be.
const subscriptionId = config.require("subscriptionId");
const location = config.get("location") ?? "westus3";
const tenantId = config.get("tenantId");

/**
 * The subscription this stack's resources will be created in.
 *
 * Exported rather than asserted, and the only output the stack has today: it
 * is the value step 4 builds in, so a run that resolved the wrong subscription
 * says so in `pulumi stack output` before there is anything to create there.
 */
export const subscription = subscriptionId;

/** The region the account and its deployments will be created in. */
export const resourceLocation = location;

/** The directory the deploy service principal signs in to, when configured. */
export const tenant = tenantId ?? "";
