# External players

How streams reach players outside the page, such as VLC, a TV app or an IPTV app. [External players](../external-players.md) explains it for users.

Each stream has a playlist for them, `/hls/<id>/external/index.m3u8`. It lists the same segments as the page's, plus a slate while no video comes. It has an address of its own so that the controller can tell who asks for it and count them as [viewers](engines.md#viewers).

The controller's proxy answers 404 for a stream that is not in the list, is disabled or is still being torn down, because the transcoder doesn't know which streams there are.

## Handing a stream over

**Open in external player** makes the address absolute with the page's own origin. On Android the page follows an intent link, which lets the system offer every player that takes HLS. Elsewhere it downloads an `.m3u` file. The page then stops its own player and reports that it watches nothing. What a browser on a real Android device does with the link hasn't been tried yet.

**Copy link** falls back to `document.execCommand("copy")` on plain HTTP, where browsers offer no clipboard, and shows the address when that fails too.

A held OK on a remote repeats and a second click is common, so the page ignores repeats of Enter on every button, and the buttons that swap places do nothing for a second after a press.

## The slate

The page's player waits when its playlist stops growing. Other players give up: the ones built on ffmpeg after 10 to 16 seconds, and all of them at the first playlist request that fails. So the external playlist always goes on. While no video comes it lists the **slate**, a picture that says "Waiting for video" with silent sound.

- **When it shows:** from the first request until the stream's first segment, and whenever no segment came for 5 seconds (`SLATE_AFTER_MS`), or for 3 seconds more than the stream's segments last when that is longer.
- **How it is made:** ffmpeg makes it once, when the transcoder starts, from `assets/slate.png`: 15 segments of 2 seconds. It is a loop with running timestamps, because one segment listed over and over stops players.
- **It is listed when a player asks**, without a timer, so a playlist nobody plays costs nothing.

### The playlist never runs ahead of time

The slate stands in for video that often comes after all: an engine that was starved delivers what it missed, at once or faster than in real time. A playlist that listed the slate and that video would grow by more than the time that passed. Every player would then be further behind the newest segment after each pause, until the files it asks for are gone and it ends. So (`external-playlist.ts`):

- **The playlist counts what it lists against the time that passed** (`Count`), and leaves out the older of the stream's segments that don't fit: they are the video the slate stood in for. An external player goes on with the newest video after a pause, where the page's player plays what it missed. The count ends once the stream made up for its pause and was listed for 30 seconds without a gap.
- **The stream comes back in one piece.** While the slate shows, the stream's segments wait until it made up for what it missed, or came in its own time for 10 seconds. Then the newest are listed, three at most. Listed as they came, the oldest would fit and the newest would not, and the oldest are the ones whose files go first.
- **A discontinuity stays listed for 20 seconds** (`KEEP_CHANGES_MS`). VLC reads the playlist again only once it has played what it had, up to 19 seconds later, and ends when a discontinuity came and went meanwhile.
- **ffmpeg keeps the files of the newest 40 seconds** of each run (`fullFilesKept`), because VLC can ask for a segment 19 seconds after it was listed, and ends on a 404. They live in memory (`HLS_TMPFS_SIZE`): about 45 MB for a stream of 8 Mbit/s, so 1 GB holds some 20 such streams. ffmpeg reports nothing when that is full, and every stream breaks up.

These numbers come from runs with VLC 3.0.20, mpv 0.37 and ffmpeg 6.1. The unit tests of `external-playlist.ts` hold the playlist to them over 150 random streams that pause and come back in different ways: it never lists more than the time that passed and 4 seconds, and never a file that is gone.

### Limits of the slate

