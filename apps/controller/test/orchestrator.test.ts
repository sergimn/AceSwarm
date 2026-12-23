import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "@prometheus-io/client";
import type { ActivityMode, PathAssignment, PathStatus, PipelineStatus } from "@aceswarm/shared/api-types";
import { createLogger } from "@aceswarm/shared/logger";
import { expect, onTestFinished, test, vi } from "vitest";
import { EngineError, type AcestreamClient, type AskedBy, type EngineSession } from "../src/acestream.ts";
import type { NetgwClient, TranscoderClient } from "../src/clients.ts";
import type { EngineHandle, EngineManager, OnEngineAddress } from "../src/engines.ts";
import { HyperactiveNotAllowedError } from "../src/activity-modes.ts";
import { ControllerMetrics } from "../src/metrics.ts";
import { NetworkPolicyStore } from "../src/network-policy-store.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import type { OrchestratorDeps } from "../src/orchestrator-deps.ts";
import { SettingsStore } from "../src/settings-store.ts";
import { SharedEngines } from "../src/shared-engines.ts";
import { StreamStore } from "../src/stream-store.ts";
import { Viewers } from "../src/viewers.ts";
import { WireguardStore } from "../src/wireguard-store.ts";

const INFOHASH = "6d325cda6ed591647ef5e91edd043147bce8be30";
const LOAD_FAILED = "start session: failed to load content";

/**
 * How long a test of this file may take, and how long it waits for what the orchestrator does
 * (its stores write real files, and every step is a few file system calls). On a slow CI runner a
 * stream took more than the 1 second vitest gives a wait to start playing, though the orchestrator
 * did nothing wrong, and a test that waits for longer needs more than the 5 seconds it gets. A
 * wait ends sooner than its test does, so that its failure says what it waited for, not only that
 * the test ran out of time. A wait that is met returns at once, so a passing test is no slower.
 */
const SLOW_RUNNER_MS = 20_000;
vi.setConfig({ testTimeout: SLOW_RUNNER_MS });

/** Waits until `check` stops throwing, for half as long as a test may take. */
const eventually = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: SLOW_RUNNER_MS / 2 });

const direct: PathStatus = {
  id: "direct",
  kind: "direct",
  label: "Direct",
  up: true,
  rttMs: 20,
  loss: 0,
  handshakeAgeSeconds: null,
  score: 0.9,
  lastProbeAt: null,
  error: null,
};

const engine: EngineHandle = {
  containerId: "c1",
  name: "aceswarm-engine-s1-1",
  streamId: "s1",
  generation: 1,
  ip: "172.31.250.130",
  baseUrl: "http://172.31.250.130:6878",
  sharedPath: null,
};

/** What a test can change in the fakes of `harness`. */
interface HarnessOptions {
  /** Whether the transcoder's pipelines have video from the moment they start (they do by default). */
  video?: boolean;
  /** The gateway's paths (the direct path alone by default). */
  paths?: PathStatus[];
  /** Each engine gets an address of its own, by its generation (they all share one by default). */
  ownAddresses?: boolean;
  /** Answers a request for a session instead of the engine, when it returns one. */
  session?: (baseUrl: string) => Promise<EngineSession> | undefined;
  /** The infohash of each content ID the engines find; they find no other content. */
  contentIds?: Map<string, string>;
}

/**
 * Orchestrators with real stores in one temporary data directory and fakes for everything they
 * talk to: engines that start at once, and a transcoder whose pipelines have video from the moment
 * they start (or never, without `video`). `start()` gives a new one, as a controller restart does.
 * `syncs` has every list of engine paths sent to the gateway.
 */
