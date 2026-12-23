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

  # The bash tool's image tag: the commit being deployed. A fixed `latest` would
  # leave the runtime's containerUri unchanged on a Dockerfile edit, so the new
  # image would never reach a session. Only an apply pushes an image, so only an
  # apply sets the tag; a preview keeps whatever tag the stack already holds, and
  # no preview can plan a move to a tag nothing pushed.
  if [ -n "${IMAGE_TAG:-}" ]; then
    pulumi config set sandboxImageTag "$IMAGE_TAG"
  elif [ "$PREVIEW" = "true" ]; then
    # A preview has no new image to point at, and the stack config file is not
    # committed, so it reads the tag the deployed stack holds instead of
    # planning a move to a placeholder or a tag nothing pushed.
    deployed=$(pulumi stack output sandboxImageTag 2>/dev/null || true)
    if [ -n "$deployed" ]; then
      pulumi config set sandboxImageTag "$deployed"
    fi
  fi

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
  pulumi up --diff --yes
else
  pulumi preview --diff
fi
