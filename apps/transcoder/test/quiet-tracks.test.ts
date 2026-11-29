import { describe, expect, it } from "vitest";
import { packetParts } from "../src/es-headers.ts";
import { PidMoves } from "../src/pid-moves.ts";
import { QUIET_TICKS, QuietTracks } from "../src/quiet-tracks.ts";
import { isAudio, TsTables, type Layout, type StreamEntry } from "../src/ts-tables.ts";
import { adtsFrame, FRAME, h264Unit, TsWriter, WRAP } from "./es-fixtures.ts";
import { concatBytes, patPackets, pmtPackets, tablePackets, type TableStream } from "./ts-fixtures.ts";

const VIDEO = 256;
const FIRST = 257;
const SECOND = 258;
const THIRD = 259;
const SECOND_TICKS = 90_000;
/** H.264 with AAC, and MPEG audio and AC-3 behind it. */
const STREAMS: TableStream[] = [
  { pid: VIDEO, type: 0x1b },
  { pid: FIRST, type: 0x0f },
  { pid: SECOND, type: 0x03 },
  { pid: THIRD, type: 0x81 },
];

function layoutOf(packets: Uint8Array): Layout {
  const tables = new TsTables();
  let layout: Layout | undefined;
  for (let at = 0; at < packets.length; at += 188) {
    layout = tables.packet(packets, at) ?? layout;
  }
  if (layout === undefined) {
    throw new Error("the tables gave no layout");
  }
  return layout;
}

const LAYOUT = layoutOf(tablePackets(STREAMS));

/** A broadcast of pictures 25 times a second, each with a frame of sound on every track that sends. */
class Broadcast {
  pts: number;
  private readonly writer = new TsWriter();
  private readonly video: boolean;

  constructor(options: { start?: number; video?: boolean } = {}) {
    this.pts = options.start ?? 900_000;
    this.video = options.video ?? true;
  }

  /** `seconds` of the broadcast, with sound on `tracks`. */
  send(seconds: number, tracks: readonly number[]): Uint8Array {
    const out: Uint8Array[] = [];
    for (let frame = 0; frame < seconds * 25; frame += 1) {
      if (this.video) {
        out.push(this.writer.pes(VIDEO, "video", h264Unit(frame % 50 === 0 ? "idr" : "p"), { pts: this.pts }));
      }
      for (const pid of tracks) {
        out.push(this.writer.pes(pid, "audio", adtsFrame(), { pts: this.pts }));
      }
      this.pts = (this.pts + FRAME) % WRAP;
    }
    return concatBytes(...out);
  }

  /** The stream loses `seconds` on its way: every track misses them alike. */
  lose(seconds: number): void {
    this.pts = (this.pts + seconds * SECOND_TICKS) % WRAP;
  }
}

const pidOf = (bytes: Uint8Array, at: number): number => (((bytes[at + 1] ?? 0) & 0x1f) << 8) | (bytes[at + 2] ?? 0);

