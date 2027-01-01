#!/usr/bin/env bash
# Runs the full test check, identical locally (`npm test`) and in CI (issue #218),
# or `--changed [base]` for type check + vitest related on changed `.ts` files (#310) and, for any
# other changed file, on the `.ts` files that name it and the tests beside it; first, a model check
# of the specs it changed and those that use them (T407), then the conformance of the modules it asks for (T408);
# its tests within LIMIT_TESTS (T436).
set -euo pipefail
cd "$(dirname "$0")/.."

run_lima_guard() {
  RUNNER_SANDBOX=lima node_modules/.bin/vitest run runner/runner.test.ts runner/runner-account.test.ts runner/runner-account-probe.test.ts runner/runner-lease.test.ts -t '\[local\]$|^local sandbox under RUNNER_SANDBOX=lima '
}

# The slow tests: a line is a pattern of test files, then the prefixes of the paths that make a change its own.
# `--changed` leaves to CI the tests of every line that is not the change's own (#310, #407, T433).
slow_tests=(
  'server/sim/** server/sim/'
  'scripts/e2e/** scripts/e2e/'
  'scripts/deploy/** scripts/deploy/'
  'runner/devin.test.ts runner/devin runner/test/fake-devin'
  'runner/devin-time.test.ts runner/devin runner/test/fake-devin'
  'runner/job-time.test.ts runner/job'
  'runner/runner.test.ts runner/'
  'scripts/old-tests.test.ts scripts/old-tests'
  'scripts/test.test.ts scripts/test.'
)
not_run_here=""
# The model check's limits, in seconds, for each config and in all (T434); TLC_LIMITS in scripts/tlc.sh.
limit_config=${LIMIT_CONFIG:-45}
limit_model_check=${LIMIT_MODEL_CHECK:-240}
# The conformance's limits, in seconds, for a module's graphs and in all (T435): what is not ended in them is
# left to CI. `npm run conformance`, scripts/tlc-graphs.sh and CI have none.
limit_graphs=${LIMIT_GRAPHS:-45}
limit_conformance=${LIMIT_CONFORMANCE:-180}
# The tests' limit, in seconds, for the runs of scripts/vitest-tmp.sh in all (T436): tests_room is what is left,
# empty with no limit; tests_left is 1 when tests not ended in it were left to CI. `npm test` and CI have none.
limit_tests=${LIMIT_TESTS:-840}
tests_room=""
tests_left=0
sim_dir=""
list_dir=""
cleanup() {
  if [[ -n ${sim_dir-} ]]; then rm -rf "$sim_dir"; fi
  if [[ -n ${list_dir-} ]]; then rm -rf "$list_dir"; fi
}
trap cleanup EXIT

# Runs a command, given after the seconds it has, in a process group of its own (scripts/limit.ts): with
# exit code 124, and no other way, when it was stopped at that time or had none left to start.
limited() {
  if [[ $1 -le 0 ]]; then
    return 124
  fi
  node scripts/limit.ts "$@"
}

# Runs scripts/vitest-tmp.sh with the arguments after the file it writes its output to, within tests_room,
# and takes from tests_room the seconds it took. NO_COLOR, as vitest colours its output when CI is set, and
# tests_stopped reads it plain.
limited_tests() {
  local out=$1 start=$SECONDS status=0
  shift
  NO_COLOR=1 limited "$tests_room" scripts/vitest-tmp.sh "$@" >"$out" 2>&1 || status=$?
  tests_room=$((tests_room - (SECONDS - start)))
  return "$status"
}

# For tests stopped at their limit, with their output in the file given: fails when it lists a failed test
# file, else leaves them to CI. Vitest marks a failed file with ❯ (` ❯ <path> (3 tests | 1 failed)`;
# `(0 test)` for one it could not read; `(1 test)` or `(1 test | 1 skipped)` for one whose hook failed).
tests_stopped() {
  if grep -qE '^ ❯ [^ ]+ \([0-9]+ tests?( \||\))' "$1"; then
    echo "test.sh: the tests have not ended within $limit_tests s, and a test file had failed by then"
    return 1
  fi
  echo "test.sh: left to CI, not ended within $limit_tests s: the tests"
  tests_left=1
}

