# Hot standby

Every stream that [runs in full](engines.md#modes) keeps a standby on each other path it may use, or on the best `STANDBY_MAX_PATHS` of them. A standby is an engine of the stream's own on that path, with a session that the transcoder reads and throws away. [Hot standby and favourite path](../hot-standby.md) explains it for users.

## Keeping it hot

An engine only downloads a stream that someone reads. Asking for a session's stats keeps the session alive (an engine ends one 15 to 25 seconds after the last request of any kind), but its live position then stands still while its stats still say `dl`: such a standby looks alive and goes cold. So the transcoder reads every standby (`PUT /standbys/<stream>`, sent on every check). A standby is **hot** while its last data is at most 10 seconds old and its live edge moves.

Only video counts as data, because an engine can send bytes that aren't video:

- **Packets.** The reader counts only MPEG-TS packets that carry stream data, not padding, tables or damaged ones. That costs a few byte reads per packet and doesn't depend on the codec.
- **Decoding.** ffmpeg checks that the video decodes, when data starts to come and then about once a minute. At most two checks run at a time across all streams. A standby whose check failed is not hot until one passes. A check that couldn't tell (the data stopped, the [layout](transcoder.md#layout-changes) changed) says nothing either way.

## Failing over

A stream fails over to its best hot standby when no new video came for `STANDBY_FAILOVER_SECONDS` (8), before it even counts as stalled. The move is make-before-break with a short handover (30 seconds at most), and counts as a recovery (`failover`). The engine it left becomes the standby on its path, with a new session.

- The standby's data has to be newer than the stream's last video. When the transcoder restarts, or the broadcast pauses everywhere, the standbys stopped with the stream, and moving would not help.
- A failover that brings no video leaves the stream where it was. That standby isn't tried again for a while, so that the [ladder](streams.md#recovery-ladder) can go on.
- A stream doesn't fail over while the transcoder starts its ffmpeg again by itself (see [a full output that stops](transcoder.md#a-full-output-that-stops)).
- Other moves use standbys too: a recovery's path switch and a move off the direct path take the standby on the target path before they start a new engine.

## Racing the start

A stream that starts gets its standbys as soon as its own engine has its path, so on a path that can't load the stream (which takes about 45 seconds to find out) a standby on another path is already warming up.

- The standby on the best path may start the stream as soon as it is hot. One on a lower path may only once it is _stable_: hot at every check for `FAVOURITE_PATH_STABLE_SECONDS` (20). The stream stays on the path it starts on, so a weak path that happens to deliver first must not win while a better one is seconds behind.
- That is a start, not a recovery and not a path switch. The stream's own engine becomes the standby on its path.
- Only a start races. A stream that had video since it started opens its session again without a race, and fails over instead.

## When standbys come and go

- **They are sticky.** A healthy stream never moves to a standby, except to the one on its [favourite path](paths.md#favourite-path). Standbys keep their paths when the scores change, since one that moves starts again from no peers.
- **One goes** when its path may no longer be used or was down for two minutes, when the stream moves onto its path or no longer runs in full, and when there are more than `STANDBY_MAX_PATHS`.
- **Failing standbys.** One that brings no data within `STARTUP_GRACE_SECONDS` starts again with its engine. After three failed tries its path gets a new one later, and after three such rounds none, until the path goes down or the stream moves. A path that could not start streams, and can again, gets one more round. The UI shows why a standby isn't hot.
- **Only while the stream plays.** A stream without video for ten minutes keeps none, so that a broadcast that is off for hours doesn't keep engines starting.
- **In the background.** At most `STANDBY_START_CONCURRENCY_MAX` (10) start at once across all streams, because each engine costs memory and CPU while it starts, and after a restart of the stack every stream starts its standbys together.

## What a move costs

When a stream moves to a standby, the standby's session changes its reader: from the transcoder's standby reader to the stream's pipeline. By default an engine serves one reader of a broadcast at a time and turns a second one away, which would cost a second or two and an ffmpeg run at every move.

So the controller opens every session for several readers (`allow_multiple_threads_reading=1`). The engine goes by the last session opened for a content, so every open of every kind carries the option. The standby's reader reads on until the pipeline's has the stream, and the pipeline begins with the piece that reader is at, so nothing is lost. AceSwarm relies on this. The E2E tests check it on both engine builds. On an engine image of your own that doesn't follow the option, moves to a standby fail.

The transcoder measures every such change: `aceswarm_pipeline_standby_takeover_gap_seconds` is how long nothing of the session came, and `aceswarm_pipeline_standby_takeover_lost_seconds` how much of the broadcast no reader got, by the broadcast's own clock. That clock comes every 40 to 100 ms, so a change that lost nothing can show that much. Neither is what players missed: the old source covers a move.
