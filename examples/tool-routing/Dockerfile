# Container image for the tool-routing example.
#
# Stages the computerd binary out of ./build/ (written by the
# predev / predeploy hooks, which run `build:bin` in @cloudflare/computerd
# and copy the linux-x64 SEA binary into place). Building from source
# keeps the daemon in lockstep with the Workspace code: the published
# GHCR images predate the RPC_CLIENT_SECRET auth handshake the current
# DO requires, and the backend refuses an image that does not enforce it.
#
# computerd mounts a FUSE filesystem at MOUNT_POINT so exec'd commands
# see the same VFS the isolate writes to. With FUSE_MOUNT=auto (below)
# the same image works in both directions: Cloudflare Containers expose
# /dev/fuse to the workload, so the real FUSE backend mounts; `wrangler
# dev` doesn't, so computerd falls back to the userspace shim.
#
# node + npm are added so the npm-install tool has a real package
# manager to run.

FROM debian:stable-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      fuse3 libfuse2t64 ca-certificates curl gnupg git \
 && mkdir -p /etc/apt/keyrings \
 && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
      > /etc/apt/sources.list.d/nodesource.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

COPY build/computerd-linux-x64 /usr/local/bin/computerd

ENV PORT=8080
ENV MOUNT_POINT=/workspace
ENV FUSE_MOUNT=auto
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/computerd"]
