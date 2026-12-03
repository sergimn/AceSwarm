import { Registry } from "@prometheus-io/client";
import type { StandbySource } from "@aceswarm/shared/api-types";
import { createLogger } from "@aceswarm/shared/logger";
import { expect, test } from "vitest";
import type { NetgwClient, TranscoderClient } from "../src/clients.ts";
import type { AcestreamClient, EngineSession } from "../src/acestream.ts";
import type { EngineHandle, EngineManager, OnEngineAddress } from "../src/engines.ts";
import { ControllerMetrics } from "../src/metrics.ts";
import type { SharedEngines } from "../src/shared-engines.ts";
import { DEFAULT_STANDBY_SETTINGS, StreamStandbys, type StandbyContext, type StandbySettings } from "../src/standby.ts";

/**
 * A stream's standbys over fakes: engines that start at once, and a transcoder whose readers get
 * data from every standby session. `check` runs one check and lets its background work finish.
 */
function standbysOf(settings: Partial<StandbySettings>) {
  const clock = { now: 1000 };
  const removed: string[] = [];
  let created = 0;
  const engines = {
    create: async (streamId: string, generation: number, onAddress?: OnEngineAddress) => {
      created += 1;
      const ip = `172.31.250.${String(10 + generation)}`;
      const name = `aceswarm-engine-${streamId}-${String(generation)}`;
      const handle: EngineHandle = {
        containerId: `c${String(generation)}`,
        name,
        streamId,
        generation,
        ip,
        baseUrl: `http://${ip}:6878`,
        sharedPath: null,
      };
      await onAddress?.(handle);
      return handle;
    },
    remove: (handle: Pick<EngineHandle, "containerId">) => {
      removed.push(handle.containerId);
      return Promise.resolve();
    },
    ownName: (streamId: string, generation: number) => `aceswarm-engine-${streamId}-${String(generation)}`,
  } as unknown as EngineManager;
  const transcoder = {
    setStandbys: (_id: string, sources: StandbySource[]) =>
      Promise.resolve(
        sources.map(({ source }) => ({
          source,
          state: "receiving",
          bytes: 0,
          lastDataAt: new Date(clock.now).toISOString(),
          error: null,
          liveEdge: null,
        })),
      ),
  } as unknown as TranscoderClient;
  let generation = 1;
  /** One engine per path, whose standby sessions it lets go of. */
  const shared = {
    acquire: (path: string) =>
      Promise.resolve({
        containerId: `shared-${path}`,
        name: `aceswarm-shared-${path}`,
        streamId: "",
        generation: 0,
        ip: "172.31.251.10",
        baseUrl: `http://shared-${path}:6878`,
        sharedPath: path,
      }),
    releaseStandby: () => Promise.resolve(),
    isCurrent: () => true,
  } as unknown as SharedEngines;
  const standbys = new StreamStandbys({
    streamId: "s1",
    engines,
    ace: { stopSession: () => Promise.resolve() } as unknown as AcestreamClient,
    transcoder,
    netgw: { assign: () => Promise.resolve(), unassign: () => Promise.resolve() } as unknown as NetgwClient,
    metrics: new ControllerMetrics(new Registry(), () => ({ streams: [], paths: [] })),
    logger: createLogger("test", "silent"),
    settings: { ...DEFAULT_STANDBY_SETTINGS, ...settings },
    shared,
    nextGeneration: () => (generation += 1),
    now: () => clock.now,
  });
  /** What a stream that plays on the direct path knows, with every path up unless `down` names it. */
  const context = (candidates: string[], more: Partial<StandbyContext> & { down?: string[] } = {}): StandbyContext => ({
    enabled: true,
    sharing: false,
    known: true,
    current: "direct",
    candidates: candidates.filter((path) => more.down?.includes(path) !== true),
    usable: () => true,
    up: (path) => more.down?.includes(path) !== true,
    active: true,
    sparePath: undefined,
    transcoderSources: [],
    openSession: ({ baseUrl }) =>
      Promise.resolve({ playbackUrl: `${baseUrl}/play`, statUrl: `${baseUrl}/stat`, commandUrl: `${baseUrl}/cmd` }),
    ...more,
  });
  const check = async (with_: StandbyContext, times = 1): Promise<void> => {
    for (let time = 0; time < times; time += 1) {
      clock.now += 2000;
      await standbys.maintain(with_);
      await standbys.settle();
    }
  };
  const paths = (): string[] => standbys.view().map(({ path }) => path);
  return { standbys, context, check, paths, removed, created: () => created, clock };
}