- A restart of the controller or the transcoder still ends external players.
- External players see less of a stream that pauses than the page does, by up to the length of the pause, and by some 10 seconds more where the stream comes back in its own time.
- The slate also shows during short pauses that a player would have played through from its buffer. A source that delivers its video in lots more than 5 seconds apart gets the slate between them.
- A stream that makes up for a pause slowly (below about 1.4 times real time) skips a segment every so often while it does.
- VLC stands still for a moment when the slate takes over.
- The playlist can only tell how far a stream is behind from the video that came. So the count can end while the stream still makes up for a pause: 2 of 20,000 simulated streams were then further ahead than those 4 seconds, by 0.1 and 0.2 seconds.
- A segment that came in its own time can be left out all the same: right behind the slate, and in the half minute after the stream delivered faster than in real time. Apart from that, 8 of 20,000 simulated streams lost one, such as a stream that came back late and stayed so.
- On a broadcast with long segments, the slate's short ones make the playlist break two rules of RFC 8216 (section 6.2.2) for a while: it lasts less than three times its target duration, and the target duration changes.

`aceswarm_pipeline_slates_total` counts how often the slate took the place of a stream's video while a player asked.

## The broadcast's own audio tracks and video

Browsers need H.264 with AAC sound. Other players can play more, so they get more of the broadcast. `ORIGINAL_AUDIO_TRACKS` and `ORIGINAL_VIDEO` turn the two parts off.

### Every audio track

The full output's first audio track is the broadcast's first one as AAC stereo, which is what the page plays. Behind it come all the broadcast's audio tracks as they are. A copy takes no CPU, only the track's data in every segment.

- **A track that is listed but never sent is left out** (`-map 0:a:u:?`). With it, ffmpeg would end before it writes anything.
- **A track that stops holds the others up**, because ffmpeg writes tracks in the order of their timestamps and waits 10 seconds for a missing one. So such outputs wait less (`-max_interleave_delta`): 2 seconds for a copy, and 4 for a re-encode, whose video comes later than the copied sound by what the decoder and x264 hold back.
- **A track that was silent for 5 seconds is left out for the rest of the run** (`QuietTracks`). ffmpeg takes a step of more than 10 seconds in one track's timestamps for a break in the whole input, and would move every timestamp back and forth from then on. The next run has the track again. The video and the first audio stream are never left out, since the outputs are made of them. The rule only applies where the tables tell which audio stream ffmpeg takes for the first.

### The original video

A run that re-encodes because browsers don't play the codec also writes the video as it is, to an output of its own. A second playlist, `/hls/<id>/original/index.m3u8`, lists it, with the same slate and the same rules.

- The page offers it as **Original video**, and only while it differs from the first playlist.
- The first playlist stays the default, and the only one in the IPTV playlist, because its codec never changes. Players built on ffmpeg stay on the codec they started with: when the slate comes first, which is H.264, they never show the HEVC video behind it. VLC follows.
- When that output writes nothing for `FULL_OUTPUT_STALL_SECONDS`, the run starts again without it.

It hasn't been tried on a real Android device, in a TV's browser, or with a real broadcast that is not H.264.

## IPTV playlist

`GET /iptv.m3u8` lists every enabled stream for IPTV apps, with the address of its external playlist. The controller makes it for each request, so an app that was given the address keeps its list up to date by itself. **IPTV** in the page shows the address and has a link that downloads the file.

- **Whole addresses.** Apps take each address as it is written, so they are made from the request's `Host`, or from `X-Forwarded-Host` and `X-Forwarded-Proto` behind a reverse proxy. A client that sends those itself only gets its own playlist wrong. A host that isn't just a host and a port gets 400.
- **It waits for the stream list.** An app that got an empty playlist from a controller that just started would drop its channels.
- **Asking for it counts nobody** as a viewer, and doesn't wake AceSwarm.
- **Names.** Apps find a stream's name in different ways: Kodi takes what follows the line's last double quote, and VLC and mpv what follows its first comma. So the group comes first, in quotes and without a comma, and double quotes in a name become single ones. VLC still cuts "Sports One - HD" to "HD".
- It is sent as a download (`audio/x-mpegurl`), without HLS tags. No IPTV app has been tried yet.
