# Network gateway

The gateway (`netgw`) is the only way out for engines. Engines run third-party P2P software, so nothing trusts them. It carries each engine's traffic through the engine's [path](paths.md), probes the paths and counts the engines' peers.

## Isolation

- **Engines can't bypass it.** They live on a network of their own. The engine entrypoint replaces the default route with the gateway's address, removes any IPv6 default route and then drops every capability, so an engine can't change its routing.
- **Engines can't reach the APIs.** The gateway, controller and transcoder answer 403 to requests from engine addresses, and the gateway's firewall drops new connections from engines to itself. The controller calls the gateway and the transcoder by names that exist only on the backend network.
- **Engines can't reach private addresses.** The gateway drops engine connections to private, link-local and local addresses on every path, so they can't reach the LAN or the host's published ports. There is no exception, so `ENGINE_DNS` has to name public resolvers.
- **It fails closed.** Its first command, before Node.js starts, sets the `FORWARD` policy to `DROP`. Each engine then gets one accept rule, for the interface of its own path. An engine without a path can't reach anything.

## The engines network and the container runtime

The engines network has to suit the runtime. Docker drops traffic that leaves an internal network's subnet, so there it has to be a normal one. Podman masquerades traffic that leaves a normal network's subnet, so the gateway would see the bridge's address instead of the engine's and drop everything: there it has to be internal. Compose can't tell the two apart, so `ACESWARM_ENGINES_INTERNAL` says which (false by default).

The controller asks the container runtime what it is, and warns in its log, in the UI and in the metrics when the setting doesn't suit it. A new value needs `docker compose down` first, because compose can't replace a network while engines are on it.

## Routing

- There is one WireGuard interface per profile. It uses the kernel module, or `wireguard-go` where the kernel has none. Profiles are applied with `wg setconf` and `ip`. `wg-quick` and its hooks are never used.
- Each tunnel has a routing table of its own with an `unreachable` fallback, and an engine on a tunnel gets an `ip rule` for its address. Moving an engine flushes its tracked connections, so that they reconnect through the new path.
- Traffic is masqueraded for the direct interface and each tunnel. A connection that opens while its interface has no such rule is never translated and would leave with the engine's own address. So an engine is only let out through an interface that is translated already, and a rule goes only after the engines of its path are cut off.
- The controller sends the complete list of engine paths every few seconds (`PUT /assignments`), which restores them after a gateway restart. A starting engine gets its path as soon as its container has an address: its API only answers after its first DNS lookups, which it can't make without a path.
- While the gateway doesn't answer, the paths are unknown and not down: running streams are left alone, and one that needs a path waits.

## Probes

Every path is pinged (`PROBE_TARGETS`), and its loss and latency become a score from 0 to 1. A tunnel without a WireGuard handshake in the last three minutes counts as down. A tunnel's ping is bound to its interface, and nothing about a tunnel is keyed by its address, because profiles may share one: every ProtonVPN profile is `10.2.0.2/32`.

## Peers

The engine API doesn't list peers, so the gateway reads the kernel's connection tracking table.

- A peer is **connected** once it answered. It is **sending** when it sent the engine at least one 16 KiB block since the last sample on top of 1/8 of what the engine sent it, and **uploading** the other way round. That leaves out handshakes, trackers and DHT nodes, and the acknowledgements that every fast transfer sends back.
- Peers on the engines' own network, such as a hot standby that feeds the stream's engine, never pass the gateway, so they only show in the engine's own count.
- Ports 53, 80 and 443 are ignored.
- Countries come from the DB-IP Lite database, which the gateway downloads monthly. The UI and its API get countries, never addresses.
