/**
 * Runs the real ffmpeg of the transcoder image on broadcasts with several audio tracks and with
 * HEVC video, to see what its outputs carry: the full output's audio tracks (see `fullAudio`) and
 * the output with the broadcast's own video (see `Generation.original`). Unit tests only see the
 * command line; which tracks ffmpeg then writes, in which order, and what it does with a track
 * the broadcast lists but doesn't send, or one that stops and comes back, only ffmpeg shows.
 *
 * It only runs with `FFMPEG_BIN` set to the ffmpeg 9.0.2 binary of the transcoder image, as
 * `ffmpeg-gaps.test.ts` does (see there for how to get it).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFfmpegArgs, type FfmpegPlan } from "../src/ffmpeg-args.ts";
import { PidMoves } from "../src/pid-moves.ts";
import { TsTables, type Layout } from "../src/ts-tables.ts";

const FFMPEG = process.env["FFMPEG_BIN"];

const PACKET = 188;

/** An audio track of a test broadcast: how ffmpeg encodes it as the output's track `index`, and its language. */
interface Track {
  codec: (index: string) => string[];
  language: string;
}

const MP2: Track = { codec: (index) => [`-c:a:${index}`, "mp2", `-b:a:${index}`, "128k"], language: "spa" };
const AC3_SURROUND: Track = {
  codec: (index) => [`-c:a:${index}`, "ac3", `-b:a:${index}`, "384k", `-ac:a:${index}`, "6"],
  language: "eng",
};
const AAC: Track = { codec: (index) => [`-c:a:${index}`, "aac", `-b:a:${index}`, "96k"], language: "qaa" };

/**
 * Some seconds (eight unless told otherwise) of a test picture as the `video` options encode it,
 * with a key frame every two, and with the audio tracks given: each a tone, in mono unless its
 * options say otherwise.
 */
