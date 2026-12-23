import type { AceIdKind } from "@aceswarm/shared/ace-id";
import type { PipelineStatus } from "@aceswarm/shared/api-types";
import { describe, expect, test } from "vitest";
import { EngineError, SessionRefusedError, type AcestreamClient } from "../src/acestream.ts";
import type { TranscoderClient } from "../src/clients.ts";
import { SourceExitedError, startSessionOfAnyKind, waitForHandover } from "../src/playback.ts";
import { failedOpenResult } from "../src/session-opens.ts";

const source = "http://172.31.250.11:6878/play";

const running: PipelineStatus = {
  id: "s1",
  state: "running",
  source,
  startedAt: new Date(0).toISOString(),
  lastFrameAt: null,
  frames: 0,
  fps: null,
  videoCodec: null,
  mode: "copy",
  layout: null,
  layoutChangedAt: null,
  exitCode: null,
  error: null,
  pendingSource: null,
  liveEdge: null,
  restartedAt: null,
  original: false,
  inFull: true,
};

/** Waits for a handover to `source` while the transcoder answers with `answers`, one per check. */
function waitWith(answers: PipelineStatus[]): Promise<PipelineStatus> {
  const clock = { now: 0 };
  const transcoder = {
    status: () => Promise.resolve(answers.shift() ?? running),
  } as unknown as TranscoderClient;
  return waitForHandover(transcoder, "s1", source, {
    timeoutMs: 120_000,
    pollMs: 1000,
    now: () => clock.now,
    sleep: (ms) => {
      clock.now += ms;
      return Promise.resolve();
    },
  });
}

describe("waitForHandover", () => {
  test("gives up once the new source's ffmpeg exited", async () => {
    const exited = { ...running, state: "exited" as const };
    await expect(waitWith([running, exited, exited])).rejects.toThrow(SourceExitedError);
  });

  test("goes on waiting through a moment's exit, as when the transcoder relaunches it", async () => {
    const exited = { ...running, state: "exited" as const };
    const video = { ...running, lastFrameAt: new Date(5000).toISOString() };
    await expect(waitWith([exited, running, video])).resolves.toEqual(video);
  });

  test("waits the whole timeout for a source that is still read", async () => {
    await expect(waitWith([])).rejects.toThrow("did not deliver video in time");
  });
});

/** An engine that refuses the kinds in `refuses` with the error each names, and opens any other. */
function engine(refuses: Partial<Record<AceIdKind, Error>>): { ace: AcestreamClient; asked: AceIdKind[] } {
  const asked: AceIdKind[] = [];
  const ace = {
    startSession: (_baseUrl: string, _aceId: string, kind: AceIdKind) => {
      asked.push(kind);
      const error = refuses[kind];
      return error === undefined
        ? Promise.resolve({ playbackUrl: "p", statUrl: "s", commandUrl: "c" })
        : Promise.reject(error);
    },
  } as unknown as AcestreamClient;
  return { ace, asked };
}

describe("startSessionOfAnyKind", () => {
  const aceId = "a".repeat(40);

  test("tries the kind it knows first, then the other, and says which opened", async () => {
    const { ace, asked } = engine({ infohash: new EngineError("start session: failed to load content") });

    const started = await startSessionOfAnyKind(ace, "http://engine", aceId, "infohash");

    expect(asked).toEqual(["infohash", "content-id"]);
    expect(started.kind).toBe("content-id");
  });

  test("keeps every refusal when the engine refuses each kind, and says the last", async () => {
    const { ace } = engine({
      "content-id": new EngineError("start session: failed to load content"),
      infohash: new EngineError("start session: empty response"),
    });

    const start = startSessionOfAnyKind(ace, "http://engine", aceId, null);

    await expect(start).rejects.toBeInstanceOf(SessionRefusedError);
    await expect(start).rejects.toThrow("start session: empty response");
    await expect(start).rejects.toMatchObject({
      refusals: ["start session: failed to load content", "start session: empty response"],
    });
  });

  test("stops after the kind an engine took before when the engine can't load its content, and says so", async () => {
    const { ace, asked } = engine({
      "content-id": new EngineError("start session: failed to load content"),
      infohash: new EngineError("start session: failed to load content"),
    });

    const start = startSessionOfAnyKind(ace, "http://engine", aceId, "infohash", true);

    await expect(start).rejects.toBeInstanceOf(SessionRefusedError);
    await expect(start).rejects.toMatchObject({ refusals: ["start session: failed to load content"] });
    expect(asked).toEqual(["infohash"]);
    // The one refusal still says the engine could not load the content.
    expect(failedOpenResult(await start.catch((error: unknown) => error))).toBe("load-failed");
  });

  test("goes on to the other kind when the kind an engine took before was refused some other way", async () => {
    const { ace, asked } = engine({
      infohash: new EngineError("start session: empty response"),
      "content-id": new EngineError("start session: failed to load content"),
    });

    const start = startSessionOfAnyKind(ace, "http://engine", aceId, "infohash", true);

    await expect(start).rejects.toMatchObject({
      refusals: ["start session: empty response", "start session: failed to load content"],
    });
    expect(asked).toEqual(["infohash", "content-id"]);
    // Which is how a stream whose engine answers oddly for its kind can still open with the other.
    const opened = engine({ infohash: new EngineError("start session: empty response") });
    expect((await startSessionOfAnyKind(opened.ace, "http://engine", aceId, "infohash", true)).kind).toBe("content-id");
  });

  test("asks for both kinds when it knows none, whatever played before", async () => {
    const { ace, asked } = engine({
      "content-id": new EngineError("start session: failed to load content"),
      infohash: new EngineError("start session: failed to load content"),
    });

    // A stream saved before the kind was, which played then.
    await expect(startSessionOfAnyKind(ace, "http://engine", aceId, null, true)).rejects.toMatchObject({
      refusals: ["start session: failed to load content", "start session: failed to load content"],
    });
    expect(asked).toEqual(["content-id", "infohash"]);
  });

  test("keeps the other kind as the way out for a kind no engine took yet", async () => {
    const { ace, asked } = engine({ infohash: new EngineError("start session: failed to load content") });

    const started = await startSessionOfAnyKind(ace, "http://engine", aceId, "infohash", false);

    expect(asked).toEqual(["infohash", "content-id"]);
    expect(started.kind).toBe("content-id");
  });

  test("stops at an error that is not the engine's refusal", async () => {
    const { ace, asked } = engine({ "content-id": new Error("socket hang up") });

    await expect(startSessionOfAnyKind(ace, "http://engine", aceId, null)).rejects.toThrow("socket hang up");
    expect(asked).toEqual(["content-id"]);
  });
});
