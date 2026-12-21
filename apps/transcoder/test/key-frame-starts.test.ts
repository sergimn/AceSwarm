import { describe, expect, it } from "vitest";
import { isKeyframeStart, mayTakeOverAt, startsTimedKeyframe, TAKE_OVER_PATIENCE_MS } from "../src/key-frame-starts.ts";
import { layoutOf } from "./fake-source.ts";

const HEVC = 0x24;
const START_CODE = [0, 0, 1];

/** HEVC NAL units of these types, each with a byte of payload. */
const hevc = (...types: number[]): Uint8Array =>
  Uint8Array.from(types.flatMap((type) => [...START_CODE, type << 1, 0x01, 0xaf]));
/** H.264 NAL units of these types, each with a byte of payload. */
const h264 = (...types: number[]): Uint8Array =>
  Uint8Array.from(types.flatMap((type) => [...START_CODE, 0x60 | type, 0xaf]));
/** An MPEG-2 picture header of this coding type (1 for I, 2 for P). */
const mpegPicture = (codingType: number): Uint8Array =>
  Uint8Array.from([...START_CODE, 0x00, 0x00, codingType << 3, 0xff]);

/** A TS packet on `pid` that begins a video PES, with a PTS unless `timed` is false, carrying `data`. */
function pesPacket(pid: number, data: Uint8Array, timed = true): Uint8Array {
  const pts = timed ? [0x21, 0x00, 0x01, 0x00, 0x01] : [];
  const header = [0, 0, 1, 0xe0, 0, 0, 0x80, timed ? 0x80 : 0x00, pts.length, ...pts];
  const packet = new Uint8Array(188).fill(0xff);
  packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10, ...header, ...data]);
  return packet;
}

/** A TS packet on PID 256 that goes on with a PES begun earlier, carrying `data` and then filler. */
function continuationOf(data: Uint8Array): Uint8Array {
  const packet = new Uint8Array(188).fill(0xff);
  packet.set([0x47, 0x01, 0x00, 0x11, ...data]);
  return packet;
}

/** A TS packet on `pid` that goes on with a PES begun earlier. */
function continuation(pid: number): Uint8Array {
  const packet = new Uint8Array(188).fill(0xaf);
  packet.set([0x47, pid >> 8, pid & 0xff, 0x11]);
  return packet;
}

// Delimiter, SEI, VPS, SPS, PPS, then the picture's slice: an IDR, a CRA, or a trailing picture.
const HEVC_IDR = hevc(35, 39, 32, 33, 34, 19);
const HEVC_CRA = hevc(35, 39, 32, 33, 34, 21);
const HEVC_TRAILING = hevc(35, 39, 1);

describe("isKeyframeStart", () => {
  it("takes an HEVC IRAP picture for a key frame, and any other picture for none", () => {
    expect(isKeyframeStart(HEVC_IDR, "hevc")).toBe(true);
    expect(isKeyframeStart(HEVC_CRA, "hevc")).toBe(true);
    expect(isKeyframeStart(HEVC_TRAILING, "hevc")).toBe(false);
  });

  it("goes by the parameter sets of an HEVC unit whose slice comes later", () => {
    expect(isKeyframeStart(hevc(35, 39, 32, 33), "hevc")).toBe(true);
    expect(isKeyframeStart(hevc(35, 39), "hevc")).toBe(false);
  });

  it("takes an H.264 IDR picture for a key frame, or a unit that begins with a sequence parameter set", () => {
    expect(isKeyframeStart(h264(9, 5), "h264")).toBe(true);
    expect(isKeyframeStart(h264(9, 1), "h264")).toBe(false);
    expect(isKeyframeStart(h264(9, 7, 8), "h264")).toBe(true);
  });

  it("takes an MPEG-2 sequence header or I picture for a key frame", () => {
    expect(isKeyframeStart(Uint8Array.from([...START_CODE, 0xb3, 0x2d]), "mpeg2video")).toBe(true);
    expect(isKeyframeStart(mpegPicture(1), "mpeg2video")).toBe(true);
    expect(isKeyframeStart(mpegPicture(2), "mpeg2video")).toBe(false);
  });

  it("takes any picture of a codec it doesn't know", () => {
    expect(isKeyframeStart(Uint8Array.of(1, 2, 3), "vc1")).toBe(true);
    expect(isKeyframeStart(Uint8Array.of(1, 2, 3), undefined)).toBe(true);
  });
});

describe("startsTimedKeyframe", () => {
  it("needs the start of a PES with a timestamp, whose picture is a key frame", () => {
    expect(startsTimedKeyframe(pesPacket(256, HEVC_IDR), 0, "hevc")).toBe(true);
    // A key frame sent without timestamps would end every ffmpeg run that copies the video from there.
    expect(startsTimedKeyframe(pesPacket(256, HEVC_IDR, false), 0, "hevc")).toBe(false);
    expect(startsTimedKeyframe(pesPacket(256, HEVC_TRAILING), 0, "hevc")).toBe(false);
    expect(startsTimedKeyframe(continuation(256), 0, "hevc")).toBe(false);
  });

  it("reads the packet where it is in the buffer", () => {
    const buffer = new Uint8Array(3 * 188);
    buffer.set(pesPacket(256, HEVC_IDR), 188);
    expect(startsTimedKeyframe(buffer, 188, "hevc")).toBe(true);
  });
});

