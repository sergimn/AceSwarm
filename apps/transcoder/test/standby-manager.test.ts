import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createLogger } from "@aceswarm/shared/logger";
import { createService } from "@aceswarm/shared/service";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PipelineSettings } from "../src/pipeline.ts";
import { PipelineManager } from "../src/server.ts";
import { fakeChildProcess } from "./fake-child.ts";
import { fakeSources, type FakeSource } from "./fake-source.ts";
import { pcrPacket, tsPackets, VIDEO_PID } from "./ts-fixtures.ts";

const logger = createLogger("test", "silent");

/** Stands in for the engines the standby readers read: each connection gets a stream the test feeds by hand. */
function fakeEngines(): { aborted: () => boolean[]; feed: (connection: number, data: Uint8Array) => void } {
  const signals: AbortSignal[] = [];
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  vi.stubGlobal("fetch", (_url: string, init: RequestInit): Promise<Response> => {
    const { signal } = init;
    if (signal instanceof AbortSignal) {
      signals.push(signal);
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodies.push(controller);
        signal?.addEventListener("abort", () => {
          try {
            controller.error(new Error("aborted"));
          } catch {
            // Already closed.
          }
        });
      },
    });
    return Promise.resolve(new Response(body));
  });
  return {
    aborted: () => signals.map((signal) => signal.aborted),
    feed: (connection, data) => {
      bodies[connection]?.enqueue(data);
    },
  };
}

