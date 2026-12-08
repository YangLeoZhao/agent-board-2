#!/bin/bash
# The job network fence, baked into the prepared image and run as root by
# factory-net.service at every boot, before sshd starts. The agent user has
# no sudo and no capability to change these rules: what is set here is the
# whole of a job's network.
#
# Outbound is dropped except: loopback, established replies, DNS to the
# guest's resolver and its uplinks, and HTTPS to the hosts in
# /etc/factory-allowed-hosts (runner/lima/allowed-hosts.txt, copied in at
# image build). A name that does not resolve fails the unit, and with it
# the boot's fence check, rather than silently allowing nothing or
# everything.
#
# What this fence does not close (PR #56 review): it filters by address
# and port, not name. (1) The resolver forwards any query name, so DNS is
# a narrow outbound channel. (2) registry.npmjs.org is on Cloudflare's
# shared anycast addresses, which serve any Cloudflare-hosted site by SNI,
# so HTTPS to it reaches more than npm. (2) is the wider channel; closing
# (1) alone changes nothing. Both close only with a hostname-enforcing
# egress proxy outside the agent's reach, or without npm on the list.
set -euo pipefail

HOSTS_FILE=/etc/factory-allowed-hosts

# IPv6 is closed first and unconditionally: the guest's NAT hands it a
# working IPv6 path, and nothing a job does needs it (the allowed hosts
# are all reachable over IPv4, and DNS still resolves both families over
# the IPv4 resolver). This runs before anything that can fail, and
# without `|| true`: if it cannot be set, the unit fails and the boot's
# fence check fails with it.
ip6tables -F
ip6tables -P INPUT DROP
ip6tables -P FORWARD DROP
ip6tables -P OUTPUT DROP
ip6tables -A INPUT -i lo -j ACCEPT
ip6tables -A OUTPUT -o lo -j ACCEPT

# Resolve the allowed hosts BEFORE the IPv4 fence goes up. This unit runs
# at network-pre — nothing untrusted can run yet, and the agent only gets
# in after boot — so resolving on the still-open network costs nothing.
# Resolving after the DROP policy was installed fenced off the
# resolver's own uplink (systemd-resolved forwards to 192.168.5.3, not
# to the 127.0.0.53 stub /etc/resolv.conf names) and killed the script
# mid-loop, leaving no host rules at all (lima-check, Dec 7, 2026).
# getent also returns IPv6 addresses; they are filtered out — handing
# one to iptables (the IPv4 tool) fails the command, which is how the
# first version of this script died (same check run).
declare -A HOST_IPS=()
FIRST_HOST=""
while read -r host; do
  case "$host" in '' | '#'*) continue ;; esac
  [ -z "$FIRST_HOST" ] && FIRST_HOST="$host"
  ips=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    # getent fails while the resolver is still coming up; under set -e and
    # pipefail that failure would end the script on the first try.
    ips="$(getent ahosts "$host" | awk '$2 == "STREAM" && index($1, ":") == 0 { print $1 }' | sort -u)" || ips=""
    [ -n "$ips" ] && break
    sleep 2
  done
  if [ -z "$ips" ]; then
    echo "factory-net: $host does not resolve to an IPv4 address" >&2
    exit 1
  fi
  HOST_IPS["$host"]="$ips"
done < "$HOSTS_FILE"

# DNS egress: the stub /etc/resolv.conf names AND the real uplinks
# systemd-resolved forwards to, which it records in its own resolv.conf.
# Both are needed — the stub alone cannot resolve anything once the
# fence blocks its forwarding.
dns_servers="$( { awk '/^nameserver/ { print $2 }' /etc/resolv.conf
                  awk '/^nameserver/ { print $2 }' /run/systemd/resolve/resolv.conf 2>/dev/null || true
                } | awk 'index($1, ":") == 0' | sort -u )"

iptables -F OUTPUT
iptables -P OUTPUT DROP
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

for dns in $dns_servers; do
  iptables -A OUTPUT -p udp -d "$dns" --dport 53 -j ACCEPT
  iptables -A OUTPUT -p tcp -d "$dns" --dport 53 -j ACCEPT
  # Lima rewrites DNS before the filter sees it: its LIMADNS nat chain
  # DNATs <dns>:53 to the host-side proxy at 192.168.5.2 on high ports,
  # and nat OUTPUT runs before filter OUTPUT — so the plain rules above
  # never match a real query once Lima's boot provisioning lands (they
  # only worked in the minutes before it). Match the packet's original
  # destination from conntrack instead; that survives the rewrite
  # whatever ports Lima picks (found by lima-check, Dec 7, 2026: the
  # drop log showed the queries landing on 192.168.5.2:53568/63411).
  iptables -A OUTPUT -p udp -m conntrack --ctorigdst "$dns" --ctorigdstport 53 -j ACCEPT
  iptables -A OUTPUT -p tcp -m conntrack --ctorigdst "$dns" --ctorigdstport 53 -j ACCEPT
done

for host in "${!HOST_IPS[@]}"; do
  for ip in ${HOST_IPS["$host"]}; do
    iptables -A OUTPUT -p tcp -d "$ip" --dport 443 -j ACCEPT
  done
done

# Prove the fence did not kill the resolution it depends on: one lookup
# through the stub, with the fence fully up, must still succeed.
if ! getent ahosts "$FIRST_HOST" >/dev/null; then
  echo "factory-net: resolution broke after the fence went up" >&2
  exit 1
fi
