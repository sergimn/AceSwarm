import type { PathView } from "@aceswarm/shared/api-types";
import { streamIdOf } from "@aceswarm/shared/ace-id";
import { createLogger } from "@aceswarm/shared/logger";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { EngineError, type LookedUp } from "../src/acestream.ts";
import type { EngineHandle } from "../src/engines.ts";
import {
  DUPLICATE_SHOWN_MS,
  FIRST_RETRY_MS,
  InfohashLookup,
  LONGEST_RETRY_MS,
  LOOKUPS_AT_ONCE,
} from "../src/infohash-lookup.ts";
import { StreamStore } from "../src/stream-store.ts";

const CONTENT_ID = "c0".repeat(20);
const INFOHASH = "1f".repeat(20);
const FILE = "QWNlU3RyZWFtVHJhbnNwb3J0AAI=";
const ID = streamIdOf(CONTENT_ID);

function path(id: string, more: Partial<PathView> = {}): PathView {
  return {
    id,
    kind: id === "direct" ? "direct" : "wireguard",
    label: id,
    up: true,
    rttMs: 20,
    loss: 0,
    handshakeAgeSeconds: null,
    score: 1,
    lastProbeAt: null,
    error: null,
    startHealth: "ok",
    startHealthSince: null,
    startHealthReason: null,
    ...more,
  };
}

const refused = (): Promise<never> => Promise.reject(new EngineError("lookup: cannot get transport file"));
const silent = (): Promise<never> => Promise.reject(new Error("request timed out"));

/**
 * A lookup over a real store and fake engines, one per path. An engine finds what `contents` has
 * (by `content_id <value>` or `infohash <value>`) unless `answers` has another answer for its path.
 */
async function rig(paths = [path("direct")]) {
  const directory = await mkdtemp(join(tmpdir(), "aceswarm-lookup-"));
  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const store = new StreamStore(directory);
  await store.load();
  const clock = { now: Date.parse("2026-12-23T12:00:00.000Z") };
  const contents = new Map<string, LookedUp>([
    [`content_id ${CONTENT_ID}`, { infohash: INFOHASH, title: "Channel One HD", transportFile: FILE }],
  ]);
  const answers = new Map<string, () => Promise<LookedUp>>();
  const asked: string[] = [];
  /** The users each path's engine has now, and the paths engines were asked for, in order. */
  const users = new Set<string>();
  const engines: string[] = [];
  /** Whether each engine was said to be of use when its user left it, in order. */
  const ofUse: boolean[] = [];
  const running: string[] = [];
  const settled: { id: string; pendingId: string }[] = [];
  const settings = { favourite: null as string | null, paths };
  const lookup = new InfohashLookup({
    store,
    shared: {
      acquire: (id, user, role) => {
        expect(role).toBe("standby");
        engines.push(id);
        users.add(user);
        return Promise.resolve({ baseUrl: id } as EngineHandle);
      },
      releaseStandby: (_engine, user, played) => {
        users.delete(user);
        ofUse.push(played);
        return Promise.resolve();
      },
      view: () => running.map((id) => ({ path: id, engine: id, streams: 1, standbys: 0, retiring: false })),
    },
    ace: {
      lookUp: (baseUrl, by, value) => {
        asked.push(`${baseUrl} ${by} ${value}`);
        const answer = answers.get(baseUrl);
        const found = contents.get(`${by} ${value}`);
        return answer?.() ?? (found === undefined ? refused() : Promise.resolve(found));
      },
    },
    paths: () => settings.paths,
    favouritePath: () => settings.favourite,
    settled: (stream, pendingId) => {
      settled.push({ id: stream.id, pendingId });
    },
    logger: createLogger("test", "silent"),
    now: () => clock.now,
  });
  const run = async (): Promise<void> => {
    lookup.tick();
    await lookup.idle();
  };
  return { lookup, run, store, clock, contents, answers, asked, users, engines, ofUse, running, settled, settings };
}

