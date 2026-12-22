#!/usr/bin/env bash
# Joins the GitHub-hosted runners of one workflow run into a private network (the "mesh"), so the
# end-to-end test jobs can reach each other. See e2e/README.md for diagrams.
#
# Runners can't accept connections from the internet, so Tailscale connects them: directly where their
# NATs allow it, through Tailscale's relays where they don't. On top of it goes a VXLAN with fixed
# addresses (192.0.2.0/24), because AceSwarm's gateway takes Tailscale's own (100.64.0.0/10) for private
# ones, and engines can't reach those.
#
#   mesh.sh prepare ROLE           installs Tailscale, joins the tailnet and sets up the mesh address
#   mesh.sh join ROLE PEER...      waits until the peers are in the tailnet and answer on the mesh. A
#                                  PEER written as NAME? is optional: it is added as soon as it shows
#                                  up (for up to 10 minutes), and left out if it never does or never
#                                  answers.
#   mesh.sh leave                  leaves the tailnet, which then forgets this runner at once
#   mesh.sh status                 prints how this runner reaches each peer (directly or relayed)
#   mesh.sh ip ROLE                prints a role's mesh address
#   mesh.sh share FILE [NAME]      serves FILE to the other runners at http://<mesh ip>:18999/NAME
#   mesh.sh wait-file ROLE NAME    waits until ROLE serves NAME (or stops answering) and prints it
#   mesh.sh wait-all NAME ROLE...  waits until each ROLE that joined serves NAME or stops answering;
#                                  fails if one stopped answering without it
#   mesh.sh wait-fetched NAME ROLE...
#                                  waits (up to 2 minutes) until each ROLE that joined fetched NAME
#
# Roles: wg (WireGuard server), source (Acestream broadcast), stack-docker-1 and stack-docker-2 (AceSwarm
# and the tests, each running one half of the suite on Docker), stack-podman-1 and stack-podman-2 (the same
# on rootless Podman) and stack-arm64 (the same on Docker on an arm64 runner). The stacks share the
# other two.
#
# `prepare` needs sudo, docker, jq, TS_CLIENT_ID and TS_AUDIENCE (the tailnet's federated identity for
# this repository) and a job with `id-token: write`. This repository's logs are public, so nothing here
# prints an address or a name of the tailnet.
set -euo pipefail

MESH_DIR="${MESH_DIR:-${RUNNER_TEMP:-/tmp}/mesh}"
# `prepare` tries fetching Tailscale and joining the tailnet this many times. Both usually take seconds.
MESH_TRIES="${MESH_TRIES:-3}"
MESH_TAG=tag:ci
MESH_IFACE=e2e-mesh
MESH_PORT=51000
# Tailscale's interface has an MTU of 1280 unless told otherwise. The WireGuard server's clients need
# 1280 inside their own tunnel (AceSwarm takes no less), which adds 60 bytes, and the VXLAN adds 50.
# The runners' network carries 1500, of which Tailscale's own WireGuard takes up to 80.
TAILSCALE_MTU=1420
MESH_MTU=1370
SHARE_PORT=18999
here="$(cd "$(dirname "$0")" && pwd)"

log() { printf '[mesh %s] %s\n' "$(date +%T)" "$*" >&2; }

# TEST-NET-1 addresses: nothing on the runners uses them, and the gateway counts them as internet
# peers (it skips private ranges like 192.168.0.0/16 in its peer statistics).
mesh_ip() {
  case "$1" in
    wg) echo 192.0.2.1 ;;
    source) echo 192.0.2.2 ;;
    stack-docker-1) echo 192.0.2.3 ;;
    stack-podman-1) echo 192.0.2.4 ;;
    stack-arm64) echo 192.0.2.5 ;;
    stack-docker-2) echo 192.0.2.6 ;;
    stack-podman-2) echo 192.0.2.7 ;;
    *)
      log "unknown role $1"
      exit 2
      ;;
  esac
}

# This run attempt's name for a role's runner in the tailnet, which other runs and attempts use too.
node_name() {
  echo "aceswarm-e2e-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}-$1"
}

# Takes addresses, names and links of the tailnet out of what Tailscale says.
redact() {
  sed -E 's#https?://[^ "]*#<link>#g; s/\b100\.[0-9]+\.[0-9]+\.[0-9]+/<address>/g; s/\bfd7a:[0-9a-f:]+/<address>/g; s/[A-Za-z0-9.-]+\.ts\.net/<name>/g'
}

# Runs a command up to MESH_TRIES times.
retry() {
  local try
  for try in $(seq 1 "$MESH_TRIES"); do
    "$@" && return 0
    log "$1 failed (try $try of $MESH_TRIES)"
    sleep 2
  done
  return 1
}

install_tailscale() {
  timeout -k 5 90 docker build -q --output "type=local,dest=$MESH_DIR/bin" "$here/tailscale" >/dev/null &&
    sudo install -m 0755 "$MESH_DIR/bin/tailscale" "$MESH_DIR/bin/tailscaled" /usr/local/bin/
}