async function harness(options: HarnessOptions = {}) {
  const { video = true } = options;
  // Every store write flushes its file to the disk, which takes as long as the disk does: seconds
  // on a slow one, and these tests make a dozen writes and wait for them. They don't test the flush
  // (json-file.test.ts does), so it is skipped here.
  const probe = await open(import.meta.filename, "r");
  const handles = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
  await probe.close();
  const skipFlush = vi.spyOn(handles, "sync").mockImplementation(() => Promise.resolve());
  onTestFinished(() => {
    skipFlush.mockRestore();
  });
  /** What the fakes were asked to do, in order. */
  const events: string[] = [];
  // Why the engines of a stream were removed, one for each "remove engines" event.
  const removalReasons: string[] = [];
  /** The single engines removed (shared ones, for one), as "<name> <reason>". */
  const removedEngines: string[] = [];
  /** Promises the fakes wait for before they answer, set by a test to hold something up. */
  const holds: { teardown?: Promise<void>; stats?: Promise<void> | undefined } = {};
  /** The streams to keep, as `removeOrphans` was asked on each start. */
  const orphanChecks: string[][] = [];
  const dataDir = await mkdtemp(join(tmpdir(), "aceswarm-orchestrator-"));
  const started: Orchestrator[] = [];
  // The orchestrators stop before their directory goes: stopping saves to it.
  onTestFinished(async () => {
    for (const orchestrator of started) {
      await orchestrator.stop();
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  const pipelines = new Map<string, PipelineStatus>();
  /** The last frame time the transcoder reported for each stream. */
  const reported = new Map<string, string>();
  const transcoder = {
    start: (id: string, input: { source: string }) => {
      events.push(`start pipeline ${id}`);
      const pipeline: PipelineStatus = {
        id,
        state: "running",
        source: input.source,
        startedAt: new Date().toISOString(),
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
      pipelines.set(id, pipeline);
      return Promise.resolve(pipeline);
    },
    status: (id: string) => {
      const pipeline = pipelines.get(id);
      if (pipeline === undefined || !video) {
        return Promise.resolve(pipeline);
      }
      const lastFrameAt = new Date().toISOString();
      reported.set(id, lastFrameAt);
      return Promise.resolve({ ...pipeline, lastFrameAt });
    },
    stop: async (id: string) => {
      events.push(`stop pipeline ${id}`);
      await holds.teardown;
      pipelines.delete(id);
    },
    setStandbys: () => Promise.resolve(undefined),
  } as unknown as TranscoderClient;
  const addressed = (generation: number, more: Partial<EngineHandle> = {}): EngineHandle => {
    if (options.ownAddresses !== true) {
      return { ...engine, ...more, generation };
    }
    const ip = `172.31.250.${String(10 + generation)}`;
    return { ...engine, ...more, generation, ip, baseUrl: `http://${ip}:6878` };
  };
  const engines = {
    ensureImage: () => Promise.resolve(),
    removeOrphans: (keep: ReadonlySet<string>) => {
      orphanChecks.push([...keep]);
      return Promise.resolve(0);
    },
    find: () => Promise.resolve([]),
    removeAllFor: (streamId: string, reason: string) => {
      events.push(`remove engines ${streamId}`);
      removalReasons.push(reason);
      return Promise.resolve();
    },
    remove: (handle: EngineHandle, reason: string) => {
      removedEngines.push(`${handle.name} ${reason}`);
      return Promise.resolve();
    },
    create: async (streamId: string, generation: number, onAddress?: OnEngineAddress) => {
      events.push(`create engine ${streamId}`);
      const handle = addressed(generation, { streamId, containerId: `c-${streamId}-${String(generation)}` });
      await onAddress?.(handle);
      return handle;
    },
    canaryName: (path: string) => `aceswarm-engine-canary-${path}`,
    createCanary: async (path: string, onAddress?: OnEngineAddress) => {
      events.push(`create canary ${path}`);
      const handle = addressed(99, { streamId: "", containerId: "c-canary", name: `aceswarm-engine-canary-${path}` });
      await onAddress?.(handle);
      return handle;
    },
    ownName: (streamId: string, generation: number) => `aceswarm-engine-${streamId}-${String(generation)}`,
    findShared: () => Promise.resolve([]),
    // An idle shared engine is checked before a stream takes it: it still answers.
    revive: (handle: EngineHandle) => Promise.resolve(handle),
    createShared: async (path: string, generation: number, onAddress?: OnEngineAddress) => {
      events.push(`create shared ${path}`);
      const name = `aceswarm-engine-shared-${path}-${String(generation)}`;
      const handle = addressed(generation, { streamId: "", containerId: `c-${name}`, name, sharedPath: path });
      await onAddress?.(handle);
      return handle;
    },
  } as unknown as EngineManager;
  const ace = {
    startSession: (baseUrl: string) =>
      options.session?.(baseUrl) ??
      Promise.resolve({ playbackUrl: `${baseUrl}/play`, statUrl: `${baseUrl}/stat`, commandUrl: `${baseUrl}/cmd` }),
    stopSession: () => Promise.resolve(),
    lookUp: (_baseUrl: string, by: AskedBy, value: string) => {
      const infohash = by === "content_id" ? options.contentIds?.get(value) : undefined;
      return infohash === undefined
        ? Promise.reject(new EngineError("lookup: cannot get transport file"))
        : Promise.resolve({ infohash, title: "Channel One HD", transportFile: "QWNlU3RyZWFtVHJhbnNwb3J0AAI=" });
    },
    stats: async () => {
      if (holds.stats !== undefined) {
        events.push("stats held");
      }
      await holds.stats;
      return { status: "dl", peers: 3, speedDown: 400, speedUp: 0, downloaded: 0, uploaded: 0 };
    },
  } as unknown as AcestreamClient;
  const syncs: PathAssignment[][] = [];
  const netgw = {
    paths: () => Promise.resolve(options.paths ?? [direct]),
    assign: () => Promise.resolve(),
    unassign: () => Promise.resolve(),
    sync: (assignments: PathAssignment[]) => {
      syncs.push(assignments);
      return Promise.resolve([]);
    },
    reload: () => Promise.resolve(),
    peers: () => Promise.reject(new Error("no peers")),
  } as unknown as NetgwClient;
  const metrics = new ControllerMetrics(new Registry(), () => ({ streams: [], paths: [] }));
  const logger = createLogger("test", "silent");
  /**
   * Starts an orchestrator, by default in Hyperactive, which the tests here were written for: every
   * stream has an engine of its own.
   */
  const start = async (
    more: Partial<
      Pick<
        OrchestratorDeps,
        | "thumbnailsOnly"
        | "canary"
        | "pathPollMs"
        | "viewers"
        | "modes"
        | "modeCheckMs"
        | "teardownWaitMs"
        | "enginesNetwork"
      >
    > & {
      mode?: ActivityMode;
    } = {},
  ): Promise<{ orchestrator: Orchestrator; store: StreamStore }> => {
    const { mode = "hyperactive", viewers = new Viewers({ pingMs: 60_000 }), ...rest } = more;
    const wireguard = new WireguardStore(dataDir);
    const store = new StreamStore(dataDir);
    const settingsStore = new SettingsStore(dataDir);
    await settingsStore.update({ mode });
    const orchestrator = new Orchestrator({
      enginesNetwork: () => ({ runtime: "docker", internal: false, problem: null }),
      store,
      wireguard,
      policy: new NetworkPolicyStore(wireguard.directory),
      settingsStore,
      shared: new SharedEngines({
        engines,
        netgw,
        metrics,
        logger,
        settings: { maxFailures: 2, failureWindowMs: 60_000, retireTimeoutMs: 60_000, idleTimeoutMs: 30_000 },
      }),
      viewers,
      engines,
      ace,
      transcoder,
      netgw,
      metrics,
      logger,
      settings: {
        tickMs: 5,
        stallAfterMs: 20_000,
        startupGraceMs: 60_000,
        recoveryBaseDelayMs: 1000,
        recoveryMaxDelayMs: 60_000,
        handoverTimeoutMs: 30_000,
        pathStrategy: "sticky-best",
        pathMinDwellMs: 300_000,
      },
      stopWaitMs: 500,
      ...rest,
    });
    started.push(orchestrator);
    await orchestrator.start();
    return { orchestrator, store };
  };
  return { start, pipelines, reported, events, removalReasons, removedEngines, holds, orphanChecks, syncs, metrics };
}

test("in Normal, a stream nobody watches plays from its path's shared engine, and one someone watches from its own", async () => {
  const { start, events } = await harness();
  const viewers = new Viewers({ pingMs: 60_000 });
  const modes = { hyperactiveAllowed: true, hyperactiveTimeoutMs: 600_000, watchedHoldMs: 100 };
  const { orchestrator } = await start({ mode: "normal", viewers, modes });
  expect(orchestrator.snapshot().mode).toEqual({ mode: "normal", hyperactiveAllowed: true });
  const { id } = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true });
  const engineOf = () => orchestrator.getStream(id)?.engine;
  const playsFrom = async (shared: boolean) => {
    await vi.waitFor(
      () => {
        expect(orchestrator.getStream(id)).toMatchObject({ state: "playing", engine: { shared } });
      },
      { timeout: 10_000, interval: 20 },
    );
  };
  await playsFrom(true);
  expect(events).toContain("create shared direct");
  expect(events).not.toContain(`create engine ${id}`);

  // Someone opens it full screen: it moves to an engine of its own.
  orchestrator.reportViewer("aaaaaaaa", id, "Chrome");
  await playsFrom(false);
  expect(events).toContain(`create engine ${id}`);
  expect(engineOf()?.name).not.toContain("shared");

  // They close it: once the hold is over, it is back on the shared engine.
  orchestrator.reportViewer("aaaaaaaa", null, "Chrome");
  await playsFrom(true);
  expect(engineOf()?.name).toBe("aceswarm-engine-shared-direct-1");

  // Hyperactive gives it an engine of its own again, with nobody watching.
  await orchestrator.updateSettings({ mode: "hyperactive" });
  expect(orchestrator.snapshot().mode.mode).toBe("hyperactive");
  await playsFrom(false);
});

test("asleep, no engine runs: the streams stop, and start again once a player outside the page wakes it up", async () => {
  const { start, events, removalReasons, removedEngines } = await harness();
  // Normal waits as long as a test may take for someone to watch a stream, until the one who does
  // leaves: a runner that is slow to add the streams must not find AceSwarm asleep before then.
  const modes = { hyperactiveAllowed: true, hyperactiveTimeoutMs: 600_000, normalTimeoutMs: SLOW_RUNNER_MS };
  const { orchestrator } = await start({ mode: "normal", modes, modeCheckMs: 20, pathPollMs: 20 });
  const one = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true, name: "One" });
  const two = await orchestrator.addStream({ aceId: "b".repeat(40), isInfohash: true, name: "Two" });
  // Someone watches the first, which keeps AceSwarm awake until they leave. The second plays from
  // the path's shared engine.
  orchestrator.reportViewer("aaaaaaaa", one.id, "Chrome");
  const plays = async (id: string, shared: boolean) => {
    await vi.waitFor(
      () => {
        expect(orchestrator.getStream(id)).toMatchObject({ state: "playing", engine: { shared } });
      },
      { timeout: 10_000, interval: 20 },
    );
  };
  await plays(one.id, false);
  await plays(two.id, true);
  // Now it falls asleep soon after they leave.
  modes.normalTimeoutMs = 300;
  orchestrator.reportViewer("aaaaaaaa", null, "Chrome");
  await vi.waitFor(
    () => {
      expect(orchestrator.snapshot().mode.mode).toBe("asleep");
      for (const id of [one.id, two.id]) {
        expect(orchestrator.getStream(id)).toMatchObject({ state: "stopped", enabled: true, engine: null });
      }
    },
    { timeout: 10_000, interval: 20 },
  );
  // Their engines went, and their pipelines, as when they are disabled, and the shared engine too.
  await vi.waitFor(
    () => {
      for (const id of [one.id, two.id]) {
        expect(events).toContain(`remove engines ${id}`);
        expect(events).toContain(`stop pipeline ${id}`);
      }
      expect(removedEngines).toEqual(["aceswarm-engine-shared-direct-1 idle"]);
    },
    { timeout: 10_000, interval: 20 },
  );
  expect(removalReasons.slice(-2)).toEqual(["stopped", "stopped"]);

  // A stream added meanwhile waits too.
  events.length = 0;
  const three = await orchestrator.addStream({ aceId: "c".repeat(40), isInfohash: true, name: "Three" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(events.filter((event) => event.startsWith("create"))).toEqual([]);
  expect(orchestrator.getStream(three.id)?.state).toBe("stopped");

  // A player outside the page asks for a stream that is off: nothing wakes up.
  await orchestrator.updateStream(three.id, { enabled: false });
  await orchestrator.wakeForPlayer(three.id, "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20");
  await orchestrator.wakeForPlayer("zzzzzz", "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20");
  expect(orchestrator.snapshot().mode.mode).toBe("asleep");
  expect(orchestrator.viewers()).toEqual([]);
  await orchestrator.updateStream(three.id, { enabled: true });

  // One asks for a stream that is on: it counts as its viewer at once, and AceSwarm wakes up into
  // Normal. Every stream starts, that one on an engine of its own from the start.
  await orchestrator.wakeForPlayer(one.id, "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20");
  expect(orchestrator.snapshot().mode.mode).toBe("normal");
  expect(orchestrator.getStream(one.id)?.viewers).toBe(1);
  await plays(one.id, false);
  await plays(two.id, true);
  await plays(three.id, true);
  expect(events.indexOf(`create engine ${one.id}`)).toBeGreaterThanOrEqual(0);
  expect(events.indexOf(`create engine ${one.id}`)).toBeLessThan(events.indexOf(`start pipeline ${one.id}`));
});

/**
 * AceSwarm that fell asleep while its one stream played, with stopping the stream's pipeline held up
 * until `release` is resolved (a stop behind a step in progress takes a while): the stream's last
 * run is still going away. `externalTimeoutMs` is how long a player outside the page counts as a
 * viewer after it asked, and `teardownWaitMs` how long a request for its playlist waits for the run.
 */
async function asleepBehindATeardown(options: { externalTimeoutMs: number; teardownWaitMs: number }) {
  const { start, events, holds } = await harness();
  const modes = { hyperactiveAllowed: true, hyperactiveTimeoutMs: 600_000, normalTimeoutMs: 300 };
  const viewers = new Viewers({ pingMs: 60_000, externalTimeoutMs: options.externalTimeoutMs });
  const { orchestrator } = await start({
    mode: "hyperactive",
    modes,
    viewers,
    modeCheckMs: 20,
    pathPollMs: 20,
    teardownWaitMs: options.teardownWaitMs,
  });
  const { id } = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true, name: "One" });
  await eventually(() => {
    expect(orchestrator.getStream(id)?.state).toBe("playing");
  });
  const release = Promise.withResolvers<undefined>();
  holds.teardown = release.promise;
  await orchestrator.updateSettings({ mode: "normal" });
  await eventually(() => {
    expect(orchestrator.snapshot().mode.mode).toBe("asleep");
    expect(events.filter((event) => event === `stop pipeline ${id}`)).toHaveLength(1);
  });
  expect(orchestrator.hasExternalPlaylist(id)).toBe(false);
  return { orchestrator, id, release };
}

