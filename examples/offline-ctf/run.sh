#!/bin/sh
set -eu
base=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# Fail closed if unprivileged network namespaces are disabled.
exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 \
  /usr/bin/unshare --user --map-root-user --net -- \
  /usr/bin/node "$base/agent.mjs" "$@"
