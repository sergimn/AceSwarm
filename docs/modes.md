# Modes

Ace Swarm decides by itself which engines each stream gets, so that the streams nobody watches cost little, and stops them all when nobody watches anything. It has three modes.

**Normal** is the mode it starts in.

- **A stream someone watches runs in full:** it has an engine of its own, and a [hot standby](hot-standby.md#hot-standby) on each other network path. Someone watches it while they show it full screen in the page, or play it in an [external player](external-players.md) or an [IPTV app](external-players.md#iptv-apps). See [Who is watching](#who-is-watching).
- **The others share one engine per network path**, with no standby: one engine for the direct connection, and one for each WireGuard profile in use. That needs much less memory and download. See [Shared engines](#shared-engines).
- **Only a stream that runs in full is re-encoded.** A broadcast that is not H.264 (HEVC, say) must be re-encoded for browsers, which takes a few CPU cores while it plays. Ace Swarm does that only while the stream runs in full, and copies it as it is otherwise, which costs next to nothing. The tiles show it as ever, except with `PREVIEW_MODE=keyframes` or `LOW_CPU_PREVIEWS`, where its preview then shows key frames only, as an H.264 stream's does. Someone who opens such a stream waits a few seconds more for its picture, the time the re-encoding needs to start, and so does an external player, which shows the "Waiting for video" picture meanwhile. A page that plays it while hidden (a background tab, picture in picture) counts as nobody watching, but its player keeps getting the re-encoded picture.
- **A stream keeps its picture when it moves.** A stream that someone opens plays from its path's shared engine at once. Its own engine and its standbys start meanwhile, and it moves to its own engine once that delivers its video, which takes the 10–30 seconds a new engine needs to find peers. A minute after its last viewer left, it moves back to the shared engine the same way, and its standbys go.

**Hyperactive** runs every stream in full, as if someone watched them all. Every stream then has an engine of its own and fails over to a standby within seconds, which takes much more memory and download. Every broadcast that is not H.264 is re-encoded too, so it opens at once, which takes much more CPU.

- **Turn on**, at the bottom of **Settings**, starts it, and says **On** while it is on. Nothing in the page turns it off: Ace Swarm goes back to Normal once nobody pressed the button for `HIPERACTIVE_TIMEOUT` minutes (10). Pressing it while it is on starts that time over. `HYPERACTIVE_TIMEOUT` works too.
- `HIPERACTIVE_TIMEOUT=0` keeps it on until it is turned off through the API: `PATCH /api/settings` with `{"mode":"normal"}`.
- `ALLOW_HYPERACTIVE_MODE=false` greys the button out, and the controller refuses Hyperactive mode. If it was on, Ace Swarm goes back to Normal.

**Asleep** runs no engine at all, so nothing can be watched. Ace Swarm falls asleep once nobody watched a stream in Normal mode for `NORMAL_TIMEOUT` minutes (20), and `NORMAL_TIMEOUT=0` keeps it awake (a restart with it wakes Ace Swarm up). A night asleep is no outage on the dashboard: the "Delivering new frames" timeline shows it as "Asleep".

- **The page shows a sleeping screen** over the whole window, with a single **Wake up** button. Waking up goes to Normal. The streams start again from scratch, so it may take 2–3 minutes before they show images.
- **An external player or IPTV app wakes it** when it asks for a stream's playlist, and that stream starts as a watched one. Downloading the [IPTV playlist](external-players.md#iptv-apps) doesn't wake it, since the app only lists the streams then. Until the stream's video is ready, the player gets the [waiting picture](external-players.md).
- **Through the API**, `POST /api/wake` wakes it up as **Wake up** does. `PATCH /api/settings` with `{"mode":"normal"}` wakes it up too, and `{"mode":"hyperactive"}` wakes it straight into Hyperactive. The API refuses `{"mode":"asleep"}`: nothing but the time puts Ace Swarm to sleep.
- **While it is asleep**, the streams keep their settings and their place in the page, and every engine is gone, the shared ones too.

The mode, and the time Hyperactive has left, are kept across restarts, so Ace Swarm stays asleep through a restart too. A new install starts in Normal, and so does an update from a version that had the **One engine per path** and **Hot standby on other paths** switches. A restart doesn't cut a stream that runs on an engine of its own: the controller takes the engine over, and gives the page or player that watches it two and a half minutes to say so again (`VIEWER_PING_SECONDS` times 2.5). After that, a stream nobody watches moves to the shared engine, keeping its picture. The dashboard's **Mode** timeline, in the "Viewers" row, shows which mode Ace Swarm was in, and **Mode changes in range** why it changed.

## Shared engines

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

## Who is watching

The player tells Ace Swarm which stream it shows full screen, right away and then every `VIEWER_PING_SECONDS` (60). That is how Ace Swarm knows which streams to run in full in Normal [mode](#modes), and when to fall asleep. A page in a tab or window that is hidden reports nothing, so a stream left playing there for `NORMAL_TIMEOUT` minutes stops when Ace Swarm falls asleep. Each page load makes up a random viewer id and keeps it only in memory: there are no cookies and nothing is stored in the browser, so every visit is a new viewer. The "Viewers" dashboard row shows who watches what, with a rough guess of the device (such as "Chrome on TV").

A player outside the page, such as VLC, reports nothing itself. It counts while it asks for the stream's playlist, and for 30 seconds after its last request. It gets a random viewer id too, and shows by its name, such as "VLC". See [External players](external-players.md).
