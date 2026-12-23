# Streams

How a stream gets in the list, starts, is watched over and recovers. The controller has one supervisor per enabled stream, and each stream's recovery is independent: restarting one engine never touches the others.

## The stream list

`/data/streams.json` is written atomically (a new file is flushed to the disk, then takes the old one's place), so a crash or a power cut leaves one or the other.

Streams are added one at a time (`POST /api/streams`) or as a pasted list (`POST /api/streams/bulk`, **Add several at once** in the UI). Every line of a list is searched for an identifier, and whatever else is on the line is ignored. In an M3U playlist, lines that start with `#` are skipped, so streams that were commented out stay out. The answer has a result for each entry (`added`, `duplicate` or `invalid`), and one bad line doesn't keep the others from being added.

A stream added without a name takes the broadcast's own title once an engine tells it. A name someone gave it is never replaced.

### Stream IDs

Acestream has two IDs for a broadcast, a content ID and an infohash. Both are 40 hex characters, and nothing about a bare one tells which it is. AceSwarm takes either, and knows a stream only by its infohash. The first 10 characters of it are the stream's ID everywhere: in the player's stats window, the metrics, the logs, the names of its engines and the addresses of its playlists.

It is the infohash because every engine knows the infohash of what it plays, while the content ID always takes a lookup. The content ID is computed from the broadcast's transport file, so it stands for one infohash for good, and nothing is lost by dropping it.

A magnet link or an engine URL with `infohash=` says that it has an infohash, and such a stream starts at once. Anything else is looked up first (`infohash-lookup.ts`): the controller asks an engine for the value as a content ID and as an infohash at once, since only the right one is found.

- It asks the shared engine of one path after the other, and starts with the paths where the lookup is known to work. An engine gets 20 seconds: where the lookup is blocked it can take 45 to give up.
- Meanwhile the stream is in the list with "looking up its infohash", and nothing runs for it.
- When no engine finds it, it is looked up again after 30 seconds, then after a wait that doubles up to 10 minutes. **Restart** looks it up at once.
- When the infohash is one that another stream has, the two are the same broadcast: the new one says so for 30 seconds and then leaves the list.

### Transport files

An engine needs a content's transport file before it can find the content's peers, and gets it from Acestream's lookup servers. Where those are blocked, no new content loads. So the controller keeps each stream's transport file in `streams.json`, and can hand it to any engine later (`getstream?url=data:application/octet-stream;base64,<file>`). The file comes with the lookup of the infohash. For a stream that needed no lookup, the controller asks the engine it plays from, and asks again after 10 minutes when that one doesn't give it. The engine's other calls about a content (`analyze_content`, `analyze_content_multi`, `get_content_id`) don't give the file, and the one for a list asks about its entries one after the other, so the controller doesn't use them.

The kept file is a fallback, because the engine should look a content up afresh where it can:

- A session opens by the infohash first, and from the file when the engine could not load the content that way.
- On a path whose lookup fails (see [start health](paths.md#start-health)), it opens from the file first, which spares the 45 seconds or more that the failed lookup takes.
- An engine also opens the file of a broadcast that is gone, and then no video comes. So after a start from the file that brought no video, the next start goes by the infohash alone.

A broadcast that starts over under another infohash is another stream to Acestream, and to AceSwarm: it has to be added again.

## What a supervisor does

1. **Start or adopt the engine.** `streams.json` remembers which engine the stream played from, so after a restart the controller adopts that one and not an engine that a failed move kept.
2. **Pick a [network path](paths.md)** and tell the gateway.
3. **Take over the playback** that a previous run left, if there is one (see [controller restarts](#controller-restarts)). Otherwise:
4. **Open a session** (`/ace/getstream`). Every session is opened for several readers at once, which makes [moves to a standby](standby.md#what-a-move-costs) seamless.
5. **Start the [transcoder](transcoder.md)** on the session's playback URL.
6. **Check health every tick** (`TICK_MS`). A stream is healthy only while new video frames arrive, and only frames from a source whose live edge moves count (see [stale sources](#stale-sources)).

A supervisor runs one step at a time, and a step can take minutes: an engine that starts, a session that opens, a handover that waits for video. The stream plays on from its old engine meanwhile. So while a step takes longer than a tick, a timer goes on polling the figures the UI shows. The poll decides nothing.

A **disabled** stream has no supervisor, engine or path. Its teardown runs in the background, and a stream that is enabled again before it ended waits for it: it would otherwise take over the engine, session and pipeline that are about to go.

The page shows disabled streams last (`stream-order.ts`), and `streams.json` keeps its own order, so a stream that is enabled again is back where it was. While the Streams dialog is open, a stream that is disabled or enabled stays in its row, so that nothing moves under the pointer or the remote.

Disabled and sleeping streams are no outage: `aceswarm_stream_up` has no value for them, so the alerts and the availability leave that time out.

**Freshness** in the UI is the age of the newest frame that any of the stream's ffmpeg runs published. `streams.json` keeps that time too. The page measures it on the controller's clock, because the clock of a TV can be hours off.

## Controller restarts

Engines, the transcoder and its ffmpeg runs keep going while the controller restarts, so streams don't stop. An update to another version replaces the transcoder too, so there they stop and start again.

- **The playback is taken over.** `streams.json` keeps the engine session that the transcoder reads. A restarted controller takes over the engine, then that session, as long as the engine still knows it and ffmpeg still reads it. Otherwise the stream starts as usual, and so does one that was in the middle of a move.
- **[Standbys](standby.md) aren't taken over.** Their engines are removed, and new ones start.
- **Shutting down is quick.** On SIGTERM the controller waits at most 2 seconds for steps in progress. The controller, the transcoder and the gateway exit after 5 seconds whatever happens, before the container runtime kills them at 10. The cleanup service has 25 seconds to remove the engines, of the 30 that compose gives it.
- **Stopping the stack removes the engines.** The controller can't tell a restart from `docker compose down`, so it leaves its engines running, and the `cleanup` service removes them. Compose stops the controller first, then the cleanup service, which removes every engine of the stack unless a controller of the stack still runs. That exception is what keeps the engines through `docker compose up -d` after an update. Engines stay behind when the cleanup service gets no chance to run (`docker compose kill`, or `down -t 0`). The controller deals with them the next time it starts, and `docker rm -f $(docker ps -aq --filter label=aceswarm.stack=aceswarm)` removes them by hand.
- **Players ride out the gap.** The page's players retry refused connections for about 10 seconds, which hls.js doesn't do by default. [External players](external-players.md#limits-of-the-slate) don't.
- **The page says when it hears nothing.** The controller sends a snapshot every 2 seconds. After 6 seconds without one, the page dims its tiles, stops saying "Now" and shows "Reconnecting…". Browsers don't reopen an event stream after an HTTP error, such as a reverse proxy's 502, so the page does that itself.

## Recovery ladder

A stream that stalls fails over to a hot [standby](standby.md) first, if it has one. Otherwise it climbs a ladder, and the delay between the steps grows exponentially, from `RECOVERY_BASE_DELAY_SECONDS` to `RECOVERY_MAX_DELAY_SECONDS`:

| Failures | Action                                 |
| -------- | -------------------------------------- |
| 0–1      | restart the session and pipeline       |
| 2        | restart the engine container           |
| 3, 5, …  | move to the best other path that is up |
| 4, 6, …  | restart the engine                     |

- A path that is down, or whose profile was removed, is left right away.
- On a [shared engine](engines.md#shared-engines), the engine restart steps only restart the stream's session.
- **Restart stream** acts on the next check and starts the delays over. A stream that has a session restarts its engine. One that has none starts at once.

## Stale sources

A broadcast that stops doesn't look like a stall to the engine: it keeps its peers, keeps answering and keeps serving the window it already has. A new session gets that old window too, plays for a few seconds and stops. Restarting on every stall would therefore loop forever and show old video each time. Only the engine's **live edge** tells (`livepos.last` in the session's stats): the newest data of the broadcast that the engine knows of.

- **The transcoder follows each source's live edge**, once a second. The broadcaster's clock can be off by minutes, so its values are only compared with each other.
- **A new source is published once its edge moves** at about the broadcast's pace: two rises at least 1.5 seconds apart, past the newest edge the stream's previous session saw. One rise is not enough, because a peer may know a slightly later end of the old window. A fast rise is not enough either, because an engine that catches up on an old window shows one. A source without a live position is published as it comes.
- **A source whose edge stops is stale** after `STALE_SOURCE_SECONDS` (60), and so is one that the engine serves that far behind its edge. The transcoder publishes nothing more from it, and segments older than that leave the playlist, so nobody starts on old video.
- **The stream then waits for its source** ("Waiting for source" in the UI). The ladder goes on with longer waits, from `STALE_SOURCE_RETRY_SECONDS` (30) up to `RECOVERY_MAX_DELAY_SECONDS`, and never gives up. Every step replaces the engine, so that it can't keep serving its old window, and every second step does so on another path. On a [shared engine](engines.md#shared-engines), only the stream's session starts again. Nothing is held against the path, and the standbys go meanwhile.
- **An engine that only lags** is replaced without those longer waits. When the broadcast goes on and the engine serves it more than the threshold behind, the stream counts as stalled and not as waiting (`staleBecause` is `behind` and not `quiet`).
