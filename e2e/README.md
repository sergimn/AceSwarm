# End-to-end tests

The end-to-end tests drive the real AceSwarm services through the UI and the REST API with Playwright. Nothing is mocked: real Acestream engines play real broadcasts from another machine, directly or through a real WireGuard server on a third one. A few browser tests change what the page gets from the stack, to show it a failed request or a setting the stack runs without.

The workflow "E2E" (`e2e.yml`) runs them on 7 GitHub-hosted runners, for every pull request and push to `main`, or with "Run workflow".

- **Docker and rootless Podman.** Each of the two runs the whole suite, cut in two halves of about the same length (`e2e/parts.ts`) on a runner each: `stack-docker-1`, `stack-docker-2`, `stack-podman-1` and `stack-podman-2`. A fifth stack runner, `stack-arm64`, runs the arm64 engine on Docker with a few specs only (see [Tests](#tests)).
- **No single-machine run.** The broadcasts and the WireGuard server need hosts of their own, so the suite runs on the CI runners only. To try a branch, push it and start the workflow with "Run workflow".
- **It needs Acestream's lookup service.** Engines find every content through it, so an Acestream outage fails the whole run.

## Architecture

Each runner plays one part. They reach each other over a private network, the **mesh**, on TEST-NET-1 addresses (`192.0.2.0/24`). Nothing on the runners uses that range, and the gateway counts it as internet peers.

```mermaid
flowchart TB
  subgraph stack["a stack runner: docker-1 192.0.2.3, podman-1 .4, arm64 .5, docker-2 .6, podman-2 .7"]
    PW[Playwright] -- UI, REST --> C[controller]
    C --> T[transcoder]
    C -- paths --> G[netgw]
    C -- "create, via docker-proxy" --> E["real engines<br/>(engine/Dockerfile)"]
    E -- default route --> G
    FW["firewall for container traffic<br/>(DOCKER-USER, or FORWARD in Podman's netns)"]
  end
  subgraph wg["runner: wg 192.0.2.1"]
    V["WireGuard server<br/>(e2e/wg-server) UDP 51820"]
  end
  subgraph source["runner: source 192.0.2.2"]
    F["14 ffmpeg test patterns<br/>HTTP MPEG-TS :18001-18014"] --> S["14 Acestream broadcast sources<br/>(--stream-source) P2P :7764-7777"]
    S -- announce --> K["tracker :7700<br/>(e2e/tracker.ts)"]
  end
  G -- "direct path" --> FW
  FW -- "mesh" --> S
  G -- "WireGuard tunnel, inside the mesh" --> FW
  FW -- "mesh" --> V
  V -- "NAT, over the mesh" --> S
  E -. announce .-> K
```

- **The broadcasts are real.** Players find a broadcast by its infohash or its content ID, through Acestream's own lookup service, which returns the transport file with our tracker in it.
- **Each stack runner has broadcasts of its own** (`E2E_BROADCASTS`): three, or two for the arm64 one. All VPN traffic leaves from `192.0.2.1`, so with a broadcast in common, one runner's announce would pass for the other's, and their engines would find each other in the swarm.
- **The VPN is real.** The WireGuard server writes one client profile per stack runner, since two clients can't share a key, and the tests upload it through the UI as a user would.
- **The tracker tells the paths apart.** An engine announces from its stack runner's address on the direct path, and from `192.0.2.1` (after NAT) on the VPN path. `GET /stats` on the tracker lists the announces.
- **Fixed countries.** `GEOIP_STATIC` places the broadcast runner in Spain (`ES`) and the WireGuard runner in Sweden (`SE`).

| Address                          | Port              | What                                        |
| -------------------------------- | ----------------- | ------------------------------------------- |
| every runner                     | UDP 51000         | the mesh (VXLAN `e2e-mesh`, in the tailnet) |
| every runner                     | TCP 18999         | files shared on the mesh (`mesh.sh share`)  |
| `192.0.2.1`                      | UDP 51820         | WireGuard server under test                 |
| `192.0.2.2`                      | TCP+UDP 7764-7777 | broadcast sources (P2P)                     |
| `192.0.2.2`                      | TCP 7700          | tracker (`/announce`, `/stats`, `/inputs`)  |
| `127.0.0.1` on the source runner | TCP 18001-18014   | ffmpeg's HTTP MPEG-TS inputs                |
| `127.0.0.1` on a stack runner    | TCP 18080         | AceSwarm UI and API                         |

### Real failures instead of mocks

The tests add `DROP` rules to the stack runner's `DOCKER-USER` chain (on Podman: the `FORWARD` chain of Podman's network namespace), which only sees traffic forwarded for containers. The tests' own requests to the other runners keep working, and so do the other stack runners.

| Condition                           | How the tests make it                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| a swarm that dries up               | `setDirectPathBlocked(true)` while there is no WireGuard profile, so no path can help       |
| an ISP that blocks Acestream peers  | `setDirectPathBlocked(true)` with a WireGuard path up                                       |
| one swarm that dries up             | `setBroadcastBlocked(broadcast, true)`: only that broadcast's P2P port                      |
| a broadcast that stops              | `setBroadcastInput(broadcast, false)`: the tracker stops that broadcast's ffmpeg input      |
| a VPN provider that went away       | `setVpnServerUnreachable(true)`: the tunnel stops carrying anything and its path goes down  |
| an engine that crashes              | `docker restart` of one engine container                                                    |
| an engine that hangs                | `docker pause` of one engine container                                                      |
| a connection that blocks the lookup | `setDirectLookupBlocked(true)`: TCP from the gateway's direct path to anything off the mesh |

- **The direct-path block** only drops traffic to the broadcast runner. The path keeps answering the gateway's probes, which go to the WireGuard server's runner, and keeps its better score. That is what a connection that blocks Acestream peers looks like, and a stream still has to leave it.
- **The lookup block** is the other way round: the direct path keeps its peers and loses the lookup. The lookup service is the only TCP service an engine needs outside the mesh, so one rule takes it away without naming its servers. An engine that has a content plays on. One that needs to load a content answers "failed to load content" after about 45 s. The rule drops every TCP connection out of the mesh, so it is harder on the engine than a block of the lookup servers alone: the engine also says that it isn't connected to the Internet, and the x86 one takes about 33 s to open any session.
- **A stopped broadcast** can't be made with a firewall rule. Its source engine keeps running with the window it has, so an engine keeps its connection and its peers, and each new session gets that old window: data comes, but the live edge stops.
- **With a standby running, cutting the direct path off doesn't stall a stream**: its engine gets the broadcast from the standby, over the engines' network. So the hot standby specs use engines that hang.

## Why a mesh, and how it forms

GitHub-hosted runners can't accept connections from the internet. Each one sits behind Azure's NAT, which only lets a packet in from an address and port the runner has already sent to, and many of these NATs pick a new public port for each destination. The runners have no IPv6 either. [Tailscale](https://tailscale.com) connects them: each runner joins a private Tailscale network (a **tailnet**), directly where the NATs allow it and through Tailscale's relays where they don't.

- **Signing in needs no stored key.** GitHub gives each job a signed identity token (`id-token: write`), which says that it is a run of this repository. The tailnet trusts those tokens (Tailscale's [workload identity federation](https://tailscale.com/docs/features/workload-identity-federation)) and lets their holder add devices tagged `tag:ci`, and list, change and remove any device (the credential's scopes `auth_keys` and `devices:core`). Any workflow of this repository could do that, so the tailnet should hold nothing but these runners. The secrets `TS_OAUTH_CLIENT_ID` and `TS_AUDIENCE` only say which tailnet to ask.
- **No run for a pull request from a fork.** GitHub gives it neither the token nor the secrets, so it fails at "Join the tailnet". Push the branch to this repository to test it.
- **Each run adds its runners to the tailnet and removes them again.** Each joins under the name of its run, attempt and role, so a re-run never picks up the runners of an earlier attempt. The job's last step removes it (`mesh.sh leave`), and also any runner more than two hours old that crashed and stayed behind. They are regular devices, not ephemeral ones: a plan has a number of minutes a month for those (1,000 on the free one in December 2026, and a run takes about 170).
- **The mesh is a VXLAN on top**, with fixed addresses. Tailscale's own are in `100.64.0.0/10`, which AceSwarm's gateway takes for a private range: engines can't reach those. The VXLAN doesn't learn who is there from the packets it gets, so two runners reach each other only once `mesh.sh join` has added each on the other.
- **Room for the VPN under test.** The WireGuard profiles that AceSwarm accepts have an MTU of 1280 or more. With WireGuard's 60 bytes that makes 1340, so the mesh has 1370 and Tailscale's interface 1420.
- **Nothing in the logs names the tailnet**, since the logs of a public repository are public. `mesh.sh` prints roles, mesh addresses and whether a peer is reached directly or relayed.
- **The probes go to the WireGuard runner.** Azure drops ICMP to and from outside addresses, so with the default `PROBE_TARGETS` every path would stay down. `e2e/compose.e2e.yaml` points them at `192.0.2.1`, which answers both over the mesh and through the tunnel.

## Workflow

The jobs start together. The WireGuard server and the broadcasts start on their own runners while the stack runners build the images. The diagram shows one stack job; the other four do the same with their own profile, broadcasts and half of the suite.

```mermaid
flowchart TB
  subgraph wgjob["job: wg"]
    direction TB
    a1[mesh.sh prepare wg] --> a3[mesh.sh join] --> a4["vpn.sh build + start<br/>share client-ROLE.conf"] --> a5["wait for 'done'<br/>from all stacks"] --> a6["logs, mesh.sh leave"]
  end
  subgraph sourcejob["job: source"]
    direction TB
    b1[mesh.sh prepare source] --> b3[mesh.sh join] --> b4["broadcast.sh start + wait<br/>share broadcasts.json"] --> b5["wait for 'done'<br/>from all stacks"] --> b6["logs, mesh.sh leave"]
  end
  subgraph stackjob["job: a stack runner"]
    direction TB
    c1[mesh.sh prepare ROLE] --> c3[mesh.sh join] --> c4["npm ci, Playwright,<br/>stack.sh build + up"] --> c5["wait for client-ROLE.conf<br/>and broadcasts.json"] --> c6["npm run e2e<br/>(its half)"] --> c7["share 'done', wait until<br/>both runners fetched it"] --> c8["logs, artifacts on failure,<br/>stack.sh down + leftovers,<br/>mesh.sh leave"]
  end
  a4 -. "client-ROLE.conf over the mesh" .-> c5
  b4 -. "broadcasts.json over the mesh" .-> c5
  c7 -. "done" .-> a5 & b5
```

- **Re-runs.** Use "Re-run all jobs". Re-running a single job can't work, because it would wait for runners that are gone.
- **A runner that can't join the mesh cancels the run**, because a run with a stack missing can't validate a change. All seven jobs then usually show as cancelled. Look for the ones with a failed step (a red ✗ on "Reach the other runners" or earlier), and start with the one that failed first. Failures after the mesh is up cancel nothing, so one stack's failing tests never stop the others.
- **A stack runner that is late.** GitHub starts the seven jobs as runners are free. The WireGuard and broadcast jobs wait ten minutes for a stack runner to show up, then go on without it. One that starts later fails its own join ("no connectivity") and cancels the run: re-run all jobs.
- **Finishing.** Each stack job shares `done` even when it fails, and the WireGuard and broadcast jobs wait for it from every stack runner that joined. They stop waiting for one that hasn't answered pings for about five minutes.
- **Time limits.** Every step has a limit of a few times its usual length, so one that hangs fails within minutes instead of at the job's limit (75 minutes for a stack job, 85 for the two that serve them). In CI Playwright stops a half at 60 minutes, before the step's 65-minute limit, so that the report still gets uploaded.
- **Keep the halves short and level.** Each takes 23 to 25 minutes. When one runs more than about 5 minutes longer than the other, move a spec file over (`e2e/parts.ts` has the minutes it was last balanced on). When the longest reaches about 50 minutes, split the suite over another runner rather than raise the limits.

## The broadcasts

`e2e/broadcast.sh start HOST 14` starts the broadcasts, each with its own colours and tone, and `broadcast.sh wait` prints `broadcasts.json`: a name, a title, an infohash and a content ID for each.

```mermaid
flowchart LR
  FF["ffmpeg (static build), one per broadcast<br/>testsrc2 960x540 25 fps, own hue and tone<br/>H.264 + AAC, about 1.3 Mbit/s"] -- "HTTP MPEG-TS<br/>127.0.0.1:1800N" --> SRC["acestreamengine --stream-source<br/>--skip-internal-tracker<br/>--tracker http://192.0.2.2:7700/announce<br/>--port 776(3+N)"]
  SRC -- "writes" --> ACE["N/publish/bcN.acelive +<br/>N/cache/live.INFOHASH.0"]
  ACE -- "--get-file-info-with-id" --> CID[content ID]
  SRC -- announce --> TR[tracker]
  ACE & CID -- "broadcasts.json on the mesh" --> TESTS[stack runner]
```

Some quirks of the 3.2.11 Linux engine shape it:

- **Its built-in tracker refuses every announce** ("Requested download is not authorized for use with this tracker"), so the sources and the players use `e2e/tracker.ts`, a minimal BitTorrent HTTP tracker.
- **Its RSA key generation crashes with pycryptodome 4**, which the image ships: it relies on negative intermediate values. `PYCRYPTODOME_INTEGER=native` switches to pure Python integers, which allow them.
- **It only reads HTTP sources.** ffmpeg's HTTP server serves one client and exits, so Docker restarts it for each reconnect.

`e2e/broadcast.sh input N LAYOUT` starts a broadcast's ffmpeg again with another layout: `default` (H.264 video on PID 256, audio on 257), `moved` (the same on PIDs 211 and 221) or `hevc` (HEVC video on PID 211). The source engine reads on, so players get a stream that changes its layout in the middle. Every ffmpeg writes its program tables with version 0, so the version never tells of the change.

## Tests

The specs share one stack, so they run one after the other, in file order. Each test's title and comments say what it checks. This is what each spec is about:

| Spec                         | What                                                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `controller-restart.spec.ts` | the controller restarts and the video plays on, on every kind of engine; the engines go when the whole stack goes down |
| `disk-cache.spec.ts`         | engines with their cache on disk (`ENGINE_CACHE_DIR`), and the folders of engines that are gone                        |
| `engine-logs.spec.ts`        | the engines' log level, and the level on every line                                                                    |
| `isolation.spec.ts`          | what engines can't reach, and the check of the engines network setting                                                 |
| `layout.spec.ts`             | a broadcast that moves to other PIDs, then to HEVC and back                                                            |
| `modes.spec.ts`              | Normal, Hyperactive and Asleep, shared engines and viewers                                                             |
| `navigation.spec.ts`         | the page: TV remote, touch and mouse, the player, external players, the IPTV playlist, the settings                    |
| `path-start.spec.ts`         | a path whose lookup is blocked: it plays on, and can't start streams                                                   |
| `paths.spec.ts`              | WireGuard profiles, moving to the VPN, failing closed after a gateway restart, sticky paths                            |
| `recovery.spec.ts`           | stalls where no path can help, an engine that crashes, a broadcast that stops and comes back                           |
| `standby.spec.ts`            | failing over to a hot standby, and moving to the favourite path                                                        |
| `streams.spec.ts`            | adding, naming, disabling and removing streams, content IDs and infohashes, live stats and metrics                     |
| `wireguard-only.spec.ts`     | no stream on the direct path, whatever happens to the VPN                                                              |
| `arm64-disk-cache.spec.ts`   | on the arm64 runner only: the arm64 engine's cache on disk stays under its cap, and the shim's name lookups work       |

- **The halves.** A stack runner runs the half in its `E2E_PART` (1 or 2); without it, every spec runs. A spec that is in no half, or in two, fails a unit test, and so does a workflow in which a runtime misses a half.
- **The arm64 runner** runs the cases of `standby.spec.ts` tagged `@arm64`, then `arm64-disk-cache.spec.ts` and `engine-logs.spec.ts`.
- **Each spec starts from an empty stack** (`resetStack`): no streams, no WireGuard profile, no favourite path, and Hyperactive mode, so that each stream has an engine of its own. It returns only once the controller has removed every engine.
- **The modes don't change by themselves.** `compose.e2e.yaml` sets `HYPERACTIVE_TIMEOUT` and `NORMAL_TIMEOUT` to 0. A spec that needs another setting of the stack restarts the controller with it (`e2e/stack.sh up`), and restores it before it ends.
- **Open the page with `openApp`** (`helpers.ts`), never `page.goto("/")`. On Docker, starting or removing a container changes the host's network interfaces, and Chromium then aborts the requests in flight (`net::ERR_NETWORK_CHANGED`). A stylesheet lost that way is not asked for again. `openApp` loads the page again when that happened, up to 3 tries in all, and says so in the report.

What isn't obvious from the specs:

- **The video part of the controller restarts needs Google Chrome**, since Chromium builds can't decode H.264. On CI, a browser that can't play it fails the spec, so the check can't go missing unnoticed.
- **`docker compose restart` isn't used for the cleanup service**: on Podman it gives the container no time to stop, so the service never gets to decide. At the end of every run, `stack.sh leftovers` fails the job if `docker compose down` left an engine.
- **Streams are added as `infohash=<40 hex>`** where the test is about something else, which needs no lookup.
- **`path-start.spec.ts` shortens the canary's times**: it checks 15 s after a path became suspect (60 s by default), and waits at most 60 s between two checks (600 s by default).
- **`standby.spec.ts` prints what each move cost.** `[standby takeover]` has the transcoder's own figures: `gapMs`, how long no reader got anything of the session, and `streamJumpMs`, how much of the broadcast reached no reader, or below zero how much came twice. Up to some 0.7 s below zero is normal: both readers get the same pieces, so the new one may begin with a piece the other has. `[second reader]` is what the engine answered to one more reader of the session.

## Debugging a failed run

- **Each job's "Logs" step prints its side:** the mesh (`mesh.sh status`), the WireGuard server, or the broadcasts (tracker, ffmpeg and engine logs).
- **Each stack job also uploads** `e2e-results-<role>-<attempt>` on failure: the Playwright report, traces, videos and `e2e-stack.log` (every service and engine). When the arm64 runner's hot standby step failed, what it left is in `playwright-report-standby/`, `test-results-standby/` and `e2e-stack-standby.log`.
- **"no Tailscale identity" in `mesh.sh prepare`** means that the job got no secrets or no identity token: a pull request from a fork, or a repository without the two secrets.
- **"login failed" in `mesh.sh prepare`** comes with what Tailscale answered. "Unauthorized" means that the tailnet didn't accept the job's identity: its page of the credential, under Trust credentials in Tailscale's admin console, says why.
- **"the … runner never showed up" or "no connectivity to …" in `mesh.sh join`** means that the other runner didn't join the tailnet within ten minutes, or joined and didn't answer. Read that runner's job first. If it joined, check that the tailnet's access rules let `tag:ci` reach `tag:ci`.
- **The warning "Still in the tailnet"** means that `mesh.sh leave` couldn't remove its runner: Tailscale's API didn't answer, or the credential lacks the `devices:core` scope. A later run removes the runner. If every run says so, the devices pile up until the plan's limit.
- **"relayed" next to a peer** is no failure: the NATs didn't let the two runners connect directly. A relay carries about 20 Mbit/s to a runner, and less when several pull at once (measured in December 2026; a broadcast is about 1.3 Mbit/s), so bear it in mind when only one runner's streams stall.
- **"the page was loaded again"** is no failure either (see `openApp` above). "the page did not load whole in 3 tries" is: the same was wrong on every try, so look at what it lists.
- **Tests time out waiting for playback** while the mesh is fine: check the tracker log in the source job. Each engine should announce and get its source as a peer.

## Files

| File                                     | Role                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `.github/workflows/e2e.yml`              | the jobs                                                                                               |
| `e2e/mesh.sh`                            | the tailnet, the mesh on top of it, file sharing                                                       |
| `e2e/tailscale/`                         | where the runners take Tailscale from, pinned                                                          |
| `e2e/vpn.sh`, `e2e/wg-server/`           | the WireGuard server under test                                                                        |
| `e2e/broadcast.sh`                       | ffmpeg, the broadcast sources and the tracker                                                          |
| `e2e/tracker.ts`                         | minimal BitTorrent HTTP tracker with `/stats` and the input controls                                   |
| `e2e/stack.sh`, `e2e/compose.e2e.yaml`   | AceSwarm with real engines                                                                             |
| `e2e/podman.sh`                          | rootless Podman on the Podman runners                                                                  |
| `e2e/playwright.config.ts`, `e2e/tests/` | the specs, their helpers (`helpers.ts`) and mesh helpers (`mesh.ts`)                                   |
| `e2e/parts.ts`                           | which spec files each half of the suite runs                                                           |
| `e2e/test/`                              | unit tests for the tracker, the mesh script, the halves and the workflow's runners (run by `npm test`) |

## The Podman stack runners

They run AceSwarm like a host that starts it with `docker compose up` on rootless Podman. `e2e/podman.sh setup` installs `podman`, `podman-docker` and `docker-compose-v2` from the distribution, so `docker` runs Podman and `docker compose` runs `podman compose` with Docker Compose as its provider. It starts a systemd user instance (linger) for Podman's cgroups, healthchecks and API socket, and sets `DOCKER_SOCKET` and `ACESWARM_ENGINES_INTERNAL=true`, as `.env.example` describes for Podman.

- **Faults go into Podman's network namespace.** Rootless containers don't use the host's forwarding path, so the host's `DOCKER-USER` chain never sees their traffic. With `E2E_RUNTIME=podman`, the specs add their rules to that namespace's `FORWARD` chain instead (`e2e/podman.sh iptables`).
- **AppArmor on Ubuntu 26.04** ships a profile for `/usr/bin/wg` that only lets `wg` read `/etc/wireguard`, and it would apply inside rootless containers too. So the gateway image installs `wg` as `/usr/local/sbin/wg` (see the netgw stage in `Dockerfile`).
