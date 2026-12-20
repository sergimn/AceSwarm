import { packetParts, pesStart } from "./es-headers.ts";
import { PACKET_BYTES } from "./ts-packets.ts";
import { firstVideo, type Layout } from "./ts-tables.ts";

/**
 * How long a new run waits for a key frame with a timestamp to take over at (see `mayTakeOverAt`)
 * before it takes any picture with one: a broadcast's key frames come every few seconds, and one
 * that never times them must not keep the stream from switching.
 */
export const TAKE_OVER_PATIENCE_MS = 10_000;
/**
 * How many packets of a unit's PID are looked at for its first slice: its parameter sets and SEI
 * (captions among them) fit in a few. Only while a hand-over waits, and only up to the first slice.
 */
const HEAD_PACKETS = 32;
const SYNC_BYTE = 0x47;
/** H.264 NAL unit types (ITU-T H.264, table 7-1): an IDR slice, the highest slice type, and a sequence parameter set. */
const H264_IDR = 5;
const H264_LAST_SLICE = 5;
const H264_SPS = 7;
/** HEVC NAL unit types (ITU-T H.265, table 7-1): the IRAP pictures, the first non-VCL type, and the parameter sets. */
const HEVC_FIRST_IRAP = 16;
const HEVC_LAST_IRAP = 23;
const HEVC_FIRST_NON_VCL = 32;
const HEVC_VPS = 32;
const HEVC_SPS = 33;
/** MPEG-1/2 video start codes: a picture, a sequence header and a group of pictures; an I picture's coding type. */
const MPEG_PICTURE = 0x00;
const MPEG_SEQUENCE = 0xb3;
const MPEG_GOP = 0xb8;
const MPEG_INTRA = 1;

/**
 * Whether the packet at `at` begins an access unit of video in `codec` that a new ffmpeg run can
 * begin on: the start of a PES with a timestamp, whose picture is a key frame.
 *
 * Both are needed for the outputs that copy the video. ffmpeg drops a copied video's packets
 * before its first key frame, and its MPEG-TS muxer refuses a first packet without timestamps
 * ("first pts and dts value must be set"), which ends the whole run: some broadcasts send key
 * frames whose PES has none (an HEVC one sent 2 of 9 that way). A run that begins on one of
 * those fails before any video.
 *
 * The unit is looked at up to its first slice: in this packet, and in the next ones of its PID
 * that `data` holds already (see `unitHead`). Some encoders send parameter sets with every
 * picture, and with them the first slice is often in the second packet. A unit whose first slice
 * isn't in `data` yet counts as none: the hand-over waits for the next one. One that ends
 * without a slice where `data` has all of it counts as a key frame when it carries parameter sets
 * (encoders send them with key frames). A codec it doesn't know takes any unit that has a timestamp.
 */
export function startsTimedKeyframe(data: Uint8Array, at: number, codec: string | undefined): boolean {
  const pes = pesStart(data, at, packetParts(data, at));
  if (pes?.pts === undefined) {
    return false;
  }
  const { head, complete } = unitHead(data, at, pes.dataAt);
  return isKeyframeStart(head, codec, complete);
}

/**
 * The start of the unit whose PES begins in the packet at `at`, its data from `dataAt`: what it
 * has in that packet, then in the next `HEAD_PACKETS` of its PID in `data`, up to the next unit.
 */
function unitHead(data: Uint8Array, at: number, dataAt: number): { head: Uint8Array; complete: boolean } {
  const pid = pidAt(data, at);
  const parts = [data.subarray(dataAt, at + PACKET_BYTES)];
  let complete = false;
  for (
    let next = at + PACKET_BYTES;
    parts.length < HEAD_PACKETS && next + PACKET_BYTES <= data.length;
    next += PACKET_BYTES
  ) {
    if (data[next] !== SYNC_BYTE) {
      break;
    }
    if (pidAt(data, next) !== pid) {
      continue;
    }
    const following = packetParts(data, next);
    if (following.unitStart) {
      complete = true;
      break;
    }
    if (following.payloadAt >= 0) {
      parts.push(data.subarray(following.payloadAt, next + PACKET_BYTES));
    }
  }
  // All of it only up to the next unit: where `data` or the limit ran out first, the rest may hold its first slice.
  return { head: Buffer.concat(parts), complete };
}

