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
  ips="$(getent ahosts "$host" | awk '$2 == "STREAM" { print $1 }' | sort -u)"
  if [ -z "$ips" ]; then
    echo "factory-net: $host does not resolve" >&2
    exit 1
  fi
  for ip in $ips; do
    iptables -A OUTPUT -p tcp -d "$ip" --dport 443 -j ACCEPT
  done
done < "$HOSTS_FILE"

# No IPv6 network exists on the guest's NAT; close it anyway.
ip6tables -P INPUT DROP || true
ip6tables -P OUTPUT DROP || true
ip6tables -P FORWARD DROP || true
