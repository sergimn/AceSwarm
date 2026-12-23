import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { createLogger } from "@aceswarm/shared/logger";
import { createService, type Service } from "@aceswarm/shared/service";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PipelineSettings } from "../src/pipeline.ts";
import { registerRoutes } from "../src/routes.ts";
import { PipelineManager } from "../src/server.ts";
import type { RunFfmpeg } from "../src/slate.ts";
import { fakeChildProcess } from "./fake-child.ts";
import { fakeSources, layoutOf, type FakeSource } from "./fake-source.ts";

const logger = createLogger("test", "silent");

/** An ffmpeg process that runs until the test ends. */
function fakeFfmpeg(): ChildProcess {
  const child = fakeChildProcess();
  Object.assign(child, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  return child;
}

/** Stands in for ffmpeg making the slate: three segments of two seconds, where its command line says. */
const fakeSlate: RunFfmpeg = async (_command, args) => {
  const playlist = args.at(-1) ?? "";
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:2"];
  for (const name of ["seg_000.ts", "seg_001.ts", "seg_002.ts"]) {
    await writeFile(join(dirname(playlist), name), `slate ${name}`);
    lines.push("#EXTINF:2.000000,", name);
  }
  await writeFile(playlist, `${lines.join("\n")}\n`);
};

/** The segments a playlist lists, with `|` for a discontinuity. */
const listed = (playlist: string): string[] =>
  playlist
    .split("\n")
    .filter((line) => line.endsWith(".ts") || line === "#EXT-X-DISCONTINUITY")
    .map((line) => (line.startsWith("#") ? "|" : line));
const mediaSequence = (playlist = ""): number => Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)?.[1]);

