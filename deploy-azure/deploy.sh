#!/bin/sh
set -e

# Step 3 of `docs/foundry-backup-provider.md`: this project's stack and its CI
# credential chain. No Azure resource exists after this runs, and the apply is
# expected to report an empty update.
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

# The NAT EIP the account's network ACL allows. Also required, and for a
# security reason rather than a convenience: the program refuses to create an
# account with no allowlist, and the alternative default is `Allow`.
#
# Config rather than a constant in the program because this workflow applies on
# every push to main: a placeholder committed in `foundry.ts` would be a red
# deploy on every merge until somebody replaced it, which is exactly how a
# required-but-manual value gets smuggled in as a literal nobody re-checks.
if [ -z "$AZURE_NAT_EGRESS_IP" ]; then
  echo "Error: AZURE_NAT_EGRESS_IP is not set" >&2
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

  # The one source the account's network ACL allows. `azure-native:` namespace
  # because that is where `index.ts` reads it from (`egressIpConfigKey`).
  pulumi config set azure-native:egressIp "$AZURE_NAT_EGRESS_IP"

  # Whether the model deployments are created. Defaults to false in the program
  # and is set explicitly here so the stack's config never depends on a default
  # having been left alone. `AZURE_CREATE_DEPLOYMENTS=1` once the subscription
  # holds Foundry quota (§3.2b); until then the account is created and the
  # deployment is not, which keeps main green.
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
