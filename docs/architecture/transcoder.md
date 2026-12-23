# Transcoder

The transcoder runs one ffmpeg per stream, which makes the full output, the preview and the thumbnail. It also reads the [standbys](standby.md) and makes the playlists for [external players](external-players.md).

## HLS continuity

Every ffmpeg run writes its segments into a directory of its own, a "generation". The transcoder serves one playlist per stream that joins the generations with `#EXT-X-DISCONTINUITY` and keeps the media sequence counting up, so players continue across restarts and path moves. Segments leave the playlist once they are older than `STALE_SOURCE_SECONDS`, so after a long gap it is empty (404) until new video comes. The page's player waits through that. Players outside the page would not, so theirs has the [slate](external-players.md#the-slate) then.

## Reading the source

The transcoder reads each session's playback URL itself and passes the stream on to ffmpeg's standard input, so it sees what the broadcast sends before ffmpeg does. That costs about 0.1% of a core for a 6 Mbit/s stream. An engine that isn't ready answers with a short text instead of video (`failed to seek`), and the reader asks again every second for up to `INPUT_TIMEOUT_SECONDS`.

### Layout changes

ffmpeg stays on the streams it found when it started. When a broadcast moves its video to another PID or changes its codec, a running ffmpeg gets no more video. So the reader follows the stream's program tables (PAT and PMT). Their **layout** is the PID and format of every stream that is video or audio. What happens at a change depends on what it moved:

| Change                                                                       | What the reader does                                                            |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| The first video and first audio stream stay where they are, in their formats | The same run reads on. It isn't given the new tables.                           |
| The same streams on other PIDs, and the decoders can go on                   | The same run reads on: packets are passed on under the old PIDs and timestamps. |
| Anything else, such as another codec or resolution                           | A new ffmpeg run on the same connection, from right where the tables changed.   |

- **Why not always a new run:** it costs the page's players seconds without video (2.4 seconds to the first segment for a copy, 3.1 for a re-encode, on a test stream). ffmpeg also isn't given streams it doesn't know, because it would hold everything back until it had read up to 5 MB (`-probesize`).
- **When decoders can go on.** The reader holds the new PIDs' packets back until the video shows a picture to start at with byte for byte the same decoder settings, and the audio headers say what the old ones said. It gives up after 2.5 seconds or 4 MB, and a new run then gets what was held, so nothing is lost by the try. It can compare H.264 and HEVC video with AAC, MPEG or AC-3 audio. Anything else takes a new run.
- **Tables that don't settle** start ffmpeg less and less often: the wait between two starts doubles from 3 seconds up to a minute, until the tables said the same for a minute.
- **The controller allows for a change:** the time without video counts from the change, for the stall and for the failover. The standbys read the same broadcast, so a move would not help.

Limits:

- The tables are trusted over the data. Tables that keep changing what they say while the data stays the same cost a gap of a few seconds at each start.
- A change of the sound alone starts a new run in the middle of a group of pictures, so players wait up to two key frame intervals. With key frames 5 seconds apart that was 8.4 seconds, which is enough for a standby to take over.
- A source that isn't MPEG-TS goes to ffmpeg as it comes, and its layout isn't followed. ffmpeg 9 can't read AV1 or VP9 from MPEG-TS at all.

## Copying and re-encoding

Browsers play H.264. The full output is a copy while the source's video is H.264, and re-encoded at the broadcast's own size while it is anything else. The mode belongs to the ffmpeg run and not to the stream, so a broadcast can change between the two.

