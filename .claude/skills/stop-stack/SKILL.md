---
name: stop-stack
description: How to stop the AceSwarm stack or remove its containers, and check that nothing is left running. Use whenever you are asked to stop, shut down or take down AceSwarm.
---

# Stop AceSwarm

Run from the repository's root. Stopping ends every stream for its viewers, so only when asked.

| Task                                               | Command               |
| -------------------------------------------------- | --------------------- |
| Stop, keeping containers, networks and volumes     | `docker compose stop` |
| Remove the containers (the state in volumes stays) | `docker compose down` |

- Prefer `stop`, unless told otherwise. `docker compose start` brings it back as it was.
- Both remove the engines (the `cleanup` service does it).
- `down -v` deletes the volumes, and with them the streams, settings, WireGuard profiles and the metrics and logs history. Only on an explicit request.
- With rootless Podman on Ubuntu 26.04, `stop` or `down` can end with `rootless netns: kill network process: permission denied` (see the README's Podman section). That is no failure if the check below passes.

Check it: every service is `exited` in `docker compose ps -a`, and `docker ps --filter label=aceswarm.role=engine` lists nothing.