# Joins the tailnet as an ephemeral node, with the identity GitHub gives this job.
login() {
  local role="$1" token
  token="$(curl -sSf -m 20 -G --data-urlencode "audience=$TS_AUDIENCE" \
    -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL" | jq -r .value)" ||
    return 1
  echo "::add-mask::$token"
  # Nothing of the tailnet's own set-up may reach the runner: no DNS, no routes to other networks.
  sudo tailscale up --timeout=60s --client-id="$TS_CLIENT_ID?ephemeral=true&preauthorized=true" --id-token="$token" \
    --advertise-tags="$MESH_TAG" --hostname="$(node_name "$role")" --accept-dns=false --accept-routes=false \
    2>&1 | redact >&2
}

prepare() {
  local role="$1" ip octets
  ip="$(mesh_ip "$role")"
  IFS=. read -ra octets <<<"$ip"
  if [[ -z "${TS_CLIENT_ID:-}" || -z "${TS_AUDIENCE:-}" || -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]]; then
    log "no Tailscale identity: GitHub gives none to pull requests from forks, so run those from a branch here"
    return 1
  fi
  mkdir -p "$MESH_DIR/share"
  retry install_tailscale
  # Under sudo: `sudo -E` keeps no environment on Ubuntu 26.04. Its log names the tailnet, so it stays here.
  # shellcheck disable=SC2024
  sudo TS_DEBUG_MTU="$TAILSCALE_MTU" nohup tailscaled --state=mem: >"$MESH_DIR/tailscaled.log" 2>&1 &
  local deadline=$((SECONDS + 30))
  until sudo tailscale status --json >/dev/null 2>&1; do
    ((SECONDS < deadline)) || {
      log "tailscaled did not start"
      return 1
    }
    sleep 0.5
  done
  retry login "$role"

  # The address exists from the start, so services can bind to it and announce it before the peers
  # are known.
  sudo ip link del "$MESH_IFACE" 2>/dev/null || true
  # The hardware address comes from the mesh address: the one that Linux would pick by itself comes from the
  # machine's ID, which is the same on every runner of an image, and then they don't hear each other.
  sudo ip link add "$MESH_IFACE" address "$(printf '02:00:%02x:%02x:%02x:%02x' "${octets[@]}")" \
    type vxlan id 1 local "$(sudo tailscale ip -4)" dstport "$MESH_PORT"
  sudo ip address add "$ip/24" dev "$MESH_IFACE"
  sudo ip link set "$MESH_IFACE" mtu "$MESH_MTU" up
  nohup python3 -m http.server "$SHARE_PORT" --bind "$ip" --directory "$MESH_DIR/share" \
    >"$MESH_DIR/share.log" 2>&1 &
  # Such a NAT is what makes Tailscale relay: worth knowing when a runner's connections are slow.
  log "joined the tailnet as $role (its NAT picks a port per destination: $(timeout 10 sudo tailscale netcheck --format json 2>/dev/null |
    jq -r .MappingVariesByDestIP || echo "not known"))"
}

# Prints a peer's address in the tailnet, or nothing while it isn't there.
tailnet_address() {
  sudo tailscale status --json |
    jq -r --arg name "$(node_name "$1")" '.Peer[]? | select(.HostName == $name and .Online) | .TailscaleIPs[0]'
}

# Waits until the peer answers pings through the mesh; returns 1 if it never does.
await_peer() {
  local peer="$1" ip start=$SECONDS
  ip="$(mesh_ip "$peer")"
  until ping -c 1 -W 1 "$ip" >/dev/null 2>&1; do
    if ((SECONDS - start > ${MESH_HANDSHAKE_SECONDS:-180})); then
      log "no connectivity to $peer ($ip)"
      return 1
    fi
  done
  log "$peer answers at $ip after $((SECONDS - start)) s"
  echo "$peer" >>"$MESH_DIR/joined"
}

