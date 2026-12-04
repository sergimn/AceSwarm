import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createLogger } from "@aceswarm/shared/logger";
import { createService } from "@aceswarm/shared/service";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PipelineSettings } from "../src/pipeline.ts";
import { PipelineManager } from "../src/server.ts";
import { fakeSources, type FakeSource } from "./fake-source.ts";

const logger = createLogger("test", "silent");

/** An ffmpeg process that never delivers anything. */
function silentProcess(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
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
        fullTranscodeMaxHeight: 1080,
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
    const sources = fakeSources();
    opened = sources.opened;
    const options = { openSource: sources.open };
    manager = new PipelineManager(
      createService({ name: "test", logger }),
      settings,
      logger,
      spawner,
      standbys,
      options,
    );
  });

  afterEach(async () => {
    await manager.stopAll();
    await rm(hlsDir, { recursive: true, force: true });
  });

  test("reads standbys before the stream has a pipeline, and never the source ffmpeg reads", async () => {
    expect(manager.standbyStatus("s1")).toBeUndefined();
    expect(manager.setStandbys("s1", []).length).toBe(0);
    expect(manager.standbyStatus("s1")).toBeUndefined();
    // A stream that starts races its standbys: they are read before it has a pipeline.
    expect(manager.setStandbys("s1", ["http://e2/play"]).map(({ source }) => source)).toEqual(["http://e2/play"]);
    expect(manager.standbyStatus("s1")?.map(({ source }) => source)).toEqual(["http://e2/play"]);
    await manager.start("s1", "http://e1/play", false);
    const sources = manager.setStandbys("s1", ["http://e1/play", "http://e2/play"]).map(({ source }) => source);
    expect(sources).toEqual(["http://e2/play"]);

    // A failover: ffmpeg takes the standby's source, and its reader lets go at once (one reader
    // per session). While the handover is pending, the controller's next list doesn't read it again.
    await manager.start("s1", "http://e2/play", true);
    expect(manager.standbyStatus("s1")).toEqual([]);
    expect(manager.setStandbys("s1", ["http://e2/play"])).toEqual([]);

    await manager.stop("s1");
    expect(manager.standbyStatus("s1")).toBeUndefined();
  });

  test("stops the readers of a stream that has no pipeline when it stops", async () => {
    manager.setStandbys("s1", ["http://e2/play"]);
    manager.setStandbys("s2", ["http://e3/play"]);
    expect(await manager.stop("s1")).toBe(false);
    expect(manager.standbyStatus("s1")).toBeUndefined();
    await manager.stopAll();
    expect(manager.standbyStatus("s2")).toBeUndefined();
  });

  test("opens a standby's source again when ffmpeg fails at once after its reader let go", async () => {
    await manager.start("s1", "http://e1/play", false);
    manager.setStandbys("s1", ["http://e2/play"]);
    await manager.start("s1", "http://e2/play", true);
    // The engine still counts the reader that just left, and refuses ffmpeg.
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
      await manager.start("s1", "http://e1/play", false);
      manager.setStandbys("s1", ["http://e2/play"]);
      // The stream's own start is no takeover: its source had no standby reader.
      opened[0]?.request.onRefused?.("text");
      opened[0]?.request.onStart?.({ at: Date.now() });
      await manager.start("s1", "http://e2/play", true);
      expect(opened[1]?.request.source).toBe("http://e2/play");
      // The engine answered the pipeline's reader with text once, then its stream came.
      opened[1]?.request.onRefused?.("text");
      opened[1]?.request.onStart?.({ at: Date.now(), pcr: { pid: 256, ms: 5000 } });
      const lines = info.mock.calls.filter(([, message]) => message === "took over a standby's session");
      // The standby's reader never got a byte (its engine doesn't exist), so there is no gap to tell.
      const cost = { gapMs: null, streamJumpMs: null, refusals: 1, failedOpens: 0 };
      expect(lines).toEqual([[{ stream: "s1", ...cost }, "took over a standby's session"]]);
    } finally {
      info.mockRestore();
    }
  });

  test("gives up at once on a source that had no standby reader when ffmpeg fails", async () => {
    await manager.start("s1", "http://e1/play", false);
    await manager.start("s1", "http://e3/play", true);
    children[1]?.emit("exit", 183, null);
    await manager.get("s1")?.sync();
    expect(manager.get("s1")?.status().pendingSource).toBeNull();
    expect(children).toHaveLength(2);
  });
});