describe("the transcoder's playlists", () => {
  let hlsDir: string;
  let settings: PipelineSettings;
  let service: Service;
  let manager: PipelineManager;
  /** Every connection to a source, in order. */
  let opened: FakeSource[] = [];
  /** Every ffmpeg process the manager's pipelines started, in order. */
  const children: ChildProcess[] = [];

  beforeEach(async () => {
    hlsDir = await mkdtemp(join(tmpdir(), "transcoder-server-test-"));
    settings = {
      hlsDir,
      ffmpegPath: "ffmpeg",
      handoverTimeoutMs: 120_000,
      plan: {
        previewMode: "video",
        previewHeight: 270,
        previewFps: 15,
        previewBitrateKbps: 400,
        audioBitrateKbps: 128,
        segmentSeconds: 2,
        playlistSize: 6,
        thumbnailIntervalSeconds: 10,
        inputTimeoutSeconds: 60,
      },
    };
    service = createService({ name: "test", logger });
    const sources = fakeSources();
    opened = sources.opened;
    children.length = 0;
    const spawner = (): ChildProcess => {
      const child = fakeFfmpeg();
      children.push(child);
      return child;
    };
    manager = new PipelineManager(service, settings, logger, { spawner, openSource: sources.open });
    registerRoutes(service, manager);
  });

  afterEach(async () => {
    await manager.stopAll();
    await service.app.close();
    await rm(hlsDir, { recursive: true, force: true });
  });

  const get = async (url: string) => service.app.inject({ method: "GET", url });

  /**
   * Writes what one of the stream's ffmpeg runs (its first one unless told) has written so far: a
   * playlist of its first `count` segments, for each of its outputs.
   */
  async function writeSegments(count = 1, run = 1, outputs = ["full", "preview"]): Promise<void> {
    for (const variant of outputs) {
      const directory = join(hlsDir, "stream1", `g${String(run)}`, variant);
      await mkdir(directory, { recursive: true });
      const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:2"];
      for (let index = 0; index < count; index += 1) {
        const name = `seg_${String(index).padStart(6, "0")}.ts`;
        await writeFile(join(directory, name), `${variant} video`);
        lines.push("#EXTINF:2.000,", name);
      }
      await writeFile(join(directory, "index.m3u8"), `${lines.join("\n")}\n`);
    }
  }

  /** How many times the stream's players outside the page got the slate where its video was. */
  const slates = async (): Promise<number | undefined> => {
    const line = (await service.registry.metrics())
      .split("\n")
      .find((one) => one.startsWith('aceswarm_pipeline_slates_total{stream="stream1"'));
    return line === undefined ? undefined : Number(line.split(" ").at(-1));
  };

  test("players outside the page get the full output's segments at an address of their own", async () => {
    const external = "/hls/stream1/external/index.m3u8";
    // No slate here (ffmpeg could not make it, say): as for the page, no playlist before the first segment.
    expect((await get(external)).json()).toEqual({ error: "no segments yet" });

    await manager.start("stream1", { source: "http://e1/play", inFull: true }, false);
    opened[0]?.layout(layoutOf(256));
    const early = await get(external);
    expect(early.statusCode).toBe(404);
    expect(early.json()).toEqual({ error: "no segments yet" });

    await writeSegments();
    const playlist = await get(external);
    expect(playlist.statusCode).toBe(200);
    expect(playlist.headers["content-type"]).toBe("application/vnd.apple.mpegurl");
    expect(playlist.headers["cache-control"]).toBe("no-cache");
    expect(playlist.body).toBe((await get("/hls/stream1/full/index.m3u8")).body);
    expect(playlist.body).toContain("#EXTINF:2.000,\n../g1/full/seg_000000.ts\n");
    // A player works the segment's address out from the playlist's: it is the full output's own file.
    const segment = new URL("../g1/full/seg_000000.ts", `http://transcoder${external}`).pathname;
    expect(segment).toBe("/hls/stream1/g1/full/seg_000000.ts");
    expect((await get(segment)).body).toBe("full video");

    // The router decodes the path, each part once, so these are the same playlist. The controller,
    // which knows which streams have one, reads an address the same way (`externalPlaylistStream`).
    for (const written of [
      "/hls/stream1/%65xternal/index.m3u8",
      "/hls/stream1/external/index%2Em3u8",
      "/hls/%73tream1/external/%69ndex.m3u8",
    ]) {
      expect((await get(written)).body, written).toBe(playlist.body);
    }
    // And these are not, there or here.
    for (const other of [
      "/hls/stream1/external/index.m3u8/",
      "/hls/stream1//external/index.m3u8",
      "/hls/stream1/external/index.m3u8;x",
      "/hls/stream1/External/index.m3u8",
      "/hls/stream1/%2565xternal/index.m3u8",
      "/hls/stream1%2Fexternal/index.m3u8",
      "/hls/stream1/external%2Findex.m3u8",
    ]) {
      expect((await get(other)).statusCode, other).toBe(404);
    }

    // The other playlists are as they were, and no other name is one.
    expect((await get("/hls/stream1/preview/index.m3u8")).body).toContain("../g1/preview/seg_000000.ts");
    expect((await get("/hls/stream1/other/index.m3u8")).json()).toEqual({ error: "no such stream" });
    expect((await get("/hls/stream1/g1/external/seg_000000.ts")).statusCode).toBe(404);
    // Without a slate there is none to fetch either.
    expect((await get("/hls/stream1/slate/seg_000.ts")).statusCode).toBe(404);
  });

  test("players outside the page get the slate until a stream has video, even before its pipeline", async () => {
    await manager.prepareSlate(fakeSlate);
    const external = "/hls/stream1/external/index.m3u8";
    const waiting = await get(external);
    expect(waiting.statusCode).toBe(200);
    expect(waiting.headers["content-type"]).toBe("application/vnd.apple.mpegurl");
    // Three segments of it to start with, so that the player has some to play behind the newest.
    expect(listed(waiting.body)).toEqual(["../slate/seg_000.ts", "../slate/seg_001.ts", "../slate/seg_002.ts"]);
    // Its segments are next to the stream's own, under a name no ffmpeg run has.
    const segment = new URL("../slate/seg_000.ts", `http://transcoder${external}`).pathname;
    expect(segment).toBe("/hls/stream1/slate/seg_000.ts");
    const file = await get(segment);
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe("video/mp2t");
    expect(file.body).toBe("slate seg_000.ts");
    for (const other of ["seg_003.ts", "index.m3u8", "seg_000.ts.tmp", "..%2Fstream1%2Fg1%2Ffull%2Fseg_000000.ts"]) {
      expect((await get(`/hls/stream1/slate/${other}`)).statusCode, other).toBe(404);
    }
    // The page's playlists are as they were: none for a stream without a pipeline.
    expect((await get("/hls/stream1/full/index.m3u8")).json()).toEqual({ error: "no such stream" });
    // What can't be a stream's id has no playlist, and no slate.
    for (const id of ["s1", "Stream1", "stream_1", "a".repeat(33)]) {
      expect((await get(`/hls/${id}/external/index.m3u8`)).json(), id).toEqual({ error: "no such stream" });
      expect((await get(`/hls/${id}/slate/seg_000.ts`)).statusCode, id).toBe(404);
    }

    // The stream starts: the slate goes on until its first segment, which comes behind a discontinuity.
    await manager.start("stream1", { source: "http://e1/play", inFull: true }, false);
    opened[0]?.layout(layoutOf(256));
    expect(listed((await get(external)).body).every((uri) => uri.startsWith("../slate/"))).toBe(true);
    expect((await get("/hls/stream1/full/index.m3u8")).json()).toEqual({ error: "no segments yet" });
    await writeSegments();
    const playing = (await get(external)).body;
    expect(listed(playing).slice(-3)).toEqual(["../slate/seg_002.ts", "|", "../g1/full/seg_000000.ts"]);
    expect(listed((await get("/hls/stream1/full/index.m3u8")).body)).toEqual(["../g1/full/seg_000000.ts"]);
    // The slate a stream starts with is not counted: its series is there, at 0.
    expect(await slates()).toBe(0);
  });

  test("players outside the page get the slate again when a stream's video stops coming, which is counted", async () => {
    await manager.prepareSlate(fakeSlate);
    await manager.start("stream1", { source: "http://e1/play", inFull: true }, false);
    opened[0]?.layout(layoutOf(256));
    await writeSegments();
    const now = Date.now();
    expect(listed((await manager.externalPlaylist("stream1", now)) ?? "")).toEqual(["../g1/full/seg_000000.ts"]);
    expect(await slates()).toBe(0);
    // Four seconds after its last segment nothing changed; a little over five, the slate is there.
    expect(listed((await manager.externalPlaylist("stream1", now + 4000)) ?? "")).toEqual(["../g1/full/seg_000000.ts"]);
    expect(listed((await manager.externalPlaylist("stream1", now + 6000)) ?? "")).toEqual([
      "../g1/full/seg_000000.ts",
      "|",
      "../slate/seg_000.ts",
    ]);
    expect(await slates()).toBe(1);
    // One more segment as each comes due. The loop goes round, behind a discontinuity each time,
    // and counts once.
    expect(listed((await manager.externalPlaylist("stream1", now + 12_000)) ?? "")).toEqual([
      "../g1/full/seg_000000.ts",
      "|",
      "../slate/seg_000.ts",
      "../slate/seg_001.ts",
      "../slate/seg_002.ts",
      "|",
      "../slate/seg_000.ts",
    ]);
    expect(await slates()).toBe(1);
    // The page's playlist has the stream's segment only, as before.
    expect(listed((await get("/hls/stream1/full/index.m3u8")).body)).toEqual(["../g1/full/seg_000000.ts"]);
  });

  test("players that can play the broadcast's own video get it at a second address", async () => {
    await manager.prepareSlate(fakeSlate);
    const original = "/hls/stream1/original/index.m3u8";
    const external = "/hls/stream1/external/index.m3u8";
    // Until the stream has video, the slate, as at the other address.
    const waiting = await get(original);
    expect(waiting.headers["content-type"]).toBe("application/vnd.apple.mpegurl");
    expect(listed(waiting.body)).toEqual(["../slate/seg_000.ts", "../slate/seg_001.ts", "../slate/seg_002.ts"]);
    for (const id of ["s1", "Stream1", "a".repeat(33)]) {
      expect((await get(`/hls/${id}/original/index.m3u8`)).json(), id).toEqual({ error: "no such stream" });
    }

    // The broadcast is HEVC: the run that re-encodes it for browsers also writes it as it is.
    await manager.start("stream1", { source: "http://e1/play", inFull: true }, false);
    opened[0]?.layout(layoutOf(256, 0x24));
    expect(manager.get("stream1")?.status()).toMatchObject({ mode: "transcode", original: true });
    await writeSegments(1, 2, ["full", "preview", "original"]);
    // Each address has its own video: this one behind the slate its player began with, the other,
    // which nobody asked for yet, from its first segment.
    expect(listed((await get(original)).body).slice(-3)).toEqual([
      "../slate/seg_002.ts",
      "|",
      "../g2/original/seg_000000.ts",
    ]);
    expect(listed((await get(external)).body)).toEqual(["../g2/full/seg_000000.ts"]);
    expect(listed((await get("/hls/stream1/full/index.m3u8")).body)).toEqual(["../g2/full/seg_000000.ts"]);
    // A player works the segment's address out from the playlist's: the run's own file.
    const segment = new URL("../g2/original/seg_000000.ts", `http://transcoder${original}`).pathname;
    expect(segment).toBe("/hls/stream1/g2/original/seg_000000.ts");
    const file = await get(segment);
    expect(file.headers["content-type"]).toBe("video/mp2t");
    expect(file.body).toBe("original video");
    // No other file of that folder is served, and the page has no playlist of it.
    expect((await get("/hls/stream1/g2/original/index.m3u8")).statusCode).toBe(404);
    expect((await get("/hls/stream1/g2/original/seg_000001.ts")).statusCode).toBe(404);
    expect((await get("/hls/stream1/g2/other/seg_000000.ts")).statusCode).toBe(404);

    // The broadcast changes to H.264 mid-stream: the run that takes over copies it, and its full
    // output is the broadcast's own video. A player goes on at either address.
    opened[0]?.layout(layoutOf(256));
    expect(manager.get("stream1")?.status()).toMatchObject({ mode: "copy", original: false });
    // The old run's ffmpeg ends with its input, having written all it had.
    Object.assign(children[1] ?? {}, { exitCode: 0 });
    children[1]?.emit("exit", 0, null);
    await writeSegments(1, 3);
    expect(listed((await get(original)).body).slice(-3)).toEqual([
      "../g2/original/seg_000000.ts",
      "|",
      "../g3/full/seg_000000.ts",
    ]);
    expect(listed((await get(external)).body)).toEqual(["../g2/full/seg_000000.ts", "|", "../g3/full/seg_000000.ts"]);
    // The slate a stream starts with is not counted.
    expect(await slates()).toBe(0);
  });

  test("the second address has what the first has for a broadcast that is H.264, or with ORIGINAL_VIDEO off", async () => {
    const original = "/hls/stream1/original/index.m3u8";
    await manager.start("stream1", { source: "http://e1/play", inFull: true }, false);
    opened[0]?.layout(layoutOf(256));
    expect(manager.get("stream1")?.status()).toMatchObject({ mode: "copy", original: false });
    await writeSegments();
    expect((await get(original)).body).toBe((await get("/hls/stream1/external/index.m3u8")).body);
    expect(listed((await get(original)).body)).toEqual(["../g1/full/seg_000000.ts"]);

    // An HEVC broadcast whose admin turned the output of it off: its runs write none.
    const own = createService({ name: "test", logger });
    const sources = fakeSources();
    const runs: string[][] = [];
    const off = new PipelineManager(own, { ...settings, hlsDir: join(hlsDir, "off"), originalVideo: false }, logger, {
      spawner: (_command, args) => {
        runs.push(args);
        return fakeFfmpeg();
      },
      openSource: sources.open,
    });
    try {
      await off.start("stream1", { source: "http://e1/play", inFull: true }, false);
      sources.opened[0]?.layout(layoutOf(256, 0x24));
      expect(off.get("stream1")?.status()).toMatchObject({ mode: "transcode", original: false });
      expect(runs).toHaveLength(2);
      expect(runs.flat().join(" ")).not.toContain("original");
    } finally {
      await off.stopAll();
      await own.app.close();
    }
  });

  test("an outage counts once at each address a player asks at", async () => {
    await manager.prepareSlate(fakeSlate);
    await manager.start("stream1", { source: "http://e1/play", inFull: true }, false);
    opened[0]?.layout(layoutOf(256));
    await writeSegments();
    const now = Date.now();
    expect(listed((await manager.externalPlaylist("stream1", now, "original")) ?? "")).toEqual([
      "../g1/full/seg_000000.ts",
    ]);
    expect(listed((await manager.externalPlaylist("stream1", now)) ?? "")).toEqual(["../g1/full/seg_000000.ts"]);
    // No video for six seconds, and a player asks at one address: its slate counts.
    expect(listed((await manager.externalPlaylist("stream1", now + 6000, "original")) ?? "").slice(-2)).toEqual([
      "|",
      "../slate/seg_000.ts",
    ]);
    expect(await slates()).toBe(1);
    // Another asks at the other one.
    expect(listed((await manager.externalPlaylist("stream1", now + 6500)) ?? "").slice(-2)).toEqual([
      "|",
      "../slate/seg_000.ts",
    ]);
    expect(await slates()).toBe(2);
  });

  test("a stream's playlist for players outside the page goes with its pipeline, or when nobody asks before it has one", async () => {
    await manager.prepareSlate(fakeSlate);
    const now = Date.now();
    const sequenceOf = async (stream: string, at: number) => mediaSequence(await manager.externalPlaylist(stream, at));
    expect(await sequenceOf("waiting1", now)).toBe(0);
    await manager.start("stream1", { source: "http://e1/play", inFull: true }, false);
    expect(await sequenceOf("stream1", now)).toBe(0);
    // Some 40 seconds of slate later, both lists moved on: 23 segments so far, of which the last
    // nine are listed (a discontinuity stays listed for 20 seconds, with the segment before it).
    expect(await sequenceOf("waiting1", now + 41_000)).toBe(14);
    expect(await sequenceOf("stream1", now + 41_000)).toBe(14);
    // Nobody asked for either for over a minute. The stream without a pipeline starts over when
    // another playlist is made; the one with a pipeline goes on.
    expect(await sequenceOf("waiting2", now + 110_000)).toBe(0);
    expect(await sequenceOf("waiting1", now + 110_000)).toBe(0);
    expect(await sequenceOf("stream1", now + 110_000)).toBeGreaterThan(14);

    // A stream that stops (the controller disabled it) loses its playlist, with or without a pipeline.
    expect(await manager.stop("stream1")).toBe(true);
    expect(await sequenceOf("stream1", now + 112_000)).toBe(0);
    expect(await manager.stop("waiting2")).toBe(false);
    expect(await sequenceOf("waiting2", now + 150_000)).toBe(0);
  });

  test("keeps the playlist of a stream without a pipeline while a player asks for it", async () => {
    await manager.prepareSlate(fakeSlate);
    const now = Date.now();
    const sequenceOf = async (stream: string, at: number) => mediaSequence(await manager.externalPlaylist(stream, at));
    // The stream's engine takes long to start, and a player asks every ten seconds meanwhile.
    let last = 0;
    for (let seconds = 0; seconds <= 70; seconds += 10) {
      last = await sequenceOf("waiting1", now + seconds * 1000);
    }
    expect(last).toBeGreaterThan(0);
    // Another stream's playlist is made: the one a player asked for a moment ago keeps counting.
    expect(await sequenceOf("other1", now + 75_000)).toBe(0);
    expect(await sequenceOf("waiting1", now + 76_000)).toBeGreaterThanOrEqual(last);
  });

  test("players outside the page go on through a wall clock that is set back", async () => {
    // The playlists for players outside the page keep time by a clock that never goes back.
    let steady = 1_000_000_000;
    // The pipeline tells the segments of one of its looks by the wall clock's millisecond, and reads
    // the steady clock once for them (see `PipelineManager.segmentsTo`). Both are the test's here,
    // and move together as time does: a wall clock that ran by itself would sometimes give two
    // looks the same millisecond (on a fast machine, or with the pipeline's own timer looking in
    // between), and the second would get the reading of the first, seconds of the test's time ago.
    const start = Date.now();
    let clockSkew = 0;
    const own = createService({ name: "test", logger });
    const sources = fakeSources();
    const clocked = new PipelineManager(own, settings, logger, {
      spawner: fakeFfmpeg,
      openSource: sources.open,
      clock: () => steady,
    });
    const at = async (seconds: number): Promise<string[]> => {
      steady = 1_000_000_000 + seconds * 1000;
      vi.setSystemTime(start + seconds * 1000 + clockSkew);
      return listed((await clocked.externalPlaylist("stream1")) ?? "");
    };
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      await clocked.prepareSlate(fakeSlate);
      await clocked.start("stream1", { source: "http://e1/play", inFull: true }, false);
      sources.opened[0]?.layout(layoutOf(256));
      await writeSegments(1);
      expect(await at(0)).toEqual(["../g1/full/seg_000000.ts"]);
      // No video for six seconds: the slate takes over, and what the playlist lists is counted.
      expect((await at(6)).slice(-2)).toEqual(["|", "../slate/seg_000.ts"]);
      // The stream is back with what it missed, and the newest of it is listed.
      await writeSegments(4);
      expect((await at(6.5)).slice(-2)).toEqual(["|", "../g1/full/seg_000003.ts"]);
      // The wall clock is set back an hour, and the stream goes on in its own time.
      clockSkew = -3_600_000;
      vi.setSystemTime(start + 6500 + clockSkew);
      await writeSegments(5);
      expect((await at(8.5)).at(-1)).toBe("../g1/full/seg_000004.ts");
    } finally {
      vi.useRealTimers();
      await clocked.stopAll();
      await own.app.close();
    }
  });

  test("players outside the page get the segments one look finds as having come together", async () => {
    // A clock that is a little later each time it is read, as a real one is.
    let steady = 1_000_000_000;
    const own = createService({ name: "test", logger });
    const sources = fakeSources();
    const clocked = new PipelineManager(own, settings, logger, {
      spawner: fakeFfmpeg,
      openSource: sources.open,
      clock: () => (steady += 300),
    });
    const at = async (seconds: number): Promise<string[]> => {
      steady = 1_000_000_000 + seconds * 1000;
      return listed((await clocked.externalPlaylist("stream1")) ?? "");
    };
    try {
      await clocked.prepareSlate(fakeSlate);
      await clocked.start("stream1", { source: "http://e1/play", inFull: true }, false);
      sources.opened[0]?.layout(layoutOf(256));
      await writeSegments(1);
      expect(await at(0)).toEqual(["../g1/full/seg_000000.ts"]);
      expect((await at(6)).slice(-2)).toEqual(["|", "../slate/seg_000.ts"]);
      await writeSegments(4);
      expect((await at(6.5)).slice(-2)).toEqual(["|", "../g1/full/seg_000003.ts"]);
      // Then it delivers more than the time that passed, which the pipeline finds in one look: those
      // segments came together and make up for something, so of them only the newest fits, with
      // two seconds to spare.
      await writeSegments(7);
      expect((await at(9)).slice(-4)).toEqual(["|", "../g1/full/seg_000003.ts", "|", "../g1/full/seg_000006.ts"]);
    } finally {
      await clocked.stopAll();
      await own.app.close();
    }
  });

  test("no slate when ffmpeg can't make it: the playlists work as without one", async () => {
    await manager.prepareSlate(() => Promise.reject(new Error("spawn ffmpeg ENOENT")));
    expect((await get("/hls/stream1/external/index.m3u8")).json()).toEqual({ error: "no segments yet" });
    expect((await get("/hls/stream1/slate/seg_000.ts")).statusCode).toBe(404);
  });
});