join() {
  shift # its own role, which prepare used
  local peer address pending=("$@") deadline=$((SECONDS + ${MESH_WAIT_SECONDS:-600}))
  : >"$MESH_DIR/joined"
  # Each peer goes in as soon as it shows up, so an optional one that is late or never comes holds
  # nobody up.
  while true; do
    local still=()
    for peer in "${pending[@]}"; do
      address="$(tailnet_address "${peer%\?}")"
      if [[ -z "$address" ]]; then
        still+=("$peer")
        continue
      fi
      # Broadcasts (ARP) go to every peer listed here, and the VXLAN learns the rest from the answers.
      sudo bridge fdb append 00:00:00:00:00:00 dev "$MESH_IFACE" dst "$address"
      if ! await_peer "${peer%\?}"; then
        [[ "$peer" == *\? ]] || return 1
        log "leaving out ${peer%\?}"
      fi
    done
    pending=("${still[@]}")
    ((${#pending[@]} > 0 && SECONDS < deadline)) || break
    sleep 3
  done
  local missing=0
  for peer in "${pending[@]}"; do
    log "the ${peer%\?} runner never showed up"
    [[ "$peer" == *\? ]] || missing=1
  done
  status
  return "$missing"
}

# How the runner reaches each peer, for the logs.
status() {
  local role
  while read -r role; do
    sudo tailscale status --json | jq -r --arg role "$role" --arg name "$(node_name "$role")" \
      '[.Peer[]? | select(.HostName == $name)][0] // empty | "\($role): \(if .CurAddr != "" then "direct" else "relayed" end), \(.RxBytes / 1e6 | floor) MB received, \(.TxBytes / 1e6 | floor) MB sent"'
  done <"$MESH_DIR/joined"
}

# Without this, the tailnet would keep the runner for up to an hour after its job.
leave() {
  sudo timeout 20 tailscale logout 2>&1 | redact >&2
}

share() {
  local file="$1" name="${2:-$(basename "$1")}"
  mkdir -p "$MESH_DIR/share"
  cp "$file" "$MESH_DIR/share/.$name.tmp"
  mv "$MESH_DIR/share/.$name.tmp" "$MESH_DIR/share/$name"
}

wait_file() {
  local role="$1" name="$2" ip silent=0
  ip="$(mesh_ip "$role")"
  local deadline=$((SECONDS + ${MESH_FILE_WAIT_SECONDS:-4900}))
  while ((SECONDS < deadline)); do
    if curl -sf -m 5 "http://$ip:$SHARE_PORT/$name"; then
      log "got $name from $role"
      return 0
    fi
    # Gone for good (its job failed or was cancelled): stop waiting.
    if ping -c 1 -W 2 "$ip" >/dev/null 2>&1; then silent=0; else silent=$((silent + 1)); fi
    if ((silent >= 30)); then
      log "$role stopped answering"
      return 1
    fi
    sleep 3
  done
  log "timed out waiting for $name from $role"
  return 1
}

# Waits for NAME from every ROLE that joined this runner's mesh, side by side, since each one's
# file server stops with its job: a stack that finishes first must not wait for the other.
wait_all() {
  local name="$1" role pending=() missing=0
  shift
  for role in "$@"; do
    if grep -qx "$role" "$MESH_DIR/joined" 2>/dev/null; then
      pending+=("$role")
    else
      log "$role never joined"
    fi
  done
  local -A silent=()
  local deadline=$((SECONDS + ${MESH_FILE_WAIT_SECONDS:-4900}))
  while ((${#pending[@]} > 0 && SECONDS < deadline)); do
    local still=()
    for role in "${pending[@]}"; do
      if curl -sf -m 5 -o /dev/null "http://$(mesh_ip "$role"):$SHARE_PORT/$name"; then
        log "got $name from $role"
      elif ping -c 1 -W 2 "$(mesh_ip "$role")" >/dev/null 2>&1; then
        silent[$role]=0
        still+=("$role")
      elif ((${silent[$role]:-0} + 1 >= 30)); then
        log "$role stopped answering"
        missing=1
      else
        silent[$role]=$((${silent[$role]:-0} + 1))
        still+=("$role")
      fi
    done
    pending=("${still[@]}")
    ((${#pending[@]} == 0)) || sleep 3
  done
  if ((${#pending[@]} > 0)); then
    log "timed out waiting for $name from ${pending[*]}"
    return 1
  fi
  return "$missing"
}

# The file server stops with this runner's job, so a runner that shares a file and then finishes
# has to wait until the others fetched it. A runner that is gone never will, hence the time limit.
wait_fetched() {
  local name="$1" role pattern deadline=$((SECONDS + ${MESH_FETCH_WAIT_SECONDS:-120}))
  shift
  for role in "$@"; do
    # Only a peer that answered during `join` can reach this runner's file server. Without this,
    # a runner whose join failed would wait out the whole limit for fetches that can't come.
    if ! grep -qx "$role" "$MESH_DIR/joined" 2>/dev/null; then
      log "$role never joined this runner's mesh, so it can't fetch $name"
      continue
    fi
    # http.server logs each request as: 192.0.2.1 - - [date] "GET /done HTTP/1.1" 200 -
    pattern="^$(mesh_ip "$role" | sed 's/\./\\./g') .*\"GET /$name HTTP/[0-9.]+\" 200 "
    until grep -E "$pattern" "$MESH_DIR/share.log" >/dev/null 2>&1; do
      if ((SECONDS > deadline)); then
        log "$role did not fetch $name"
        break
      fi
      sleep 1
    done
  done
}

case "${1:-}" in
  prepare) prepare "$2" ;;
  join) join "${@:2}" ;;
  leave) leave ;;
  status) status ;;
  ip) mesh_ip "$2" ;;
  share) share "${@:2}" ;;
  wait-file) wait_file "$2" "$3" ;;
  wait-all) wait_all "${@:2}" ;;
  wait-fetched) wait_fetched "${@:2}" ;;
  *)
    sed -n '2,32p' "$0" >&2
    exit 2
    ;;
esac
