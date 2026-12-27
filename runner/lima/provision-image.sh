#!/bin/bash
# Provisions the build instance into the prepared image, as root. Run by
# runner/lima/build-image, which stages this script and its inputs in /tmp:
# allowed-hosts.txt, factory-net.sh, factory-net.service, sshd-agent.conf,
# factory-agent.pub (the Lima ssh key, so the runner can ssh in as the agent
# user) and, when the build runs in this repository's checkout, fake-agent.ts.
#
# Everything a job needs is installed here, because a job's network cannot
# reach an installer: the toolchain, and one pinned version of Claude Code,
# recorded in /etc/factory-image. The agent user is created here too: no
# sudo, a locked password, and the runner's ssh key as its only way in.
set -euo pipefail

CLAUDE_PIN="${1:?usage: provision-image.sh <pinned Claude Code version>}"

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git iptables openssh-server tar gzip openjdk-21-jre-headless

# Node.js 22 from NodeSource (an installer host: reachable now, at build
# time, and never from a job).
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
npm install -g "@anthropic-ai/claude-code@${CLAUDE_PIN}"
installed="$(claude --version | awk '{ print $1 }')"
if [ "$installed" != "$CLAUDE_PIN" ]; then
  echo "provision-image: claude is $installed, not the pinned $CLAUDE_PIN" >&2
  exit 1
fi

# TLC, the model checker scripts/tlc.sh runs: the jar scripts/tla2tools.lock
# pins (same URL and SHA-256), fetched now because a job cannot reach its host.
TLA_URL=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
TLA_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
curl -fsSL --retry 3 -o /tmp/tla2tools.jar "$TLA_URL"
if ! echo "$TLA_SHA256  /tmp/tla2tools.jar" | sha256sum -c --quiet -; then
  echo "provision-image: tla2tools.jar does not match the pinned $TLA_SHA256" >&2
  exit 1
fi
install -d -m 755 -o root -g root /opt/tla
install -m 644 -o root -g root /tmp/tla2tools.jar /opt/tla/tla2tools.jar
rm -f /tmp/tla2tools.jar

# The agent user. Deliberately not Lima's default guest user, which has
# passwordless sudo: this one has no sudo at all.
if ! id agent >/dev/null 2>&1; then
  useradd -m -s /bin/sh agent
fi
# '*' = no password can ever match, without the '!' lock that sshd
# (UsePAM) treats as a locked account and refuses even for key logins.
# The login shell is dash: sshd runs the host's command as `sh -c`, for
# which dash reads no startup file (bash would read ~/.bashrc).
usermod -s /bin/sh -p '*' agent
# The agent's systemd user manager never starts: at the host's next login it
# would run units from ~/.config/systemd/user, which the agent writes. The
# host ends every process of the agent's after each exec (sandbox-lima.ts).
systemctl mask "user@$(id -u agent).service"
# Nor may cron or at run a job of the agent's after the host has ended its
# session: only root may use them.
printf 'root\n' > /etc/cron.allow
printf 'root\n' > /etc/at.allow
chmod 644 /etc/cron.allow /etc/at.allow

# Nothing the agent owns may change what a later ssh command from the host
# runs (issue #118): the runner's key is root's, outside the agent's home;
# sshd reads no key file, rc or environment file of the agent's
# (sshd-agent.conf); and PAM reads no ~/.pam_environment, which Ubuntu's
# sshd stack does by default (user_readenv=1).
install -d -m 755 -o root -g root /etc/ssh/authorized_keys
install -m 644 -o root -g root /tmp/factory-agent.pub /etc/ssh/authorized_keys/agent
rm -rf /home/agent/.ssh
install -m 644 -o root -g root /tmp/sshd-agent.conf /etc/ssh/sshd_config.d/00-factory-agent.conf
sed -i 's/user_readenv=1/user_readenv=0/' /etc/pam.d/sshd
for d in work job home; do
  install -d -m 755 -o agent -g agent "/home/agent/$d"
done

# The network fence: the allowlist and the root script that enforces it,
# enabled as a systemd unit so it is set at every boot, before sshd.
install -m 644 /tmp/allowed-hosts.txt /etc/factory-allowed-hosts
install -m 755 /tmp/factory-net.sh /usr/local/sbin/factory-net
install -m 644 /tmp/factory-net.service /etc/systemd/system/factory-net.service
systemctl enable factory-net.service

