/**
 * Runs the real ffmpeg of the transcoder image on broadcasts with several audio tracks and with
 * HEVC video, to see what its outputs carry: the full output's audio tracks (see `fullAudio`) and
 * the output with the broadcast's own video (see `Generation.original`). Unit tests only see the
 * command line; which tracks ffmpeg then writes, in which order, and what it does with a track
 * the broadcast lists but doesn't send, only ffmpeg shows.
 *
 * It only runs with `FFMPEG_BIN` set to the ffmpeg 9.0.2 binary of the transcoder image, as
 * `ffmpeg-gaps.test.ts` does (see there for how to get it).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFfmpegArgs, type FfmpegPlan } from "../src/ffmpeg-args.ts";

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
 * Eight seconds of a test picture as the `video` options encode it, with a key frame every two,
 * and with the audio tracks given: each a tone, in mono unless its options say otherwise.
 */
function broadcast(file: string, video: string[], audio: Track[]): Buffer {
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
  const encoded = ["-t", "8", "-map", "0:v", ...video, "-g", "50"];
  const made = spawnSync(FFMPEG ?? "ffmpeg", [...picture, ...tones, ...encoded, ...tracks, "-f", "mpegts", file], {
    encoding: "utf8",
  });
  expect(made.status, made.stderr).toBe(0);
  return readFileSync(file);
}

/** The stream without the packets of one PID: its tables still list that PID's track. */
function withoutPid(stream: Buffer, pid: number): Buffer {
  const kept: Buffer[] = [];
  for (let at = 0; at + PACKET <= stream.length; at += PACKET) {
    const packet = stream.subarray(at, at + PACKET);
    if (((((packet[1] ?? 0) & 0x1f) << 8) | (packet[2] ?? 0)) !== pid) {
      kept.push(packet);
    }
  }
  expect(kept.length * PACKET, `packets of PID ${String(pid)}`).toBeLessThan(stream.length);
  return Buffer.concat(kept);
}

/** What ffmpeg did with a broadcast it got at once on its standard input. */
function run(args: string[], stream: Buffer): { code: number | null; stderr: string } {
  const done = spawnSync(FFMPEG ?? "ffmpeg", args, { input: stream, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: done.status, stderr: done.stderr };
}

/** The segments an output of a run wrote, in order. */
function segments(plan: FfmpegPlan, output: string): string[] {
  return readdirSync(join(plan.directory, output))
    .filter((file) => file.endsWith(".ts"))
    .toSorted((one, other) => one.localeCompare(other))
    .map((file) => join(plan.directory, output, file));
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
    const ghost = withoutPid(threeTracks, 0x1_02);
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
