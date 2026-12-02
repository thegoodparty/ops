# The candidate container for `delegate eval`, run by
# `candidate-container.ts`. Nothing is copied in: the PR's tree and the case
# snapshot are read-only mounts, so the image only needs a Node at the version
# `.nvmrc` pins plus the two programs a replay shells out to. `npm ci` inside
# the container installs the rest from the PR's own lockfile.
FROM public.ecr.aws/docker/library/node:22.23.4-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git gh \
  && rm -rf /var/lib/apt/lists/*

# No USER line: the runner passes its own uid and gid, so the results the
# container writes are already the runner's to read and upload. A uid that is
# not in /etc/passwd still needs one writable place to work in, and this one is
# thrown away with the container.
RUN install -d -m 0777 /work

CMD ["bash", "-lc", "exit 1"]
