# <img src="apps/ui/public/favicon.svg" alt="Ace Swarm logo" width="40" height="40" align="top"> Ace Swarm

[![E2E](https://github.com/sergimn/AceSwarm/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/sergimn/AceSwarm/actions/workflows/e2e.yml?query=branch%3Amain)
[![Renovate enabled](https://img.shields.io/badge/renovate-enabled-brightgreen?logo=renovate)](https://github.com/sergimn/AceSwarm/pulls?q=is%3Apr+author%3Aapp%2Frenovate)
[![Commit activity](https://img.shields.io/github/commit-activity/m/sergimn/AceSwarm)](https://github.com/sergimn/AceSwarm/graphs/commit-activity)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

Ace Swarm collects your Acestream streams in one place. You watch them in a browser that works with a TV remote. It keeps them playing and shows how healthy each one is.

![The Ace Swarm page: a grid of twelve streams. Eleven are live, one waits for its source, and the selected one shows its freshness, peers, countries, download speed and standby.](docs/images/screenshot.webp)

- **Self-healing.** A stream that stalls recovers by itself, without touching the others.
- **Hot standby.** The stream you watch also runs on your other network paths and fails over within seconds. See [Hot standby](docs/hot-standby.md).
- **VPN.** Add WireGuard profiles as extra network paths, and use only those if you want. See [WireGuard](docs/wireguard.md).
- **External players and IPTV.** Open a stream in VLC, or give an IPTV app one playlist of your streams. See [External players](docs/external-players.md).
- **Monitoring.** Optional Grafana dashboards and Prometheus alerts for stream health, peers and network paths. See [Monitoring](docs/monitoring.md).

## Quick start

You need an x86_64 or arm64 machine with Docker and its Compose plugin, or with Podman 5 and Docker Compose. With [Podman](docs/configuration.md#podman) or on a [Raspberry Pi 5](docs/configuration.md#raspberry-pi-5), read the notes in the configuration guide first.

```sh
git clone https://github.com/sergimn/AceSwarm.git
cd AceSwarm
git checkout vX.Y.Z     # the latest release, from the Releases page
cp .env.example .env    # then review it
docker compose pull
docker compose --profile build pull engine
docker compose up -d
```

Open `http://<host>:8080`. Choose **Add**, paste an Acestream ID and give the engine 10–30 seconds to find peers.

**Ace Swarm has no login.** Keep port 8080 on your local network and don't expose it to the internet: see the [security notes](docs/security.md).

### Updating

Read the release's notes on the [Releases page](https://github.com/sergimn/AceSwarm/releases) first: they say what changed and what you need to do. Streams stop for a short time during the update and start again by themselves.

```sh
git fetch --tags
git checkout vX.Y.Z     # the new release
docker compose pull
docker compose --profile build pull engine
docker compose up -d
```

## Documentation

All settings live in `.env`, and [`.env.example`](.env.example) explains each one.

| Guide                                                 | What it covers                                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [Configuration](docs/configuration.md)                | The most important settings, versions and builds, Raspberry Pi 5, cache on disk and Podman. |
| [WireGuard](docs/wireguard.md)                        | A VPN profile as a network path, and streams on WireGuard only.                             |
| [Modes](docs/modes.md)                                | Normal, Hyperactive and Asleep, shared engines, and who is watching.                        |
| [External players](docs/external-players.md)          | VLC and other players, and the playlist for IPTV apps.                                      |
| [Hot standby and favourite path](docs/hot-standby.md) | Failing over within seconds, and the path every stream should play on.                      |
| [Monitoring](docs/monitoring.md)                      | Prometheus, Loki and the Grafana dashboards.                                                |
| [Security notes](docs/security.md)                    | What the containers may do and reach, and what to keep off the internet.                    |
| [Architecture](docs/architecture.md)                  | How Ace Swarm works, with a diagram of its services.                                        |
| [Development](docs/development.md)                    | Setting up, the tests, releases and dependencies.                                           |

## Credits

- Peer locations use the free [DB-IP](https://db-ip.com) IP to Country Lite database ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
- The engine images build on [martinbjeldbak/acestream-http-proxy](https://github.com/martinbjeldbak/acestream-http-proxy) (x86_64) and [jopsis/acestream](https://hub.docker.com/r/jopsis/acestream) (arm64).

## License

Ace Swarm is free software, released under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). You can use, study, change and share it. If you run a changed version for other people over a network, the license asks you to offer them the source code of that version (section 13).
