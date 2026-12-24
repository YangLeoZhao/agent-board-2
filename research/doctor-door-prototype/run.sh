#!/usr/bin/env bash
# run.sh <tla2tools.jar> [cfg...]: same TLC options and expectations as scripts/tlc.sh
cd "$(dirname "$0")"; jar=$1; shift; mkdir -p logs
for cfg in "${@:-}"; do [[ $cfg ]] || { set -- *.cfg; break; }; done
for cfg in "$@"; do
  name=$(basename "$cfg" .cfg); log=logs/$name.log; e=$(sed -n '1s/^\\\* expect: //p' "$cfg"); s=$SECONDS
  java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -cleanup -lncheck final \
    -metadir "logs/$name.states" -config "$cfg" "${name%%.*}.tla" > "$log" 2>&1; code=$?
  case $e in
    pass) [[ $code = 0 ]] && grep -q 'No error has been found' "$log";;
    "violates "*) grep -q "Invariant ${e#violates } is violated" "$log";;
    *) grep -q 'Error: Temporal properties were violated' "$log";;
  esac && r=ok || r=FAIL
  echo "$r | $name | $e | $(grep -E 'distinct states found' "$log" | tail -1) | $(grep -E 'depth of the complete' "$log" | grep -oE '[0-9]+') | $((SECONDS-s))s"
done
