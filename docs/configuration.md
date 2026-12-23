# Configuration

All settings live in `.env`. [`.env.example`](../.env.example) explains each one. The most important are:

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
| `HLS_TMPFS_SIZE`            | `1g`                   | Memory for the video the transcoder serves: about 45 MB per 8 Mbit/s stream.                                     |

## Versions and builds

- **A release:** every release has a tag, `vX.Y.Z`, and images for x86_64 and arm64 with its version. A checkout of the tag runs that release's images. Leave `ACESWARM_VERSION` unset in `.env`: the parts of Ace Swarm (the controller with the UI, the transcoder, the network gateway and the engine) only work with parts of the same version.
- **The newest build of `main`:** stay on `main` instead of checking out a tag, and set `ACESWARM_VERSION=edge` in `.env`. It is ahead of the releases. To update it, run `git pull` and then the same `docker compose` commands. To go to a release, remove the setting again.
- **Your own build:** run `docker compose --profile build build` in place of the two `pull` commands of the [Quick start](../README.md#quick-start).

`docker compose --profile build pull engine` pulls the engine's image. The controller only pulls it by itself when it has no image of that name, so without this command one that is there already, such as a locally built engine or an older `edge` one, would stay.

An update replaces Ace Swarm's containers except the engines, so streams stop for a short time and start again by themselves. A running engine goes on with its image until the controller replaces it with a new one. When the old engines must not run on, the release's notes tell you to run `docker compose down` first.

The bottom of Ace Swarm's page shows the version it runs, and the top warns when its parts run different versions, as after an update of only some of them.

Versions follow [semantic versioning](https://semver.org): a new major version can need you to change your settings, a minor version adds features, and a patch only fixes. Before 1.0.0, a minor version can need that too. [RELEASING.md](../RELEASING.md) says how releases are made.

## Raspberry Pi 5

- The arm64 engine is the Android build of Acestream. It needs a kernel with 4 KB memory pages. Add `kernel=kernel8.img` to `/boot/firmware/config.txt` and reboot. `getconf PAGESIZE` should then print `4096`.
- The Pi has no hardware H.264 decoder for previews, so set `PREVIEW_MODE=keyframes`. To save the most, set `LOW_CPU_PREVIEWS=true`: the tiles then only show thumbnails, and **Live video** is greyed out under **Settings**. Both decode only the key frames of a broadcast whose full stream is copied: an H.264 one, or one in another codec while nobody watches it. One that is re-encoded, while someone watches it, is decoded in full. A broadcast whose key frames ffmpeg can't use (no IDR frames and no recovery points, as with some open GOPs and intra refresh) gives them nothing to decode: after about 45 seconds of data without a picture, the transcoder decodes every frame of that stream, which costs more CPU (and with `LOW_CPU_PREVIEWS` still makes no live preview), and logs `key frames only decoding gave no frame`. The dashboard's **Key frames only or every frame** timeline shows which streams decode key frames only and which switched.
- In Normal [mode](modes.md), streams nobody watches share one engine per network path, so a Pi can run many of them. Each stream someone watches gets an engine of its own, and with WireGuard profiles one on every other path too ([hot standby](hot-standby.md#hot-standby)): set `STANDBY_MAX_PATHS=1` to keep those to one.
- **Hyperactive mode** gives every stream that, so streams × paths engines. On a Pi with many streams, leave it off, or set `ALLOW_HYPERACTIVE_MODE=false` so that nobody can turn it on. Standbys start when streams start, up to `STANDBY_START_CONCURRENCY_MAX` (10) at once: lower it when the Pi starts many streams together.
- An engine levels off at about its cache plus 150 MB, about 275 MB with the default settings. The Pi's arm64 engine behaved like the x86 one in testing, so an 8 GB Pi has room for several streams with their own engines. The dashboard shows how much each engine really uses.
- To use less memory, lower `ENGINE_MEMORY_CACHE_MB`: with 50, the arm64 engine stayed at about 175 MB in testing. [Cache on disk](#cache-on-disk) also works on a Pi, with a workaround for its engine: see there.

## Cache on disk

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

[`.env.example`](../.env.example) has the details, and [Engines](architecture/engines.md#engine-image) says how it works.

## Podman

The commands in the guides start with `docker`. The `podman-docker` package makes that run Podman, which still needs Docker Compose (on Ubuntu, the package `docker-compose-v2`).

Ace Swarm uses Podman through its Docker-compatible API:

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