const pidAt = (data: Uint8Array, at: number): number => (((data[at + 1] ?? 0) & 0x1f) << 8) | (data[at + 2] ?? 0);

/**
 * Whether a new run can take over right before the packet at `at`, on `pid`, of a stream in
 * `layout`: the packet begins a key frame of the layout's video with a timestamp (see
 * `startsTimedKeyframe`), or any picture with one once the new run waited `TAKE_OVER_PATIENCE_MS`
 * for that (`waitedMs` says how long it did). `codec` is the video's where it isn't the one the
 * tables name. A layout without known video takes none: nothing
 * tells where its pictures begin.
 */
export function mayTakeOverAt(
  layout: Layout,
  data: Uint8Array,
  at: number,
  pid: number,
  waitedMs: number,
  codec?: string,
): boolean {
  const video = firstVideo(layout);
  if (video?.pid !== pid) {
    return false;
  }
  return startsTimedKeyframe(data, at, waitedMs < TAKE_OVER_PATIENCE_MS ? (codec ?? video.codec) : undefined);
}

/** Whether the start of an access unit, as its PES carries it, is that of a key frame (see `startsTimedKeyframe`). */
export function isKeyframeStart(head: Uint8Array, codec: string | undefined, complete = true): boolean {
  if (codec === "hevc") {
    return byNalUnits(
      head,
      complete,
      (byte) => (byte >> 1) & 0x3f,
      (type) => {
        if (type < HEVC_FIRST_NON_VCL) {
          return type >= HEVC_FIRST_IRAP && type <= HEVC_LAST_IRAP ? "key" : "not";
        }
        return type === HEVC_VPS || type === HEVC_SPS ? "sets" : undefined;
      },
    );
  }
  if (codec === "h264") {
    return byNalUnits(
      head,
      complete,
      (byte) => byte & 0x1f,
      (type) => {
        if (type >= 1 && type <= H264_LAST_SLICE) {
          return type === H264_IDR ? "key" : "not";
        }
        return type === H264_SPS ? "sets" : undefined;
      },
    );
  }
  if (codec === "mpeg1video" || codec === "mpeg2video") {
    return byNalUnits(head, complete, (byte) => byte, mpegVerdict);
  }
  return true;
}

/** What an MPEG-1/2 video start code says of its picture: the coding type is in the 2nd byte after a picture's (ISO/IEC 13818-2, 6.2.3). */
function mpegVerdict(code: number, unit: Uint8Array): "key" | "not" | undefined {
  if (code === MPEG_SEQUENCE || code === MPEG_GOP) {
    return "key";
  }
  if (code !== MPEG_PICTURE) {
    return undefined;
  }
  return (((unit[2] ?? 0) >> 3) & 0x07) === MPEG_INTRA ? "key" : "not";
}

/**
 * Walks the units after each start code (`00 00 01`) of `head`, telling each one's type (from its
 * first byte, by `typeOf`) to `verdict`, until that says the picture is a key frame or not.
 * Without a verdict by the end, parameter sets that came count for a key frame, unless the unit
 * goes on past `head` (`complete` false): its first slice may say otherwise, so it counts as none.
 */
function byNalUnits(
  head: Uint8Array,
  complete: boolean,
  typeOf: (byte: number) => number,
  verdict: (type: number, unit: Uint8Array) => "key" | "not" | "sets" | undefined,
): boolean {
  let sets = false;
  for (let at = 0; at + 3 < head.length; at += 1) {
    if (head[at] !== 0 || head[at + 1] !== 0 || head[at + 2] !== 1) {
      continue;
    }
    const unit = head.subarray(at + 3);
    const said = verdict(typeOf(unit[0] ?? 0), unit);
    if (said === "key" || said === "not") {
      return said === "key";
    }
    sets ||= said === "sets";
    at += 2;
  }
  return complete && sets;
}
