#!/usr/bin/env bash
# Removes the runner's launchd job and its newsyslog entry (scripts/runner-service/install.sh):
# the runner stops and does not start again at boot. It keeps runner.json, the credential,
# the model token, the logs and the copy of the code; to remove those too, after it:
#   sudo rm -rf ~fafactoryctory/agent-board-2 ~fafactoryctory/.factory/{runner.json,runner-credential,logs,work}
# (the model token stays: setup record 2.4). Usage: sudo scripts/runner-service/uninstall.sh
# You should see "uninstall.sh: removed". A job in flight is not reported: its lease
# expires and the server gives the job to the next runner (design §6.3).
set -euo pipefail
LABEL=com.agentboard2.runner
PLIST=/Library/LaunchDaemons/$LABEL.plist
[[ $EUID -eq 0 ]] || { echo "uninstall.sh: run it with sudo" >&2; exit 1; }
launchctl bootout "system/$LABEL" 2>/dev/null || echo "uninstall.sh: $LABEL was not loaded"
rm -f "$PLIST" "/etc/newsyslog.d/$LABEL.conf"
echo "uninstall.sh: removed"
