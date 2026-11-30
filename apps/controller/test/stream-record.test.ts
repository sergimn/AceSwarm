import type { PipelineStatus } from "@aceswarm/shared/api-types";
import { createLogger } from "@aceswarm/shared/logger";
import { expect, test } from "vitest";
import { EngineError, type AcestreamClient, type EngineSession } from "../src/acestream.ts";
import type { EngineHandle } from "../src/engines.ts";
import type { SessionOpen, SessionOpens } from "../src/session-opens.ts";
import { StreamRecord, type StreamRecordDeps } from "../src/stream-record.ts";
import type { KeptTransportFile, StreamConfig, StreamStore } from "../src/stream-store.ts";

const FILE: KeptTransportFile = {
  infohash: "c".repeat(40),
  data: "QWNlU3RyZWFtVHJhbnNwb3J0AAI=",
  keptAt: "2026-11-30T12:00:00.000Z",
};

const engine = { containerId: "e1", ip: "172.31.250.10", baseUrl: "http://172.31.250.10:6878" } as EngineHandle;

const config: StreamConfig = {
  id: "s1",
  aceId: "a".repeat(40),
  aceIdKind: "content-id",
  name: "Test",
  enabled: true,
  createdAt: new Date(0).toISOString(),
  path: null,
  ownEngine: null,
  session: null,
  lastFrameAt: null,
  transportFile: null,
};

/** A stream record whose engine opens what `refuse` doesn't name; the store holds `file`. */
function record(options: { file?: KeptTransportFile | null; refuse?: "file" | "id" | "both" } = {}) {
  let stored: StreamConfig = { ...config, transportFile: options.file ?? null };
  const tries: { via: string; by: string }[] = [];
  let opened = 0;
  const session = (via: string): EngineSession => {
    opened += 1;
    const url = `${engine.baseUrl}/play/${via}/${String(opened)}`;
    return { playbackUrl: url, statUrl: `${url}/stat`, commandUrl: `${url}/cmd` };
  };
  const refused = (via: "file" | "id"): boolean => options.refuse === via || options.refuse === "both";
  const ace = {
    startSession: () =>
      refused("id")
        ? Promise.reject(new EngineError("start session: failed to load content"))
        : Promise.resolve(session("id")),
    startSessionFromFile: (_baseUrl: string, data: string) => {
      expect(data).toBe(FILE.data);
      return refused("file")
        ? Promise.reject(new EngineError("start session: failed to analyze content"))
        : Promise.resolve(session("file"));
    },
    transportFile: () => Promise.reject(new EngineError("transport file: cannot get transport file")),
  } as unknown as AcestreamClient;
  const store = {
    get: () => stored,
    update: (_id: string, patch: Partial<StreamConfig>) => {
      stored = { ...stored, ...patch };
      return Promise.resolve(stored);
    },
  } as unknown as StreamStore;
  const opens = {
    run: async (open: SessionOpen, attempt: () => Promise<unknown>) => {
      tries.push({ via: open.via ?? "id", by: open.by });
      return attempt();
    },
    startHealth: () => "failing",
  } as unknown as SessionOpens;
  const deps = {
    ace,
    store,
    opens,
    logger: createLogger("test", "silent"),
  } as unknown as StreamRecordDeps;
  const instance = new StreamRecord(config, deps);
  return {
    instance,
    tries,
    keep: (file: KeptTransportFile | null) => {
      stored = { ...stored, transportFile: file };
    },
  };
}

/** What the transcoder reports while it reads `source`: with video once `video`. */
function pipeline(source: string, video: boolean): PipelineStatus {
  return { source, lastFrameAt: video ? "2026-11-30T12:01:00.000Z" : null } as PipelineStatus;
}

test("a stream without a kept transport file opens by its identifier", async () => {
  const { instance, tries } = record();
  expect(instance.opensFromFile()).toBe(false);
  const session = await instance.openSession(engine, "stream");
  expect(session.playbackUrl).toContain("/play/id/");
  expect(tries).toEqual([{ via: "id", by: "stream" }]);
});