describe("startsTimedKeyframe with parameter sets that fill the unit's first packet", () => {
  // The access unit delimiter and the parameter sets, as an encoder that repeats them sends with every picture.
  const sets = hevc(35, 32, 33, 34);
  const first = pesPacket(256, sets);

  it("looks for the first slice in the next packets of its PID", () => {
    const trailing = Buffer.concat([first, pesPacket(257, h264(1)), continuationOf(hevc(1))]);
    expect(startsTimedKeyframe(trailing, 0, "hevc")).toBe(false);
    const key = Buffer.concat([first, continuationOf(hevc(19))]);
    expect(startsTimedKeyframe(key, 0, "hevc")).toBe(true);
    // SEI (captions, say) that take several packets before the slice.
    const filler = Array.from({ length: 5 }, () => continuationOf(new Uint8Array(0)));
    const longTrailing = Buffer.concat([first, ...filler, continuationOf(hevc(1))]);
    const longKey = Buffer.concat([first, ...filler, continuationOf(hevc(19))]);
    expect(startsTimedKeyframe(longTrailing, 0, "hevc")).toBe(false);
    expect(startsTimedKeyframe(longKey, 0, "hevc")).toBe(true);
  });

  it("takes none whose first slice is past the lookahead's limit: what comes after it may say otherwise", () => {
    const past = Array.from({ length: 31 }, () => continuationOf(new Uint8Array(0)));
    const key = Buffer.concat([first, ...past, continuationOf(hevc(19))]);
    const ended = Buffer.concat([first, ...past, pesPacket(256, hevc(1))]);
    expect(startsTimedKeyframe(key, 0, "hevc")).toBe(false);
    expect(startsTimedKeyframe(ended, 0, "hevc")).toBe(false);
    // Within it, a unit that ends without a slice counts by its parameter sets.
    const within = Buffer.concat([first, ...past.slice(1), pesPacket(256, hevc(1))]);
    expect(startsTimedKeyframe(within, 0, "hevc")).toBe(true);
  });

  it("takes none where the next packets aren't there yet, and the parameter sets for a key frame where the unit ends without a slice", () => {
    // Its slice is in the reader's next chunk: it may be a trailing picture's.
    expect(startsTimedKeyframe(first, 0, "hevc")).toBe(false);
    const nextUnit = Buffer.concat([first, pesPacket(256, hevc(1))]);
    expect(startsTimedKeyframe(nextUnit, 0, "hevc")).toBe(true);
  });
});

describe("mayTakeOverAt", () => {
  const layout = layoutOf(256, HEVC);

  it("takes a timed key frame of the layout's video, and nothing on another PID", () => {
    expect(mayTakeOverAt(layout, pesPacket(256, HEVC_IDR), 0, 256, 0)).toBe(true);
    expect(mayTakeOverAt(layout, pesPacket(256, HEVC_TRAILING), 0, 256, 0)).toBe(false);
    expect(mayTakeOverAt(layout, pesPacket(257, HEVC_IDR), 0, 257, 0)).toBe(false);
  });

  it("tells key frames by the codec ffmpeg found where the tables name another", () => {
    // The tables say H.264; the video is HEVC.
    const named = layoutOf(256);
    expect(mayTakeOverAt(named, pesPacket(256, HEVC_IDR), 0, 256, 0, "hevc")).toBe(true);
    expect(mayTakeOverAt(named, pesPacket(256, HEVC_TRAILING), 0, 256, 0, "hevc")).toBe(false);
    // Read as H.264, HEVC's key frames would be none.
    expect(mayTakeOverAt(named, pesPacket(256, HEVC_IDR), 0, 256, 0)).toBe(false);
  });

  it("takes any timed picture once it waited long enough for a key frame", () => {
    const trailing = pesPacket(256, HEVC_TRAILING);
    expect(mayTakeOverAt(layout, trailing, 0, 256, TAKE_OVER_PATIENCE_MS - 1)).toBe(false);
    expect(mayTakeOverAt(layout, trailing, 0, 256, TAKE_OVER_PATIENCE_MS)).toBe(true);
    // Still not one without a timestamp, nor the middle of a PES.
    expect(mayTakeOverAt(layout, pesPacket(256, HEVC_IDR, false), 0, 256, TAKE_OVER_PATIENCE_MS)).toBe(false);
    expect(mayTakeOverAt(layout, continuation(256), 0, 256, TAKE_OVER_PATIENCE_MS)).toBe(false);
  });

  it("takes no packet of a layout without known video, however long it waited: nothing tells where its pictures begin", () => {
    const audioOnly = { ...layout, programs: [{ ...layout.programs[0]!, streams: [layout.programs[0]!.streams[1]!] }] };
    expect(mayTakeOverAt(audioOnly, continuation(257), 0, 257, 0)).toBe(false);
    expect(mayTakeOverAt(audioOnly, continuation(257), 0, 257, TAKE_OVER_PATIENCE_MS)).toBe(false);
  });
});
