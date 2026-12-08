#!/bin/bash
# Provisions the build instance into the prepared image, as root. Run by
# runner/lima/build-image, which stages this script and its inputs in /tmp:
# allowed-hosts.txt, factory-net.sh, factory-net.service, factory-agent.pub
# (the Lima ssh key, so the runner can ssh in as the agent user) and, when
# the build runs in this repository's checkout, fake-agent.ts.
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
  ca-certificates curl git iptables openssh-server tar gzip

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

# The agent user. Deliberately not Lima's default guest user, which has
# passwordless sudo: this one has no sudo at all.
if ! id agent >/dev/null 2>&1; then
  useradd -m -s /bin/bash agent
fi
# '*' = no password can ever match, without the '!' lock that sshd
# (UsePAM) treats as a locked account and refuses even for key logins.
usermod -p '*' agent
install -d -m 700 -o agent -g agent /home/agent/.ssh
install -m 600 -o agent -g agent /tmp/factory-agent.pub /home/agent/.ssh/authorized_keys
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
