#!/usr/bin/env bash
# Records what every stream does for a while, without touching playback:
#   - the engines' answers to the transcoder, followed live by analyse-live.py, which keeps
#     numbers and, in dumps/, short excerpts of the video around what stands out,
#   - the controller's streams and paths and the transcoder's pipelines, about every 2 s,
#   - which engine has which address,
#   - the logs of the controller, the transcoder and the gateway.
#
# Usage: capture.sh <output directory> <seconds>, with a new directory for each capture
# To end it early, create a file named `stop` in the output directory.
#
# STACK   compose project name (default: aceswarm)
# API     the controller's address (default: http://localhost:8080)
# NSENTER how to enter a container's network namespace (default: "podman unshare nsenter" with
#         rootless Podman, "sudo nsenter" with Docker, which then must not ask for a password)
set -u

OUT=${1:?usage: capture.sh <output directory> <seconds>}
DUR=${2:?usage: capture.sh <output directory> <seconds>}
STACK=${STACK:-aceswarm}
API=${API:-http://localhost:8080}
HERE=$(cd "$(dirname "$0")" && pwd)
if [ -z "${NSENTER:-}" ]; then
  if docker --version 2>/dev/null | grep -qi podman; then NSENTER="podman unshare nsenter"; else NSENTER="sudo nsenter"; fi
fi
read -r -a nsenter <<<"$NSENTER"

if [ -e "$OUT/started" ]; then
  echo "$OUT already holds a capture: give each capture a new directory" >&2
  exit 1
fi
mkdir -p "$OUT/dumps"
END=$(($(date +%s) + DUR))
date -u +%FT%TZ >"$OUT/started"

# Until the time is up, or a file named `stop` appears in the output directory.
running() {
  [ "$(date +%s)" -lt "$END" ] && [ ! -e "$OUT/stop" ]
}

engines() {
  local ids
  mapfile -t ids < <(docker ps -q --filter label=aceswarm.role=engine)
  [ "${#ids[@]}" -eq 0 ] && return
  docker inspect "${ids[@]}" --format \
    '{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}} {{index .Config.Labels "aceswarm.stream"}}' |
    sed 's|^/||' | sort
}

poll() {
  local i=0 last="" now map line
  while running; do
    if [ $((i % 5)) -eq 0 ]; then
      map=$(engines)
      if [ -n "$map" ] && [ "$map" != "$last" ]; then
        last=$map
        now=$(date +%s)
        echo "$map" >"$OUT/ipmap.txt.new" && mv "$OUT/ipmap.txt.new" "$OUT/ipmap.txt"
        while read -r line; do echo "$now $line"; done <<<"$map" >>"$OUT/ipmap.log"
      fi
    fi
    curl -s -m 3 "$API/api/streams" | jq -c '{t:(now|floor), s:[.[]|select(.enabled)|{id,st:.state,path,lf:.lastFrameAt,v:.viewers,rec:.recoveries,msg:.message,eng:.engine.name,edge:.liveEdge.state,behind:.liveEdge.behindSeconds,pa:.peers.active,pc:.peers.connected,dl:.downloadKBps,sb:[.standbys[]|[.path,.state,.engine.name,.reason]]}]}' >>"$OUT/streams.jsonl" 2>/dev/null
    docker exec "$STACK-transcoder-1" wget -qO- -T 3 http://127.0.0.1:8081/pipelines 2>/dev/null |
      jq -c '{t:(now|floor), p:[.[]|{id,st:.state,src:(.source|split("/")[2]),pend:(.pendingSource|if . then split("/")[2] else null end),start:.startedAt,lf:.lastFrameAt,fr:.frames,fps,codec:.videoCodec,mode,layout,lch:.layoutChangedAt,edge:.liveEdge.state,behind:.liveEdge.behindSeconds,err:.error,rst:.restartedAt}]}' >>"$OUT/pipelines.jsonl" 2>/dev/null
    if [ $((i % 3)) -eq 0 ]; then
      curl -s -m 3 "$API/api/paths" | jq -c '{t:(now|floor), p:.}' >>"$OUT/paths.jsonl" 2>/dev/null
    fi
    i=$((i + 1))
    sleep 1.6
  done
}

# `docker logs -f` ends when its container stops, so it is started again, from where it ended.
follow() {
  local since=5m
  while running; do
    docker logs -f --since "$since" "$STACK-$1-1" >>"$OUT/$1.log" 2>&1 &
    # Only the follower that runs now: an old process id may belong to another process by the end.
    echo $! >"$OUT/pid.$1"
    wait $!
    rm -f "$OUT/pid.$1"
    since=$(date -u +%FT%TZ)
    sleep 2
  done
}
for service in controller transcoder netgw; do
  follow "$service" &
done
poll &

# The transcoder reads every engine over the engines' network. Its interface there is the one a
# route to an engine leaves by.
FILTER="tcp src port 6878"
# The analyser ends the capture when its time is up, but only looks at the clock when a packet
# comes, and a `timeout` around tcpdump inside the namespace does not stop it. So tcpdump is ended
# from outside at the end, which ends the analyser too: with the rights tcpdump runs with, and
# every tcpdump with this filter, so run one capture at a time.
stop=(pkill -INT -f "tcpdump -i .* -w - $FILTER")
if [ "${nsenter[0]}" = sudo ]; then stop=(sudo -n "${stop[@]}"); fi
(
  while [ "$(date +%s)" -lt $((END + 5)) ] && [ ! -e "$OUT/stop" ]; do sleep 2; done
  # A few times: a tcpdump or a log follower may just be starting.
  for _ in 1 2 3 4 5; do
    "${stop[@]}"
    cat "$OUT"/pid.* 2>/dev/null | xargs -r kill 2>/dev/null
    sleep 2
  done
) &
while running; do
  engine=$(engines | awk 'NR==1 {print $2}')
  if [ -z "$engine" ]; then
    # Without an engine there is no telling which of the transcoder's interfaces to listen on.
    sleep 5
    continue
  fi
  pid=$(docker inspect "$STACK-transcoder-1" --format '{{.State.Pid}}')
  iface=$("${nsenter[@]}" -t "$pid" -n ip -o route get "$engine" 2>>"$OUT/tcpdump.err" | grep -o 'dev [^ ]*' | cut -d' ' -f2)
  "${nsenter[@]}" -t "$pid" -n tcpdump -i "$iface" -s 0 -B 65536 -U -w - "$FILTER" 2>>"$OUT/tcpdump.err" |
    python3 "$HERE/analyse-live.py" "$OUT" $((END - $(date +%s))) 2>>"$OUT/live.err"
  echo "$(date -u +%T) the analyser ended; starting again if time is left" >>"$OUT/live.err"
  sleep 3
done
wait
date -u +%FT%TZ >"$OUT/finished"
