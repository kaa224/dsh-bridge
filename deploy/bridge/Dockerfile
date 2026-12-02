# Runtime image for the DSH bridge container.
#
# The bridge itself is plain Node, but the DSH runs it launches must be able to
# work like a developer: git, ssh and the GitHub CLI, plus python3 for ad-hoc
# scripts. Credentials are NOT baked in — they are mounted read-only at run time
# by run-container.sh.
FROM node:24-bookworm-slim

ARG GH_VERSION=2.46.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      openssh-client \
      python3 \
 && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
      -o /tmp/gh.tar.gz \
 && tar -xzf /tmp/gh.tar.gz -C /tmp \
 && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
 && rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_amd64" \
 && gh --version

# Repositories under /var/lib/sheet-agent are root-owned bind mounts; without
# this, git refuses to work in them ("dubious ownership").
RUN git config --system --add safe.directory '*'

WORKDIR /opt/sheet-bridge