# The runner suite's scripted agent, at a fixed path so the issue-13 tests
# can run against this sandbox unchanged (see runner/test/world.ts). No job
# references it; the real template names `claude`.
if [ -f /tmp/fake-agent.ts ]; then
  install -d -m 755 /usr/local/lib/factory
  install -m 755 /tmp/fake-agent.ts /usr/local/lib/factory/fake-agent.ts
fi

{
  echo "claude_code=$CLAUDE_PIN"
  echo "node=$(node --version)"
  echo "built=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > /etc/factory-image

apt-get clean
rm -rf /var/lib/apt/lists/*

# Proved here, at build time, rather than by a failed check on the Mac an
# hour later: sshd's effective settings for the agent, PAM, the login shell,
# and that the key and its directory are root's (sshd's StrictModes would
# accept a directory the agent owns, and the agent could replace the key).
mkdir -p /run/sshd
effective="$(/usr/sbin/sshd -T -C user=agent,host=localhost,addr=127.0.0.1)"
for want in "authorizedkeysfile /etc/ssh/authorized_keys/agent" "permituserrc no" "permituserenvironment no"; do
  if ! grep -qxF "$want" <<<"$effective"; then
    echo "provision-image: sshd's setting for the agent is not: $want" >&2
    exit 1
  fi
done
if grep -q 'user_readenv=1' /etc/pam.d/sshd /etc/pam.d/common-*; then
  echo "provision-image: PAM still reads ~/.pam_environment for ssh logins" >&2
  exit 1
fi
# TLC runs as a job runs it: the agent's user, the jar's own path, a model it checks to the end.
probe="$(mktemp -d)"
printf '%s\n' '---- MODULE Probe ----' 'EXTENDS Naturals' 'VARIABLE x' 'Init == x = 0' "Next == x' = (x + 1) % 3" 'Inv == x < 3' '====' > "$probe/Probe.tla"
printf '%s\n' 'INIT Init' 'NEXT Next' 'INVARIANT Inv' > "$probe/Probe.cfg"
chown -R agent "$probe"
said="$(su -s /bin/sh agent -c "cd '$probe' && java -XX:+UseParallelGC -cp /opt/tla/tla2tools.jar tlc2.TLC Probe.tla" 2>&1 || true)"
rm -rf "$probe"
if ! grep -q 'No error has been found' <<<"$said"; then
  echo "provision-image: TLC does not run for the agent: $said" >&2
  exit 1
fi
manager="/etc/systemd/system/user@$(id -u agent).service"
if [ "$(readlink "$manager")" != /dev/null ]; then
  echo "provision-image: the agent's user manager is not masked ($manager)" >&2
  exit 1
fi
for tool in "crontab -l:not allowed" "atq:do not have permission"; do
  cmd="${tool%%:*}"
  command -v "${cmd%% *}" >/dev/null || continue
  said="$(su -s /bin/sh agent -c "$cmd" 2>&1 || true)" # not a pipe: under pipefail, grep -q's early exit fails it
  case "$said" in
    *"${tool#*:}"*) ;;
    *) echo "provision-image: the agent may use ${cmd%% *}: $said" >&2; exit 1 ;;
  esac
done
# Every other way a job of the agent's could run with no process left:
# system cron and systemd paths it could write, and schedulers or a mail
# server (~/.forward) the image does not have. One that appears is a
# decision to make, not to inherit.
for path in /etc/crontab /etc/cron.d /etc/cron.hourly /etc/cron.daily /etc/cron.weekly /etc/cron.monthly /var/spool/cron /etc/systemd/system /etc/systemd/user /usr/lib/systemd/system /usr/lib/systemd/user; do
  if [ -e "$path" ] && su -s /bin/sh agent -c "test -w '$path'"; then
    echo "provision-image: the agent can write $path" >&2
    exit 1
  fi
done
for tool in anacron incrond sendmail; do
  if command -v "$tool" >/dev/null; then
    echo "provision-image: $tool is installed: decide how the agent is kept from it" >&2
    exit 1
  fi
done
shell="$(getent passwd agent | cut -d: -f7)"
if [ "$shell" != /bin/sh ]; then
  echo "provision-image: the agent's login shell is $shell, not /bin/sh" >&2
  exit 1
fi
for want in "/etc/ssh/authorized_keys root:root 755" "/etc/ssh/authorized_keys/agent root:root 644"; do
  got="$(stat -c '%n %U:%G %a' "${want%% *}")"
  if [ "$got" != "$want" ]; then
    echo "provision-image: $got, not $want" >&2
    exit 1
  fi
done
