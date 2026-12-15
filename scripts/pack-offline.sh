#!/bin/sh
# Keep the portable build independent of local runs, Python and model configuration.
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
out=$(mktemp dist/.offline-XXXXXX)
trap 'rm -f "$out"' EXIT
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode='u+rw,go+r,go-w' \
  --transform='s,^,harness-offline/,' -czf "$out" \
  package.json package-lock.json tsconfig.json scripts/pack-offline.sh scripts/build-engines.mjs \
  scripts/run-ts-tests.mjs scripts/typescript-sources.mjs \
  docs/typescript-offline.md docs/typescript-integrity.md \
  src/harness/integrity/*.mts src/harness/integrity/engine.mjs \
  src/harness/offline/*.mts src/harness/offline/ctf/*.mts src/harness/offline/engine.mjs src/harness/offline/csv-parse-LICENSE \
  src/harness/core/*.mts src/harness/typescript-sources.json \
  tests/integrity/*.test.mts tests/offline/*.test.mts \
  examples/offline-ctf/agent.mjs examples/offline-ctf/run.sh examples/offline-ctf/demo.json \
  examples/offline-ctf/entities-LICENSE examples/offline-ctf/README.md \
  examples/offline-ctf/package.json examples/offline-ctf/tests/agent.test.mjs
mv "$out" dist/harness-offline.tar.gz
