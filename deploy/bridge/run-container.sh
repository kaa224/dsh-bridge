#!/usr/bin/env bash
# Recreate the DSH bridge container with the unified runtime.
#
# The image adds git, ssh, gh and python3; credentials and user skills are
# mounted read-only from the host, so a recreated container keeps the same
# capabilities without baking secrets into the image.
#
# Sessions and working files live in /var/lib/sheet-agent (bind mount) and are
# not touched by a container recreation.
set -euo pipefail

NAME=dsh-sheet-bridge
IMAGE=dsh-sheet-bridge:unified

if pgrep -f 'dsh .*headless' >/dev/null 2>&1; then
  echo "refusing to recreate: a dsh headless run is active" >&2
  exit 1
fi

docker rm -f "$NAME" >/dev/null 2>&1 || true

exec docker run -d --name "$NAME" \
  --network host \
  --restart unless-stopped \
  --env-file /opt/sheet-bridge/bridge.env \
  --workdir /opt/sheet-bridge \
  -v /opt/sheet-bridge:/opt/sheet-bridge \
  -v /opt/dsh-0.2.2:/opt/dsh-0.2.2:ro \
  -v /var/lib/sheet-agent:/var/lib/sheet-agent \
  -v /root/.ssh:/root/.ssh:ro \
  -v /root/.gitconfig:/root/.gitconfig:ro \
  -v /root/.config/gh:/root/.config/gh:ro \
  -v /root/.dsh/skills:/var/lib/sheet-agent/home/skills:ro \
  "$IMAGE" node /opt/sheet-bridge/bridge.mjs
