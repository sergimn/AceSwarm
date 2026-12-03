import type { AceIdKind } from "@aceswarm/shared/ace-id";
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

/** How the fake engine answers each way of opening: by default it opens both. */
type Refusal = "file" | "id" | "both" | "id-other";

/**
 * A stream record whose engine opens what `refuse` (then `refusal.now`) doesn't name; the store
 * holds `file`, and the lookup may fail on the engine's path while `lookup.fails`. `kind` is the
 * kind of identifier the stream has saved, and `played` says it had video before.
 */
function record(
  options: {
    file?: KeptTransportFile | null;
    refuse?: Refusal;
    lookup?: { fails: boolean };
    kind?: AceIdKind | null;
    played?: boolean;
    /** A kind the engine refuses as the wrong one, whatever `refuse` says. */
    wrongKind?: AceIdKind;
  } = {},
) {
  let stored: StreamConfig = {
    ...config,
    aceIdKind: options.kind === undefined ? config.aceIdKind : options.kind,
    lastFrameAt: options.played === true ? "2026-11-30T11:00:00.000Z" : null,
    transportFile: options.file ?? null,
  };
  const lookup = options.lookup ?? { fails: false };
  const refusal: { now: Refusal | undefined } = { now: options.refuse };
  const tries: { via: string; by: string }[] = [];
  // The kind of identifier each start by an identifier asked the engine for.
  const kinds: AceIdKind[] = [];
  // Each start that played from the file: whether its identifier failed to load first.
  const played: boolean[] = [];
  // The path of the engine at the gateway, and the paths where the stream's content did not load.
  const gateway = { path: "direct" as string | undefined };
  const failedLoads: string[] = [];
  let opened = 0;
  const session = (via: string): EngineSession => {
    opened += 1;
    const url = `${engine.baseUrl}/play/${via}/${String(opened)}`;
    return { playbackUrl: url, statUrl: `${url}/stat`, commandUrl: `${url}/cmd` };
  };
  const refused = (via: "file" | "id"): boolean => refusal.now === via || refusal.now === "both";
  const ace = {
    startSession: (_baseUrl: string, _aceId: string, kind: AceIdKind) => {
      kinds.push(kind);
      if (kind === options.wrongKind) {
        return Promise.reject(new EngineError("start session: failed to load content"));
      }
      if (refusal.now === "id-other") {
        return Promise.reject(new EngineError("start session: empty response"));
      }
      return refused("id")
        ? Promise.reject(new EngineError("start session: failed to load content"))
        : Promise.resolve(session("id"));
    },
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
    lookupMayFail: () => lookup.fails,
    playedFromFile: (on: EngineHandle, afterFailedLookup: boolean) => {
      expect(on).toBe(engine);
      played.push(afterFailedLookup);
    },
  } as unknown as SessionOpens;
  const deps = {
    ace,
    store,
    opens,
    logger: createLogger("test", "silent"),
    gateway: { pathOf: (ip: string) => (ip === engine.ip ? gateway.path : undefined) },
    failedToOpen: (path: string, loadFailed: boolean) => {
      failedLoads.push(loadFailed ? path : `${path}: other`);
    },
  } as unknown as StreamRecordDeps;
  // The record has not read the store's kept file yet.
  const instance = new StreamRecord({ ...stored, transportFile: null }, deps);
  return {
    instance,
    tries,
    kinds,
    played,
    lookup,
    refusal,
    gateway,
    failedLoads,
    keep: (file: KeptTransportFile | null) => {
      stored = { ...stored, transportFile: file };
    },
  };
}

/** What the transcoder reports while it reads `source`: with video once `video`. */
function pipeline(source: string, video: boolean): PipelineStatus {
  return { source, lastFrameAt: video ? "2026-11-30T12:01:00.000Z" : null } as PipelineStatus;
}

const PURPOSES = ["stream", "standby", "move"] as const;

test("a stream without a kept transport file opens by its identifier", async () => {
  const { instance, tries } = record({ lookup: { fails: true } });
  expect(instance.opensFromFile()).toBe(false);
  const session = await instance.openSession(engine, "stream");
  expect(session.playbackUrl).toContain("/play/id/");
  expect(tries).toEqual([{ via: "id", by: "stream" }]);
});

