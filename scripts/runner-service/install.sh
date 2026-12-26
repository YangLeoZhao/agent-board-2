#!/usr/bin/env bash
# Installs the runner as a launchd job on the Mac (build issue 17, runbook step 8). It
# starts when the Mac boots, as RUNNER_USER (default fafactoryctory), and launchd starts
# it again whenever it exits. Run it from a clean checkout of agent-board-2 at the
# commit that was deployed, in an admin account:
#
#   sudo scripts/runner-service/install.sh --server https://agent-board-2.<subdomain>.workers.dev
#
# It copies that commit to ~RUNNER_USER/agent-board-2, so the runner hashes the same
# factory.deploy.json and prompts as the server. --server is needed only the first time,
# to write ~RUNNER_USER/.factory/runner.json; an existing runner.json is kept. Before it:
# the runner's credential is in ~RUNNER_USER/.factory/runner-credential (runbook step 7)
# and the model token in ~RUNNER_USER/.factory/model-token (setup record 2.4), each mode
# 600 and owned by RUNNER_USER. The job holds no secret: the runner reads those files.
#
# You should see, last: "install.sh: com.agentboard2.runner is running (pid N)" and the
# log's last lines, from /Library/Logs/agentboard2/runner.log. If it stops, it prints one line starting "install.sh:"; paste it back.
# Running it again reinstalls (a new commit, say). scripts/runner-service/uninstall.sh
# removes the job. With --devin it installs the Devin adapter instead (com.agentboard2.devin,
# runner/devin-main.ts) from its own copy of the commit, with ~RUNNER_USER/.factory/devin.json
# naming devin-credential and devin-api-key (each mode 600) and devin-settings.json; its log
# is /Library/Logs/agentboard2-devin/runner.log. With --name N (a second runner on this Mac,
# N matching [a-z][a-z0-9-]{0,31}, not with --devin) it installs com.agentboard2.runner-N from
# ~RUNNER_USER/agent-board-2-N, with .factory/runner-N.json (the first time, with --server)
# naming runner-N-credential, model-token-N (each mode 600) and work-N; its log is
# /Library/Logs/agentboard2-N/runner.log. scripts/factory runner-add registers it first.
set -euo pipefail
LABEL=com.agentboard2.runner
V1=com.agentboard.runner
PLIST=/Library/LaunchDaemons/$LABEL.plist
LOG_DIR=/Library/Logs/agentboard2
RUNNER_USER=${RUNNER_USER:-fafactoryctory}
SRC=$(cd "$(dirname "$0")/../.." && pwd)
die() { echo "install.sh: $*" >&2; exit 1; }

server= devin= name=
while [[ $# -gt 0 ]]; do
  case $1 in
    --server) server=${2:?--server needs a URL}; shift 2 ;;
    --devin) devin=1; LABEL=com.agentboard2.devin; PLIST=/Library/LaunchDaemons/$LABEL.plist; shift ;;
    --name) [[ -n ${2-} ]] || die "--name needs a name"; name=$2; shift 2 ;;
    *) die "unknown argument $1 (usage: install.sh [--devin | --name N] [--server URL])" ;;
  esac
done
if [[ -n $name ]]; then
  [[ $name =~ ^[a-z][a-z0-9-]{0,31}$ && $name != devin ]] || die "--name: [a-z][a-z0-9-]{0,31}, and not devin: $name"
  [[ -z $devin ]] || die "--name and --devin: one or the other"
  LABEL=$LABEL-$name; PLIST=/Library/LaunchDaemons/$LABEL.plist
fi

[[ $(uname) == Darwin ]] || die "this runs on the Mac"
if launchctl print "system/$V1" >/dev/null 2>&1; then
  die "refuse to install: launchd has $V1 (V1's runner) loaded, and it kills this runner after each job; unload it: sudo launchctl bootout system/$V1"
fi
[[ $EUID -eq 0 ]] || die "run it with sudo: it writes $PLIST"
id "$RUNNER_USER" >/dev/null 2>&1 || die "there is no user $RUNNER_USER"
if [[ -e /Library/LaunchDaemons/$V1.plist ]]; then
  echo "install.sh: warning: /Library/LaunchDaemons/$V1.plist is still there: a reboot loads V1's runner again, and then this runner refuses to start (setup record F4)" >&2
fi
# git runs as you: as root it refuses a checkout root does not own.
as_you() { sudo -u "${SUDO_USER:?run it with sudo from your own account}" "$@"; }
changes=$(as_you git -C "$SRC" status --porcelain) || die "git could not read the checkout at $SRC"
[[ -z $changes ]] || die "the checkout at $SRC has changes: the runner must run the deployed commit; commit or stash them"

HOME_DIR=$(dscl . -read "/Users/$RUNNER_USER" NFSHomeDirectory | awk '{print $2}')
FACTORY=$HOME_DIR/.factory
REPO=$HOME_DIR/agent-board-2
RUNNER_JSON=$FACTORY/runner.json
WORKER=runner SECRETS="credential_file token_file" SUFFIX=
if [[ -n $devin ]]; then
  REPO=$HOME_DIR/agent-board-2-devin RUNNER_JSON=$FACTORY/devin.json WORKER=devin SECRETS="credential_file key_file" LOG_DIR=$LOG_DIR-devin
fi
if [[ -n $name ]]; then
  SUFFIX=-$name REPO=$REPO-$name RUNNER_JSON=$FACTORY/runner-$name.json LOG_DIR=$LOG_DIR-$name
