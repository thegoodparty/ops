import * as pulumi from "@pulumi/pulumi";
import * as gcp from "@pulumi/gcp";
import { PROJECTS, isGcpStack } from "./projects";

/**
 * The Google Cloud project.
 *
 * Stack: `organization/gcp/main`. Deployed by `.github/workflows/deploy-gcp.yml`,
 * which declares `environment: gcp-deploy` and exchanges a GitHub OIDC token for
 * the token of `gcp-deploy-main@data-engineering-516720` through the workload
 * identity pool in the ops project (number 1035892768767). Neither name is
 * cosmetic: the workflow filename is pinned in the AWS role's trust
 * (`deploy/components/ci-roles/policies.ts`, `githubActionsGcpDeployTrust`), and
 * the provider's attribute condition names it as well, so a rename fails at the
 * token exchange rather than somewhere quieter.
 *
 * Step 3 of [`docs/gcp-pulumi.md`](../docs/gcp-pulumi.md): the project, the
 * stack and the credential chain, and **no Google Cloud resource at all**. The
 * one resource below is the provider itself, which is unavoidable and is what
 * makes the second run, not the first, the no-op. Step 4 adds the first real
 * resource once §12.1a names the resource class.
 *
 * The hand-made half of this stack's preconditions — the pool, the provider, the
 * service account, its binding and the two repository variables — is
 * [`docs/gcp-phase-0-runbook.md`](../docs/gcp-phase-0-runbook.md), not code. A
 * stack cannot create the identity that authorizes it (§3.1).
 */

const config = new pulumi.Config();
const stack = pulumi.getStack();

// An unknown stack must fail before anything is read or created. `deploy.sh`
// validates the same name against the same table before it selects a stack, so
// this is the second half of one guard rather than a duplicate: the script
// catches a mistyped matrix entry, this catches a stack whose config was set by
// hand.
if (!isGcpStack(stack)) throw new Error(`unknown GCP stack: ${stack}`);

const project = config.require("gcpProject");

// The program-level project assertion, in place of the `allowedAccountIds`
// guard the AWS projects get from their provider. The Google provider at
// `@pulumi/gcp@10.6.0` has no equivalent input — there is no `allowedProjects`
// in its schema — so the assertion is here (§6.2).
//
// What it catches: a mis-set `gcpProject`, which in practice is a hand-edited
// config or a stale local `Pulumi.main.yaml`. What it does not catch: a
// resource that names a different project itself. `deploy.sh` writes this
// config from the same table on every run, so in CI the two are equal by
// construction and this cannot fire.
if (project !== PROJECTS[stack]) {
  throw new Error(
    `stack ${stack} is configured for ${project}, but projects.ts says ${PROJECTS[stack]}`,
  );
}

export const provider = new gcp.Provider("gcp", {
  project,
  region: config.get("gcpRegion") ?? "us-central1",
  // Deliberately NOT impersonateServiceAccount. In CI, `google-github-actions/auth`
  // has already put the deploy service account's own token in ADC, so asking the
  // provider to impersonate that same account would require
  // roles/iam.serviceAccountTokenCreator on itself — a grant neither §3.3 nor the
  // workloadIdentityUser binding makes, and one that would fail the first real
  // API call in step 4 with a 403 from generateAccessToken rather than at step 3.
  // Locally, the operator gets the same identity by running
  // `gcloud auth application-default login --impersonate-service-account=<sa>`.
  // NOT `gcloud config set auth/impersonate_service_account`, which changes
  // gcloud's own calls and not the ADC file this provider reads. The program
  // reads ambient ADC either way (§6.3).
  //
  // Lowercase keys only (capitals are rejected), and `project` is the GOOGLE
  // CLOUD project id, not the Pulumi one -- `gcp` here would label every stack's
  // resources identically and attribute no cost to any of them.
  defaultLabels: {
    environment: "gcp",
    project,
    managed_by: "pulumi",
  },
});