test("a player that asks while the stream's last run is still going away waits for it", async () => {
  // The player counts for as long as the test may take: it is the stream's viewer until the stream
  // plays, as Normal (300 ms idle here) would send AceSwarm back to sleep on a runner that is slow to
  // start it. The wait for the run is long too, as the release must be what ends it, not the time.
  const { orchestrator, id, release } = await asleepBehindATeardown({
    externalTimeoutMs: SLOW_RUNNER_MS,
    teardownWaitMs: SLOW_RUNNER_MS / 2,
  });
  let answered = false;
  const asked = orchestrator.wakeForPlayer(id, "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20").then(() => {
    answered = true;
  });
  // AceSwarm wakes up at once, as the player counts, but the request stays unanswered while the
  // stream's last run is going away.
  await eventually(() => {
    expect(orchestrator.snapshot().mode.mode).toBe("normal");
  });
  expect(answered).toBe(false);
  expect(orchestrator.hasExternalPlaylist(id)).toBe(false);
  release.resolve(undefined);
  await asked;
  expect(orchestrator.hasExternalPlaylist(id)).toBe(true);
  await eventually(() => {
    expect(orchestrator.getStream(id)?.state).toBe("playing");
  });
});

test("a request that waits in vain for the stream's last run to go away goes on without a playlist", async () => {
  const { orchestrator, id } = await asleepBehindATeardown({ externalTimeoutMs: SLOW_RUNNER_MS, teardownWaitMs: 1000 });
  // The run never goes away: the request goes on once its wait is over, without a playlist yet.
  const before = Date.now();
  await orchestrator.wakeForPlayer(id, "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20");
  expect(Date.now() - before).toBeGreaterThanOrEqual(900);
  expect(orchestrator.hasExternalPlaylist(id)).toBe(false);
});

