#!/bin/sh
set -e

# Resolve the script's own directory first: the stack-name check below imports
# `projects.ts` from it, so the check works from any working directory rather
# than only from `deploy-gcp/`.
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

# See deploy/deploy.sh for why preview mode is an explicit variable and never
# writes. This project has no image to resolve and no cross-account assume: the
# job's AWS credentials only reach the state bucket and its passphrase.
PREVIEW=false
if [ "$PULUMI_MODE" = "preview" ]; then
  PREVIEW=true
fi

# The stack this run deploys. The workflow passes it from its matrix; a local run
# defaults to `main`.
#
# One invocation is one stack, because one job authenticates as one service
# account (`docs/gcp-pulumi.md` §2.2 item 3). In CI there is no default: a job
# whose matrix entry lost its GCP_STACK would otherwise apply `main` while
# authenticated as another project's account, which is the misdirected run the
# matrix exists to prevent.
if [ "$CI" = "true" ] && [ -z "$GCP_STACK" ]; then
  echo "Error: GCP_STACK is unset in CI" >&2
  exit 1
fi
GCP_STACK=${GCP_STACK:-main}

# The stack-to-project table lives in TypeScript, in `projects.ts`, because the
# Pulumi program asserts against that same table (`index.ts`) -- two copies would
# be two places to be wrong. This is the shell asking the one copy, through the
# `tsx` the repository already has (`npm run script` is the same tool).
#
# `require`, not a dynamic `import()`: the repository is `"type": "commonjs"`,
# and under it a dynamic import of a CommonJS module resolves to
# `{ default: exports }` rather than to the exports, so `m.isGcpStack` would be
# undefined and the check would fail for every stack including a valid one. The
# plan's `docs/gcp-pulumi.md` §2.2 sketch writes the dynamic form; this is the
# form that runs.
#
# The assignment happens BEFORE anything is selected, and the result is tested
# explicitly. `pulumi config set gcpProject "$(gcp_project_id ...)"` does not
# stop the script when the helper fails: the `exit 1` inside `$(...)` exits only
# the subshell, and `set -e` looks at `pulumi config set`, which succeeds with an
# empty value. Validating first is what makes a typo loud before
# `stack select --create` can write a stray stack into `goodparty-iac-state`.
gcp_project_id() {
  "$SCRIPT_DIR/../node_modules/.bin/tsx" -e \
    "const m = require('$SCRIPT_DIR/projects'); if (!m.isGcpStack('$1')) { console.error('unknown GCP stack: $1'); process.exit(1) } console.log(m.PROJECTS['$1'])"
}

GCP_PROJECT=$(gcp_project_id "$GCP_STACK") || exit 1
if [ -z "$GCP_PROJECT" ]; then
  echo "Error: no Google Cloud project mapped to stack $GCP_STACK" >&2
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

  # --create only in CI, and never in preview mode. Without this guard, running
  # the script locally to "just preview" writes a new stack into the shared state
  # bucket before reaching the preview at all -- the near-miss
  # `deploy-infrastructure/deploy.sh:40-52` records. Locally, against a stack
  # that does not exist yet, `stack select` fails with "no stack named
  # organization/gcp/main found"; that is the honest outcome, and the way to see
  # the plan before the stack exists is a throwaway local backend.
  if [ "$CI" = "true" ] && [ "$PREVIEW" != "true" ]; then
    pulumi stack select "organization/gcp/$GCP_STACK" --create
  else
    pulumi stack select "organization/gcp/$GCP_STACK"
  fi

  # Every resource in this project must name the provider in `index.ts`, which
  # is the only one pointed at the stack's Google Cloud project. Without this,
  # a resource that omits `{ provider }` lands in whatever project the ambient
  # credentials resolve to -- for a federated token, the pool's project or the
  # impersonated account's quota project -- which is a wrong-project create that
  # looks like a clean apply. Pulumi then refuses it with "Default provider for
  # 'gcp' disabled. <urn> must use an explicit provider."
  pulumi config set --path 'pulumi:disable-default-providers[0]' gcp

  # The one config key the program requires, set from `projects.ts` rather than
  # from a literal or a GitHub variable. It is set here because `Pulumi.*.yaml`
  # is local and gitignored (`docs/pr-previews.md`), so a value that must survive
  # into the apply is declared in the script; and it comes from the same table
  # the program asserts against, so the two cannot disagree.
  pulumi config set gcpProject "$GCP_PROJECT"

  # Only for the region default. The labels are on the provider in `index.ts`;
  # the Google provider has no stack-config equivalent that would apply without
  # one.
  pulumi config set gcpRegion "${GCP_REGION:-us-central1}"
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