test("a stream with a kept transport file opens by its identifier where the lookup works", async () => {
  const { instance, tries } = record({ file: FILE });
  expect(instance.opensFromFile()).toBe(true);
  for (const by of PURPOSES) {
    expect((await instance.openSession(engine, by)).playbackUrl).toContain("/play/id/");
  }
  expect(tries.map(({ via }) => via)).toEqual(["id", "id", "id"]);
});

test("opens from the file when the engine could not load the content by its identifier, for any purpose", async () => {
  const { instance, tries } = record({ file: FILE, refuse: "id" });
  for (const by of PURPOSES) {
    expect((await instance.openSession(engine, by)).playbackUrl).toContain("/play/file/");
  }
  expect(tries).toEqual(
    PURPOSES.flatMap((by) => [
      { via: "id", by },
      { via: "kept-file", by },
    ]),
  );
  // The kind of identifier the engine took stays as it was.
  expect(instance.config.aceIdKind).toBe("content-id");
});

test("doesn't try the file when the identifier failed some other way, and gives that failure", async () => {
  const { instance, tries } = record({ file: FILE, refuse: "id-other" });
  await expect(instance.openSession(engine, "stream")).rejects.toThrow("empty response");
  expect(tries).toEqual([{ via: "id", by: "stream" }]);
  // The engine refused the file as well: the identifier's failure is the one that counts.
  const both = record({ file: FILE, refuse: "both" });
  await expect(both.instance.openSession(engine, "standby")).rejects.toThrow("failed to load content");
});

test("opens from the file first where the lookup fails, and by its identifier when the engine refuses the file", async () => {
  const { instance, tries } = record({ file: FILE, lookup: { fails: true } });
  for (const by of PURPOSES) {
    expect((await instance.openSession(engine, by)).playbackUrl).toContain("/play/file/");
  }
  expect(tries.map(({ via }) => via)).toEqual(["kept-file", "kept-file", "kept-file"]);

  const refused = record({ file: FILE, refuse: "file", lookup: { fails: true } });
  expect((await refused.instance.openSession(engine, "stream")).playbackUrl).toContain("/play/id/");
  expect(refused.tries.map(({ via }) => via)).toEqual(["kept-file", "id"]);
  const both = record({ file: FILE, refuse: "both", lookup: { fails: true } });
  await expect(both.instance.openSession(engine, "standby")).rejects.toThrow("failed to load content");
});

test("reads the file the store has, which a keeper of an earlier run may have kept after this one began", async () => {
  const { instance, keep } = record({ lookup: { fails: true } });
  expect(instance.opensFromFile()).toBe(false);
  keep(FILE);
  expect(instance.opensFromFile()).toBe(true);
  expect(instance.config.transportFile).toEqual(FILE);
  expect((await instance.openSession(engine, "stream")).playbackUrl).toContain("/play/file/");
});

test("after a start from the file that brought no video, the next start goes by the identifier alone, and the one after uses the file again", async () => {
  const { instance, tries } = record({ file: FILE, lookup: { fails: true } });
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

  // So with the file as the fallback: the start after one from it that brought no video gives the
  // identifier's failure.
  const fallback = record({ file: FILE, refuse: "id" });
  const fromFile = await fallback.instance.openSession(engine, "stream");
  await fallback.instance.sawVideo(pipeline(fromFile.playbackUrl, false), 0, { engine, stats: undefined });
  await expect(fallback.instance.openSession(engine, "stream")).rejects.toThrow("failed to load content");
  // It still doesn't count on the file to choose its path, though its next start tries it again.
  expect(fallback.instance.opensFromFile()).toBe(false);
  const again = await fallback.instance.openSession(engine, "stream");
  expect(again.playbackUrl).toContain("/play/file/");
  expect(fallback.tries.map(({ via }) => via)).toEqual(["id", "kept-file", "id", "id", "kept-file"]);
  await fallback.instance.sawVideo(pipeline(again.playbackUrl, true), 0, { engine, stats: undefined });
  expect(fallback.instance.opensFromFile()).toBe(true);
});

