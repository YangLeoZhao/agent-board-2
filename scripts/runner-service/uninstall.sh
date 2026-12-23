#!/usr/bin/env bash
# Removes the runner's launchd job (scripts/runner-service/install.sh):
# the runner stops and does not start again at boot. It keeps runner.json, the credential,
# the model token, the logs and the copy of the code; to remove those too, after it, the
# runner's files as the runner's user (root must not follow paths that user controls):
#   sudo -u fafactoryctory rm -rf ~fafactoryctory/agent-board-2 ~fafactoryctory/.factory/{runner.json,runner-credential,work}
#   sudo rm -rf /Library/Logs/agentboard2
# (the model token stays: setup record 2.4). Usage: sudo scripts/runner-service/uninstall.sh
# [--devin | --name N]: the Devin adapter, or the runner installed with install.sh --name N
# (its files carry -N: agent-board-2-N, runner-N.json, runner-N-credential, work-N, agentboard2-N).
# You should see "uninstall.sh: removed". A job in flight is not reported: its lease
# expires and the server gives the job to the next runner (design §6.3).
set -euo pipefail
LABEL=com.agentboard2.runner
# Nothing else is accepted: a typo must not remove the first runner.
if [[ $# -eq 1 && $1 == --devin ]]; then LABEL=com.agentboard2.devin # the Devin adapter (install.sh --devin)
elif [[ $# -eq 2 && $1 == --name && $2 =~ ^[a-z][a-z0-9-]{0,31}$ && $2 != devin ]]; then LABEL=$LABEL-$2
elif [[ $# -ne 0 ]]; then echo "uninstall.sh: usage: uninstall.sh [--devin | --name N], N matching [a-z][a-z0-9-]{0,31}, not devin; nothing was removed" >&2; exit 1
fi
PLIST=/Library/LaunchDaemons/$LABEL.plist
[[ $EUID -eq 0 ]] || { echo "uninstall.sh: run it with sudo" >&2; exit 1; }
launchctl bootout "system/$LABEL" 2>/dev/null || echo "uninstall.sh: $LABEL was not loaded"
rm -f "$PLIST"
echo "uninstall.sh: removed $LABEL"
