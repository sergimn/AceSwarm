# Network paths

A path is a way out for an engine's traffic: the direct connection, or one WireGuard profile. The [gateway](gateway.md) carries the traffic and probes the paths. The controller chooses which path each stream uses.

## Path selection

- **`sticky-best`** (the default) combines the gateway's probe score with the stream's own history on each path. A stream only moves when recovery asks for it, and then to the best other path that is up, even one whose probes score lower: a path can answer pings and still fail a stream, for example when the connection blocks the stream's peers. After such a move it stays for at least `PATH_MIN_DWELL_SECONDS`, unless its path goes down or can't start streams. A failover to a [standby](standby.md) and a move to the [favourite path](#favourite-path) don't wait for that.
- **`round-robin`** spreads new streams over the paths that are up.
- **A start that fails on a path** sends the stream's next start to its other paths first, so it tries each in turn. Once every path failed within 10 minutes, the stream stays where it is: the broadcast is probably off, and moving would only replace its standbys. After those 10 minutes it tries its paths again.

A stream whose paths are all down waits with a message instead of starting an engine.

## Moves

Moves are make-before-break, so the picture doesn't go blank:

1. A second engine starts on the new path.
2. The transcoder swaps sources once the new engine delivers video. It waits up to `HANDOVER_TIMEOUT_SECONDS` (120), because on a slow swarm a new engine can take over a minute.
3. The old engine is removed, or becomes a [standby](standby.md).

### Kept engines

A new engine that doesn't deliver in time may be about to: it may have found some peers, and another new one would start from none. So the stream keeps the engine of a failed move, with its path and its session, and the next move to the same path uses it.

- When there was no picture to keep, the transcoder goes on reading the new engine after the move gave up, and video that arrives late still finishes the move.
- The engine goes after its third failed try, when it stops answering, when the stream moves elsewhere or plays again without it, or when no move tried it for twice `RECOVERY_MAX_DELAY_SECONDS`.
- Each kept engine goes on downloading, so at most `MAX_KEPT_ENGINES` (2) streams have one. 0 turns this off.

## Start health

A path can answer its probes and carry peers while the engines' content lookup is blocked on it: streams that play there play on, and no new session opens. The probes can't tell, so the controller counts every try to open a session on each path (`PathStartHealth`).

| State        | Meaning                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `ok`         | nothing counts against the path                                                                        |
| `suspect`    | one stream's content did not load there, and loads on another path                                     |
| `failing`    | a second stream, or a canary engine, could not load its content there either                           |
| `known-only` | as `failing`, but a stream has played there from its kept [transport file](streams.md#transport-files) |

- **What counts against a path** is only an engine's answer that it could not load the content, and only when the same stream loads on another path within 2 minutes. A stream whose source is gone fails everywhere, and that is not the path's doing.
- **What clears it** is a session that opens there by the infohash, on an engine that had not loaded the content before, or the path going down. An engine that already loaded a content opens it again without the lookup, and a session from a kept transport file needs none, so neither says anything about the path.
- **The canary.** Nothing else may try a failing path, so after `PATH_CANARY_DELAY_SECONDS` (60) the controller checks it with an engine of its own (`PathCanary`), which opens a session of a stream that plays on another path right now. It checks again after waits that double up to `PATH_CANARY_MAX_WAIT_SECONDS` (600). There is one canary at a time for the whole stack. `PATH_CANARY_DELAY_SECONDS=0` turns it off.
- **What a `failing` or `known-only` path is spared.** Starts, moves, the favourite path and standbys leave it out while another usable path is up, and while the canary checks it. A stream that can open from its kept transport file needs no lookup, so it uses the path like any other. Without a canary, every stream does, since nothing would find out that the path works again. Streams that play there play on, and one that stalls there switches paths without waiting for `PATH_MIN_DWELL_SECONDS`.

The count is kept in memory, so a controller restart starts it over. The **Network** dialog shows each path's state, and since when.

## WireGuard only

The network policy can turn the direct path off (**WireGuard only** in the UI, `PATCH /api/network` with `{ "wireguardOnly": true }`).

- **It needs a profile.** The controller refuses it without one, and refuses to remove the last profile while it is on.
- **One policy, enforced twice.** The controller writes it to `policy.json` in the profile directory and leaves the direct path out of every choice. The gateway reads the file itself, so it knows the policy before the controller sends anything: it refuses direct assignments, cuts off engines on the direct path and stops translating their traffic. A policy file that can't be read keeps the direct path off. The gateway's own traffic (the tunnels, its probes, the GeoIP download) still uses it.
- **Turning it on moves streams right away**, at most two at a time, make-before-break and not counted as recoveries. **Turning it off** moves nothing.
- **No WireGuard path up means waiting.** Streams never fall back to the direct path.

## Favourite path

**Favourite path** in Settings (`PATCH /api/settings`, `{ "favouritePath": "wg:<profile>" }`, `"direct"` or `null`) names the path every stream should play on. It may name a path that is down or turned off: the setting then waits. Removing its profile clears it, so that a later profile of the same name doesn't inherit it.

- **Stable, then move.** A stream on another path moves to its hot standby on the favourite once that standby was hot at every check for `FAVOURITE_PATH_STABLE_SECONDS` (20), with data at most 4 seconds old. The move is make-before-break and counts as a path switch, not as a recovery. A failed one waits before the next try.
- **It needs a standby**, because nothing else tells whether the stream plays well there. A stream that doesn't [run in full](engines.md#modes) has none and stays where it is.
- **Only a stream that plays moves this way.** One without video is left to its failover, which takes the favourite's standby first.
- **The favourite comes first** among a stream's standby candidates, whatever its score, and a standby on another path goes for it when `STANDBY_MAX_PATHS` is reached.
- **Starting.** A stream starts on the path it used last while that is up, and otherwise on the favourite.
