import * as aws from "@pulumi/aws";
import {
  AZURE_DEPLOY_ROLE_NAME,
  githubActionsAzureDeploy,
  githubActionsAzureDeployTrust,
  GCP_DEPLOY_ROLE_NAME,
  githubActionsGcpDeploy,
  githubActionsGcpDeployTrust,
  githubActionsOrgDeploy,
  githubActionsOrgDeployTrust,
  githubActionsPulumiDeploy,
  githubActionsPulumiDeployTrust,
  githubActionsPulumiPlan,
  githubActionsPulumiPlanTrust,
  githubActionsPulumiPreview,
  githubActionsPulumiPreviewTrust,
  githubActionsWorkbenchDeploy,
  githubActionsWorkbenchDeployTrust,
  githubActionsInfrastructureDeploy,
  githubActionsInfrastructureDeployTrust,
  DELEGATE_EVAL_SESSION_SECONDS,
  githubActionsDelegateEval,
  githubActionsDelegateEvalTrust,
  githubActionsDelegateEvalCachePush,
  githubActionsDelegateEvalCachePushTrust,
  DATA_PLATFORM_ECR_PUSH_ROLE_NAME,
  githubActionsDataPlatformEcrPush,
  githubActionsDataPlatformEcrPushTrust,
  GP_API_PREVIEW_ROLE_BOUNDARY_NAME,
  gpApiPreviewRoleBoundary,
  githubActionsPreviewDeploy,
  githubActionsPreviewDeployTrust,
  PULL_REQUEST_JOBS_POLICY_NAME,
  githubActionsPullRequestJobs,
} from "./ci-roles/policies";
import { agentCoreWebSearch } from "./identity-center/policies";

const ACCOUNT_ID = "333022194791";

const DEPLOY_ROLE_NAME = "github-actions-pulumi-deploy";
const DEPLOY_POLICY_ARN = `arn:aws:iam::${ACCOUNT_ID}:policy/GitHubActionsPulumiDeployPolicy`;
const READ_ONLY_ACCESS_ARN = "arn:aws:iam::aws:policy/ReadOnlyAccess";
const ADMINISTRATOR_ACCESS_ARN = "arn:aws:iam::aws:policy/AdministratorAccess";

/**
 * Brings the CI deploy role under Pulumi.
 *
 * The role predates this repo's IaC: until now it existed only as a string in
 * `.github/workflows/deploy.yml`, so every grant it accumulated was a console
 * change nobody reviewed. It reached v18 of its policy that way.
 *
 * Everything here is imported, not created. Nothing in AWS changes on the
 * first apply except the two default tags landing on the policy, which had
 * none.
 *
 * Bootstrapping hazard, stated plainly: this is Pulumi managing the role that
 * Pulumi assumes. `protect: true` stops a destroy or a replace but not an
 * update, so a bad edit to the trust policy can still lock CI out of the
 * account. The recovery path is the AdministratorAccess permission set, which
 * a human assumes directly and which does not depend on CI.
 *
 * The rule for CI roles (decided by swain, 2026-11-12): one deploy role,
 * `github-actions-pulumi-deploy`, for `main` and production-environment runs,
 * and one pull-request role, `github-actions-preview-deploy`, for omni pull
 * request runs. A new workflow assumes one of them. If it needs more access,
 * widen that role's policy, moving to a managed policy when the inline one is
 * near the size limit, rather than adding a role here. The other roles below
 * predate the rule and are consolidation candidates; docs/deploy-role-trust.md,
 * "One deploy role, one pull-request role", lists them.
 */
