#!/bin/bash
# Build the sandbox image. The same Dockerfile serves the laptop, the eval job and
# AgentCore, so the tag is the only difference:
#
#   scripts/build-sandbox-image.sh           # local, for docker and evals
#   scripts/build-sandbox-image.sh --push    # push to the runtime's ECR
#
# AgentCore runs ARM64 and the runtime is deployed for it, so the ECR build is
# built for linux/arm64 whether or not the machine doing the build is. The local
# tag is the host platform so `docker run` does not pay for emulation.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SANDBOX="$HERE/agents/sandbox"
REPOSITORY="${SANDBOX_REPOSITORY:-agent-sandbox}"
REGION="${AWS_REGION:-us-west-2}"
ACCOUNT="${INFRASTRUCTURE_ACCOUNT_ID:-394495727159}"

if [[ "${1:-}" == "--push" ]]; then
  # The ECR repository is in the infrastructure account, and the deploy job's
  # identity is in the management account. The same hop the stack's provider
  # makes, so the push lands in the account the runtime reads from.
  ASSUME_ROLE="${SANDBOX_PUSH_ROLE:-arn:aws:iam::${ACCOUNT}:role/pulumi-deploy}"
  CREDS="$(aws sts assume-role \
    --role-arn "$ASSUME_ROLE" \
    --role-session-name "sandbox-image-push" \
    --query Credentials --output json)"
  export AWS_ACCESS_KEY_ID="$(echo "$CREDS" | python3 -c 'import json,sys;print(json.load(sys.stdin)["AccessKeyId"])')"
  export AWS_SECRET_ACCESS_KEY="$(echo "$CREDS" | python3 -c 'import json,sys;print(json.load(sys.stdin)["SecretAccessKey"])')"
  export AWS_SESSION_TOKEN="$(echo "$CREDS" | python3 -c 'import json,sys;print(json.load(sys.stdin)["SessionToken"])')"

  REGISTRY="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com"
  aws ecr get-login-password --region "$REGION" |
    docker login --username AWS --password-stdin "$REGISTRY"
  docker buildx build --platform linux/arm64 \
    -t "$REGISTRY/$REPOSITORY:latest" --push "$SANDBOX"
  echo "pushed $REGISTRY/$REPOSITORY:latest"
else
  docker build -t agent-sandbox:local "$SANDBOX"
  echo "built agent-sandbox:local"
fi
