# WireGuard

A WireGuard profile gives the streams another network path next to the direct connection: a stream can move to it when its own path struggles, and each stream can use a different path.

Open **Network** and upload a WireGuard `.conf` file, or paste its contents.

- The gateway brings the tunnel up itself.
- Only the interface and peer keys are used. Hooks such as `PostUp` are rejected, because they would run commands.
- Profiles are stored in a volume that only Ace Swarm can read.

The gateway pings through every path and scores it. With `PATH_STRATEGY=sticky-best`, the default, a stream stays on its path until recovery needs to move it. It then moves to the best path, starting a new engine before stopping the old one so the picture isn't interrupted.

The gateway fails closed: an engine without an assigned path can't reach the internet at all, so a stream on a VPN never leaks out the direct connection. Engines also can't reach the host, its published ports, the LAN or a VPN's private addresses, so keep `ENGINE_DNS` on public resolvers: with a LAN resolver or a VPN's private one, engines can't resolve anything and no stream starts.

## WireGuard only

Turn on **WireGuard only** under **Network** to stop using the direct connection altogether.

- It needs at least one profile. The switch stays greyed out until you add one, and the last profile can't be removed while it is on.
- Streams on the direct path move to a WireGuard path right away. New streams only start on WireGuard.
- If every WireGuard path is down, new streams wait and say so, and streams already on WireGuard keep recovering there. None fall back to the direct connection.
- The gateway enforces it too: it refuses to route any engine through the direct connection.
- While it is on, the top bar counts only the WireGuard paths, since streams may not use the direct one, and **Network** shows the direct path as Off.
- Engines on a WireGuard path send all their internet traffic through the tunnel, DNS lookups included.
- Turning it off allows the direct connection again. Streams stay on their current path until they have a reason to move.