describe("the transcoder's API for the controller", () => {
  let hlsDir: string;
  let service: Service;
  let manager: PipelineManager;

  beforeEach(async () => {
    hlsDir = await mkdtemp(join(tmpdir(), "transcoder-in-full-test-"));
    const settings: PipelineSettings = {
      hlsDir,
      ffmpegPath: "ffmpeg",
      handoverTimeoutMs: 120_000,
      plan: {
        previewMode: "video",
        previewHeight: 270,
        previewFps: 15,
        previewBitrateKbps: 400,
        audioBitrateKbps: 128,
        segmentSeconds: 2,
        playlistSize: 6,
        thumbnailIntervalSeconds: 10,
        inputTimeoutSeconds: 60,
      },
    };
    service = createService({ name: "test", logger });
    manager = new PipelineManager(service, settings, logger, {
      spawner: fakeFfmpeg,
      openSource: fakeSources().open,
    });
    registerRoutes(service, manager);
  });

  afterEach(async () => {
    await manager.stopAll();
    await service.app.close();
    await rm(hlsDir, { recursive: true, force: true });
  });

  const put = async (url: string, payload: object) => service.app.inject({ method: "PUT", url, payload });

  test("a pipeline runs in full as its start says, and the flag can change at any time", async () => {
    expect(
      (await put("/pipelines/stream1?handover=false", { source: "http://e1/play", inFull: true })).json(),
    ).toMatchObject({ inFull: true });
    expect((await put("/pipelines/stream1/in-full", { inFull: false })).statusCode).toBe(204);
    expect(manager.get("stream1")?.status().inFull).toBe(false);

    expect(
      (await put("/pipelines/stream2?handover=false", { source: "http://e2/play", inFull: false })).json(),
    ).toMatchObject({ inFull: false });
    // A handover's start says it again.
    expect(
      (await put("/pipelines/stream2?handover=true", { source: "http://e3/play", inFull: true })).json(),
    ).toMatchObject({ inFull: true });
  });

  test("refuses a stream without a pipeline, and a body without the flag", async () => {
    expect((await put("/pipelines/stream1/in-full", { inFull: true })).statusCode).toBe(404);
    expect((await put("/pipelines/stream1?handover=false", { source: "http://e1/play" })).statusCode).toBe(400);
    await put("/pipelines/stream1?handover=false", { source: "http://e1/play", inFull: true });
    expect((await put("/pipelines/stream1/in-full", {})).statusCode).toBe(400);
    expect((await put("/pipelines/stream1/in-full", { inFull: "yes" })).statusCode).toBe(400);
  });

  test("takes a stream's standbys as sources with an address each, and nothing else", async () => {
    const source = "http://e1/play";
    expect((await put("/standbys/stream1", { sources: [{ source }] })).json()).toEqual([
      expect.objectContaining({ source }),
    ]);
    expect((await put("/standbys/stream1", { sources: [source] })).statusCode).toBe(400);
    expect((await put("/standbys/stream1", {})).statusCode).toBe(400);
  });
});