fi
# Root runs nothing the runner's user can change: node comes from Homebrew's fixed paths and
# must not be that user's, the plist is rendered from your checkout as you, and every file in
# the runner's home is written, moved or read as the runner's user.
as_user() { sudo -u "$RUNNER_USER" -H "$@"; }
NODE=${NODE:-}
for n in /usr/local/bin/node /opt/homebrew/bin/node; do [[ -z $NODE && -x $n ]] && NODE=$n; done
[[ -x $NODE ]] || die "no node in /usr/local/bin or /opt/homebrew/bin (install Node 22.18 or later with Homebrew)"
[[ $(stat -L -f '%Su' "$NODE") != "$RUNNER_USER" ]] || die "$NODE belongs to $RUNNER_USER: use a node that user cannot replace"

# The files the runner reads its secrets from: present, its own, and readable by it alone.
private() {
  [[ -f $1 ]] || die "$1 is missing ($2)"
  [[ $(stat -f '%Su %Lp' "$1") == "$RUNNER_USER 600" ]] || die "$1 must be owned by $RUNNER_USER with mode 600: sudo chown $RUNNER_USER $1 && sudo chmod 600 $1"
}

as_user mkdir -p "$FACTORY" "$FACTORY/work$SUFFIX"
as_user chmod 700 "$FACTORY"
if [[ -n $devin ]] && ! as_user test -f "$RUNNER_JSON"; then
  [[ $server =~ ^https://[^/]+$ ]] || die "$RUNNER_JSON does not exist yet: give --server https://<the Worker's host>"
  as_user tee "$RUNNER_JSON" >/dev/null <<JSON
{"name": "devin", "server": "$server", "credential_file": "$FACTORY/devin-credential", "key_file": "$FACTORY/devin-api-key",
 "settings_file": "$FACTORY/devin-settings.json", "work_dir": "$FACTORY/work-devin", "github_api": "https://api.github.com",
 "git_url": "https://github.com/{repo}.git", "factory_config": "$REPO/factory.deploy.json", "devin_api": "https://api.devin.ai"}
JSON
  as_user chmod 600 "$RUNNER_JSON"
fi
if ! as_user test -f "$RUNNER_JSON"; then
  [[ $server =~ ^https://[^/]+$ ]] || die "$RUNNER_JSON does not exist yet: give --server https://<the Worker's host>"
  as_user tee "$RUNNER_JSON" >/dev/null <<JSON
{"server": "$server", "credential_file": "$FACTORY/runner$SUFFIX-credential", "token_file": "$FACTORY/model-token$SUFFIX",
 "work_dir": "$FACTORY/work$SUFFIX", "github_api": "https://api.github.com", "git_url": "https://github.com/{repo}.git",
 "factory_config": "$REPO/factory.deploy.json"}
JSON
  as_user chmod 600 "$RUNNER_JSON"
fi
for key in $SECRETS; do
  private "$(as_user "$NODE" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]] ?? "")' "$RUNNER_JSON" "$key")" "runner.json's $key"
done

# What can fail beforehand is done while the old job still runs.
commit=$(as_you git -C "$SRC" rev-parse HEAD)
as_user rm -rf "$REPO.new"
as_user mkdir "$REPO.new"
as_you git -C "$SRC" archive "$commit" | as_user tar -x -C "$REPO.new"
printf '%s\n' "$commit" | as_user tee "$REPO.new/.commit" >/dev/null
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
as_you "$NODE" "$SRC/runner/launchd.ts" --user "$RUNNER_USER" --home "$HOME_DIR" --node "$NODE" --repo "$REPO" \
  --runner-json "$RUNNER_JSON" --log "$LOG_DIR/runner.log" --worker "$WORKER" ${name:+--name "$name"} >"$tmp" || die "could not render the plist (node 22.18 or later runs .ts files)"
plutil -lint "$tmp" >/dev/null || die "the rendered plist does not lint"
# launchd opens the log as root. It lives in a directory only root can change, so the runner's
# user can write the file but cannot put a symlink in its place. The runner bounds it itself
# (runner/log-file.ts) by copying it to runner.log.1, made here since that user cannot make a file.
[[ ! -L $LOG_DIR ]] || die "$LOG_DIR is a symlink"
mkdir -p "$LOG_DIR"
chown root:wheel "$LOG_DIR"
chmod 755 "$LOG_DIR"
for f in "$LOG_DIR/runner.log" "$LOG_DIR/runner.log.1"; do
  [[ ! -L $f ]] || die "$f is a symlink"
  touch "$f"
  chown "$RUNNER_USER" "$f"
  chmod 600 "$f"
done

# Only the swap is left: the job is out while its code is replaced.
launchctl bootout "system/$LABEL" 2>/dev/null || true
for _ in $(seq 1 20); do launchctl print "system/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
! launchctl print "system/$LABEL" >/dev/null 2>&1 || die "$LABEL is still loaded 10 s after bootout: run uninstall.sh${devin:+ --devin}${name:+ --name $name}, then this again"
as_user rm -rf "$REPO"
as_user mv "$REPO.new" "$REPO"
echo "install.sh: $REPO is commit $commit"
install -o root -g wheel -m 644 "$tmp" "$PLIST"
launchctl enable "system/$LABEL"
launchctl bootstrap system "$PLIST" || die "launchctl bootstrap failed"
sleep 5
pid=$(launchctl print "system/$LABEL" | awk '/^\tpid = / {print $3}')
tail -n 5 "$LOG_DIR/runner.log" 2>/dev/null || true
[[ -n $pid ]] || die "$LABEL is loaded but not running: read $LOG_DIR/runner.log and paste its last lines"
echo "install.sh: $LABEL is running (pid $pid)"