const add = async (store: StreamStore, aceId = CONTENT_ID, name?: string): Promise<string> =>
  (await store.add({ aceId, isInfohash: false, name })).id;

test("gives a stream added by its content ID its infohash, with its broadcast's title and transport file", async () => {
  const { lookup, run, store, asked, users, settled } = await rig();
  await add(store);
  expect(lookup.view(ID)).toMatchObject({ failed: false, message: "looking up its infohash" });
  await run();
  // Both kinds are asked for at once: the value doesn't say which one it is.
  expect(asked).toEqual([`direct content_id ${CONTENT_ID}`, `direct infohash ${CONTENT_ID}`]);
  expect(store.listAll()).toMatchObject([
    {
      id: "1f1f1f1f1f",
      infohash: INFOHASH,
      name: "Channel One HD",
      transportFile: { data: FILE, keptAt: "2026-12-23T12:00:00.000Z" },
    },
  ]);
  expect(settled).toEqual([{ id: "1f1f1f1f1f", pendingId: ID }]);
  // The engine is let go, and nothing is left to look up.
  expect(users.size).toBe(0);
  await run();
  expect(asked).toHaveLength(2);
});

test("a value that is an infohash itself keeps its ID, and a name someone gave wins over the title", async () => {
  const { run, store, contents, settled } = await rig();
  contents.set(`infohash ${INFOHASH}`, { infohash: INFOHASH, title: "Channel One HD", transportFile: "not base64!" });
  await add(store, INFOHASH, "Mine");
  await run();
  expect(store.list()).toMatchObject([{ id: "1f1f1f1f1f", infohash: INFOHASH, name: "Mine", transportFile: null }]);
  expect(settled).toEqual([{ id: "1f1f1f1f1f", pendingId: "1f1f1f1f1f" }]);
});

describe("the paths", () => {
  test("goes to the next path when an engine doesn't find it, or doesn't answer, or can't be had", async () => {
    const { run, store, answers, engines, users } = await rig([path("direct"), path("wg:a"), path("wg:b")]);
    answers.set("direct", refused);
    answers.set("wg:a", silent);
    await add(store);
    await run();
    expect(engines).toEqual(["direct", "wg:a", "wg:b"]);
    expect(store.list()).toHaveLength(1);
    expect(users.size).toBe(0);
  });

  test("asks first where lookups work, then where an engine runs, then on the favourite, then the healthiest", async () => {
    const { run, store, answers, engines, running, settings } = await rig([
      path("failing", { startHealth: "failing" }),
      path("known-only", { startHealth: "known-only", score: 0.1 }),
      path("suspect", { startHealth: "suspect" }),
      path("slow", { score: 0.2 }),
      path("fast", { score: 0.9 }),
      path("favourite", { score: 0.1 }),
      path("running", { score: 0.1 }),
    ]);
    running.push("running", "failing");
    settings.favourite = "favourite";
    for (const { id } of settings.paths) {
      answers.set(id, refused);
    }
    await add(store);
    await run();
    expect(engines).toEqual(["running", "favourite", "fast", "slow", "suspect", "failing", "known-only"]);
  });

  test("waits while there is no path, and skips one that went meanwhile", async () => {
    const { lookup, run, store, answers, engines, settings } = await rig([]);
    await add(store);
    await run();
    expect(engines).toEqual([]);
    expect(lookup.view(ID)).toMatchObject({
      failed: false,
      message: "waiting for a network path to look up its infohash",
    });
    settings.paths = [path("direct"), path("wg:a")];
    answers.set("direct", () => {
      settings.paths = [];
      return refused();
    });
    await run();
    expect(engines).toEqual(["direct"]);
    // It was not asked for everywhere, so nothing says that there is no such broadcast.
    expect(lookup.view(ID)).toMatchObject({
      failed: true,
      message: "the lookup of its infohash does not answer; trying again",
    });
  });
});