/** An ffmpeg process that never delivers anything. */
function silentProcess(): ChildProcess {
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

describe("standby readers of a stream", () => {
  let hlsDir: string;
  let manager: PipelineManager;
  /** One scrape of the manager's metrics. */
  let metrics: () => Promise<string>;
  /** What they count of the takeovers of the stream `s1`: each histogram's count, and the takeovers and the refusals by how. */
  const counted = async (): Promise<Record<string, number>> => {
    const series = (await metrics()).matchAll(
      /^aceswarm_pipeline_standby_takeovers?_(\w+_count|refusals_total|total)\{([^}]*stream="s1"[^}]*)\} (\S+)$/gm,
    );
    return Object.fromEntries(
      series.map(([, name = "", labels = "", value]) => [/how="(\w+)"/.exec(labels)?.[1] ?? name, Number(value)]),
    );
  };
  /** A manager like `manager`, with other settings. */
  let managerWith: (overrides: Partial<PipelineSettings>) => PipelineManager;
  /** Every ffmpeg process, in order. */
  const children: ChildProcess[] = [];
  /** Every source a pipeline opened, in order. */
  let opened: FakeSource[];

  beforeEach(async () => {
    children.length = 0;
    hlsDir = await mkdtemp(join(tmpdir(), "standby-manager-test-"));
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
    // The readers' engines don't exist: they wait a minute before connecting again.
    const spawner = (): ChildProcess => {
      const child = silentProcess();
      children.push(child);
      return child;
    };
    const standbys = { idleTimeoutMs: 60_000, retryMs: 60_000 };
    // No standby reader asks the network: an engine that sends nothing answers each, unless a test feeds it.
    fakeEngines();
    const sources = fakeSources();
    opened = sources.opened;
    const options = { openSource: sources.open };
    const service = createService({ name: "test", logger });
    metrics = async () => service.registry.metrics();
    manager = new PipelineManager(service, settings, logger, { spawner, standbySettings: standbys, ...options });
    managerWith = (overrides) => {
      const other = createService({ name: "test", logger });
      return new PipelineManager(other, { ...settings, ...overrides }, logger, {
        spawner,
        standbySettings: standbys,
        ...options,
      });
    };
  });

  afterEach(async () => {
    await manager.stopAll();
    vi.unstubAllGlobals();
    await rm(hlsDir, { recursive: true, force: true });
  });

  test("reads standbys before the stream has a pipeline, and never the source ffmpeg reads", async () => {
    expect(manager.standbyStatus("s1")).toBeUndefined();
    expect(manager.setStandbys("s1", []).length).toBe(0);
    expect(manager.standbyStatus("s1")).toBeUndefined();
    // A stream that starts races its standbys: they are read before it has a pipeline.
    expect(manager.setStandbys("s1", [{ source: "http://e2/play" }]).map(({ source }) => source)).toEqual([
      "http://e2/play",
    ]);
    expect(manager.standbyStatus("s1")?.map(({ source }) => source)).toEqual(["http://e2/play"]);
    await manager.start("s1", { source: "http://e1/play", inFull: true }, false);
    const sources = manager
      .setStandbys("s1", [{ source: "http://e1/play" }, { source: "http://e2/play" }])
      .map(({ source }) => source);
    expect(sources).toEqual(["http://e2/play"]);

    // A failover: ffmpeg takes the standby's source over, and its reader is no longer one of the
    // standbys'. While the handover is pending, the controller's next list doesn't read it again.
    await manager.start("s1", { source: "http://e2/play", inFull: true }, true);
    expect(manager.standbyStatus("s1")).toEqual([]);
    expect(manager.setStandbys("s1", [{ source: "http://e2/play" }])).toEqual([]);

    await manager.stop("s1");
    expect(manager.standbyStatus("s1")).toBeUndefined();
  });

  test("stops the readers of a stream that has no pipeline when it stops", async () => {
    manager.setStandbys("s1", [{ source: "http://e2/play" }]);
    manager.setStandbys("s2", [{ source: "http://e3/play" }]);
    expect(await manager.stop("s1")).toBe(false);
    expect(manager.standbyStatus("s1")).toBeUndefined();
    await manager.stopAll();
    expect(manager.standbyStatus("s2")).toBeUndefined();
  });

  test("opens a standby's source again when ffmpeg fails at once on a session that takes one reader", async () => {
    await manager.start("s1", { source: "http://e1/play", inFull: true }, false);
    manager.setStandbys("s1", [{ source: "http://e2/play" }]);
    await manager.start("s1", { source: "http://e2/play", inFull: true }, true);
    // The engine counts the standby's reader, and refuses ffmpeg.
    children[1]?.emit("exit", 183, null);
    await vi.waitFor(
      () => {
        expect(children).toHaveLength(3);
      },
      { timeout: 5000 },
    );
    expect(manager.get("s1")?.status().pendingSource).toBe("http://e2/play");
  });

  test("logs what it cost to take a standby's source over from its reader", async () => {
    const info = vi.spyOn(logger, "info");
    try {
      await manager.start("s1", { source: "http://e1/play", inFull: true }, false);
      manager.setStandbys("s1", [{ source: "http://e2/play" }]);
      // The stream's own start is no takeover: its source had no standby reader.
      opened[0]?.request.onRefused?.("text");
      opened[0]?.request.onStart?.({ at: Date.now() });
      await manager.start("s1", { source: "http://e2/play", inFull: true }, true);
      expect(opened[1]?.request.source).toBe("http://e2/play");
      // The engine answered the pipeline's reader with text once, then its stream came.
      opened[1]?.request.onRefused?.("text");
      opened[1]?.request.onStart?.({ at: Date.now(), pcr: { pid: 256, ms: 5000 } });
      const lines = info.mock.calls.filter(([, message]) => message === "took over a standby's session");
      // The standby's reader never got a byte (its engine sent none), so there is no gap to tell.
      const cost = { how: "released", gapMs: null, streamJumpMs: null, textAnswers: 1, failedOpens: 0 };
      expect(lines).toEqual([[{ stream: "s1", ...cost }, "took over a standby's session"]]);
    } finally {
      info.mockRestore();
    }
  });

  test("counts a stream's takeovers from zero, and on when its standbys come back", async () => {
    const engines = fakeEngines();
    const none = { gap_seconds_count: 0, lost_seconds_count: 0, overlap: 0, released: 0, text: 0, failed: 0 };
    // Nothing of a stream before it has standbys or a pipeline, and zeros from then on.
    expect(await counted()).toEqual({});
    manager.setStandbys("s1", [{ source: "http://e2/play" }]);
    expect(await counted()).toEqual(none);
    await vi.waitFor(() => {
      expect(engines.aborted()).toEqual([false]);
    });
    engines.feed(0, Buffer.concat([tsPackets(5), pcrPacket(7000)]));
    await vi.waitFor(() => {
      expect(manager.standbyStatus("s1")?.[0]?.bytes).toBe(6 * 188);
    });

    // The stream starts from its standby: the pipeline has nothing to count from zero again.
    await manager.start("s1", { source: "http://e2/play", inFull: true }, false);
    expect(await counted()).toEqual(none);
    opened[0]?.request.onStart?.({ at: Date.now(), pcr: { pid: VIDEO_PID, ms: 7800 } });
    const once = { ...none, gap_seconds_count: 1, lost_seconds_count: 1, overlap: 1 };
    expect(await counted()).toEqual(once);

    // Its only standby became its source, so the controller's next list is empty, and a later one
    // has the standby that took its place: new readers, and the same series.
    expect(manager.setStandbys("s1", [])).toEqual([]);
    expect(manager.setStandbys("s1", [{ source: "http://e3/play" }]).map(({ source }) => source)).toEqual([
      "http://e3/play",
    ]);
    expect(await counted()).toEqual(once);
  });

  test("the standby's reader reads on until ffmpeg's reader has the stream, then stops", async () => {
    const engines = fakeEngines();
    const info = vi.spyOn(logger, "info");
    try {
      await manager.start("s1", { source: "http://e1/play", inFull: true }, false);
      manager.setStandbys("s1", [{ source: "http://e2/play" }, { source: "http://e3/play" }]);
      await vi.waitFor(() => {
        expect(engines.aborted()).toEqual([false, false]);
      });
      engines.feed(0, Buffer.concat([tsPackets(5), pcrPacket(7000)]));
      await vi.waitFor(() => {
        expect(manager.standbyStatus("s1")?.[0]?.bytes).toBe(6 * 188);
      });
      // A failover to the first standby: its session keeps its reader while ffmpeg's connects.
      await manager.start("s1", { source: "http://e2/play", inFull: true }, true);
      expect(engines.aborted()).toEqual([false, false]);
      // It is not a standby's reader any more, and the controller's next list starts no other for it.
      expect(
        manager
          .setStandbys("s1", [{ source: "http://e2/play" }, { source: "http://e3/play" }])
          .map(({ source }) => source),
      ).toEqual(["http://e3/play"]);
      expect(engines.aborted()).toEqual([false, false]);
      // ffmpeg's reader got the stream, from a little before where the standby's reader is.
      opened[1]?.request.onStart?.({ at: Date.now(), pcr: { pid: VIDEO_PID, ms: 5000 } });
      expect(engines.aborted()).toEqual([true, false]);
      const lines = info.mock.calls.filter(([, message]) => message === "took over a standby's session");
      const cost = { how: "overlap", gapMs: 0, streamJumpMs: -2000, textAnswers: 0, failedOpens: 0 };
      expect(lines).toEqual([[{ stream: "s1", ...cost }, "took over a standby's session"]]);
    } finally {
      info.mockRestore();
    }
  });

  test("starts no other reader on a standby's source while the pipeline's start on it is still under way", async () => {
    const engines = fakeEngines();
    await manager.start("s1", { source: "http://e1/play", inFull: true }, false);
    manager.setStandbys("s1", [{ source: "http://e2/play" }]);
    await vi.waitFor(() => {
      expect(engines.aborted()).toEqual([false]);
    });
    // The failover began, and the pipeline doesn't name the source yet: it makes the run's directory first.
    const starting = manager.start("s1", { source: "http://e2/play", inFull: true }, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(manager.get("s1")?.status().pendingSource).toBeNull();
    // The controller's list still has the standby: its reader is the takeover's, and no new one starts.
    expect(manager.setStandbys("s1", [{ source: "http://e2/play" }])).toEqual([]);
    await starting;
    expect(engines.aborted()).toEqual([false]);
  });

  test("the standby's reader lets go at once when the engine turns ffmpeg's reader away", async () => {
    const engines = fakeEngines();
    await manager.start("s1", { source: "http://e1/play", inFull: true }, false);
    manager.setStandbys("s1", [{ source: "http://e2/play" }]);
    await vi.waitFor(() => {
      expect(engines.aborted()).toEqual([false]);
    });
    await manager.start("s1", { source: "http://e2/play", inFull: true }, true);
    expect(engines.aborted()).toEqual([false]);
    // A session that takes one reader: ffmpeg's ended without a byte, and its run fails.
    opened[1]?.request.onRefused?.("failed");
    expect(engines.aborted()).toEqual([true]);
    // The pipeline opens the source again, as before, and no other reader starts on it meanwhile.
    expect(manager.setStandbys("s1", [{ source: "http://e2/play" }])).toEqual([]);
    expect(engines.aborted()).toEqual([true]);
  });

  test("a handover that fails stops the standby's reader, and the next list has the standby read again", async () => {
    const engines = fakeEngines();
    const impatient = managerWith({ handoverTimeoutMs: 30 });
    try {
      await impatient.start("s1", { source: "http://e1/play", inFull: true }, false);
      impatient.setStandbys("s1", [{ source: "http://e2/play" }]);
      await vi.waitFor(() => {
        expect(engines.aborted()).toEqual([false]);
      });
      await impatient.start("s1", { source: "http://e2/play", inFull: true }, true);
      expect(impatient.setStandbys("s1", [{ source: "http://e2/play" }])).toEqual([]);
      // Nothing came of the standby's session in time: the pipeline gives up on it.
      await vi.waitFor(async () => {
        await impatient.get("s1")?.sync();
        expect(impatient.get("s1")?.status().pendingSource).toBeNull();
      });
      expect(engines.aborted()).toEqual([true]);
      expect(impatient.setStandbys("s1", [{ source: "http://e2/play" }]).map(({ source }) => source)).toEqual([
        "http://e2/play",
      ]);
      await vi.waitFor(() => {
        expect(engines.aborted()).toEqual([true, false]);
      });
    } finally {
      await impatient.stopAll();
    }
  });

  test("a pipeline that can't start on a standby's source stops its reader, and the next list has it read again", async () => {
    const engines = fakeEngines();
    // Its output directory can't be made: a file is in the way.
    await writeFile(join(hlsDir, "file"), "");
    const broken = managerWith({ hlsDir: join(hlsDir, "file") });
    try {
      // A stream that starts from a standby: it has no pipeline yet.
      broken.setStandbys("s1", [{ source: "http://e2/play" }]);
      await vi.waitFor(() => {
        expect(engines.aborted()).toEqual([false]);
      });
      await expect(broken.start("s1", { source: "http://e2/play", inFull: true }, false)).rejects.toThrow();
      expect(engines.aborted()).toEqual([true]);
      expect(broken.setStandbys("s1", [{ source: "http://e2/play" }]).map(({ source }) => source)).toEqual([
        "http://e2/play",
      ]);
    } finally {
      await broken.stopAll();
    }
  });

  test("stops the reader of a standby the pipeline was taking over when the stream stops", async () => {
    const engines = fakeEngines();
    await manager.start("s1", { source: "http://e1/play", inFull: true }, false);
    manager.setStandbys("s1", [{ source: "http://e2/play" }]);
    await vi.waitFor(() => {
      expect(engines.aborted()).toEqual([false]);
    });
    await manager.start("s1", { source: "http://e2/play", inFull: true }, true);
    expect(engines.aborted()).toEqual([false]);
    await manager.stop("s1");
    expect(engines.aborted()).toEqual([true]);
  });

  test("gives up at once on a source that had no standby reader when ffmpeg fails", async () => {
    await manager.start("s1", { source: "http://e1/play", inFull: true }, false);
    await manager.start("s1", { source: "http://e3/play", inFull: true }, true);
    children[1]?.emit("exit", 183, null);
    await manager.get("s1")?.sync();
    expect(manager.get("s1")?.status().pendingSource).toBeNull();
    expect(children).toHaveLength(2);
  });
});
