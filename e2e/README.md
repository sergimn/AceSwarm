# End-to-end tests

The end-to-end tests drive the real AceSwarm services (controller, transcoder, network gateway) through the UI and the REST API with Playwright. Nothing is mocked: real Acestream engines play real broadcasts from another machine, directly or through a real WireGuard server on a third machine. A few browser tests change what the page gets from the stack, to show it a failed request or a setting the stack runs without.

| Runs in                    | Engines                                      | Machines                | When                                           |
| -------------------------- | -------------------------------------------- | ----------------------- | ---------------------------------------------- |
| Workflow "E2E" (`e2e.yml`) | real Acestream engines (`engine/Dockerfile`) | 7 GitHub-hosted runners | every PR and push to `main`, or "Run workflow" |

The runners use the `ubuntu-26.04` image, with its AppArmor profiles for `wg` and `pasta` (see [The Podman stack runner](#the-podman-stack-runner)), except the arm64 stack runner, which uses `ubuntu-24.04-arm`.

- **Docker and rootless Podman, in two halves each.** Two runtimes run the whole suite side by side: Docker (`stack-docker-1` and `stack-docker-2`) and rootless Podman (`stack-podman-1` and `stack-podman-2`). The suite is cut in two halves of about the same length (`e2e/parts.ts`, [Tests](#tests)), and each half runs on a runner of its own, so a run takes about half the time it took with one runner per runtime. A fifth stack runner, `stack-arm64`, runs on Docker on an arm64 runner with the arm64 engine, and only the hot standby cases tagged `@arm64` (`e2e/tests/standby.spec.ts`), and then the arm64 disk cache test (`e2e/tests/arm64-disk-cache.spec.ts`) and the engine log test (`e2e/tests/engine-logs.spec.ts`). They share the broadcast runner and the WireGuard server. See [The Podman stack runner](#the-podman-stack-runner).

- **No single-machine run.** The broadcasts and the WireGuard server need their own hosts, joined to AceSwarm's by the mesh, so the suite runs on the CI runners only. To try a branch, push it and start the workflow with "Run workflow".
- **It needs Acestream's lookup service.** Engines resolve both content IDs and infohashes through it, so an Acestream outage fails the whole run.

## Architecture

Each runner plays one part. They reach each other over a private network, the **mesh**, on TEST-NET-1 addresses (`192.0.2.0/24`). Nothing on the runners uses that range, and the gateway counts it as internet peers (its peer statistics skip private ranges, and its engine firewall only blocks private ranges).

```mermaid
flowchart TB
  subgraph stack["runner: stack-docker-1 192.0.2.3 or stack-docker-2 192.0.2.6 (Docker), stack-podman-1 192.0.2.4 or stack-podman-2 192.0.2.7 (rootless Podman), or stack-arm64 192.0.2.5 (arm64)"]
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

- **The broadcasts are real.** Real Acestream engines broadcast fourteen test patterns, each with its own colours and tone, three for each x86_64 stack runner and two for the arm64 one (`E2E_BROADCASTS`): `bc1`-`bc3` for `stack-docker-1`, `bc4`-`bc6` for `stack-podman-1`, `bc7`-`bc8` for `stack-arm64`, `bc9`-`bc11` for `stack-docker-2` and `bc12`-`bc14` for `stack-podman-2`. Players on a stack runner find a broadcast by its infohash or its content ID, through Acestream's own lookup service, which returns the transport file with our tracker in it.
- **The VPN is real.** The WireGuard server writes one client profile per stack runner (`client-stack-docker-1.conf`, `client-stack-docker-2.conf`, `client-stack-podman-1.conf`, `client-stack-podman-2.conf` and `client-stack-arm64.conf`), pointing at its mesh address, and the tests upload it through the UI like a user would. Two clients can't share one key.
- **Failures are made at the stack runner's firewall.** The tests add `DROP` rules to its `DOCKER-USER` chain (on Podman: the `FORWARD` chain of Podman's network namespace), which only sees traffic forwarded for containers. The tests' own requests to the other runners keep working, and so do the other stack runners.
- **The tracker tells the paths apart.** An engine's announces come from its stack runner's address (`192.0.2.3` to `192.0.2.7`) on the direct path and from `192.0.2.1` (the WireGuard server's runner, after NAT) on the VPN path. `GET /stats` on the tracker lists them. All stack runners' VPN traffic leaves from `192.0.2.1`, which is why each one plays its own broadcasts, also the two halves of one runtime: with a broadcast in common, one runner's announce from `192.0.2.1` would pass for the other's, and their engines would find each other in the swarm.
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

```mermaid
flowchart LR
  subgraph stack["stack runner"]
    G[netgw] --> FW{"DOCKER-USER"}
  end
  FW -- "to 192.0.2.2<br/>setDirectPathBlocked" --x S["broadcasts<br/>(source runner)"]
  FW -- "UDP to 192.0.2.1:51820<br/>setVpnServerUnreachable" --x V["WireGuard server<br/>(wg runner)"]
  FW -- "to one broadcast's P2P port<br/>setBroadcastBlocked" --x S
  FW -- "TCP from the gateway's direct path<br/>to anything outside the mesh<br/>setDirectLookupBlocked" --x L["Acestream's lookup service<br/>(internet)"]
```

| Condition                           | How the tests make it                                                                       | Used by                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| a swarm that dries up               | `setDirectPathBlocked(true)` while there is no WireGuard profile, so no path can help       | stall recovery                                          |
| a broadcast that stops              | `setBroadcastInput(broadcast, false)`: the tracker stops that broadcast's ffmpeg input      | waiting for the source, never publishing its old window |
| an ISP that blocks Acestream peers  | `setDirectPathBlocked(true)` with a WireGuard path up                                       | moving to the VPN, fail closed after a gateway restart  |
| a VPN provider that went away       | `setVpnServerUnreachable(true)`: the tunnel stops carrying anything and its path goes down  | WireGuard only: streams wait instead of going direct    |
| an engine that crashes              | `docker restart` of one engine container                                                    | the other streams are left alone; the run is logged     |
| one swarm that dries up             | `setBroadcastBlocked(broadcast, true)`: only that broadcast's P2P port on `192.0.2.2`       | one engine per path: the other stream keeps playing     |
| a connection that blocks the lookup | `setDirectLookupBlocked(true)`: TCP from the gateway's direct path to anything off the mesh | a path that answers its probes and can't start streams  |

The direct-path block only drops traffic to the broadcast runner, so the direct path keeps answering the gateway's pings (they go to the WireGuard server's runner) and keeps its better probe score. That is what a connection that blocks Acestream peers looks like, and a stream still has to leave it.

The lookup block is the other way round: the direct path keeps its peers and loses the lookup. On the runners, Acestream's lookup service is the only TCP service an engine needs outside the mesh, since the broadcasts, the tracker and the gateway's probe target are all on it. So one rule, for the TCP connections that leave the gateway's own network (`egress`, the direct path) for anything outside the mesh, takes the lookup away from engines on the direct path and nothing else, without naming the lookup's servers. A WireGuard path is not touched: its packets go to the WireGuard server's runner, on the mesh, and they are UDP. So is DNS, which keeps answering on the direct path. An engine there that already has a content plays on, and opens another session of it after about half a minute. One that needs to load a content answers "failed to load content" after about 45 s, and so does the start of a stream whose transport file the controller does not have. The rule drops every TCP connection to a server outside the mesh, not only the lookup's (the engine also checks for plugin updates, for example), so it may be harder on the engine than a block of the lookup servers alone. Under it the x86 engine takes about 33 s for every session, even of a content it plays, while its API keeps answering; the arm64 engine was seen to open another session of a content it has at once.

## Why a mesh, and how it forms

GitHub-hosted runners can't accept connections from the internet. Each one sits behind Azure's NAT, which only lets a packet in from an address and port the runner has already sent to, and many of these NATs pick a new public port for each destination, so two runners can't always find a way to each other by themselves. The runners have no IPv6 either. [Tailscale](https://tailscale.com) connects them: each runner joins a private Tailscale network (a **tailnet**), and Tailscale takes a pair of runners through a direct connection where their NATs allow it and through its relays where they don't.

- **Signing in needs no stored key.** GitHub gives each job of the workflow a signed identity token (`id-token: write`), which says that it is a run of this repository. The tailnet trusts those tokens (Tailscale's [workload identity federation](https://tailscale.com/docs/features/workload-identity-federation)) and lets their holder add devices tagged `tag:ci`, and list, change and remove any device (the credential's scopes `auth_keys` and `devices:core`). Any workflow of this repository could do that, so the tailnet should hold nothing but these runners. The repository secrets `TS_OAUTH_CLIENT_ID` and `TS_AUDIENCE` only say which tailnet to ask. GitHub gives neither the token nor the secrets to a pull request from a fork, so its E2E run fails at "Join the tailnet": push the branch to this repository to test it.
- **Each run adds its runners to the tailnet and removes them again.** Each one joins under the name of its run, attempt and role, by which the others find it, so a re-run never picks up the runners of an earlier attempt. It takes no DNS settings and no routes from the tailnet. Its job's last step removes it (`mesh.sh leave`), also in a run that fails or is cancelled. A runner that crashes stays behind as an offline device, so `leave` also removes the ones that are more than two hours old, longer than any job runs. They are regular devices, not Tailscale's ephemeral ones, which go by themselves: a plan has a number of minutes a month for those (1,000 on the free one in December 2026, and a run takes about 170), while a regular device counts only as long as it is there.
- **The mesh is a VXLAN on top**, with the fixed addresses `192.0.2.1` to `192.0.2.7`. Tailscale gives its devices addresses in `100.64.0.0/10`, which AceSwarm's gateway takes for a private range: engines can't reach those, and the peer statistics leave them out. The VXLAN doesn't learn who is there from the packets it gets (`nolearning`), so two runners reach each other only once `mesh.sh join` has added each on the other.
- **Room for the VPN under test.** The WireGuard profiles that AceSwarm accepts have an MTU of 1280 or more. With WireGuard's 60 bytes that makes 1340, so the mesh has 1370 and Tailscale's interface 1420 (its default is 1280).
- **Nothing in the logs names the tailnet.** The logs of a public repository are public. `mesh.sh` prints roles, mesh addresses and whether a peer is reached directly or relayed, and takes accounts, addresses, names and links out of Tailscale's own messages.

```mermaid
sequenceDiagram
  autonumber
  participant A as wg runner
  participant C as stack runner
  participant GH as GitHub
  participant T as Tailscale
  par every runner
    A->>GH: identity token, please
    GH-->>A: signed token (repository, branch)
    A->>T: join as tag:ci with this token
    T-->>A: address in the tailnet, and the other devices
  and
    C->>GH: identity token, please
    GH-->>C: signed token
    C->>T: join as tag:ci with this token
    T-->>C: address in the tailnet, and the other devices
  end
  Note over A,C: each waits until the runners it needs show up by name, and adds them to its VXLAN
  C->>A: ping 192.0.2.1, directly or through a relay
```

The runners can't ping the internet either: Azure drops ICMP to and from outside addresses. The gateway's path probes ping `1.1.1.1` and `9.9.9.9` by default, so on a runner every path would stay down and, with the gateway failing closed, engines would reach nothing. `e2e/compose.e2e.yaml` points `PROBE_TARGETS` at the WireGuard server's runner (`192.0.2.1`) instead, which answers both directly over the mesh and through the tunnel.

## Workflow

The jobs start together and have no `needs`, so they run side by side. Once the mesh is up, the WireGuard server and the broadcasts start in parallel on their own runners while the stack runners build the images. The diagram shows one stack job; the other four (the same job in a matrix) do the same with their own profile, broadcasts, half of the suite and `done`.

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

- **Sharing files.** Each runner serves `$RUNNER_TEMP/mesh/share` on its mesh address, port 18999. `mesh.sh share` publishes a file, and `mesh.sh wait-file` polls a peer for one.
- **Finishing.** Each stack job shares `done` even when it fails. The WireGuard and broadcast jobs wait for it from every stack runner that joined (`mesh.sh wait-all`), so one stack finishing early never takes the VPN or the broadcasts away from the others. A stack job keeps serving `done` until both have fetched it (`mesh.sh wait-fetched`, at most two minutes), because its file server stops with the job. It only waits for the runners that answered during its `mesh.sh join`, and doesn't share `done` at all in a cancelled run, since the other jobs are being cancelled too. A stack job that hits its own time limit counts as cancelled as well, so then the WireGuard and broadcast jobs wait about five minutes for it to stop answering, and fail. If a stack runner disappears (cancelled or crashed), they stop waiting for it after it hasn't answered pings for about five minutes.
- **A stack runner that is late or never shows up** holds nobody up: the WireGuard and broadcast jobs join the stacks as optional peers (`ROLE?` in `mesh.sh join`, for every role in `STACK_ROLES` of the workflow) and add each one as soon as it shows up in the tailnet. A stack that hasn't appeared after ten minutes (a crashed runner, for example) is left out, and until then the shared runners don't start their servers, so its absence delays the other stacks by up to ten minutes but doesn't fail them. A run has seven jobs, which GitHub starts as runners are free, so with other workflow runs going at the same time a stack job can start late; one that starts more than ten minutes after the others is left out in the same way, then fails its own join ("no connectivity", because the shared runners don't answer a runner they left out) and cancels the run: re-run all jobs. This is for a runner that is late or never starts: one that starts and fails before it joins cancels the whole run (below).
- **Time limits.** Every setup and test step has a limit of a few times its usual length, so a step that hangs fails within minutes instead of at the job's limit (75 minutes for a stack job, 85 for the two that serve them, which wait for all five stacks, for up to 4900 seconds in `mesh.sh`). Each x86_64 stack runner runs half of the suite (`e2e/parts.ts`), which takes 23 to 25 minutes (23.1 and 24.5 on Docker, 24.0 and 25.2 on Podman in the first run of the split, PR #149); in CI Playwright stops it at 60 minutes (`globalTimeout`), before the step's 65-minute limit, so the report still gets uploaded. The arm64 leg's hot standby cases, about five minutes, get 15 from Playwright (`--global-timeout`) within their step's 18. Before the split, the whole suite ran on one runner per runtime and took 44 to 50 minutes (46 on Docker and 50 on Podman in PR #146), with Playwright's stop only about 10 minutes above it. The same rule holds for each half: when the longest half reaches about 50 minutes, split the suite over another runner instead of raising the limits again. A longer limit only delays the stop of a run that is stuck. Before that, keep the halves level: when one runs more than about 5 minutes longer than the other, move a spec file over (the minutes in `e2e/parts.ts` are what it was last balanced on). Another split costs two more runners (one for Docker and one for Podman), each with its own broadcasts, but it keeps every run short.
- **Slow setup.** `mesh.sh prepare` usually takes 10-15 s. Fetching Tailscale (its official image, pinned in `e2e/tailscale/Dockerfile`) and signing in get three tries each (`MESH_TRIES`), with a limit of a minute or so per try.
- **A runner that can't join the mesh cancels the run.** If any step up to and including `mesh.sh join` fails on any of the runners (signing in to the tailnet, or "no connectivity to …"), that job cancels the whole run (`gh run cancel`). Without `wg` or `source` nothing can run. Without a stack the other stacks could still run their tests, but a run with a stack missing can't validate a change, so it is cancelled too, for a faster red result at the cost of the other stacks' test results. All seven jobs then usually show as cancelled, the one that cancelled included: look for the jobs with a failed step (a red ✗ on "Reach the other runners" or earlier). When `wg` and `source` can't reach each other it fails on both ends, so there can be more than one: start with the one whose step failed first. Failures after the mesh is up don't cancel anything, so one stack's failing tests never stop the other's.
- **Re-runs.** Use "Re-run all jobs". Re-running a single job can't work, because it would wait for runners that are gone.

## The broadcasts

```mermaid
flowchart LR
  FF["ffmpeg (static build), one per broadcast<br/>testsrc2 960x540 25 fps, own hue and tone<br/>H.264 + AAC, about 1.3 Mbit/s"] -- "HTTP MPEG-TS<br/>127.0.0.1:1800N" --> SRC["acestreamengine --stream-source<br/>--skip-internal-tracker<br/>--tracker http://192.0.2.2:7700/announce<br/>--port 776(3+N)"]
  SRC -- "writes" --> ACE["N/publish/bcN.acelive +<br/>N/cache/live.INFOHASH.0"]
  ACE -- "--get-file-info-with-id" --> CID[content ID]
  SRC -- announce --> TR[tracker]
  ACE & CID -- "broadcasts.json on the mesh" --> TESTS[stack runner]
```

`e2e/broadcast.sh start HOST 14` runs the parts, and `broadcast.sh wait` prints `broadcasts.json`: a name, a title, an infohash and a content ID per broadcast. The engine's cache file is named after the infohash, and `acestreamengine --get-file-info-with-id` prints the content ID of a transport file. A fresh engine resolves either one through Acestream's lookup service.

Two quirks of the 3.2.11 Linux engine shape it:

- **Its built-in tracker refuses every announce** ("Requested download is not authorized for use with this tracker"). The sources skip it and announce to `e2e/tracker.ts`, a minimal BitTorrent HTTP tracker, and players use that one too.
- **Its RSA key generation crashes with pycryptodome 4**, which the image ships: it relies on negative intermediate values. `PYCRYPTODOME_INTEGER=native` switches pycryptodome to its pure Python integers, which allow them.

The engine only reads HTTP sources (`--source -` for stdin isn't supported). ffmpeg's HTTP server serves one client and exits, so Docker restarts it for each reconnect.

`e2e/broadcast.sh input N LAYOUT` starts a broadcast's ffmpeg again with another layout: `default` (H.264 video on PID 256, audio on 257), `moved` (the same on PIDs 211 and 221) or `hevc` (HEVC video on PID 211). The source engine reads on from the new input, so players get a stream that changes its layout in the middle. Every ffmpeg writes its program tables with version 0, so the version never tells of the change.

## Tests

The specs share one stack, so they run one after the other, in file order. The x86_64 suite is cut in two halves of whole spec files (`e2e/parts.ts`, 23 to 25 minutes each), and a stack runner runs the half in its `E2E_PART` (1 or 2), so Docker and Podman each run every spec, on two runners. Without `E2E_PART`, every spec runs. A spec that is in no half, or in two, fails a unit test (`e2e/test/parts.test.ts`), and so does a workflow in which a runtime misses a half. Each spec starts from an empty stack (`resetStack`: no streams, no WireGuard profile, WireGuard only off, no favourite path and Hyperactive mode, so each stream has one engine: with the direct path alone, there is nowhere for a standby). `compose.e2e.yaml` sets `HYPERACTIVE_TIMEOUT` to 0, so Hyperactive mode stays on until a spec turns it off, and `NORMAL_TIMEOUT` to 0, so AceSwarm never falls asleep while a spec waits in Normal mode; the specs that want Normal mode set it through the API, since the UI only turns Hyperactive mode on. It returns only once the controller has removed every engine: on Docker, removing a container deletes its network interface on the host, and the browser aborts the requests in flight when that happens (`net::ERR_NETWORK_CHANGED`). `disk-cache.spec.ts` changes a setting of the stack: it runs `e2e/stack.sh up` with `ENGINE_CACHE_DIR` set, which recreates only the controller, and again without it before it ends. `arm64-disk-cache.spec.ts` does the same, `engine-logs.spec.ts` with `ENGINE_LOG_LEVEL=info`, and `modes.spec.ts` with `ALLOW_HYPERACTIVE_MODE=false` (and `VIEWER_PING_SECONDS=10`), then `HYPERACTIVE_TIMEOUT=0.5`, then `NORMAL_TIMEOUT=0.5`. On the arm64 leg the hot standby cases run before `arm64-disk-cache.spec.ts` and `engine-logs.spec.ts`, in a step of their own.

A page load that comes a second or two after a container started, restarted or was removed can be cut by the same event: Chromium fails the requests that are still waiting for a connection, and a stylesheet that was lost is not asked for again, so the page runs with no styles. The specs open the page with `openApp` (`helpers.ts`), never `page.goto("/")`. It loads the page again, up to 3 tries in all, when a request of it failed with that error or a stylesheet has no rules. It says so with an annotation "page loaded again" in the spec's report and a line "the page was loaded again: …" in the log, with what was lost and, for a stylesheet, what was seen of it. A stylesheet that is missing for good fails every try, so the spec fails with "the page did not load whole in 3 tries".

```mermaid
flowchart LR
  subgraph part1["half 1: stack-docker-1 and stack-podman-1"]
    direction LR
    I[isolation] --> L[layout] --> M[modes] --> PS[path-start] --> R[recovery]
  end
  subgraph part2["half 2: stack-docker-2 and stack-podman-2"]
    direction LR
    CR[controller-restart] --> DC[disk-cache] --> EL[engine-logs] --> N[navigation] --> P[paths] --> SB[standby] --> S[streams] --> W[wireguard-only]
  end
```

| Spec                         | Engines | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `arm64-disk-cache.spec.ts`   | 1, 2    | on the arm64 runner only (the x86_64 halves don't include it, and a run without `E2E_PART` skips it): the arm64 engine with `ENGINE_CACHE_DIR` set picks the disk for its cache and keeps its stream in its own folder, whose cache file grows and stays at or under the cap, and the engine stays under 250 MB, and says what its cache on disk holds, its limit and the free space, which the controller exports; then a second stream (bc8) gets an engine and a folder of its own, and both keep their cache on disk under the cap; the arm64 engine says it is connected to the Internet, which its Android C library cannot find out alone (it finds no name for the websites it checks) and arm64-shim.py's name lookups make work, and the controller exports that                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `controller-restart.spec.ts` | 1, 2    | a controller restart with the UI open: the stream's engine and ffmpeg run keep going, the controller stops within 5 s and is unreachable for under 4 s, and (with Google Chrome, on its own engine) the video never freezes; on its own engine, with a hot standby (which the new run replaces), on a shared engine (Normal mode), and on its own engine in Normal mode while someone watches it (the new run takes the engine over rather than start the stream on the shared engine); stopping the controller and then the cleanup service, as `docker compose down` does, removes every engine, stopping the cleanup service alone doesn't, and the streams start again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `disk-cache.spec.ts`         | 1       | the controller restarted with `ENGINE_CACHE_DIR`, as after an edit of `.env`: the engine mounts the folder, makes a folder of its own in it that stays locked while it runs, and writes the stream to a file there; the controller reports no memory cache for it, and exports what the engine says of its cache on disk (its limit, what it holds, the free space on the disk); the next engine that starts removes the folder of an engine that is gone and nothing else; without the setting a new engine keeps its cache in memory again, and has no disk cache series                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `engine-logs.spec.ts`        | 1       | an engine logs at debug level by default (`ENGINE_LOG_LEVEL`), and every line of the engine's own says its level; restarted with `ENGINE_LOG_LEVEL=info`, a new engine logs info lines and no debug lines. The arm64 leg runs it too, after `arm64-disk-cache.spec.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `isolation.spec.ts`          | 1       | engines can't reach the gateway, controller or transcoder APIs; the gateway drops engine connections to private addresses; the controller finds the engines network setting right for Docker or, on the Podman runner, Podman (snapshot, metric 0, no warning in the page); the page warns above the streams when a snapshot says the setting is wrong                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `layout.spec.ts`             | 1       | a broadcast that changes its layout mid-stream: its video moves to other PIDs, which the same ffmpeg run reads on over, then to HEVC and back to H.264, each followed by one new ffmpeg run; all on the same engine session, without a recovery step; the full output is re-encoded while the video is HEVC and copied again after, and players get H.264 throughout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `modes.spec.ts`              | 1, 2    | Normal mode: two streams that nobody watches move to one shared engine without a gap, one stream failing leaves it alone, throwaway viewer ids, a stream someone watches moves to an engine of its own and back a minute after they leave; Hyperactive mode turned on in the Settings dialog moves every stream to an engine of its own, and a second press changes nothing; restarted with `ALLOW_HYPERACTIVE_MODE=false`, the controller ends Hyperactive mode, takes the streams over on their own engines and moves them to the shared engine once their viewers could have reported again, the button is greyed out and the API refuses it; restarted with `HYPERACTIVE_TIMEOUT=0.5`, Hyperactive mode ends by itself half a minute after the press, and the streams share again; restarted with `NORMAL_TIMEOUT=0.5`, AceSwarm falls asleep half a minute after the start with no engine left, the IPTV playlist doesn't wake it and the API refuses Asleep, the sleeping screen keeps the focus on **Wake up** and Enter on it wakes AceSwarm, a watched stream plays again, and once asleep again a player's request for a stream's external playlist wakes it, counts as a viewer and starts that stream on an engine of its own; the mode metrics count each change by why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `navigation.spec.ts`         | 3       | three streams added as one list that start right away and take their broadcasts' titles as names, arrow key navigation for TV remotes, row by row through the tiles with the disabled ones last, a row of the Streams dialog that stays in place while it is open, the full screen player and Back, a held OK (the remote repeats it) pressing a button once and a tap on a touch screen bringing the player's controls back, a stream handed to an external player and back, on Android too, or disabled meanwhile, external players counted as viewers (at the address with the broadcast's own video too), their playlist gone while the stream is disabled and there with the slate once it is enabled again, the player's stats window 24 px in and a quarter of the way down the picture, details on one tile at a time (the one under the mouse, or the one the remote is on, also once a stream opened with a click is closed), the Settings at the bottom of the rail and the tile previews choice the browser keeps, IPTV right above it with the playlist of the enabled streams for IPTV apps (its address to copy, its file to download, each stream at the address the playlist was asked at, a stream's new name in the next one, a disabled stream left out and back once it is enabled), the favourite path's choices under the switches, thumbnails only while the admin allows nothing else (Live video greyed out, with its tip for the mouse and the remote, also once the admin sets it while the page is open; the stack runs without it, so the page gets snapshots that say it is set), previews and thumbnails                                                                                                                                                                                                                                            |
| `path-start.spec.ts`         | 5       | a direct path whose lookup is blocked while its peers and its probes pass: the stream that played there, whose transport file the controller kept, plays on without a recovery, and the path stays up; in Normal mode, a new stream that starts there (it is the favourite path), watched from its start so that it has hot standbys, starts from its standby on the VPN, which delivers long before its own session there gives up, without a failed start or a recovery; its engine on the direct path becomes its standby there, whose session can't load the content ("failed to load content"), and never has it there; the controller then counts that failure on the direct path and calls the path suspect; nobody watches it any more, so a minute later it moves to the VPN's shared engine and its standbys go; its canary engine can't load stream 2's content there either, so the path can't start streams, while both streams play on; turned off and on, stream 1 starts there again from its kept transport file, without a try by its infohash, and the path then starts only streams that played before (`known-only`); watched again, stream 2 gets a standby there, which starts from its kept file; a third stream added then starts on the VPN at once, without a try on the direct path, its favourite; its content ID, added as another stream while the direct path can't look it up, gets its infohash from an engine on the VPN, says that the list has the stream already and goes again; once the lookup works again, the canary's next check opens a session there and the path starts streams again; the engine on the direct path says it is connected to the Internet before the block, not during it (the block drops the connections to the large websites the engine tries too) while the VPN's engine says it is, and again once it is lifted |
| `paths.spec.ts`              | 1       | in Normal mode, on the paths' shared engines: the direct path, profiles with hooks rejected, a profile from another machine, moving to the VPN, fail closed after a gateway restart, sticky paths, back to direct on removal; the engine whose direct path lost the broadcast still says it is connected to the Internet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `recovery.spec.ts`           | 1, 2    | stall recovery where no path can help, an engine restart that leaves the other streams alone and that the controller logs and counts as an engine that exited, a broadcast that stops and comes back: "stale-source", nothing old published, slow retries that don't start the broadcast's quiet time over, fresh video after, and meanwhile the playlist for external players that answers all along, with the slate only (which is counted) until the video is back; a recovery counts as one that worked only once video is back, not for the tries before                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `standby.spec.ts`            | 2       | hot standby: a hot standby on the VPN, failing over within seconds when the engine hangs, without a new engine or the ladder, counted as a recovery that worked, the engine gauges following the two containers as they swap roles, sticky afterwards, a second reader of the session it plays from (it gets the stream too, and the stream plays on), moving to the favourite path chosen under Settings once its standby there is stable (no recovery, no new engine) and back, staying put with no favourite, Normal mode taking the standbys of a stream nobody watches away, a broadcast that stops while both its engines hold its old window; after each move to a standby it checks that the standby's reader read on until the stream's had the stream (no time without a reader, no reader turned away), notes where in the broadcast the new reader began (with a piece the standby's reader has, or the one after it) and how long the new source took, and checks that the metrics counted it on top of the moves before; the arm64 runner runs the cases up to the favourite path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `streams.spec.ts`            | 3       | adding from the UI, live stats, the role and path of the playing engine in the engine gauges, what the engine's stats say (how far behind live it serves, in the gauges and the player's stats window, its session's status and stream data, its version), the engine's traffic with the broadcast runner by its address (how much, and how fast), ages that follow the controller's clock when the browser's is wrong, a page that says when it hears nothing from the controller and recovers by itself, a content ID and a bare infohash that an engine looks up, and a magnet link that needs no lookup, each stream known by the first 10 characters of its infohash in the list, the player's stats window and the metrics, the same broadcast added again by its content ID (it says so and goes again), streams added without a name named after their broadcasts, a pasted list added with the remote (lines without an ID stay to correct, known streams are skipped, a list pasted into the field for one stream), persistence across a controller restart, disabling a stream (one Enable button, the age of its last video, no path) and enabling it again, enabling it right after disabling it (the new run waits for the old one's teardown and needs no recovery), removal, after which the playlist for IPTV apps no longer lists the stream, and which the controller logs and counts with what the engine was for and how long it ran                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `wireguard-only.spec.ts`     | 3       | WireGuard only: greyed out without a profile, moves streams off the direct path (in Hyperactive mode the stream has a standby on the VPN once the profile is up, and moves to it), enforced by the gateway, streams wait while no VPN is up and the page says so (top bar, Network dialog), Settings shows the favourite path's choices in grey while no stream can move to them ("down", "off") and still takes one, the last profile stays                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### Controller restarts

Real streams keep playing while the controller restarts: the new run takes over each stream's engine session and the ffmpeg reading it. With a hot standby on the VPN, the stream plays on the same way, and the new run removes the standby's engine and starts a new one. In Normal mode, a stream someone watches plays from an engine of its own, and the new run doesn't know its viewer until the player reports again: it takes the engine over all the same, and keeps the stream there for two and a half times `VIEWER_PING_SECONDS`, long enough for the report. The spec prints what it measured (stop time, how long the controller was unreachable, the longest wait for a new segment, the video's longest stall) and adds it to the report's annotations. The polling goes on while the controller stops and starts, so the outage counts from the moment the old controller stops answering. Chromium builds can't decode H.264, so the video part runs only where Google Chrome is installed, as it is on GitHub's runners; on CI, a browser that can't play H.264 fails the spec, so the check can't go missing unnoticed. Only the first case opens the player.

The last case checks the other side: the engines go when the whole stack goes down. Stopping the cleanup service alone (as `docker compose up -d` does when it recreates it) leaves them, since the controller still runs. The spec doesn't use `docker compose restart` there: on Podman, that gives the container no time to stop, so the service never gets to decide. `docker compose stop controller cleanup` stops the two in the order `docker compose down` does, and no engine container is left after it. The streams then start again on new engines. At the end of every run, `stack.sh leftovers` also fails the job if `stack.sh down` (`docker compose down`) left an engine.

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant B as browser (player open)
  participant C as controller
  participant TR as transcoder
  participant E as real engine
  T->>B: open the stream full screen
  T->>C: poll the playlist through the controller every 200 ms
  T->>C: docker compose stop (UI event stream open)
  C-->>B: ends the event stream, exits within 5 s
  Note over TR,E: the session and ffmpeg keep going
  B->>B: plays from its buffer, retries the playlist
  T->>C: docker compose start
  C->>E: take over the engine and its saved session
  C->>TR: the same ffmpeg still reads it: nothing restarts
  T->>T: one ffmpeg run, short outage, no video stall
```

### Content IDs and infohashes

Both are 40 hex characters, and a bare value doesn't say which it is. AceSwarm knows a stream only by its infohash, so the controller has an engine look the value up as both, and the stream starts once it has its infohash. Its ID is the first 10 characters of that. The tests that are about something else add their streams as `infohash=<40 hex>`, which needs no lookup.

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant C as controller
  participant E as real engine
  participant L as Acestream lookup service
  T->>C: add acestream://CONTENT_ID (UI)
  C-->>T: "looking up its infohash"
  C->>E: get_media_files?content_id=CONTENT_ID, and as infohash=CONTENT_ID
  E->>L: resolve the content ID
  L-->>E: transport file (our tracker)
  E-->>C: infohash, title and transport file
  C->>E: getstream?infohash=INFOHASH
  E-->>C: playback URL
  C-->>T: playing, ID = the first 10 characters of INFOHASH
  T->>C: add acestream://CONTENT_ID again (API)
  C-->>T: "already in the list as ...", and gone after 30 s
```

### Stall recovery

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant FW as host firewall
  participant AS as AceSwarm
  participant SRC as broadcasts
  T->>AS: add a broadcast (no WireGuard profile)
  AS->>SRC: direct path, playing
  T->>FW: DROP container traffic to 192.0.2.2
  AS->>AS: no new frames: restart pipeline, restart engine, ...
  T->>AS: recoveries went up, not playing
  T->>FW: remove the DROP rule
  AS->>SRC: the next recovery step plays again
  T->>AS: playing on the direct path, and the metrics count a recovery that worked
```

### A broadcast that stops

The tracker on the broadcast runner stops and starts a broadcast's ffmpeg input (`POST /inputs/bcN/stop|start`). Its source engine keeps running with the window it has, so the stream's engine keeps its connection and its peers, and each new session still gets that old window: data comes, but the live edge stops. That is what a broadcast that stops looks like, and what a firewall rule can't make.

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant SRC as broadcast runner (tracker)
  participant AS as AceSwarm
  T->>AS: add a broadcast, playing, live edge "live"
  T->>SRC: POST /inputs/bcN/stop
  AS->>AS: no new video: restart the session, which only gets the old window
  AS->>AS: live edge unchanged for STALE_SOURCE_SECONDS (30): "stale-source"
  T->>AS: playlist and thumbnail 404 for 30 s, never "playing", at most a few tries
  T->>AS: the tries count as steps, none as a recovery that worked
  T->>SRC: POST /inputs/bcN/start
  AS->>AS: the next new session's live edge moves
  T->>AS: playing, live edge "live" and moving, newest segment is MPEG-TS
  T->>AS: one recovery that worked, under the new engine that found the broadcast
```

### A broadcast that changes its layout

The tracker on the broadcast runner starts a broadcast's ffmpeg input again with another layout (`POST /inputs/bcN/layout/default|moved|hevc`). The stream's engine keeps its session, and the stream it serves moves its video to other PIDs, then to HEVC, then back, under program tables whose version stays 0. ffmpeg stays on the streams it found at its start, so without the transcoder following the tables the video would stop at the first change, and a stream that was once re-encoded would stay so. The `moved` layout has the same streams with the same encoder settings, so the transcoder passes them on under the PIDs the running ffmpeg knows, and starts none; the other two changes are another codec, and each gets a new run.

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant SRC as broadcast runner (tracker)
  participant AS as AceSwarm
  T->>AS: add a broadcast, playing steadily: layout 256:h264, full output copied
  T->>SRC: POST /inputs/bcN/layout/moved
  AS->>AS: the same streams on other PIDs: the same ffmpeg run reads on
  T->>AS: the pipeline reports the new layout, then plays steadily for 14 s
  T->>AS: no ffmpeg start, same session and engine, no recovery step
  loop hevc, default
    T->>SRC: POST /inputs/bcN/layout/LAYOUT
    AS->>AS: another codec: a new ffmpeg run takes over on the same session
    T->>AS: the pipeline reports the new layout, then plays steadily for 14 s
    T->>AS: one more start with the reason "layout", same session and engine, no recovery step
    T->>AS: mode "transcode" while the video is HEVC, "copy" again after, players get H.264 throughout
  end
```

### A path that cannot start streams

`path-start.spec.ts` runs these in order, on three streams:

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant AS as AceSwarm (stack runner)
  participant FW as host firewall
  participant L as Acestream lookup service
  participant WG as wg runner
  T->>AS: stream 1 plays on the direct path
  T->>AS: upload the profile, choose Direct as the favourite path
  T->>AS: stream 1's engine says it is connected to the Internet
  T->>FW: DROP TCP from the gateway's direct path to anything outside the mesh
  T->>AS: Normal mode (set at the start); add stream 2, watched from its start: it starts on the direct path, the favourite, with hot standbys
  AS--xL: the engine's lookup gets no answer
  AS->>WG: its standby on the VPN starts at once, where the lookup works, and delivers first
  T->>AS: stream 2 plays on the VPN from that standby, without a failed start or a recovery
  T->>AS: no favourite path until stream 2 shares: its standby on the direct path may get data from the kept file, and the stream would move there
  AS->>AS: its engine on the direct path, now its standby there: "failed to load content" after 45 s
  T->>AS: that failure counted on the direct path, which is suspect, the VPN ok; stream 2 never announced from the direct path
  T->>AS: stop watching stream 2: a minute later it moves to the VPN's shared engine, its standbys go; Direct is the favourite path again
  T->>AS: stream 1 still plays on the direct path, no recovery, the path up
  T->>AS: stream 1's engine says it is not connected to the Internet, stream 2's on the VPN says it is
  AS->>AS: 15 s later, a canary engine on the direct path opens a session of stream 2's content
  AS--xL: its lookup gets no answer either: "failed to load content" after 45 s
  T->>AS: the direct path can't start streams, the canary engine is gone, both streams play on
  T->>AS: turn stream 1 off and on: the direct path's shared engine opens it from its kept transport file
  AS-->>L: no lookup needed; stream 1 plays on the direct path, which starts only streams that played before
  T->>AS: watch stream 2: its standby starts on a new engine on the direct path from its kept file; stop watching: it goes
  T->>AS: add stream 3: it starts on the VPN at once, without a try on the direct path, the favourite
  T->>FW: remove the DROP
  AS->>L: the canary's next check, at most 60 s later: its lookup works
  T->>AS: a session opened on the direct path, which starts streams again; the streams stay where they are
  T->>AS: stream 1's engine says it is connected to the Internet again
```

The direct path keeps its peers and its probe score all along, so only the failed starts tell that it can't start a stream. That is what the controller's [start health](../docs/architecture.md#start-health) goes by. Without hot standbys, stream 2 would play a little over three minutes after it was added, after two failed starts on the direct path; its standby on the VPN races its start, so it plays within a few seconds of that standby, while its session on the direct path still waits for the lookup. The canary settles it without a second stream, and finds when the path works again although no stream tries it: `compose.e2e.yaml` has it check 15 s after the path became suspect (60 s by default) and wait at most 60 s between two checks (600 s by default). Stream 3 then loses none of that time: the controller doesn't try the direct path for it. The engines' own answer on whether they are connected to the Internet (`aceswarm_engine_connected`) turns to "not connected" on the direct path during the block only because the block drops every TCP connection out of the mesh: the engine checks a few large websites, not Acestream's lookup servers, so a block of those alone would leave it connected. Streams 1 and 2 played before, on an engine that looked them up, so the controller kept their transport files: a new engine on the direct path, whose lookup the controller knows fails, opens them from the file first, handed over in the request, and needs no lookup there.

### Network paths

`paths.spec.ts` runs these in order, on one stream, in Normal mode: the stream plays from its path's shared engine, without a standby, which would keep it playing through the direct path's outage (see [Hot standby](#hot-standby)).

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant AS as AceSwarm (stack runner)
  participant FW as host firewall
  participant WG as wg runner
  participant SRC as source runner (tracker)
  T->>AS: add a broadcast by its infohash
  AS->>SRC: direct path: announce from 192.0.2.3, P2P data
  T->>AS: playing, peers in ES, HLS segment is MPEG-TS
  T->>AS: a profile with PostUp is refused
  T->>AS: upload the profile generated on the wg runner (UI)
  AS->>WG: WireGuard handshake through the mesh
  T->>AS: path wg:ci-vpn is up
  T->>FW: DROP container traffic to 192.0.2.2
  T->>AS: the engine still says it is connected to the Internet
  AS->>AS: stall, restart the session twice (the shared engine is replaced instead of restarted), move to the VPN's shared engine
  AS->>WG: engine traffic in the tunnel
  WG->>SRC: NAT: announce from 192.0.2.1, P2P data
  T->>SRC: /stats shows a new announce from 192.0.2.1
  T->>AS: pause the controller, restart netgw
  T->>AS: netgw alone: FORWARD DROP, no rule for the engine
  T->>AS: unpause: the controller sends the paths again, back on the VPN
  T->>FW: remove the DROP rule
  T->>AS: 45 s later still on the VPN, no recoveries (sticky path)
  T->>AS: delete the WireGuard profile
  AS->>SRC: back on the direct path: new announce from 192.0.2.3
```

### Modes

`modes.spec.ts` runs these in order, on two streams. All the while, the second stream (the bystander) has to keep playing, with no recovery.

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant AS as AceSwarm (stack runner)
  participant FW as host firewall
  T->>AS: two broadcasts play in Hyperactive mode, one engine each
  T->>AS: Normal mode, through the API
  AS->>AS: shared engine for the direct path, both streams move make-before-break
  T->>AS: the engines metric counts 1 shared engine and no own ones, the mode metrics say Normal
  T->>FW: DROP the first broadcast's P2P port
  AS->>AS: nobody watches it: session restarts only, the shared engine stays
  T->>FW: remove the DROP rule, it plays again
  T->>AS: open the first stream in the player: 1 viewer, a random id, no cookies or storage
  T->>AS: open it again: it moves to an engine of its own, the bystander stays on the shared engine
  T->>AS: close the player: 40 s later it is still on its own engine, after a minute back on the shared one
  T->>AS: press "Turn on" under Hyperactive mode in the Settings dialog
  AS->>AS: both streams move to engines of their own, the shared engine goes at once
  T->>AS: press it again: still on, no change of mode counted
  T->>AS: restart the controller with ALLOW_HYPERACTIVE_MODE=false and VIEWER_PING_SECONDS=10
  AS->>AS: Hyperactive mode ends ("not-allowed"), the new run takes both streams over on their own engines
  AS->>AS: nobody reports watching them: 25 s later they move to the shared engine
  T->>AS: the API answers 403, the button is greyed out and says why, a press does nothing
  T->>AS: restart the controller with HYPERACTIVE_TIMEOUT=0.5, press "Turn on"
  AS->>AS: half a minute later Hyperactive mode ends ("timeout"), the streams share again
  T->>AS: restart the controller with NORMAL_TIMEOUT=0.5
  AS->>AS: nobody watches: half a minute later it falls asleep ("timeout"), every engine goes
  T->>AS: the IPTV playlist leaves it asleep, the API refuses Asleep
  T->>AS: the sleeping screen keeps the focus on "Wake up", Enter wakes it up ("asked")
  T->>AS: watch the first stream until both play, then stop
  AS->>AS: half a minute later it falls asleep again
  T->>AS: ask for the bystander's external playlist, as VLC
  AS->>AS: wakes up ("external-player"), the bystander has 1 viewer and an engine of its own
  T->>AS: restart the controller as it was
```

The failing stream on the shared engine is one nobody watches: a stream someone watches leaves the shared engine for one of its own, so that "the watched stream failed" replaces a shared engine only in the seconds before its own delivers, which the unit tests cover.

### Hot standby

`standby.spec.ts` runs these in order, on one stream, in Hyperactive mode:

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant AS as AceSwarm (stack runner)
  participant WG as wg runner
  T->>AS: the stream plays on the direct path, no standby (one path)
  T->>AS: upload the WireGuard profile
  AS->>WG: a standby engine on the VPN, the transcoder reads it: "hot"
  T->>AS: the engines metric counts 2 own engines, the standby too
  T->>AS: the engine gauges say which container plays (direct) and which is the standby (VPN)
  T->>AS: pause the engine the stream plays from (it hangs)
  AS->>AS: no video for 8 s: fail over to the VPN standby (one recovery, no "recovering")
  T->>AS: unpause it
  T->>AS: the engine gauges call the standby's container playing on the VPN
  T->>AS: the metrics count one failover that worked
  AS->>AS: no new engine: the old one becomes the standby on the direct path
  AS->>AS: the direct standby gets hot, the stream stays on the VPN
  T->>AS: the engine gauges call the container it left the direct path's standby
  T->>AS: read the session the stream plays from as a second reader: it gets the stream too, and the stream plays on
  T->>AS: choose Direct as the favourite path in the Settings dialog
  AS->>AS: the direct standby was hot for 20 s: the stream moves to it, playing all along (no recovery, no new engine)
  T->>AS: choose the VPN: the stream moves back once its standby there is hot for 20 s
  T->>AS: choose None: the stream stays on the VPN while the direct standby is hot
  T->>AS: Normal mode: nobody watches the stream, so its standbys go and it moves to the VPN's shared engine
  T->>AS: Hyperactive mode again: two engines of its own, one standby "hot"
  T->>AS: stop the broadcast's input: both engines keep its old window and peer with each other
  AS->>AS: "stale-source", the standby goes, no segment listed or "playing" after the threshold
  T->>AS: start the input: it plays from new data, and its standby gets hot again
```

The faults are engines that hang, not paths that lose the broadcast. With a standby running, cutting the direct path off does not stall the stream: its engine keeps getting the broadcast from the standby, over the engines' network.

Each move to a standby (the two failovers and the two moves to the favourite path) changes who reads the standby's session: from the transcoder's standby reader, which throws the data away, to the stream's pipeline, which reads it for ffmpeg. The controller opens every session for several readers at once, so the standby's reader reads on until the pipeline's has the stream: the session is never without a reader, and the engine turns nobody away. The transcoder logs how each change went and what it cost (`took over a standby's session`: `how`, `overlap` when the standby's reader read on and `released` when it let go first because the engine turned the pipeline away; `gapMs`, how long no reader got anything of the session; `streamJumpMs`, how much of the broadcast reached no reader, by the broadcast's own clock, or below zero how much came twice: with both readers on the session, the engine sends them the same pieces, so the pipeline begins either with a piece the standby's reader just got or is getting (zero, or up to some 0.7 s below it) or with the next one (one step of the clock above zero, 80 ms here, with nothing skipped); `textAnswers`, how many times the engine answered the new reader with text in place of video; `failedOpens`, how many of its opens ended without a byte, each with the ffmpeg run it was for), and how long the new source took from the start of its first run to its first segment (`handover complete`: `tookMs`). The spec waits for that line after each move, prints it as `[standby takeover] …`, also in the report's annotations, and checks that the change was an `overlap` with no gap, no refusal and no failed open, and that the transcoder's metrics counted the move on top of the ones before it: a stream's standbys come and go, and its series must not start over with them. It also reads the session the stream plays from as one more reader would, over a plain socket so that an answer that is not HTTP shows as it came, and prints what the engine answered as `[second reader] …`. An engine turns a second reader of a session that takes one away with `failed to seek` in an answer that is not well-formed HTTP (a second status line, `500`, in the middle of the head of a `200` answer); here the second reader has to get the stream, on both engine builds, and the stream has to play on from the same ffmpeg run.

The arm64 runner runs the cases tagged `@arm64` (up to the moves to the favourite path), so the job's log tells the same for the arm64 engine.

### WireGuard only

`wireguard-only.spec.ts` runs these in order:

```mermaid
sequenceDiagram
  autonumber
  participant T as Playwright
  participant AS as AceSwarm (stack runner)
  participant FW as host firewall
  participant WG as wg runner
  participant SRC as source runner (tracker)
  T->>AS: the switch is greyed out without a profile, the API answers 409
  T->>AS: stream 1 plays on the direct path
  T->>AS: upload the profile, turn WireGuard only on (remote keys)
  AS->>AS: gateway cuts engines off the direct path, stream 1 moves at once (no recovery)
  WG->>SRC: NAT: announce from 192.0.2.1
  T->>AS: netgw refuses direct assignments, no direct accept or NAT rules
  T->>AS: stream 2 plays on the VPN
  T->>FW: DROP UDP to 192.0.2.1:51820
  AS->>AS: VPN path down, streams stall and recover in place, never direct
  T->>AS: top bar says 0/1 paths up, the Network dialog shows the VPN Down and Direct Off as it opens (also reopened)
  T->>AS: Settings shows both paths in grey for the favourite path, takes the VPN all the same, and None again
  T->>AS: stream 3 waits: "no WireGuard path is up", no engine
  T->>FW: remove the DROP rule
  AS->>WG: tunnel back, all three play on the VPN
  T->>AS: the last profile can't be removed while on
  T->>AS: turn it off: direct is allowed again, streams stay on the VPN
```

## Debugging a failed run

- **Each job's "Logs" step prints its side:** the mesh (`mesh.sh status`: which peers are reached directly and which through a relay, and how much went each way, or "has left" for one that finished before), the WireGuard server, or the broadcasts (tracker, ffmpeg and engine logs).
- **Each stack job also uploads** `e2e-results-<role>-<attempt>` (`stack-docker-1`, `stack-docker-2`, `stack-podman-1`, `stack-podman-2` or `stack-arm64`) on failure: the Playwright report, traces, videos and `e2e-stack.log` (every service and engine). When the arm64 leg's hot standby step failed, what it left is in `playwright-report-standby/`, `test-results-standby/` and `e2e-stack-standby.log`: the tests of the step after it write over the usual ones and start the controller again.
- **"no Tailscale identity" in `mesh.sh prepare`** means that the job got no secrets or no identity token: a pull request from a fork, or a repository without the two secrets.
- **The warning "Still in the tailnet"** means that `mesh.sh leave` couldn't remove its runner: Tailscale's API didn't answer, or the credential lacks the `devices:core` scope. A later run removes the runner. If every run says so, the devices pile up until the plan's limit.
- **"login failed" in `mesh.sh prepare`** comes with what Tailscale answered. "Unauthorized" means that the tailnet didn't accept the job's identity: its page of the credential, under Trust credentials in Tailscale's admin console, says why.
- **"the … runner never showed up" or "no connectivity to …" in `mesh.sh join`** means that the other runner didn't join the tailnet within ten minutes, or joined and didn't answer. Read that runner's job first. If it joined, check that the tailnet's access rules let `tag:ci` reach `tag:ci`.
- **"the page was loaded again" in a job's log** (an annotation "page loaded again" in a spec's report) is not a failure: `openApp` found a request of the page load failed with `net::ERR_NETWORK_CHANGED`, or a stylesheet with no rules, and loaded the page again (see "Tests"). The line says which, and what was seen of a stylesheet that has no rules (an error, an HTTP status, or none). A spec that fails with "the page did not load whole in 3 tries" is real: the same was wrong on every try, so look at what it lists.
- **"relayed" next to a peer in a job's log** is no failure: a NAT didn't let the two runners connect directly. A relay carries less, about 20 Mbit/s to a runner and less when several pull at once (measured in December 2026; a broadcast is about 1.3 Mbit/s), so bear it in mind when only one runner's streams stall.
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
| `e2e/podman.sh`                          | rootless Podman on the `stack-podman-1` and `stack-podman-2` runners                                   |
| `e2e/playwright.config.ts`, `e2e/tests/` | the specs, their helpers (`helpers.ts`) and mesh helpers (`mesh.ts`)                                   |
| `e2e/parts.ts`                           | which spec files each half of the suite runs                                                           |
| `e2e/test/`                              | unit tests for the tracker, the mesh script, the halves and the workflow's runners (run by `npm test`) |

## The Podman stack runner

The `stack-podman-1` and `stack-podman-2` runners (`ubuntu-26.04`) run AceSwarm like a host that starts it with `docker compose up` on rootless Podman. `e2e/podman.sh setup` installs `podman`, `podman-docker` and `docker-compose-v2` from the distribution, so `docker` runs Podman and `docker compose` runs `podman compose` with Docker Compose as its provider. It starts a systemd user instance (linger) for Podman's cgroups, healthchecks and API socket, and sets `DOCKER_SOCKET` to that socket and `ACESWARM_ENGINES_INTERNAL=true`, as `.env.example` describes for Podman.

- **Faults go into Podman's network namespace.** Rootless containers reach the outside through rootless Podman's own network namespace, not the host's forwarding path, so the host's `DOCKER-USER` chain never sees their traffic. With `E2E_RUNTIME=podman`, the specs add their `DROP` rules to that namespace's `FORWARD` chain instead (`e2e/podman.sh iptables`), which also sees container traffic only.
- **AppArmor on Ubuntu 26.04.** Its AppArmor ships a profile for `/usr/bin/wg` that only lets `wg` read `/etc/wireguard`. So the gateway image installs `wg` as `/usr/local/sbin/wg`: rootless containers have no AppArmor profile of their own, so the host's profile would apply to the container's `/usr/bin/wg` (see the netgw stage in `Dockerfile`).
