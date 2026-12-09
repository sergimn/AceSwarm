---
name: start-stack
description: How to start, restart, rebuild or update the AceSwarm stack, and check that it came up. Use whenever you are asked to start, restart, rebuild or update AceSwarm, or whether it is running.
---

# Start AceSwarm

Run from the repository's root. `.env` sets `COMPOSE_PROFILES`, so plain commands include the monitoring services. Never print `.env`: it can hold secrets.

| Task                                                                                                                              | Command                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Start, or apply a changed `.env` or `compose.yaml`                                                                                | `docker compose up -d`                                                                      |
| Start again after `docker compose stop`                                                                                           | `docker compose start`                                                                      |
| Rebuild the images from this checkout, then apply                                                                                 | `docker compose --profile build build && docker compose up -d`                              |
| Update to a release (read its notes first, on the Releases page)                                                                  | `git fetch --tags && git checkout vX.Y.Z`, then the row below                               |
| Pull this checkout's images again (`ACESWARM_VERSION=edge` moves; on `main` before the first release, only with `edge`, or build) | `docker compose pull && docker compose --profile build pull engine && docker compose up -d` |
| Restart one service (engines keep playing through a controller restart)                                                           | `docker compose restart controller`                                                         |

Check it:

```sh
docker compose ps -a --format '{{.Name}} {{.State}} {{.Health}}'
curl -s localhost:8080/api/streams | jq -r '.[] | "\(.id) \(.state) \(.message // "")"'
```

The port is `ACESWARM_HTTP_PORT` (8080 by default). `controller`, `transcoder` and `netgw` are `healthy` within about a minute. `stopped` means disabled, or, for every enabled stream at once, that Ace Swarm is asleep: `curl -s localhost:8080/api/snapshot | jq .mode.mode` says `asleep`. It fell asleep because nobody watched for `NORMAL_TIMEOUT` minutes, stays asleep across restarts, and wakes up with the page's **Wake up**, `curl -s -X POST localhost:8080/api/wake`, or a player asking for a stream. An enabled stream not `playing` 90 s (`STARTUP_GRACE_SECONDS`) after it started is stalled, waiting or being recovered, and its message says why: see the `stream-cut-analysis` skill.