test("tries again after a wait that doubles, up to the longest one, and at once when asked to", async () => {
  const { lookup, run, store, clock, contents, engines } = await rig();
  const found = contents.get(`content_id ${CONTENT_ID}`)!;
  contents.clear();
  await add(store);
  await run();
  expect(lookup.view(ID)).toEqual({
    failed: true,
    since: clock.now,
    message: "Acestream finds no broadcast with this ID; trying again",
  });
  const since = clock.now;
  let wait = FIRST_RETRY_MS;
  for (let tries = 2; tries <= 8; tries += 1) {
    clock.now += wait - 1;
    await run();
    expect(engines).toHaveLength(tries - 1);
    clock.now += 1;
    await run();
    expect(engines).toHaveLength(tries);
    wait = Math.min(wait * 2, LONGEST_RETRY_MS);
  }
  expect(wait).toBe(LONGEST_RETRY_MS);
  // It failed the same way all along.
  expect(lookup.view(ID).since).toBe(since);

  contents.set(`content_id ${CONTENT_ID}`, found);
  lookup.retry(ID);
  expect(lookup.view(ID)).toMatchObject({ failed: false, message: "looking up its infohash" });
  await lookup.idle();
  expect(store.list()).toHaveLength(1);
});

test("a path it was not looked up on is tried at once: a new one, one that is back, and all once there are any", async () => {
  const { run, store, clock, engines, settings } = await rig([path("direct")]);
  settings.favourite = "direct";
  await store.add({ aceId: "d0".repeat(20), isInfohash: false });
  await run();
  expect(engines).toEqual(["direct"]);
  clock.now += 1000;
  await run();
  expect(engines).toHaveLength(1);

  settings.paths = [path("direct"), path("wg:a")];
  await run();
  expect(engines).toEqual(["direct", "direct", "wg:a"]);
  // Only once for each: from here on its wait goes on.
  await run();
  expect(engines).toHaveLength(3);
  // Going away is no reason to try, coming back is.
  settings.paths = [path("direct")];
  await run();
  expect(engines).toHaveLength(3);
  settings.paths = [path("direct"), path("wg:a")];
  await run();
  expect(engines).toHaveLength(5);

  // Asleep, there is none.
  settings.paths = [];
  await run();
  expect(engines).toHaveLength(5);
  settings.paths = [path("direct")];
  await run();
  expect(engines).toHaveLength(6);
});

test("an engine that finds nothing isn't kept for that", async () => {
  const { run, store, clock, ofUse } = await rig();
  await store.add({ aceId: "d0".repeat(20), isInfohash: false });
  await run();
  clock.now += FIRST_RETRY_MS;
  await run();
  expect(ofUse).toEqual([false, false]);
  await add(store);
  await run();
  expect(ofUse).toEqual([false, false, true]);
});

test("a stream that is in the list already says so for a while, and then leaves the list", async () => {
  const { lookup, run, store, clock, engines, settled } = await rig();
  await store.add({ aceId: INFOHASH, isInfohash: true, name: "Sports" });
  await add(store);
  await run();
  expect(lookup.view(ID)).toMatchObject({
    failed: true,
    message: 'already in the list as "Sports"; this one goes in a moment',
  });
  lookup.retry(ID);
  clock.now += DUPLICATE_SHOWN_MS - 1;
  await run();
  expect(store.listAll()).toHaveLength(2);
  clock.now += 1;
  await run();
  expect(store.listAll()).toMatchObject([{ infohash: INFOHASH, name: "Sports" }]);
  expect(engines).toHaveLength(1);
  expect(settled).toEqual([]);
});

test("a duplicate leaves the list on time while the others keep the engines busy", async () => {
  const { lookup, run, store, answers, users, clock } = await rig();
  await store.add({ aceId: INFOHASH, isInfohash: true, name: "Sports" });
  await add(store);
  await run();
  const lost = Array.from({ length: LOOKUPS_AT_ONCE + 1 }, (_, index) => `d${String(index)}`.repeat(20));
  await store.addMany(lost.map((aceId) => ({ aceId, isInfohash: false })));
  const answered = Promise.withResolvers<undefined>();
  answers.set("direct", async () => answered.promise.then(refused));
  clock.now += DUPLICATE_SHOWN_MS;
  lookup.tick();
  await vi.waitFor(() => {
    expect(store.listAll().map(({ id }) => id)).not.toContain(ID);
  });
  expect(users.size).toBe(LOOKUPS_AT_ONCE);
  answered.resolve(undefined);
  await lookup.idle();
});

