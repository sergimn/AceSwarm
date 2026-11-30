import { createLogger } from "@aceswarm/shared/logger";
import { expect, test } from "vitest";
import { EngineError } from "../src/acestream.ts";
import type { KeptTransportFile, StreamPatch } from "../src/stream-store.ts";
import { TRANSPORT_FILE_RETRY_MS, TransportFileKeeper } from "../src/transport-file.ts";

const ONE = "1".repeat(40);
const TWO = "2".repeat(40);
const FILE = "QWNlU3RyZWFtVHJhbnNwb3J0AAI=";
const engineA = { containerId: "a", baseUrl: "http://172.31.250.10:6878" };
const engineB = { containerId: "b", baseUrl: "http://172.31.250.11:6878" };

function keeper(answers: Record<string, string | Error> = {}) {
  const clock = { now: Date.parse("2026-11-30T12:00:00.000Z") };
  const asked: { baseUrl: string; infohash: string }[] = [];
  const saved: StreamPatch[] = [];
  const kept: KeptTransportFile[] = [];
  const store = { gone: false };
  const keeper = new TransportFileKeeper("s1", {
    ace: {
      transportFile: (baseUrl, infohash) => {
        asked.push({ baseUrl, infohash });
        const answer = answers[`${baseUrl} ${infohash}`] ?? FILE;
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
    },
    store: {
      update: (id, patch) => {
        saved.push(patch);
        return Promise.resolve(store.gone ? undefined : ({ id } as never));
      },
    },
    logger: createLogger("test", "silent"),
    kept: (file) => {
      kept.push(file);
    },
    now: () => clock.now,
  });
  return { keeper, asked, saved, kept, clock, store };
}

test("keeps the file of what the stream plays, from the engine it plays from, without waiting for it", async () => {
  const { keeper: k, asked, saved, kept } = keeper();
  k.saw(engineA, ONE, null);
  expect(saved).toEqual([]);
  await k.settled();
  expect(asked).toEqual([{ baseUrl: engineA.baseUrl, infohash: ONE }]);
  const file = { infohash: ONE, data: FILE, keptAt: "2026-11-30T12:00:00.000Z" };
  expect(saved).toEqual([{ transportFile: file }]);
  expect(kept).toEqual([file]);
});

test("asks nothing while the stats tell no infohash, or the stream has the file of it", async () => {
  const { keeper: k, asked } = keeper();
  k.saw(engineA, undefined, null);
  k.saw(engineA, ONE, { infohash: ONE, data: FILE, keptAt: "2026-11-30T11:00:00.000Z" });
  await k.settled();
  expect(asked).toEqual([]);
});

test("replaces the file when the stream plays another infohash", async () => {
  const { keeper: k, asked, saved } = keeper();
  k.saw(engineA, TWO, { infohash: ONE, data: FILE, keptAt: "2026-11-30T11:00:00.000Z" });
  await k.settled();
  expect(asked).toEqual([{ baseUrl: engineA.baseUrl, infohash: TWO }]);
  expect(saved).toMatchObject([{ transportFile: { infohash: TWO } }]);
});

test("an engine that gave no file keeps the one the stream has, and is asked again only after a while", async () => {
  const refused = new EngineError("transport file: cannot get transport file");
  const { keeper: k, asked, saved, clock } = keeper({ [`${engineA.baseUrl} ${ONE}`]: refused });
  k.saw(engineA, ONE, null);
  await k.settled();
  // Every poll sees the same: the engine isn't asked again at once.
  k.saw(engineA, ONE, null);
  clock.now += TRANSPORT_FILE_RETRY_MS - 1;
  k.saw(engineA, ONE, null);
  await k.settled();
  expect(asked).toHaveLength(1);
  expect(saved).toEqual([]);

  // Another engine (the stream moved) is asked at once.
  k.saw(engineB, ONE, null);
  await k.settled();
  expect(asked).toHaveLength(2);
  expect(saved).toHaveLength(1);

  clock.now += 1;
  k.saw(engineA, ONE, null);
  await k.settled();
  expect(asked).toHaveLength(3);
});

test("keeps no file that isn't base64, or that is too long", async () => {
  const { keeper: k, saved } = keeper({
    [`${engineA.baseUrl} ${ONE}`]: "not base64!",
    [`${engineA.baseUrl} ${TWO}`]: "A".repeat(64 * 1024 + 4),
  });
  k.saw(engineA, ONE, null);
  k.saw(engineA, TWO, null);
  await k.settled();
  expect(saved).toEqual([]);
});

test("a stream removed meanwhile keeps nothing", async () => {
  const { keeper: k, saved, kept, store } = keeper();
  store.gone = true;
  k.saw(engineA, ONE, null);
  await k.settled();
  expect(saved).toHaveLength(1);
  expect(kept).toEqual([]);
});

test("a store that fails to save ends the ask without an error", async () => {
  const failing = new TransportFileKeeper("s1", {
    ace: { transportFile: () => Promise.resolve(FILE) },
    store: { update: () => Promise.reject(new Error("disk full")) },
    logger: createLogger("test", "silent"),
    kept: () => undefined,
  });
  failing.saw(engineA, ONE, null);
  failing.saw(engineB, ONE, null);
  await expect(failing.settled()).resolves.toBeUndefined();
});
