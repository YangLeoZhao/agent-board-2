#!/usr/bin/env bash
# Content-derived CI cache keys (issue #98).
# Single source of truth for model-check, conformance, and .tlc/graph keys, and for the
# files of the keyed tree each runs in (scripts/keyed-run.sh, issue #169): the hash covers
# exactly the files `--files` lists.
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
      scripts/keyed-run.sh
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
      scripts/keyed-run.sh
      package.json
      package-lock.json
      tsconfig.json
      vitest.conformance.config.ts
      scripts/conformance.sh
      scripts/mutants.ts
      scripts/mutants.count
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
      scripts/keyed-run.sh
      core/test
    )
    keep='!($0 ~ /^core\/test\//) || /\.cfg$/'
    ;;
  trust-markers)
    base="${2:-}"
    head_ref="${3:-}"
    if [ -z "$base" ] || [ -z "$head_ref" ]; then
      echo "usage: $0 trust-markers <base> <head>" >&2
      exit 2
    fi
    # Untrusted if any commit in base..head touched .github/ or scripts/ci-key.sh
    # (even if a later commit or merged topic branch restored it). Fail closed if git log fails.
    if ! touched=$(git log --full-history -c --format= --name-only "${base}..${head_ref}" -- .github scripts/ci-key.sh); then
      exit 1
    fi
    if [ -n "$touched" ]; then
      exit 1
    fi
    # A merge resolving a watched path to the PR side shows in no -c listing; catch it by the net
    # diff from the merge base, so edits on main alone do not count against an unsynced PR.
    if ! git diff --quiet "${base}...${head_ref}" -- .github scripts/ci-key.sh; then
      exit 1
    fi
    exit 0
    ;;
  *)
    echo "usage: $0 <model-check|conformance|graph|trust-markers> [--inputs|<base> <head>]" >&2
    exit 2
    ;;
esac

keep=${keep:-1}
list_tree() {
  git -c core.quotePath=false ls-tree -r HEAD -- "${paths[@]}" | awk -F'\t' "{ line = \$0; \$0 = \$2 } $keep { print line }"
}

# --files [head|worktree]: the files of the keyed tree, one per line. head lists exactly the
# files list_tree hashes; worktree lists the tracked and untracked (not ignored) files a
# developer has on disk under the same paths, so uncommitted changes are tested locally.
if [ "$flag" = "--files" ]; then
  case "${3:-head}" in
    head) git -c core.quotePath=false ls-tree -r --name-only HEAD -- "${paths[@]}" ;;
    worktree) git -c core.quotePath=false ls-files -co --exclude-standard -- "${paths[@]}" | while IFS= read -r f; do if [ -e "$f" ] || [ -L "$f" ]; then printf "%s\n" "$f"; fi; done ;;
    *) echo "usage: $0 <mode> --files [head|worktree]" >&2; exit 2 ;;
  esac | awk "$keep" | awk '/^"/ { print "ci-key: refusing a path git quotes (tab, newline, quote or backslash): " $0 > "/dev/stderr"; bad = 1 } { print } END { exit bad }'
  exit 0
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