test("a controller that starts asleep starts no stream, and removes every stream's engines", async () => {
  const setup = await harness();
  const { orchestrator } = await setup.start();
  const one = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true, name: "One" });
  await orchestrator.stop();

  setup.orphanChecks.length = 0;
  setup.events.length = 0;
  const again = await setup.start({ mode: "asleep" });
  expect(setup.orphanChecks).toEqual([[]]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(setup.events.filter((event) => event.startsWith("create"))).toEqual([]);
  expect(again.orchestrator.getStream(one.id)?.state).toBe("stopped");
});

test("Hyperactive is refused, and nothing changes, while the admin doesn't allow it", async () => {
  const { start } = await harness();
  const modes = { hyperactiveAllowed: false, hyperactiveTimeoutMs: 600_000 };
  const { orchestrator } = await start({ mode: "normal", modes });
  expect(orchestrator.snapshot().mode).toEqual({ mode: "normal", hyperactiveAllowed: false });
  await expect(orchestrator.updateSettings({ mode: "hyperactive", favouritePath: "direct" })).rejects.toThrow(
    HyperactiveNotAllowedError,
  );
  expect(orchestrator.getSettings()).toEqual({ mode: "normal", favouritePath: null });
});

test("tells every screen whether the admin allows thumbnails only in the tiles", async () => {
  const { start } = await harness();
  const { orchestrator } = await start();
  expect(orchestrator.snapshot().tilePreviews).toEqual({ thumbnailsOnly: false });
  await orchestrator.stop();
  const restricted = await start({ thumbnailsOnly: true });
  expect(restricted.orchestrator.snapshot().tilePreviews).toEqual({ thumbnailsOnly: true });
});

test("tells every screen what the engines network check found", async () => {
  const { start } = await harness();
  const found = { runtime: "podman" as const, internal: false, problem: "Ace Swarm runs on Podman, but ..." };
  const { orchestrator } = await start({ enginesNetwork: () => found });
  expect(orchestrator.snapshot().enginesNetwork).toEqual(found);
});

