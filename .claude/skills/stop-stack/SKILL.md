---
name: stop-stack
description: How to stop the AceSwarm stack or remove its containers, and check that nothing is left running. Use whenever you are asked to stop, shut down or take down AceSwarm.
---

# Stop AceSwarm

Run from the repository's root. Stopping ends every stream for its viewers, so only when asked.

| Task                                                                     | Command               |
| ------------------------------------------------------------------------ | --------------------- |
| Stop and remove the containers and networks (the state in volumes stays) | `docker compose down` |
| Stop only, keeping the containers                                        | `docker compose stop` |

- Use `down` unless asked for `stop`. `docker compose up -d` starts it again with the same streams and settings, on new engines.
- Both remove the engines (the `cleanup` service does it).
- `down -v` deletes the volumes, and with them the streams, settings, WireGuard profiles and the metrics and logs history. Only on an explicit request.
- With rootless Podman on Ubuntu 26.04, `stop` or `down` can end with `rootless netns: kill network process: permission denied`. After `down`, compose then quits early and leaves the last container (stopped), the networks and, with `-v`, the volumes (`docs/configuration.md`, Podman section). Run the check, and after `down -v` check `docker volume ls` too.

Check it:

- After `stop`, every service is `exited` in `docker compose ps -a`. After `down`, it lists nothing.
- `docker ps -a --filter label=aceswarm.stack=aceswarm --filter label=aceswarm.role=engine` lists no engine (`aceswarm` is `ACESWARM_STACK_NAME`'s default).
