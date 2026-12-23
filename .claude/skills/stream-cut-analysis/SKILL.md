---
name: stream-cut-analysis
description: How to find out why streams cut on a running AceSwarm stack, and whether AceSwarm could have made a cut shorter or invisible. Use whenever you are asked why a stream stutters, stalls, keeps recovering or changes codec, whether a broadcast or a network path is broken, or to watch the streams for a while and report the causes of their cuts.
---

# Stream cut analysis

For a stack that plays real streams (the Testing environment). It tells apart the four places a cut can come from: the broadcaster, the swarm, a network path, and AceSwarm's own recovery. `docs/architecture.md` lists the documents that explain the mechanisms named here.

## 1. Rules

- **Watch, don't touch.** Everything here is passive: the API, metrics, logs, and a capture of the bytes the transcoder already reads. Don't restart streams, engines or services to "see what happens" unless the owner asks.
- **Don't start an engine of your own.** The gateway only lets out engines the controller assigned a path to, so one you start by hand can't resolve anything. Don't open a session by hand on an engine AceSwarm plays from either: the engine goes by the last `getstream` for a content, so one without `allow_multiple_threads_reading=1` sets that content back to one reader, and stopping your session ends the stream's too.
- **Ask before a long capture**, and say how long it runs and where it writes.
- **Captures hold what people watch.** Keep them, and anything taken from them, out of the repository and out of GitHub: no stream ids, addresses, host details or pictures from a broadcast in commits, pull requests, issues or comments.
- **Who the report is for decides what it names.** To the owner, in your own conversation with them, give everything: the real stream ids, clock times, paths and engine names, so that they can look each one up. In anything that goes further (a report they ask for to hand to another agent or person, a write-up of how to fix something, text for a pull request or an issue), name streams by a letter, engines by their role ("the playing engine", "the standby on a tunnel": an engine's name holds its stream's id), paths by their kind ("the direct path", "a tunnel") and times as T + minutes, and leave out addresses and host details. If you can't tell which one is wanted, ask.
- **Say what you verified and what you inferred.** "Both engines got the same bytes" is measured. "The broadcaster's encoder fails" is a conclusion.

## 2. First look (minutes, no capture)

```sh
curl -s localhost:8080/api/streams | jq '.[] | {id, state, path, recoveries, message, liveEdge, peers, standbys}'
curl -s localhost:8080/api/paths
docker logs --since 20m aceswarm-controller-1 2>&1 | grep <stream id>
docker logs --since 20m aceswarm-transcoder-1 2>&1 | grep <stream id>
```

Prometheus (`localhost:9090`) has the history. The useful ones:

| Question                               | Metric                                                                                  |
| -------------------------------------- | --------------------------------------------------------------------------------------- |
| How much of the time did it play?      | `avg_over_time(aceswarm_stream_up{stream="…"}[1h])`                                     |
| What did recovery do, and did it work? | `increase(aceswarm_stream_recoveries_total[1h])`, `…_succeeded_total`                   |
| Does the broadcast change its layout?  | `increase(aceswarm_pipeline_layout_changes_total[1h])`, `aceswarm_pipeline_video_codec` |
| Did the broadcast stop?                | `aceswarm_stream_source_quiet_seconds`, `aceswarm_stream_live_edge_age_seconds`         |
| Which path, and how often did it move? | `aceswarm_stream_path`, `increase(aceswarm_stream_path_switches_total[1h])`             |
| Is a standby ready?                    | `aceswarm_stream_standby`                                                               |
| Why did ffmpeg start again?            | `increase(aceswarm_pipeline_starts_total[1h])` by `reason`                              |

The engines log at debug level by default (`ENGINE_LOG_LEVEL`), and every line has its level: `{role="engine", stream="<id>", level=~"warn|error|fatal"}` in Loki shows a stream's engine warnings and errors, also after the engine is gone. Loki keeps their debug lines for `LOKI_ENGINE_DEBUG_RETENTION` (72h) and the rest for `LOKI_RETENTION`.

## 3. Capture

`scripts/capture.sh <directory> <seconds>` records every stream at once and ends by itself. Run it detached, since it outlives a tool call:

```sh
setsid nohup .claude/skills/stream-cut-analysis/scripts/capture.sh <directory> 7200 >/dev/null 2>&1 </dev/null &
```

