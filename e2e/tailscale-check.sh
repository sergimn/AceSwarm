#!/usr/bin/env bash
# Temporary: see .github/workflows/tailscale-check.yml. Prints no address, name or id of the tailnet.
# shellcheck disable=SC2024
set -euo pipefail
ROLE="${ROLE:-}"
ROLES=(wg source stack-docker-1 stack-docker-2 stack-podman-1 stack-podman-2 stack-arm64)
redact() { sed -uE 's/100\.[0-9]+\.[0-9]+\.[0-9]+/<addr>/g; s/fd7a:[0-9a-f:]+/<addr>/g; s/[A-Za-z0-9-]+\.ts\.net/<net>/g; s#https?://[^ "]*#<url>#g'; }
yes_no() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }

credential() {
  echo "client id secret set: $(yes_no test -n "$TS_CLIENT_ID"), audience secret set: $(yes_no test -n "$TS_AUD")"
  [[ -n "$TS_CLIENT_ID" && -n "$TS_AUD" ]]
  echo "no spaces or line breaks around them: $(yes_no test "$TS_CLIENT_ID$TS_AUD" = "$(tr -d '[:space:]' <<<"$TS_CLIENT_ID$TS_AUD")")"
  echo "audience ends in the client id: $(yes_no grep -qF "/$TS_CLIENT_ID" <<<"$TS_AUD")"
  local jwt code token
  jwt="$(curl -sSf -G --data-urlencode "audience=$TS_AUD" -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL" | jq -r .value)"
  echo "::add-mask::$jwt"
  echo "claims: $(python3 -c 'import sys,json,base64; p=sys.argv[1].split(".")[1]; c=json.loads(base64.urlsafe_b64decode(p+"="*(-len(p)%4))); print({k:c.get(k) for k in ("iss","sub","event_name","ref")})' "$jwt")"
  code="$(curl -sS -o "$RUNNER_TEMP/x.json" -w '%{http_code}' -X POST https://api.tailscale.com/api/v2/oauth/token-exchange \
    --data-urlencode "client_id=$TS_CLIENT_ID" --data-urlencode "jwt=$jwt")"
  token="$(jq -r '.access_token // empty' "$RUNNER_TEMP/x.json")"
  [[ -z "$token" ]] || echo "::add-mask::$token"
  echo "token exchange: HTTP $code"
  if [[ -z "$token" ]]; then
    jq -r '.message // .error // "no message"' "$RUNNER_TEMP/x.json" | redact
    exit 1
  fi
  echo "scope: $(jq -r '.scope // "not said"' "$RUNNER_TEMP/x.json"), expires in $(jq -r .expires_in "$RUNNER_TEMP/x.json") s"
  local path
  for path in tailnet/-/devices tailnet/-/acl tailnet/-/keys tailnet/-/users; do
    echo "may read ${path##*/}: HTTP $(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "https://api.tailscale.com/api/v2/$path")"
  done
}

up() {
  local image=docker.io/tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4
  local container jwt bin start=$SECONDS
  docker pull -q "$image" >/dev/null
  container="$(docker create "$image")"
  for bin in tailscale tailscaled; do
    docker cp -q "$container:/usr/local/bin/$bin" "$RUNNER_TEMP/$bin"
    sudo install -m 0755 "$RUNNER_TEMP/$bin" "/usr/local/bin/$bin"
  done
  docker rm "$container" >/dev/null
  echo "installed after $((SECONDS - start)) s"
  sudo TS_DEBUG_MTU=1420 nohup tailscaled --state=mem: --no-logs-no-support >"$RUNNER_TEMP/tailscaled.log" 2>&1 &
  until sudo tailscale status --json >/dev/null 2>&1; do sleep 0.5; done
  jwt="$(curl -sSf -G --data-urlencode "audience=$TS_AUD" -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL" | jq -r .value)"
  echo "::add-mask::$jwt"
  if ! sudo tailscale up --timeout=60s --client-id="$TS_CLIENT_ID?preauthorized=true&ephemeral=true" --id-token="$jwt" \
    --advertise-tags=tag:ci --hostname="$PREFIX-$ROLE" --accept-dns=false --accept-routes=false >"$RUNNER_TEMP/up.log" 2>&1; then
    redact <"$RUNNER_TEMP/up.log" | head -20
    exit 1
  fi
  echo "joined after $((SECONDS - start)) s"
}

peer_ip() { jq -r --arg n "$PREFIX-$1" '.Peer[]? | select(.HostName == $n and .Online) | .TailscaleIPs[0]' "$RUNNER_TEMP/status.json"; }

