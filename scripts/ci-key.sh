#!/usr/bin/env bash
# Content-derived CI cache keys (issue #98).
# Single source of truth for model-check, conformance, and .tlc/graph keys.
# Bump EPOCH below to force a full uncached run of all jobs.
set -euo pipefail

EPOCH="v1"
JAVA="21"
NODE="22"

mode="${1:-}"
flag="${2:-}"

case "$mode" in
  model-check)
    header="epoch=$EPOCH java=$JAVA"
    paths=(
      spec
      scripts/tlc.sh
      scripts/fetch-tlc.sh
      scripts/tla2tools.lock
      scripts/ci-key.sh
      .github/workflows/ci.yml
    )
    ;;
  conformance)
    header="epoch=$EPOCH java=$JAVA node=$NODE"
    paths=(
      spec
      core
      scripts/tlc.sh
      scripts/tlc-graph.sh
      scripts/tlc-graphs.sh
      scripts/fetch-tlc.sh
      scripts/tla2tools.lock
      scripts/ci-key.sh
      package.json
      package-lock.json
      tsconfig.json
      vitest.conformance.config.ts
      .github/workflows/ci.yml
    )
    ;;
  graph)
    header="epoch=$EPOCH java=$JAVA"
    paths=(
      spec
      scripts/tlc-graph.sh
      scripts/tlc-graphs.sh
      scripts/fetch-tlc.sh
      scripts/tla2tools.lock
      scripts/ci-key.sh
    )
    list_tree() {
      git ls-tree -r HEAD -- "${paths[@]}"
      git ls-tree -r HEAD -- core/test | awk '$4 ~ /\.cfg$/'
    }
    ;;
  *)
    echo "usage: $0 <model-check|conformance|graph> [--inputs]" >&2
    exit 2
    ;;
esac

if ! declare -F list_tree >/dev/null; then
  list_tree() {
    git ls-tree -r HEAD -- "${paths[@]}"
  }
fi

if [ "$flag" = "--inputs" ]; then
  echo "$header"
  list_tree
  exit 0
fi

{
  echo "$header"
  list_tree
} | sha256sum | cut -d' ' -f1
