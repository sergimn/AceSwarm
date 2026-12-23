# Engines

Which engines run, who shares one, and how the engine image works.

## Modes

The controller's mode (`ActivityModes`) decides which streams **run in full**: on an engine of their own with [hot standbys](standby.md), and re-encoded for browsers where needed. The others play from their path's [shared engine](#shared-engines). [Modes](../modes.md) explains them for users. Each supervisor asks on every check, so a change takes effect on the stream's next one.

- **Normal** (the default). A stream runs in full while someone watches it, and for a minute after its last viewer left, so that going back to the grid for a moment doesn't move it twice.
- **Hyperactive.** Every stream runs in full, until `HYPERACTIVE_TIMEOUT` minutes (10) after the last request for it. 0 means no deadline. `ALLOW_HYPERACTIVE_MODE=false` forbids it.
- **Asleep.** No stream and no engine runs. Normal falls asleep once nobody watched anything for `NORMAL_TIMEOUT` minutes (20; 0 never does). Only time puts it to sleep: the API refuses to.

What isn't obvious:

- **Waking up** goes to Normal. The page's **Wake up** sends `POST /api/wake`, which changes nothing when AceSwarm is awake, so a page that still shows the sleeping screen can't end Hyperactive. A `GET` of a stream's playlist for external players also wakes it, and counts as a viewer first, so that the stream starts in full. The IPTV playlist doesn't, since an app loads it only to list the streams.
- **Saved.** `/data/settings.json` keeps the mode and Hyperactive's deadline, so a restart keeps both.
- **After a controller restart** the viewers are unknown, since they are kept in memory only. A stream whose own engine still runs therefore takes it over and runs in full for `VIEWER_PING_SECONDS` × 2.5, until its viewers had time to report again. Going by the mode alone would remove the engine and cut the picture.

### Viewers

The page's player reports the stream it shows full screen (`POST /api/viewers/<viewer>`) when it opens and every `VIEWER_PING_SECONDS` (60), and reports `null` when it closes or the page is hidden. A viewer that misses two and a half reports no longer counts.

[External players](external-players.md) report nothing, so their playlist requests count: a player asks every few seconds while it plays, and no longer counts 30 seconds after its last request. The page's own playlists never count, since tests and checks by hand fetch them too.

Viewers are throwaway: ids are random and kept in memory, with no cookies and no browser storage. An external player is told apart by a hash of its address and User-Agent that is salted anew at every start. Two alike behind one address count once.

## Shared engines

A stream that doesn't run in full plays from its network path's engine, `<stack>-engine-shared-<path>-<generation>`. An engine plays several streams at once, one session each, which saves an engine's memory for every such stream but one.

- **Taking and leaving.** The first stream on a path starts the engine. Once the last one left, the engine stays for two minutes in Normal mode, so that a stream that comes back finds a warm engine and not one that has to look for peers. In Hyperactive mode nothing comes back, so it goes at once.
- **Moving between kinds.** A stream that starts or stops running in full moves to the other kind of engine on its own path, make-before-break. At most two streams move to an engine of their own at once.
- **Recovery** never restarts the engine, since that would interrupt every other stream on it. The shared engines replace it when:
  - the failing stream is being watched,
  - more than `SHARED_ENGINE_MAX_FAILURES` (2) of its streams failed within `SHARED_ENGINE_FAILURE_WINDOW_SECONDS` (60),
  - a stream reached the [ladder's](streams.md#recovery-ladder) step that restarts the engine, and every other stream on it failed within that time too (so also for a stream alone on its engine),
  - it is gone or doesn't answer, or
  - someone pressed **Restart** on one of its streams.

  For the first two, only streams that had played from the engine count, since a broadcast that is down fails on any engine. For the first three, a path's engine is replaced at most once within that time, and not while the path is down or can't start streams, or while the failing stream waits for its broadcast.

- **Replacing** is make-before-break too. New sessions go to the new engine once it answers, each stream moves on its next check, and the old engine goes with its last stream, or after twice `HANDOVER_TIMEOUT_SECONDS` plus a minute.
- **One session per content.** An engine ends every session of a content when one of them is stopped. So a move that ends on the engine the stream already plays from opens nothing and keeps the session it has. One limit stays: a stream that left a shared engine while its session there still opened stops that session once it has opened, which would end a new one it opened there in between.
- **Peers.** The engine reports connected peers per session, but the gateway only sees the engine's connections. So the "sending" peers and their countries are the engine's, the same for all of its streams, and the UI says so.

## Engine image

`engine/Dockerfile` has no `RUN` steps. It copies a static busybox and the entrypoint onto an upstream engine image:

| Architecture | Base image                            | Engine                                         |
| ------------ | ------------------------------------- | ---------------------------------------------- |
| amd64        | `martinbjeldbak/acestream-http-proxy` | official Linux build 3.2.11                    |
| arm64        | `jopsis/acestream`                    | Android build 3.2.17; needs a 4 KB page kernel |

The entrypoint runs as root only to set the default route through the gateway (`ACESWARM_GATEWAY`) and the DNS servers (`ACESWARM_DNS`), and to make the cache folder when the cache is on disk. It then drops to uid 1000 without capabilities, under `--nnp`, so nothing can regain privileges, and starts the engine.

### The arm64 shim

The arm64 engine is an Android build, and its Linux wrapper lacks things it needs. `engine/arm64-shim.py` runs the engine and fills them in:

- **Host names in socket calls.** Android's C library looks names up through a system service that isn't there. The base image replaces Python's own lookups, but a call such as `sock.connect((name, port))` looks the name up in C and failed for every name. The engine's check whether it is online and its announces to UDP trackers are such calls. The shim looks the name up through the wrapper's resolver and makes the call again. It covers `connect`, `connect_ex` and `sendto`. One more thing works with it: like the x86_64 engine, the arm64 one then reports the state of Acestream's servers to Acestream's analytics.
- **The free space of the cache folder**, which the wrapper doesn't answer.
- **The type of the stream cache.** The engine picks it from the machine's memory and ignores `--live-cache-type disk` on a machine with as much as a Raspberry Pi. While the options ask for disk, the shim makes `/proc/meminfo` show it 512 MB.

### Memory

By default engines keep their cache in memory, capped by `ENGINE_MEMORY_CACHE_MB`, and have a memory limit, `ENGINE_MEMORY_MB`. Without the cap an engine grows for over an hour, to about 1.7 GB. With it, an engine levels off at about the cap plus 150 MB. The controller refuses a limit that leaves less than 256 MB besides the cap, or under which a full cache would set off the 85% memory alert.

Engines don't report how full their memory cache is, so the controller estimates it: the engine's memory above its idle memory, at most the cap. The idle memory is its lowest reading once it has run for 20 seconds, or 145 MiB if that is lower, as for an engine that already had a full cache when the controller restarted.

### Cache on disk

With `ENGINE_CACHE_DIR` set, engines keep their stream cache in that host folder. The controller only mounts it at `/cache` and passes the size on (`ENGINE_DISK_CACHE_MB`). It uses a mount and not a "bind", so that the container runtime refuses a folder that doesn't exist instead of making one on whatever disk is there. The rest happens in the entrypoint, while it is still root:

```mermaid
flowchart TD
  S[Engine container starts] --> D["Remove the folders of engines that are gone:<br/>every /cache/engine-*/ whose lock is free"]
  D --> M["Make /cache/engine-&lt;container&gt;/ and lock<br/>.aceswarm-lock in it for as long as the container runs"]
  M --> E["Make data/ in it, owned by the engine's user, and empty it"]
  E --> R["Drop root and start the engine with<br/>--cache-dir …/data --live-cache-type disk<br/>--disk-cache-limit &lt;bytes&gt; --cache-auto 0"]
```

- **The lock says which engines are alive.** The kernel drops it when the container's last process ends, however it ends, so nothing has to run when an engine goes. Engines clean up after each other, because the controller has no access to the host's files and should not need any. The folders of the last engines stay until the next engine starts.
- **The size cap is the engine's own.** The kernel doesn't enforce it, and engines run third-party software, so the folder belongs on a disk where filling up does no harm. `--cache-auto 0` is what makes the cap count: without it the x86 engine ignored every limit. Several streams on one engine share the cap, with at least 50 MB each.
- **It writes the whole stream to the disk**, about 1 MB a second for an 8 Mbit/s stream.
- **Memory.** The kernel's page cache of the file counts towards the container's limit but is given back under pressure. Docker reports that part separately, and Podman doesn't, so there the dashboard includes it, and a cache much bigger than the default needs a bigger `ENGINE_MEMORY_MB`.
- **When it can't work**, the entrypoint says why in the engine's log and exits with code 78, which the controller turns into the stream's error. The folder has to be writable for the container runtime, let other users in (mode 755) and be on a filesystem that keeps owners and permissions.