test("a duplicate takes the place of the stream it repeats when that one is removed meanwhile", async () => {
  const { run, store, clock, settled } = await rig();
  const first = await store.add({ aceId: INFOHASH, isInfohash: true, name: "Sports" });
  await add(store);
  await run();
  await store.remove(first.id);
  clock.now += DUPLICATE_SHOWN_MS;
  await run();
  expect(store.listAll()).toMatchObject([{ infohash: INFOHASH, name: "Channel One HD" }]);
  expect(settled).toEqual([{ id: "1f1f1f1f1f", pendingId: ID }]);
});

test("looks up a long list a few at a time, and all of it", async () => {
  const { lookup, store, contents, users, settled } = await rig();
  const ids = Array.from({ length: LOOKUPS_AT_ONCE * 2 + 1 }, (_, index) => index.toString(16).padStart(2, "0"));
  for (const id of ids) {
    contents.set(`content_id ${id.repeat(20)}`, {
      infohash: `f${id}`.padEnd(40, "0"),
      title: undefined,
      transportFile: null,
    });
  }
  await store.addMany(ids.map((id) => ({ aceId: id.repeat(20), isInfohash: false })));
  lookup.tick();
  lookup.tick();
  expect(users.size).toBe(LOOKUPS_AT_ONCE);
  await lookup.idle();
  expect(settled).toHaveLength(ids.length);
  expect(store.list()).toHaveLength(ids.length);
});

test("streams nobody can find, all due again as a path comes back, don't keep the ones behind them waiting", async () => {
  const { lookup, store, answers, asked, clock, settings } = await rig();
  const ids = Array.from({ length: LOOKUPS_AT_ONCE * 2 }, (_, index) => index.toString(16).padStart(2, "0").repeat(20));
  await store.addMany(ids.map((aceId) => ({ aceId, isInfohash: false })));
  const answered = Promise.withResolvers<undefined>();
  answers.set("direct", async () => answered.promise.then(refused));
  lookup.tick();
  await vi.waitFor(() => {
    expect(asked).toHaveLength(LOOKUPS_AT_ONCE * 2);
  });
  // The path goes and comes back while the first ones are looked up.
  clock.now += 1000;
  const { paths } = settings;
  settings.paths = [];
  lookup.tick();
  settings.paths = paths;
  answered.resolve(undefined);
  await lookup.idle();
  const order = (): string[] =>
    asked.filter((question) => question.includes("content_id")).map((question) => question.slice(-40));
  expect(order()).toEqual([...ids, ...ids.slice(0, LOOKUPS_AT_ONCE)]);

  // The one that someone asks for goes before all others.
  asked.length = 0;
  settings.paths = [];
  lookup.tick();
  settings.paths = paths;
  lookup.retry(streamIdOf(ids.at(-1) ?? ""));
  await lookup.idle();
  expect(order()).toEqual([ids.at(-1), ...ids.slice(0, -1)]);
});

test("a stream removed while it is looked up is gone, and one that can't be saved is tried again", async () => {
  const { lookup, run, store, clock, settled } = await rig();
  await add(store);
  lookup.tick();
  await store.remove(ID);
  await lookup.idle();
  expect(settled).toEqual([]);
  expect(store.listAll()).toEqual([]);

  await add(store);
  vi.spyOn(store, "settle").mockRejectedValueOnce(new Error("disk full"));
  await run();
  expect(lookup.view(ID)).toMatchObject({ failed: true, message: "its infohash could not be saved; trying again" });
  clock.now += FIRST_RETRY_MS;
  await run();
  expect(settled).toHaveLength(1);
});