test("a file a start from which brought no video counts again once the stream plays, or keeps another file", async () => {
  const { instance, keep, lookup, refusal } = record({ file: FILE, refuse: "id", lookup: { fails: true } });
  const doubt = async (): Promise<void> => {
    const start = await instance.openSession(engine, "stream");
    await instance.sawVideo(pipeline(start.playbackUrl, false), 0, { engine, stats: undefined });
    await expect(instance.openSession(engine, "stream")).rejects.toThrow("failed to load content");
    expect(instance.opensFromFile()).toBe(false);
  };
  await doubt();
  // The broadcast started over under another infohash, which an engine elsewhere looked up.
  keep({ ...FILE, infohash: "d".repeat(40), keptAt: "2026-11-30T13:00:00.000Z" });
  expect(instance.opensFromFile()).toBe(true);

  await doubt();
  // A failover to a standby that plays.
  await instance.movedTo(await instance.openSession(engine, "standby"));
  expect(instance.opensFromFile()).toBe(true);

  await doubt();
  // A start by the identifier, once the lookup works again.
  lookup.fails = false;
  refusal.now = undefined;
  expect((await instance.openSession(engine, "stream")).playbackUrl).toContain("/play/id/");
  expect(instance.opensFromFile()).toBe(true);
});

test("a start from the file that brought video keeps the next ones on the file", async () => {
  const { instance, tries } = record({ file: FILE, lookup: { fails: true } });
  const first = await instance.openSession(engine, "stream");
  // Video from another source (the start before it, still read) says nothing about the file.
  await instance.sawVideo(pipeline(`${engine.baseUrl}/play/earlier`, true), 0, { engine, stats: undefined });
  expect(instance.opensFromFile()).toBe(false);
  await instance.sawVideo(pipeline(first.playbackUrl, true), 0, { engine, stats: undefined });
  expect(instance.opensFromFile()).toBe(true);
  await instance.openSession(engine, "stream");
  expect(tries.map(({ via }) => via)).toEqual(["kept-file", "kept-file"]);
});

test("tells where a start from the file played, and whether the identifier failed to load there first", async () => {
  const { instance, played } = record({ file: FILE, refuse: "id" });
  const fallback = await instance.openSession(engine, "stream");
  expect(played).toEqual([]);
  await instance.sawVideo(pipeline(fallback.playbackUrl, true), 0, { engine, stats: undefined });
  expect(played).toEqual([true]);
  // Once only.
  await instance.sawVideo(pipeline(fallback.playbackUrl, true), 0, { engine, stats: undefined });
  expect(played).toEqual([true]);

  const first = record({ file: FILE, lookup: { fails: true } });
  const fromFile = await first.instance.openSession(engine, "stream");
  await first.instance.sawVideo(pipeline(fromFile.playbackUrl, true), 0, { engine, stats: undefined });
  expect(first.played).toEqual([false]);
  // A start by the identifier, or a start that brought no video, tells nothing.
  const byId = record({ file: FILE });
  const session = await byId.instance.openSession(engine, "stream");
  await byId.instance.sawVideo(pipeline(session.playbackUrl, true), 0, { engine, stats: undefined });
  expect(byId.played).toEqual([]);
});