export const createCiRoles = () => {
  const deployRole = new aws.iam.Role(
    "githubActionsPulumiDeploy",
    {
      name: DEPLOY_ROLE_NAME,
      assumeRolePolicy: JSON.stringify(githubActionsPulumiDeployTrust),
      maxSessionDuration: 3600,
    },
    { import: DEPLOY_ROLE_NAME, protect: true },
  );

  // No protect on the policy document itself: this is the thing we now
  // deliberately edit in-repo, the same reasoning identity-center.ts applies
  // to its inline policies.
  //
  // Superseded by the AdministratorAccess attachment below, and still here on
  // purpose. Removing it has to be its own change, because the run that
  // applies the removal authenticates with this policy and this policy has no
  // iam:DeletePolicy: the call would 403 and take the whole update with it.
  // Only once admin is attached does the role hold the grant its own policy's
  // deletion needs.
  const deployPolicy = new aws.iam.Policy(
    "githubActionsPulumiDeployPolicy",
    {
      name: "GitHubActionsPulumiDeployPolicy",
      policy: JSON.stringify(githubActionsPulumiDeploy),
    },
    { import: DEPLOY_POLICY_ARN },
  );

  // Attachments are protected: detaching any one of them strips the role's
  // permissions without deleting anything, which is the quiet version of the
  // lockout above.
  new aws.iam.RolePolicyAttachment(
    "githubActionsPulumiDeployPolicyAttachment",
    { role: deployRole.name, policyArn: deployPolicy.arn },
    { import: `${DEPLOY_ROLE_NAME}/${DEPLOY_POLICY_ARN}`, protect: true },
  );

  new aws.iam.RolePolicyAttachment(
    "githubActionsPulumiDeployReadOnlyAttachment",
    { role: deployRole.name, policyArn: READ_ONLY_ACCESS_ARN },
    { import: `${DEPLOY_ROLE_NAME}/${READ_ONLY_ACCESS_ARN}`, protect: true },
  );

  // AdministratorAccess is what the role actually runs on from here. The
  // enumerated policy above was never a boundary: it grants iam:PutRolePolicy
  // on "*", so the role can attach itself an inline document granting
  // anything, and SelfManageDeployPolicy lets it publish new versions of its
  // own managed policy. It could already grant itself admin in one call.
  //
  // What the enumeration did instead was break honest deploys. A missing
  // iam:UpdateRoleDescription failed a run on main (see the comment on that
  // action in ci-roles/policies.ts); a missing iam:UpdateRole failed another
  // when a role's MaxSessionDuration changed. `pulumi up` is all-or-nothing,
  // so one 403 on a cosmetic field discards an otherwise good update, and the
  // fix is always the same red-then-green policy PR.
  //
  // The boundary belongs on who may assume the role, which is the trust
  // policy in ci-roles/policies.ts. Every subject there is an exact `main`
  // ref, or a production environment, and none is a pull request.
  new aws.iam.RolePolicyAttachment(
    "githubActionsPulumiDeployAdminAttachment",
    { role: deployRole.name, policyArn: ADMINISTRATOR_ACCESS_ARN },
    { protect: true },
  );

  // The two scoped roles below are created, not imported, and are trusted by
  // the ops repo's main branch alone. See docs/workbench-account.md, "The
  // deploy role", for why the workbench work does not just widen the role
  // above.
  //
  // Inline RolePolicy rather than managed policies on purpose: step 2 granted
  // the shared role version management over exactly one policy ARN, so any
  // managed policy created here would be unmanageable by CI. Inline documents
  // are covered by the unscoped iam:PutRolePolicy it already holds.
  //
  // No protect on either. Neither is load bearing for existing deploys, and
  // both should stay easy to correct while the workbench work is in progress.
  const orgDeployRole = new aws.iam.Role("githubActionsOrgDeploy", {
    name: "github-actions-org-deploy",
    description:
      "Organization-level Pulumi deploys (deploy-org). Assumed only by deploy-org.yml on thegoodparty/ops main.",
    assumeRolePolicy: JSON.stringify(githubActionsOrgDeployTrust),
    maxSessionDuration: 3600,
  });

  new aws.iam.RolePolicy("githubActionsOrgDeployPolicy", {
    name: "OrgDeploy",
    role: orgDeployRole.id,
    policy: JSON.stringify(githubActionsOrgDeploy),
  });

  const workbenchDeployRole = new aws.iam.Role("githubActionsWorkbenchDeploy", {
    name: "github-actions-workbench-deploy",
    description:
      "Workbench account Pulumi deploys (deploy-workbench). Assumed only by deploy-workbench.yml on thegoodparty/ops main.",
    assumeRolePolicy: JSON.stringify(githubActionsWorkbenchDeployTrust),
    maxSessionDuration: 3600,
  });

  new aws.iam.RolePolicy("githubActionsWorkbenchDeployPolicy", {
    name: "WorkbenchDeploy",
    role: workbenchDeployRole.id,
    policy: JSON.stringify(githubActionsWorkbenchDeploy),
  });

  // The infrastructure account's counterpart to the workbench role above,
  // step 6 of docs/infrastructure-account.md. Same shape and same reasoning:
  // inline policy, trusted by one workflow on main, and no protect while step
  // 7 is still in flight.
  const infrastructureDeployRole = new aws.iam.Role(
    "githubActionsInfrastructureDeploy",
    {
      name: "github-actions-infrastructure-deploy",
      description:
        "Infrastructure account Pulumi deploys (deploy-infrastructure). Assumed only by deploy-infrastructure.yml on thegoodparty/ops main.",
      assumeRolePolicy: JSON.stringify(githubActionsInfrastructureDeployTrust),
      maxSessionDuration: 3600,
    },
  );

  new aws.iam.RolePolicy("githubActionsInfrastructureDeployPolicy", {
    name: "InfrastructureDeploy",
    role: infrastructureDeployRole.id,
    policy: JSON.stringify(githubActionsInfrastructureDeploy),
  });

  // The Azure (Foundry) deploy role, step 2 of
  // docs/foundry-backup-provider.md. Management-account half of a workflow
  // that does not exist yet: `deploy-azure.yml` arrives in step 3, so on merge
  // this is a role nothing can assume. Its policy is the `azure` Pulumi
  // backend and nothing else - no cross-account assume, no workbench state
  // paths - because the apply needs S3 state and the passphrase and nothing
  // more.
  //
  // It also trusts `environment: azure-deploy` beside the main ref, which no
  // other role here does. A job in that environment presents the environment
  // subject rather than the ref, so the ref pin alone would refuse it. See the
  // comment on `githubActionsAzureDeployTrust` for why that is the design and
  // what it gives up.
  //
  // No protect, like the other scoped roles while their steps are in flight.
  const azureDeployRole = new aws.iam.Role("githubActionsAzureDeploy", {
    name: AZURE_DEPLOY_ROLE_NAME,
    description:
      "Azure (Foundry) Pulumi deploys. Assumed only by deploy-azure.yml, on thegoodparty/ops main or in the azure-deploy environment.",
    assumeRolePolicy: JSON.stringify(githubActionsAzureDeployTrust),
    maxSessionDuration: 3600,
  });

  new aws.iam.RolePolicy("githubActionsAzureDeployPolicy", {
    name: "AzureDeploy",
    role: azureDeployRole.id,
    policy: JSON.stringify(githubActionsAzureDeploy),
  });

  // The Google Cloud deploy role, step 1 of docs/gcp-pulumi.md. Same shape and
  // same reasoning as the Azure role above, with one difference worth stating:
  // this one's diff can merge and apply *before* anything exists in Google
  // Cloud, because the Google side is reached through Workload Identity
  // Federation and not through an AWS role. That is what lets step 1 be its own
  // PR with nothing depending on the console work.
  //
  // It trusts both the main ref and `environment: gcp-deploy`, because
  // `deploy-gcp.yml` declares that environment on every job and an environment
  // job presents the environment subject instead of the ref.
  //
  // No protect, like the other scoped roles while their steps are in flight.
  const gcpDeployRole = new aws.iam.Role("githubActionsGcpDeploy", {
    name: GCP_DEPLOY_ROLE_NAME,
    description:
      "Google Cloud Pulumi deploys. Assumed only by deploy-gcp.yml, on thegoodparty/ops main or in the gcp-deploy environment.",
    assumeRolePolicy: JSON.stringify(githubActionsGcpDeployTrust),
    maxSessionDuration: 3600,
  });

  new aws.iam.RolePolicy("githubActionsGcpDeployPolicy", {
    name: "GcpDeploy",
    role: gcpDeployRole.id,
    policy: JSON.stringify(githubActionsGcpDeploy),
  });

  // The PR preview role. Created rather than imported, and trusted only by
  // `pull_request` runs in this repo. Its policy is read-only across ops, org
  // and workbench, which is what makes it safe to hand to an unreviewed
  // branch: the PR supplies both the workflow and the Pulumi program. See
  // docs/pr-previews.md, step 4.
  //
  // No protect. Nothing outside the preview workflow depends on it yet, and it
  // should stay easy to correct while step 5 wires that workflow up.
  const previewRole = new aws.iam.Role("githubActionsPulumiPreview", {
    name: "github-actions-pulumi-preview",
    description:
      "Read-only Pulumi previews for ops, org and workbench from pull_request runs in thegoodparty/ops.",
    assumeRolePolicy: JSON.stringify(githubActionsPulumiPreviewTrust),
    maxSessionDuration: 3600,
  });

  new aws.iam.RolePolicy("githubActionsPulumiPreviewPolicy", {
    name: "Preview",
    role: previewRole.id,
    policy: JSON.stringify(githubActionsPulumiPreview),
  });

  // The Terraform plan role, step 4 of docs/deploy-role-trust.md. Trusted by
  // `pull_request` in gp-terraform-dataplatform, which plans Terraform on PRs.
  // omni's plan moved to the pull-request role.
  //
  // Unlike the preview role above, this one carries a managed policy as well
  // as its inline document. `terraform plan` reads whatever its roots manage,
  // across a dozen services, and enumerating that is a standing breakage every
  // time a root is added. `ReadOnlyAccess` covers the reads; the inline
  // document's denies remove the two things that make ReadOnlyAccess unsafe
  // here, Pulumi state and secret material, neither of which a plan needs.
  //
  // No protect. Nothing depends on it until step 5 points the workflows at it.
  const planRole = new aws.iam.Role("githubActionsPulumiPlan", {
    name: "github-actions-pulumi-plan",
    description:
      "Read-only Terraform plans from pull_request runs in thegoodparty/gp-terraform-dataplatform.",
    assumeRolePolicy: JSON.stringify(githubActionsPulumiPlanTrust),
    maxSessionDuration: 3600,
  });

  new aws.iam.RolePolicy("githubActionsPulumiPlanPolicy", {
    name: "Plan",
    role: planRole.id,
    policy: JSON.stringify(githubActionsPulumiPlan),
  });

  new aws.iam.RolePolicyAttachment("githubActionsPulumiPlanReadOnlyAttachment", {
    role: planRole.name,
    policyArn: READ_ONLY_ACCESS_ARN,
  });

  const delegateEvalRole = new aws.iam.Role("githubActionsDelegateEval", {
    name: "github-actions-delegate-eval",
    description:
      "Read-only eval runs for the delegate pr-reviewer. Assumed only by delegate-eval.yml on thegoodparty/ops main.",
    assumeRolePolicy: JSON.stringify(githubActionsDelegateEvalTrust),
    maxSessionDuration: DELEGATE_EVAL_SESSION_SECONDS,
  });

  new aws.iam.RolePolicy("githubActionsDelegateEvalPolicy", {
    name: "DelegateEval",
    role: delegateEvalRole.id,
    policy: JSON.stringify(githubActionsDelegateEval),
  });

  const delegateEvalCachePushRole = new aws.iam.Role("githubActionsDelegateEvalCachePush", {
    name: "github-actions-delegate-eval-cache-push",
    description:
      "Writes main's delegate eval results to eval-cache/. Assumed only by delegate-eval-cache-push.yml on thegoodparty/ops main; no job in delegate-eval.yml can assume it.",
    assumeRolePolicy: JSON.stringify(githubActionsDelegateEvalCachePushTrust),
    maxSessionDuration: 3600,
  });

  new aws.iam.RolePolicy("githubActionsDelegateEvalCachePushPolicy", {
    name: "DelegateEvalCachePush",
    role: delegateEvalCachePushRole.id,
    policy: JSON.stringify(githubActionsDelegateEvalCachePush),
  });

  // gp-data-platform's in-VPC jobs image push; an exception to the one-deploy-
  // role rule, recorded in docs/deploy-role-trust.md and beside the policy.
  const dataPlatformEcrPushRole = new aws.iam.Role("githubActionsDataPlatformEcrPush", {
    name: DATA_PLATFORM_ECR_PUSH_ROLE_NAME,
    description:
      "Pushes gp-data-platform's data-platform-jobs image to ECR. Assumed only by vpc-jobs-container.yml on thegoodparty/gp-data-platform main.",
    assumeRolePolicy: JSON.stringify(githubActionsDataPlatformEcrPushTrust),
    maxSessionDuration: 3600,
  });

  new aws.iam.RolePolicy("githubActionsDataPlatformEcrPushPolicy", {
    name: "DataPlatformEcrPush",
    role: dataPlatformEcrPushRole.id,
    policy: JSON.stringify(githubActionsDataPlatformEcrPush),
  });

  // The ceiling on every role omni's gp-api preview stack creates, step 6a of
  // docs/deploy-role-trust.md. Not attached to anything here: omni's
  // `packages/gp-api/deploy` sets it as the permissions boundary on its
  // preview roles, and the preview deploy role (step 6) may create a role
  // only when the request names it.
  //
  // A managed policy, unlike every document above, because a boundary has to
  // be one. The inline-only reasoning above predates the AdministratorAccess
  // attachment: the role applying this stack can now create and version a
  // managed policy like any other resource.
  //
  // No protect, like the other scoped resources here while the steps that
  // use them are in flight. Nothing refers to it until omni's half of step 6a
  // merges.
  const gpApiPreviewBoundary = new aws.iam.Policy("gpApiPreviewRoleBoundary", {
    name: GP_API_PREVIEW_ROLE_BOUNDARY_NAME,
    description:
      "Permissions boundary for the IAM roles omni's gp-api preview stack creates per pull request.",
    policy: JSON.stringify(gpApiPreviewRoleBoundary),
  });

  // The gp-api preview deploy role, step 6 of docs/deploy-role-trust.md, and
  // omni's one pull-request role. Trusted by `pull_request` runs in omni, and
  // by judge.yml on main, which runs pull request code. It applies, unlike the plan
  // and preview roles above, so its policy is scoped to preview names and
  // tags, and the roles it creates must carry the boundary above.
  //
  // It runs omni's gp-api infrastructure diff as well (step 5b), with reads
  // only. Any omni pull request can assume every role trusted on its
  // subject, so a second role for the diff would separate nothing. The same
  // reasoning moved omni's E2E report upload, its pull request image builds'
  // ECR Public login, gp-ai's pull request Terraform plan and the Universal
  // Judge sweep onto it.
  //
  // No protect. Nothing depends on it until step 7 points omni's preview and
  // teardown workflows at it.
  //
  // Four hours, for the Universal Judge sweep. It dispatches background runs
  // that take up to an hour each and polls for their artifacts, and asks for
  // a session that outlasts the poll. Every other job keeps the one-hour
  // default it asks for.
  const previewDeployRole = new aws.iam.Role("githubActionsPreviewDeploy", {
    name: "github-actions-preview-deploy",
    description:
      "omni's pull-request role: gp-api previews, teardowns and infrastructure diffs, E2E reports, image builds, Terraform plans and the Universal Judge sweep.",
    assumeRolePolicy: JSON.stringify(githubActionsPreviewDeployTrust),
    maxSessionDuration: 14400,
  });

  // The pull-request role's grants for jobs other than the gp-api preview
  // path, which do not fit beside the inline document above.
  const pullRequestJobsPolicy = new aws.iam.Policy("githubActionsPullRequestJobs", {
    name: PULL_REQUEST_JOBS_POLICY_NAME,
    description:
      "omni pull-request role grants beyond gp-api previews: E2E report uploads, the Universal Judge sweep and Terraform plans, with the denies that bound ReadOnlyAccess.",
    policy: JSON.stringify(githubActionsPullRequestJobs),
  });

  const pullRequestJobsAttachment = new aws.iam.RolePolicyAttachment(
    "githubActionsPullRequestJobsAttachment",
    {
      role: previewDeployRole.name,
      policyArn: pullRequestJobsPolicy.arn,
    },
  );

  // After the managed policy, because the denies on prod-tagged resources
  // moved there from this document: the role is never without them, not
  // even for the length of one apply.
  new aws.iam.RolePolicy(
    "githubActionsPreviewDeployPolicy",
    {
      name: "PreviewDeploy",
      role: previewDeployRole.id,
      policy: JSON.stringify(githubActionsPreviewDeploy),
    },
    { dependsOn: [pullRequestJobsPolicy, pullRequestJobsAttachment] },
  );

  // For gp-ai's pull request Terraform plan, which reads whatever its dev
  // roots manage, as on the plan role. Attached only after the denies in
  // `githubActionsPullRequestJobs` are in place, so the role never holds
  // `ReadOnlyAccess` without them, not even for the length of one apply.
  new aws.iam.RolePolicyAttachment(
    "githubActionsPreviewDeployReadOnlyAttachment",
    { role: previewDeployRole.name, policyArn: READ_ONLY_ACCESS_ARN },
    { dependsOn: [pullRequestJobsPolicy, pullRequestJobsAttachment] },
  );

  const webSearchPolicy = new aws.iam.Policy("githubActionsWebSearch", {
    name: "GitHubActionsWebSearch",
    description: "Use the AWS-managed AgentCore web search tool in us-west-2.",
    policy: JSON.stringify({ Version: "2012-10-17", Statement: [agentCoreWebSearch] }),
  });

  const scopedCiRoles = {
    previewDeployRole,
    orgDeployRole,
    workbenchDeployRole,
    infrastructureDeployRole,
    azureDeployRole,
    gcpDeployRole,
    previewRole,
    planRole,
    delegateEvalRole,
    delegateEvalCachePushRole,
    dataPlatformEcrPushRole,
  };

  const webSearchAttachments = Object.entries(scopedCiRoles).map(([key, role]) =>
    new aws.iam.RolePolicyAttachment(`githubActionsWebSearch-${key}`, {
      role: role.name,
      policyArn: webSearchPolicy.arn,
    }),
  );

  return {
    ...scopedCiRoles,
    gpApiPreviewBoundary,
    deployRole,
    deployPolicy,
    webSearchPolicy,
    webSearchAttachments,
  };
};
