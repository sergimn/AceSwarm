# <img src="apps/ui/public/favicon.svg" alt="Ace Swarm logo" width="40" height="40" align="top"> Ace Swarm

[![E2E](https://github.com/sergimn/AceSwarm/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/sergimn/AceSwarm/actions/workflows/e2e.yml?query=branch%3Amain)
[![Renovate enabled](https://img.shields.io/badge/renovate-enabled-brightgreen?logo=renovate)](https://github.com/sergimn/AceSwarm/pulls?q=is%3Apr+author%3Aapp%2Frenovate)
[![Commit activity](https://img.shields.io/github/commit-activity/m/sergimn/AceSwarm)](https://github.com/sergimn/AceSwarm/graphs/commit-activity)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

Ace Swarm collects your Acestream streams in one place. You watch them in a browser that works with a TV remote. It keeps them playing and shows how healthy each one is.

![The Ace Swarm page: a grid of twelve streams with their pictures. Eleven are live, one waits for its source, and the selected one shows its freshness, peers, countries, download speed and standby.](docs/images/screenshot.webp)

_The channels in the picture are made up._

- **A grid of live previews.** Select a tile to watch the stream full screen. Point at a tile with the mouse, or move to it with the remote, to see:
  - how fresh the picture is ("Now" while new frames arrive),
  - how many peers are actually sending data (and how many the engine says are connected),
  - where the peers sending data are from, as flags.
- **Paste anything.** Content IDs, infohashes, `acestream://` links and magnet links all work. You don't have to say which kind it is: Ace Swarm works it out.
- **Add a whole list.** Turn on **Add several at once** and paste a list with one stream per line. It can be untidy, like a list copied from a page or an M3U playlist: Ace Swarm takes the ID from each line and ignores the rest. Lines without an ID don't stop the others: they stay in the box for you to correct. The streams of a list start right away, each downloading its broadcast: for a long list, turn off **Start them right away** to add them disabled, and enable the ones you want under **Streams**.
- **Names come by themselves.** A stream you add without a name takes its broadcast's own title as soon as it plays.
- **Built for remotes.** Arrow keys and Back move around the UI, so it works on Android TV and other TV browsers.
- **Open in an external player.** One button in the full screen player hands the stream to VLC or another player on the same device, with every audio track of the broadcast, and with its original video where the player can play it. See [External players](docs/external-players.md).
- **One playlist for IPTV apps.** **IPTV**, above **Settings**, gives out a playlist of every enabled stream for an IPTV app such as TiviMate or Kodi. An app that has its address follows the streams as you add and remove them. See [IPTV apps](docs/external-players.md#iptv-apps).
- **Self-healing.** Each stream runs in its own engine container. A stalled stream is recovered step by step, without touching the other streams:
  1. restart the stream,
  2. restart its engine,
  3. move it to another network path.
- **Only new video.** When a broadcast stops, its engine and its peers keep serving the minutes of it they already have. Ace Swarm follows each engine's live edge, the newest data of the broadcast it knows of, and only publishes video while that edge moves. A stream whose broadcast stopped shows "Waiting for source" instead of old video. It replaces that engine with a new one every so often and plays again once the broadcast is back.
- **Hot standby.** With more than one network path, a stream someone watches also runs on each other path. When its engine or path fails, it fails over to a standby that already has the stream, within seconds instead of the minute or so a new engine needs to find peers. See [Hot standby](docs/hot-standby.md#hot-standby).
- **Favourite path.** Name one network path as the favourite, and every stream moves to it once it plays steadily there, without losing its picture. See [Favourite path](docs/hot-standby.md#favourite-path).
- **Light when nobody watches.** Streams nobody watches share one engine per network path, with no standby, which needs much less memory and download. A stream gets an engine of its own and its standbys while someone watches it. **Hyperactive mode**, under **Settings**, gives every stream its own for a while. See [Modes](docs/modes.md).
- **WireGuard paths.** Upload a provider's `.conf` profile and streams can move to it when the direct connection struggles. Each stream can use a different path. See [WireGuard](docs/wireguard.md).
- **WireGuard only.** One switch keeps every stream off the direct connection. If no VPN is up, streams wait instead of going direct. See [WireGuard only](docs/wireguard.md#wireguard-only).
- **Updates without a gap.** Restarting or updating the controller doesn't interrupt the streams: the new one takes over the engines and video that kept running, and players play on from their buffer meanwhile.
- **History.** Optional Prometheus, Loki and Grafana keep long-term records of stream health, peers and uploads, network paths, engine memory and cache, and who watched what. A ready-made dashboard and alerts are included. See [Monitoring](docs/monitoring.md).
- Runs on x86_64 and arm64 (including the [Raspberry Pi 5](docs/configuration.md#raspberry-pi-5)), with Docker or [Podman](docs/configuration.md#podman), rootful or rootless.

## Quick start

You need Docker with the Compose plugin, or Podman 5 with Docker Compose (see [Podman](docs/configuration.md#podman)). On a Raspberry Pi 5, read [Raspberry Pi 5](docs/configuration.md#raspberry-pi-5) first: its engine needs a kernel with 4 KB memory pages.

Until the first release, and to run `main`, which is ahead of the releases: leave out the `git checkout` line below and stay on `main`. Then either build the images with `docker compose --profile build build` in place of the two `pull` commands, or set `ACESWARM_VERSION=edge` in `.env`, and the two `pull` commands take the newest build of `main`.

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

Ace Swarm has no login. Keep port 8080 on your local network and don't expose it to the internet: see the [security notes](docs/security.md).

Every release has a tag, `vX.Y.Z`, and images for x86_64 and arm64 with its version. A checkout of a release's tag runs that release's images. The parts of Ace Swarm (the controller with the UI, the transcoder, the network gateway and the engine) only work with parts of the same version, so leave `ACESWARM_VERSION` unset in `.env`. The second `pull` command pulls the engine, which the controller only pulls by itself when it has no image of that name: a locally built engine would stay otherwise.

### Updating

```sh
git fetch --tags
git checkout vX.Y.Z     # the new release
docker compose pull
docker compose --profile build pull engine
docker compose up -d
```

Read the release's notes on the Releases page first: they say what changed, and what to do when a setting changed. A `.env` made before releases existed sets `ACESWARM_VERSION=latest` and `ENGINE_IMAGE=...:latest`: remove those lines (and `ACESWARM_IMAGE_PREFIX`), or the checkout's version doesn't apply. Streams keep playing through the update: an engine that was running goes on with its image until the controller replaces it with a new engine, and the next engine has the new one. The bottom of the page shows the version it runs, and the top warns when its parts run different versions, as after an update of only some of them. When engines of the old release must not run on, the notes say so, and to run `docker compose down` first. Versions follow [semantic versioning](https://semver.org): a new major version can need you to change your settings, a minor version adds features, and a patch only fixes. [RELEASING.md](RELEASING.md) says how releases are made.

## Documentation

All settings live in `.env`, and [`.env.example`](.env.example) explains each one. The guides are in [`docs/`](docs):

| Guide                                                 | What it covers                                                                                                                                                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Configuration](docs/configuration.md)                | The most important settings, the [Raspberry Pi 5](docs/configuration.md#raspberry-pi-5), the engines' [cache on disk](docs/configuration.md#cache-on-disk) and [Podman](docs/configuration.md#podman). |
| [WireGuard](docs/wireguard.md)                        | A VPN profile as a network path, and [WireGuard only](docs/wireguard.md#wireguard-only).                                                                                                               |
| [Modes](docs/modes.md)                                | Normal, Hyperactive and Asleep, [shared engines](docs/modes.md#shared-engines), and how Ace Swarm knows [who is watching](docs/modes.md#who-is-watching).                                              |
| [External players](docs/external-players.md)          | Handing a stream to VLC or another player, and the playlist for [IPTV apps](docs/external-players.md#iptv-apps).                                                                                       |
| [Hot standby and favourite path](docs/hot-standby.md) | Failing over within seconds, and the path every stream should play on.                                                                                                                                 |
| [Monitoring](docs/monitoring.md)                      | Prometheus, Loki and the Grafana dashboards.                                                                                                                                                           |
| [Security notes](docs/security.md)                    | What the containers may do and reach, and what to keep off the internet.                                                                                                                               |
| [Architecture](docs/architecture.md)                  | How the services work, in detail.                                                                                                                                                                      |
| [Development](docs/development.md)                    | Setting up, the tests, releases and dependencies.                                                                                                                                                      |

## How it works

```mermaid
flowchart LR
  UI[Browser / TV] -->|REST, SSE, HLS| C[controller]
  C -->|socket proxy| D[(Docker / Podman API)]
  D -.creates.-> E1[engine 1] & E2[engine 2]
  C --> T[transcoder]
  T -->|reads once| E1 & E2
  E1 & E2 -->|default route| G[netgw]
  G -->|direct| I((Internet))
  G -->|WireGuard| V((VPN))
```

- **controller:** the web UI and API. It runs one supervisor per stream, which creates the stream's engine, watches its health and recovers it.
- **cleanup:** removes the engines when the whole stack goes down (`docker compose down` or `stop`). A controller restart leaves them running, so the streams play on.
- **transcoder:** reads each stream once and runs it through ffmpeg. It produces a full-quality HLS stream (copied while the video is H.264, re-encoded while it is not, and then also kept as it is for external players), a small preview (none with `LOW_CPU_PREVIEWS`) and thumbnails. When a broadcast moves its video to another PID or codec mid-stream, ffmpeg starts over on the same engine session, right at the change.
- **netgw:** the network gateway. Every engine routes through it. It owns the WireGuard tunnels, routes each engine through its path, probes the paths, and counts each engine's peers from connection tracking.
- **engine:** the Acestream engine. It starts as root only to point its default route at the gateway, then drops to an unprivileged user with no capabilities.

[docs/architecture.md](docs/architecture.md) has the details.

## Credits

- Peer locations use the free [DB-IP](https://db-ip.com) IP to Country Lite database ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
- The engine images build on [martinbjeldbak/acestream-http-proxy](https://github.com/martinbjeldbak/acestream-http-proxy) (x86_64) and [jopsis/acestream](https://hub.docker.com/r/jopsis/acestream) (arm64).

## License

Ace Swarm is free software, released under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). You can use, study, change and share it. If you run a changed version for other people over a network, the license asks you to offer them the source code of that version (section 13).