test("a stream with a kept transport file opens from it, for any purpose, and counts how", async () => {
  const { instance, tries } = record({ file: FILE });
  expect(instance.opensFromFile()).toBe(true);
  for (const by of ["stream", "standby", "move"] as const) {
    expect((await instance.openSession(engine, by)).playbackUrl).toContain("/play/file/");
  }
  expect(tries).toEqual([
    { via: "kept-file", by: "stream" },
    { via: "kept-file", by: "standby" },
    { via: "kept-file", by: "move" },
  ]);
  // The kind of identifier the engine took stays as it was.
  expect(instance.config.aceIdKind).toBe("content-id");
});

test("opens by its identifier when the engine refuses the file", async () => {
  const { instance, tries } = record({ file: FILE, refuse: "file" });
  expect((await instance.openSession(engine, "stream")).playbackUrl).toContain("/play/id/");
  expect(tries).toEqual([
    { via: "kept-file", by: "stream" },
    { via: "id", by: "stream" },
  ]);
  const both = record({ file: FILE, refuse: "both" });
  await expect(both.instance.openSession(engine, "standby")).rejects.toThrow("failed to load content");
});

test("reads the file the store has, which a keeper of an earlier run may have kept after this one began", async () => {
  const { instance, keep } = record();
  expect(instance.opensFromFile()).toBe(false);
  keep(FILE);
  expect(instance.opensFromFile()).toBe(true);
  expect(instance.config.transportFile).toEqual(FILE);
  expect((await instance.openSession(engine, "stream")).playbackUrl).toContain("/play/file/");
});

test("after a start from the file that brought no video, the next start goes by the identifier, and the one after from the file", async () => {
  const { instance, tries } = record({ file: FILE });
  const first = await instance.openSession(engine, "stream");
  // No video came from it: maybe the broadcast started over under another infohash.
  await instance.sawVideo(pipeline(first.playbackUrl, false), 0, { engine, stats: undefined });
  // Meanwhile the stream doesn't count on the file, for its path either.
  expect(instance.opensFromFile()).toBe(false);
  // A standby still tries the file.
  expect((await instance.openSession(engine, "standby")).playbackUrl).toContain("/play/file/");

  expect((await instance.openSession(engine, "stream")).playbackUrl).toContain("/play/id/");
  expect(instance.opensFromFile()).toBe(true);
  expect((await instance.openSession(engine, "stream")).playbackUrl).toContain("/play/file/");
  expect(tries.filter(({ by }) => by === "stream").map(({ via }) => via)).toEqual(["kept-file", "id", "kept-file"]);
});

test("a start from the file that brought video keeps the next ones on the file", async () => {
  const { instance, tries } = record({ file: FILE });
  const first = await instance.openSession(engine, "stream");
  // Video from another source (the start before it, still read) says nothing about the file.
  await instance.sawVideo(pipeline(`${engine.baseUrl}/play/earlier`, true), 0, { engine, stats: undefined });
  expect(instance.opensFromFile()).toBe(false);
  await instance.sawVideo(pipeline(first.playbackUrl, true), 0, { engine, stats: undefined });
  expect(instance.opensFromFile()).toBe(true);
  await instance.openSession(engine, "stream");
  expect(tries.map(({ via }) => via)).toEqual(["kept-file", "kept-file"]);
});

test("a move or a failover that brought video ends the rule for a start from the file that brought none", async () => {
  const { instance, tries } = record({ file: FILE });
  const first = await instance.openSession(engine, "stream");
  await instance.sawVideo(pipeline(first.playbackUrl, false), 0, { engine, stats: undefined });
  expect(instance.opensFromFile()).toBe(false);
  // The stream failed over to a standby, which plays.
  const standby = await instance.openSession(engine, "standby");
  await instance.movedTo(standby);
  expect(instance.opensFromFile()).toBe(true);
  await instance.openSession(engine, "stream");
  expect(tries.map(({ via }) => via)).toEqual(["kept-file", "kept-file", "kept-file"]);
});