/** How many packets of each PID are in `bytes`, of those that `keep` takes. */
function count(bytes: Uint8Array, keep: (pid: number, at: number) => boolean = () => true): Map<number, number> {
  const counts = new Map<number, number>();
  for (let at = 0; at < bytes.length; at += 188) {
    const pid = pidOf(bytes, at);
    if (keep(pid, at)) {
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
  }
  return counts;
}

/** How many packets of each PID the run gets of `bytes`. */
function taken(quiet: QuietTracks, bytes: Uint8Array): Map<number, number> {
  return count(bytes, (pid, at) => quiet.takes(pid, bytes, at, packetParts(bytes, at)));
}

function entry(type: number, descriptors: number[] = []): StreamEntry {
  return { pid: 1, type, descriptors: Uint8Array.from(descriptors) };
}

const ALL = [FIRST, SECOND, THIRD];
const QUIET_SECONDS = QUIET_TICKS / SECOND_TICKS;

describe("QuietTracks", () => {
  it("goes on without a copied track that sent nothing for five seconds, for the rest of the run", () => {
    const quiet = new QuietTracks(LAYOUT);
    const broadcast = new Broadcast();
    expect(taken(quiet, broadcast.send(4, ALL)).get(SECOND)).toBe(100);
    // The second track is away for a little longer than the limit, the third for a little less.
    taken(quiet, broadcast.send(QUIET_SECONDS - 1, [FIRST]));
    taken(quiet, broadcast.send(2, [FIRST, THIRD]));
    const minute = broadcast.send(60, ALL);
    const sent = count(minute);
    const back = taken(quiet, minute);
    expect(sent.get(SECOND)).toBe(1500);
    expect(back.get(SECOND)).toBeUndefined();
    for (const pid of [VIDEO, FIRST, THIRD]) {
      expect(back.get(pid), String(pid)).toBe(sent.get(pid));
    }
  });

  it("takes a copied track that was away for less than that", () => {
    const quiet = new QuietTracks(LAYOUT);
    const broadcast = new Broadcast();
    taken(quiet, broadcast.send(4, ALL));
    taken(quiet, broadcast.send(QUIET_SECONDS - 1, [FIRST]));
    expect(taken(quiet, broadcast.send(4, ALL)).get(SECOND)).toBe(100);
    // Each time: what counts is how long it was away at a stretch.
    taken(quiet, broadcast.send(QUIET_SECONDS - 1, [FIRST]));
    expect(taken(quiet, broadcast.send(4, ALL)).get(SECOND)).toBe(100);
  });

  it("counts a stretch that every track misses as no time, whichever track comes first after it", () => {
    for (const first of [VIDEO, SECOND]) {
      const quiet = new QuietTracks(LAYOUT);
      const broadcast = new Broadcast({ start: WRAP - 30 * SECOND_TICKS });
      taken(quiet, broadcast.send(4, ALL));
      broadcast.lose(40);
      const after = broadcast.send(4, ALL);
      // The same packets with one of the second track's first.
      const at = Array.from({ length: after.length / 188 }, (_unused, index) => index * 188).find(
        (start) => pidOf(after, start) === SECOND,
      );
      const head = at === undefined || first === VIDEO ? new Uint8Array(0) : after.slice(at, at + 188);
      expect(taken(quiet, concatBytes(head, after)).get(SECOND), String(first)).toBe(head.length / 188 + 100);
    }
  });

  it("never leaves out the video or the first audio track", () => {
    const quiet = new QuietTracks(LAYOUT);
    const broadcast = new Broadcast();
    taken(quiet, broadcast.send(4, ALL));
    taken(quiet, broadcast.send(30, [SECOND, THIRD]));
    const after = broadcast.send(4, ALL);
    expect(taken(quiet, after)).toEqual(count(after));
  });

  it("goes by the first audio track's time where the broadcast has no video", () => {
    const radio = layoutOf(tablePackets(STREAMS.slice(1)));
    const quiet = new QuietTracks(radio);
    const broadcast = new Broadcast({ video: false });
    taken(quiet, broadcast.send(4, ALL));
    taken(quiet, broadcast.send(QUIET_SECONDS + 1, [FIRST, THIRD]));
    const back = taken(quiet, broadcast.send(4, ALL));
    expect(back.get(SECOND)).toBeUndefined();
    expect(back.get(THIRD)).toBe(100);
  });

  it("knows E-AC-3 and DTS for audio, and video of any codec", () => {
    const streams: TableStream[] = [
      { pid: VIDEO, type: 0x02 },
      { pid: FIRST, type: 0x06, descriptors: [0x7a, 0] },
      { pid: SECOND, type: 0x87 },
      { pid: THIRD, type: 0x06, descriptors: [0x7b, 0] },
      // Teletext: no stream of the run's.
      { pid: 260, type: 0x06, descriptors: [0x56, 0] },
    ];
    const quiet = new QuietTracks(layoutOf(tablePackets(streams)));
    const broadcast = new Broadcast();
    taken(quiet, broadcast.send(4, ALL));
    taken(quiet, broadcast.send(QUIET_SECONDS + 1, [FIRST]));
    const back = taken(quiet, broadcast.send(4, ALL));
    expect(back.get(FIRST)).toBe(100);
    expect(back.get(SECOND)).toBeUndefined();
    expect(back.get(THIRD)).toBeUndefined();
  });

  it("leaves nothing out where the tables don't tell which streams are audio", () => {
    // A private stream that names no format, AAC in LATM (which ffmpeg only knows by its data), and
    // a broadcast with two programs.
    const unknown = layoutOf(tablePackets([...STREAMS, { pid: 260, type: 0x06 }]));
    const latm = layoutOf(tablePackets([...STREAMS, { pid: 260, type: 0x11 }]));
    const programs = layoutOf(
      concatBytes(
        patPackets([
          [1, 0x10_00],
          [2, 0x10_01],
        ]),
        pmtPackets(STREAMS, 0, 0x10_00, 1),
        pmtPackets([{ pid: 300, type: 0x1b }], 0, 0x10_01, 2),
      ),
    );
    expect(programs.programs).toHaveLength(2);
    for (const layout of [unknown, latm, programs]) {
      const quiet = new QuietTracks(layout);
      const broadcast = new Broadcast();
      taken(quiet, broadcast.send(4, ALL));
      taken(quiet, broadcast.send(30, [FIRST]));
      expect(taken(quiet, broadcast.send(4, ALL)).get(SECOND)).toBe(100);
    }
  });
});

describe("isAudio", () => {
  it("is true for what ffmpeg takes for audio from the tables alone, and for nothing else", () => {
    for (const type of [0x03, 0x04, 0x0f, 0x81, 0x87]) {
      expect(isAudio(entry(type)), String(type)).toBe(true);
    }
    for (const tag of [0x6a, 0x7a, 0x7b]) {
      expect(isAudio(entry(0x06, [0x0a, 4, 0x65, 0x6e, 0x67, 0, tag, 0])), String(tag)).toBe(true);
    }
    // Video, a private stream that names no format, one that says it is HEVC, teletext, and cue messages.
    expect(isAudio(entry(0x1b))).toBe(false);
    expect(isAudio(entry(0x06))).toBe(false);
    expect(isAudio(entry(0x06, [0x05, 4, 0x48, 0x45, 0x56, 0x43, 0x6a, 0]))).toBe(false);
    expect(isAudio(entry(0x06, [0x56, 0]))).toBe(false);
    expect(isAudio(entry(0x86))).toBe(false);
    // Audio that ffmpeg knows only once it has read some: AAC in LATM, DTS by type, the AAC descriptor.
    expect(isAudio(entry(0x11))).toBe(false);
    expect(isAudio(entry(0x82))).toBe(false);
    expect(isAudio(entry(0x06, [0x7c, 0]))).toBe(false);
  });
});

describe("PidMoves with a copied track that goes quiet", () => {
  it("drops the track's packets once it is back, and passes everything else", () => {
    const moves = new PidMoves(() => 0);
    moves.begin(LAYOUT);
    const broadcast = new Broadcast();
    const given = (bytes: Uint8Array): Map<number, Set<string>> => {
      const seen = new Map<number, Set<string>>();
      for (let at = 0; at < bytes.length; at += 188) {
        const pid = pidOf(bytes, at);
        const verdict = moves.packet(bytes, at, pid, false);
        const verdicts = seen.get(pid) ?? new Set<string>();
        seen.set(pid, verdicts.add(typeof verdict === "string" ? verdict : "other"));
      }
      return seen;
    };
    expect(given(broadcast.send(4, ALL)).get(SECOND)).toEqual(new Set(["pass"]));
    given(broadcast.send(QUIET_SECONDS + 1, [FIRST, THIRD]));
    const back = given(broadcast.send(4, ALL));
    expect(back.get(SECOND)).toEqual(new Set(["drop"]));
    for (const pid of [VIDEO, FIRST, THIRD]) {
      expect(back.get(pid), String(pid)).toEqual(new Set(["pass"]));
    }
    // The tables change and leave the run's streams where they are: the track is still out.
    const gained = layoutOf(tablePackets([...STREAMS, { pid: 261, type: 0x0f }]));
    expect(moves.consider(gained)).toBe("carried");
    expect(given(broadcast.send(1, ALL)).get(SECOND)).toEqual(new Set(["drop"]));
    // The stream's next run has it again.
    moves.begin(LAYOUT);
    expect(given(broadcast.send(1, ALL)).get(SECOND)).toEqual(new Set(["pass"]));
  });
});
