---
name: run-stack
description: How to start, stop, restart or update the AceSwarm stack on a machine that runs it, and how to check it came up. Use whenever you are asked to start, stop, restart, rebuild or update AceSwarm, or to check whether it is running.
---

# Start and stop AceSwarm

Run everything from the repository's root, where `compose.yaml` and `.env` are. `.env` sets `COMPOSE_PROFILES`, so plain commands include the monitoring services. Never print `.env`: it can hold secrets.

## Commands

| Task                                                                    | Command                                                        |
| ----------------------------------------------------------------------- | -------------------------------------------------------------- |
| Start, or apply a changed `.env` or `compose.yaml`                      | `docker compose up -d`                                         |
| Stop, keeping containers, networks and volumes                          | `docker compose stop`                                          |
| Start again after `stop`                                                | `docker compose start`                                         |
| Remove the containers (state in volumes stays)                          | `docker compose down`                                          |
| Rebuild the images from this checkout, then apply                       | `docker compose --profile build build && docker compose up -d` |
| Restart one service (engines keep playing through a controller restart) | `docker compose restart controller`                            |

- **Stop or start the whole stack** only when asked: it ends every stream for its viewers. `stop` and `down` also remove the engines (the `cleanup` service does it).
- **Prefer `stop` to `down`**, unless told otherwise.
- `down -v` deletes the volumes, and with them the streams, settings, WireGuard profiles and the metrics and logs history. Only on an explicit request.

## Check it

```sh
docker compose ps -a --format '{{.Name}} {{.State}} {{.Health}}'
curl -s localhost:8080/api/streams | jq -r '.[] | "\(.id) \(.state)"'
```

- **After a start:** `controller`, `transcoder` and `netgw` are `healthy` within about a minute, and streams go from `starting` to `playing` within 90 s each.
- **After a stop:** every service is `exited`, and `docker ps --filter label=aceswarm.role=engine` lists nothing.

## Known noise

- **AppArmor on Ubuntu 26.04 with rootless Podman:** `stop` or `down` can end with `rootless netns: kill network process: permission denied` (see the README's Podman section). Check with `docker compose ps -a` that every service is `exited`; the next `up` or `start` works anyway.
