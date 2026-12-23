#!/usr/bin/env bash
# Temporary, removed before the merge: whether a connection that the gateway forwards without
# translating it gets past the E2E suite's lookup block on a GitHub runner.
#   nat-gap.sh docker|podman
set -euo pipefail

runtime="$1"
if [[ "$runtime" == podman ]]; then
  ipt() { e2e/podman.sh iptables "$@"; }
  chain=FORWARD
  engines_options=(--internal)
else
  ipt() { sudo iptables "$@"; }
  chain=DOCKER-USER
  engines_options=()
fi

bridge_nf() {
  local where="$1"
  shift
  echo "$where: bridge-nf-call-iptables=$("$@" cat /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || echo 'absent')"
}

docker run --name tools-build docker.io/library/alpine:3.22 apk add -q --no-cache iptables netcat-openbsd
docker commit tools-build diag-tools >/dev/null

# The stack's kinds of network: internal ones, a published port, the way out and the engines' one.
docker network create --internal diag-backend >/dev/null
docker run -d --name backend --network diag-backend diag-tools sleep 900 >/dev/null
docker run -d --name published -p 127.0.0.1:18099:80 diag-tools sleep 900 >/dev/null
docker network create diag-egress >/dev/null
docker network create "${engines_options[@]}" --subnet 172.31.250.0/24 diag-engines >/dev/null

docker run -d --name router --cap-add NET_ADMIN --sysctl net.ipv4.ip_forward=1 --network diag-egress \
  diag-tools sleep 900 >/dev/null
docker network connect --ip 172.31.250.2 diag-engines router
docker run -d --name client --cap-add NET_ADMIN --network diag-engines --ip 172.31.250.152 diag-tools sleep 900 >/dev/null
docker exec client ip route replace default via 172.31.250.2

docker exec router ip route
out="$(docker exec router sh -c "ip route show default" | awk '{ print $5; exit }')"
gateway_ip="$(docker exec router ip -4 -o addr show dev "$out" | awk '{ split($4, a, "/"); print a[1]; exit }')"
echo "router: out=$out address=$gateway_ip"
docker version --format 'engine version {{.Server.Version}}' || true
bridge_nf host
if [[ "$runtime" == podman ]]; then
  bridge_nf 'rootless netns' podman unshare --rootless-netns
fi

translate() {
  docker exec router iptables -t nat "$1" POSTROUTING -s 172.31.250.0/24 -o "$out" -j MASQUERADE
}
attempts() {
  local label="$1" ok=0
  for _ in 1 2 3 4 5; do
    if docker exec client nc -z -w 5 1.1.1.1 443 2>/dev/null; then ok=$((ok + 1)); fi
  done
  echo "RESULT $runtime: $label: $ok of 5 connected"
}
block() {
  ipt "$1" "$chain" -s "$gateway_ip/32" -p tcp '!' -d 192.0.2.0/24 -j DROP
}

translate -A
attempts 'translated, no block'
block -I
attempts 'translated, blocked'
translate -D
attempts 'untranslated, blocked'
block -D
attempts 'untranslated, no block'