# Runs scripts/vitest-tmp.sh with the arguments given: with no limit, as it goes; else within tests_room,
# its output at its end.
run_tests() {
  if [[ -z $tests_room ]]; then
    scripts/vitest-tmp.sh "$@"
    return
  fi
  local status=0
  limited_tests "$list_dir/tests.out" "$@" || status=$?
  cat "$list_dir/tests.out"
  if [[ $status -eq 124 ]]; then
    tests_stopped "$list_dir/tests.out"
  else
    return "$status"
  fi
}

# With arguments (the --exclude options of the slow tests left to CI), runs every other test. When the
# simulation is left out, so is the aggregate check, which reads only the simulation's summaries; and so
# it is when the tests were left to CI.
run_full() {
  scripts/text-budget.sh
  node_modules/.bin/tsc --noEmit
  local sim=1 arg
  for arg in "$@"; do
    if [[ $arg == 'server/sim/**' ]]; then
      sim=0
    fi
  done
  if [[ $# -gt 0 ]]; then
    echo "$not_run_here"
  fi
  if [[ $sim -eq 0 ]]; then
    run_tests "$@"
  else
    sim_dir=$(mktemp -d)
    SIM_SUMMARY_DIR=$sim_dir run_tests "$@"
    if [[ $tests_left -eq 0 ]]; then
      node server/sim/check-aggregate.ts "$sim_dir"
    fi
  fi
  run_lima_guard
}

# Whether a change to this path always falls back: it can change what every test does, or it is a spec,
# a model-check config, a pin, a prompt or the configuration of the factory or CI, which some test
# reads without naming the file.
always_falls_back() {
  case $1 in
    scripts/test.sh|scripts/vitest-tmp.sh) return 0 ;;
    spec/*|core/test/*.cfg|prompts/*|.github/*) return 0 ;;
    scripts/configs.pin|scripts/properties.pin|scripts/mutants.count|scripts/tests.floor) return 0 ;;
    */*) return 1 ;;
    package.json|package-lock.json|tsconfig.json|vitest.*|vite.config.*) return 0 ;;
    factory.config.json|factory.deploy.json|wrangler*.toml) return 0 ;;
  esac
  return 1
}

