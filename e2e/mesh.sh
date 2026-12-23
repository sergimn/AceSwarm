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
#   mesh.sh leave                  removes this runner from the tailnet, and any that an earlier run left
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
# `prepare` and `leave` need jq, TS_CLIENT_ID and TS_AUDIENCE (the tailnet's federated identity for this
# repository, which may add and remove devices) and a job with `id-token: write`. `prepare` also needs sudo
# and docker. This repository's logs are public, so nothing here prints an address or a name of the tailnet.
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

# A role's hardware address on the mesh, which comes from its mesh address. The one that Linux would pick by
# itself comes from the machine's ID, which is the same on every runner of an image, and two runners with
# the same one don't hear each other.
mesh_mac() {
  local ip octets
  ip="$(mesh_ip "$1")"
  IFS=. read -ra octets <<<"$ip"
  printf '02:00:%02x:%02x:%02x:%02x' "${octets[@]}"
}

# This run attempt's name for a role's runner in the tailnet, which other runs and attempts use too.
node_name() {
  echo "aceswarm-e2e-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}-$1"
}

# Takes accounts, addresses, names and links of the tailnet out of what Tailscale says.
redact() {
  sed -E 's#https?://[^ "]*#<link>#g
    s/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/<account>/g
    s/\b100\.[0-9]+\.[0-9]+\.[0-9]+/<address>/g
    s/\bfd7a:[0-9a-f:]+/<address>/g
    s/[A-Za-z0-9.-]+\.ts\.net/<name>/g'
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

has_identity() {
  [[ -z "${TS_CLIENT_ID:-}" || -z "${TS_AUDIENCE:-}" || -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]] || return 0
  log "no Tailscale identity: GitHub gives none to pull requests from forks, so run those from a branch here"
  return 1
}

# Prints the identity token that GitHub gives this job.
identity_token() {
  curl -sSf -m 20 --retry 2 --retry-max-time 30 -G --data-urlencode "audience=$TS_AUDIENCE" \
    -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL" | jq -er .value
}

# Joins the tailnet as a regular device, which stays there until `leave` removes it. An ephemeral one would
# go by itself, but Tailscale's plans allow those only so many minutes a month.
login() {
  local role="$1" token
  token="$(identity_token)" || return 1
  echo "::add-mask::$token"
  # Nothing of the tailnet's own set-up may reach the runner: no DNS, no routes to other networks.
  sudo tailscale up --timeout=60s --client-id="$TS_CLIENT_ID?ephemeral=false&preauthorized=true" --id-token="$token" \
    --advertise-tags="$MESH_TAG" --hostname="$(node_name "$role")" --accept-dns=false --accept-routes=false \
    2>&1 | redact >&2
}

prepare() {
  local role="$1" ip
  ip="$(mesh_ip "$role")"
  has_identity
  mkdir -p "$MESH_DIR/share"
  node_name "$role" >"$MESH_DIR/name"
  retry install_tailscale
  # Under sudo: `sudo -E` keeps no environment on Ubuntu 26.04. Its log names the tailnet, so it stays here.
  # It keeps its state on disk, because with `--state=mem:` the device would be an ephemeral one.
  # shellcheck disable=SC2024
  sudo TS_DEBUG_MTU="$TAILSCALE_MTU" nohup tailscaled >"$MESH_DIR/tailscaled.log" 2>&1 &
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
  # Without learning, this runner answers only the peers that `join` took in. With it, a stack that comes
  # after the others gave up on it would still join, and lose its VPN and broadcasts when they finish.
  sudo ip link add "$MESH_IFACE" address "$(mesh_mac "$role")" \
    type vxlan id 1 local "$(sudo tailscale ip -4)" dstport "$MESH_PORT" nolearning
  sudo ip address add "$ip/24" dev "$MESH_IFACE"
  sudo ip link set "$MESH_IFACE" mtu "$MESH_MTU" up
  nohup python3 -m http.server "$SHARE_PORT" --bind "$ip" --directory "$MESH_DIR/share" \
    >"$MESH_DIR/share.log" 2>&1 &
  # Such a NAT is what makes Tailscale relay: worth knowing when a runner's connections are slow.
  log "joined the tailnet as $role (its NAT picks a port per destination: $(timeout 10 sudo tailscale netcheck --format json 2>/dev/null |
    jq -r .MappingVariesByDestIP || echo "not known"))"
}

# Starts or stops sending to a peer: its own traffic, and the broadcasts (ARP) that go to every peer.
connect() { # append|del PEER ADDRESS
  local mac
  for mac in "$(mesh_mac "$2")" 00:00:00:00:00:00; do
    sudo bridge fdb "$1" "$mac" dev "$MESH_IFACE" dst "$3"
  done
}

