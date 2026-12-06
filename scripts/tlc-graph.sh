#!/usr/bin/env bash
# Write the full state graph of spec/<Module>.tla under <config> to
# .tlc/graph/<config name>.dot, with each edge labelled by its action.
# The conformance tests in core/test/ read it. Fails unless TLC finds no error.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# -eq 2 ]] || { echo "usage: $0 <Module> <config>" >&2; exit 2; }
module=$1 cfg=$2
jar=${TLA2TOOLS:-.tools/tla2tools.jar}
name=$(basename "$cfg" .cfg)
out=.tlc/graph/$name
mkdir -p .tlc/graph
rm -f "$out.dot" "${out}_liveness.dot"
start=$SECONDS
java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -cleanup -metadir "$out.states" \
  -dump dot,actionlabels "$out" -config "$cfg" "spec/$module.tla" > "$out.log" 2>&1 ||
  { cat "$out.log"; exit 1; }
grep -q 'No error has been found' "$out.log" || { cat "$out.log"; exit 1; }
rm -f "${out}_liveness.dot"
echo "$out.dot: $(grep -oE '[0-9,]+ distinct states found' "$out.log" | tail -n 1), $(du -h "$out.dot" | cut -f1), $((SECONDS - start))s"