test("a disabled stream says when it last had video, is on no path and can't be restarted", async () => {
  const { start, pipelines, reported } = await harness();
  const { orchestrator } = await start();
  const added = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true, name: "One" });
  await eventually(() => {
    expect(orchestrator.getStream(added.id)).toMatchObject({ state: "playing", path: "direct" });
  });
  const playing = orchestrator.getStream(added.id);
  expect(playing?.lastFrameAt).toEqual(expect.any(String));
  const playedAt = Date.parse(playing?.lastFrameAt ?? "");

  // The answer to the change itself already has it, not only a later snapshot.
  const disabled = await orchestrator.updateStream(added.id, { enabled: false });
  expect(disabled).toMatchObject({ enabled: false, state: "stopped", path: null, engine: null });
  expect(Date.parse(disabled?.lastFrameAt ?? "")).toBeGreaterThanOrEqual(playedAt);
  expect(orchestrator.restartStream(added.id)).toBe(false);
  expect(orchestrator.runningSince(added.id)).toBeUndefined();

  // The frames that came between the last check and the stop count too: the stream ends up with
  // the last frame time its pipeline ever reported.
  await eventually(() => {
    expect(pipelines.has(added.id)).toBe(false);
    expect(orchestrator.getStream(added.id)?.lastFrameAt).toBe(reported.get(added.id));
  });
  const stopped = reported.get(added.id);
  expect(orchestrator.snapshot().streams).toMatchObject([{ id: added.id, state: "stopped", lastFrameAt: stopped }]);

  // A restarted controller reads it from the stream list.
  await orchestrator.stop();
  const restarted = await start();
  expect(restarted.orchestrator.getStream(added.id)).toMatchObject({
    enabled: false,
    state: "stopped",
    lastFrameAt: stopped,
    path: null,
  });

  // Enabled again, it shows that time until its new pipeline has video. It is from before this run.
  expect(restarted.orchestrator.runningSince(added.id)).toBeUndefined();
  const enabled = await restarted.orchestrator.updateStream(added.id, { enabled: true });
  expect(enabled).toMatchObject({ enabled: true, lastFrameAt: stopped });
  expect(restarted.orchestrator.runningSince(added.id)).toBeGreaterThanOrEqual(Date.parse(stopped ?? ""));
  await eventually(() => {
    const now = restarted.orchestrator.getStream(added.id);
    expect(now).toMatchObject({ state: "playing", path: "direct" });
    expect(Date.parse(now?.lastFrameAt ?? "")).toBeGreaterThan(Date.parse(stopped ?? ""));
  });
});

test("a stream that never had video has no last frame time, also once it is disabled", async () => {
  const { start, pipelines } = await harness({ video: false });
  const { orchestrator, store } = await start();
  const added = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true });
  await eventually(() => {
    expect(store.get(added.id)?.session).not.toBeNull();
  });
  expect(orchestrator.getStream(added.id)).toMatchObject({ state: "starting", lastFrameAt: null });

  const disabled = await orchestrator.updateStream(added.id, { enabled: false });
  expect(disabled).toMatchObject({ state: "stopped", lastFrameAt: null, path: null });
  await eventually(() => {
    expect(pipelines.has(added.id)).toBe(false);
    expect(store.get(added.id)?.session).toBeNull();
  });
  expect(orchestrator.getStream(added.id)?.lastFrameAt).toBeNull();
});

/** The stream added and playing, with the events of getting there forgotten. */
async function playingStream(setup: Awaited<ReturnType<typeof harness>>) {
  const { orchestrator, store } = await setup.start();
  const added = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true });
  await eventually(() => {
    expect(orchestrator.getStream(added.id)).toMatchObject({ state: "playing", path: "direct" });
  });
  setup.events.length = 0;
  return { orchestrator, store, id: added.id };
}

const waitingMessage = "waiting for the previous run to stop";

test("a stream enabled while its previous run is still being torn down starts behind it", async () => {
  const setup = await harness();
  const { orchestrator, id } = await playingStream(setup);
  const { events, holds } = setup;

  // The teardown is held up, as one is behind a step in progress when the stream was disabled.
  const teardown = Promise.withResolvers<undefined>();
  holds.teardown = teardown.promise;
  await orchestrator.updateStream(id, { enabled: false });
  await eventually(() => {
    expect(events).toContain(`stop pipeline ${id}`);
  });

  // Enabled again before it ended: it says what it waits for, and starts nothing meanwhile.
  const enabled = await orchestrator.updateStream(id, { enabled: true });
  expect(enabled).toMatchObject({ enabled: true, state: "starting", message: waitingMessage, engine: null });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(orchestrator.getStream(id)).toMatchObject({ state: "starting", message: waitingMessage });
  expect(events).toEqual([`stop pipeline ${id}`]);

  // Once the old run is gone, the new one starts its own engine and pipeline, and plays without a
  // recovery: nothing of the old one is taken over, and nothing of the new one is removed.
  teardown.resolve(undefined);
  await eventually(() => {
    expect(orchestrator.getStream(id)).toMatchObject({ state: "playing", path: "direct", recoveries: 0 });
  });
  expect(events).toEqual([
    `stop pipeline ${id}`,
    `remove engines ${id}`,
    `create engine ${id}`,
    `start pipeline ${id}`,
  ]);
});

test("a stream enabled and disabled again while it waits for its previous run is torn down after it", async () => {
  const setup = await harness();
  const { orchestrator, id } = await playingStream(setup);
  const { events, holds } = setup;
  const teardown = Promise.withResolvers<undefined>();
  holds.teardown = teardown.promise;
  await orchestrator.updateStream(id, { enabled: false });
  await eventually(() => {
    expect(events).toContain(`stop pipeline ${id}`);
  });

  await orchestrator.updateStream(id, { enabled: true });
  const disabled = await orchestrator.updateStream(id, { enabled: false });
  expect(disabled).toMatchObject({ enabled: false, state: "stopped" });
  teardown.resolve(undefined);

  // Nothing started in between, and the second teardown, which has nothing to remove, also ran.
  await eventually(() => {
    expect(events.filter((event) => event === `stop pipeline ${id}`)).toHaveLength(2);
  });
  expect(events.filter((event) => event.startsWith("create") || event.startsWith("start"))).toEqual([]);
  expect(orchestrator.getStream(id)).toMatchObject({ enabled: false, state: "stopped" });
  expect(orchestrator.runningSince(id)).toBeUndefined();
});