- Give each capture a new directory: the script refuses one that already holds a capture.
- It needs `docker` (or Podman's), `tcpdump`, `pkill`, `jq`, `curl`, `ip`, `python3` and the right to enter the transcoder's network namespace. Rootless Podman needs nothing more. Docker needs `sudo` that doesn't ask for a password, since a detached run can't answer one: without it the capture only has the API's answers and the logs, and `tcpdump.err` says why.
- It follows the engines' answers to the transcoder with `analyse-live.py`, which keeps numbers: a line per second per engine connection, the engines' own stats (the transcoder polls them every second, so they are in the same traffic), and events. It also keeps **excerpts of the video itself** in `dumps/`: up to 8 MB around an event, at most 12 per stream and 150 in all, so a capture is as a rule at most about 1.2 GB of excerpts and a few tens of MB of numbers per hour (the limits start over if the analyser has to start again, after a transcoder restart, say). Run one capture at a time.
- The tools are for streams with engines of their own. A shared engine (in Normal mode, the streams nobody watches share one per path) has no stream label, so `incident.py` leaves its data out. To capture every stream, turn Hyperactive mode on in Settings first; with `HYPERACTIVE_TIMEOUT=0` in `.env` it stays on. Asleep (the page shows a sleeping screen, `aceswarm_mode{mode="asleep"}` is 1), no stream runs at all: a time with every stream stopped and no engine is AceSwarm sleeping, not a cut.
- Put the directory on a disk. `/tmp` is often memory.
- `tcpdump.err` should hold only the "listening" line and the packet counts, with 0 "dropped by kernel". `live.err` should hold only a line each time the analyser ended; more than one such line means it had to start again (a transcoder restart, say).
- To end a capture early, create a file named `stop` in its directory: it stops what it started within a few seconds.
- Check the analyser before you trust a finding: `sync_loss` and `capture_gap` events should be rare, and a jump of the time stamps by hours on one engine alone is a misread packet, not the broadcast. Confirm a jump on a second engine of the stream, or in an excerpt with `ts-check.py`, which should report that it never lost sync.

What it writes is described at the top of each script.

## 4. Read the capture

1. **`scripts/cuts.py <directory>`** lists every cut per stream, with the states it went through, the paths, whether a standby was hot, and what first set it off. Cuts at the same second on several streams have one cause: the same broadcaster, a path, or the host.
2. **`scripts/incident.py <directory> <stream> <from> <to> [step] [logs]`** shows one cut: every engine of the stream side by side, then the controller's and transcoder's log lines. Start 30 s before the cut. This is where most answers are.
3. **`scripts/ts-check.py <directory>/dumps/<file>.ts`** checks an excerpt for table changes, holes in the time stamps and continuity errors. `ffprobe` on it gives the codec and size; `ffmpeg -ss 5 -i <file> -frames:v 1 frame.jpg` gives a picture to look at.

## 5. Tell the causes apart

| What you see                                                                                                              | Cause                                                                          | Could AceSwarm do better?                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Time stamps jump, on video and audio alike, with **no** continuity errors, the same on every engine                       | The broadcast itself has holes: they were there before it was muxed            | No. Every engine on every path gets the same bytes                                                         |
| The tables **and** the data flip between codecs or sizes; pictures from both sides differ                                 | The broadcaster splices feeds                                                  | No                                                                                                         |
| Continuity errors, different on each engine                                                                               | Pieces lost in the swarm                                                       | A standby on another path may have them                                                                    |
| The live edge's age grows on **every** engine at once, then drops                                                         | The broadcast paused                                                           | Only the time after it resumes: see the next row                                                           |
| The broadcast is back (a standby delivers at real time) and the stream still waits                                        | Recovery                                                                       | Yes. Look at which step ran, on which path, and how long it waited                                         |
| Seconds of video per second of clock below 1 for a while, lag growing steadily                                            | The swarm delivers slower than real time                                       | Hardly: a new engine finds the same swarm. Don't replace an engine that still delivers by one that may not |
| `prebuf`, 0 kB/s, with peers, after an engine restart                                                                     | The swarm has nothing to give, or the engine was restarted into it             | The restart was the mistake if the old engine still delivered                                              |
| One engine silent for 5 to 10 s while its standby delivers, then a burst that makes it up                                 | The engine hands data over in bursts                                           | No cut for a player that buffers 10 s                                                                      |
| `failed to load content` on one path for every stream, while the path's probes are fine and streams already on it play on | The path blocks the engine's content lookup, not its peers                     | Yes: see section 6                                                                                         |
| ffmpeg starts again and again with the reason `layout`                                                                    | Tables that change (see "Layout changes" in `docs/architecture/transcoder.md`) | Depends on whether the data changed too: check an excerpt                                                  |

What the numbers mean:

- **lag** (`incident.py`) is the engine's live edge minus its play position, in seconds of the broadcast. It is real: two engines of one stream with lags 60 s apart deliver video 60 s apart. Past `STALE_SOURCE_SECONDS` the transcoder stops reading that session, even if it delivers.
- **age** is our clock minus the live edge, by the broadcaster's clock, which can be off. Compare it with itself over time, and between engines of one stream.
- **Seconds of video per step** is how far the video's time stamps moved. At real time it equals the step. A `~` after it means it spans several steps, since the last step with data. A much larger value is a hole or a catch-up; a negative one is a session that started over on an older window.
- **A cut in `cuts.py`** is the controller seeing no new frame for more than 6 s. An engine hands the transcoder its data in chunks of about 512 KiB, every 1 to 3 s as a rule and now and then after 5 to 10 s, so many 6 to 9 s "cuts" with no recovery action are only that.

## 6. A path that fails streams

Signs: `standby failed` with `start session: failed to load content` on one path for many streams; no hot standby there; recovery's path switches to it time out.

1. **When did it begin?** Count the error per path over time in Loki: `sum by (path) (count_over_time({service="controller"} |= "failed to load content" | json [10m]))`.
2. **Do streams already on the path still play?** Then peers pass and the lookup is what fails.
3. **What does an engine on that path try?** Capture at the gateway for two or three minutes while a standby starts there: DNS, connection attempts and plain HTTP of the engines' network, in the gateway's network namespace (`tcp[tcpflags] & (tcp-syn|tcp-rst) != 0 or port 53 or tcp port 80`). Addresses that get no answer to any attempt are the suspects.
4. **Is it the path?** From the gateway's namespace, connect to each suspect over every path: `curl -m 6 --interface <tunnel interface> http://<address>/` against the same without `--interface`. No connection on one path and an answer in a tenth of a second on the others settles it.

Stop a `tcpdump` you started inside a namespace by its process id from outside: a `timeout` around it in there does not end it.

## 7. Report

- Name things as the reader needs them (see the rules): real ids and times for the owner, letters and T + minutes for anything that is handed on.
- Lead with the answer: is it the broadcast, the swarm, a path or AceSwarm, and how much of the lost time each one is.
- For each cause, one traced example with its times, then how many cuts share its signature and whether you traced those too.
- Separate what AceSwarm could not have avoided (the broadcaster's pause itself) from what it added (the time after the broadcast was back).
- Name what you could not establish.
