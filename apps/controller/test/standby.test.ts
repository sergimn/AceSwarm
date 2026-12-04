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
  /** The command URLs of the sessions that were stopped. */
  const stopped: string[] = [];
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
  const metrics = new ControllerMetrics(new Registry(), () => ({ streams: [], paths: [] }));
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
    ace: {
      stopSession: (commandUrl: string) => {
        stopped.push(commandUrl);
        return Promise.resolve();
      },
    } as unknown as AcestreamClient,
    transcoder,
    netgw: { assign: () => Promise.resolve(), unassign: () => Promise.resolve() } as unknown as NetgwClient,
    metrics,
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
  return { standbys, context, check, paths, removed, stopped, metrics, created: () => created, clock };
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

/** The session a standby on a path of the fake shared engines opens: that engine's. */
const sessionOn = (path: string): string => `http://shared-${path}:6878/cmd`;

/** How the moves that opened no second session next to the standby's avoided it. */
async function avoided(fake: { metrics: ControllerMetrics }): Promise<Record<string, number>> {
  const { values } = await fake.metrics.secondSessionsAvoided.get();
  return Object.fromEntries(values.map(({ labels, value }) => [(labels as { how?: string }).how ?? "", value]));
}

test("a move to the shared engine takes the session its standby still opens, and one a failover failed to", async () => {
  const fake = standbysOf({});
  const later = opensLater();
  await fake.standbys.maintain(fake.context(["wg:a"], { sharing: true, openSession: later.openSession }));
  await flush();
  // The session is still opening: no standby is ready, and the move waits for it.
  expect(fake.standbys.takeOn("wg:a")).toBeUndefined();
  const claiming = fake.standbys.claim("wg:a");
  later.open();
  const taken = await claiming;
  expect(taken).toMatchObject({ path: "wg:a", session: { commandUrl: sessionOn("wg:a") } });
  expect(fake.stopped).toEqual([]);
  expect(await avoided(fake)).toEqual({ took: 1 });

  // A failover to it failed: no failover takes it for a while, but a move to its path does.
  fake.standbys.restore(taken!);
  expect(fake.standbys.takeOn("wg:a")).toBeUndefined();
  expect(fake.standbys.takeHot(any, 0)).toBeUndefined();
  expect(await fake.standbys.claim("wg:a")).toMatchObject({ path: "wg:a", session: { commandUrl: sessionOn("wg:a") } });
  expect(await avoided(fake)).toEqual({ took: 2 });
  expect(fake.stopped).toEqual([]);
});

test("a move to the shared engine of a path with no standby takes none, and counts nothing", async () => {
  const fake = standbysOf({});
  await fake.check(fake.context(["wg:a"], { sharing: true }), 2);
  expect(await fake.standbys.claim("wg:b")).toBeUndefined();
  // One that is ready is taken at once, as before: the move opened no second session in any case.
  expect(await fake.standbys.claim("wg:a")).toMatchObject({ path: "wg:a" });
  expect(await avoided(fake)).toEqual({});
});

test("a move to the shared engine removes the standby there, with its session stopped, before the stream opens its own", async () => {
  const fake = standbysOf({});
  await fake.check(fake.context(["wg:a", "wg:b"], { sharing: true }), 2);
  expect(fake.paths()).toEqual(["wg:a", "wg:b"]);
  await fake.standbys.vacate("wg:a");
  // The stop is done when it returns, so that one that came after could not end the stream's session.
  expect(fake.stopped).toEqual([sessionOn("wg:a")]);
  expect(fake.paths()).toEqual(["wg:b"]);
  expect(await avoided(fake)).toEqual({ removed: 1 });
  await fake.standbys.vacate("wg:a");
  expect(await avoided(fake)).toEqual({ removed: 1 });
});

test("a move to the shared engine waits for a standby that went while its session opened, and for its stop", async () => {
  const fake = standbysOf({});
  const later = opensLater();
  await fake.standbys.maintain(fake.context(["wg:a"], { sharing: true, openSession: later.openSession }));
  await flush();
  fake.standbys.dropAll("hot standby is off");
  let vacated = false;
  const vacating = fake.standbys.vacate("wg:a").then(() => {
    vacated = true;
  });
  await flush();
  expect(vacated).toBe(false);
  expect(fake.stopped).toEqual([]);
  later.open();
  await vacating;
  expect(fake.stopped).toEqual([sessionOn("wg:a")]);
  expect(await avoided(fake)).toEqual({ removed: 1 });
});

test("a standby that goes because the stream plays on its path leaves its session to the engine, any other stops it", async () => {
  const fake = standbysOf({});
  await fake.check(fake.context(["wg:a", "wg:b"], { sharing: true }), 2);
  expect(fake.paths()).toEqual(["wg:a", "wg:b"]);
  // The stream plays on wg:a: its own session is on the engine of the standby there, which a stop of
  // the standby's would end too. The standby on the other path goes for another reason, and stops.
  await fake.check(fake.context(["wg:b"], { sharing: true, current: "wg:a", down: ["wg:b"] }));
  fake.clock.now += DEFAULT_STANDBY_SETTINGS.downGraceMs + 1000;
  await fake.check(fake.context(["wg:b"], { sharing: true, current: "wg:a", down: ["wg:b"] }));
  expect(fake.paths()).toEqual([]);
  expect(fake.stopped).toEqual([sessionOn("wg:b")]);
});

test("hot standby turned off while the stream plays on a standby's path leaves that session to the engine", async () => {
  const fake = standbysOf({});
  await fake.check(fake.context(["wg:a", "wg:b"], { sharing: true }), 2);
  expect(fake.paths()).toEqual(["wg:a", "wg:b"]);
  await fake.check(fake.context(["wg:a", "wg:b"], { sharing: true, enabled: false, current: "wg:a" }));
  expect(fake.paths()).toEqual([]);
  expect(fake.stopped).toEqual([sessionOn("wg:b")]);
});

test("a standby that went while its session opened leaves it to the engine once the stream plays on its path", async () => {
  const fake = standbysOf({});
  const later = opensLater();
  await fake.standbys.maintain(fake.context(["wg:a"], { sharing: true, openSession: later.openSession }));
  await flush();
  fake.standbys.dropAll("hot standby is off");
  // The stream got to the path before the standby's session opened: its stop would end the stream's.
  await fake.standbys.maintain(fake.context(["wg:a"], { sharing: true, enabled: false, current: "wg:a" }));
  later.open();
  await fake.standbys.settle();
  expect(fake.paths()).toEqual([]);
  expect(fake.stopped).toEqual([]);
});

test("a move to the shared engine takes none when its standby fails to open its session, and counts nothing", async () => {
  const fake = standbysOf({});
  const failing = Promise.withResolvers<EngineSession>();
  await fake.standbys.maintain(fake.context(["wg:a"], { sharing: true, openSession: () => failing.promise }));
  await flush();
  const claiming = fake.standbys.claim("wg:a");
  failing.reject(new Error("no session"));
  expect(await claiming).toBeUndefined();
  expect(await avoided(fake)).toEqual({});
  await fake.standbys.settle();
});