test("a stream disabled again while it waits keeps the last video time its previous run saved", async () => {
  const setup = await harness();
  const { orchestrator, store, id } = await playingStream(setup);
  const { events, holds } = setup;

  // A step of the run is in progress when the stream is disabled and enabled again.
  const step = Promise.withResolvers<undefined>();
  holds.stats = step.promise;
  await eventually(() => {
    expect(events).toContain("stats held");
  });
  await orchestrator.updateStream(id, { enabled: false });
  await orchestrator.updateStream(id, { enabled: true });
  const known = store.get(id)?.lastFrameAt ?? "";

  // The step ends and the run saves the last video it saw, then its teardown is held up.
  const teardown = Promise.withResolvers<undefined>();
  holds.teardown = teardown.promise;
  holds.stats = undefined;
  step.resolve(undefined);
  await eventually(() => {
    expect(events).toContain(`stop pipeline ${id}`);
  });
  const saved = store.get(id)?.lastFrameAt ?? "";
  expect(Date.parse(saved)).toBeGreaterThan(Date.parse(known));

  // The new run never started, so it knows of no newer video than it was created with: disabling
  // it again must not set the time back.
  await orchestrator.updateStream(id, { enabled: false });
  expect(store.get(id)?.lastFrameAt).toBe(saved);
  teardown.resolve(undefined);
});

test("a removed stream's engines are removed after its teardown in progress", async () => {
  const setup = await harness();
  const { orchestrator, id } = await playingStream(setup);
  const { events, holds } = setup;
  const teardown = Promise.withResolvers<undefined>();
  holds.teardown = teardown.promise;
  await orchestrator.updateStream(id, { enabled: false });
  await eventually(() => {
    expect(events).toContain(`stop pipeline ${id}`);
  });

  expect(await orchestrator.removeStream(id)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(events).toEqual([`stop pipeline ${id}`]);
  teardown.resolve(undefined);
  await eventually(() => {
    expect(events).toEqual([`stop pipeline ${id}`, `remove engines ${id}`, `remove engines ${id}`]);
  });
  // By the stream's teardown, then by its removal: both because it stopped.
  expect(setup.removalReasons.slice(-2)).toEqual(["stopped", "stopped"]);
});

test("shutting down waits a moment for a teardown in progress, not for ever", async () => {
  const setup = await harness();
  const { orchestrator, id } = await playingStream(setup);
  const { events, holds } = setup;
  const teardown = Promise.withResolvers<undefined>();
  holds.teardown = teardown.promise;
  await orchestrator.updateStream(id, { enabled: false });
  await eventually(() => {
    expect(events).toContain(`stop pipeline ${id}`);
  });

  // One that ends in time is waited for.
  setTimeout(() => {
    teardown.resolve(undefined);
  }, 50);
  await orchestrator.stop();
  expect(events).toContain(`remove engines ${id}`);

  // One that doesn't is not (the harness stops waiting after half a second).
  const stuck = Promise.withResolvers<undefined>();
  holds.teardown = stuck.promise;
  const { orchestrator: restarted } = await setup.start();
  await restarted.updateStream(id, { enabled: true });
  await eventually(() => {
    expect(restarted.getStream(id)).toMatchObject({ state: "playing" });
  });
  await restarted.updateStream(id, { enabled: false });
  const started = Date.now();
  await restarted.stop();
  expect(Date.now() - started).toBeLessThan(2000);
  stuck.resolve(undefined);
});

test("a player outside the page counts as a viewer of a stream in the list, and goes with the stream", async () => {
  const { start, holds, events } = await harness();
  const { orchestrator } = await start();
  const added = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true, name: "One" });
  // The address it asks at, which the page hands out.
  expect(added.hls.external).toBe(`/hls/${added.id}/external/index.m3u8`);
  // Which a stream has while it is enabled, whatever its state, and no stream that isn't in the list.
  expect(orchestrator.hasExternalPlaylist(added.id)).toBe(true);
  expect(orchestrator.hasExternalPlaylist("zzzzzz")).toBe(false);
  orchestrator.reportExternalPlayer(added.id, "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20");
  // A playlist of a stream that just left the list can still answer for a moment.
  orchestrator.reportExternalPlayer("zzzzzz", "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20");
  const viewers = orchestrator.viewers();
  expect(viewers).toHaveLength(1);
  expect(viewers[0]).toMatchObject({ stream: added.id, device: "VLC" });
  expect(viewers[0]?.viewer).toMatch(/^[a-z0-9]{16}$/);
  expect(orchestrator.getStream(added.id)?.viewers).toBe(1);
  expect(orchestrator.snapshot().streams.map(({ viewers }) => viewers)).toEqual([1]);

  // A stream that is disabled has no viewers from that moment: its players lost their playlist. Its
  // run is torn down in the background, and the transcoder is held up stopping the pipeline, as it
  // is behind a step in progress: whether that run is still going when the stream is enabled again
  // must not depend on how quickly the test gets there.
  const teardown = Promise.withResolvers<undefined>();
  holds.teardown = teardown.promise;
  await orchestrator.updateStream(added.id, { enabled: false });
  expect(orchestrator.hasExternalPlaylist(added.id)).toBe(false);
  expect(orchestrator.viewers()).toEqual([]);
  expect(orchestrator.getStream(added.id)?.viewers).toBe(0);
  // A request that was on its way when the stream was disabled counts nobody.
  orchestrator.reportExternalPlayer(added.id, "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20");
  expect(orchestrator.viewers()).toEqual([]);
  // Enabled again at once, it has no playlist while its earlier run is torn down: the transcoder
  // still has that run's, which goes with its pipeline.
  await orchestrator.updateStream(added.id, { enabled: true });
  await eventually(() => {
    expect(events).toContain(`stop pipeline ${added.id}`);
  });
  expect(orchestrator.hasExternalPlaylist(added.id)).toBe(false);
  // Once that run is gone, the stream has its playlist.
  teardown.resolve(undefined);
  await eventually(() => {
    expect(orchestrator.hasExternalPlaylist(added.id)).toBe(true);
  });
  orchestrator.reportExternalPlayer(added.id, "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20");
  expect(orchestrator.viewers()).toHaveLength(1);
  // Its name can change under them.
  await orchestrator.updateStream(added.id, { name: "Renamed" });
  expect(orchestrator.viewers()).toHaveLength(1);

  await orchestrator.removeStream(added.id);
  expect(orchestrator.viewers()).toEqual([]);
  expect(orchestrator.hasExternalPlaylist(added.id)).toBe(false);
});