test("a kept engine on the favourite path leaves the other path its only standby", async () => {
  const { context, check, paths, removed, created } = standbysOf({ maxPaths: 1 });
  // The stream kept the engine of a failed move to the favourite path: that path gets no standby.
  const kept = context(["wg:fav", "wg:other"], { favourite: "wg:fav", sparePath: "wg:fav" });
  await check(kept, 5);
  expect(paths()).toEqual(["wg:other"]);
  expect(removed).toEqual([]);
  expect(created()).toBe(1);

  // Once the kept engine is gone, the favourite path gets the standby, and the other one goes for it.
  await check(context(["wg:fav", "wg:other"], { favourite: "wg:fav" }), 2);
  expect(paths()).toEqual(["wg:fav"]);
  expect(removed).toEqual(["c2"]);
  expect(created()).toBe(2);
});

test("a standby whose path is down goes first for the favourite path's", async () => {
  const { context, check, paths, removed } = standbysOf({ maxPaths: 2 });
  await check(context(["wg:a", "wg:b"]), 2);
  expect(paths()).toEqual(["wg:a", "wg:b"]);

  // The better path of the two goes down: its standby stays a while, in case the path comes back.
  await check(context(["wg:a", "wg:b"], { down: ["wg:a"] }));
  expect(paths()).toEqual(["wg:a", "wg:b"]);
  expect(removed).toEqual([]);

  // A favourite path that is new to the stream gets its standby in that one's place.
  await check(context(["wg:fav", "wg:a", "wg:b"], { down: ["wg:a"], favourite: "wg:fav" }));
  expect(paths()).toEqual(["wg:b", "wg:fav"]);
  expect(removed).toEqual(["c2"]);
});

test("the standby on the worst path goes for the favourite path's when every path is up", async () => {
  const { context, check, paths, removed } = standbysOf({ maxPaths: 2 });
  await check(context(["wg:a", "wg:b"]), 2);
  await check(context(["wg:fav", "wg:a", "wg:b"], { favourite: "wg:fav" }));
  expect(paths()).toEqual(["wg:a", "wg:fav"]);
  expect(removed).toEqual(["c3"]);
});

test("a path given up while it could not start streams gets a new standby once it can", async () => {
  const { context, check, created } = standbysOf({ policy: { baseDelayMs: 1, maxDelayMs: 1 } });
  const health: { wg: "ok" | "suspect" | "failing" } = { wg: "suspect" };
  const blocked = context(["wg:a"], {
    openSession: () => Promise.reject(new Error("start session: failed to load content")),
    startHealth: () => health.wg,
  });
  await check(blocked, 40);
  // Its standbys could not load the content there, round after round: the path is given up.
  const tried = created();
  expect(tried).toBeGreaterThan(1);
  await check(blocked, 10);
  expect(created()).toBe(tried);

  // It can't start streams, then a canary finds it can again: the next check tries it again.
  health.wg = "failing";
  await check(blocked, 2);
  expect(created()).toBe(tried);
  health.wg = "ok";
  await check(context(["wg:a"], { startHealth: () => health.wg }), 2);
  expect(created()).toBe(tried + 1);
});

test("a path given up while it started only streams with a kept transport file gets a new standby once it starts any", async () => {
  const { context, check, created } = standbysOf({ policy: { baseDelayMs: 1, maxDelayMs: 1 } });
  const health: { wg: "ok" | "known-only" } = { wg: "ok" };
  const blocked = context(["wg:a"], {
    openSession: () => Promise.reject(new Error("start session: failed to load content")),
    startHealth: () => health.wg,
  });
  await check(blocked, 40);
  const tried = created();
  health.wg = "known-only";
  await check(blocked, 2);
  expect(created()).toBe(tried);
  health.wg = "ok";
  await check(context(["wg:a"], { startHealth: () => health.wg }), 2);
  expect(created()).toBe(tried + 1);
});

