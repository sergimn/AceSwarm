# Metrics and logs

The controller, the transcoder and the gateway expose `/metrics`, and each metric's help text says what it counts. This page has what the help texts and panels can't say: why something is measured the way it is, and what it leaves out. [Monitoring](../monitoring.md) explains the dashboards and how to run them.

## Conventions

- **Counters start at zero** for every stream, path and reason that can occur. Prometheus sees no increase in a series that first appears with a value, and would miss the first event of each kind.
- **Off is not an outage.** A disabled stream, and every stream while AceSwarm is asleep, has no value for `aceswarm_stream_up`.
- **Engines go by their place.** A container's name says little, because every new engine gets a new one and a failover swaps the roles of two. So the engine gauges carry `role` (`playing`, `standby`, `kept`, `starting`, `shared`, `canary` or `other`) and `path`, worked out at every scrape (`EnginePlaces`). The dashboards leave `engine` out, so a line goes on when an engine replaces another. The memory alert leaves out the place as well, so that a failover doesn't start its 5 minutes over.
- **Speeds are in KiB/s**, as the engine reports them.

## Streams

- **Recoveries.** `aceswarm_stream_recoveries_total` counts every step, whether or not it helped, and a stream whose broadcast is off adds steps for as long as that lasts. `aceswarm_stream_recoveries_succeeded_total` counts the ones that brought video back, under the last step that changed where the stream plays from. A move that brought no video changed nothing, so the step before it keeps the credit. The video may also have come back by itself: the count doesn't try to tell.
- **Start times** (`aceswarm_stream_start_seconds`) run from the moment a stream was added or enabled, or the controller started, to its first video. A stream that waits for its broadcast counts the wait, so look at the median and not at the 95th percentile.
- **Session data** (`aceswarm_stream_session_bytes_total`) counts what the session a stream plays from exchanged with its peers. What a standby downloads for a failover that never comes counts nowhere.
- **Uploading peers.** The engine only counts stream data as upload, so a stream shows 0 while its session's upload total doesn't grow, whatever the gateway sees.

## Paths

- **Session opens** (`aceswarm_path_session_opens_total`) are the evidence behind a path's [start health](paths.md#start-health). They include sessions of a content the engine had already loaded, which say nothing about the path. `aceswarm_path_last_session_open_timestamp_seconds` leaves those out.
- **`aceswarm_engine_connected`** is the engine's own answer to whether it is online: it tries port 443 of four big websites. So it shows a path that carries no web traffic, and not one that blocks only Acestream's lookup servers. Engines that reach none take about 8 seconds to answer, so the controller asks once a minute. Nothing acts on it.

## Engines

- **The engine count** comes from the container runtime, so it includes standbys, kept engines and the canary. During a move, both engines count.
- **Lifetimes** (`aceswarm_engine_lifetime_seconds`) count each run of an engine once, by why it ended. The engine manager knows why it removes or restarts an engine, and the sampler finds the ones that were killed or crashed by the container's last exit time. The log line has the stream, the engine's place and the details, which the histogram leaves out because every stream would add a series for each reason.
- **The cache on disk** is the engine's own report, read with the stats of the stream that plays from it. So an engine that no stream plays from has no figures. An engine with its cache in memory reports a disk cache that it doesn't use, which is not exported.

## Traffic with each peer

The gateway adds up what each engine exchanged with each address, from the byte counts of the connection table. An address is listed once it exchanged at least 16 KiB, which leaves out trackers, DHT nodes and peers that only shook hands: they are most of the addresses, and each series costs storage.

`aceswarm_engine_peer_bytes_total` is the controller's own count (`PeerBytesByPlace`), made from the gateway's totals. An engine's place changes and comes back. Exported under the place of the moment, a series that comes back would jump by all that was counted meanwhile, and `increase()` would count it twice. So the controller adds each growth to the series the peer had at that scrape.

It counts too little, never too much: what a peer moved before the first scrape that saw it and after the last one is missing, which is up to about half a minute at its speed.

## Versions

Every image carries the version and commit it was built from. Each service answers them at `/version` and exports `aceswarm_build_info`. Once a minute the controller (`VersionCheck`) compares the services and the engine image with itself, and warns in the log, in the UI and with an alert when they differ, because the parts are only promised to work with parts of the same version.

Engines keep the image they started with until they are replaced, so after an update some run an older one for a while. That is normal and raises no warning. An image that doesn't say its version is `unknown` and isn't compared.

A page that was loaded before an update keeps its own code. It remembers the controller's build and asks to be reloaded once that changes.

## Logs

Alloy reads the containers of this stack only, through a socket proxy of its own that allows no changes, and ships their logs to Loki with labels for the service, role, stream and level.

- **Levels.** The services log JSON with a level. The engine leaves the level out of its format, so `engine/sitecustomize.py`, which Python loads before the engine's code, adds it. Alloy joins the lines of a traceback into one entry.
- **How much engines log.** `ENGINE_LOG_LEVEL` is `debug` by default, so that what an engine was doing when a stream failed is in its log already. That is about 3 MB an hour on x86_64 and 19 MB on arm64, without measurable CPU. The arm64 engine logs at debug unless it is told otherwise, so `info` is passed on explicitly. `debug` passes `--log-debug 1`, because the 355 that the arm64 engine's own configuration has doubles the log and prints every request header.
- **Retention.** Loki keeps the engines' debug lines for `LOKI_ENGINE_DEBUG_RETENTION` (72h) and everything else for `LOKI_RETENTION` (720h).

## Per-stream dashboard

"Ace Swarm streams" repeats one row for each stream in its `stream` variable, which lists the streams that were enabled at some time in the range, so nothing is edited by hand. The variable shows names and holds ids: `query_result` prints each series with its labels, and a pattern reads both from there.