test("a list of streams is added together: the new ones start unless they are added disabled", async () => {
  const { start, events } = await harness();
  const { orchestrator } = await start();
  const known = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true, name: "One" });
  await eventually(() => {
    expect(orchestrator.getStream(known.id)).toMatchObject({ state: "playing" });
  });
  events.length = 0;

  const outcomes = await orchestrator.addStreams([
    { aceId: "b".repeat(40), isInfohash: true },
    { aceId: INFOHASH, isInfohash: true, name: "Again" },
    { aceId: "c".repeat(40), isInfohash: true, enabled: false },
  ]);
  expect(outcomes.map((outcome) => outcome.added)).toEqual([true, false, true]);
  const [started, same, waiting] = outcomes.map((outcome) => outcome.stream);
  // The stream that was there is answered as it is, and keeps playing.
  expect(same).toMatchObject({ id: known.id, name: "One", state: "playing" });
  expect(waiting).toMatchObject({ enabled: false, state: "stopped", path: null, engine: null });

  await eventually(() => {
    expect(orchestrator.getStream(started?.id ?? "")).toMatchObject({ state: "playing", path: "direct" });
  });
  // Only the enabled new stream got an engine: not the disabled one, and no second one for the first.
  expect(events.filter((event) => event.startsWith("create engine"))).toEqual([`create engine ${started?.id ?? ""}`]);
  expect(orchestrator.runningSince(waiting?.id ?? "")).toBeUndefined();
  expect(orchestrator.snapshot().streams.map((stream) => stream.infohash)).toEqual([
    INFOHASH,
    "b".repeat(40),
    "c".repeat(40),
  ]);

  // The disabled one starts once it is enabled, as any disabled stream does.
  await orchestrator.updateStream(waiting?.id ?? "", { enabled: true });
  await eventually(() => {
    expect(orchestrator.getStream(waiting?.id ?? "")).toMatchObject({ state: "playing" });
  });
});

test("a stream added by its content ID gets its infohash first, and starts under the ID that goes with it", async () => {
  const contentIds = new Map([["c0".repeat(20), INFOHASH]]);
  const { start, events } = await harness({ contentIds });
  const { orchestrator, store } = await start();
  const added = await orchestrator.addStream({ aceId: "c0".repeat(20), isInfohash: false });
  expect(added).toMatchObject({ id: "c0c0c0c0c0", infohash: null, name: "Stream c0c0c0", state: "starting" });
  // No player outside the page gets a playlist of a stream that doesn't run yet.
  expect(orchestrator.hasExternalPlaylist(added.id)).toBe(false);
  expect(orchestrator.reportViewer("viewer", added.id, "TV")).toBe(false);

  await eventually(() => {
    expect(orchestrator.snapshot().streams).toMatchObject([
      { id: "6d325cda6e", infohash: INFOHASH, name: "Channel One HD", state: "playing" },
    ]);
  });
  expect(orchestrator.getStream(added.id)).toBeUndefined();
  expect(store.get("6d325cda6e")?.transportFile?.data).toBe("QWNlU3RyZWFtVHJhbnNwb3J0AAI=");
  // The path's shared engine was asked; the stream then got its own, as in Hyperactive.
  expect(events.filter((event) => event.startsWith("create"))).toEqual([
    "create shared direct",
    "create engine 6d325cda6e",
  ]);
});

test("a stream whose infohash no engine finds says so, and can be looked up again, changed and removed", async () => {
  const contentIds = new Map<string, string>();
  const setup = await harness({ contentIds });
  const { orchestrator } = await setup.start();
  const { id } = await orchestrator.addStream({ aceId: "c0".repeat(20), isInfohash: false, name: "Mine" });
  await eventually(() => {
    expect(orchestrator.getStream(id)).toMatchObject({
      state: "error",
      message: "Acestream finds no broadcast with this ID; trying again",
    });
  });
  expect(orchestrator.restartStream(id)).toBe(true);
  expect(await orchestrator.updateStream(id, { enabled: false })).toMatchObject({ enabled: false, state: "stopped" });
  expect(orchestrator.restartStream(id)).toBe(false);

  // The next controller goes on with it. A disabled stream is looked up too, and starts nothing.
  await orchestrator.stop();
  contentIds.set("c0".repeat(20), INFOHASH);
  const next = await setup.start();
  await eventually(() => {
    expect(next.orchestrator.snapshot().streams).toMatchObject([
      { id: "6d325cda6e", infohash: INFOHASH, name: "Mine", enabled: false, state: "stopped" },
    ]);
  });
  expect(setup.events.filter((event) => event.startsWith("create engine"))).toEqual([]);

  const other = await next.orchestrator.addStream({ aceId: "d0".repeat(20), isInfohash: false });
  expect(await next.orchestrator.removeStream(other.id)).toBe(true);
  expect(next.orchestrator.getStream(other.id)).toBeUndefined();
});