**Only a stream that [runs in full](engines.md#modes) is re-encoded**, since nobody watches the others' full output. An HEVC broadcast at 1080p50 took about 2.4 cores to re-encode, and its copy next to none. The controller tells the transcoder with every pipeline it starts, and whenever it changes (`PUT /pipelines/<id>/in-full`).

- A copy that browsers can't play is listed for no player that needs H.264. Its video still counts as playing.
- The switch happens on the same connection, right before the next key frame that has a timestamp: an ffmpeg run whose copy begins on a frame without one ends at once. Opening such a stream took 4 to 10 seconds in testing.
- The page's player plays on in a hidden tab, which counts as nobody watching. So the transcoder goes on re-encoding while the page asks for the full playlist (within 90 seconds, `PAGE_PLAYS_MS`).

## Preview modes

`PREVIEW_MODE` says how the live previews in the grid are made, by the same ffmpeg run. With `LOW_CPU_PREVIEWS` there are none, whatever `PREVIEW_MODE` says, and the page can't turn them on:

| Setting                  | Preview                       | Decodes         |
| ------------------------ | ----------------------------- | --------------- |
| `PREVIEW_MODE=video`     | live video                    | every frame     |
| `PREVIEW_MODE=keyframes` | live, a picture per key frame | key frames only |
| `LOW_CPU_PREVIEWS=true`  | a still picture               | key frames only |

- A re-encoded stream needs every frame decoded anyway, so its previews are made as with `video`.
- **The fallback.** Some broadcasts have no frames that ffmpeg takes for key frames. Decoding key frames only then gives no picture at all, and the stream would never count as playing. So when no frame came for 45 seconds (`KEY_FRAMES_PATIENCE_MS`) while data does, the stream's runs decode every frame from then on. A broadcast whose key frames are more than about 12 seconds apart gets there too.
- `aceswarm_pipeline_decoding` says how each stream is decoded.

## ffmpeg and gaps in the video's timestamps

ffmpeg 9.0.2 can stop for good when the video has a gap in its timestamps: it reads no more input, writes no more segments and never exits. Lost stretches of a P2P stream cause such gaps. The cause is a bug in ffmpeg's scheduler (still in its master): when an `fps` filter repeats a frame to fill the gap, nothing wakes the filter graph that has to send it.

So the preview doesn't use the `fps` filter. `select` keeps the first frame of each slot, and `-r` with `-fps_mode cfr` on the output repeats frames after the graph. The result is the same frame for frame, for the same CPU.

`ffmpeg-gaps.test.ts` runs the real ffmpeg on such streams. Its last test is the control: with the `fps` filter, ffmpeg must still freeze. When that test fails on a newer ffmpeg, the bug is fixed there and the workaround can go.

## A full output that stops

ffmpeg writes a segment to its file only when the next one starts, and a copy can only start one at a key frame. When a broadcast stops sending frames that ffmpeg takes for key frames, the full output stops while the frame count goes on, so nothing looks stalled. The segment in memory grows meanwhile, and when ffmpeg ends it writes all of it to `/hls` at once, which can fill that for every stream.

So the transcoder checks every second, and kills and restarts a stream's ffmpeg on the same source when:

- **the full output wrote no segment for `FULL_OUTPUT_STALL_SECONDS` (30)** while the run still made video. The setting has to be longer than the longest gap between key frames plus a segment, and well under the controller's `STARTUP_GRACE_SECONDS` (90), or
- **its memory grew by more than `FFMPEG_MAX_MEMORY_GROWTH_MB` (512)** over what it held a minute after its first video. The limit is on the growth, because what a run needs depends on the host: a re-encode takes about 400 MB on 4 cores and 1.1 GB on 24.

**When the new run stalls as well**, the broadcast has no key frames to cut a copy at, and the stream is re-encoded: x264 makes key frames of its own. For a 1080p25 stream that costs about 0.7 of a core more, and about twice that on a Raspberry Pi 5.

**It copies again once the key frames are back.** The reader looks for them in the source (`h264-cut-points.ts`), and a copy takes over after a minute in which they came no more than 5 seconds apart. Further apart, players would wait so long for the copy's first segment that the controller fails the stream over. A copy that fails again waits twice as long before the next try, up to half an hour.

The controller takes the stream for starting and not for stalled while the transcoder is at it (`restartedAt` in the status). `ffmpeg-full-stall.test.ts` and `ffmpeg-cut-points.test.ts` run all this with the real ffmpeg.