test("a path given up gets one more round once it can start streams again, however often its state changes", async () => {
  const { context, check, created } = standbysOf({ policy: { baseDelayMs: 1, maxDelayMs: 1 } });
  const health: { wg: "ok" | "suspect" | "failing" } = { wg: "ok" };
  // This stream's content doesn't load there, whatever the path's state.
  const blocked = context(["wg:a"], {
    openSession: () => Promise.reject(new Error("start session: failed to load content")),
    startHealth: () => health.wg,
  });
  await check(blocked, 40);
  const tried = created();
  // Three rounds of three tries, each on a new engine.
  expect(tried).toBe(9);
  // Its failures make the path suspect, and another stream's session makes it ok: no new round.
  for (let cycle = 0; cycle < 3; cycle += 1) {
    health.wg = "suspect";
    await check(blocked, 5);
    health.wg = "ok";
    await check(blocked, 5);
  }
  expect(created()).toBe(tried);
  // It could not start streams, and can again: one more round, which fails as well. Not again,
  // as its standbys' own failures can make it fail.
  for (let cycle = 0; cycle < 3; cycle += 1) {
    health.wg = "failing";
    await check(blocked, 5);
    health.wg = "ok";
    await check(blocked, 40);
    expect(created()).toBe(tried + 3);
  }
});

test("a path given up while it started streams stays given up", async () => {
  const { context, check, created } = standbysOf({ policy: { baseDelayMs: 1, maxDelayMs: 1 } });
  const blocked = context(["wg:a"], {
    openSession: () => Promise.reject(new Error("start session: empty response")),
    startHealth: () => "ok",
  });
  await check(blocked, 40);
  const tried = created();
  await check(context(["wg:a"], { startHealth: () => "ok" }), 5);
  expect(created()).toBe(tried);
});

const openSession = (): Promise<never> => Promise.reject(new Error("start session: failed to load content"));

test("a favourite path left out while it can't start streams is no new favourite when it is back", async () => {
  const { context, check, created } = standbysOf({ policy: { baseDelayMs: 1, maxDelayMs: 1 } });
  const health: { fav: "ok" | "failing" } = { fav: "failing" };
  const at = (favourite: string | undefined): StandbyContext =>
    context(["wg:fav"], { openSession, startHealth: () => health.fav, ...(favourite !== undefined && { favourite }) });
  await check(at("wg:fav"), 40);
  const tried = created();
  // Left out of the favourite while the canary checks it, and back while it doesn't, still failing.
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await check(at(undefined), 2);
    await check(at("wg:fav"), 5);
  }
  expect(created()).toBe(tried);
  // Back once it can start streams: one more round, as for any path, and no fresh three.
  for (let cycle = 0; cycle < 2; cycle += 1) {
    health.fav = "failing";
    await check(at(undefined), 2);
    health.fav = "ok";
    await check(at("wg:fav"), 40);
    expect(created()).toBe(tried + 3);
  }
});

/** Opens sessions once `open` is called. */
function opensLater() {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const openSession = async ({ baseUrl }: { baseUrl: string }): Promise<EngineSession> => {
    await promise;
    return { playbackUrl: `${baseUrl}/play`, statUrl: `${baseUrl}/stat`, commandUrl: `${baseUrl}/cmd` };
  };
  return {
    openSession,
    open: () => {
      resolve(undefined);
    },
  };
}

