#!/bin/sh
set -e

# See deploy/deploy.sh for why preview mode is an explicit variable and never
# writes. This project has no image to resolve. The one preview-specific
# setting is which role the provider assumes: the read-only `pulumi-preview`
# instead of the admin `pulumi-deploy`. See docs/infrastructure-account.md,
# step 11.
PREVIEW=false
if [ "$PULUMI_MODE" = "preview" ]; then
  PREVIEW=true
fi

# Restrict the apply to a subset of the stack, for `deploy-infrastructure.yml`.
#
# The agent Lambdas run from a container image in an ECR repository this stack
# creates, so the image cannot be pushed until the repository exists and the
# function cannot be created until the image is pushed. The workflow therefore
# runs this script twice: once with the agent functions excluded, which creates
# the repository and leaves everything else to update, then pushes the image,
# then runs the full apply now that ECR has it.
#
# Two exclusions, both or neither: the functions, and the per-function async
# invoke config. The invoke config names its function by a literal name rather
# than taking the resource's output, so excluding only the function would leave
# the config to be created against a function that does not exist yet. Excluding
# the function alone is the silent failure mode this pair exists to prevent, so a
# half-set pair is an error rather than a pass.
#
# Both patterns match by resource *type and name* with a glob over the stack and
# project, so renaming the stack does not silently stop matching.
# `agents/agents.test.ts` checks them against the logical names `agents/index.ts`
# declares, and checks that no ECR repository is excluded, so a future edit
# cannot quietly let a function into this pass or the repository out of it.
#
# Ignored in preview mode: a preview is not a write, and a constrained preview
# would be a plan for something this script does not do.
DEPLOY_EXCLUDE_AGENT_FUNCTIONS=${DEPLOY_EXCLUDE_AGENT_FUNCTIONS:-}
DEPLOY_EXCLUDE_AGENT_INVOKE_CONFIG=${DEPLOY_EXCLUDE_AGENT_INVOKE_CONFIG:-}

# Mirrors deploy-workbench/deploy.sh, plus the role names below.
#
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

  # --create only in CI, and never in preview mode. Without this guard, running
  # the script locally to "just preview" writes a new stack into the shared
  # state bucket before reaching the preview at all. Locally, against a stack
  # that does not exist yet, `stack select` fails with "no stack named
  # organization/infrastructure/main found"; that is the honest outcome, and
  # the way to see the plan before the stack exists is a throwaway local
  # backend, not a write to the shared one.
  if [ "$CI" = "true" ] && [ "$PREVIEW" != "true" ]; then
    pulumi stack select "organization/infrastructure/main" --create
  else
    pulumi stack select "organization/infrastructure/main"
  fi

  # Every resource in this project must name the provider in index.ts, which
  # assumes a role into 394495727159. The default provider does not, so a
  # resource that omits `{ provider }` would be created in the management
  # account instead. This makes Pulumi refuse it, with "Default provider for
  # 'aws' disabled. <urn> must use an explicit provider."
  pulumi config set --path 'pulumi:disable-default-providers[0]' aws

  # Only for the region default; the tags are set on the provider in index.ts,
  # because aws:defaultTags applies to the default provider and this stack has
  # none.
  pulumi config set aws:region "${AWS_REGION:-us-west-2}"

  # Set in both modes, not left to the program's default. The config file is
  # local and persists, so a local preview that set `pulumi-preview` and did
  # not set it back would repoint the next apply at the read-only role. The
  # names match `PREVIEW_ROLE_NAME` in preview-role.ts and `DEPLOY_ROLE_NAME`
  # in deploy-role.ts.
  if [ "$PREVIEW" = "true" ]; then
    pulumi config set providerRoleName pulumi-preview
  else
    pulumi config set providerRoleName pulumi-deploy
  fi

  # The dedicated impersonation admin the Google group read delegates to
  # (manual Google setup step 4 in docs/google-group-sync.md). Deployment
  # state, not policy: `group-sync-lambda.ts` reads it as
  # `googleImpersonationEmail` and sets `GOOGLE_IMPERSONATION_EMAIL` on the
  # function. Until it is set the handler aborts every pair with
  # `source-read-failed` and writes nothing, so this line is what makes a
  # first successful run possible.
  #
  # Set here rather than in a checked-in `Pulumi.*.yaml`, for the same reason
  # `providerRoleName` is: that file is local and gitignored (docs/pr-previews.md),
  # so a value that has to survive into the apply is declared in this script.
  # The address is engineer-confirmed; if the mailbox differs, this is the one
  # line to change.
  pulumi config set googleImpersonationEmail svc-identity-group-sync@goodparty.org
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
  if [ -n "$DEPLOY_EXCLUDE_AGENT_FUNCTIONS" ] || [ -n "$DEPLOY_EXCLUDE_AGENT_INVOKE_CONFIG" ]; then
    if [ -z "$DEPLOY_EXCLUDE_AGENT_FUNCTIONS" ] || [ -z "$DEPLOY_EXCLUDE_AGENT_INVOKE_CONFIG" ]; then
      echo "Error: set both DEPLOY_EXCLUDE_AGENT_FUNCTIONS and DEPLOY_EXCLUDE_AGENT_INVOKE_CONFIG, or neither" >&2
      exit 1
    fi
    # Quoted, because each pattern contains `*` and `:` and the shell must not
    # expand or split on either.
    pulumi up --diff --yes \
      --exclude "$DEPLOY_EXCLUDE_AGENT_FUNCTIONS" \
      --exclude "$DEPLOY_EXCLUDE_AGENT_INVOKE_CONFIG"
  else
    pulumi up --diff --yes
  fi
else
  pulumi preview --diff
fi