function broadcast(file: string, video: string[], audio: Track[], seconds = 8): Buffer {
  const tones = audio.flatMap((_, index) => [
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${String(440 + index * 220)}:sample_rate=48000`,
  ]);
  const tracks = audio.flatMap((track, index) => [
    "-map",
    `${String(index + 1)}:a`,
    ...track.codec(String(index)),
    `-metadata:s:a:${String(index)}`,
    `language=${track.language}`,
  ]);
  const picture = ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=480x270:rate=25"];
  const encoded = ["-t", String(seconds), "-map", "0:v", ...video, "-g", "50"];
  const made = spawnSync(FFMPEG ?? "ffmpeg", [...picture, ...tones, ...encoded, ...tracks, "-f", "mpegts", file], {
    encoding: "utf8",
  });
  expect(made.status, made.stderr).toBe(0);
  return readFileSync(file);
}

/** The PID ffmpeg gives a broadcast's second audio track: the video is on 0x100, the first audio track on 0x101. */
const SECOND_AUDIO = 0x1_02;

const pidAt = (stream: Buffer, at: number): number => (((stream[at + 1] ?? 0) & 0x1f) << 8) | (stream[at + 2] ?? 0);

/**
 * The stream without the packets of its second audio track, from the part `from` of it up to the
 * part `to` (all of them unless told otherwise): its tables still list the track.
 */
function withoutSecondAudio(stream: Buffer, from = 0, to = 1): Buffer {
  const kept: Buffer[] = [];
  for (let at = 0; at + PACKET <= stream.length; at += PACKET) {
    if (at < from * stream.length || at >= to * stream.length || pidAt(stream, at) !== SECOND_AUDIO) {
      kept.push(stream.subarray(at, at + PACKET));
    }
  }
  expect(kept.length * PACKET, "packets of the second audio track").toBeLessThan(stream.length);
  return Buffer.concat(kept);
}

/** What of the stream the source's reader passes on to a run that starts with it (see `PidMoves`). */
function asRead(stream: Buffer): Buffer {
  const tables = new TsTables();
  let layout: Layout | undefined;
  for (let at = 0; at + PACKET <= stream.length && layout === undefined; at += PACKET) {
    layout = tables.packet(stream, at);
  }
  if (layout === undefined) {
    throw new Error("the broadcast has no tables");
  }
  const moves = new PidMoves(() => 0);
  moves.begin(layout);
  const kept: Buffer[] = [];
  for (let at = 0; at + PACKET <= stream.length; at += PACKET) {
    const pid = pidAt(stream, at);
    if (moves.packet(stream, at, pid, tables.carriesTables(pid)) === "pass") {
      kept.push(stream.subarray(at, at + PACKET));
    }
  }
  return Buffer.concat(kept);
}

/** What ffmpeg did with a broadcast it got at once on its standard input. */
function run(args: string[], stream: Buffer): { code: number | null; stderr: string } {
  const done = spawnSync(FFMPEG ?? "ffmpeg", args, { input: stream, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: done.status, stderr: done.stderr };
}

/**
 * Gives ffmpeg a broadcast at once and leaves its input open, as a live source's is: at the end
 * of its input ffmpeg writes out all it holds. The input ends when `until` says so, or after half
 * a minute. Tells whether `until` came true, and how ffmpeg exited.
 */
async function live(
  args: string[],
  stream: Buffer,
  until: () => boolean,
): Promise<{ met: boolean; code: number | null }> {
  const child = spawn(FFMPEG ?? "ffmpeg", args, { stdio: ["pipe", "ignore", "ignore"] });
  child.stdin.on("error", () => undefined);
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", resolve);
  });
  child.stdin.write(stream);
  const deadline = Date.now() + 30_000;
  while (!until() && Date.now() < deadline && child.exitCode === null) {
    await sleep(100);
  }
  const met = until();
  child.stdin.end();
  return { met, code: await exited };
}

/** The segments an output of a run wrote, in order. */
function segments(plan: FfmpegPlan, output: string): string[] {
  return readdirSync(join(plan.directory, output))
    .filter((file) => file.endsWith(".ts"))
    .toSorted((one, other) => one.localeCompare(other))
    .map((file) => join(plan.directory, output, file));
}

/** How long each segment of the full output's playlist lasts, as the playlist says, in seconds. */
function listed(plan: FfmpegPlan): number[] {
  const playlist = readFileSync(join(plan.directory, "full", "index.m3u8"), "utf8");
  return playlist
    .matchAll(/#EXTINF:([\d.]+)/g)
    .map((match) => Number(match[1]))
    .toArray();
}

/** How many packets a segment has on a PID. */
function packetsOn(file: string, pid: number): number {
  const bytes = readFileSync(file);
  let packets = 0;
  for (let at = 0; at + PACKET <= bytes.length; at += PACKET) {
    packets += pidAt(bytes, at) === pid ? 1 : 0;
  }
  return packets;
}

/** How often ffmpeg said that it moved the input's timestamps for a break in them. */
const breaks = (stderr: string): number => stderr.split("timestamp discontinuity").length - 1;

/** How many segments an output of a run wrote so far. */
function count(plan: FfmpegPlan, output: string): number {
  return segments(plan, output).length;
}

/**
 * The tracks of a segment as ffmpeg reads them, in the order of their PIDs: for each its PID, its
 * codec, for sound its channels, and its language where it has one.
 */
function tracksOf(file: string): string[] {
  const { stderr } = spawnSync(FFMPEG ?? "ffmpeg", ["-hide_banner", "-i", file], { encoding: "utf8" });
  const tracks: string[] = [];
  for (const line of stderr.split("\n")) {
    const stream = /Stream #0:\d+\[(0x[0-9a-f]+)\](?:\((\w+)\))?: (Video|Audio): (\w+)/.exec(line);
    if (stream !== null) {
      const [, pid = "", language, kind, codec = ""] = stream;
      const channels = kind === "Audio" ? (/ Hz, ([^,]+),/.exec(line)?.[1] ?? "?") : undefined;
      tracks.push([pid, codec, channels, language].filter((part) => part !== undefined).join(" "));
    }
  }
  return tracks.toSorted((one, other) => one.localeCompare(other));
}

describe.skipIf(FFMPEG === undefined)("ffmpeg with a broadcast's own audio tracks and video", () => {
  let directory: string;
  /** H.264 with three audio tracks on PIDs 0x101 to 0x103: MP2, AC-3 5.1 and AAC. */
  let threeTracks: Buffer;
  /** HEVC with two audio tracks: AC-3 5.1 and MP2. */
  let hevc: Buffer;
  /** H.264 without sound. */
  let silent: Buffer;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "aceswarm-original-"));
    const h264 = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-b:v", "800k"];
    threeTracks = broadcast(join(directory, "three.ts"), h264, [MP2, AC3_SURROUND, AAC]);
    silent = broadcast(join(directory, "silent.ts"), h264, []);
    const h265 = ["-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error:bframes=0"];
    hevc = broadcast(join(directory, "hevc.ts"), h265, [AC3_SURROUND, MP2]);
  }, 120_000);

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function plan(name: string, options: Partial<FfmpegPlan>): FfmpegPlan {
    const output = join(directory, name);
    for (const folder of ["full", "preview", "original"]) {
      mkdirSync(join(output, folder), { recursive: true });
    }
    return {
      directory: output,
      fullMode: "copy",
      previewMode: "video",
      previewHeight: 270,
      previewFps: 15,
      previewBitrateKbps: 400,
      fullTranscodeMaxHeight: 1080,
      audioBitrateKbps: 128,
      segmentSeconds: 2,
      playlistSize: 6,
      thumbnailIntervalSeconds: 10,
      inputTimeoutSeconds: 60,
      ...options,
    };
  }

  it("puts an AAC stereo track first in the full output and the broadcast's tracks behind it, as they are", () => {
    const copies = plan("copies", { originalAudio: true });
    const outcome = run(buildFfmpegArgs(copies), threeTracks);
    expect(outcome.code, outcome.stderr.slice(-2000)).toBe(0);
    const written = segments(copies, "full");
    expect(written.length).toBeGreaterThan(2);
    // The page's player takes the audio track with the lowest PID: the AAC one made of the first,
    // in stereo whatever that one has.
    expect(tracksOf(written[1] ?? "")).toEqual([
      "0x100 h264",
      "0x101 aac stereo spa",
      "0x102 mp2 mono spa",
      "0x103 ac3 5.1(side) eng",
      "0x104 aac mono qaa",
    ]);
    // The previews stay without sound.
    expect(tracksOf(segments(copies, "preview")[0] ?? "")).toEqual(["0x100 h264"]);
  }, 60_000);

  it("has the one AAC stereo track without them", () => {
    const plain = plan("plain", { originalAudio: false });
    const outcome = run(buildFfmpegArgs(plain), threeTracks);
    expect(outcome.code, outcome.stderr.slice(-2000)).toBe(0);
    expect(tracksOf(segments(plain, "full")[1] ?? "")).toEqual(["0x100 h264", "0x101 aac stereo spa"]);
  }, 60_000);

  it("leaves out a track the broadcast lists but never sends", () => {
    // The AC-3 track's packets are gone; the program's table still names it.
    const ghost = withoutSecondAudio(threeTracks);
    const listed = plan("ghost", { originalAudio: true });
    const args = buildFfmpegArgs(listed);
    const outcome = run(args, ghost);
    expect(outcome.code, outcome.stderr.slice(-2000)).toBe(0);
    const written = segments(listed, "full");
    expect(written.length).toBeGreaterThan(2);
    expect(tracksOf(written[1] ?? "")).toEqual([
      "0x100 h264",
      "0x101 aac stereo spa",
      "0x102 mp2 mono spa",
      "0x103 aac mono qaa",
    ]);

    // The control: mapped like the others, that track ends the run before it wrote anything, which
    // is why only the tracks ffmpeg can read are mapped. When this fails on a newer ffmpeg, it
    // copes with such a track by itself.
    const every = plan("ghost-control", { originalAudio: true });
    const mapsAll = buildFfmpegArgs(every).map((arg) => (arg === "0:a:u:?" ? "0:a?" : arg));
    expect(mapsAll).toContain("0:a?");
    const failed = run(mapsAll, ghost);
    expect(failed.code, failed.stderr.slice(-2000)).not.toBe(0);
    expect(segments(every, "full")).toEqual([]);
  }, 60_000);

  it("goes on 2 seconds behind a copied track that stops sending, where ffmpeg alone waits for 10", async () => {
    // Twenty seconds whose second audio track (AC-3) ends after eight: nothing else says so.
    const h264 = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-b:v", "800k"];
    const whole = broadcast(join(directory, "twenty.ts"), h264, [MP2, AC3_SURROUND], 20);
    const stops = withoutSecondAudio(whole, 0.4);

    // ffmpeg holds an output's other tracks back for the one that has nothing: with 20 seconds
    // read, the full output is written up to 18, which ends its first eight segments.
    const kept = plan("track-stops", { originalAudio: true });
    const args = buildFfmpegArgs(kept);
    const outcome = await live(args, stops, () => count(kept, "full") >= 8);
    expect(outcome, `${String(count(kept, "full"))} full segments`).toEqual({ met: true, code: 0 });

    // The control: with ffmpeg's own wait of 10 seconds, it is written up to 10, four segments,
    // when all is read. The preview has no sound to wait for: once it wrote the segment that ends
    // at 18 seconds, its ninth, ffmpeg has read all there is. When this fails on a newer ffmpeg,
    // it waits less by itself, and the option can go.
    const plain = plan("track-stops-control", { originalAudio: true });
    const waits = buildFfmpegArgs(plain).filter((arg, index, all) => {
      return arg !== "-max_interleave_delta" && all[index - 1] !== "-max_interleave_delta";
    });
    expect(waits.length).toBe(args.length - 2);
    let full = Infinity;
    const control = await live(waits, stops, () => {
      full = count(plain, "preview") >= 9 ? Math.min(full, count(plain, "full")) : full;
      return full !== Infinity;
    });
    expect(control).toEqual({ met: true, code: 0 });
    expect(full).toBeLessThanOrEqual(5);
  }, 120_000);

  it("keeps the video's pace when a copied track comes back after more than 10 seconds, as the reader leaves it out", () => {
    // Forty seconds with AC-3 first, whose second audio track (MP2) sends nothing from 8 to 22.
    const h264 = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-b:v", "800k"];
    const whole = broadcast(join(directory, "forty.ts"), h264, [AC3_SURROUND, MP2], 40);
    const returns = withoutSecondAudio(whole, 0.2, 0.55);

    // The reader passes none of the track on once it was away for five seconds: ffmpeg sees no
    // break, every segment has its two seconds of video, and the track's copy ends where it stopped.
    const read = asRead(returns);
    expect(read.length).toBeLessThan(returns.length);
    const kept = plan("track-returns", { originalAudio: true });
    const outcome = run(buildFfmpegArgs(kept), read);
    expect(outcome.code, outcome.stderr.slice(-2000)).toBe(0);
    expect(breaks(outcome.stderr)).toBe(0);
    const durations = listed(kept);
    expect(durations.length).toBeGreaterThan(10);
    expect(durations.filter((seconds) => Math.abs(seconds - 2) > 0.01)).toEqual([]);
    const written = segments(kept, "full");
    // The copies are on PIDs 0x102 and 0x103: the second one's has nothing after the track stopped.
    expect(tracksOf(written[1] ?? "")).toContain("0x103 mp2 mono spa");
    expect(packetsOn(written[1] ?? "", 0x1_03)).toBeGreaterThan(0);
    expect(packetsOn(written.at(-2) ?? "", 0x1_03)).toBe(0);
    expect(packetsOn(written.at(-2) ?? "", 0x1_02)).toBeGreaterThan(0);

    // The control: given the track again, ffmpeg takes its step for a break in the whole input,
    // and the others' next packets for one back, over and over, and the video comes short of its
    // time. When this fails on a newer ffmpeg, it copes with such a track by itself.
    const given = plan("track-returns-control", { originalAudio: true });
    const control = run(buildFfmpegArgs(given), returns);
    expect(control.code, control.stderr.slice(-2000)).toBe(0);
    expect(breaks(control.stderr)).toBeGreaterThan(100);
    expect(listed(given).filter((seconds) => seconds < 1.95).length).toBeGreaterThan(3);
  }, 180_000);

  it("writes a broadcast without sound as before", () => {
    const mute = plan("mute", { originalAudio: true, fullMode: "transcode", original: true });
    const outcome = run(buildFfmpegArgs(mute), silent);
    expect(outcome.code, outcome.stderr.slice(-2000)).toBe(0);
    expect(tracksOf(segments(mute, "full")[1] ?? "")).toEqual(["0x100 h264"]);
    expect(tracksOf(segments(mute, "original")[1] ?? "")).toEqual(["0x100 h264"]);
  }, 60_000);

  it("writes HEVC and its audio tracks as they are to an output of their own, next to the H.264 for browsers", () => {
    const both = plan("hevc", { fullMode: "transcode", originalAudio: true, original: true });
    const outcome = run(buildFfmpegArgs(both), hevc);
    expect(outcome.code, outcome.stderr.slice(-2000)).toBe(0);
    const original = segments(both, "original");
    const full = segments(both, "full");
    // Both are cut every two seconds: the copy at the broadcast's key frames, the other at its own.
    expect(original.length).toBeGreaterThan(2);
    expect(full.length).toBeGreaterThan(2);
    expect(tracksOf(original[1] ?? "")).toEqual(["0x100 hevc", "0x101 ac3 5.1(side) eng", "0x102 mp2 mono spa"]);
    expect(tracksOf(full[1] ?? "")).toEqual([
      "0x100 h264",
      "0x101 aac stereo eng",
      "0x102 ac3 5.1(side) eng",
      "0x103 mp2 mono spa",
    ]);
    // Without the output of its own, the run writes nothing there.
    const browsers = plan("hevc-browsers", { fullMode: "transcode", originalAudio: true });
    expect(run(buildFfmpegArgs(browsers), hevc).code).toBe(0);
    expect(segments(browsers, "original")).toEqual([]);
    expect(tracksOf(segments(browsers, "full")[1] ?? "")).toEqual(tracksOf(full[1] ?? ""));
  }, 120_000);
});
