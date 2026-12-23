import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as jsonFile from "../src/json-file.ts";
import { defaultStreamName, DuplicateStreamError, StreamStore } from "../src/stream-store.ts";

const ID_A = "6d325cda6ed591647ef5e91edd043147bce8be30";
const ID_B = "b146ee4b6e16c9df58e27bd02ffd6cea840ff212";
const ID_C = "0f1e2d3c4b5a69788796a5b4c3d2e1f001234567";

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aceswarm-store-"));
  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

describe("StreamStore", () => {
  it("persists additions, updates and removals across instances", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const a = await store.add({ aceId: ID_A, isInfohash: true, name: " Sports " });
    const b = await store.add({ aceId: ID_B, isInfohash: true });
    expect(a).toMatchObject({ id: "6d325cda6e", infohash: ID_A, name: "Sports", enabled: true, path: null });
    expect(b.name).toBe("Stream b146ee");

    await store.update(a.id, { path: "direct" });
    await store.remove(b.id);

    const reloaded = new StreamStore(directory);
    await reloaded.load();
    expect(reloaded.list()).toEqual([{ ...a, path: "direct" }]);
  });

  it("rejects duplicates", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    await store.add({ aceId: ID_A, isInfohash: true });
    await expect(store.add({ aceId: ID_A, isInfohash: true })).rejects.toBeInstanceOf(DuplicateStreamError);
  });

  it("adds a list with one write, and says which streams were there already", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const known = await store.add({ aceId: ID_A, isInfohash: true, name: "Sports" });
    const writes = vi.spyOn(jsonFile, "writeJsonFile");

    const outcomes = await store.addMany([
      { aceId: ID_B, isInfohash: true },
      { aceId: ID_A, isInfohash: true, name: "Again" },
      { aceId: ID_C, isInfohash: true, enabled: false },
      // The same stream twice in one list is added once.
      { aceId: ID_B, isInfohash: true, name: "Twice" },
    ]);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(outcomes.map((outcome) => outcome.added)).toEqual([true, false, true, false]);
    expect(outcomes[0]?.stream).toMatchObject({
      infohash: ID_B,
      name: "Stream b146ee",
      enabled: true,
    });
    // The stream that has the identifier, as it is: its own name and id.
    expect(outcomes[1]?.stream).toEqual(known);
    expect(outcomes[2]?.stream).toMatchObject({ infohash: ID_C, enabled: false, path: null, lastFrameAt: null });
    expect(outcomes[3]?.stream).toEqual(outcomes[0]?.stream);

    const reloaded = new StreamStore(directory);
    await reloaded.load();
    expect(reloaded.list().map((stream) => stream.infohash)).toEqual([ID_A, ID_B, ID_C]);
    expect(new Set(reloaded.list().map((stream) => stream.id)).size).toBe(3);

    // Nothing new: nothing is written.
    writes.mockClear();
    expect(
      (
        await store.addMany([
          { aceId: ID_A, isInfohash: true },
          { aceId: ID_C, isInfohash: true },
        ])
      ).map((outcome) => outcome.added),
    ).toEqual([false, false]);
    expect(await store.addMany([])).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
  });

  it("adds nothing of a list when it can't be saved", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    await store.add({ aceId: ID_A, isInfohash: true });
    vi.spyOn(jsonFile, "writeJsonFile").mockRejectedValueOnce(new Error("disk full"));
    await expect(
      store.addMany([
        { aceId: ID_B, isInfohash: true },
        { aceId: ID_C, isInfohash: true },
      ]),
    ).rejects.toThrow("disk full");
    expect(store.list().map((stream) => stream.infohash)).toEqual([ID_A]);
    // The next list starts from what is saved.
    expect((await store.addMany([{ aceId: ID_B, isInfohash: true }])).map((outcome) => outcome.added)).toEqual([true]);
    expect(store.list().map((stream) => stream.infohash)).toEqual([ID_A, ID_B]);
  });

  it("serializes concurrent writes", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const ids = Array.from({ length: 10 }, (_, index) => index.toString(16).padEnd(40, "a"));
    await Promise.all(ids.map((aceId) => store.add({ aceId, isInfohash: true })));
    const file = JSON.parse(await readFile(join(directory, "streams.json"), "utf8")) as { streams: unknown[] };
    expect(file.streams).toHaveLength(10);
  });

  it("keeps the session a stream plays from", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const stream = await store.add({ aceId: ID_A, isInfohash: true });
    expect(stream).toHaveProperty("session", null);
    const session = {
      playbackUrl: "http://172.31.250.10:6878/ace/r/x/y",
      statUrl: "http://172.31.250.10:6878/ace/stat/x/y",
      commandUrl: "http://172.31.250.10:6878/ace/cmd/x/y",
    };
    await store.update(stream.id, { session });
    const reloaded = new StreamStore(directory);
    await reloaded.load();
    expect(reloaded.get(stream.id)?.session).toEqual(session);
  });

  it("keeps when a stream last had video", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const stream = await store.add({ aceId: ID_A, isInfohash: true });
    expect(stream).toHaveProperty("lastFrameAt", null);
    const lastFrameAt = "2026-11-15T20:00:00.000Z";
    await store.update(stream.id, { enabled: false, lastFrameAt });
    const reloaded = new StreamStore(directory);
    await reloaded.load();
    expect(reloaded.get(stream.id)).toMatchObject({ enabled: false, lastFrameAt });
  });

  it("keeps a stream's transport file", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const stream = await store.add({ aceId: ID_A, isInfohash: true });
    expect(stream).toHaveProperty("transportFile", null);
    const transportFile = {
      data: "QWNlU3RyZWFtVHJhbnNwb3J0AAI=",
      keptAt: "2026-11-30T12:00:00.000Z",
    };
    await store.update(stream.id, { transportFile });
    const reloaded = new StreamStore(directory);
    await reloaded.load();
    expect(reloaded.get(stream.id)?.transportFile).toEqual(transportFile);
  });

  it("names a stream after its broadcast only while it has the name it got for having none", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const unnamed = await store.add({ aceId: ID_A, isInfohash: true });
    const named = await store.add({ aceId: ID_B, isInfohash: true, name: "Mine" });
    expect(unnamed.name).toBe(defaultStreamName(ID_A));

    expect(await store.nameIfUnnamed(unnamed.id, "Channel One HD")).toMatchObject({ name: "Channel One HD" });
    expect(await store.nameIfUnnamed(named.id, "Channel Two HD")).toBeUndefined();
    // Once named, it keeps that name.
    expect(await store.nameIfUnnamed(unnamed.id, "Channel One")).toBeUndefined();
    expect(await store.nameIfUnnamed("gone00", "Channel")).toBeUndefined();

    const reloaded = new StreamStore(directory);
    await reloaded.load();
    expect(reloaded.list().map((stream) => stream.name)).toEqual(["Channel One HD", "Mine"]);
  });

  it("never sets the last video time back to an older one", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const stream = await store.add({ aceId: ID_A, isInfohash: true });
    const newer = "2026-11-15T20:00:00.000Z";
    await store.update(stream.id, { lastFrameAt: newer });
    await store.update(stream.id, { lastFrameAt: "2026-11-15T19:00:00.000Z", name: "Renamed" });
    expect(store.get(stream.id)).toMatchObject({ lastFrameAt: newer, name: "Renamed" });
    await store.update(stream.id, { lastFrameAt: null });
    expect(store.get(stream.id)?.lastFrameAt).toBe(newer);
    const newest = "2026-11-15T21:00:00.000Z";
    await store.update(stream.id, { lastFrameAt: newest });
    expect(store.get(stream.id)?.lastFrameAt).toBe(newest);
  });

  it("keeps a stream that waits for its infohash in the list, apart from those that have it", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const known = await store.add({ aceId: ID_A, isInfohash: true });
    const pending = await store.add({ aceId: ID_B, isInfohash: false });
    expect(pending).toMatchObject({ id: "b146ee4b6e", infohash: null, given: ID_B, name: null, enabled: true });

    const reloaded = new StreamStore(directory);
    await reloaded.load();
    expect(reloaded.list()).toEqual([known]);
    expect(reloaded.listAll()).toEqual([known, pending]);
    expect(reloaded.get(pending.id)).toBeUndefined();
    expect(reloaded.getPending(pending.id)).toEqual(pending);
    expect(reloaded.getPending(known.id)).toBeUndefined();
    // What only a stream with its infohash has can't be saved for it.
    expect(await reloaded.update(pending.id, { path: "direct" })).toBeUndefined();
    expect(await reloaded.nameIfUnnamed(pending.id, "Channel")).toBeUndefined();
    expect(await reloaded.updatePending(pending.id, { enabled: false })).toEqual({ ...pending, enabled: false });
    expect(await reloaded.updatePending(known.id, { enabled: false })).toBeUndefined();
    await expect(reloaded.add({ aceId: ID_B, isInfohash: false })).rejects.toBeInstanceOf(DuplicateStreamError);
    expect(await reloaded.remove(pending.id)).toBe(true);
    expect(reloaded.listAll()).toEqual([known]);
  });

  it("gives a stream its infohash in its place of the list, with the ID, name and file that go with it", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const [unnamed, named] = await store.addMany([
      { aceId: ID_A, isInfohash: false, enabled: false },
      { aceId: ID_B, isInfohash: false, name: "Mine" },
      { aceId: ID_C, isInfohash: true },
    ]);
    const transportFile = { data: "QWNlU3RyZWFtVHJhbnNwb3J0AAI=", keptAt: "2026-11-30T12:00:00.000Z" };
    const found = "d".repeat(40);
    const settled = await store.settle(unnamed!.stream.id, { infohash: found, title: "Channel One HD", transportFile });
    expect(settled).toEqual({
      stream: expect.objectContaining({
        id: "dddddddddd",
        infohash: found,
        name: "Channel One HD",
        enabled: false,
        createdAt: unnamed!.stream.createdAt,
        transportFile,
        path: null,
      }) as unknown,
    });
    // A name someone gave it stays; without either, it is named after its infohash. An ID that was
    // an infohash all along stays as it is.
    await store.settle(named!.stream.id, { infohash: ID_B, title: "Channel Two HD", transportFile: null });
    const third = await store.add({ aceId: "e".repeat(40), isInfohash: false });
    await store.settle(third.id, { infohash: "f".repeat(40), title: undefined, transportFile: null });

    const reloaded = new StreamStore(directory);
    await reloaded.load();
    expect(reloaded.listAll().map(({ id, name }) => [id, name])).toEqual([
      ["dddddddddd", "Channel One HD"],
      ["b146ee4b6e", "Mine"],
      ["0f1e2d3c4b", "Stream 0f1e2d"],
      ["ffffffffff", "Stream ffffff"],
    ]);
    // Settled already, or gone.
    expect(
      await store.settle(unnamed!.stream.id, { infohash: found, title: undefined, transportFile: null }),
    ).toBeUndefined();
  });

  it("says which stream of the list has the infohash that was found for another one, and changes neither", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const known = await store.add({ aceId: ID_A, isInfohash: true, name: "Sports" });
    const pending = await store.add({ aceId: ID_B, isInfohash: false });
    const found = { infohash: ID_A, title: "Channel One HD", transportFile: null };
    expect(await store.settle(pending.id, found)).toEqual({ duplicateOf: known });
    expect(store.listAll()).toEqual([known, pending]);
  });

  it("returns copies, not internal state", async () => {
    const directory = await tempDirectory();
    const store = new StreamStore(directory);
    await store.load();
    const stream = await store.add({ aceId: ID_A, isInfohash: true });
    const copy = store.get(stream.id)!;
    copy.name = "changed";
    expect(store.get(stream.id)?.name).not.toBe("changed");
    expect(await store.update("missing", { name: "x" })).toBeUndefined();
    expect(await store.remove("missing")).toBe(false);
  });
});
