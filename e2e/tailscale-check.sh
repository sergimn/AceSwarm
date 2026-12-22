#!/usr/bin/env bash
# Temporary: see .github/workflows/tailscale-check.yml. Prints no address, name or id of the tailnet.
# shellcheck disable=SC2024
set -euo pipefail
ROLE="${ROLE:-}"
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

overlay() {
  local role ip turn=0
  sudo apt-get -qq install -y iperf3 >/dev/null 2>&1 || { sudo apt-get -qq update >/dev/null && sudo apt-get -qq install -y iperf3 >/dev/null; }
  local port
  for port in 1 2 3 4 5; do nohup iperf3 -s -p "520$port" >/dev/null 2>&1 & done
  for role in "$@"; do
    ip="$(e2e/mesh.sh ip "$role")"
    echo "overlay to $role: full-size packets $(yes_no ping -M "do" -s 1342 -c 2 -W 2 "$ip")"
  done
  case "$ROLE" in stack-docker-1) turn=1 ;; stack-docker-2) turn=2 ;; stack-podman-1) turn=3 ;; stack-podman-2) turn=4 ;; stack-arm64) turn=5 ;; esac
  sleep $((15 + turn * 7))
  ((turn == 0)) || echo "overlay from source, alone, 5 s: $(iperf3 -c "$(e2e/mesh.sh ip source)" -p "520$turn" -R -t 5 -J | jq -r '(.end.sum_received.bits_per_second / 1e6 | floor | tostring) + " Mbit/s"' || true)"
  sleep $((50 - turn * 7))
  ((turn == 0)) || echo "overlay from source, all at once, 15 s: $(iperf3 -c "$(e2e/mesh.sh ip source)" -p "520$turn" -R -t 15 -J | jq -r '(.end.sum_received.bits_per_second / 1e6 | floor | tostring) + " Mbit/s"' || true)"
  ((turn != 0)) || sleep 35
  e2e/mesh.sh status | sed 's/^/overlay path to /'
}

"$@"
