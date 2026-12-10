#!/bin/sh
set -e

# Step 3 of `docs/foundry-backup-provider.md`: this project's stack and its CI
# credential chain. Step 4c adds the directory provider below, configured from
# the credential this script already establishes.
#
# Mirrors `deploy-org/deploy.sh`: neither project builds a container, so there
# is no image plumbing. Two things are this project's own -- the stack name,
# which the `azure` Pulumi state paths in `ci-roles/policies.ts` are keyed by,
# and the subscription, which is a precondition of the stack rather than a
# resource in it (plan section 3.2).
#
# See `deploy/deploy.sh` for why preview mode is an explicit variable and never
# writes.
PREVIEW=false
if [ "$PULUMI_MODE" = "preview" ]; then
  PREVIEW=true
fi

# The subscription is the one input this stack cannot derive and cannot
# default. Checked before anything is set up, so a run wired to the wrong
# environment variable fails before it reaches the backend.
if [ -z "$AZURE_SUBSCRIPTION_ID" ]; then
  echo "Error: AZURE_SUBSCRIPTION_ID is not set" >&2
  exit 1
fi

# The passphrase is the same one every stack in this backend uses. The role
# running this holds ssm:GetParameter on exactly this parameter and nothing
# else; see the PulumiStatePassphrase statement in
# deploy/components/ci-roles/policies.ts.

PULUMI_CONFIG_PASSPHRASE=$(aws ssm get-parameter \
  --name "pulumi-state-config-passphrase" \
  --with-decryption \
  --query "Parameter.Value" \
  --output text)

if [ -z "$PULUMI_CONFIG_PASSPHRASE" ]; then
  echo "Error: Failed to pull pulumi state config passphrase from SSM" >&2
  exit 1
fi

export PULUMI_CONFIG_PASSPHRASE

