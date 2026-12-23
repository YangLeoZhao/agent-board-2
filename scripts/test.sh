#!/usr/bin/env bash
# Runs the full test check, identical locally (`npm test`) and in CI (issue #218),
# or `--changed [base]` for type check + vitest related on changed `.ts` files (#310).
set -euo pipefail
cd "$(dirname "$0")/.."

run_lima_guard() {
  RUNNER_SANDBOX=lima node_modules/.bin/vitest run runner/runner.test.ts runner/runner-account.test.ts runner/runner-account-probe.test.ts runner/runner-lease.test.ts -t '\[local\]$|^local sandbox under RUNNER_SANDBOX=lima '
}

sim_dir=""
list_dir=""
cleanup() {
  if [[ -n ${sim_dir-} ]]; then rm -rf "$sim_dir"; fi
  if [[ -n ${list_dir-} ]]; then rm -rf "$list_dir"; fi
}
trap cleanup EXIT

run_full() {
  scripts/text-budget.sh
  node_modules/.bin/tsc --noEmit
  sim_dir=$(mktemp -d)
  SIM_SUMMARY_DIR=$sim_dir scripts/vitest-tmp.sh
  node server/sim/check-aggregate.ts "$sim_dir"
  run_lima_guard
}

run_changed() {
  if [[ $# -gt 1 ]]; then
    echo "usage: scripts/test.sh --changed [base]" >&2
    exit 2
  fi
  local base=${1-HEAD}
  git rev-parse --verify -q "${base}^{commit}" >/dev/null
  list_dir=$(mktemp -d)
  git diff --name-status -z "$base" -- >"$list_dir/diff"
  git ls-files --others --exclude-standard -z >"$list_dir/untracked"

  local -a changed=()
  local need_full=0
  local has_runner=0
  local st p old_p

  # Tracked changes against $base: any deletion, rename, type change, or non-.ts path falls back to full.
  while IFS= read -r -d '' st; do
    case $st in
      R*|C*)
        IFS= read -r -d '' old_p || break
        IFS= read -r -d '' p || break
        changed+=("$p")
        need_full=1
        ;;
      *)
        IFS= read -r -d '' p || break
        changed+=("$p")
        if [[ $st != M && $st != A ]]; then
          need_full=1
        elif [[ $p != *.ts || ! -f $p || -L $p ]]; then
          need_full=1
        fi
        ;;
    esac
  done <"$list_dir/diff"

  # Untracked, non-ignored files.
  while IFS= read -r -d '' p; do
    changed+=("$p")
    if [[ $p != *.ts || ! -f $p || -L $p ]]; then
      need_full=1
    fi
  done <"$list_dir/untracked"

  if [[ ${#changed[@]} -eq 0 ]]; then
    echo "test.sh: changed (0 files): nothing to run"
    return 0
  fi

  if [[ $need_full -eq 1 ]]; then
    echo "test.sh: full (${#changed[@]} files)"
    run_full
    return 0
  fi

  local -a related_args=()
  for p in "${changed[@]}"; do
    if [[ $p == runner/* ]]; then
      has_runner=1
    fi
    # Prefix relative paths with ./ so a leading '-' is never parsed as a vitest option
    # (vitest's cac parser drops arguments after '--' from `related`'s file list).
    if [[ $p == /* || $p == ./* ]]; then
      related_args+=("$p")
    else
      related_args+=("./$p")
    fi
  done

  # Whole-system tests are left to CI (#310), except those the change itself touches. If that
  # leaves no related tests, the run is today's: the change is to what only they import.
  git ls-files -z -- 'server/sim/*.test.ts' 'scripts/e2e/*.test.ts' >"$list_dir/whole"
  local -a skip_args=()
  local t c
  while IFS= read -r -d '' t; do
    for c in "${changed[@]}"; do
      if [[ $c == "$t" ]]; then continue 2; fi
    done
    skip_args+=(--exclude "$t")
  done <"$list_dir/whole"

  node_modules/.bin/tsc --noEmit
  local rel_out="$list_dir/related.out"
  local rel_status=0
  local left_out=0
  if [[ ${#skip_args[@]} -gt 0 ]]; then
    scripts/vitest-tmp.sh related --run "${skip_args[@]}" "${related_args[@]}" >"$rel_out" 2>&1 || rel_status=$?
    if [[ $rel_status -ne 0 ]] || ! grep -q "No affected test files found" "$rel_out"; then
      left_out=1
    fi
  fi
  if [[ $left_out -eq 0 ]]; then
    rel_status=0
    scripts/vitest-tmp.sh related --run "${related_args[@]}" >"$rel_out" 2>&1 || rel_status=$?
  fi
  if [[ $rel_status -eq 0 ]] && grep -q "No affected test files found" "$rel_out"; then
    echo "test.sh: full (${#changed[@]} files, no related tests)"
    run_full
    return 0
  fi
  echo "test.sh: related (${#changed[@]} files)"
  if [[ $left_out -eq 1 ]]; then
    echo "test.sh: related: whole-system tests under server/sim and scripts/e2e are left to CI"
  fi
  cat "$rel_out"
  if [[ $rel_status -ne 0 ]]; then
    return "$rel_status"
  fi
  if [[ $has_runner -eq 1 ]]; then
    run_lima_guard
  fi
}

if [[ ${1-} == --changed ]]; then
  shift
  run_changed "$@"
  exit 0
fi

if [[ $# -gt 0 ]]; then
  node_modules/.bin/tsc --noEmit
  exec node_modules/.bin/vitest run "$@"
fi

run_full
