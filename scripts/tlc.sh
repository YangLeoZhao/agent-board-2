#!/usr/bin/env bash
# Model-check every spec/*.cfg against spec/<Module>.tla (<Module> is the name
# before the first dot). Line 1 of each cfg states the expected result:
#   \* expect: pass                        TLC finds no error
#   \* expect: violates <Invariant>        TLC must find exactly that invariant violation
#   \* expect: violates-temporal <Prop>    TLC must report temporal violation for that sole property
#   \* expect: violates-action <Prop>      TLC must find a step that breaks exactly that [][A]_vars
# A negative control that stops failing means a safeguard has become vacuous.
# A cfg with PROPERTY/PROPERTIES must show TLC checked them on the complete state space.
# Under scripts/keyed-run.sh ($KEYED_FILES), the configs run must be exactly the keyed spec/*.cfg.
# With names (scripts/tlc.sh Order Queue.nofront), only the configs named run: a name N runs
# spec/N.cfg and every spec/N.*.cfg. A name with no config, with characters other than letters,
# digits, '.', '-' and '_', or given in a keyed run, checks nothing and exits 2. CI gives none.
# With TLC_LIMITS='<each> <all>' (T434), whole seconds, the negative controls run first, each check under
# scripts/limit.ts for <each> seconds and not past <all> after the start; a config stopped or not started
# is not judged and is named as left to CI. In a keyed run, or malformed, it checks nothing and exits 2.
set -uo pipefail
cd "$(dirname "$0")/.."
named() {
  local want
  for want in "$@"; do [[ $name == "$want" || $name == "$want".* ]] && return 0; done
  return 1
}
if [[ $# -gt 0 && -n ${KEYED_FILES:-} ]]; then
  echo "tlc.sh: a keyed run checks every config; no names" >&2; exit 2
fi
each=''
all=''
if [[ -n ${TLC_LIMITS:-} ]]; then
  if [[ -n ${KEYED_FILES:-} ]]; then
    echo "tlc.sh: a keyed run checks every config; no TLC_LIMITS" >&2; exit 2
  fi
  if ! [[ $TLC_LIMITS =~ ^([1-9][0-9]*)\ ([1-9][0-9]*)$ ]]; then
    echo "tlc.sh: TLC_LIMITS is not '<each> <all>', whole seconds: '$TLC_LIMITS'" >&2; exit 2
  fi
  each=${BASH_REMATCH[1]}
  all=${BASH_REMATCH[2]}
fi
for want in "$@"; do
  [[ $want =~ ^[A-Za-z0-9._-]+$ ]] || { echo "tlc.sh: not a config name: '$want'" >&2; exit 2; }
  found=0
  for cfg in spec/*.cfg; do
    name=$(basename "$cfg" .cfg)
    [[ -e $cfg ]] && named "$want" && found=1
  done
  [[ $found -eq 1 ]] || { echo "tlc.sh: no spec/$want.cfg or spec/$want.*.cfg" >&2; exit 2; }
done
jar=${TLA2TOOLS:-.tools/tla2tools.jar}
gha=${GITHUB_ACTIONS:-false}
mkdir -p .tlc
fail=0
ran=()
left=()
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
printf '| config | expect | result |\n|---|---|---|\n' >> "$summary"
cfgs=(spec/*.cfg)
if [[ -n $each ]]; then
  first=() last=()
  for cfg in "${cfgs[@]}"; do
    if [[ -e $cfg && $(sed -n '1s/^\\\* expect: //p' "$cfg") != pass ]]; then first+=("$cfg"); else last+=("$cfg"); fi
  done
  cfgs=(${first[@]+"${first[@]}"} ${last[@]+"${last[@]}"})
fi
for cfg in "${cfgs[@]}"; do
  [[ -e $cfg ]] || continue
  name=$(basename "$cfg" .cfg)
  [[ $# -eq 0 ]] || named "$@" || continue
  module=${name%%.*}
  expect=$(sed -n '1s/^\\\* expect: //p' "$cfg")
  log=.tlc/$name.log
  limit=()
  if [[ -n $each ]]; then
    room=$((all - SECONDS))
    [[ $room -lt $each ]] || room=$each
    if [[ $room -le 0 ]]; then left+=("$name"); continue; fi
    limit=(node scripts/limit.ts "$room")
  fi
  start=$SECONDS
  ${limit[@]+"${limit[@]}"} java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -cleanup -lncheck final \
    -metadir ".tlc/$name.states" -config "$cfg" "spec/$module.tla" > "$log" 2>&1
  code=$?
  if [[ -n $each && $code -eq 124 ]]; then rm -rf ".tlc/$name.states"; left+=("$name"); continue; fi
  states=$(grep -oE '[0-9,]+ distinct states found' "$log" | tail -n 1)
  case $expect in
    pass) [[ $code -eq 0 ]] && grep -q 'No error has been found' "$log" ;;
    "violates "*) [[ $code -ne 0 ]] && grep -q "Invariant ${expect#violates } is violated" "$log" ;;
    "violates-temporal "*)
      prop=${expect#violates-temporal }
      [[ $code -ne 0 ]] &&
        grep -q 'Error: Temporal properties were violated\.' "$log" &&
        [[ "$(awk '{sub(/\\\*.*/,""); for(i=1;i<=NF;i++) if($i=="PROPERTY"||$i=="PROPERTIES") f=1; else if($i~/^(SPECIFICATION|INIT|NEXT|CONSTANTS?|INVARIANTS?|CONSTRAINTS?|ACTION_CONSTRAINTS?|SYMMETRY|VIEW|CHECK_DEADLOCK)$/) f=0; else if(f) print $i}' "$cfg")" == "$prop" ]]
      ;;
    "violates-action "*) [[ $code -ne 0 ]] && grep -q "Action property ${expect#violates-action } is violated" "$log" ;;
    *) false ;;
  esac
  ok=$?
  # A broken step ends the search at once, so only that control has no complete state space.
  if [[ $ok -eq 0 && $expect != "violates-action "* ]] && grep -qE '^[[:blank:]]*PROPERT(Y|IES)\b' "$cfg" &&
     ! grep -q 'temporal properties for the complete state space' "$log"; then ok=1; fi
  line="$name: expect '$expect', exit $code, ${states:-no state count}, $((SECONDS - start))s"
  if [[ $ok -eq 0 ]]; then
    echo "ok   $line"
    grep -E '^(Running .* with [0-9]+ workers?|Finished checking temporal properties|Finished in )' "$log" | sed 's/^/     /' || true
    [[ $gha == true ]] && echo "::notice title=$name::$line"
  else
    echo "FAIL $line"; cat "$log"
    [[ $gha == true ]] && echo "::error title=$name::$line%0A$(tail -n 40 "$log" | sed 's/%/%25/g' | awk 'BEGIN{ORS="%0A"}{print}')"
    fail=1
  fi
  echo "| $name | $expect | $([[ $ok -eq 0 ]] && echo ok || echo FAIL): exit $code, ${states:-no state count} |" >> "$summary"
  ran+=("$cfg")
done
if [[ ${#left[@]} -gt 0 ]]; then
  list=$(printf ', %s' "${left[@]}")
  echo "tlc.sh: left to CI, not ended within $each s each and $all s in all: ${list:2}"
fi
if [[ ${#ran[@]} -eq 0 && ${#left[@]} -eq 0 ]]; then
  echo "FAIL no spec/*.cfg ran"
  [[ $gha == true ]] && echo "::error title=model-check::no spec/*.cfg ran"
  fail=1
fi
if [[ -n ${KEYED_FILES:-} ]]; then
  keyed=$(grep -E '^spec/[^/]+\.cfg$' "$KEYED_FILES" | LC_ALL=C sort || true)
  if [[ $(printf '%s\n' "${ran[@]+"${ran[@]}"}" | LC_ALL=C sort) != "$keyed" ]]; then
    echo "FAIL the configs run differ from the keyed spec/*.cfg:"
    diff <(printf '%s\n' "$keyed") <(printf '%s\n' "${ran[@]+"${ran[@]}"}" | LC_ALL=C sort) || true
    [[ $gha == true ]] && echo "::error title=model-check::the configs run differ from the keyed spec/*.cfg"
    fail=1
  fi
fi
exit $fail