node() {
  local self role ip i missing
  sudo tailscale status --json >"$RUNNER_TEMP/status.json"
  echo "state: $(jq -r .BackendState "$RUNNER_TEMP/status.json"), tags: $(jq -c .Self.Tags "$RUNNER_TEMP/status.json"), health: $(jq -c .Health "$RUNNER_TEMP/status.json" | redact)"
  self="$(sudo tailscale ip -4)"
  echo "NAT picks a port per destination: $(sudo tailscale netcheck --format json 2>/dev/null | jq -r .MappingVariesByDestIP), MTU of the interface: $(cat /sys/class/net/tailscale0/mtu)"
  sudo apt-get -qq install -y iperf3 >/dev/null 2>&1 || { sudo apt-get -qq update >/dev/null && sudo apt-get -qq install -y iperf3 >/dev/null; }

  local start=$SECONDS
  while true; do
    sudo tailscale status --json >"$RUNNER_TEMP/status.json"
    missing=()
    for role in "${ROLES[@]}"; do [[ "$role" == "$ROLE" || -n "$(peer_ip "$role")" ]] || missing+=("$role"); done
    ((${#missing[@]})) || break
    ((SECONDS - start < 240)) || { echo "never saw: ${missing[*]}"; exit 1; }
    sleep 2
  done
  echo "all other runners are online after $((SECONDS - start)) s"
  # shellcheck disable=SC2016
  echo "sees devices of the tailnet that are not these runners: $(yes_no jq -e --arg p "$PREFIX" '[.Peer[]? | select(.HostName | startswith($p) | not)] | length > 0' "$RUNNER_TEMP/status.json"); one without a tag: $(yes_no jq -e --arg p "$PREFIX" '[.Peer[]? | select((.HostName | startswith($p) | not) and ((.Tags // []) | length == 0))] | length > 0' "$RUNNER_TEMP/status.json")"

  declare -A ts mesh
  i=0
  for role in "${ROLES[@]}"; do i=$((i + 1)); mesh[$role]="192.0.2.$i"; ts[$role]="$(peer_ip "$role")"; done
  sudo ip link add e2e-mesh type vxlan id 51 local "$self" dstport 51000
  sudo ip address add "${mesh[$ROLE]}/24" dev e2e-mesh
  sudo ip link set e2e-mesh mtu 1370 up
  mkdir -p "$RUNNER_TEMP/share"
  nohup python3 -m http.server 18999 --bind "${mesh[$ROLE]}" --directory "$RUNNER_TEMP/share" >/dev/null 2>&1 &
  nohup iperf3 -s >/dev/null 2>&1 &
  for role in "${ROLES[@]}"; do
    [[ "$role" == "$ROLE" ]] || sudo bridge fdb append 00:00:00:00:00:00 dev e2e-mesh dst "${ts[$role]}"
  done
  sleep 15
  for role in "${ROLES[@]}"; do
    [[ "$role" != "$ROLE" ]] || continue
    ip="${ts[$role]}"
    local out way big over
    out="$(sudo tailscale ping --c 8 "$ip" 2>&1 | grep pong | tail -1 || true)"
    if [[ -z "$out" ]]; then way="NO ANSWER"; elif [[ "$out" == *DERP* ]]; then way=relayed; else way=direct; fi
    big="$(yes_no ping -M "do" -s 1392 -c 3 -W 2 "$ip")"
    over="$(yes_no ping -M "do" -s 1342 -c 3 -W 2 "${mesh[$role]}")"
    echo "$role: $way, $(grep -oE 'in [0-9.]+m?s' <<<"$out" || true); full-size packets: tailnet $big, overlay $over"
  done

  if [[ "$ROLE" == stack-* ]]; then
    local turn=0
    for role in "${ROLES[@]:2}"; do [[ "$role" != "$ROLE" ]] || break; turn=$((turn + 1)); done
    sleep $((20 + turn * 25))
    role=source
    echo "from $role, 8 s: tailnet $(iperf3 -c "${ts[$role]}" -R -t 8 -J | jq -r '(.end.sum_received.bits_per_second / 1e6 | floor | tostring) + " Mbit/s"' || true), overlay $(iperf3 -c "${mesh[$role]}" -R -t 8 -J | jq -r '(.end.sum_received.bits_per_second / 1e6 | floor | tostring) + " Mbit/s"' || true)"
  fi
  touch "$RUNNER_TEMP/share/done"
  start=$SECONDS
  for role in "${ROLES[@]}"; do
    [[ "$role" != "$ROLE" ]] || continue
    until curl -sf -m 3 -o /dev/null "http://${mesh[$role]}:18999/done"; do
      ((SECONDS - start < 240)) || { echo "no 'done' from $role over the overlay"; break; }
      sleep 2
    done
  done
  sleep 15
  echo "finished"
}

"$1"
