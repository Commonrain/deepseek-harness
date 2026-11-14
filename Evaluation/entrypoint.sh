#!/usr/bin/env bash
# Only initialization retains capabilities; the agent inherits an empty capability set.
set -euo pipefail
: "${EVAL_RELAY_IP:?}"
: "${EVAL_UID:?}"
: "${EVAL_GID:?}"
iptables -P OUTPUT DROP
iptables -F OUTPUT
iptables -A OUTPUT -p udp --dport 53 -j REJECT
iptables -A OUTPUT -p tcp --dport 53 -j REJECT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -p tcp -d "$EVAL_RELAY_IP" --dport 8080 -j ACCEPT
ip6tables -P OUTPUT DROP
ip6tables -F OUTPUT
echo EVAL_ISOLATION_READY >&2
exec setpriv --reuid="$EVAL_UID" --regid="$EVAL_GID" --clear-groups \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
  python3 /opt/evaluation/runtime.py
