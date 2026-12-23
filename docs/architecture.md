# Architecture

AceSwarm is a small set of Node.js services written in TypeScript and run by Node's built-in type stripping, so there is no build step. Only the UI is bundled (with Vite). Acestream engines are created on demand, each in a container of its own, and all their traffic goes through a gateway that sends it out directly or through a WireGuard tunnel.

```mermaid
flowchart TB
  subgraph frontend
    UI[Browser / TV]
  end
  subgraph core[compose stack]
    C[controller :8080]
    T[transcoder :8081]
    G[netgw :8082]
    P[docker-proxy]
    K[cleanup]
  end
  subgraph engines[engines network 172.31.250.0/24]
    E1[engine stream A]
    E2[engine stream B]
  end
  UI -- REST, server-sent events, HLS --> C
  C -- HLS proxy --> T
  C -- create / restart engines --> P --> API[(Docker or Podman API)]
  K -- remove engines when the stack goes down --> P
  C -- getstream, stats --> E1 & E2
  T -- one reader per stream --> E1 & E2
  E1 & E2 -- default route --> G
  G -- direct --> NET((internet))
  G -- WireGuard --> VPN((VPN providers))
  C -- paths, assignments, peers --> G
```

## Services

| Service      | Privileges                                          | Role                                                                                                |
| ------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| controller   | non-root, read-only, no capabilities                | UI, REST API, one supervisor per stream, persistence in `/data`                                     |
| transcoder   | non-root, read-only, no capabilities                | one ffmpeg per stream: full HLS, previews and thumbnails; it also reads each hot standby            |
| netgw        | root with `NET_ADMIN`, `NET_RAW`, `DAC_READ_SEARCH` | WireGuard, policy routing, firewall, path probes, peer stats                                        |
| cleanup      | non-root, read-only, no capabilities                | removes the engines when the stack goes down                                                        |
| docker-proxy | socket proxy, no other access                       | lets the controller and the cleanup service reach only the container and image API, and the version |
| engine       | starts as root, then uid 1000 with no capabilities  | the Acestream engine                                                                                |

Monitoring (Prometheus, Loki, Alloy and Grafana) is optional: see [Monitoring](monitoring.md).

## How a stream plays

1. The controller creates or takes over an engine, tells the gateway which network path it uses, and opens a session on it.
2. The transcoder reads the session and has ffmpeg make HLS of it, which the controller passes on to the page and to other players.
3. Every couple of seconds the controller checks that new video still comes. When it doesn't, the stream moves to a hot standby, or climbs a ladder of recovery steps.

## In detail

These pages have the decisions behind the code: why it works the way it does, what was measured, and which limits stay. What the code does step by step is in the code and its comments.

| Page                                                 | What it covers                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Streams](architecture/streams.md)                   | The stream list and IDs, supervisors, controller restarts, recovery, broadcasts that stop |
| [Network paths](architecture/paths.md)               | Path selection, moves, paths that can't start streams, WireGuard only, the favourite path |
| [Engines](architecture/engines.md)                   | Modes, viewers, shared engines, the engine image, memory and the cache on disk            |
| [Hot standby](architecture/standby.md)               | Keeping standbys hot, failing over, racing a start                                        |
| [Network gateway](architecture/gateway.md)           | Isolation, routing, probes, peer counts, Docker and Podman                                |
| [Transcoder](architecture/transcoder.md)             | HLS, layout changes, copying and re-encoding, previews, ffmpeg's traps                    |
| [External players](architecture/external-players.md) | The waiting picture, audio tracks and original video, the IPTV playlist                   |
| [Metrics and logs](architecture/monitoring.md)       | What the numbers mean and leave out                                                       |

## Tests

| Kind         | Where                            | What                                                                                                                                                                   |
| ------------ | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit         | `apps/*/test`, `packages/*/test` | Vitest: parsing, health, recovery, path selection, routing, playlists, UI helpers                                                                                      |
| End to end   | `e2e/`                           | Playwright on seven CI runners: real engines, real dummy broadcasts and a real WireGuard server, no mocks                                                              |
| Real streams | by hand                          | the full stack with real engines and real streams, on Docker and Podman                                                                                                |
| Real ffmpeg  | `apps/transcoder/test`           | the image's ffmpeg on streams with gaps, on the slate and on broadcasts with several audio tracks or HEVC video, in a CI job of its own (skipped without `FFMPEG_BIN`) |

The end-to-end tests make failures for real instead of faking them: firewall rules on the runners cut engines off from the broadcast, the WireGuard server or Acestream's lookup servers. [e2e/README.md](../e2e/README.md) describes the suite with diagrams.
