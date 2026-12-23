# Monitoring

Monitoring is optional. Each service runs while its profile is in `COMPOSE_PROFILES` in `.env`, which `.env.example` sets to all three: see [Configuration](configuration.md).

| Profile   | Service                                     | Port |
| --------- | ------------------------------------------- | ---- |
| `metrics` | Prometheus, with recording rules and alerts | 9090 |
| `logs`    | Alloy collecting container logs into Loki   | 3100 |
| `grafana` | Grafana with the Ace Swarm dashboards       | 3000 |

Grafana has two dashboards, each with a link to the other at the top:

- **Ace Swarm** shows every stream on one page: stability, viewers, peers, engines, network paths and logs.
- **Ace Swarm streams** has one row for each stream: whether it delivers, its network paths, its peers, its engines' memory, the recovery steps taken, its traffic with each peer and the engines it lost. A stream you add gets its row by itself, and a deleted one keeps it while the time range covers its life. A stream that was disabled for the whole range has none.

Both dashboards show a stream by its name, and by one ID: the first 10 characters of its infohash, which are also in the player's stats window, the alerts, the logs and the names of the stream's own engines. The overview's **Stream IDs** table has every stream's name, ID and whole infohash, and each row of Ace Swarm streams starts with the stream's name and ID. A stream added by its content ID shows up once Ace Swarm has found its infohash, which usually takes a few seconds.

Engine containers get a new name with every new engine, so both dashboards draw engines by what they are for (the one a stream plays from, a standby, a path's shared engine) and their network path. A line goes on when an engine replaces another.

Both dashboards show the traffic with each peer, by its address: how much data went each way in the time range, and how fast it goes. The overview adds up every engine a peer is a peer of, for all streams or the ones you choose. A stream's row says which of its engines each peer is a peer of (the one it plays from, a standby, its path's shared engine). The gateway counts this for every address that exchanged at least 16 KiB with an engine, which leaves out trackers and peers that only shook hands, and Prometheus stores a few series for each. They share its storage with everything else: once the stored data reaches `PROMETHEUS_RETENTION_SIZE` (2 GB), Prometheus drops its oldest data of every metric, so streams with many peers can leave all panels with less history than `PROMETHEUS_RETENTION`. Raise `PROMETHEUS_RETENTION_SIZE` if that happens and the disk has room.

Both dashboards also show what each stream's engine says about the stream it plays: how far behind the live edge it serves (the player's stats window says it too, as "Behind live"), whether its session is downloading or buffering, and how much stream data the session downloaded and uploaded in the time range. The overview also shows that per hour, and counts the engines by the version and platform they run.

Engines log at debug level by default (`ENGINE_LOG_LEVEL`), so that what an engine was doing when a stream failed is in its log already, and every line says its level. With the `logs` profile, the overview's **Logs** row shows how many lines and bytes the engines log, by level, their warnings and errors, and every line, with a level filter at the top (**Engine log level**). Each stream's row lists its own engines' warnings and errors. An engine that plays logs about 3 MB an hour at debug on x86_64, and next to nothing at `info`. The arm64 engine logs at debug even without being asked, about 19 MB an hour, more for a stream of higher bitrate; `info` lowers it too. Neither costs measurable CPU or memory. Loki keeps the engines' debug lines for three days (`LOKI_ENGINE_DEBUG_RETENTION`) and everything else for 30 days (`LOKI_RETENTION`). It stores them 6 to 9 times smaller: three days of an engine that plays all the time take about 25 MB on x86_64 and 210 MB on arm64.

Both dashboards also list every engine that was removed, restarted or that exited: when, why, what it was for and how long it had run. The list comes from the controller's log, so it needs the `logs` profile. The overview counts these by reason and shows how long engines last, which needs only the `metrics` profile.

To use an existing Grafana instead:

1. Import both files in [`monitoring/grafana/dashboards`](../monitoring/grafana/dashboards).
2. Choose your Prometheus and Loki data sources in their variables.
3. If your Prometheus collects less often than every 15 seconds, set its interval as the scrape interval in the settings of Grafana's Prometheus data source. The bars of "Recovery steps" count with it, and miss steps when it is shorter than the real one.
