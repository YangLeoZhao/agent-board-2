#!/usr/bin/env bash
# Runs the full test check, identical locally (`npm test`) and in CI (issue #218),
# or `--changed [base]` for type check + vitest related on changed `.ts` files (#310).
set -euo pipefail
cd "$(dirname "$0")/.."

run_lima_guard() {
  RUNNER_SANDBOX=lima node_modules/.bin/vitest run runner/runner.test.ts runner/runner-account.test.ts runner/runner-account-probe.test.ts runner/runner-lease.test.ts -t '\[local\]$|^local sandbox under RUNNER_SANDBOX=lima '
}

not_run_here="test.sh: tests under server/sim and scripts/e2e are not run here; CI runs them"
sim_dir=""
list_dir=""
cleanup() {
  if [[ -n ${sim_dir-} ]]; then rm -rf "$sim_dir"; fi
  if [[ -n ${list_dir-} ]]; then rm -rf "$list_dir"; fi
}
trap cleanup EXIT

# With arguments (the --exclude options), runs every other test and leaves the simulation to CI,
# so the aggregate check, which reads only the simulation's summaries, is not run either.
run_full() {
  scripts/text-budget.sh
  node_modules/.bin/tsc --noEmit
  if [[ $# -gt 0 ]]; then
    echo "$not_run_here"
    scripts/vitest-tmp.sh "$@"
    run_lima_guard
    return 0
  fi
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
  # The paths the server/sim and scripts/e2e rule looks at: changed, plus a rename's old path.
  local -a renamed_from=()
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
        renamed_from+=("$old_p")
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

  # A change with no file under server/sim/ or scripts/e2e/ leaves the tests there to CI (#310, #407).
  local -a skip_args=(--exclude 'server/sim/**' --exclude 'scripts/e2e/**')
  for p in "${changed[@]}" ${renamed_from[@]+"${renamed_from[@]}"}; do
    if [[ $p == server/sim/* || $p == scripts/e2e/* ]]; then
      skip_args=()
    fi
  done
  local fallback=full
  if [[ ${#skip_args[@]} -gt 0 ]]; then
    fallback=reduced
  fi

  if [[ $need_full -eq 1 ]]; then
    echo "test.sh: $fallback (${#changed[@]} files)"
    run_full ${skip_args[@]+"${skip_args[@]}"}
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

  # If skipping leaves no related tests, the run is main's: the change is to what only they import.
  node_modules/.bin/tsc --noEmit
  local rel_out="$list_dir/related.out"
  local rel_status=0
  local excluded=0
  if [[ ${#skip_args[@]} -gt 0 ]]; then
    scripts/vitest-tmp.sh related --run "${skip_args[@]}" "${related_args[@]}" >"$rel_out" 2>&1 || rel_status=$?
    if [[ $rel_status -ne 0 ]] || ! grep -q "No affected test files found" "$rel_out"; then
      excluded=1
    fi
  fi
  if [[ $excluded -eq 0 ]]; then
    rel_status=0
    scripts/vitest-tmp.sh related --run "${related_args[@]}" >"$rel_out" 2>&1 || rel_status=$?
  fi
  if [[ $rel_status -eq 0 ]] && grep -q "No affected test files found" "$rel_out"; then
    echo "test.sh: $fallback (${#changed[@]} files, no related tests)"
    run_full ${skip_args[@]+"${skip_args[@]}"}
    return 0
  fi
  echo "test.sh: related (${#changed[@]} files)"
  if [[ $excluded -eq 1 ]]; then
    echo "$not_run_here"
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
