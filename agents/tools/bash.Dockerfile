# The box an agent's bash tool runs in. One image, two places: docker on a
# laptop or in an eval, AgentCore Runtime in production.
#
# AgentCore requires an HTTP server on 8080 answering GET /ping, and nothing ever
# calls it: commands arrive through InvokeAgentRuntimeCommand, out of band. The
# responder serves that contract and no more, which is why the image has no
# language runtime in it at all.
#
# AgentCore runs ARM64 unless the runtime is x86_64 on platform version V2, so
# a build for it is `docker buildx build --platform linux/arm64`.
#
# safe.directory: the docker box bind-mounts a checkout made by the host user
# while the container runs as root, and alpine's git refuses a repo owned by
# another uid with "dubious ownership".
FROM alpine:3.20

# coreutils for GNU timeout: busybox's signals only the process it started, so a
# `sleep 30; echo done` leaves the child running and the pipe open past the
# deadline. GNU moves the command into its own group and signals the group.
RUN apk add --no-cache bash git ripgrep socat coreutils
COPY bash-respond.sh /usr/local/bin/respond
RUN chmod +x /usr/local/bin/respond && mkdir -p /workspace \
  && git config --system --add safe.directory '*'

WORKDIR /workspace
EXPOSE 8080

CMD ["socat", "TCP-LISTEN:8080,reuseaddr,fork", "EXEC:/usr/local/bin/respond"]
