#!/bin/bash
# The job network fence, baked into the prepared image and run as root by
# factory-net.service at every boot, before sshd starts. The agent user has
# no sudo and no capability to change these rules: what is set here is the
# whole of a job's network.
#
# Outbound is dropped except: loopback, established replies, DNS to the
# guest's resolver, and HTTPS to the hosts in /etc/factory-allowed-hosts
# (runner/lima/allowed-hosts.txt, copied in at image build). Hosts are
# resolved when the rules are set, at boot; a name that does not resolve
# fails the unit, and with it the boot's fence check, rather than silently
# allowing nothing or everything.
set -euo pipefail

HOSTS_FILE=/etc/factory-allowed-hosts

# IPv6 is closed first and unconditionally: the guest's NAT hands it a
# working IPv6 path, and nothing a job does needs it (the allowed hosts
# are all reachable over IPv4, and DNS still resolves both families over
# the IPv4 resolver). This runs before anything that can fail — a
# resolution failure below must never leave this stack open — and without
# `|| true`: if it cannot be set, the unit fails and the boot's fence
# check fails with it.
ip6tables -F
ip6tables -P INPUT DROP
ip6tables -P FORWARD DROP
ip6tables -P OUTPUT DROP
ip6tables -A INPUT -i lo -j ACCEPT
ip6tables -A OUTPUT -o lo -j ACCEPT

iptables -F OUTPUT
iptables -P OUTPUT DROP
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

resolver="$(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf)"
if [ -n "$resolver" ]; then
  iptables -A OUTPUT -p udp -d "$resolver" --dport 53 -j ACCEPT
  iptables -A OUTPUT -p tcp -d "$resolver" --dport 53 -j ACCEPT
fi

while read -r host; do
  case "$host" in '' | '#'*) continue ;; esac
  # IPv4 only: getent also returns the host's IPv6 addresses, and handing
  # one to iptables (the IPv4 tool) fails the command — under `set -e`
  # that killed the script mid-loop, leaving later hosts unfenced and the
  # IPv6 lockdown below unrun (found by lima-check, Dec 7, 2026).
  ips="$(getent ahosts "$host" | awk '$2 == "STREAM" && index($1, ":") == 0 { print $1 }' | sort -u)"
  if [ -z "$ips" ]; then
    echo "factory-net: $host does not resolve to an IPv4 address" >&2
    exit 1
  fi
  for ip in $ips; do
    iptables -A OUTPUT -p tcp -d "$ip" --dport 443 -j ACCEPT
  done
done < "$HOSTS_FILE"