# Adds a path to run_changed's related_args, once. The ./ prefix keeps a leading '-' from being parsed
# as a vitest option (vitest's cac parser drops arguments after '--' from `related`'s file list).
add_related() {
  local arg=$1 have
  if [[ $arg != /* && $arg != ./* ]]; then
    arg=./$arg
  fi
  for have in ${related_args[@]+"${related_args[@]}"}; do
    if [[ $have == "$arg" ]]; then
      return 0
    fi
  done
  related_args+=("$arg")
}

# Model-checks, before any test, the modules whose files under spec/ are the paths given and those that
# use them (scripts/spec-modules.ts), or every config when it cannot tell; with no path, nothing (T407).
# A failing check or a module that no config checks fails the command with its own output. A config not
# ended within the limits is left to CI (T434).
check_specs() {
  if [[ $# -eq 0 ]]; then
    return 0
  fi
  local out m
  local -a modules=()
  out=$(printf '%s\0' "$@" | node scripts/spec-modules.ts) || return
  while IFS= read -r m; do
    if [[ -n $m ]]; then
      modules+=("$m")
    fi
  done <<<"$out"
  if [[ ${#modules[@]} -eq 0 ]]; then
    echo "test.sh: no model check: no config is left of what changed; CI checks every config"
    return 0
  fi
  if [[ ${modules[*]} == all ]]; then
    modules=()
    echo "test.sh: model check of every config, as it cannot tell what changed; CI checks every config"
  else
    local list
    list=$(printf ', %s' "${modules[@]}")
    echo "test.sh: model check of ${list:2}, changed or using what changed; CI checks every config"
  fi
  if [[ -z ${TLA2TOOLS-} && ! -f .tools/tla2tools.jar ]]; then
    scripts/fetch-tlc.sh || return
  fi
  TLC_LIMITS="$limit_config $limit_model_check" scripts/tlc.sh ${modules[@]+"${modules[@]}"}
}

# For each module whose conformance the paths given ask for (scripts/spec-modules.ts conformance), in turn,
# makes its graphs anew, then runs its conformance test: after the model check and before any test (T408).
# A graph that cannot be made or a failing test fails the command. With no such module, nothing. A module's
# graphs have the lesser of limit_graphs and what is left of limit_conformance, its test what is left (T435):
# a module stopped, or with no time left, is left to CI and the command goes on; after stopped graphs its
# test does not run and its part-made graphs, .tlc/graph/<Module>.* and <Module>_*, are deleted.
check_conformance() {
  if [[ $# -eq 0 ]]; then
    return 0
  fi
  local out m
  local -a modules=()
  out=$(printf '%s\0' "$@" | node scripts/spec-modules.ts conformance) || return
  while IFS= read -r m; do
    if [[ -n $m ]]; then
      modules+=("$m")
    fi
  done <<<"$out"
  if [[ ${#modules[@]} -eq 0 ]]; then
    return 0
  fi
  local list
  list=$(printf ', %s' "${modules[@]}")
  echo "test.sh: conformance of ${list:2}; CI checks every module"
  if [[ -z ${TLA2TOOLS-} && ! -f .tools/tla2tools.jar ]]; then
    scripts/fetch-tlc.sh || return
  fi
  local end=$((SECONDS + limit_conformance)) room status left=""
  for m in "${modules[@]}"; do
    room=$((end - SECONDS)) status=0
    limited $((room < limit_graphs ? room : limit_graphs)) scripts/tlc-graphs.sh "$m" || status=$?
    if [[ $status -eq 124 ]]; then
      rm -rf ".tlc/graph/$m"[._]*
    elif [[ $status -eq 0 ]]; then
      limited $((end - SECONDS)) node_modules/.bin/vitest run -c vitest.conformance.config.ts \
        "core/test/$(printf '%s' "$m" | tr '[:upper:]' '[:lower:]').conformance.ts" || status=$?
    fi
    if [[ $status -eq 124 ]]; then
      left+=", $m"
    elif [[ $status -ne 0 ]]; then
      return "$status"
    fi
  done
  if [[ -n $left ]]; then
    echo "test.sh: left to CI, not ended within $limit_graphs s of graphs each and $limit_conformance s in all: conformance of ${left:2}"
  fi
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
  # The paths the slow tests' rule looks at: changed, plus a rename's old path.
  local -a renamed_from=()
  local need_full=0
  local has_runner=0
  local st p old_p

  # Tracked changes against $base: any deletion, rename, type change or symlink falls back to full.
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
        elif [[ ! -f $p || -L $p ]]; then
          need_full=1
        fi
        ;;
    esac
  done <"$list_dir/diff"

  # Untracked, non-ignored files.
  while IFS= read -r -d '' p; do
    changed+=("$p")
    if [[ ! -f $p || -L $p ]]; then
      need_full=1
    fi
  done <"$list_dir/untracked"

  local -a specs=()
  for p in ${changed[@]+"${changed[@]}"} ${renamed_from[@]+"${renamed_from[@]}"}; do
    if [[ $p == spec/* ]]; then
      specs+=("$p")
    fi
  done
  check_specs ${specs[@]+"${specs[@]}"} || return
  check_conformance ${changed[@]+"${changed[@]}"} ${renamed_from[@]+"${renamed_from[@]}"} || return

  if [[ ${#changed[@]} -eq 0 ]]; then
    echo "test.sh: changed (0 files): nothing to run"
    return 0
  fi
  tests_room=$limit_tests

  # A change with no path under a slow line's prefixes leaves that line's tests to CI (#310, #407, T433).
  local -a skip_args=() entry=()
  local line prefix own left=""
  for line in "${slow_tests[@]}"; do
    read -r -a entry <<<"$line"
    own=0
    for p in "${changed[@]}" ${renamed_from[@]+"${renamed_from[@]}"}; do
      for prefix in "${entry[@]:1}"; do
        if [[ $p == "$prefix"* ]]; then
          own=1
        fi
      done
    done
    if [[ $own -eq 0 ]]; then
      skip_args+=(--exclude "${entry[0]}")
      left+=", ${entry[0]}"
    fi
  done
  local fallback=full
  if [[ ${#skip_args[@]} -gt 0 ]]; then
    fallback=reduced
    not_run_here="test.sh: slow tests not run here, CI runs them: ${left:2}"
  fi

  # vitest's `related` gets the changed .ts files and, for any other changed file, the .ts files that
  # name it (its path or its base name; untracked ones too) and the tests in its own directory.
  local -a related_args=() names=()
  local has_md=0
  : >"$list_dir/chosen"
  local f base_name grep_status found naming
  for p in "${changed[@]}"; do
    if always_falls_back "$p"; then
      need_full=1
      echo "test.sh: $p: can change every test, falling back" >>"$list_dir/chosen"
      continue
    elif [[ $p == *.ts ]]; then
      add_related "$p"
      continue
    elif [[ ! -f $p || -L $p ]]; then
      continue
    elif [[ $p == server/sim/* || $p == scripts/e2e/* ]]; then
      need_full=1
      echo "test.sh: $p: under server/sim or scripts/e2e, falling back" >>"$list_dir/chosen"
      continue
    fi

    names=(-e "$p")
    base_name=${p##*/}
    if [[ ${#base_name} -ge 4 ]]; then
      names+=(-e "$base_name")
    fi
    grep_status=0
    git grep --no-color --untracked -l -z -F "${names[@]}" -- '*.ts' >"$list_dir/names" || grep_status=$?
    if [[ $grep_status -gt 1 ]]; then
      return "$grep_status" # 1 is only "no match"
    fi
    found=0
    while IFS= read -r -d '' f; do
      add_related "$f"
      found=$((found + 1))
    done <"$list_dir/names"

    # The text budget is the test of a .md file that no .ts file names.
    if [[ $p == *.md ]]; then
      has_md=1
      echo "test.sh: $p: $found files name it" >>"$list_dir/chosen"
      continue
    fi
    naming=$found
    for f in "$(dirname "./$p")"/*.test.ts; do
      if [[ -f $f ]]; then
        add_related "$f"
        found=$((found + 1))
      fi
    done
    if [[ $found -eq 0 ]]; then
      need_full=1
      echo "test.sh: $p: nothing names it, falling back" >>"$list_dir/chosen"
    else
      echo "test.sh: $p: $naming files name it" >>"$list_dir/chosen"
    fi
  done

  if [[ $need_full -eq 1 ]]; then
    echo "test.sh: $fallback (${#changed[@]} files)"
    cat "$list_dir/chosen"
    run_full ${skip_args[@]+"${skip_args[@]}"}
    return 0
  fi

  for p in "${changed[@]}"; do
    if [[ $p == runner/* ]]; then
      has_runner=1
    fi
  done

  if [[ $has_md -eq 1 ]]; then
    scripts/text-budget.sh
  fi
  node_modules/.bin/tsc --noEmit
  if [[ ${#related_args[@]} -eq 0 ]]; then
    echo "test.sh: related (${#changed[@]} files)"
    cat "$list_dir/chosen"
    if [[ $has_runner -eq 1 ]]; then
      run_lima_guard
    fi
    return 0
  fi

  # If skipping leaves no related tests, the run is main's: the change is to what only slow tests import.
  local rel_out="$list_dir/related.out"
  local rel_status=0
  local excluded=0
  if [[ ${#skip_args[@]} -gt 0 ]]; then
    limited_tests "$rel_out" related --run "${skip_args[@]}" "${related_args[@]}" || rel_status=$?
    if [[ $rel_status -ne 0 ]] || ! grep -q "No affected test files found" "$rel_out"; then
      excluded=1
    fi
  fi
  if [[ $excluded -eq 0 ]]; then
    rel_status=0
    limited_tests "$rel_out" related --run "${related_args[@]}" || rel_status=$?
  fi
  if [[ $rel_status -eq 0 ]] && grep -q "No affected test files found" "$rel_out"; then
    echo "test.sh: $fallback (${#changed[@]} files, no related tests)"
    cat "$list_dir/chosen"
    run_full ${skip_args[@]+"${skip_args[@]}"}
    return 0
  fi
  echo "test.sh: related (${#changed[@]} files)"
  cat "$list_dir/chosen"
  if [[ $excluded -eq 1 ]]; then
    echo "$not_run_here"
  fi
  cat "$rel_out"
  if [[ $rel_status -eq 124 ]]; then
    tests_stopped "$rel_out" || return
  elif [[ $rel_status -ne 0 ]]; then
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