join() {
  shift # its own role, which prepare used
  local pending=("$@") still peer name devices failed=0 deadline=$((SECONDS + ${MESH_WAIT_SECONDS:-600}))
  local -A address=() since=()
  : >"$MESH_DIR/joined"
  # Every look goes over all the peers and waits for none of them. A peer answers only once it has added this
  # runner too, so runners that waited for one peer at a time could wait for each other in a circle, and an
  # optional peer that is late or never comes would hold the others up.
  while ((${#pending[@]} > 0 && failed == 0)); do
    devices="$(sudo tailscale status --json)" || log "Tailscale didn't say who is there"
    still=()
    for peer in "${pending[@]}"; do
      name="${peer%\?}"
      if [[ -z "${address[$name]:-}" ]]; then
        address[$name]="$(jq -r --arg name "$(node_name "$name")" \
          '[.Peer[]? | select(.HostName == $name and .Online)][0].TailscaleIPs[0] // empty' <<<"$devices")"
        if [[ -n "${address[$name]}" ]]; then
          connect append "$name" "${address[$name]}"
          since[$name]=$SECONDS
        fi
      fi
      if [[ -z "${address[$name]}" ]]; then
        if ((SECONDS < deadline)); then
          still+=("$peer")
          continue
        fi
        log "the $name runner never showed up"
      elif ping -c 1 -W 1 "$(mesh_ip "$name")" >/dev/null 2>&1; then
        log "$name answers at $(mesh_ip "$name") after $((SECONDS - since[$name])) s"
        echo "$name" >>"$MESH_DIR/joined"
        continue
      elif ((SECONDS - since[$name] <= ${MESH_HANDSHAKE_SECONDS:-180})); then
        still+=("$peer")
        continue
      else
        log "no connectivity to $name ($(mesh_ip "$name"))"
        connect del "$name" "${address[$name]}"
      fi
      if [[ "$peer" == *\? ]]; then log "leaving out $name"; else failed=1; fi
    done
    pending=("${still[@]}")
    ((${#pending[@]} == 0)) || sleep 1
  done
  status || true
  return "$failed"
}

# How the runner reaches each peer, for the logs.
status() {
  local role devices
  devices="$(sudo tailscale status --json)"
  while read -r role; do
    jq -r --arg role "$role" --arg name "$(node_name "$role")" '
      [.Peer[]? | select(.HostName == $name)][0]
      | if . == null then "\($role): has left"
        else "\($role): \(if .CurAddr != "" then "direct" else "relayed" end), \(.RxBytes / 1e6 | floor) MB received, \(.TxBytes / 1e6 | floor) MB sent"
        end' <<<"$devices"
  done <"$MESH_DIR/joined"
}

# Removes this runner from the tailnet, where it would stay otherwise, and Tailscale's plans have room for so
# many devices. A runner that crashes never gets here, so every run also removes the ones that are older than
# a job can be (85 minutes).
leave() {
  has_identity
  remove_devices && return 0
  echo "::warning title=Still in the tailnet::mesh.sh leave couldn't remove this runner: a later run tries again"
  return 1
}

remove_devices() {
  local api=https://api.tailscale.com/api/v2 name="" token devices id own failed=0
  # By name, so that it also works when tailscaled is gone, or registered this runner and then failed.
  [[ ! -e "$MESH_DIR/name" ]] || name="$(<"$MESH_DIR/name")"
  token="$(identity_token)" || return 1
  echo "::add-mask::$token"
  token="$(curl -sSf -m 20 --retry 2 --retry-max-time 30 --data-urlencode "client_id=$TS_CLIENT_ID" \
    --data-urlencode "jwt=$token" "$api/oauth/token-exchange" | jq -er .access_token)" || return 1
  echo "::add-mask::$token"
  devices="$(curl -sSf -m 20 --retry 2 --retry-max-time 30 -H "Authorization: Bearer $token" "$api/tailnet/-/devices" |
    jq -r --arg name "$name" --arg before "$(date -u -d '-2 hours' +%FT%TZ)" '
      [.devices[] | {id: .nodeId, host: (.hostname // ""), created} | .own = (.host != "" and .host == $name)
        | select(.own or ((.host | startswith("aceswarm-e2e-")) and .created < $before))]
      | sort_by(.own | not)[] | "\(.id) \(.own)"')" || return 1
  [[ "$devices" == *" true"* ]] || log "this runner was not in the tailnet"
  while read -r id own; do
    [[ -n "$id" ]] || continue
    if ! curl -sSf -m 20 --retry 2 --retry-max-time 30 -o /dev/null -X DELETE -H "Authorization: Bearer $token" \
      "$api/device/$id"; then
      # Another job may have been faster with an old one.
      [[ "$own" == false ]] || failed=1
    elif [[ "$own" == true ]]; then
      log "left the tailnet"
    else
      log "removed a runner that an earlier run left in the tailnet"
    fi
  done <<<"$devices"
  return "$failed"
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
    sed -n '2,/^set /{/^#/p}' "$0" >&2
    exit 2
    ;;
esac