test("a change to a stream isn't lost when its infohash is found at that moment", async () => {
  // The value is the infohash itself, so the stream keeps its ID.
  const { start } = await harness();
  const { orchestrator, store } = await start({ mode: "asleep" });
  const { id } = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: false });
  const found = store.settle(id, { infohash: INFOHASH, title: undefined, transportFile: null });
  const disabled = orchestrator.updateStream(id, { enabled: false });
  expect(await found).toMatchObject({ stream: { id } });
  expect(await disabled).toMatchObject({ id, infohash: INFOHASH, enabled: false });

  const other = await orchestrator.addStream({ aceId: "d0".repeat(20), isInfohash: false });
  const renamed = orchestrator.updateStream(other.id, { name: "Mine" });
  await store.settle(other.id, { infohash: "d0".repeat(20), title: "Title", transportFile: null });
  expect(await renamed).toMatchObject({ id: other.id, name: "Mine" });
  expect(store.get(other.id)).toMatchObject({ name: "Mine" });
});

test("asleep, no engine is asked for an infohash until AceSwarm wakes up", async () => {
  const setup = await harness({ contentIds: new Map([["c0".repeat(20), INFOHASH]]) });
  const { orchestrator } = await setup.start({ mode: "asleep" });
  const { id } = await orchestrator.addStream({ aceId: "c0".repeat(20), isInfohash: false });
  expect(orchestrator.getStream(id)).toMatchObject({ enabled: true, state: "stopped", message: null });
  expect(setup.events).toEqual([]);
  await orchestrator.wake();
  await eventually(() => {
    expect(orchestrator.getStream("6d325cda6e")).toMatchObject({ state: "playing" });
  });
});

test("a starting controller removes the engines of disabled streams as well as deleted ones", async () => {
  const setup = await harness();
  const { orchestrator } = await setup.start();
  const one = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true, name: "One" });
  const two = await orchestrator.addStream({ aceId: "b".repeat(40), isInfohash: true, name: "Two" });
  await orchestrator.updateStream(two.id, { enabled: false });
  await orchestrator.stop();

  setup.orphanChecks.length = 0;
  await setup.start();
  expect(setup.orphanChecks).toEqual([[one.id]]);
});

test("a canary engine checks a path where a standby could not load the stream's content, routed by the gateway all along", async () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  /** The canary's request for a session waits for this. */
  const { promise: held, resolve: release } = Promise.withResolvers<undefined>();
  const canaryIp = "172.31.250.109";
  const setup = await harness({
    paths: [direct, vpn],
    ownAddresses: true,
    session: (baseUrl) => {
      if (baseUrl.includes(canaryIp)) {
        return held.then(() => ({ playbackUrl: `${baseUrl}/play`, statUrl: `${baseUrl}/stat`, commandUrl: "c" }));
      }
      // Every engine but the first, which plays on the direct path: the standby on the VPN.
      return baseUrl.endsWith(".11:6878") ? undefined : Promise.reject(new EngineError(LOAD_FAILED));
    },
  });
  const { orchestrator } = await setup.start({ canary: { delayMs: 20, maxWaitMs: 1000 }, pathPollMs: 5 });
  const added = await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true });
  await eventually(() => {
    expect(orchestrator.getStream(added.id)).toMatchObject({ state: "playing", path: "direct" });
  });
  // The standby on the VPN can't load the content there, while the stream loads on the direct path.
  await eventually(() => {
    expect(orchestrator.pathViews().find((path) => path.id === "wg:a")?.startHealth).toBe("suspect");
  });
  await eventually(() => {
    expect(setup.events).toContain("create canary wg:a");
  });
  // While its session is being opened, every list of engine paths sent to the gateway has it.
  const from = setup.syncs.length;
  await eventually(() => {
    expect(setup.syncs.length).toBeGreaterThan(from + 1);
  });
  for (const assignments of setup.syncs.slice(from)) {
    expect(assignments).toContainEqual({ ip: canaryIp, path: "wg:a" });
  }
  release(undefined);
  // The canary's session opened, counted on the VPN: the path starts streams. (Later checks may
  // follow, once the standby failed again.)
  const counted = async (metric: "canaryRuns" | "opens", labels: Record<string, string>): Promise<number> => {
    const { values } = await setup.metrics.pathStarts[metric].get();
    return values.find((value) => JSON.stringify(value.labels) === JSON.stringify(labels))?.value ?? 0;
  };
  await eventually(async () => {
    expect(await counted("canaryRuns", { path: "wg:a", result: "opened" })).toBeGreaterThan(0);
  });
  expect(await counted("opens", { path: "wg:a", result: "opened", by: "canary", via: "id" })).toBeGreaterThan(0);
  // Once its engine is gone, the gateway no longer routes its address.
  await eventually(() => {
    expect(setup.syncs.at(-1)).not.toContainEqual({ ip: canaryIp, path: "wg:a" });
  });
});

test("no canary engine starts with a delay of 0", async () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const setup = await harness({
    paths: [direct, vpn],
    ownAddresses: true,
    session: (baseUrl) => (baseUrl.endsWith(".11:6878") ? undefined : Promise.reject(new EngineError(LOAD_FAILED))),
  });
  const { orchestrator } = await setup.start({ canary: { delayMs: 0, maxWaitMs: 1000 }, pathPollMs: 5 });
  await orchestrator.addStream({ aceId: INFOHASH, isInfohash: true });
  await eventually(() => {
    expect(orchestrator.pathViews().find((path) => path.id === "wg:a")?.startHealth).toBe("suspect");
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(setup.events).not.toContain("create canary wg:a");
});
