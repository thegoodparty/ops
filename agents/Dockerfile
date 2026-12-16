# The internal agents' Lambda image.
#
# A container image rather than a zip archive because the shared repo tools
# (`agents/tools/repo.ts`) shell out to `git` and `gh`, and the zip Node runtime
# ships neither: `docker run --rm --entrypoint sh public.ecr.aws/lambda/nodejs:22
# -c 'git --version'` is command not found. The base image is Amazon Linux 2023
# with the Node 22 runtime and the Lambda runtime interface client already in
# it, so `dnf` can install the two binaries the tools need.
#
# `gh` is not in the AL2023 repositories, and the GitHub rpm repository's
# signature does not verify under dnf here, so the release tarball is pinned by
# version and fetched from GitHub. `tar` and `gzip` are needed to unpack it and
# are not in the base image either.
#
# The handler is the bundle from `npm run build:agents`, which marks `@aws-sdk/*`
# external; those packages are in the base image's `/var/runtime/node_modules`
# and on the NODE_PATH the runtime sets, so the image installs no npm
# dependencies of its own.

FROM public.ecr.aws/lambda/nodejs:22

ARG GH_VERSION=2.96.0

RUN dnf install -y git tar gzip && dnf clean all

RUN curl -fsSL \
      "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
    | tar -xz -C /tmp \
    && mv "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
    && rm -rf "/tmp/gh_${GH_VERSION}_linux_amd64"

COPY dist/agent-lambda/handler.js ${LAMBDA_TASK_ROOT}/

CMD ["handler.handler"]
