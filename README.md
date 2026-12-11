# <img src="apps/ui/public/favicon.svg" alt="Ace Swarm logo" width="40" height="40" align="top"> Ace Swarm

[![E2E](https://github.com/sergimn/AceSwarm/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/sergimn/AceSwarm/actions/workflows/e2e.yml?query=branch%3Amain)
[![Renovate enabled](https://img.shields.io/badge/renovate-enabled-brightgreen?logo=renovate)](https://github.com/sergimn/AceSwarm/pulls?q=is%3Apr+author%3Aapp%2Frenovate)
[![Commit activity](https://img.shields.io/github/commit-activity/m/sergimn/AceSwarm)](https://github.com/sergimn/AceSwarm/graphs/commit-activity)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

Ace Swarm collects your Acestream streams in one place. You watch them in a browser that works with a TV remote. It keeps them playing and shows how healthy each one is.

- **A grid of live previews.** Select a tile to watch the stream full screen. Point at a tile with the mouse, or move to it with the remote, to see:
  - how fresh the picture is ("Now" while new frames arrive),
  - how many peers are actually sending data (and how many the engine says are connected),
  - where the peers sending data are from, as flags.
- **Paste anything.** Content IDs, infohashes, `acestream://` links and magnet links all work. You don't have to say which kind it is: Ace Swarm works it out.
- **Add a whole list.** Turn on **Add several at once** and paste a list with one stream per line. It can be untidy, like a list copied from a page or an M3U playlist: Ace Swarm takes the ID from each line and ignores the rest. Lines without an ID don't stop the others: they stay in the box for you to correct. The streams of a list start right away, each downloading its broadcast: for a long list, turn off **Start them right away** to add them disabled, and enable the ones you want under **Streams**.
- **Names come by themselves.** A stream you add without a name takes its broadcast's own title as soon as it plays.
- **Built for remotes.** Arrow keys and Back move around the UI, so it works on Android TV and other TV browsers.
- **Open in an external player.** One button in the full screen player hands the stream to VLC or another player on the same device, with every audio track of the broadcast, and with its original video where the player can play it. See [External players](#external-players).
- **One playlist for IPTV apps.** **IPTV**, above **Settings**, gives out a playlist of every enabled stream for an IPTV app such as TiviMate or Kodi. An app that has its address follows the streams as you add and remove them. See [IPTV apps](#iptv-apps).
- **Self-healing.** Each stream runs in its own engine container. A stalled stream is recovered step by step, without touching the other streams:
  1. restart the stream,
  2. restart its engine,
  3. move it to another network path.
- **Only new video.** When a broadcast stops, its engine and its peers keep serving the minutes of it they already have. Ace Swarm follows each engine's live edge, the newest data of the broadcast it knows of, and only publishes video while that edge moves. A stream whose broadcast stopped shows "Waiting for source" instead of old video. It replaces that engine with a new one every so often and plays again once the broadcast is back.
- **Hot standby.** With more than one network path, a stream someone watches also runs on each other path. When its engine or path fails, it fails over to a standby that already has the stream, within seconds instead of the minute or so a new engine needs to find peers.
- **Favourite path.** Name one network path as the favourite, and every stream moves to it once it plays steadily there, without losing its picture.
- **Light when nobody watches.** Streams nobody watches share one engine per network path, with no standby, which needs much less memory and download. A stream gets an engine of its own and its standbys while someone watches it. **Hyperactive mode**, under **Settings**, gives every stream its own for a while. See [Modes](#modes).
- **WireGuard paths.** Upload a provider's `.conf` profile and streams can move to it when the direct connection struggles. Each stream can use a different path.
- **WireGuard only.** One switch keeps every stream off the direct connection. If no VPN is up, streams wait instead of going direct.
- **Updates without a gap.** Restarting or updating the controller doesn't interrupt the streams: the new one takes over the engines and video that kept running, and players play on from their buffer meanwhile.
- **History.** Optional Prometheus, Loki and Grafana keep long-term records of stream health, peers and uploads, network paths, engine memory and cache, and who watched what. A ready-made dashboard and alerts are included.
- Runs on x86_64 and arm64 (including the Raspberry Pi 5), with Docker or Podman, rootful or rootless.

## Quick start

You need Docker with the Compose plugin, or Podman 5 with Docker Compose (see [Podman](#podman)).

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

Ace Swarm has no login. Keep port 8080 on your local network and don't expose it to the internet.

## Configuration

All settings live in `.env`. `.env.example` explains each one. The most important are:

| Setting                     | Default                | What it does                                                                                                     |
| --------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `COMPOSE_PROFILES`          | `metrics,logs,grafana` | Optional monitoring. Remove any you don't want; the app works without them.                                      |
| `DOCKER_SOCKET`             | `/var/run/docker.sock` | Docker or Podman API socket that engines are created through.                                                    |
| `ENGINE_MEMORY_CACHE_MB`    | `128`                  | Stream data each engine keeps in memory. An engine uses about this plus 150 MB.                                  |
| `ENGINE_MEMORY_MB`          | `512`                  | Memory limit per engine. The controller refuses one too small for the cache and names the minimum.               |
| `ENGINE_CACHE_DIR`          | empty                  | A folder for the engines' cache, on an SSD and never an SD card: [Cache on disk](#cache-on-disk).                |
| `PREVIEW_MODE`              | `video`                | `keyframes` makes previews much cheaper. Use it on a Raspberry Pi.                                               |
| `LOW_CPU_PREVIEWS`          | `false`                | `true` shows thumbnails only in the tiles, on every screen: the cheapest previews, whatever `PREVIEW_MODE` says. |
| `PATH_STRATEGY`             | `sticky-best`          | `sticky-best` moves a stream only when its path fails. `round-robin` spreads streams over the paths that are up. |
| `STALE_SOURCE_SECONDS`      | `60`                   | A broadcast whose live edge doesn't move for this long counts as stopped: its stream waits for it.               |
| `ACESWARM_ENGINES_INTERNAL` | `false`                | Set to `true` on Podman. The UI says when it doesn't suit Docker or Podman.                                      |
| `HLS_TMPFS_SIZE`            | `1g`                   | Memory for the video the transcoder serves: about 45 MB per 8 Mbit/s stream. An older `.env` has `512m`.         |

### Raspberry Pi 5

- The arm64 engine is the Android build of Acestream. It needs a kernel with 4 KB memory pages. Add `kernel=kernel8.img` to `/boot/firmware/config.txt` and reboot. `getconf PAGESIZE` should then print `4096`.
- The Pi has no hardware H.264 decoder for previews, so set `PREVIEW_MODE=keyframes`. To save the most, set `LOW_CPU_PREVIEWS=true`: the tiles then only show thumbnails, and **Live video** is greyed out under **Settings**. Both decode only the key frames of an H.264 broadcast (one that is re-encoded is decoded in full). A broadcast whose key frames ffmpeg can't use (no IDR frames and no recovery points, as with some open GOPs and intra refresh) gives them nothing to decode: after about 45 seconds of data without a picture, the transcoder decodes every frame of that stream, which costs more CPU (and with `LOW_CPU_PREVIEWS` still makes no live preview), and logs `key frames only decoding gave no frame`. The dashboard's **Key frames only or every frame** timeline shows which streams decode key frames only and which switched.
- In Normal [mode](#modes), streams nobody watches share one engine per network path, so a Pi can run many of them. Each stream someone watches gets an engine of its own, and with WireGuard profiles one on every other path too ([hot standby](#hot-standby)): set `STANDBY_MAX_PATHS=1` to keep those to one.
- **Hyperactive mode** gives every stream that, so streams × paths engines. On a Pi with many streams, leave it off, or set `ALLOW_HYPERACTIVE_MODE=false` so that nobody can turn it on. Standbys start when streams start, up to `STANDBY_START_CONCURRENCY_MAX` (10) at once: lower it when the Pi starts many streams together.
- An engine levels off at about its cache plus 150 MB, about 275 MB with the default settings. The Pi's arm64 engine behaved like the x86 one in testing, so an 8 GB Pi has room for several streams with their own engines. The dashboard shows how much each engine really uses.
- To use less memory, lower `ENGINE_MEMORY_CACHE_MB`: with 50, the arm64 engine stayed at about 175 MB in testing. [Cache on disk](#cache-on-disk) also works on a Pi, with a workaround for its engine: see there.

### Cache on disk

By default an engine keeps the last minutes of its stream in memory, and grows to 250 to 275 MB with the default settings. `ENGINE_CACHE_DIR` moves that cache to a folder on disk, which leaves an engine at about 140 MB:

```sh
mkdir -p /mnt/ssd/aceswarm-cache
```

```sh
ENGINE_CACHE_DIR=/mnt/ssd/aceswarm-cache
```

- **arm64 (a Raspberry Pi).** The arm64 engine is the Android build. When it starts it picks its cache type from the machine's memory, and in testing it kept the stream in memory whatever the options said. So Ace Swarm runs it through `engine/arm64-shim.py`, which answers the disk-space calls the Android bridge lacks, and which shows the engine 512 MB of memory while `ENGINE_CACHE_DIR` is set, so that it picks the disk. The engine then sees less memory than the machine has, for its whole run. The dashboard shows what it really uses.
- **Do not use an SD card location.** Every stream is written to the folder for as long as it runs, at the stream's bitrate: an 8 Mbit/s stream writes 1 MB a second, about 86 GB a day. That wears out SD cards and USB sticks. Use an SSD or a hard disk. A folder that lives in memory (tmpfs) saves nothing.
- **Make the folder yourself, for this alone.** Ace Swarm does not make it: a disk that is not mounted then gives an error instead of streams filling the disk underneath. The user Docker or Podman runs as has to be able to write to it, and the folder has to let other users in, because engines run as a user of their own: mode 755, which `mkdir` gives it on most systems (`chmod 755 <folder>`). Its filesystem has to keep Linux owners and permissions (not FAT or exFAT). With SELinux, label it for containers (`chcon -t container_file_t <folder>`).
- **Each engine keeps at most `ENGINE_DISK_CACHE_MB` (256).** It makes a folder of its own, and once that is full it writes over its oldest data. Count the size for every engine: one per network path, which keeps at least 50 MB for each of its streams, and one for each stream someone watches and each of its hot standbys; in Hyperactive mode, one per stream and one per hot standby. The folder of an engine that is gone is removed when the next engine starts.
- **It applies to engines started after the change.** Run `docker compose up -d`, then Disable and Enable a stream with an engine of its own, and press **Restart** on one stream of each path that shares one.
- With the cache on disk, `ENGINE_MEMORY_CACHE_MB` no longer matters and `ENGINE_MEMORY_MB` may go down to 256.
- **The overview dashboard shows it.** "Engine disk cache" has what each engine that a stream plays from says its cache on disk holds, against its limit, and "Free space for the disk cache" the room left on the folder's disk.

`.env.example` has the details, and [docs/architecture.md](docs/architecture.md#engine-image) says how it works.

### Podman

Podman works through its Docker-compatible API:

```sh
systemctl --user enable --now podman.socket
```

Then set these in `.env`:

```sh
DOCKER_SOCKET=/run/user/<uid>/podman/podman.sock
ACESWARM_ENGINES_INTERNAL=true
```

Without `ACESWARM_ENGINES_INTERNAL=true`, streams may not start on Podman (and with `true` on Docker they don't). The controller notices: the UI shows a warning above the streams, and the controller's log has the same error. The value takes effect when the engines network is made again: run `docker compose down`, then `docker compose up -d`.

Rootless Podman and rootless Docker can't load kernel modules. Load `wireguard` on the host (for example in `/etc/modules-load.d/`), or the gateway falls back to the slower `wireguard-go`.

Rootless Podman sends the gateway's ping probes out through unprivileged ICMP sockets, which the host only allows for the groups in `net.ipv4.ping_group_range`. If `sysctl net.ipv4.ping_group_range` prints `1 0` (no group), every path stays down and streams wait with "no network path is up". Allow your group, for example every group:

```sh
echo 'net.ipv4.ping_group_range = 0 2147483647' | sudo tee /etc/sysctl.d/90-ping-group.conf
sudo sysctl --system
```

On Ubuntu 26.04, `docker compose down` may end with `rootless netns: kill network process: permission denied`: the AppArmor profile Ubuntu ships for `pasta` doesn't let Podman stop it ([Ubuntu bug 2154379](https://bugs.launchpad.net/ubuntu/+source/passt/+bug/2154379)). Compose then quits early: the last container stays behind (stopped), and so do the stack's networks and, with `-v`, its volumes. The next `docker compose up` still starts the stack.

## WireGuard

Open **Network** and upload a WireGuard `.conf` file, or paste its contents.

- The gateway brings the tunnel up itself.
- Only the interface and peer keys are used. Hooks such as `PostUp` are rejected, because they would run commands.
- Profiles are stored in a volume that only Ace Swarm can read.

The gateway pings through every path and scores it. With `sticky-best`, a stream stays on its path until recovery needs to move it. It then moves to the best path, starting a new engine before stopping the old one so the picture isn't interrupted.

The gateway fails closed: an engine without an assigned path can't reach the internet at all, so a stream on a VPN never leaks out the direct connection. Engines also can't reach the host, its published ports, the LAN or a VPN's private addresses, so keep `ENGINE_DNS` on public resolvers: with a LAN resolver or a VPN's private one, engines can't resolve anything and no stream starts.

### WireGuard only

Turn on **WireGuard only** under **Network** to stop using the direct connection altogether.

- It needs at least one profile. The switch stays greyed out until you add one, and the last profile can't be removed while it is on.
- Streams on the direct path move to a WireGuard path right away. New streams only start on WireGuard.
- If every WireGuard path is down, new streams wait and say so, and streams already on WireGuard keep recovering there. None fall back to the direct connection.
- The gateway enforces it too: it refuses to route any engine through the direct connection.
- While it is on, the top bar counts only the WireGuard paths, since streams may not use the direct one, and **Network** shows the direct path as Off.
- Engines on a WireGuard path send all their internet traffic through the tunnel, DNS lookups included.
- Turning it off allows the direct connection again. Streams stay on their current path until they have a reason to move.

## Modes

Ace Swarm decides by itself which engines each stream gets, so that the streams nobody watches cost little, and stops them all when nobody watches anything. It has three modes.

**Normal** is the mode it starts in.

- **A stream someone watches runs in full:** it has an engine of its own, and a [hot standby](#hot-standby) on each other network path. Someone watches it while they show it full screen in the page, or play it in an [external player](#external-players) or an [IPTV app](#iptv-apps). See [Who is watching](#who-is-watching).
- **The others share one engine per network path**, with no standby: one engine for the direct connection, and one for each WireGuard profile in use. That needs much less memory and download. See [Shared engines](#shared-engines).
- **A stream keeps its picture when it moves.** A stream that someone opens plays from its path's shared engine at once. Its own engine and its standbys start meanwhile, and it moves to its own engine once that delivers its video, which takes the 10–30 seconds a new engine needs to find peers. A minute after its last viewer left, it moves back to the shared engine the same way, and its standbys go.

**Hyperactive** runs every stream in full, as if someone watched them all. Every stream then has an engine of its own and fails over to a standby within seconds, which takes much more memory and download.

- **Turn on**, at the bottom of **Settings**, starts it, and says **On** while it is on. Nothing in the page turns it off: Ace Swarm goes back to Normal once nobody pressed the button for `HIPERACTIVE_TIMEOUT` minutes (10). Pressing it while it is on starts that time over. `HYPERACTIVE_TIMEOUT` works too.
- `HIPERACTIVE_TIMEOUT=0` keeps it on until it is turned off through the API: `PATCH /api/settings` with `{"mode":"normal"}`.
- `ALLOW_HYPERACTIVE_MODE=false` greys the button out, and the controller refuses Hyperactive mode. If it was on, Ace Swarm goes back to Normal.

**Asleep** runs no engine at all, so nothing can be watched. Ace Swarm falls asleep once nobody watched a stream in Normal mode for `NORMAL_TIMEOUT` minutes (20), and `NORMAL_TIMEOUT=0` keeps it awake (a restart with it wakes Ace Swarm up). A night asleep is no outage on the dashboard: the "Delivering new frames" timeline shows it as "Asleep".

- **The page shows a sleeping screen** over the whole window, with a single **Wake up** button. Waking up goes to Normal. The streams start again from scratch, so it may take 2–3 minutes before they show images.
- **An external player or IPTV app wakes it** when it asks for a stream's playlist, and that stream starts as a watched one. Downloading the [IPTV playlist](#iptv-apps) doesn't wake it, since the app only lists the streams then. Until the stream's video is ready, the player gets the [waiting picture](#external-players).
- **Through the API**, `POST /api/wake` wakes it up as **Wake up** does. `PATCH /api/settings` with `{"mode":"normal"}` wakes it up too, and `{"mode":"hyperactive"}` wakes it straight into Hyperactive. The API refuses `{"mode":"asleep"}`: nothing but the time puts Ace Swarm to sleep.
- **While it is asleep**, the streams keep their settings and their place in the page, and every engine is gone, the shared ones too.

The mode, and the time Hyperactive has left, are kept across restarts, so Ace Swarm stays asleep through a restart too. A new install starts in Normal, and so does an update from a version that had the **One engine per path** and **Hot standby on other paths** switches. A restart doesn't cut a stream that runs on an engine of its own: the controller takes the engine over, and gives the page or player that watches it two and a half minutes to say so again (`VIEWER_PING_SECONDS` times 2.5). After that, a stream nobody watches moves to the shared engine, keeping its picture. The dashboard's **Mode** timeline, in the "Viewers" row, shows which mode Ace Swarm was in, and **Mode changes in range** why it changed.

### Shared engines

- **One stream failing leaves the engine alone.** Restarting a shared engine would interrupt every stream on it, so a failing stream only restarts its own session, and moves to another path if that doesn't help.
- **The engine is replaced when:**
  - a stream someone just opened fails before it moved to an engine of its own,
  - more than `SHARED_ENGINE_MAX_FAILURES` (2) of its streams fail within `SHARED_ENGINE_FAILURE_WINDOW_SECONDS` (60),
  - every stream on it is failing, or
  - it stopped answering.

  Only streams that had played from the engine count, since a broadcast that is down fails on any engine. Apart from **Restart**, it is replaced at most once per failure window.

- **Replacing is make-before-break.** A new engine starts on the same path, and each stream moves over once the new engine delivers its video. The old engine goes once its last stream left.
- **It needs about the same memory as one stream's engine.** The `ENGINE_MEMORY_CACHE_MB` cap is per engine, not per stream: in testing with a 512 MB cache, an engine playing two streams levelled off at 674 MB, against 662 MB for one. It fills its cache sooner, though. Watch the "Engines" dashboard row. After changing `ENGINE_MEMORY_CACHE_MB` or `ENGINE_MEMORY_MB`, run `docker compose up -d`, then press **Restart** on one stream of each path to replace its engine with one that uses them.
- **Peer counts are shared too.** The engine reports connected peers per stream, but the peers sending data and their countries come from the engine's connections, so every stream on it shows the same ones. The tile says so: "8 connected · 40 sending on the shared engine".

### Who is watching

The player tells Ace Swarm which stream it shows full screen, right away and then every `VIEWER_PING_SECONDS` (60). That is how Ace Swarm knows which streams to run in full in Normal [mode](#modes), and when to fall asleep. A page in a tab or window that is hidden reports nothing, so a stream left playing there for `NORMAL_TIMEOUT` minutes stops when Ace Swarm falls asleep. Each page load makes up a random viewer id and keeps it only in memory: there are no cookies and nothing is stored in the browser, so every visit is a new viewer. The "Viewers" dashboard row shows who watches what, with a rough guess of the device (such as "Chrome on TV").

A player outside the page, such as VLC, reports nothing itself. It counts while it asks for the stream's playlist, and for 30 seconds after its last request. It gets a random viewer id too, and shows by its name, such as "VLC". See [External players](#external-players).

## External players

**Open in external player**, in the full screen player, hands the stream to a player outside the browser, such as VLC.

- **On Android** (phones, tablets and TVs) the page asks the system to open the stream in an installed player. This hasn't been tried on a real Android device yet: where no player opens, use **Copy link**.
- **Elsewhere** the browser downloads a small `.m3u` file named after the stream. Open it from the browser's downloads. A browser in full screen doesn't show them, so the player names the file and says where it is; leave full screen to get to it. Where a browser can't download a file, which a TV's browser may not, there is nothing to open: type the address the player shows into the other player, or go back with **Watch here again**.
- **The page stops its own video at once**, so that only one player decodes the stream and plays its sound. **Watch here again** plays it in the page again. For a second after either, **Open in external player**, **Watch here again** and **Copy link** ignore another press, so that a double click or a second press of OK doesn't undo the first.
- **Copy link**, next to it, copies the stream's address, for a browser that can't hand the stream over: open the address in the player as a network stream. Where the browser doesn't let the page copy, the player shows the address under the stream's name for two minutes instead, to write it down. Once the stream is handed over, the player shows the address too.
- **External players have an address of their own**, `/hls/<stream id>/external/index.m3u8`, which the button and **Copy link** give out. Whoever plays it counts under [Who is watching](#who-is-watching). Two players of the same kind that play the same stream and reach Ace Swarm from one address count as one: two on one computer, or any two where Ace Swarm sees one address for everybody, as it does behind a reverse proxy, and with a container runtime that forwards published ports from an address of its own (rootless Podman does).
- **External players get every audio track of the broadcast**, as it is: surround sound and other languages, to choose in the player's audio menu. The tracks come behind the stereo track that browsers play, in the same stream, and copying them takes no CPU. There are no subtitles. A track that a broadcast lists but never sends is left out. `ORIGINAL_AUDIO_TRACKS=false` in `.env` leaves the stereo track alone. Use it where a browser has trouble with a stream of several audio tracks (Chromium has none; a TV's browser hasn't been tried). A track that stops in the middle of a broadcast makes the stream's video come 2 seconds later, in the page too (4 seconds where Ace Swarm re-encodes the video). One that sends nothing for 5 seconds is left out from then on, so that it can't disturb the picture when it comes back, and is there again the next time the stream starts over.
- **Original video**, for a broadcast that is not H.264 (HEVC, say). Ace Swarm re-encodes such a broadcast for browsers, and also keeps it as it is at a second address, `/hls/<stream id>/original/index.m3u8`, with its audio tracks. The player of such a stream has one more button, **Original video: off**. Turned on, **Open in external player** and **Copy link** give out that address, for a player that can play the broadcast's video. The choice holds until the page is loaded again. Turned off, they give out the address every player can play, as the [IPTV playlist](#iptv-apps) always does.
  - The "Waiting for video" picture (see below) is H.264 at that address too. VLC shows it and goes back to the broadcast. mpv, and other players built on ffmpeg, hold the broadcast's last picture while the waiting picture is due and go on once the video is back. One of those that opens the address while the waiting picture shows stays on it: open the address once the stream plays, or open it again.
  - A stream that is H.264 has the address too, with the same video as the first. So a player keeps playing where a broadcast changes its codec mid-stream: VLC follows the change, and players built on ffmpeg lose the picture until it changes back.
  - It takes room in `HLS_TMPFS_SIZE`: the broadcast's newest twenty segments once more, which is 40 seconds of it, and more where its key frames are more than 2 seconds apart (100 seconds with a key frame every 5). `ORIGINAL_VIDEO=false` in `.env` turns it off.
- **While a stream has no video, an external player shows a picture that says "Waiting for video"**, without sound, and goes on with the video by itself once there is some. The page's player waits when a stream stops; other players give up, some within 10 seconds. So their playlist never stops: it has the picture from the moment the stream is enabled until its first video, whenever no new video came for about 5 seconds (longer for a broadcast whose key frames are far apart), and for as long as the stream waits for its broadcast. The picture can also show during a short pause that the player would have played through from what it had buffered, and it stays until the stream has made up for what it missed: a second or so where the stream sends that at once, a few seconds where a few seconds of its data were lost, longer where it sends what it missed faster than it plays, about 10 seconds where the stream goes on without it, and for as long as it comes slower than it plays. Video that comes late for the time the picture showed is left out for external players, which go on with the stream's newest video, where the page's player shows what the stream missed. A stream whose video always comes in lots more than 5 seconds apart therefore shows the picture between the lots and only part of its video in an external player, though it plays without a break in the page. The dashboard counts how often the picture took the place of a stream's video (**Waiting picture shown in range**): a count that keeps going up while an external player plays a stream that plays well in the page is such a stream.
- **A restart of Ace Swarm still ends an external player**, and so does disabling the stream. In VLC, turn **Loop** on and it opens the stream again by itself.

### IPTV apps

**IPTV**, above **Settings**, gives out one playlist with every enabled stream, for an IPTV app such as TiviMate or Kodi, or for a player such as VLC. It is an M3U playlist: each stream's name, and its address for external players. So a stream plays in the app as said above: whoever plays it counts under [Who is watching](#who-is-watching), and sees the "Waiting for video" picture while the stream has no video.

- **Give the app the address**, `http://<host>:8080/iptv.m3u8`, as a playlist from an address, which many apps call an M3U URL. **IPTV** shows it, at the address you opened the page at, to copy or to read off the screen and type. Ace Swarm makes the playlist anew each time it is asked for, so the app follows the streams: when it loads the playlist again, it gets the streams you added, renamed or enabled, and no longer the ones you removed or disabled. When it loads it again is up to the app: usually when it starts, every so often, and when you tell it to.
- **Download file** saves the same playlist as `aceswarm.m3u8`, for an app that only takes a file. A file doesn't change: download it again after you add, remove, enable or disable a stream.
- **Only enabled streams are in it.** A disabled stream has nothing to play, so it leaves the playlist, and it is back, at the same address, once you enable it. An app still lists a stream that left until it loads the playlist again, and can't play it.
- **Each stream's address starts as the playlist's own did.** The streams are at the host and port the app asked for the playlist at (for the file, the ones of the page). So open the page at an address the app's device can reach: at `localhost`, the playlist only works on the server itself, and **IPTV** says so. Behind a reverse proxy, Ace Swarm only knows what the proxy passes on, and not every proxy does unless it is told to: it has to keep the `Host` header as the app sent it, port included, or send that as `X-Forwarded-Host`, and to send `X-Forwarded-Proto` where it adds HTTPS. In nginx, that is `proxy_set_header Host $http_host;` and `proxy_set_header X-Forwarded-Proto $scheme;`. If the streams in the playlist are at another host, port or scheme than the playlist's own address, this is what is missing.
- **Names.** A double quote in a stream's name is a single one in the playlist. VLC lists a stream whose name has a comma or " - " in it by what follows that, here as in any playlist: it takes what comes before for an artist.
- The playlist has no channel logos, numbers or programme guide. It was tried with VLC 3.0.20 and mpv 0.37, and not yet in an IPTV app.

## Hot standby

With more than one network path (add a WireGuard profile), a stream that runs in full keeps a standby on each other path it may use: an engine of its own there. In Normal [mode](#modes) that is a stream someone watches, from the moment they open it; in Hyperactive mode every stream, from its start. The transcoder reads each standby and throws the data away, so the engine keeps downloading the stream from its peers as if someone watched it. A standby is _hot_ while video keeps coming: the transcoder checks that the data is MPEG-TS, and about once a minute that ffmpeg decodes its video.

- **Failing over takes seconds.** When no new video came for `STANDBY_FAILOVER_SECONDS` (8) and a standby is hot, the stream moves to it make-before-break, before it even counts as stalled. A stalled stream also tries a hot standby before the recovery steps above. The path it left gets a standby again: the engine it played from, when it was one of its own.
- **A standby also helps without a failover.** Engines on the host can swap pieces over the engines' network, so a stream whose path loses its peers may go on playing, fed by its standby on another path.
- **Path moves use the standbys too.** When recovery moves a stream to another path, it moves to the standby there, even one that is still warming up.
- **A healthy stream never moves**, unless you chose a [favourite path](#favourite-path). Standbys only take over when the stream's own engine or path fails, or win the race at its start, and they keep their paths when path scores change, since a standby that moves starts again from no peers.
- **Standbys that bring no video start again**, and go after three tries; their path gets a new one later, but not after three rounds of that, until the path goes down or the stream moves. A standby whose path is down stays two minutes in case the path comes back. The stream's **Standby** figure (the player's overlay, and its tile when it has one standby) says why one is not hot when the controller knows, such as "mullvad-de (warming up: ffmpeg decoded no video from it)", and keeps a path that lost its standbys as "failed" (within `STANDBY_MAX_PATHS`, while standbys are wanted), with "gave up" once it gets no more.
- **They race the start.** A stream's standbys start while its own session opens, so when its path can't load the stream (the engine takes up to 90 seconds to give up there), a standby on another path is already warming up. A standby that delivers first wins: once one is hot before the stream's own session brings video, the stream starts from the standby, and its own engine becomes the standby on its path. Since the stream then stays there, one on a lower path than the best one that has a standby only wins once it has delivered steadily for `FAVOURITE_PATH_STABLE_SECONDS` (20): a better path a few seconds behind still gets the stream. That is a start, not a recovery or a path switch. A stream that played since it started doesn't race when it opens its session again: its failover takes a hot standby instead.
- **Only for streams that play or start.** A stream that hasn't had video for ten minutes (a broadcast that is off), or never had any in the ten minutes since it started, keeps no standbys; they start again once it plays.
- **It costs resources.** Each standby is one more engine, downloading the stream all the time. Set `STANDBY_MAX_PATHS` to keep standbys only on each stream's best few other paths. At most `STANDBY_START_CONCURRENCY_MAX` (10) standbys start at once, across all streams; lower it on a small machine that starts many streams together, as Hyperactive mode or a restart of the stack in it does.

The stream's tile and the player's overlay show its standbys and whether they are hot. **Network** counts the standbys that pull through each path next to its streams.

## Favourite path

Streams are sticky: each stays on its network path until that fails, so after an outage they can end up spread over paths you would not have picked. Under **Settings**, **Favourite path** names the one every stream should play on: the direct connection or a WireGuard profile. **None** takes the choice back, and streams stay where they are.

- **A stream moves once it is stable there.** A stream on another path keeps its [hot standby](#hot-standby) on the favourite path, and moves to it once that standby was hot for `FAVOURITE_PATH_STABLE_SECONDS` (20) without a break. The move is make-before-break: the stream keeps playing, and it counts as a path switch, not as a recovery. The engine it left becomes the standby on the path it left.
- **It needs hot standby.** Only a standby tells whether the stream plays steadily on the favourite path. So in Normal [mode](#modes), only the streams someone watches move to it, and the others stay where they are.
- **New streams start there.** A stream that starts with no path of its own starts on the favourite when it is up. One that played before starts on the path it used last, and moves from there.
- **A path that is down can be chosen.** The choices show a path no stream can move to in grey, with why: "(down)", "(off)" for the direct connection while **WireGuard only** is on, or "(unknown)" while the network gateway doesn't report it. You can choose it all the same, and streams move once it is back and stable. Until then they stay where they are.
- **A stream can still leave it.** When the favourite path fails a stream, the stream fails over or recovers as usual, and comes back once its standby there is stable again. A failed move waits before the next try, a little longer each time.
- **The favourite gets a standby first.** With `STANDBY_MAX_PATHS` set, the favourite path's standby comes before the others, and a failing stream fails over to it first.
- Removing the favourite's WireGuard profile leaves no favourite.

## Monitoring

| Profile   | Service                                     | Port |
| --------- | ------------------------------------------- | ---- |
| `metrics` | Prometheus, with recording rules and alerts | 9090 |
| `logs`    | Alloy collecting container logs into Loki   | 3100 |
| `grafana` | Grafana with the Ace Swarm dashboards       | 3000 |

Grafana has two dashboards, each with a link to the other at the top:

- **Ace Swarm** shows every stream on one page: stability, viewers, peers, engines, network paths and logs.
- **Ace Swarm streams** has one row for each stream: whether it delivers, its network paths, its peers, its engines' memory, the recovery steps taken, its traffic with each peer and the engines it lost. A stream you add gets its row by itself, and a deleted one keeps it while the time range covers its life. A stream that was disabled for the whole range has none.

Engine containers get a new name with every new engine, so both dashboards draw engines by what they are for (the one a stream plays from, a standby, a path's shared engine) and their network path. A line goes on when an engine replaces another.

Both dashboards show the traffic with each peer, by its address: how much data went each way in the time range, and how fast it goes. The overview adds up every engine a peer is a peer of, for all streams or the ones you choose. A stream's row says which of its engines each peer is a peer of (the one it plays from, a standby, its path's shared engine). The gateway counts this for every address that exchanged at least 16 KiB with an engine, which leaves out trackers and peers that only shook hands, and Prometheus stores a few series for each. They share its storage with everything else: once the stored data reaches `PROMETHEUS_RETENTION_SIZE` (2 GB), Prometheus drops its oldest data of every metric, so streams with many peers can leave all panels with less history than `PROMETHEUS_RETENTION`. Raise `PROMETHEUS_RETENTION_SIZE` if that happens and the disk has room.

Both dashboards also show what each stream's engine says about the stream it plays: how far behind the live edge it serves (the player's stats window says it too, as "Behind live"), whether its session is downloading or buffering, and how much stream data the session downloaded and uploaded in the time range. The overview also shows that per hour, and counts the engines by the version and platform they run.

Engines log at debug level by default (`ENGINE_LOG_LEVEL`), so that what an engine was doing when a stream failed is in its log already, and every line says its level. With the `logs` profile, the overview's **Logs** row shows how many lines and bytes the engines log, by level, their warnings and errors, and every line, with a level filter at the top (**Engine log level**). Each stream's row lists its own engines' warnings and errors. An engine that plays logs about 3 MB an hour at debug on x86_64, and next to nothing at `info`. The arm64 engine logs at debug even without being asked, about 19 MB an hour, more for a stream of higher bitrate; `info` lowers it too. Neither costs measurable CPU or memory. Loki keeps the engines' debug lines for three days (`LOKI_ENGINE_DEBUG_RETENTION`) and everything else for 30 days (`LOKI_RETENTION`). It stores them 6 to 9 times smaller: three days of an engine that plays all the time take about 25 MB on x86_64 and 210 MB on arm64.

Both dashboards also list every engine that was removed, restarted or that exited: when, why, what it was for and how long it had run. The list comes from the controller's log, so it needs the `logs` profile. The overview counts these by reason and shows how long engines last, which needs only the `metrics` profile.

To use an existing Grafana instead:

1. Import both files in [`monitoring/grafana/dashboards`](monitoring/grafana/dashboards).
2. Choose your Prometheus and Loki data sources in their variables.
3. If your Prometheus collects less often than every 15 seconds, set its interval as the scrape interval in the settings of Grafana's Prometheus data source. The bars of "Recovery steps" count with it, and miss steps when it is shorter than the real one.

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

## Security notes

- **Docker access.** Engines are created through [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy), which only exposes the container and image API. That API can still create and remove containers, so treat the controller and the cleanup service, its only clients, as privileged.
  - Rootless Docker or rootless Podman limits what that could reach.
  - A proxy that filters container settings is a possible follow-up.
- **Container privileges.** The controller, the cleanup service and the transcoder run read-only, as non-root, with no capabilities. The gateway keeps only `NET_ADMIN`, `NET_RAW` and `DAC_READ_SEARCH`.
- **Engines are untrusted.** They can't change their routes, and they can't reach the gateway, controller or transcoder directly.
  - Like any device on your network, an engine can still reach the host's published ports (the UI and, when enabled, the monitoring ports), which have no login.
  - Blocking engine-to-host traffic with a host firewall rule is a possible follow-up.
- **No authentication.** Keep the UI on a trusted network. The same goes for the monitoring ports: Prometheus, Loki and Grafana are published on every interface, and Grafana's admin password comes from `GRAFANA_ADMIN_PASSWORD`.
- **Peer addresses.** The controller's `/metrics` lists the address of every peer its engines exchanged at least 16 KiB with, and Prometheus keeps them for as long as it keeps everything else (`PROMETHEUS_RETENTION`, 90 days, or less once `PROMETHEUS_RETENTION_SIZE` is reached). The UI and its API show countries only.

## Development

You need Node.js 26.13 or later and Docker.

```sh
npm ci
npm run check            # typecheck, lint, format check, unit tests
pipx install pre-commit && pre-commit install
```

- **End-to-end tests use real engines, no mocks.** They run on seven GitHub runners: five of them run AceSwarm with real Acestream engines (the suite is split in two halves, each on its own runner for Docker and for Podman, plus the arm64 runner), one makes real broadcasts of dummy streams, and one is a real WireGuard server. They run on every pull request, and on any branch with "Run workflow" in the E2E workflow. They don't run on one machine. See [e2e/README.md](e2e/README.md), which also has diagrams.
- **Unit tests use small fakes** (Docker client, iptables, clock) to test logic without Docker.
- **Releases.** One version for the whole repository, in `package.json`. A pushed tag `vX.Y.Z` builds and publishes every image with it and creates the GitHub release: see [RELEASING.md](RELEASING.md). `main`'s images are `edge`.
- **Dependencies.** Renovate keeps dependencies current and waits until a release is 30 days old. TypeScript stays on 6.0 until typescript-eslint supports newer versions. npm is the one that comes with Node.js: `packageManager` in package.json names it, and CI fails when a Node.js update brings another npm until the field is set to it in the same pull request.

## Credits

- Peer locations use the free [DB-IP](https://db-ip.com) IP to Country Lite database ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
- The engine images build on [martinbjeldbak/acestream-http-proxy](https://github.com/martinbjeldbak/acestream-http-proxy) (x86_64) and [jopsis/acestream](https://hub.docker.com/r/jopsis/acestream) (arm64).

## License

Ace Swarm is free software, released under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). You can use, study, change and share it. If you run a changed version for other people over a network, the license asks you to offer them the source code of that version (section 13).