/** Lets what is pending run. */
async function flush(): Promise<void> {
  for (let round = 0; round < 10; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("a stream that starts sharing engines waits until its standby engines are gone, not for its shared sessions", async () => {
  const { standbys, context, check, removed } = standbysOf({});
  await check(context(["wg:a"]));
  expect(standbys.view()).toMatchObject([{ path: "wg:a", engine: { name: "aceswarm-engine-s1-2" } }]);

  // Sharing is on: the standby of its own goes, and a session on the shared engine starts, which
  // takes long to open (a path whose lookup fails, say).
  const later = opensLater();
  await standbys.maintain(context(["wg:a", "wg:b"], { sharing: true, openSession: later.openSession }));
  let dropped = false;
  const dropping = standbys.dropOwn("streams share engines now").then(() => {
    dropped = true;
  });
  await flush();
  expect(dropped).toBe(true);
  expect(removed).toEqual(["c2"]);
  later.open();
  await dropping;
  await standbys.settle();
});

test("a stream that starts sharing engines waits for a standby engine whose session opens", async () => {
  const { standbys, context, removed } = standbysOf({});
  const later = opensLater();
  await standbys.maintain(context(["wg:a"], { openSession: later.openSession }));
  // Its engine started, and its session opens.
  await flush();
  let dropped = false;
  const dropping = standbys.dropOwn("streams share engines now").then(() => {
    dropped = true;
  });
  await flush();
  // It goes once its start is done.
  expect(dropped).toBe(false);
  expect(removed).toEqual([]);
  later.open();
  await dropping;
  expect(removed).toEqual(["c2"]);
});

test("a check starts no standby on the path of one taken for a move, nor goes on once the stream moved", async () => {
  const fake = standbysOf({});
  const onA = fake.context(["wg:a"]);
  await fake.check(onA, 2);
  const taken = fake.standbys.takeHot(() => true, 0);
  expect(taken?.path).toBe("wg:a");
  // The move to it runs: its path has its standby still.
  await fake.check(onA);
  expect(fake.paths()).toEqual([]);
  expect(fake.created()).toBe(1);
  fake.standbys.restore(taken!);
  expect(fake.paths()).toEqual(["wg:a"]);

  const other = standbysOf({});
  await other.check(onA, 2);
  const moving = other.standbys.takeHot(() => true, 0)!;
  // A check for the path the stream plays on runs while the stream moves to the standby: once it
  // moved, the check's paths are stale, and it starts nothing.
  const checking = other.standbys.maintain(other.context(["wg:a", "wg:b"]));
  other.standbys.promoted(moving);
  await checking;
  await other.standbys.settle();
  expect(other.paths()).toEqual([]);
  expect(other.created()).toBe(1);
});

test("no standby counts as hot once the transcoder stopped every reader, until a check has them read again", async () => {
  const fake = standbysOf({});
  const on = fake.context(["wg:a", "wg:b"]);
  await fake.check(on, 4);
  expect(fake.standbys.view().map(({ path, state }) => `${path} ${state}`)).toEqual(["wg:a hot", "wg:b hot"]);
  const taken = fake.standbys.takeHot((path) => path === "wg:a", 0)!;
  fake.standbys.restore(taken, true);
  expect(fake.standbys.hasHot(() => true, 0)).toBe(false);
  await fake.check(on);
  expect(fake.standbys.hasHot((path) => path === "wg:b", 0)).toBe(true);
});

/** Every path. */
const any = (): boolean => true;

test("for a start, a hot standby on a lower path counts only once it is stable, while the better path's still opens", async () => {
  const fake = standbysOf({});
  // The standby on the better path opens its session later; the one on the lower path at once.
  const later = opensLater();
  await fake.standbys.maintain(fake.context(["wg:a", "wg:b"], { openSession: later.openSession }));
  await flush();
  const both = fake.context(["wg:a", "wg:b"]);
  /** Checks every two seconds for `seconds` (the standby on wg:a still opens, so nothing settles). */
  const checkFor = async (seconds: number): Promise<void> => {
    for (let second = 0; second < seconds; second += 2) {
      fake.clock.now += 2000;
      await fake.standbys.maintain(both);
      await flush();
    }
  };
  await checkFor(4);
  expect(fake.standbys.view().map(({ path, state }) => `${path} ${state}`)).toEqual(["wg:a starting", "wg:b hot"]);
  // A failover takes it at once; a start waits for the better path, the stream stays where it starts.
  expect(fake.standbys.hasHot(any, 0)).toBe(true);
  expect(fake.standbys.hasHot(any, 0, true)).toBe(false);
  // Without the better path, it is the best one.
  expect(fake.standbys.hasHot((path) => path === "wg:b", 0, true)).toBe(true);

  // Hot at every check for `favouriteAfterMs` since the last one, which found it hot first: stable.
  await checkFor(DEFAULT_STANDBY_SETTINGS.favouriteAfterMs / 1000 - 2);
  expect(fake.standbys.hasHot(any, 0, true)).toBe(false);
  await checkFor(2);
  expect(fake.standbys.hasHot(any, 0, true)).toBe(true);

  // The better path's standby wins once it is hot, also over a stable one.
  later.open();
  await checkFor(4);
  expect(fake.standbys.view().map(({ path, state }) => `${path} ${state}`)).toEqual(["wg:a hot", "wg:b hot"]);
  expect(fake.standbys.takeHot(any, 0, true)).toMatchObject({ path: "wg:a", lower: false });
  await fake.standbys.settle();
});
