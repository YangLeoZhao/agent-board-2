#!/usr/bin/env bash
# Single source of truth for the conformance TLC graphs (issue #122).
# Called by both `npm run conformance` (package.json) and `.github/workflows/ci.yml`, with no names:
# every graph. With module names (`npm test -- --changed`, T408), only the graphs of these; a name
# with no graph makes none and exits 2.
set -euo pipefail
cd "$(dirname "$0")/.."

# Each line notes one graph, `graph <command> <Module> <config>`; they are made after the names are checked.
commands=() modules=() configs=()
graph() {
  commands+=("$1") modules+=("$2") configs+=("$3")
}

graph scripts/tlc-graph.sh Lease spec/Lease.cfg
graph scripts/tlc-graph.sh Lease spec/Lease.can.cfg
graph scripts/tlc-graph.sh Lease spec/Lease.main.cfg
graph scripts/tlc-graph.sh Ticket core/test/Ticket.conf.cfg
graph scripts/tlc-graph.sh Ticket core/test/Ticket.reapprove.cfg
graph scripts/tlc-graph.sh Ticket core/test/Ticket.budgets.cfg
graph scripts/tlc-graph.sh Ticket core/test/Ticket.machine.conf.cfg
graph scripts/tlc-graph.sh Ticket core/test/Ticket.seats.conf.cfg
graph scripts/tlc-graph.sh Queue core/test/Queue.conf.cfg
graph scripts/tlc-graph.sh Queue core/test/Queue.noslot-nostrict.conf.cfg
graph scripts/tlc-graph.sh Queue core/test/Queue.3t-noslot-strict.conf.cfg
graph scripts/tlc-graph.sh Door core/test/Door.conf.cfg
graph scripts/tlc-graph.sh Door core/test/Door.disable.conf.cfg
graph scripts/tlc-graph.sh Door core/test/Door.setcap.conf.cfg
graph scripts/tlc-graph.sh Order core/test/Order.conf.cfg
graph scripts/tlc-graph.sh Halt core/test/Halt.conf.cfg

for want in "$@"; do
  found=0
  for m in "${modules[@]}"; do
    if [[ $m == "$want" ]]; then found=1; fi
  done
  if [[ $found -eq 0 ]]; then
    echo "tlc-graphs.sh: no graph of '$want'" >&2
    exit 2
  fi
done
for i in "${!commands[@]}"; do
  wanted=$(($# == 0))
  for want in "$@"; do
    if [[ ${modules[i]} == "$want" ]]; then wanted=1; fi
  done
  if [[ $wanted -eq 1 ]]; then
    "${commands[i]}" "${modules[i]}" "${configs[i]}"
  fi
done
