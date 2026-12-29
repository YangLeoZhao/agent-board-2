#!/usr/bin/env bash
# Single source of truth for the conformance TLC graphs (issue #122).
# Called by both `npm run conformance` (package.json) and `.github/workflows/ci.yml`.
set -euo pipefail
cd "$(dirname "$0")/.."

scripts/tlc-graph.sh Lease spec/Lease.cfg
scripts/tlc-graph.sh Lease spec/Lease.can.cfg
scripts/tlc-graph.sh Lease spec/Lease.main.cfg
scripts/tlc-graph.sh Ticket core/test/Ticket.conf.cfg
scripts/tlc-graph.sh Ticket core/test/Ticket.reapprove.cfg
scripts/tlc-graph.sh Ticket core/test/Ticket.budgets.cfg
scripts/tlc-graph.sh Ticket core/test/Ticket.machine.conf.cfg
scripts/tlc-graph.sh Ticket core/test/Ticket.seats.conf.cfg
scripts/tlc-graph.sh Queue core/test/Queue.conf.cfg
scripts/tlc-graph.sh Queue core/test/Queue.noslot-nostrict.conf.cfg
scripts/tlc-graph.sh Queue core/test/Queue.3t-noslot-strict.conf.cfg
scripts/tlc-graph.sh Door core/test/Door.conf.cfg
scripts/tlc-graph.sh Door core/test/Door.disable.conf.cfg
scripts/tlc-graph.sh Door core/test/Door.setcap.conf.cfg
scripts/tlc-graph.sh Order core/test/Order.conf.cfg
scripts/tlc-graph.sh Halt core/test/Halt.conf.cfg