test("a move or a failover ends the rule for a start from the file that brought no video, which no longer plays", async () => {
  const { instance, tries } = record({ file: FILE, lookup: { fails: true } });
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

test("a start from the file that opens once the stream moved meanwhile is no start of the stream's", async () => {
  const { instance, played } = record({ file: FILE, lookup: { fails: true } });
  const standby = await instance.openSession(engine, "standby");
  const opening = instance.openSession(engine, "stream");
  // A standby on another path delivered first: the stream started from it, and the session that
  // still opens becomes the standby's on its own engine's path.
  await instance.movedTo(standby);
  const session = await opening;
  expect(session.playbackUrl).toContain("/play/file/");
  await instance.sawVideo(pipeline(session.playbackUrl, true), 0, { engine, stats: undefined });
  expect(played).toEqual([]);
  expect(instance.opensFromFile()).toBe(true);
});

test("a stream that played asks for its own kind of identifier only when the engine can't load its content", async () => {
  const { instance, tries, kinds } = record({ kind: "infohash", played: true, refuse: "id" });
  // One try, whatever it is for.
  for (const by of PURPOSES) {
    await expect(instance.openSession(engine, by)).rejects.toThrow("failed to load content");
  }
  expect(kinds).toEqual(["infohash", "infohash", "infohash"]);
  expect(tries).toEqual(PURPOSES.map((by) => ({ via: "id", by })));
  expect(instance.config.aceIdKind).toBe("infohash");
});

test("a stream that played still asks for the other kind when its own was refused some other way", async () => {
  const { instance, kinds } = record({ kind: "infohash", played: true, refuse: "id-other" });
  await expect(instance.openSession(engine, "stream")).rejects.toThrow("empty response");
  expect(kinds).toEqual(["infohash", "content-id"]);
});

test("a stream that never played, whose kind a link may only have implied, asks for both kinds", async () => {
  for (const kind of ["infohash", null] as const) {
    const { instance, kinds } = record({ kind, refuse: "id" });
    await expect(instance.openSession(engine, "stream")).rejects.toThrow("failed to load content");
    expect(kinds).toEqual(kind === "infohash" ? ["infohash", "content-id"] : ["content-id", "infohash"]);
  }
});

test("a stream that played opens from its kept file after the one try that failed to load the content", async () => {
  const { instance, tries, kinds } = record({ file: FILE, kind: "infohash", played: true, refuse: "id" });
  expect((await instance.openSession(engine, "stream")).playbackUrl).toContain("/play/file/");
  expect(kinds).toEqual(["infohash"]);
  expect(tries.map(({ via }) => via)).toEqual(["id", "kept-file"]);
});

test("keeps the kind the engine accepted over a change of the user's that read the store before it was saved", async () => {
  // Added from a link whose parameter says the wrong kind.
  const { instance, kinds } = record({ kind: "content-id", wrongKind: "content-id" });
  const read = { ...instance.config };
  const first = await instance.openSession(engine, "stream");
  expect(instance.config.aceIdKind).toBe("infohash");
  instance.update({ ...read, name: "Renamed" });
  expect(instance.config).toMatchObject({ name: "Renamed", aceIdKind: "infohash" });
  await instance.sawVideo(pipeline(first.playbackUrl, true), 0, { engine, stats: undefined });

  // It played, so it asks for the kind the engine took, and only that one.
  await instance.openSession(engine, "stream");
  expect(kinds).toEqual(["content-id", "infohash", "infohash"]);
});

test("tells the path where the stream's own session failed, as the engine had it when the open began, and whether its content did not load", async () => {
  const { instance, failedLoads, gateway, refusal } = record({ refuse: "id" });
  const opening = instance.openSession(engine, "stream");
  // A standby started the stream meanwhile, and took the engine over.
  gateway.path = undefined;
  await expect(opening).rejects.toThrow("failed to load content");
  expect(failedLoads).toEqual(["direct"]);
  // A session that failed some other way; nothing for one that is not the stream's own.
  gateway.path = "wg:a";
  refusal.now = "id-other";
  await expect(instance.openSession(engine, "stream")).rejects.toThrow("empty response");
  refusal.now = "id";
  await expect(instance.openSession(engine, "standby")).rejects.toThrow("failed to load content");
  await expect(instance.openSession(engine, "move")).rejects.toThrow("failed to load content");
  expect(failedLoads).toEqual(["direct", "wg:a: other"]);
  // A shared engine's path is its own.
  await expect(instance.openSession({ ...engine, sharedPath: "wg:b" }, "stream")).rejects.toThrow();
  expect(failedLoads).toEqual(["direct", "wg:a: other", "wg:b"]);
});

test("tells nothing when the stream started from its kept file after its identifier did not load", async () => {
  const { instance, failedLoads } = record({ file: FILE, refuse: "id" });
  await instance.openSession(engine, "stream");
  expect(failedLoads).toEqual([]);
  // The engine refused the file too: the stream's content did not load there.
  const refusing = record({ file: FILE, refuse: "both" });
  await expect(refusing.instance.openSession(engine, "stream")).rejects.toThrow("failed to load content");
  expect(refusing.failedLoads).toEqual(["direct"]);
});