# Setup writes to stderr so that, in the JSON preview pass, stdout carries only
# the JSON document. `pulumi login` in particular prints a banner to stdout,
# which otherwise corrupts it.
{
  pulumi login s3://goodparty-iac-state

  # --create only in CI. Without this guard, running the script locally to
  # "just preview" writes a new stack into the shared state bucket before
  # reaching the preview at all -- a side effect that has to be dodged by hand,
  # by pointing PULUMI_BACKEND_URL at a throwaway local backend. Locally,
  # against a stack that does not exist yet, `stack select` fails with "no
  # stack named organization/azure/main found", which is the honest outcome.
  if [ "$CI" = "true" ] && [ "$PREVIEW" != "true" ]; then
    pulumi stack select "organization/azure/main" --create
  else
    pulumi stack select "organization/azure/main"
  fi

  # The provider's own config, in the `azure-native` namespace, because that is
  # where `@pulumi/azure-native` reads it. `index.ts` requires the subscription
  # rather than defaulting it, so this line is what a run without one fails on
  # -- before it plans anything.
  pulumi config set azure-native:subscriptionId "$AZURE_SUBSCRIPTION_ID"

  # Whether the model deployments are created. Defaults to false in the program
  # and is set explicitly here so the stack's config never depends on a default
  # having been left alone. The workflow passes `AZURE_CREATE_DEPLOYMENTS=1`
  # since the subscription moved to Foundry's Tier 1 (§3.2b), and the flag is
  # still honoured rather than hard-coded true: a local run or a preview that
  # does not set it creates the account and no deployment.
  if [ "$AZURE_CREATE_DEPLOYMENTS" = "1" ]; then
    pulumi config set azure-native:createDeployments true
  else
    pulumi config set azure-native:createDeployments false
  fi

  # Configuration, not a resource: both are recorded on the account step 4
  # creates, and a wrong one is a recreate rather than a rename.
  pulumi config set azure-native:location "${AZURE_LOCATION:-westus3}"

  # Optional here (the provider derives the directory from the credential), and
  # set when the workflow supplies it so the stack records which tenant the
  # subscription belongs to. `index.ts` exports it as empty when absent rather
  # than inventing a value.
  if [ -n "$AZURE_TENANT_ID" ]; then
    pulumi config set azure-native:tenantId "$AZURE_TENANT_ID"
  fi

  # The directory provider's config, in its own `azuread` namespace, because
  # that is where `@pulumi/azuread` reads it. It is a *second* provider for one
  # reason: app registrations and service principals are Microsoft Graph
  # objects and `@pulumi/azure-native` is the ARM API (plan §7.1, step 4c).
  #
  # **It reuses the credential this job already has. There is no second app
  # registration and no second federated credential**, which is the decision of
  # record: one Entra app registration, one subject
  # (`repo:thegoodparty/ops:environment:azure-deploy`), every Azure provider the
  # deploy needs.
  #
  # The reuse is not an assumption about how the provider works; it follows the
  # same chain `azure-native` already rides. `azure/login` exchanges the GitHub
  # OIDC token and writes a token for the deploy SP into the Azure CLI's
  # credential store, and the workflow passes `AZURE_CLIENT_ID`,
  # `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` from `vars.*`, so:
  #
  #   - `useOidc` true has the provider exchange the GitHub token itself. It
  #     reads `ACTIONS_ID_TOKEN_REQUEST_TOKEN`/`_URL` (which Actions sets) and
  #     requests its token with audience `api://AzureADTokenExchange` -- the
  #     same audience the federated credential pins -- so it presents the same
  #     subject the existing login does. GitHub issues one token per run per
  #     audience, so both providers get the same exchange.
  #   - `useCli` true, which is this provider's default, falls back to
  #     `az account get-access-token` against the CLI session `azure/login`
  #     established. That is what `azure-native` already uses on every run, and
  #     it needs no additional credential either.
  #
  # In the provider's own source both are one switch: `useOidc` sets
  # `EnableAuthenticationUsingOIDC` and `EnableAuthenticationUsingGitHubOIDC`,
  # and the OIDC branch is tried before the CLI one when a token can be
  # configured. Setting both means the run works whichever of the two it reaches.
  #
  # They are set explicitly rather than left to defaults, because a default that
  # happens to work is exactly the sort of thing a later provider upgrade
  # changes quietly. The client and tenant ids are the deploy app's, the same
  # two repository variables the Azure login step reads; neither is a secret.
  #
  # The ids are set only when supplied, like `azure-native:tenantId` above, so a
  # local run under `az login` keeps working: with no client id the OIDC path
  # cannot configure itself and `useCli` answers, which is the developer loop
  # `deploy.sh` already documents.
  pulumi config set azuread:useOidc true
  pulumi config set azuread:useCli true
  if [ -n "$AZURE_CLIENT_ID" ]; then
    pulumi config set azuread:clientId "$AZURE_CLIENT_ID"
  fi
  if [ -n "$AZURE_TENANT_ID" ]; then
    pulumi config set azuread:tenantId "$AZURE_TENANT_ID"
  fi
  # The receiver for the role-assignment alert, in the `azure-native`
  # namespace beside everything else this stack reads. Optional: the program
  # defaults it to the workbench alias (`deploy-azure/alerts.ts` mirrors it
  # rather than importing `deploy-workbench/`, and says why), so this is only
  # set when somebody needs a different mailbox. It is not a secret.
  #
  # **The receiver must be OTP-verified before this runs.** Microsoft's action
  # group documentation: an email address has to be verified with a one-time
  # passcode within 30 minutes of the action group being saved, and an
  # unverified receiver cannot receive alert or test notifications. A pipeline
  # apply creates the action group at 2am and nobody is reading the group
  # mailbox then, so verification is the runbook's first step, not a follow-up
  # (`docs/runbooks.md`, "A role assignment was written by the deploy service
  # principal"). Verification is per-tenant and persists across action groups,
  # so it is a one-time act: one one-time passcode, verified once per tenant.
  # Open the action group in the portal and select "Resend" if it expired.
  if [ -n "$AZURE_ROLE_ASSIGNMENT_ALERT_EMAIL" ]; then
    pulumi config set azure-native:roleAssignmentAlertEmail \
      "$AZURE_ROLE_ASSIGNMENT_ALERT_EMAIL"
  fi

  # **The deploy service principal's object id, and the value this script
  # cannot default.** The role-assignment alert filters Activity Log on
  # `caller`, and `caller` is the service principal's object id when the writer
  # is an app — not the application (client) id. Setting the client id here (or
  # in the repository variable) is the silent failure: the alert is created, it
  # reads as configured, and it never matches an event.
  #
  # The program throws when it is unset rather than creating an unfiltered
  # alert, so an apply without this fails at evaluation with a message naming
  # the blade. In CI it comes from the `DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID`
  # repository variable; the name differs from `AZURE_CLIENT_ID` on purpose,
  # so the two cannot be swapped without the names disagreeing.
  #
  # Not a secret: an object id is an identifier, and §7.1's own bootstrap
  # command takes one on the command line.
  if [ -n "$DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID" ]; then
    pulumi config set azure-native:deployServicePrincipalObjectId \
      "$DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID"
  fi
} 1>&2

if [ "$PREVIEW" = "true" ]; then
  # Same single-invocation, two-pass contract as deploy/deploy.sh; see
  # docs/pr-previews.md, step 5.
  if [ -n "$PULUMI_PREVIEW_JSON" ]; then
    pulumi preview --json > "$PULUMI_PREVIEW_JSON" || true
  fi
  pulumi preview --diff
  exit $?
fi

if [ "$CI" = "true" ]; then
  pulumi up --diff --yes
else
  pulumi preview --diff
fi
