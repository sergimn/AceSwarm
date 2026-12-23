import { setImmediate } from "node:timers/promises";
import { Registry } from "@prometheus-io/client";
import type {
  LiveEdgeView,
  PathAssignment,
  PathStatus,
  PipelineRequest,
  PipelineStatus,
  StandbyReaderStatus,
  StandbySource,
  StartHealthState,
} from "@aceswarm/shared/api-types";
import { createLogger } from "@aceswarm/shared/logger";
import { afterEach, describe, expect, test, vi } from "vitest";
import { EngineError, type AcestreamClient, type EngineDiskCache, type EngineSession } from "../src/acestream.ts";
import type { NetgwClient, TranscoderClient } from "../src/clients.ts";
import { EngineGoneError, type EngineHandle, type EngineManager, type OnEngineAddress } from "../src/engines.ts";
import { ControllerMetrics } from "../src/metrics.ts";
import type { SessionOpens } from "../src/session-opens.ts";
import type { FailureReport, SharedEngines } from "../src/shared-engines.ts";
import { DEFAULT_STANDBY_SETTINGS, StreamStandbys, type StandbySettings } from "../src/standby.ts";
import {
  defaultStreamName,
  isUnnamed,
  type KeptTransportFile,
  type StreamConfig,
  type StreamStore,
} from "../src/stream-store.ts";
import { MoveSlots } from "../src/stream-paths.ts";
import { StreamSupervisor, type SupervisorSettings } from "../src/supervisor.ts";
import { IN_FULL_AFTER_RESTART_MS } from "../src/supervisor-deps.ts";

const settings: SupervisorSettings = {
  tickMs: 1000,
  stallAfterMs: 20_000,
  startupGraceMs: 60_000,
  recoveryBaseDelayMs: 1000,
  recoveryMaxDelayMs: 60_000,
  handoverTimeoutMs: 30_000,
  pathStrategy: "sticky-best",
  pathMinDwellMs: 300_000,
};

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
  ip: "172.31.250.10",
  baseUrl: "http://172.31.250.10:6878",
  sharedPath: null,
};

const session: EngineSession = {
  playbackUrl: "http://172.31.250.10:6878/play",
  statUrl: "http://172.31.250.10:6878/stat",
  commandUrl: "http://172.31.250.10:6878/cmd",
};

const pipeline: PipelineStatus = {
  id: "s1",
  state: "running",
  source: session.playbackUrl,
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

const stream: StreamConfig = {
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

interface Fakes {
  /** The infohash the engine's stats say the session plays. */
  infohash?: string;
  /** The stream's kept transport file, in the store. */
  transportFile?: KeptTransportFile;
  /** The stream's name, in the store ("Test" by default). */
  name?: string;
  /** Engines handed out by `create`, in order (the last one repeats). */
  created?: EngineHandle[];
  /** Fails the first session start, like an engine that dies right away. */
  failFirstSession?: boolean;
  /** While on, no session opens. */
  failSessions?: { on: boolean };
  /** Paths where engines can't load the stream's content (their lookup is blocked), by the gateway's last assignment. */
  loadFails?: Set<string>;
  /** Gives each session URLs of its own, as a real engine does (by default an engine's sessions share them). */
  sessionIds?: boolean;
  /** Starting the transcoder fails this many more times. */
  transcoderStartFails?: { left: number };
  /** Whether video arrives from the new engine when a stream moves to another path (a holder can change it). */
  handover?: "delivers" | "stops" | { value: "delivers" | "stops" };
  /** Makes removing an engine fail. */
  failRemove?: boolean;
  /** The network policy's rule for paths (all allowed by default). */
  pathAllowed?: (path: string) => boolean;
  /** Slots shared by the streams moving off a path the policy turned off. */
  policyMoves?: MoveSlots;
  /** Slots shared by every stream's kept engines. */
  spareSlots?: MoveSlots;
  /** The shared engines, and whether sharing is on. */
  shared?: SharedEngines;
  sharing?: { on: boolean };
  /** Players showing the stream. */
  viewers?: number;
  /** While on, the pipeline receives video. */
  video?: { on: boolean };
  /** Engines of the stream left from a previous run, newest first. */
  found?: EngineHandle[];
  /** The own engine the stream played from before the controller restarted. */
  ownEngine?: string;
  /** Engines (container ids) that are gone when taken over. */
  gone?: Set<string>;
  /** While on, engines no longer know the sessions opened earlier. */
  sessionsForgotten?: { on: boolean };
  /** While on, taking over an engine fails the way a Docker API error does. */
  reviveFails?: { on: boolean };
  /** Engines that come back on another address when taken over, by container id. */
  reviveAs?: Map<string, EngineHandle>;
  /**
   * A transcoder that works like the real one: the playback URLs that deliver video. A handover
   * keeps the current source until the new one delivers, and only when the current one delivers;
   * otherwise the new source is the only one at once. A handover that doesn't deliver in time goes.
   */
  sources?: Set<string>;
  /** Playback URLs that start to deliver at a time on the fake clock, added to `sources` then. */
  arrives?: Map<string, number>;
  /** Playback URLs whose current ffmpeg exits at a time on the fake clock; a new start clears it. */
  exits?: Map<string, number>;
  /** The session the stream played from before the controller restarted. */
  savedSession?: EngineSession;
  /** While on, opening a session never finishes. */
  hangSessions?: boolean;
  /** Opening a session waits until this promise settles. */
  sessionGate?: Promise<void>;
  /** While on, starting an engine fails the way a Docker API error does. */
  failEngineStarts?: { on: boolean };
  /** While on, the stream keeps hot standbys on the other paths (off by default). */
  hotStandby?: { on: boolean };
  /** Whether the page's player asks for the stream's full playlist (see `SupervisorDeps.pagePlays`). */
  pagePlays?: { on: boolean };
  standby?: Partial<StandbySettings>;
  /** Whether sessions start on each path (`ok` for one it doesn't name); no count of the tries without it. */
  startHealth?: Record<string, StartHealthState>;
  /** Whether the canary checks a path that doesn't start streams (on by default, with `startHealth`). */
  canaryChecks?: { on: boolean };
  /** The favourite path from the settings (none by default); a test can change it. */
  favourite?: { path: string | null };
  /** Slots shared by every stream's starting standbys. */
  standbyStarts?: MoveSlots;
  /** The playback URLs whose standby readers get data (`sources` by default). */
  standbyData?: Set<string>;
  /** What the standby readers that get no data report as their error (none by default). */
  standbyError?: { value: string | null };
  /** While on, the standby readers report their broadcast's live edge as stale. */
  standbyStale?: { on: boolean };
  /** While on, the transcoder can't be reached. */
  transcoderDown?: { on: boolean };
  /** When the stream last had video in an earlier run. */
  lastFrameAt?: string;
  /** The live edge the transcoder reports for the source it reads (none by default). */
  liveEdge?: { value: LiveEdgeView | null };
  /** Requests that wait while the test holds them (see `Hold`). */
  hold?: Hold;
  /** While on, saving the stream's path fails. */
  failPathUpdates?: { on: boolean };
  /** The number of peers an engine session's stats report, by its stat URL (1 by default). */
  peersOf?: (statUrl: string) => number;
  /** The stream data an engine session's stats report it moved, by its stat URL (none by default). */
  totals?: Map<string, { downloaded: number; uploaded: number }>;
  /** What an engine session's stats say of the engine's cache, by its stat URL (none by default). */
  diskCaches?: Map<string, EngineDiskCache>;
}

/** What the fakes hold up until a test lets them go, to keep a supervision step waiting. */
interface Hold {
  /** Opening a session waits for this, and fails when it rejects. */
  session?: Promise<unknown> | undefined;
  /** Opening a session on an engine (by its base URL) waits for its promise too. */
  sessionOn?: Map<string, Promise<unknown>>;
  /** A stats request waits for the promise of its stat URL. */
  stats?: Map<string, Promise<unknown>>;
  /** A wait (a handover's polls, say) waits for this too. */
  sleep?: Promise<unknown>;
}

/**
 * Tries to open a session that count for nothing, on paths where sessions start as `health` says;
 * an engine is on the path the gateway was last told (`assigned`).
 */
function opensWith(health: Readonly<Record<string, StartHealthState>>, assigned: readonly PathAssignment[]) {
  const startHealth = (path: string | undefined): StartHealthState =>
    path === undefined ? "ok" : (health[path] ?? "ok");
  return {
    run: async (_open: unknown, attempt: () => Promise<unknown>) => attempt(),
    tookOver: () => undefined,
    startHealth,
    // As the real one on a path that is not ok: a stream with a kept transport file opens from it first.
    lookupMayFail: (engine: { ip: string }) =>
      startHealth(assigned.findLast(({ ip }) => ip === engine.ip)?.path) !== "ok",
  } as unknown as SessionOpens;
}

/** A supervisor whose dependencies are fakes; `paths` is what the gateway reports. */
function supervisor(paths: PathStatus[], fakes: Fakes = {}) {
  const assigned: PathAssignment[] = [];
  const unassigned: string[] = [];
  const clock = { now: 1000 };
  const created = [...(fakes.created ?? [engine])];
  // The gateway assignments as they were each time an engine's API first answered.
  const assignedWhenReady: PathAssignment[][] = [];
  const removed: string[] = [];
  const restarted: string[] = [];
  // Why each engine's run ended: "<container> <reason>", with ": <why>" when the caller said more.
  const ended: string[] = [];
  const told = (engine: string, reason: string, why?: string): void => {
    ended.push(why === undefined ? `${engine} ${reason}` : `${engine} ${reason}: ${why}`);
  };
  const revived: string[] = [];
  let creates = 0;
  const engines = {
    find: () => Promise.resolve(fakes.found ?? []),
    revive: async (handle: EngineHandle, onAddress?: OnEngineAddress) => {
      revived.push(handle.containerId);
      if (fakes.gone?.has(handle.containerId) === true) {
        throw new EngineGoneError("engine exited with code 137");
      }
      if (fakes.reviveFails?.on === true) {
        throw new Error("docker said no");
      }
      const revivedAs = fakes.reviveAs?.get(handle.containerId) ?? handle;
      await onAddress?.(revivedAs);
      return revivedAs;
    },
    removeAllFor: (_streamId: string, reason: string) => {
      told("all", reason);
      return Promise.resolve();
    },
    restart: async (handle: EngineHandle, onAddress?: OnEngineAddress, why?: string) => {
      restarted.push(handle.containerId);
      told(handle.containerId, "restart", why);
      await onAddress?.(handle);
      return handle;
    },
    remove: (handle: EngineHandle, reason = "leftover", why?: string) => {
      removed.push(handle.containerId);
      told(handle.containerId, reason, why);
      return fakes.failRemove === true ? Promise.reject(new Error("docker said no")) : Promise.resolve();
    },
    create: async (_streamId: string, _generation: number, onAddress?: OnEngineAddress) => {
      creates += 1;
      if (fakes.failEngineStarts?.on === true) {
        throw new Error("docker said no");
      }
      const handle = (created.length > 1 ? created.shift() : created[0]) ?? engine;
      await onAddress?.(handle);
      assignedWhenReady.push([...assigned]);
      return handle;
    },
    ownName: (streamId: string, generation: number) => `aceswarm-engine-${streamId}-${String(generation)}`,
  } as unknown as EngineManager;
  let sessions = 0;
  const stopped: string[] = [];
  // Every request to open a session and to stop one, in order ("open <engine>", "stop <command URL>").
  const events: string[] = [];
  const transportFileAsks: { baseUrl: string; infohash: string }[] = [];
  const contentNameAsks: { baseUrl: string; infohash: string }[] = [];
  const fileOpens: string[] = [];
  const ace = {
    startSession: async (baseUrl: string) => {
      events.push(`open ${baseUrl}`);
      if (fakes.hangSessions === true) {
        return new Promise(() => undefined);
      }
      await fakes.sessionGate;
      await fakes.hold?.session;
      await fakes.hold?.sessionOn?.get(baseUrl);
      sessions += 1;
      if ((fakes.failFirstSession === true && sessions === 1) || fakes.failSessions?.on === true) {
        throw new Error("engine died");
      }
      const path = assigned.findLast(({ ip }) => baseUrl.includes(ip))?.path;
      if (path !== undefined && fakes.loadFails?.has(path) === true) {
        throw new EngineError("start session: failed to load content");
      }
      const id = fakes.sessionIds === true ? `?session=${String(sessions)}` : "";
      return {
        playbackUrl: `${baseUrl}/play${id}`,
        statUrl: `${baseUrl}/stat${id}`,
        commandUrl: `${baseUrl}/cmd${id}`,
      };
    },
    stopSession: (commandUrl: string) => {
      stopped.push(commandUrl);
      events.push(`stop ${commandUrl}`);
      return Promise.resolve();
    },
    stats: async (statUrl: string) => {
      await fakes.hold?.stats?.get(statUrl);
      if (fakes.sessionsForgotten?.on === true) {
        throw new Error("unknown playback session");
      }
      const peers = fakes.peersOf?.(statUrl) ?? 1;
      return {
        status: "dl",
        peers,
        speedDown: 0,
        speedUp: 0,
        downloaded: fakes.totals?.get(statUrl)?.downloaded ?? 0,
        uploaded: fakes.totals?.get(statUrl)?.uploaded ?? 0,
        ...(fakes.infohash !== undefined && { infohash: fakes.infohash }),
        ...(fakes.diskCaches?.has(statUrl) === true && { diskCache: fakes.diskCaches.get(statUrl) }),
      };
    },
    transportFile: (baseUrl: string, infohash: string) => {
      transportFileAsks.push({ baseUrl, infohash });
      return Promise.resolve("QWNlU3RyZWFtVHJhbnNwb3J0AAI=");
    },
    contentName: (baseUrl: string, infohash: string) => {
      contentNameAsks.push({ baseUrl, infohash });
      return Promise.resolve("Channel One HD");
    },
    startSessionFromFile: (baseUrl: string) => {
      fileOpens.push(baseUrl);
      return Promise.resolve({
        playbackUrl: `${baseUrl}/play-file`,
        statUrl: `${baseUrl}/stat-file`,
        commandUrl: `${baseUrl}/cmd-file`,
      });
    },
  } as unknown as AcestreamClient;
  // The source a path move asked the transcoder to cut over to, and the one it plays from.
  let pending: string | undefined;
  let active = pipeline.source;
  // When the transcoder last started a pipeline (one a previous run left started long before).
  let startedAt = pipeline.startedAt;
  // The sources of every handover the transcoder was asked for.
  const handovers: string[] = [];
  const real = {
    active: undefined as string | undefined,
    pending: undefined as string | undefined,
    since: 0,
    lastFrameAt: null as string | null,
    startedAt: pipeline.startedAt,
    /** When the transcoder last followed a layout change of the source it plays (a test sets it). */
    layoutChangedAt: null as string | null,
  };
  /** The playback URLs that deliver now. */
  const delivering = (): Set<string> => {
    const sources = fakes.sources ?? new Set();
    const arrivals = fakes.arrives ?? new Map<string, number>();
    for (const [url, at] of arrivals) {
      if (clock.now >= at) {
        sources.add(url);
      }
    }
    return sources;
  };
  // The sources the standby readers were told to read, on each check.
  const readers: string[][] = [];
  const realStatus = (): PipelineStatus | undefined => {
    const sources = delivering();
    if (real.pending !== undefined && sources.has(real.pending)) {
      real.active = real.pending;
      real.pending = undefined;
    } else if (real.pending !== undefined && clock.now - real.since > settings.handoverTimeoutMs) {
      real.pending = undefined;
    }
    if (real.active === undefined) {
      return undefined;
    }
    const exitsAt = fakes.exits?.get(real.active);
    const state = exitsAt !== undefined && clock.now >= exitsAt ? "exited" : "running";
    if (state === "running" && sources.has(real.active)) {
      real.lastFrameAt = new Date(clock.now).toISOString();
    }
    const source = real.active;
    const { lastFrameAt, layoutChangedAt } = real;
    const pendingSource = real.pending ?? null;
    return {
      ...pipeline,
      ...inFullOf(),
      state,
      source,
      pendingSource,
      lastFrameAt,
      layoutChangedAt,
      startedAt: real.startedAt,
    };
  };
  // Like the transcoder, it reads standbys also before the stream has a pipeline.
  const readerStatus = (sources: string[]): StandbyReaderStatus[] | undefined => {
    if (fakes.sources === undefined) {
      return undefined;
    }
    const data = fakes.standbyData ?? delivering();
    return sources.map((source) => ({
      source,
      state: data.has(source) ? "receiving" : "connecting",
      bytes: 0,
      lastDataAt: data.has(source) ? new Date(clock.now).toISOString() : null,
      error: data.has(source) ? null : (fakes.standbyError?.value ?? null),
      liveEdge:
        fakes.standbyStale?.on === true
          ? {
              state: "stale",
              staleBecause: "quiet",
              edgeAt: null,
              advancedAt: null,
              quietSince: null,
              behindSeconds: null,
            }
          : null,
    }));
  };
  const transcoderStarts: string[] = [];
  let transcoderStops = 0;
  /** What every start and every later word told the transcoder of whether the stream runs in full, in order. */
  const toldInFull: boolean[] = [];
  const inFullOf = (): { inFull: boolean } => ({ inFull: toldInFull.at(-1) ?? true });
  const transcoder = {
    start: (_id: string, input: PipelineRequest, handover?: boolean) => {
      toldInFull.push(input.inFull);
      if (fakes.transcoderStartFails !== undefined && fakes.transcoderStartFails.left > 0) {
        fakes.transcoderStartFails.left -= 1;
        return Promise.reject(new Error("transcoder said no"));
      }
      transcoderStarts.push(input.source);
      pending = handover === true ? input.source : undefined;
      if (handover === true) {
        handovers.push(input.source);
      }
      if (handover !== true) {
        active = input.source;
        startedAt = new Date(clock.now).toISOString();
      }
      if (fakes.sources !== undefined) {
        fakes.exits?.delete(input.source);
        const keep = handover === true && real.active !== undefined && fakes.sources.has(real.active);
        if (keep) {
          real.pending = input.source;
          real.since = clock.now;
        } else {
          real.active = input.source;
          real.pending = undefined;
          real.lastFrameAt = null;
          real.startedAt = new Date(clock.now).toISOString();
        }
        return Promise.resolve(realStatus());
      }
      return Promise.resolve({ ...pipeline, startedAt, ...inFullOf() });
    },
    setInFull: (_id: string, inFull: boolean) => {
      toldInFull.push(inFull);
      return Promise.resolve(true);
    },
    status: () => {
      if (fakes.transcoderDown?.on === true) {
        return Promise.reject(new Error("transcoder unreachable"));
      }
      if (fakes.sources !== undefined) {
        return Promise.resolve(realStatus());
      }
      const handover = typeof fakes.handover === "object" ? fakes.handover.value : fakes.handover;
      const delivers = fakes.video?.on === true || (pending !== undefined && handover === "delivers");
      const source = pending ?? active;
      if (!delivers) {
        // A handover that brings no video fails, and the transcoder drops it.
        pending = undefined;
      }
      const liveEdge = fakes.liveEdge?.value ?? null;
      const told = inFullOf();
      return Promise.resolve(
        delivers
          ? { ...pipeline, ...told, source, liveEdge, startedAt, lastFrameAt: new Date(clock.now).toISOString() }
          : { ...pipeline, ...told, source, liveEdge, startedAt },
      );
    },
    stop: () => {
      transcoderStops += 1;
      if (fakes.sources !== undefined) {
        real.active = undefined;
        real.pending = undefined;
      }
      return Promise.resolve();
    },
    setStandbys: (_id: string, standbys: StandbySource[]) => {
      if (fakes.transcoderDown?.on === true) {
        return Promise.reject(new Error("transcoder unreachable"));
      }
      const sources = standbys.map((standby) => standby.source);
      readers.push(sources);
      return Promise.resolve(readerStatus(sources));
    },
    // The readers the last `setStandbys` asked for, as they are now.
    standbyStatus: () =>
      fakes.transcoderDown?.on === true
        ? Promise.reject(new Error("transcoder unreachable"))
        : Promise.resolve(readerStatus(readers.at(-1) ?? [])),
  } as unknown as TranscoderClient;
  const netgw = {
    assign: (assignment: PathAssignment) => {
      assigned.push(assignment);
      return Promise.resolve();
    },
    unassign: (ip: string) => {
      unassigned.push(ip);
      return Promise.resolve();
    },
    peers: () => Promise.reject(new Error("no peers")),
  } as unknown as NetgwClient;
  const updates: Record<string, unknown>[] = [];
  let saved: StreamConfig = {
    ...stream,
    ...(fakes.ownEngine !== undefined && { ownEngine: fakes.ownEngine }),
    ...(fakes.savedSession !== undefined && { session: fakes.savedSession }),
    ...(fakes.lastFrameAt !== undefined && { lastFrameAt: fakes.lastFrameAt }),
    ...(fakes.transportFile !== undefined && { transportFile: fakes.transportFile }),
    ...(fakes.name !== undefined && { name: fakes.name }),
  };
  const store = {
    get: () => saved,
    update: (_id: string, patch: Partial<StreamConfig>) => {
      if (fakes.failPathUpdates?.on === true && "path" in patch) {
        return Promise.reject(new Error("disk full"));
      }
      updates.push(patch);
      saved = { ...saved, ...patch };
      return Promise.resolve(saved);
    },
    nameIfUnnamed: (_id: string, name: string) => {
      if (!isUnnamed(saved) || saved.name === name) {
        return Promise.resolve(undefined);
      }
      saved = { ...saved, name };
      return Promise.resolve(saved);
    },
  } as unknown as StreamStore;
  const metrics = new ControllerMetrics(new Registry(), () => ({ streams: [], paths: [] }));
  const instance = new StreamSupervisor(saved, {
    engines,
    ace,
    transcoder,
    netgw,
    store,
    metrics,
    logger: createLogger("test", "silent"),
    settings,
    paths: () => paths,
    ...(fakes.pathAllowed !== undefined && { pathAllowed: fakes.pathAllowed }),
    ...(fakes.policyMoves !== undefined && { policyMoves: fakes.policyMoves }),
    ...(fakes.spareSlots !== undefined && { spareSlots: fakes.spareSlots }),
    ...(fakes.shared !== undefined && { shared: fakes.shared }),
    ...(fakes.standbyStarts !== undefined && { standbyStarts: fakes.standbyStarts }),
    ...(fakes.startHealth !== undefined && {
      opens: opensWith(fakes.startHealth, assigned),
      canaryChecks: () => fakes.canaryChecks?.on !== false,
    }),
    sharedEngines: () => fakes.sharing?.on === true,
    hotStandby: () => fakes.hotStandby?.on === true,
    pagePlays: () => fakes.pagePlays?.on === true,
    favouritePath: () => fakes.favourite?.path ?? null,
    standby: { ...DEFAULT_STANDBY_SETTINGS, ...fakes.standby },
    viewers: () => fakes.viewers ?? 0,
    pathLoad: () => new Map(),
    now: () => clock.now,
    sleep: async (ms) => {
      await fakes.hold?.sleep;
      clock.now += ms;
    },
  });
  return {
    instance,
    assigned,
    assignedWhenReady,
    unassigned,
    removed,
    restarted,
    ended,
    revived,
    clock,
    stopped,
    events,
    handovers,
    sessions: () => sessions,
    transcoderStarts,
    toldInFull,
    transcoderStops: () => transcoderStops,
    creates: () => creates,
    readers,
    updates,
    transportFileAsks,
    contentNameAsks,
    fileOpens,
    store,
    saved: () => saved,
    real,
    metrics,
  };
}

/** The stream data counted for the stream's sessions, by direction (see `SessionBytes`). */
async function sessionBytes(fake: { metrics: ControllerMetrics }): Promise<Record<string, number>> {
  const { values } = await fake.metrics.sessionBytes.get();
  return Object.fromEntries(
    values.map(({ labels, value }) => [(labels as { direction?: string }).direction ?? "", value]),
  );
}

/** The stream's recoveries that brought video back, by the step that counted (see `RecoverySteps`). */
async function succeeded(fake: { metrics: ControllerMetrics }): Promise<Record<string, number>> {
  const { values } = await fake.metrics.recoveriesSucceeded.get();
  return Object.fromEntries(
    values
      .filter(({ value }) => value > 0)
      .map(({ labels, value }) => [String((labels as Record<string, unknown>)["action"]), value]),
  );
}

/** The starts timed so far (see `StartClock`), by where the first video came from: how many, and their seconds in all. */
async function timedStarts(fake: { metrics: ControllerMetrics }): Promise<Record<string, [number, number]>> {
  const { values } = await fake.metrics.streamStarts.get();
  const of = (suffix: string, from: string): number =>
    values.find(({ metricName, labels }) => metricName?.endsWith(suffix) === true && labels.from === from)?.value ?? 0;
  return Object.fromEntries(
    ["own", "standby"]
      .filter((from) => of("_count", from) > 0)
      .map((from) => [from, [of("_count", from), of("_sum", from)]]),
  );
}

test("times the stream's start, from its first check to its first video", async () => {
  const fake = supervisor([direct], { sources: new Set([`${engine.baseUrl}/play`]) });
  await fake.instance.tick();
  fake.clock.now += 7000;
  await fake.instance.tick();
  expect(fake.instance.view().state).toBe("playing");
  expect(await timedStarts(fake)).toEqual({ own: [1, 7] });
  // Only its first video: what follows is recovery.
  fake.clock.now += 60_000;
  await fake.instance.tick();
  expect(await timedStarts(fake)).toEqual({ own: [1, 7] });
});

test("gives an engine a path at start when the gateway's paths are known", async () => {
  const { instance, assigned } = supervisor([direct]);
  await instance.tick();
  expect(assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
  expect(instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);
  expect(instance.settled).toBe(true);

  // Later ticks don't assign it again; the orchestrator re-sends it with the full list.
  await instance.tick();
  expect(assigned).toHaveLength(1);
});

test("gives a starting engine its path before its API answers", async () => {
  // The gateway blocks an engine without a path, and a real engine's API only answers once its
  // first DNS lookups are done: assigning the path after that made every start wait them out.
  const { instance, assignedWhenReady } = supervisor([direct]);
  await instance.tick();
  expect(assignedWhenReady).toEqual([[{ ip: engine.ip, path: "direct" }]]);
});

test("keeps the transport file of what it plays, from the engine it plays from", async () => {
  const infohash = "c".repeat(40);
  const fake = supervisor([direct], { video: { on: true }, infohash });
  await fake.instance.tick();
  await fake.instance.tick();
  // The file is asked for in the background.
  await setImmediate();
  expect(fake.transportFileAsks).toEqual([{ baseUrl: engine.baseUrl, infohash }]);
  expect(fake.saved().transportFile).toMatchObject({ infohash, data: "QWNlU3RyZWFtVHJhbnNwb3J0AAI=" });

  // The stream has it now: it shows, and the next polls ask for nothing.
  expect(fake.instance.view().transportFileKeptAt).toBe(fake.saved().transportFile?.keptAt);
  await fake.instance.tick();
  await setImmediate();
  expect(fake.transportFileAsks).toHaveLength(1);
});

test("counts the stream data of the session it opened from the session's start", async () => {
  const totals = new Map<string, { downloaded: number; uploaded: number }>();
  const fake = supervisor([direct], { video: { on: true }, totals });
  await fake.instance.tick();
  expect(await sessionBytes(fake)).toEqual({ down: 0, up: 0 });
  // The first check after the start sees what the session got since it opened.
  totals.set(`${engine.baseUrl}/stat`, { downloaded: 12_000_000, uploaded: 0 });
  await fake.instance.tick();
  expect(await sessionBytes(fake)).toEqual({ down: 12_000_000, up: 0 });
  totals.set(`${engine.baseUrl}/stat`, { downloaded: 13_000_000, uploaded: 65_536 });
  await fake.instance.tick();
  expect(await sessionBytes(fake)).toEqual({ down: 13_000_000, up: 65_536 });
  expect(fake.instance.view().engineStatus).toBe("dl");
});

test("keeps what the engine it plays from says of its cache, for the metrics", async () => {
  const diskCache = { activeBytes: 40_000_000, inactiveBytes: 0, limitBytes: 67_108_864, freeBytes: 9_000_000_000 };
  const diskCaches = new Map<string, EngineDiskCache>();
  const fake = supervisor([direct], { video: { on: true }, diskCaches });
  await fake.instance.tick();
  expect(fake.metrics.engineDiskCaches.of(engine.name)).toBeUndefined();
  diskCaches.set(`${engine.baseUrl}/stat`, diskCache);
  await fake.instance.tick();
  expect(fake.metrics.engineDiskCaches.of(engine.name)).toEqual(diskCache);
});

test("names a stream added without a name after its broadcast, from the engine it plays from", async () => {
  const infohash = "c".repeat(40);
  const fake = supervisor([direct], { video: { on: true }, infohash, name: defaultStreamName(stream.aceId) });
  await fake.instance.tick();
  await fake.instance.tick();
  // The title is asked for in the background.
  await setImmediate();
  expect(fake.contentNameAsks).toEqual([{ baseUrl: engine.baseUrl, infohash }]);
  expect(fake.saved().name).toBe("Channel One HD");
  // The API, the UI, the IPTV playlist and the metrics show the name the stream has now.
  expect(fake.instance.view().name).toBe("Channel One HD");
  await fake.instance.tick();
  await setImmediate();
  expect(fake.contentNameAsks).toHaveLength(1);
});

test("takes the title an earlier run of the stream gave it, without asking for it", async () => {
  const fake = supervisor([direct], {
    video: { on: true },
    infohash: "c".repeat(40),
    name: defaultStreamName(stream.aceId),
  });
  // The run before the stream was disabled and enabled again named it after this run began.
  await fake.store.update(stream.id, { name: "Channel One HD" });
  await fake.instance.tick();
  await fake.instance.tick();
  await setImmediate();
  expect(fake.instance.view().name).toBe("Channel One HD");
  expect(fake.contentNameAsks).toEqual([]);
});

test("never asks for the title of a stream that has a name", async () => {
  const fake = supervisor([direct], { video: { on: true }, infohash: "c".repeat(40) });
  await fake.instance.tick();
  await fake.instance.tick();
  await setImmediate();
  expect(fake.contentNameAsks).toEqual([]);
  expect(fake.instance.view().name).toBe("Test");
});

test("assigns a path once the gateway's paths are known, when the stream started without them", async () => {
  const paths: PathStatus[] = [];
  const { instance, assigned } = supervisor(paths);
  await instance.tick();
  expect(assigned).toEqual([]);
  expect(instance.assignments()).toEqual([]);

  // The gateway is back: without a path, it would keep blocking the engine.
  paths.push(direct);
  await instance.tick();
  expect(assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
  expect(instance.path).toBe("direct");
});

test("waits without restarting anything while no path is up, then gives the engine time to start", async () => {
  const paths: PathStatus[] = [];
  const { instance, assigned, restarted, clock } = supervisor(paths);
  // The gateway's paths are unknown while the stream starts, so its engine has no path yet.
  await instance.tick();
  paths.push({ ...direct, up: false });
  clock.now += settings.startupGraceMs + 1000;
  await instance.tick();
  await instance.tick();
  expect(assigned).toEqual([]);
  expect(restarted).toEqual([]);
  expect(instance.view()).toMatchObject({ state: "stalled", message: "no network path is up; waiting for one" });

  // A path comes up: the engine was cut off until now, so it gets the startup grace again instead
  // of being restarted straight away for having shown no video.
  paths[0] = direct;
  await instance.tick();
  expect(assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
  expect(instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
});

test("stops sending the address of an engine that was replaced", async () => {
  const replacement: EngineHandle = { ...engine, containerId: "c2", generation: 2, ip: "172.31.250.11" };
  const { instance, assigned, unassigned, clock } = supervisor([direct], {
    created: [engine, replacement],
    failFirstSession: true,
  });
  await instance.tick();
  expect(instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);

  // The engine died before playing; the next start gets a new engine on a new address.
  clock.now += 60_000;
  await instance.tick();

  expect(assigned.at(-1)).toEqual({ ip: replacement.ip, path: "direct" });
  expect(unassigned).toEqual([engine.ip]);
  expect(instance.assignments()).toEqual([{ ip: replacement.ip, path: "direct" }]);
});

describe("a manual restart of a stream that has no session", () => {
  const SHORT = 1000;

  test("starts it at once instead of when the ladder's wait is over", async () => {
    const fake = supervisor([direct], { failFirstSession: true });
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "error", message: "engine died" });

    // Without a restart, the next start waits for the ladder.
    fake.clock.now += SHORT / 2;
    await fake.instance.tick();
    expect(fake.sessions()).toBe(1);

    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.sessions()).toBe(2);
    expect(fake.instance.view()).toMatchObject({ state: "starting", message: "opening stream", recoveries: 0 });
    expect(fake.restarted).toEqual([]);
  });

  test("starts a stream whose engine could not start at once", async () => {
    const failEngineStarts = { on: true };
    const fake = supervisor([direct], { failEngineStarts });
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "error", message: "docker said no" });
    failEngineStarts.on = false;
    fake.clock.now += SHORT / 2;
    await fake.instance.tick();
    expect(fake.creates()).toBe(1);

    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.creates()).toBe(2);
    expect(fake.sessions()).toBe(1);
    expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
  });

  test("starts the ladder's waits over", async () => {
    const failEngineStarts = { on: true };
    const fake = supervisor([direct], { failEngineStarts });
    // Three failed starts: the next one would wait four times the first delay.
    for (const wait of [0, 1001, 2001]) {
      fake.clock.now += wait;
      await fake.instance.tick();
    }
    expect(fake.creates()).toBe(3);
    fake.clock.now += 1001;
    await fake.instance.tick();
    expect(fake.creates()).toBe(3);

    // It fails again, but the waits count from this try on: the first delay again.
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.creates()).toBe(4);
    fake.clock.now += 1001;
    await fake.instance.tick();
    expect(fake.creates()).toBe(5);
  });

  test("tries only once per request", async () => {
    const failEngineStarts = { on: true };
    const fake = supervisor([direct], { failEngineStarts });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.creates()).toBe(2);
    // That start failed too: the ladder's wait applies again.
    fake.clock.now += SHORT / 2;
    await fake.instance.tick();
    expect(fake.creates()).toBe(2);
  });

  test("a request before the first check doesn't restart the engine it starts", async () => {
    const fake = supervisor([direct], { video: { on: true } });
    fake.instance.requestRestart();
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.creates()).toBe(1);
    expect(fake.restarted).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a request while it starts, and it starts, doesn't restart the engine it started", async () => {
    const { promise: sessionGate, resolve: open } = Promise.withResolvers<undefined>();
    const fake = supervisor([direct], { video: { on: true }, sessionGate });
    const starting = fake.instance.tick();
    await setImmediate();
    fake.instance.requestRestart();
    open(undefined);
    await starting;
    await fake.instance.tick();
    expect(fake.creates()).toBe(1);
    expect(fake.restarted).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a request while it starts, and it fails, starts it again at once", async () => {
    const { promise: sessionGate, resolve: open } = Promise.withResolvers<undefined>();
    const fake = supervisor([direct], { failFirstSession: true, sessionGate });
    const starting = fake.instance.tick();
    await setImmediate();
    fake.instance.requestRestart();
    open(undefined);
    await starting;
    expect(fake.instance.view().state).toBe("error");
    fake.clock.now += SHORT / 2;
    await fake.instance.tick();
    expect(fake.sessions()).toBe(2);
    expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
  });

  test("a request while no path is up waits for one, and doesn't restart the engine that starts then", async () => {
    const paths: PathStatus[] = [{ ...direct, up: false }];
    const fake = supervisor(paths, { video: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.creates()).toBe(0);
    expect(fake.instance.view().state).toBe("stalled");

    paths[0] = direct;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.creates()).toBe(1);
    expect(fake.restarted).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a stream that has a session restarts as before", async () => {
    const fake = supervisor([direct], { video: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toEqual([engine.containerId]);
    // The engine's run ends with the reason the stream gives for the step.
    expect(fake.ended).toEqual([`${engine.containerId} restart: manual restart`]);
    expect(fake.instance.view()).toMatchObject({ message: "manual restart; restart engine", recoveries: 1 });
  });
});

describe("recoveries that brought video back", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };

  /** A stream that played, then stalled: its ladder took `steps` steps that brought no video. */
  async function stalled(steps: number, fakes: Fakes = {}, paths: PathStatus[] = [direct]) {
    const video = { on: true };
    const fake = supervisor(paths, { video, ...fakes });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    video.on = false;
    for (let step = 0; step < steps; step += 1) {
      fake.clock.now += settings.startupGraceMs + 1000;
      await fake.instance.tick();
    }
    expect(fake.instance.view().recoveries).toBe(steps);
    return { ...fake, video };
  }

  test("counts one recovery once the stream plays again, under the last step, not the steps tried before", async () => {
    // The pipeline twice, then the engine.
    const fake = await stalled(3);
    expect(fake.instance.view()).toMatchObject({ state: "recovering", message: "no video after 61s; restart engine" });
    // The restarted engine's run ends with what the stream recovers from.
    expect(fake.ended).toEqual([`${engine.containerId} restart: no video after 61s`]);
    expect(await succeeded(fake)).toEqual({});

    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 3 });
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });

    // It plays on: nothing more to count.
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });

    // The next outage counts by itself.
    fake.video.on = false;
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.view().recoveries).toBe(4);
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1, "restart-pipeline": 1 });
  });

  test("a stream that waits for its broadcast counts its tries as attempts, and one recovery once it is back", async () => {
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = await stalled(0, { liveEdge });
    for (let second = 0; second <= 240; second += 1) {
      fake.clock.now += 1000;
      liveEdge.value = stale(fake.clock.now);
      await fake.instance.tick();
    }
    expect(fake.instance.view().state).toBe("stale-source");
    expect(fake.instance.view().recoveries).toBe(5);
    expect(await succeeded(fake)).toEqual({});

    liveEdge.value = {
      state: "live",
      staleBecause: null,
      edgeAt: null,
      advancedAt: null,
      quietSince: null,
      behindSeconds: 0,
    };
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });
  });

  test("a restart by hand of a stream that doesn't play counts once it plays again", async () => {
    const fake = await stalled(1);
    fake.video.on = true;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ message: "manual restart; restart engine", recoveries: 2 });
    expect(await succeeded(fake)).toEqual({});
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });
  });

  test("a restart by hand of a stream that plays is only an attempt", async () => {
    const fake = await stalled(0);
    fake.video.on = true;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ message: "manual restart; restart engine", recoveries: 1 });
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({});
  });

  test("starts both counters at zero for every step, under the stream's id, before its first check", async () => {
    const fake = supervisor([direct]);
    const zero = ["restart-pipeline", "restart-engine", "switch-path", "failover"].map((action) => ({
      labels: { stream: "s1", action },
      value: 0,
    }));
    for (const counter of [fake.metrics.recoveries, fake.metrics.recoveriesSucceeded]) {
      const { values } = await counter.get();
      expect(values.map(({ labels, value }) => ({ labels, value }))).toEqual(zero);
    }
  });

  test("a restart by hand whose transcoder can't start leaves the credit with the step before it", async () => {
    const transcoderStartFails = { left: 0 };
    const fake = await stalled(1, { sessionIds: true, transcoderStartFails });
    transcoderStartFails.left = 1;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "stalled", recoveries: 2 });
    expect(fake.instance.view().message).toMatch(/^restart engine failed: transcoder said no/);

    // The transcoder still reads the session of the pipeline the first step started, not the one
    // the restart opened: the video that comes is not the restart's.
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({ "restart-pipeline": 1 });
  });

  test("a stream that starts, even after failed starts, recovered nothing", async () => {
    const video = { on: true };
    const fake = supervisor([direct], { failFirstSession: true, video });
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("error");
    fake.clock.now += settings.recoveryBaseDelayMs;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(await succeeded(fake)).toEqual({});
  });

  test("a step that fails after it stopped the session counts once the start that follows brings video", async () => {
    const hold: Hold = {};
    const fake = await stalled(0, { hold });
    const refused = Promise.reject(new Error("engine said no"));
    refused.catch(() => undefined);
    hold.session = refused;
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "stalled", recoveries: 1 });
    expect(fake.instance.view().message).toMatch(/^restart pipeline failed/);

    // The start after the ladder's wait opens the session the step could not.
    hold.session = undefined;
    fake.video.on = true;
    fake.clock.now += settings.recoveryBaseDelayMs;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 1 });
    expect(await succeeded(fake)).toEqual({ "restart-pipeline": 1 });
  });

  test("a path switch that brings no video leaves the credit with the step before it", async () => {
    const fake = await stalled(3, { created: [engine, own(2)], handover: "stops" }, [direct, vpn]);
    // Past the time a stream stays on a path, so the ladder's fourth step is a path switch.
    fake.clock.now += settings.pathMinDwellMs;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([play(own(2))]);
    expect(fake.instance.view()).toMatchObject({ state: "stalled", path: "direct", recoveries: 4 });
    expect(fake.instance.view().message).toMatch(/^switch path failed/);

    // The engine the third step restarted delivers after all: the stream never left it.
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct", engine: { name: engine.name } });
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });
  });

  test("a path switch that works counts as the path switch", async () => {
    const fake = await stalled(3, { created: [engine, own(2)], handover: "delivers" }, [direct, vpn]);
    fake.clock.now += settings.pathMinDwellMs;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ path: "wg:a", recoveries: 4 });
    expect(await succeeded(fake)).toEqual({});
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({ "switch-path": 1 });
  });
});

const iso = (ms: number): string => new Date(ms).toISOString();

/** The last frame times a supervisor saved to the store, in order. */
const frameSaves = (updates: Record<string, unknown>[]): unknown[] =>
  updates.filter((update) => "lastFrameAt" in update).map((update) => update["lastFrameAt"]);

describe("the time of a stream's last video", () => {
  test("stays while recovery starts the pipeline over, until new video comes", async () => {
    const sources = new Set([session.playbackUrl]);
    const { instance, clock, real, transcoderStarts } = supervisor([direct], { sources });
    await instance.tick();
    await instance.tick();
    const played = iso(clock.now);
    expect(instance.view()).toMatchObject({ state: "playing", lastFrameAt: played });

    // The video stops, and recovery starts the pipeline over. The new pipeline has no frame yet,
    // which used to show as a stream that never played.
    sources.clear();
    clock.now += settings.stallAfterMs + 1000;
    await instance.tick();
    expect(transcoderStarts).toHaveLength(2);
    expect(real.lastFrameAt).toBeNull();
    expect(instance.view()).toMatchObject({ state: "recovering", lastFrameAt: played });

    sources.add(session.playbackUrl);
    clock.now += 5000;
    await instance.tick();
    expect(instance.view()).toMatchObject({ state: "playing", lastFrameAt: iso(clock.now) });
  });

  test("is saved once a minute while the stream plays, and when it stops", async () => {
    const { instance, clock, updates, saved } = supervisor([direct], { video: { on: true } });
    await instance.tick();
    expect(frameSaves(updates)).toEqual([]);
    // The first video is saved at once: a stream that played is never one that never did.
    await instance.tick();
    const first = iso(clock.now);
    expect(frameSaves(updates)).toEqual([first]);

    for (let second = 1; second < 60; second += 1) {
      clock.now += 1000;
      await instance.tick();
    }
    expect(frameSaves(updates)).toEqual([first]);
    clock.now += 1000;
    await instance.tick();
    expect(frameSaves(updates)).toEqual([first, iso(clock.now)]);

    // Stopping doesn't wait for the minute to pass. A stopping controller saves what the last
    // check saw, without asking the transcoder again: the stream plays on without it.
    clock.now += 5000;
    await instance.tick();
    const checked = iso(clock.now);
    clock.now += 1500;
    await instance.stop(false);
    expect(frameSaves(updates)).toEqual([first, iso(clock.now - 6500), checked]);
    expect(saved().lastFrameAt).toBe(checked);
  });

  test("is not saved again while no new video comes", async () => {
    const video = { on: true };
    const { instance, clock, updates } = supervisor([direct], { video });
    await instance.tick();
    await instance.tick();
    video.on = false;
    for (let minute = 0; minute < 3; minute += 1) {
      clock.now += 61_000;
      await instance.tick();
    }
    await instance.stop(false);
    expect(frameSaves(updates)).toHaveLength(1);
  });

  test("counts the frames that came after the last check, when the stream is removed or disabled", async () => {
    const { instance, clock, saved } = supervisor([direct], { video: { on: true } });
    await instance.tick();
    await instance.tick();
    // The pipeline went on for a while after the last check.
    clock.now += 30_000;
    await instance.stop(true);
    expect(saved().lastFrameAt).toBe(iso(clock.now));
    expect(instance.view()).toMatchObject({ state: "stopped", lastFrameAt: iso(clock.now) });
  });

  test("starts from the saved one, and a change of the config keeps the newer of the two", async () => {
    const before = iso(500);
    const { instance, clock, saved } = supervisor([direct], { video: { on: true }, lastFrameAt: before });
    // The stream played in an earlier run and has no video yet in this one.
    await instance.tick();
    expect(instance.view().lastFrameAt).toBe(before);
    await instance.tick();
    const played = iso(clock.now);
    expect(instance.view().lastFrameAt).toBe(played);

    clock.now += 1000;
    // A rename comes with the stored config, whose frame time is the one last saved.
    instance.updateConfig({ ...saved(), name: "Renamed", lastFrameAt: before });
    expect(instance.view()).toMatchObject({ name: "Renamed", lastFrameAt: played });
  });
});

describe("taking over engines after a controller restart", () => {
  const newer: EngineHandle = { ...engine, containerId: "c2", name: "aceswarm-engine-s1-2", generation: 2 };

  test("takes over the engine the stream played from, not a newer one a failed move left", async () => {
    const fake = supervisor([direct], { found: [newer, engine], ownEngine: engine.name });
    await fake.instance.tick();
    expect(fake.revived).toEqual([engine.containerId]);
    expect(fake.removed).toEqual([newer.containerId]);
    expect(fake.instance.view().engine?.name).toBe(engine.name);
  });

  test("takes over the newest engine when it doesn't know which one the stream played from", async () => {
    const fake = supervisor([direct], { found: [newer, engine] });
    await fake.instance.tick();
    expect(fake.revived).toEqual([newer.containerId]);
    expect(fake.removed).toEqual([engine.containerId]);
    expect(fake.updates).toContainEqual({ ownEngine: newer.name });
  });
});

describe("taking over the playback after a controller restart", () => {
  const restarted = { found: [engine], ownEngine: engine.name, savedSession: session };

  test("takes over the session and the ffmpeg reading it, so the picture never stops", async () => {
    const fake = supervisor([direct], { ...restarted, video: { on: true } });
    await fake.instance.tick();
    expect(fake.sessions()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);
    expect(fake.stopped).toEqual([]);
    expect(fake.saved().session).toEqual(session);

    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(fake.sessions()).toBe(0);
    // It did not start: its ffmpeg began before this run.
    expect(await timedStarts(fake)).toEqual({});
  });

  test("counts its session's stream data from the first check, not what the previous run counted", async () => {
    const totals = new Map([[session.statUrl, { downloaded: 900_000_000, uploaded: 0 }]]);
    const fake = supervisor([direct], { ...restarted, video: { on: true }, totals });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(await sessionBytes(fake)).toEqual({ down: 0, up: 0 });
    totals.set(session.statUrl, { downloaded: 901_000_000, uploaded: 0 });
    await fake.instance.tick();
    expect(await sessionBytes(fake)).toEqual({ down: 1_000_000, up: 0 });
  });

  test("on a shared engine too", async () => {
    const shared: EngineHandle = { ...engine, containerId: "shared-1", streamId: "", sharedPath: "direct" };
    const pool = {
      acquire: () => Promise.resolve(shared),
      isCurrent: () => true,
      release: () => Promise.resolve(),
    } as unknown as SharedEngines;
    const fake = supervisor([direct], { savedSession: session, shared: pool, sharing: { on: true } });
    await fake.instance.tick();
    expect(fake.sessions()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);
  });

  test("counts health from when that playback started, without a new startup grace", async () => {
    // The ffmpeg it took over never showed video.
    const fake = supervisor([direct], restarted);
    fake.clock.now = Date.parse(pipeline.startedAt) + settings.startupGraceMs + 1000;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("recovering");
  });

  test("starts the stream when the transcoder reads another source, and stops the old session", async () => {
    const old = { ...session, playbackUrl: `${engine.baseUrl}/old`, commandUrl: `${engine.baseUrl}/old-cmd` };
    const fake = supervisor([direct], { ...restarted, savedSession: old });
    await fake.instance.tick();
    expect(fake.stopped).toEqual([old.commandUrl]);
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play`]);
    expect(fake.saved().session?.playbackUrl).toBe(`${engine.baseUrl}/play`);
  });

  test("starts the stream when the previous run stopped in the middle of a move", async () => {
    const old = { ...session, playbackUrl: `${engine.baseUrl}/old`, commandUrl: `${engine.baseUrl}/old-cmd` };
    const fake = supervisor([direct], { ...restarted, savedSession: old, sources: new Set([old.playbackUrl]) });
    // The transcoder plays from the saved session, and still waits for video from another engine,
    // which it would cut over to.
    fake.real.active = old.playbackUrl;
    fake.real.pending = "http://172.31.250.77:6878/play";
    fake.real.since = fake.clock.now;
    await fake.instance.tick();
    expect(fake.stopped).toEqual([old.commandUrl]);
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play`]);
    expect(fake.real.pending).toBeUndefined();
  });

  test("tries again once the transcoder answers, rather than starting the stream while it can't be reached", async () => {
    const transcoderDown = { on: true };
    const fake = supervisor([direct], { ...restarted, video: { on: true }, transcoderDown });
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("error");
    expect(fake.sessions()).toBe(0);
    expect(fake.stopped).toEqual([]);
    expect(fake.saved().session).toEqual(session);

    transcoderDown.on = false;
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(fake.sessions()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);
    expect(fake.stopped).toEqual([]);
  });

  test("starts the stream when the engine no longer knows the session", async () => {
    const fake = supervisor([direct], { ...restarted, sessionsForgotten: { on: true } });
    await fake.instance.tick();
    expect(fake.stopped).toEqual([]);
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toHaveLength(1);
  });

  test("starts the stream when the engine came back on another address", async () => {
    const moved: EngineHandle = { ...engine, ip: "172.31.250.99", baseUrl: "http://172.31.250.99:6878" };
    const fake = supervisor([direct], { ...restarted, reviveAs: new Map([[engine.containerId, moved]]) });
    await fake.instance.tick();
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toEqual([`${moved.baseUrl}/play`]);
    // Whatever engine has its old address now, it shouldn't pull the stream for nobody.
    expect(fake.stopped).toEqual([session.commandUrl]);
    expect(fake.saved().session?.playbackUrl).toBe(`${moved.baseUrl}/play`);
  });

  test("forgets the session once it stops, and remembers the next one", async () => {
    const fake = supervisor([direct], { ...restarted, video: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.updates).toContainEqual({ session: null });
    expect(fake.saved().session).toEqual(session);
    expect(fake.sessions()).toBe(1);
  });
});

test("shutting down waits only a moment for a step in progress", async () => {
  const fake = supervisor([direct], { hangSessions: true });
  fake.instance.start();
  // The first tick starts the engine, then waits forever for its session.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = Date.now();
  await fake.instance.stop(false, 50);
  expect(Date.now() - started).toBeLessThan(1000);
});

describe("starting behind the stream's previous run", () => {
  test("does nothing until that run is gone, and says what it waits for", async () => {
    const fake = supervisor([direct], { video: { on: true } });
    const previous = Promise.withResolvers<undefined>();
    fake.instance.start(previous.promise);
    expect(fake.instance.view()).toMatchObject({ state: "starting", message: "waiting for the previous run to stop" });
    // It has no engine to assign yet, so the others needn't wait for it.
    expect(fake.instance.settled).toBe(true);
    expect(fake.instance.triedEngine).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.creates()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);

    previous.resolve(undefined);
    await vi.waitFor(() => {
      expect(fake.transcoderStarts).toHaveLength(1);
    });
    expect(fake.creates()).toBe(1);
    await fake.instance.stop(true);
  });

  test("starts when that run's teardown failed", async () => {
    const fake = supervisor([direct], { video: { on: true } });
    fake.instance.start(Promise.reject(new Error("docker said no")));
    await vi.waitFor(() => {
      expect(fake.transcoderStarts).toHaveLength(1);
    });
    await fake.instance.stop(true);
    // Its engines go because the stream stopped.
    expect(fake.ended).toEqual(["all stopped"]);
  });

  test("stopped meanwhile, it starts nothing and is torn down once that run is gone", async () => {
    const fake = supervisor([direct]);
    const previous = Promise.withResolvers<undefined>();
    fake.instance.start(previous.promise);
    let stopped = false;
    const stopping = fake.instance.stop(true).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stopped).toBe(false);

    previous.resolve(undefined);
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.creates()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);
    expect(fake.instance.view().state).toBe("stopped");
  });
});

describe("moving a stream to another path", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const replacement: EngineHandle = {
    ...engine,
    containerId: "c2",
    name: "aceswarm-engine-s1-2",
    generation: 2,
    ip: "172.31.250.11",
    baseUrl: "http://172.31.250.11:6878",
  };

  /** Starts the stream on the direct path, then takes that path down while no video arrives. */
  async function moveOffDirect(fakes: Fakes) {
    const paths = [direct, vpn];
    const fake = supervisor(paths, { created: [engine, replacement], ...fakes });
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    return { ...fake, paths };
  }

  /** Ticks until the stream tried to move `count` times in all. */
  async function untilMoves(fake: Awaited<ReturnType<typeof moveOffDirect>>, count: number) {
    for (let tick = 0; tick < 100 && fake.handovers.length < count; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    expect(fake.handovers).toHaveLength(count);
  }

  test("keeps the engine it started when the new path brings no video, and tries again on it", async () => {
    const video = { on: false };
    const fake = await moveOffDirect({ handover: "stops", video });
    const { instance, assigned, assignedWhenReady, removed, handovers } = fake;
    expect(assigned.at(-1)).toEqual({ ip: replacement.ip, path: "wg:a" });
    expect(removed).toEqual([]);
    // The kept engine stays on its path, so it keeps its peers.
    expect(instance.assignments()).toEqual([
      { ip: engine.ip, path: "direct" },
      { ip: replacement.ip, path: "wg:a" },
    ]);
    expect(instance.path).toBe("direct");
    expect(handovers).toEqual([`${replacement.baseUrl}/play`]);
    // Both the start and the move told the transcoder that the stream doesn't run in full.
    expect(fake.toldInFull).toEqual([false, false]);
    // The metrics label it as kept, on the path it is on.
    expect(instance.engines.kept).toEqual({ engine: replacement.name, path: "wg:a" });

    await untilMoves(fake, 2);
    // No new engine: the same one, and the session it opened there, which the engine still knows.
    expect(assignedWhenReady).toHaveLength(2);
    expect(fake.revived).toEqual([replacement.containerId]);
    expect(fake.sessions()).toBe(2);
    expect(handovers).toEqual([`${replacement.baseUrl}/play`, `${replacement.baseUrl}/play`]);
    expect(removed).toEqual([]);
  });

  test("moves to the kept engine once it delivers, and remembers it", async () => {
    const handover: { value: "delivers" | "stops" } = { value: "stops" };
    const fake = await moveOffDirect({ handover, video: { on: false } });
    handover.value = "delivers";
    await untilMoves(fake, 2);
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
    expect(fake.removed).toEqual([engine.containerId]);
    // The engine it left goes because the stream moved.
    expect(fake.ended).toEqual([`${engine.containerId} moved`]);
    expect(fake.instance.assignments()).toEqual([{ ip: replacement.ip, path: "wg:a" }]);
    expect(fake.updates).toContainEqual({ ownEngine: replacement.name });
    expect(fake.assignedWhenReady).toHaveLength(2);
  });

  test("counts the stream data of the session a move opened from its start, and of the kept engine's from its first check", async () => {
    const stat = `${replacement.baseUrl}/stat`;
    const totals = new Map([[stat, { downloaded: 40_000_000, uploaded: 0 }]]);
    const handover: { value: "delivers" | "stops" } = { value: "stops" };
    const fake = await moveOffDirect({ handover, video: { on: false }, totals });
    // The kept engine's session downloaded on its own while the stream stayed where it was.
    handover.value = "delivers";
    await untilMoves(fake, 2);
    expect(fake.instance.path).toBe("wg:a");
    await fake.instance.tick();
    totals.set(stat, { downloaded: 41_000_000, uploaded: 0 });
    await fake.instance.tick();
    expect(await sessionBytes(fake)).toEqual({ down: 1_000_000, up: 0 });
  });

  test("counts the stream data of the session a move opened from its start", async () => {
    const totals = new Map([[`${replacement.baseUrl}/stat`, { downloaded: 5_000_000, uploaded: 0 }]]);
    const fake = await moveOffDirect({ handover: "delivers", video: { on: false }, totals });
    await untilMoves(fake, 1);
    expect(fake.instance.path).toBe("wg:a");
    await fake.instance.tick();
    expect(await sessionBytes(fake)).toEqual({ down: 5_000_000, up: 0 });
  });

  test("removes the kept engine after its third failed move, and the next try starts a new one", async () => {
    const third: EngineHandle = { ...replacement, containerId: "c3", ip: "172.31.250.12", baseUrl: "http://third:1" };
    const fake = await moveOffDirect({
      handover: "stops",
      video: { on: false },
      created: [engine, replacement, third],
    });
    await untilMoves(fake, 3);
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.ended).toEqual([`${replacement.containerId} move-failed`]);
    expect(fake.unassigned).toEqual([replacement.ip]);
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);

    await untilMoves(fake, 4);
    expect(fake.assignedWhenReady).toHaveLength(3);
    expect(fake.handovers.at(-1)).toBe(`${third.baseUrl}/play`);
  });

  test("opens a new session on the kept engine when the engine no longer knows the old one", async () => {
    const sessionsForgotten = { on: true };
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, sessionsForgotten });
    await untilMoves(fake, 2);
    expect(fake.sessions()).toBe(3);
    expect(fake.stopped).toContain(`${replacement.baseUrl}/cmd`);
    expect(fake.assignedWhenReady).toHaveLength(2);
  });

  test("starts a new engine when the kept one is gone", async () => {
    const third: EngineHandle = { ...replacement, containerId: "c3", ip: "172.31.250.12", baseUrl: "http://third:1" };
    const gone = new Set([replacement.containerId]);
    const fake = await moveOffDirect({
      handover: "stops",
      video: { on: false },
      created: [engine, replacement, third],
      gone,
    });
    await untilMoves(fake, 2);
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.assignedWhenReady).toHaveLength(3);
    expect(fake.handovers.at(-1)).toBe(`${third.baseUrl}/play`);
  });

  test("an engine restart in place keeps the kept engine's path", async () => {
    const fake = await moveOffDirect({ handover: "stops", video: { on: false } });
    // The direct path is back: no path move, so the ladder restarts the engine in place.
    fake.paths[0] = direct;
    for (let tick = 0; tick < 100 && fake.restarted.length === 0; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    expect(fake.restarted).toEqual([engine.containerId]);
    expect(fake.instance.assignments()).toContainEqual({ ip: replacement.ip, path: "wg:a" });
  });

  test("a new start of the stream removes the kept engine as the engine of a failed move", async () => {
    const hold: Hold = {};
    const found: EngineHandle[] = [];
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, hold, found });
    expect(fake.instance.engines.kept?.engine).toBe(replacement.name);
    found.push(engine, replacement);

    // The next step stops the stream's session and cannot open another: the stream starts over.
    const refused = Promise.reject(new Error("engine said no"));
    refused.catch(() => undefined);
    hold.session = refused;
    fake.paths[0] = direct;
    for (let tick = 0; tick < 100 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }

    // The start takes over the engine the stream had, and the other one goes.
    expect(fake.ended).toEqual([`${replacement.containerId} move-failed: the stream took over another of its engines`]);
    expect(fake.instance.engines.kept).toBeUndefined();
  });

  test("removes the engine it started, as before, while every slot for kept engines is taken", async () => {
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, spareSlots: new MoveSlots(0) });
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);
  });

  test("a kept engine holds its slot until it goes", async () => {
    const spareSlots = new MoveSlots(1);
    const video = { on: false };
    const fake = await moveOffDirect({ handover: "stops", video, spareSlots });
    await untilMoves(fake, 2);
    // Trying it again needs no second slot.
    expect(fake.removed).toEqual([]);
    expect(spareSlots.tryTake()).toBe(false);

    video.on = true;
    await fake.instance.tick();
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.ended).toEqual([`${replacement.containerId} move-failed: the stream plays again without it`]);
    expect(spareSlots.tryTake()).toBe(true);
  });

  test("moves to the kept engine once its video arrives after the move gave up", async () => {
    // The direct path dies, so its engine delivers nothing and the old ffmpeg has exited: with no
    // picture to keep, the new engine becomes the transcoder's only source, and it goes on reading it.
    const spareSlots = new MoveSlots(1);
    const sources = new Set([`${engine.baseUrl}/play`]);
    const paths = [direct, vpn];
    const fake = supervisor(paths, { created: [engine, replacement], sources, spareSlots });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    paths[0] = { ...direct, up: false };
    sources.clear();
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`]);
    expect(fake.real.active).toBe(`${replacement.baseUrl}/play`);
    expect(fake.instance.path).toBe("direct");
    expect(fake.removed).toEqual([]);

    // Its first video comes a little later.
    sources.add(`${replacement.baseUrl}/play`);
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
    expect(fake.removed).toEqual([engine.containerId]);
    expect(fake.instance.assignments()).toEqual([{ ip: replacement.ip, path: "wg:a" }]);
    expect(fake.updates).toContainEqual({ ownEngine: replacement.name });
    expect(fake.stopped).toContain(`${engine.baseUrl}/cmd`);
    expect(spareSlots.tryTake()).toBe(true);
    // The path switch that gave up brought the video back after all, which counts once it plays.
    expect(await succeeded(fake)).toEqual({});
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 1 });
    expect(fake.removed).toEqual([engine.containerId]);
    expect(await succeeded(fake)).toEqual({ "switch-path": 1 });
  });

  test("counts the move whose video arrived late, even when removing the engine it left failed", async () => {
    const sources = new Set([`${engine.baseUrl}/play`]);
    const paths = [direct, vpn];
    const spareSlots = new MoveSlots(1);
    const fake = supervisor(paths, { created: [engine, replacement], sources, spareSlots, failRemove: true });
    await fake.instance.tick();
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    sources.clear();
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.real.active).toBe(`${replacement.baseUrl}/play`);
    expect(fake.instance.path).toBe("direct");

    sources.add(`${replacement.baseUrl}/play`);
    await expect(fake.instance.tick()).rejects.toThrow("docker said no");
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 1 });
    expect(await succeeded(fake)).toEqual({ "switch-path": 1 });
  });

  test("keeps the kept engine when taking it over fails for a moment", async () => {
    const reviveFails = { on: true };
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, reviveFails });
    for (let tick = 0; tick < 100 && fake.revived.length === 0; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    expect(fake.revived).toEqual([replacement.containerId]);
    expect(fake.removed).toEqual([]);
    expect(fake.instance.assignments()).toContainEqual({ ip: replacement.ip, path: "wg:a" });

    reviveFails.on = false;
    await untilMoves(fake, 2);
    expect(fake.assignedWhenReady).toHaveLength(2);
    expect(fake.handovers.at(-1)).toBe(`${replacement.baseUrl}/play`);
  });

  test("removes the kept engine once taking it over failed again and again", async () => {
    const reviveFails = { on: true };
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, reviveFails });
    for (let tick = 0; tick < 100 && !fake.removed.includes(replacement.containerId); tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    // The failed move and two Docker errors.
    expect(fake.revived.filter((id) => id === replacement.containerId)).toHaveLength(2);
    expect(fake.removed).toContain(replacement.containerId);
  });

  test("follows the kept engine to its new address when it came back on one", async () => {
    const moved: EngineHandle = { ...replacement, ip: "172.31.250.13", baseUrl: "http://172.31.250.13:6878" };
    const fake = await moveOffDirect({
      handover: "stops",
      video: { on: false },
      reviveAs: new Map([[replacement.containerId, moved]]),
    });
    await untilMoves(fake, 2);
    expect(fake.unassigned).toContain(replacement.ip);
    expect(fake.instance.assignments()).toEqual([
      { ip: engine.ip, path: "direct" },
      { ip: moved.ip, path: "wg:a" },
    ]);
    // The old session's address is gone with it, so the move opened a new session there.
    expect(fake.handovers.at(-1)).toBe(`${moved.baseUrl}/play`);
  });

  test("removes the kept engine when the next move goes to another path", async () => {
    const other: PathStatus = { ...vpn, id: "wg:b", label: "VPN 2", score: 0.4 };
    const third: EngineHandle = { ...replacement, containerId: "c3", ip: "172.31.250.12", baseUrl: "http://third:1" };
    const paths = [direct, vpn, other];
    const fake = supervisor(paths, {
      created: [engine, replacement, third],
      handover: "stops",
      video: { on: false },
    });
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`]);

    paths[1] = { ...vpn, up: false };
    for (let tick = 0; tick < 100 && fake.handovers.length < 2; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    expect(fake.handovers.at(-1)).toBe(`${third.baseUrl}/play`);
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.instance.assignments()).toEqual([
      { ip: engine.ip, path: "direct" },
      { ip: third.ip, path: "wg:b" },
    ]);
  });

  test("frees the kept engine's slot when the stream is removed", async () => {
    const spareSlots = new MoveSlots(1);
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, spareSlots });
    expect(spareSlots.tryTake()).toBe(false);
    await fake.instance.stop(true);
    expect(spareSlots.tryTake()).toBe(true);
    expect(fake.instance.assignments()).toEqual([]);
  });

  test("removes the kept engine once the stream plays again on its own", async () => {
    const video = { on: false };
    const fake = await moveOffDirect({ handover: "stops", video });
    video.on = true;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);
  });

  test("removes the kept engine once no move tried it again for a while", async () => {
    const paths = [direct, vpn];
    const fake = supervisor(paths, { created: [engine, replacement], handover: "stops", video: { on: false } });
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.removed).toEqual([]);
    // The tunnel goes down too, so nothing moves to it any more.
    paths[1] = { ...vpn, up: false };
    fake.clock.now += 2 * settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    expect(fake.removed).toEqual([replacement.containerId]);
  });

  test("keeps the new engine once video arrives, even when removing the old one fails", async () => {
    const { instance, removed } = await moveOffDirect({ handover: "delivers", failRemove: true });
    expect(instance.path).toBe("wg:a");
    expect(removed).toEqual([engine.containerId]);
    expect(instance.assignments()).toEqual([{ ip: replacement.ip, path: "wg:a" }]);
  });
});

/** The policy as the orchestrator applies it; flip `on` to turn WireGuard only on or off. */
function policy(on: boolean) {
  const state = { on };
  return { state, pathAllowed: (path: string) => !state.on || path !== "direct" };
}

describe("WireGuard only", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const replacement: EngineHandle = {
    ...engine,
    containerId: "c2",
    name: "aceswarm-engine-s1-2",
    generation: 2,
    ip: "172.31.250.11",
    baseUrl: "http://172.31.250.11:6878",
  };
  test("never gives an engine the direct path, even when it scores best", async () => {
    const { pathAllowed } = policy(true);
    const { instance, assigned } = supervisor([direct, vpn], { pathAllowed });
    await instance.tick();
    expect(assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
    expect(instance.path).toBe("wg:a");
  });

  test("starts no engine while no WireGuard path is up, and starts one once a path is up", async () => {
    const { pathAllowed } = policy(true);
    const paths = [direct, { ...vpn, up: false }];
    const { instance, assigned, assignedWhenReady } = supervisor(paths, { pathAllowed });
    await instance.tick();
    await instance.tick();
    expect(assignedWhenReady).toEqual([]);
    expect(assigned).toEqual([]);
    expect(instance.view().state).toBe("stalled");
    expect(instance.view().message).toContain("WireGuard only is on");
    // Its paths are complete (it has none), so the orchestrator may sync the gateway.
    expect(instance.settled).toBe(true);

    paths[1] = vpn;
    await instance.tick();
    expect(assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
  });

  test("moves a stream off the direct path right away, without counting a recovery", async () => {
    const { state, pathAllowed } = policy(false);
    const { instance, assigned, removed, unassigned } = supervisor([direct, vpn], {
      created: [engine, replacement],
      handover: "delivers",
      pathAllowed,
    });
    await instance.tick();
    expect(instance.path).toBe("direct");

    state.on = true;
    await instance.tick();

    expect(instance.path).toBe("wg:a");
    expect(assigned.at(-1)).toEqual({ ip: replacement.ip, path: "wg:a" });
    expect(instance.assignments()).toEqual([{ ip: replacement.ip, path: "wg:a" }]);
    expect(removed).toEqual([engine.containerId]);
    expect(unassigned).toEqual([engine.ip]);
    expect(instance.view().recoveries).toBe(0);
  });

  test("a stream that plays again after it moved off the direct path recovered nothing", async () => {
    const { state, pathAllowed } = policy(false);
    const video = { on: true };
    const fake = supervisor([direct, vpn], {
      created: [engine, replacement],
      handover: "delivers",
      pathAllowed,
      video,
    });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    state.on = true;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(await succeeded(fake)).toEqual({});
  });

  test("waits before trying again when the move brings no video", async () => {
    const { state, pathAllowed } = policy(false);
    const { instance, assignedWhenReady, clock, handovers, revived } = supervisor([direct, vpn], {
      created: [engine, replacement],
      handover: "stops",
      pathAllowed,
    });
    await instance.tick();
    state.on = true;
    await instance.tick();
    expect(instance.path).toBe("direct");
    expect(assignedWhenReady).toHaveLength(2);
    expect(instance.view().message).toContain("moving off direct failed");

    // The next tick doesn't try again yet.
    await instance.tick();
    expect(handovers).toHaveLength(1);
    expect(instance.view().message).toMatch(/path direct is off; moving again in \d+s/);

    // It tries again on the engine it started, which stayed on its path meanwhile.
    clock.now += settings.recoveryMaxDelayMs;
    await instance.tick();
    expect(handovers).toHaveLength(2);
    expect(assignedWhenReady).toHaveLength(2);
    expect(revived).toEqual([replacement.containerId]);
  });

  test("never moves a stalled stream to the direct path, even when it scores better", async () => {
    const { pathAllowed } = policy(true);
    const paths = [direct, vpn];
    const { instance, assigned, clock } = supervisor(paths, { pathAllowed, created: [engine, replacement] });
    await instance.tick();
    expect(instance.path).toBe("wg:a");

    // The tunnel dies while direct stays up. Without the policy, the first recovery would move.
    paths[1] = { ...vpn, up: false };
    for (let tick = 0; tick < 40; tick += 1) {
      clock.now += 10_000;
      await instance.tick();
    }
    expect(instance.view().recoveries).toBeGreaterThan(3);
    expect(assigned.map(({ path }) => path)).not.toContain("direct");
    expect(instance.path).toBe("wg:a");
  });

  test("waits for the gateway instead of restarting the engine while its paths are unknown", async () => {
    const { state, pathAllowed } = policy(false);
    const paths: PathStatus[] = [direct, vpn];
    const { instance, assigned, restarted, assignedWhenReady } = supervisor(paths, { pathAllowed });
    await instance.tick();
    state.on = true;
    // The gateway restarts just then.
    paths.length = 0;
    for (let tick = 0; tick < 3; tick += 1) {
      await instance.tick();
    }
    expect(restarted).toEqual([]);
    expect(assignedWhenReady).toHaveLength(1);
    expect(assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
    expect(instance.view().message).toBe("waiting for the network gateway");
  });

  test("a manual restart puts the engine on a path it may use", async () => {
    const { state, pathAllowed } = policy(false);
    const { instance, assigned, restarted } = supervisor([direct, vpn], { pathAllowed });
    await instance.tick();
    state.on = true;
    instance.requestRestart();
    await instance.tick();
    expect(restarted).toEqual([engine.containerId]);
    expect(assigned.at(-1)).toEqual({ ip: engine.ip, path: "wg:a" });
    expect(instance.path).toBe("wg:a");
  });

  /** A playing stream whose direct engine stops just as WireGuard only goes on; the move fails. */
  async function lostDirect(fakes: Fakes = {}) {
    const { state, pathAllowed } = policy(false);
    const sources = new Set([`${engine.baseUrl}/play`]);
    const fake = supervisor([direct, vpn], { created: [engine, replacement], sources, pathAllowed, ...fakes });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    state.on = true;
    // Its ffmpeg has exited, so there is no picture to keep: the new engine is the only source.
    sources.clear();
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    expect(fake.real.active).toBe(`${replacement.baseUrl}/play`);
    return { ...fake, sources };
  }

  test("moves to the kept engine once its late video arrives, while it waits for a slot", async () => {
    const policyMoves = new MoveSlots(1);
    const fake = await lostDirect({ policyMoves });
    // Other streams are moving when it could try again.
    expect(policyMoves.tryTake()).toBe(true);
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    expect(fake.instance.view().message).toBe("path direct is off; other streams move first");

    fake.sources.add(`${replacement.baseUrl}/play`);
    fake.clock.now += 10_000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
    expect(fake.removed).toEqual([engine.containerId]);
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`]);
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
  });

  test("trying the kept engine again doesn't open a second reader the transcoder would start", async () => {
    const arrives = new Map<string, number>();
    const fake = await lostDirect({ arrives });
    // One on each engine.
    expect(fake.sessions()).toBe(2);
    fake.clock.now += settings.recoveryMaxDelayMs;
    // Its video comes while the next move waits for it.
    arrives.set(`${replacement.baseUrl}/play`, fake.clock.now + 30_000);
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.revived).toEqual([replacement.containerId]);
    // The transcoder already read the kept session, so the move only waited for it.
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`]);
    expect(fake.sessions()).toBe(2);
    expect(fake.removed).toEqual([engine.containerId]);
  });

  test("starts a reader of its own on the kept engine when the one it waited for gives up", async () => {
    const arrives = new Map<string, number>();
    const exits = new Map<string, number>();
    const fake = await lostDirect({ arrives, exits });
    fake.clock.now += settings.recoveryMaxDelayMs;
    // The first move's ffmpeg is still reading the kept session, but not for long.
    exits.set(`${replacement.baseUrl}/play`, fake.clock.now + 5000);
    arrives.set(`${replacement.baseUrl}/play`, fake.clock.now + 30_000);
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`, `${replacement.baseUrl}/play`]);
    expect(fake.sessions()).toBe(2);
    expect(fake.removed).toEqual([engine.containerId]);
  });

  test("waits for a free slot before moving, so few streams move at once", async () => {
    const { state, pathAllowed } = policy(false);
    const policyMoves = new MoveSlots(1);
    const { instance, assignedWhenReady } = supervisor([direct, vpn], {
      created: [engine, replacement],
      handover: "delivers",
      pathAllowed,
      policyMoves,
    });
    await instance.tick();
    state.on = true;
    // Another stream is moving.
    expect(policyMoves.tryTake()).toBe(true);
    await instance.tick();
    expect(assignedWhenReady).toHaveLength(1);
    expect(instance.view().message).toBe("path direct is off; other streams move first");

    policyMoves.release();
    await instance.tick();
    expect(instance.path).toBe("wg:a");
    // The slot is free again once the move is done.
    expect(policyMoves.tryTake()).toBe(true);
  });

  test("stays on its WireGuard path when WireGuard only is turned off", async () => {
    const { state, pathAllowed } = policy(true);
    const { instance, assigned } = supervisor([direct, vpn], { pathAllowed });
    await instance.tick();
    state.on = false;
    await instance.tick();
    await instance.tick();
    expect(assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
    expect(instance.path).toBe("wg:a");
  });
});

/** Lets the stream stall: no video ever arrives, so every check after the grace is a failure. */
async function stallAndRecover(fake: ReturnType<typeof supervisor>, steps: number) {
  for (let step = 0; step < steps; step += 1) {
    // Past the start's grace and the recovery delay.
    fake.clock.now += Math.max(settings.startupGraceMs, settings.recoveryMaxDelayMs) + 1000;
    await fake.instance.tick();
  }
}

/** A live edge the transcoder found stale: it last moved 61 s ago, and it is the same since. */
function stale(now: number): LiveEdgeView {
  return {
    state: "stale",
    staleBecause: "quiet",
    edgeAt: new Date(0).toISOString(),
    advancedAt: new Date(now - 61_000).toISOString(),
    quietSince: new Date(now - 61_000).toISOString(),
    behindSeconds: 0,
  };
}

describe("a broadcast that sends nothing new (stale source)", () => {
  test("waits for the broadcast with growing waits instead of restarting on every stall", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    const opened = fake.sessions();

    // The transcoder found the source's live edge stale: it stopped reading it.
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.sessions()).toBe(opened + 1);
    expect(fake.instance.view()).toMatchObject({
      state: "stale-source",
      message: "no new data from the broadcast for 61s; restart engine",
    });

    // The new session only has the old window too.
    const states = new Set<string>();
    const actions: number[] = [];
    for (let second = 1; second <= 240; second += 1) {
      fake.clock.now += 1000;
      liveEdge.value = stale(fake.clock.now);
      const before = fake.sessions() + fake.restarted.length;
      await fake.instance.tick();
      states.add(fake.instance.view().state);
      if (fake.sessions() + fake.restarted.length > before) {
        actions.push(second);
      }
    }
    // 30 s, then 60 s (the stale waits double, up to RECOVERY_MAX_DELAY_SECONDS: 60 s here).
    expect(actions).toEqual([30, 90, 150, 210]);
    // Every try replaces the engine, the one at the start too.
    expect(fake.restarted).toHaveLength(5);
    expect([...states]).toEqual(["stale-source"]);
    expect(fake.instance.view().message).toMatch(
      /^no new data from the broadcast for 61s; trying a new engine in \d+s$/,
    );
  });

  test("restarts at once by hand while it waits, and its waits start over from there", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    // Three tries already, the last one a minute ago: the next one would come in a minute.
    for (const step of [0, 30, 60]) {
      fake.clock.now += step * 1000 + 1;
      liveEdge.value = stale(fake.clock.now);
      await fake.instance.tick();
    }
    expect(fake.restarted).toHaveLength(3);
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().message).toMatch(/trying a new engine in \d+s$/);

    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(4);
    expect(fake.instance.view()).toMatchObject({ state: "stale-source", message: "manual restart; restart engine" });
    // The next try comes after the first wait again (30 s), not after the longer one it was at.
    fake.clock.now += 29_000;
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(4);
    fake.clock.now += 2000;
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(5);
  });

  test("plays again once a new session's live edge moves, and waits as usual after that", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("stale-source");

    // A try while it waits shows as waiting for the broadcast, not as a start.
    liveEdge.value = {
      state: "waiting",
      staleBecause: null,
      edgeAt: null,
      advancedAt: null,
      quietSince: null,
      behindSeconds: null,
    };
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({
      state: "stale-source",
      message: "waiting for the broadcast; waiting for video",
    });

    liveEdge.value = {
      state: "live",
      staleBecause: null,
      edgeAt: null,
      advancedAt: null,
      quietSince: null,
      behindSeconds: 0,
    };
    video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", message: null });

    // A stall after that is an ordinary one again.
    video.on = false;
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({
      state: "recovering",
      message: "no video after 63s; restart pipeline",
    });
  });
});

/** A session the transcoder stopped reading because its engine serves a broadcast that goes on 103 s late. */
function lagging(now: number): LiveEdgeView {
  return {
    state: "stale",
    staleBecause: "behind",
    edgeAt: new Date(now - 2000).toISOString(),
    advancedAt: new Date(now - 1000).toISOString(),
    quietSince: new Date(now - 1000).toISOString(),
    behindSeconds: 103,
  };
}

describe("an engine that serves a broadcast that goes on too far behind (lagging)", () => {
  test("is replaced at once when a wait for the broadcast ends on it, also after the wait's early try", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    // The broadcast stops: the stream waits for it.
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("stale-source");
    expect(fake.restarted).toHaveLength(1);

    // The live edge moves again: the wait's one early try opens a new engine.
    fake.clock.now += settings.startupGraceMs + 1000;
    const moved = new Date(fake.clock.now).toISOString();
    liveEdge.value = {
      state: "waiting",
      staleBecause: null,
      edgeAt: moved,
      advancedAt: moved,
      quietSince: moved,
      behindSeconds: 0,
    };
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);
    expect(fake.instance.view().state).toBe("stale-source");

    // That engine serves the broadcast 103 s late, and the transcoder stopped reading it. The wait's
    // next try is half a minute away and its early try is used: the engine is replaced now.
    fake.clock.now += 3000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(3);
    expect(fake.instance.view()).toMatchObject({
      state: "recovering",
      message: "the engine serves the broadcast 103s late; restart engine",
    });

    // Every next engine lags too: they are not replaced back to back, the usual waits double.
    const states = new Set<string>();
    const actions: number[] = [];
    for (let second = 1; second <= 40; second += 1) {
      fake.clock.now += 1000;
      liveEdge.value = lagging(fake.clock.now);
      const before = fake.restarted.length;
      await fake.instance.tick();
      states.add(fake.instance.view().state);
      if (fake.restarted.length > before) {
        actions.push(second);
      }
    }
    expect(actions).toEqual([1, 3, 7, 15, 31]);
    expect(states.has("stale-source")).toBe(false);
    expect(fake.instance.view().message).toMatch(/^the engine serves the broadcast 103s late; retrying in \d+s$/);

    // The broadcast stops again: the stream waits for it again, with the longer waits.
    fake.clock.now += 1000;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(8);
    expect(fake.instance.view()).toMatchObject({ state: "stale-source" });
    expect(fake.instance.view().message).toMatch(/trying a new engine in \d+s$/);
  });

  test("keeps doubling the waits when every engine lags and is slow to show where it serves", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;

    // What a transcoder says of engines that each take 20 s to show a live position, 103 s behind a
    // broadcast that goes on. A session sees new data once it watched its edge move for 3 s, and a
    // session far behind is "behind" only while one saw new data within the last 60 s: engines
    // replaced as soon as they show up never do, so after a minute of them it says "quiet" for a moment.
    const startMs = 20_000;
    let newDataAt = fake.clock.now;
    let startedAt = fake.clock.now - startMs;
    let seenAt: number | undefined = fake.clock.now - 3000;
    let engines = fake.restarted.length;
    const replacedAt: number[] = [];
    let waits = 0;
    let waiting = false;
    for (let second = 1; second <= 1800; second += 1) {
      fake.clock.now += 1000;
      const now = fake.clock.now;
      if (now - startedAt < startMs) {
        liveEdge.value = null;
      } else {
        seenAt ??= now;
        newDataAt = now - seenAt >= 3000 ? now : newDataAt;
        liveEdge.value = {
          ...lagging(now),
          staleBecause: now - newDataAt <= 60_000 ? "behind" : "quiet",
          quietSince: new Date(newDataAt).toISOString(),
        };
      }
      await fake.instance.tick();
      if (fake.restarted.length > engines) {
        engines = fake.restarted.length;
        startedAt = now;
        seenAt = undefined;
        replacedAt.push(second);
      }
      const waitsNow = fake.instance.view().state === "stale-source";
      waits += waitsNow && !waiting ? 1 : 0;
      waiting = waitsNow;
    }
    const gaps = replacedAt.slice(1).map((at, index) => at - (replacedAt[index] ?? 0));
    // The first engines go as soon as they show up, 20 s apart: the ladder's waits of 1 to 16 s
    // are over by then (the fourth one goes 3 s later, once the transcoder says "behind" again).
    // Then the waits go on doubling, to 32 s and the longest one, and stay there. A ladder that
    // started over at each wait would keep the engines 20 s apart for good.
    expect(gaps.slice(0, 6)).toEqual([20, 20, 20, 23, 20, 32]);
    expect(new Set(gaps.slice(6))).toEqual(new Set([settings.recoveryMaxDelayMs / 1000]));
    expect(replacedAt).toHaveLength(34);
    // "Waiting for source" showed for that one moment, not again and again while engines lag.
    expect(waits).toBe(1);
  });

  test("waits its turn after a restart by hand during the wait, which started the ladder over", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("stale-source");
    fake.clock.now += 5000;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);

    // The engine of the restart by hand lags: it goes after the ladder's first wait from that
    // restart, not at once as it would on the ladder from before the wait.
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);
    expect(fake.instance.view()).toMatchObject({
      state: "stalled",
      message: "the engine serves the broadcast 103s late; retrying in 1s",
    });
    fake.clock.now += 1000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(3);
  });

  test("is replaced at once when the wait went on for long after a restart by hand", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    fake.clock.now += 5000;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);

    // The broadcast stays off for ten more minutes: the wait's tries go on, a minute apart by then.
    for (let second = 1; second <= 600; second += 1) {
      fake.clock.now += 1000;
      liveEdge.value = stale(fake.clock.now);
      await fake.instance.tick();
    }
    const tries = fake.restarted.length;
    expect(tries).toBeGreaterThan(8);
    expect(fake.instance.view().state).toBe("stale-source");

    // It is back, and the engine of the last try lags. Those tries were for a broadcast that sent
    // nothing: the engine goes now, not after the wait they would add up to on the usual ladder.
    fake.clock.now += 1000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(tries + 1);
    expect(fake.instance.view()).toMatchObject({
      state: "recovering",
      message: "the engine serves the broadcast 103s late; restart engine",
    });
  });

  test("goes on from a fresh ladder after a restart by hand of a stream that had no session", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const failSessions = { on: false };
    const fake = supervisor([direct], { video, liveEdge, failSessions });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    // A restart by hand: the wait remembers the ladder after it, one step in.
    fake.clock.now += 5000;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);
    // The wait's next try can't open a session: the stream has none.
    failSessions.on = true;
    fake.clock.now += 30_001;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(3);
    expect(fake.instance.view().message).toBe("restart engine failed: engine died");
    failSessions.on = false;

    // A restart by hand starts it now, and the ladder over: the wait remembers that one instead.
    fake.clock.now += 1000;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({
      state: "stale-source",
      message: "opening stream",
    });

    // Its engine lags, and so does the next one: the first goes at once, the second after the
    // ladder's first wait (1 s). On the ladder the wait remembered before, that would be its second (2 s).
    fake.clock.now += 1000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(4);
    fake.clock.now += 1000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(5);
  });

  test("is replaced at once when a stream that played falls behind, and counts as a recovery", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    const recoveries = fake.instance.view().recoveries;

    video.on = false;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    // A new engine, not a new session on the one that lags.
    expect(fake.restarted).toHaveLength(1);
    expect(fake.instance.view()).toMatchObject({
      state: "recovering",
      message: "the engine serves the broadcast 103s late; restart engine",
      recoveries: recoveries + 1,
    });
  });
});

describe("sharing one engine per path", () => {
  const sharedEngine: EngineHandle = {
    ...engine,
    containerId: "shared-1",
    name: "aceswarm-engine-shared-direct-1",
    streamId: "",
    ip: "172.31.250.20",
    baseUrl: "http://172.31.250.20:6878",
    sharedPath: "direct",
  };

  /** Shared engines that hand out `current`; `replace` makes another engine current. */
  function sharedEngines() {
    // `stale`: the engine is not current for a check (it was replaced), until the stream asks for it again.
    const state = { current: sharedEngine, stale: false };
    const acquired: string[] = [];
    const released: string[] = [];
    const reports: FailureReport[] = [];
    const restarts: string[] = [];
    const rejoined: string[] = [];
    const shared = {
      acquire: (path: string) => {
        acquired.push(path);
        state.stale = false;
        return Promise.resolve(state.current);
      },
      rejoin: (handle: EngineHandle) => {
        rejoined.push(handle.containerId);
        return Promise.resolve(state.current);
      },
      release: (handle: EngineHandle) => {
        released.push(handle.containerId);
        return Promise.resolve();
      },
      isCurrent: (handle: EngineHandle) => !state.stale && handle.containerId === state.current.containerId,
      reportFailure: (_handle: EngineHandle, _stream: string, report: FailureReport) => {
        reports.push(report);
        return report.watched && report.hadVideo;
      },
      restart: (handle: EngineHandle) => {
        restarts.push(handle.containerId);
        return true;
      },
    } as unknown as SharedEngines;
    return { shared, state, acquired, released, reports, restarts, rejoined };
  }

  test("plays from its path's shared engine, whose gateway path the shared engines manage", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true } });
    await fake.instance.tick();
    expect(pool.acquired).toEqual(["direct"]);
    // Engines of its own from before sharing was on go for that.
    expect(fake.ended).toEqual(["all sharing"]);
    expect(fake.assignedWhenReady).toEqual([]);
    expect(fake.instance.assignments()).toEqual([]);
    expect(fake.instance.path).toBe("direct");
    expect(fake.instance.view().engine).toEqual({ name: sharedEngine.name, shared: true });
  });

  test("restarts only its session, and leaves the engine to the shared engines' rules", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true } });
    await fake.instance.tick();
    await stallAndRecover(fake, 3);
    // The ladder's third step would restart its own engine: on a shared one it only says so.
    // It never played from the engine, which the shared engines take into account.
    expect(pool.reports).toEqual([
      { watched: false, wantsRestart: false, hadVideo: false },
      { watched: false, wantsRestart: false, hadVideo: false },
      { watched: false, wantsRestart: true, hadVideo: false },
    ]);
    expect(fake.restarted).toEqual([]);
    expect(fake.instance.view().recoveries).toBe(3);
  });

  test("says when someone watches it after it played from the engine, which replaces the engine", async () => {
    const pool = sharedEngines();
    const video = { on: true };
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true }, viewers: 1, video });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    video.on = false;
    await stallAndRecover(fake, 1);
    expect(pool.reports).toEqual([{ watched: true, wantsRestart: false, hadVideo: true }]);
    expect(fake.instance.view().message).toContain("replacing the shared engine");
  });

  test("keeps counting how long the broadcast sent nothing new when a retry opens on a newer window", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    const lastNewData = fake.clock.now;

    // The broadcast stopped. Eleven minutes later a retry's session, which started a minute ago,
    // is stale too: its own edge was first seen then, but nothing new came since the broadcast stopped.
    video.on = false;
    fake.clock.now += 660_000;
    liveEdge.value = { ...stale(fake.clock.now), quietSince: new Date(lastNewData).toISOString() };
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({
      state: "stale-source",
      message: expect.stringContaining("no new data from the broadcast for 11m;") as string,
    });
  });

  test("doesn't blame the shared engine for a broadcast that sends nothing new", async () => {
    const pool = sharedEngines();
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true }, viewers: 1, liveEdge });
    await fake.instance.tick();
    liveEdge.value = {
      state: "stale",
      staleBecause: "quiet",
      edgeAt: null,
      advancedAt: new Date(fake.clock.now - 61_000).toISOString(),
      quietSince: new Date(fake.clock.now - 61_000).toISOString(),
      behindSeconds: 0,
    };
    await stallAndRecover(fake, 3);
    expect(pool.reports).toEqual([]);
    expect(fake.instance.view().state).toBe("stale-source");
  });

  test("blames the shared engine for serving a broadcast that goes on too far behind", async () => {
    const pool = sharedEngines();
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true }, viewers: 1, liveEdge });
    await fake.instance.tick();
    liveEdge.value = lagging(fake.clock.now);
    await stallAndRecover(fake, 1);
    expect(pool.reports).toHaveLength(1);
    expect(pool.reports[0]).toMatchObject({ wantsRestart: true });
    expect(fake.instance.view().state).not.toBe("stale-source");
  });

  test("doesn't blame the shared engine while its path is down", async () => {
    const pool = sharedEngines();
    const paths = [direct];
    const fake = supervisor(paths, { shared: pool.shared, sharing: { on: true } });
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    await stallAndRecover(fake, 1);
    expect(pool.reports).toEqual([]);
  });

  test("doesn't have the shared engine replaced on a path that can't start streams, while another can", async () => {
    const pool = sharedEngines();
    const video = { on: true };
    const health: Record<string, StartHealthState> = {};
    const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
    const sharing = { shared: pool.shared, sharing: { on: true }, viewers: 1, video, startHealth: health };
    const fake = supervisor([direct, vpn], sharing);
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    // A new engine could load nothing there: the streams on this one would all go with it.
    health["direct"] = "failing";
    video.on = false;
    await stallAndRecover(fake, 1);
    expect(pool.reports).toEqual([]);
    expect(fake.instance.view().message).not.toContain("replacing the shared engine");
  });

  test("starting again on the same shared engine checks that it still answers", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true }, failFirstSession: true });
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("error");
    await stallAndRecover(fake, 1);
    expect(pool.acquired).toEqual(["direct"]);
    expect(pool.rejoined).toEqual([sharedEngine.containerId]);
    expect(fake.instance.view().state).toBe("starting");
  });

  test("moves to the new engine once the shared one was replaced", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true } });
    await fake.instance.tick();
    const replacement = { ...sharedEngine, containerId: "shared-2", name: "aceswarm-engine-shared-direct-2" };
    pool.state.current = replacement;
    await fake.instance.tick();
    expect(pool.acquired).toEqual(["direct", "direct"]);
    expect(pool.released).toEqual([sharedEngine.containerId]);
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
  });

  test("tells the transcoder whether it runs in full when it moves before it plays", async () => {
    const pool = sharedEngines();
    const sharing = { on: true };
    const hotStandby = { on: false };
    const fake = supervisor([direct], { shared: pool.shared, sharing, hotStandby });
    await fake.instance.tick();
    pool.state.current = { ...sharedEngine, containerId: "shared-2", name: "aceswarm-engine-shared-direct-2" };
    await fake.instance.tick();
    expect(fake.toldInFull).toEqual([false, false]);

    // Someone watches it: it goes to an engine of its own.
    sharing.on = false;
    hotStandby.on = true;
    await fake.instance.tick();
    expect(fake.instance.view().engine?.shared).toBe(false);
    expect(fake.toldInFull.at(-1)).toBe(true);
    expect(fake.transcoderStarts).toHaveLength(3);
    expect(fake.handovers).toEqual([]);
  });

  test("a move that ends on the shared engine the stream plays from opens no second session there", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true } });
    await fake.instance.tick();
    expect(fake.events).toEqual([`open ${sharedEngine.baseUrl}`]);
    // The engine was not the path's current one when the stream checked, and is again when it moves there.
    pool.state.stale = true;
    await fake.instance.tick();
    expect(pool.acquired).toEqual(["direct", "direct"]);
    // A stop of either session would end both (the engine ends every session of a content at once).
    expect(fake.events).toEqual([`open ${sharedEngine.baseUrl}`]);
    expect(fake.instance.view()).toMatchObject({ engine: { name: sharedEngine.name, shared: true }, path: "direct" });
    expect(pool.released).toEqual([]);
    expect(await secondSessionsAvoided(fake)).toEqual({ stayed: 1 });
  });

  test("a move that ends on the same shared engine at another address opens a session there", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true } });
    await fake.instance.tick();
    // The engine came back on another address: the stream's session was on the old one.
    const back = { ...sharedEngine, ip: "172.31.250.22", baseUrl: "http://172.31.250.22:6878" };
    pool.state.current = back;
    pool.state.stale = true;
    await fake.instance.tick();
    expect(fake.events.filter((event) => event.startsWith("open "))).toEqual([
      `open ${sharedEngine.baseUrl}`,
      `open ${back.baseUrl}`,
    ]);
    expect(await secondSessionsAvoided(fake)).toEqual({});
  });

  test("keeps the engine of its own it started while sharing is off and its move failed", async () => {
    const pool = sharedEngines();
    const sharing = { on: true };
    const video = { on: true };
    const handover: { value: "delivers" | "stops" } = { value: "stops" };
    const fake = supervisor([direct], { shared: pool.shared, sharing, video, handover });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");

    // Sharing is turned off, but the new engine brings no video in time.
    sharing.on = false;
    video.on = false;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([`${engine.baseUrl}/play`]);
    expect(fake.instance.view().engine?.shared).toBe(true);
    expect(fake.removed).toEqual([]);
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);

    // It still plays from the shared engine meanwhile, which doesn't make it give up the new one.
    video.on = true;
    await fake.instance.tick();
    expect(fake.removed).toEqual([]);

    // The next try goes to the same engine, which delivers this time.
    handover.value = "delivers";
    video.on = false;
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([`${engine.baseUrl}/play`, `${engine.baseUrl}/play`]);
    expect(fake.revived).toEqual([engine.containerId]);
    expect(fake.instance.view().engine).toEqual({ name: engine.name, shared: false });
    expect(pool.released).toEqual([sharedEngine.containerId]);
  });

  test("removes the engine of its own it kept once sharing is turned on again", async () => {
    const pool = sharedEngines();
    const sharing = { on: true };
    const video = { on: true };
    const fake = supervisor([direct], { shared: pool.shared, sharing, video, handover: "stops" });
    await fake.instance.tick();
    await fake.instance.tick();
    sharing.on = false;
    video.on = false;
    await fake.instance.tick();
    expect(fake.removed).toEqual([]);

    sharing.on = true;
    video.on = true;
    await fake.instance.tick();
    expect(fake.removed).toEqual([engine.containerId]);
    expect(fake.instance.assignments()).toEqual([]);
  });

  test("moves to an engine of its own once sharing is turned off, and back once it is on", async () => {
    const pool = sharedEngines();
    const sharing = { on: true };
    const fake = supervisor([direct], { shared: pool.shared, sharing });
    await fake.instance.tick();

    sharing.on = false;
    await fake.instance.tick();
    expect(fake.assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
    expect(pool.released).toEqual([sharedEngine.containerId]);
    expect(fake.instance.view().engine).toEqual({ name: engine.name, shared: false });
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);

    sharing.on = true;
    await fake.instance.tick();
    expect(fake.removed).toEqual([engine.containerId]);
    // Its own engine goes because the stream shares now, not as after a move between its own engines.
    expect(fake.ended.at(-1)).toBe(`${engine.containerId} sharing`);
    expect(fake.unassigned).toEqual([engine.ip]);
    expect(fake.instance.view().engine).toEqual({ name: sharedEngine.name, shared: true });
  });

  test("a failed move to the shared engine stops the session it opened there", async () => {
    const pool = sharedEngines();
    const sharing = { on: false };
    const video = { on: true };
    const fake = supervisor([direct], { shared: pool.shared, sharing, video, handover: "stops" });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    // Sharing is turned on, but the shared engine brings no video in time.
    sharing.on = true;
    video.on = false;
    await fake.instance.tick();
    expect(fake.instance.view().engine).toEqual({ name: engine.name, shared: false });
    expect(pool.released).toEqual([sharedEngine.containerId]);
    // The engine stays for other streams; the session nobody reads doesn't.
    expect(fake.stopped).toEqual([`${sharedEngine.baseUrl}/cmd`]);
  });

  test("a manual restart while the stream starts on the shared engine doesn't replace that engine", async () => {
    const pool = sharedEngines();
    const { promise: sessionGate, resolve: open } = Promise.withResolvers<undefined>();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true }, sessionGate, video: { on: true } });
    const starting = fake.instance.tick();
    await setImmediate();
    fake.instance.requestRestart();
    open(undefined);
    await starting;
    await fake.instance.tick();
    expect(pool.restarts).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a manual restart while the gateway's paths are unknown waits for them, then starts without a restart", async () => {
    const pool = sharedEngines();
    const paths: PathStatus[] = [];
    const fake = supervisor(paths, { shared: pool.shared, sharing: { on: true }, video: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view().message).toBe("waiting for the network gateway");
    expect(pool.acquired).toEqual([]);

    paths.push(direct);
    await fake.instance.tick();
    await fake.instance.tick();
    expect(pool.acquired).toEqual(["direct"]);
    expect(pool.restarts).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a manual restart replaces the shared engine and restarts the stream's session", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(pool.restarts).toEqual([sharedEngine.containerId]);
    expect(fake.restarted).toEqual([]);
  });

  test("a manual restart of a stream whose start failed starts it at once, and doesn't replace the engine", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, sharing: { on: true }, failFirstSession: true });
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("error");
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.sessions()).toBe(2);
    expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
    // It started, so there was nothing to restart: the engine other streams play from stays.
    await fake.instance.tick();
    expect(pool.restarts).toEqual([]);
  });

  describe("after a controller restart", () => {
    const restarted = { found: [engine], ownEngine: engine.name, savedSession: session };

    test("takes over the engine of its own it played from, and moves to the shared engine once its viewers had time to report again", async () => {
      const pool = sharedEngines();
      const video = { on: true };
      const fake = supervisor([direct], { ...restarted, shared: pool.shared, sharing: { on: true }, video });
      await fake.instance.tick();
      // The picture goes on: the same engine, session and ffmpeg.
      expect(pool.acquired).toEqual([]);
      expect(fake.revived).toEqual([engine.containerId]);
      expect(fake.ended).toEqual([]);
      expect(fake.sessions()).toBe(0);
      expect(fake.transcoderStarts).toEqual([]);
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", engine: { name: engine.name, shared: false } });

      // Nobody reported watching it by then (the mode still has it share).
      fake.clock.now += IN_FULL_AFTER_RESTART_MS - 1000;
      await fake.instance.tick();
      expect(pool.acquired).toEqual([]);
      fake.clock.now += 1000;
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
      // Make-before-break: the transcoder keeps the picture until the shared engine delivers.
      expect(fake.handovers).toEqual([`${sharedEngine.baseUrl}/play`]);
      expect(fake.transcoderStarts).toEqual(fake.handovers);
      expect(fake.removed).toEqual([engine.containerId]);
      expect(fake.instance.view()).toMatchObject({ engine: { name: sharedEngine.name, shared: true }, recoveries: 0 });
    });

    test("stays on its engine once someone watches it again", async () => {
      const pool = sharedEngines();
      const sharing = { on: true };
      const fake = supervisor([direct], { ...restarted, shared: pool.shared, sharing, video: { on: true } });
      await fake.instance.tick();
      sharing.on = false;
      fake.clock.now += IN_FULL_AFTER_RESTART_MS;
      await fake.instance.tick();
      await fake.instance.tick();
      expect(pool.acquired).toEqual([]);
      expect(fake.instance.view()).toMatchObject({ state: "playing", engine: { name: engine.name, shared: false } });
    });

    test("in Hyperactive too, it runs in full until its viewers had time to report again", async () => {
      const pool = sharedEngines();
      const sharing = { on: false };
      const fake = supervisor([direct], { ...restarted, shared: pool.shared, sharing, video: { on: true } });
      await fake.instance.tick();
      await fake.instance.tick();
      // Hyperactive's time runs out right after the restart.
      sharing.on = true;
      await fake.instance.tick();
      expect(pool.acquired).toEqual([]);
      fake.clock.now += IN_FULL_AFTER_RESTART_MS;
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
    });

    test("a takeover that fails leaves the next try to the mode", async () => {
      const pool = sharedEngines();
      const fake = supervisor([direct], {
        ...restarted,
        shared: pool.shared,
        sharing: { on: true },
        reviveFails: { on: true },
      });
      await fake.instance.tick();
      expect(fake.instance.view().state).toBe("error");
      expect(pool.acquired).toEqual([]);
      fake.clock.now += settings.recoveryBaseDelayMs;
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
      expect(fake.creates()).toBe(0);
    });

    test("starts on the shared engine when its own engine is gone", async () => {
      const pool = sharedEngines();
      const fake = supervisor([direct], {
        ownEngine: engine.name,
        savedSession: session,
        shared: pool.shared,
        sharing: { on: true },
      });
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
      expect(fake.revived).toEqual([]);
      expect(fake.creates()).toBe(0);
    });

    test("only its first start keeps an engine of its own", async () => {
      const pool = sharedEngines();
      const fake = supervisor([direct], {
        found: [engine],
        shared: pool.shared,
        sharing: { on: true },
        failFirstSession: true,
      });
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
      // Only the first start looks for an engine of its own to keep.
      await fake.store.update("s1", { ownEngine: engine.name });
      fake.clock.now += settings.recoveryMaxDelayMs;
      await fake.instance.tick();
      expect(fake.revived).toEqual([]);
    });
  });
});

/** The stream's own engine of this generation. */
function own(generation: number): EngineHandle {
  const ip = `172.31.250.${String(9 + generation)}`;
  const name = `aceswarm-engine-s1-${String(generation)}`;
  return { ...engine, containerId: `c${String(generation)}`, name, generation, ip, baseUrl: `http://${ip}:6878` };
}
const main = own(1);
const standbyEngine = own(2);
const play = (handle: EngineHandle): string => `${handle.baseUrl}/play`;

/** A promise that stays pending until `open` is called. */
function latch() {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    promise,
    open: () => {
      resolve(undefined);
    },
  };
}

/** Lets the standbys' background work finish. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await setImmediate();
  }
}

/** Checks the stream once a second, for `seconds`. */
async function checkFor(fake: { instance: StreamSupervisor; clock: { now: number } }, seconds: number): Promise<void> {
  for (let second = 0; second < seconds; second += 1) {
    fake.clock.now += 1000;
    await fake.instance.tick();
    await settle();
  }
}

/** The moves that opened no second session next to the stream's own or its standby's, by how (those counted, not the zeros). */
async function secondSessionsAvoided(fake: { metrics: ControllerMetrics }): Promise<Record<string, number>> {
  const { values } = await fake.metrics.secondSessionsAvoided.get();
  const counted = values.filter(({ value }) => value > 0);
  return Object.fromEntries(counted.map(({ labels, value }) => [(labels as { how?: string }).how ?? "", value]));
}

/** The stream's path switches, as the metrics count them. */
async function pathSwitches(fake: { metrics: ControllerMetrics }): Promise<unknown[]> {
  const { values } = await fake.metrics.pathSwitches.get();
  return values.map(({ labels, value }) => ({ ...labels, value }));
}

/** The starts that the stream's standbys made, as the metrics count them; `all` keeps the ones still at zero. */
async function startsFromStandby(fake: { metrics: ControllerMetrics }, all = false): Promise<unknown[]> {
  const { values } = await fake.metrics.startsFromStandby.get();
  return values.filter(({ value }) => all || value > 0).map(({ labels, value }) => ({ ...labels, value }));
}

/** The engine shared by the streams on `path`. */
function sharedOn(path: string, id: number): EngineHandle {
  const ip = `172.31.250.${String(id)}`;
  const name = `aceswarm-engine-shared-${path}-1`;
  return {
    ...engine,
    containerId: `shared-${path}`,
    name,
    streamId: "",
    ip,
    baseUrl: `http://${ip}:6878`,
    sharedPath: path,
  };
}

describe("hot standby on the other paths", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const vpnB: PathStatus = { ...direct, id: "wg:b", kind: "wireguard", label: "VPN B", score: 0.4 };

  /** A stream that starts on the direct path, whose own session opens once `open` is called. */
  async function opening() {
    const gate = latch();
    const hold: Hold = { sessionOn: new Map([[main.baseUrl, gate.promise]]) };
    const sources = new Set([play(main), play(standbyEngine)]);
    const fake = supervisor([direct, vpn], {
      created: [main, standbyEngine, own(3), own(4)],
      sources,
      hotStandby: { on: true },
      hold,
    });
    const step = fake.instance.tick();
    await settle();
    return { ...fake, sources, step, open: gate.open };
  }

  /** A stream playing on the direct path, with a standby on the VPN whose reader got data (unless `standbyData` says otherwise). */
  async function withStandby(fakes: Fakes = {}, paths: PathStatus[] = [direct, vpn]) {
    const sources = new Set([play(main), play(standbyEngine)]);
    const fake = supervisor(paths, {
      created: [main, standbyEngine, own(3), own(4)],
      sources,
      hotStandby: { on: true },
      ...fakes,
    });
    // Starts the engine and the stream. Its standby starts as its session opens, which races it.
    await fake.instance.tick();
    await fake.instance.tick();
    await settle();
    await fake.instance.tick();
    return { ...fake, paths, sources };
  }

  /**
   * A stream playing on the direct path with a hot standby (see `withStandby`), and `path` made
   * the favourite then: a stream that starts with a favourite starts on it.
   */
  async function awayFrom(path: string, fakes: Fakes = {}, paths: PathStatus[] = [direct, vpn]) {
    const favourite = { path: null as string | null };
    const fake = await withStandby({ favourite, ...fakes }, paths);
    favourite.path = path;
    return fake;
  }

  /** A manual restart whose new session never opens until `open` is called. */
  async function restarting(fakes: Fakes = {}) {
    const hold: Hold = {};
    const fake = await withStandby({ hold, ...fakes });
    const gate = latch();
    hold.session = gate.promise;
    fake.instance.requestRestart();
    const step = fake.instance.tick();
    await settle();
    return { ...fake, step, open: gate.open };
  }

  /** Restarts the stream by hand while its engine refuses every new session. */
  async function stuck(fakes: Fakes = {}) {
    const hold: Hold = {};
    const fake = await withStandby({ hold, ...fakes });
    const refused = Promise.reject(new Error("engine said no"));
    refused.catch(() => undefined);
    hold.session = refused;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("stalled");
    return { ...fake, hold };
  }

  test("keeps a hot standby on the other path once the stream plays", async () => {
    const fake = await withStandby();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(fake.instance.view().standbys).toEqual([
      { path: "wg:a", state: "hot", engine: { name: standbyEngine.name, shared: false }, reason: null },
    ]);
    expect(fake.instance.assignments()).toEqual([
      { ip: main.ip, path: "direct" },
      { ip: standbyEngine.ip, path: "wg:a" },
    ]);
    // The transcoder reads the standby session, so the engine keeps pulling the stream.
    expect(fake.readers.at(-1)).toEqual([play(standbyEngine)]);
  });

  test("fails over to the hot standby soon after video stops, without starting an engine", async () => {
    const fake = await withStandby();
    fake.sources.delete(play(main));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    // A failover, not a start.
    expect(await startsFromStandby(fake)).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ engine: { name: standbyEngine.name, shared: false }, recoveries: 1 });
    expect(fake.real.active).toBe(play(standbyEngine));
    // The start and the failover both told the transcoder that the stream runs in full.
    expect(fake.toldInFull).toEqual([true, true]);
    expect(fake.creates()).toBe(2);
    expect(fake.removed).toEqual([]);
    expect(fake.restarted).toEqual([]);
    expect(fake.stopped).toEqual([`${main.baseUrl}/cmd`]);
    // The engine it left becomes the standby on its path.
    expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
    expect(fake.instance.assignments()).toEqual([
      { ip: standbyEngine.ip, path: "wg:a" },
      { ip: main.ip, path: "direct" },
    ]);

    expect(await succeeded(fake)).toEqual({});
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().state).toBe("playing");
    // The failover brought the video back.
    expect(await succeeded(fake)).toEqual({ failover: 1 });
    // It opened a new session there, which the transcoder reads.
    await fake.instance.tick();
    expect(fake.readers.at(-1)).toEqual([play(main)]);
  });

  test("stays on its engine while the transcoder follows a layout change of the broadcast", async () => {
    const fake = await withStandby();
    // The broadcast pauses, then moves its video: the transcoder starts ffmpeg again on the same session.
    fake.sources.delete(play(main));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    fake.real.layoutChangedAt = new Date(fake.clock.now - 1000).toISOString();
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(fake.handovers).toEqual([]);

    // The video is back within the few seconds that takes.
    fake.clock.now += 4000;
    fake.sources.add(play(main));
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(fake.instance.path).toBe("direct");
  });

  test("fails over when no video comes of a layout change", async () => {
    const fake = await withStandby();
    fake.sources.delete(play(main));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    fake.real.layoutChangedAt = new Date(fake.clock.now - 1000).toISOString();
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.handovers).toEqual([play(standbyEngine)]);
  });

  test("counts the time without video from a layout change, though a standby has newer data by then", async () => {
    const fake = await withStandby();
    // No frame for longer than a failover takes, but the broadcast changed its layout five seconds
    // ago. The standby got data since, so it would do for a failover: it is only too soon for one.
    fake.sources.delete(play(main));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    fake.real.layoutChangedAt = new Date(fake.clock.now - 5000).toISOString();
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    expect(fake.handovers).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("does not fail over to a standby whose data stopped with the layout change", async () => {
    const standbyData = new Set([play(standbyEngine)]);
    const fake = await withStandby({ standbyData });
    const lastFrameAt = fake.clock.now;
    // The stream's video stops; the standby still gets data five seconds later.
    fake.sources.delete(play(main));
    fake.clock.now = lastFrameAt + 5000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");

    // Then the broadcast changes its layout, and nothing comes of it on any path. Long enough
    // after the change for a failover, the standby is still hot, and its data is newer than the
    // stream's last frame: but not newer than the change, so it stopped with the stream.
    standbyData.clear();
    fake.real.layoutChangedAt = new Date(lastFrameAt + 6000).toISOString();
    fake.clock.now = lastFrameAt + 6000 + DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 500;
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
    expect(fake.instance.path).toBe("direct");
    expect(fake.handovers).toEqual([]);
  });

  test("remembers the engine and session it failed over to, for a restarted controller", async () => {
    const fake = await withStandby();
    expect(fake.saved()).toMatchObject({ ownEngine: main.name, session: { playbackUrl: play(main) } });
    fake.sources.delete(play(main));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.saved()).toMatchObject({
      ownEngine: standbyEngine.name,
      path: "wg:a",
      session: { playbackUrl: play(standbyEngine), commandUrl: `${standbyEngine.baseUrl}/cmd` },
    });
  });

  test("a restarted controller takes over the playback, removes the standby it finds and starts a new one", async () => {
    const saved = { playbackUrl: play(main), statUrl: `${main.baseUrl}/stat`, commandUrl: `${main.baseUrl}/cmd` };
    const next = own(3);
    const fake = supervisor([direct, vpn], {
      found: [standbyEngine, main],
      ownEngine: main.name,
      savedSession: saved,
      created: [next],
      sources: new Set([play(main), play(next)]),
      hotStandby: { on: true },
    });
    // The previous run's ffmpeg still reads the stream's session.
    fake.real.active = play(main);
    await fake.instance.tick();
    expect(fake.removed).toEqual([standbyEngine.containerId]);
    expect(fake.sessions()).toBe(0);

    await fake.instance.tick();
    await settle();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0, engine: { name: main.name } });
    expect(fake.instance.view().standbys).toEqual([
      { path: "wg:a", state: "hot", engine: { name: next.name, shared: false }, reason: null },
    ]);
    // Only the new standby opened a session, and no ffmpeg started: the stream's own went on.
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toEqual([]);
    // The first check stops the readers the previous run left at the transcoder.
    expect(fake.readers[0]).toEqual([]);
  });

  describe("while a restart takes long", () => {
    test("keeps a standby hot while no check runs", async () => {
      const fake = await restarting();
      fake.clock.now += 30_000;
      // Nobody asked the transcoder for 30 s, so its last data looks old.
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      await fake.instance.observe();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
      // The restart stopped the stream's session: nothing to show of it until the new one is polled.
      expect(fake.instance.view()).toMatchObject({ peers: { connected: null }, downloadKBps: null });
      fake.open();
      await fake.step;
    });

    test("goes on when the transcoder can't be reached", async () => {
      const transcoderDown = { on: false };
      const fake = await restarting({ transcoderDown });
      transcoderDown.on = true;
      fake.clock.now += 30_000;
      await expect(fake.instance.observe()).resolves.toBeUndefined();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      fake.open();
      await fake.step;
    });

    test("doesn't take the data of a standby that stopped for hot", async () => {
      const standbyData = new Set([play(standbyEngine)]);
      const fake = await restarting({ standbyData });
      standbyData.clear();
      fake.clock.now += 30_000;
      await fake.instance.observe();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      fake.open();
      await fake.step;
    });
  });

  describe("while the stream can't open a session", () => {
    test("keeps learning which standbys are hot", async () => {
      const fake = await stuck();
      for (let check = 0; check < 5; check += 1) {
        fake.clock.now += 6000;
        await fake.instance.tick();
      }
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
    });

    test("removes its standbys when hot standby is turned off", async () => {
      const hotStandby = { on: true };
      const fake = await stuck({ hotStandby });
      expect(fake.instance.view().standbys).toHaveLength(1);
      hotStandby.on = false;
      fake.clock.now += 6000;
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view().standbys).toEqual([]);
      expect(fake.removed).toEqual([standbyEngine.containerId]);
    });

    test("removes its standbys once it has not played for a while", async () => {
      const fake = await stuck();
      expect(fake.instance.view().standbys).toHaveLength(1);
      fake.clock.now += 11 * 60_000;
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view().standbys).toEqual([]);
    });
  });

  describe("while the stream starts", () => {
    test("starts a standby on the other path as its own session opens, and starts from it once it is hot", async () => {
      const fake = await opening();
      expect(fake.instance.path).toBe("direct");
      // At once, not on the next observation: a standby that starts now delivers sooner.
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      expect(fake.instance.assignments()).toEqual([
        { ip: main.ip, path: "direct" },
        { ip: standbyEngine.ip, path: "wg:a" },
      ]);

      // A long step: what observes the stream meanwhile keeps its standbys, as a check would. Once
      // the standby is hot, the start stops waiting for its own session and starts from it.
      await fake.instance.observe();
      await settle();
      // The transcoder reads it, though the stream has no pipeline yet.
      expect(fake.readers.at(-1)).toEqual([play(standbyEngine)]);
      await fake.instance.observe();
      await fake.step;
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.real.active).toBe(play(standbyEngine));
      // A start, not a recovery: no step counts, and the stream shows as starting until it plays.
      expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
      // Its own engine becomes the standby on the direct path, with the session it still opens.
      expect(fake.instance.view().standbys).toMatchObject([
        { path: "direct", state: "starting", engine: { name: main.name } },
      ]);
      expect(fake.sessions()).toBe(1);

      fake.open();
      await settle();
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a", recoveries: 0 });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", state: "hot" }]);
      expect(Object.keys(await timedStarts(fake))).toEqual(["standby"]);
      // One session on each engine: the one it opened on the direct path is that standby's.
      expect(fake.sessions()).toBe(2);
      expect(fake.stopped).toEqual([]);
      expect(fake.instance.assignments()).toEqual([
        { ip: standbyEngine.ip, path: "wg:a" },
        { ip: main.ip, path: "direct" },
      ]);
      expect(fake.creates()).toBe(2);
    });

    test("counts the stream data of the session its own engine kept for a standby from the first check after a failover to it", async () => {
      const ownStat = `${main.baseUrl}/stat`;
      const standbyStat = `${standbyEngine.baseUrl}/stat`;
      const totals = new Map([
        [ownStat, { downloaded: 3_000_000_000, uploaded: 1_000_000 }],
        [standbyStat, { downloaded: 50_000_000, uploaded: 0 }],
      ]);
      const gate = latch();
      const sources = new Set([play(main), play(standbyEngine)]);
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4)],
        sources,
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
        totals,
      });
      // The standby wins the start, and the session the stream opened stays on its engine, as the
      // standby on the direct path.
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      gate.open();
      await settle();
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a" });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", state: "hot" }]);
      // The standby's session counts from the stream's first check of it.
      totals.set(standbyStat, { downloaded: 51_000_000, uploaded: 0 });
      await fake.instance.tick();
      expect(await sessionBytes(fake)).toEqual({ down: 1_000_000, up: 0 });

      sources.delete(play(standbyEngine));
      fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("direct");
      await fake.instance.tick();
      await settle();
      // What it downloaded as a standby was never played: the count goes on from its first check.
      totals.set(ownStat, { downloaded: 3_002_000_000, uploaded: 1_000_000 });
      await fake.instance.tick();
      expect(await sessionBytes(fake)).toEqual({ down: 3_000_000, up: 0 });
    });

    test("holds it against the path when its own session there could not load its content after the standby started it", async () => {
      const gate = latch();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4)],
        sources: new Set([play(main), play(standbyEngine)]),
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
        loadFails: new Set(["direct"]),
      });
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      expect(fake.instance.path).toBe("wg:a");
      // Its own session on the direct path, which the standby there now has, could not load the content.
      gate.open();
      await settle();
      await fake.instance.tick();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a" });
      const { memory } = (fake.instance as unknown as { paths: { memory: Map<string, number> } }).paths;
      expect(memory.get("direct")).toBeCloseTo(0.25);
    });

    test("what observes it while it moves to the standby starts no other standby there", async () => {
      const gate = latch();
      const pause = latch();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4)],
        sources: new Set([play(main)]),
        standbyData: new Set([play(standbyEngine)]),
        // The transcoder gets video from it a few seconds into the handover.
        arrives: new Map([[play(standbyEngine), 6000]]),
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]), sleep: pause.promise },
      });
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await settle();
      expect(fake.instance.view().message).toContain("a standby delivered first");
      // The handover waits for video: an observation now finds no standby on the path it moves to.
      await fake.instance.observe();
      await settle();
      expect(fake.creates()).toBe(2);
      pause.open();
      await step;
      await settle();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
      expect(fake.creates()).toBe(2);
      gate.open();
    });

    test("goes on waiting for its own session when the standby brings it no video", async () => {
      const gate = latch();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set([play(main)]),
        // Its reader gets data, but the transcoder gets no video from it.
        standbyData: new Set([play(standbyEngine)]),
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await settle();
      // The standby goes back, and the transcoder stops reading it: the stream has no source of its
      // own yet that it would keep.
      expect(fake.instance.view()).toMatchObject({ state: "starting", message: "opening stream", path: "direct" });
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.transcoderStops()).toBe(1);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", engine: { name: standbyEngine.name } }]);
      // Nor is it tried again at once.
      await fake.instance.observe();
      expect(fake.handovers).toHaveLength(1);

      gate.open();
      await step;
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct", recoveries: 0 });
      expect(fake.real.active).toBe(play(main));
    });

    test("starts from the standby on its next check when its own session failed to open", async () => {
      const refused = Promise.withResolvers<undefined>();
      const standbyData = new Set<string>();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set([play(standbyEngine)]),
        standbyData,
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, refused.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      refused.reject(new Error("engine said no"));
      await step;
      expect(fake.instance.view()).toMatchObject({ state: "error", path: "direct" });

      standbyData.add(play(standbyEngine));
      await settle();
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
      // Its engine on the direct path became the standby there, which goes once it can't open a
      // session either (the fake engine doesn't answer the check that follows): the path gets a new
      // one later.
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct" }]);
      await settle();
      expect(fake.removed).toEqual([main.containerId]);
      expect(fake.creates()).toBe(2);
    });

    test("says why it could not start from the standby on its next check, while its next start waits", async () => {
      const refused = Promise.withResolvers<undefined>();
      const standbyData = new Set<string>();
      const transcoderStartFails = { left: 0 };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set([play(standbyEngine)]),
        standbyData,
        transcoderStartFails,
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, refused.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      refused.reject(new Error("engine said no"));
      await step;
      standbyData.add(play(standbyEngine));
      transcoderStartFails.left = 1;
      await settle();
      await fake.instance.tick();
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view()).toMatchObject({
        state: "error",
        message: "starting from wg:a failed: transcoder said no",
      });
    });

    test("lets go of its own engine as the standby there also when saving where it plays fails", async () => {
      const gate = latch();
      const failPathUpdates = { on: false };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4)],
        sources: new Set([play(main), play(standbyEngine)]),
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
        failPathUpdates,
      });
      const step = fake.instance.tick();
      await settle();
      failPathUpdates.on = true;
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      // It plays from the standby: its own engine is the standby on the direct path, with the
      // session it still opens.
      expect(fake.instance.view().engine).toEqual({ name: standbyEngine.name, shared: false });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
      expect(fake.instance.assignments()).toEqual([
        { ip: standbyEngine.ip, path: "wg:a" },
        { ip: main.ip, path: "direct" },
      ]);
      gate.open();
      await settle();
      expect(fake.sessions()).toBe(2);
      expect(fake.stopped).toEqual([]);
      expect(fake.creates()).toBe(2);
    });

    test("plays from its own session when that opens first, and keeps the standby", async () => {
      const fake = await opening();
      fake.open();
      await fake.step;
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct", recoveries: 0 });
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
      expect(fake.creates()).toBe(2);
    });

    test("starts from its standby once that is hot, when its own session opened and brings no video", async () => {
      const gate = latch();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set([play(standbyEngine)]),
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[standbyEngine.baseUrl, gate.promise]]) },
      });
      await fake.instance.tick();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "starting", path: "direct" });
      expect(fake.real.active).toBe(play(main));
      gate.open();
      await settle();
      // Within the startup grace: the path that delivers first wins, rather than a failover later.
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.real.active).toBe(play(standbyEngine));
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
      // Its own engine becomes the standby on the direct path, with a new session: the one that
      // brought nothing stops.
      expect(fake.stopped).toEqual([`${main.baseUrl}/cmd`]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
      expect(fake.creates()).toBe(2);
    });

    describe("on more than one other path", () => {
      const lower = own(3);

      /**
       * A stream that starts on the direct path, whose own session opens once `open` is called. Its
       * standby on the lower of the two other paths (wg:b) gets data, but the one on the better path
       * (wg:a) gets none until a test says so (`standbyData`); the transcoder gets video from either.
       */
      async function racing() {
        const gate = latch();
        const standbyData = new Set([play(lower)]);
        const sources = new Set([play(standbyEngine), play(lower)]);
        const fake = supervisor([direct, vpn, vpnB], {
          created: [main, standbyEngine, lower, own(4)],
          sources,
          standbyData,
          hotStandby: { on: true },
          hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
        });
        const step = fake.instance.tick();
        await settle();
        // Its standbys start one per observation, the better path first.
        await fake.instance.observe();
        await settle();
        await fake.instance.observe();
        await settle();
        expect(fake.instance.view().standbys).toMatchObject([
          { path: "wg:a", state: "warming", engine: { name: standbyEngine.name } },
          { path: "wg:b", state: "hot", engine: { name: lower.name } },
        ]);
        return { ...fake, step, standbyData, open: gate.open };
      }

      /** Observes the stream every five seconds for `seconds`, as while its own session opens. */
      async function observeFor(fake: Awaited<ReturnType<typeof racing>>, seconds: number): Promise<void> {
        for (let second = 0; second < seconds; second += 5) {
          fake.clock.now += 5000;
          await fake.instance.observe();
          await settle();
        }
      }

      test("starts from a standby on a lower path only once it is stable, while the better one warms up", async () => {
        const fake = await racing();
        // From zero on every path, so that the first start on one shows as an increase.
        expect(await startsFromStandby(fake, true)).toEqual(
          ["direct", "wg:a", "wg:b"].flatMap((path) =>
            ["best", "stable"].map((choice) => ({ stream: "s1", path, choice, value: 0 })),
          ),
        );
        // The lower path delivers first, but the stream would stay there: it waits for the better
        // path, or until the lower one has delivered steadily for a while.
        await observeFor(fake, DEFAULT_STANDBY_SETTINGS.favouriteAfterMs / 1000 - 5);
        expect(fake.instance.path).toBe("direct");
        expect(fake.handovers).toEqual([]);
        expect(fake.instance.view()).toMatchObject({ state: "starting", message: "opening stream" });

        await observeFor(fake, 5);
        await fake.step;
        expect(fake.instance.path).toBe("wg:b");
        expect(fake.handovers).toEqual([play(lower)]);
        expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
        // Its own engine is the standby on the direct path, with the session it still opens.
        expect(fake.instance.view().standbys).toMatchObject([
          { path: "direct", engine: { name: main.name } },
          { path: "wg:a", engine: { name: standbyEngine.name } },
        ]);
        expect(await pathSwitches(fake)).toEqual([]);
        expect(await startsFromStandby(fake)).toEqual([{ stream: "s1", path: "wg:b", choice: "stable", value: 1 }]);
        fake.open();
        await settle();
      });

      test("starts from the standby on the better path at once once that is hot, though a lower one delivered first", async () => {
        const fake = await racing();
        await observeFor(fake, 10);
        expect(fake.instance.path).toBe("direct");

        fake.standbyData.add(play(standbyEngine));
        fake.clock.now += 1000;
        await fake.instance.observe();
        await fake.step;
        expect(fake.instance.path).toBe("wg:a");
        expect(fake.handovers).toEqual([play(standbyEngine)]);
        expect(fake.instance.view().standbys).toMatchObject([
          { path: "direct", engine: { name: main.name } },
          { path: "wg:b", state: "hot", engine: { name: lower.name } },
        ]);
        expect(await startsFromStandby(fake)).toEqual([{ stream: "s1", path: "wg:a", choice: "best", value: 1 }]);
        fake.open();
        await settle();
      });

      test("what observes it while it moves to a standby starts no standby on another path either", async () => {
        const gate = latch();
        const pause = latch();
        const standbyStarts = new MoveSlots(1);
        const fake = supervisor([direct, vpn, vpnB], {
          created: [main, standbyEngine, lower, own(4)],
          sources: new Set([play(main)]),
          standbyData: new Set([play(standbyEngine)]),
          // The transcoder gets video from it a few seconds into the handover.
          arrives: new Map([[play(standbyEngine), 6000]]),
          hotStandby: { on: true },
          standbyStarts,
          hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]), sleep: pause.promise },
        });
        const step = fake.instance.tick();
        await settle();
        // Other streams' standbys hold the only start slot: the one on wg:b waits for it.
        expect(standbyStarts.tryTake()).toBe(true);
        await fake.instance.observe();
        await settle();
        expect(fake.instance.view().message).toContain("a standby delivered first");
        // The slot is free while the handover waits for video: an observation now starts nothing.
        standbyStarts.release();
        await fake.instance.observe();
        await settle();
        expect(fake.creates()).toBe(2);
        pause.open();
        await step;
        expect(fake.instance.path).toBe("wg:a");
        expect(fake.creates()).toBe(2);
        // Its checks start the one on wg:b once it plays.
        await fake.instance.tick();
        await settle();
        expect(fake.creates()).toBe(3);
        expect(fake.instance.view().standbys.map(({ path }) => path)).toEqual(["direct", "wg:b"]);
        gate.open();
      });
    });

    test("finishes a start from its standby whose video arrives after the handover gave up, as no path switch", async () => {
      const standbyData = new Set<string>();
      const arrives = new Map<string, number>();
      // No second try meanwhile: the start that gave up is the one that finishes.
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set(),
        standbyData,
        arrives,
        hotStandby: { on: true },
        standby: { policy },
      });
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "starting", path: "direct" });
      // Its own session opened and brings no video. Its standby gets hot, but the transcoder gets
      // video from it only after the handover gave up.
      standbyData.add(play(standbyEngine));
      const arrival = fake.clock.now + 60_000;
      arrives.set(play(standbyEngine), arrival);
      await fake.instance.tick();
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.path).toBe("direct");
      expect(await startsFromStandby(fake)).toEqual([]);

      fake.clock.now = arrival;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view()).toMatchObject({ engine: { name: standbyEngine.name }, recoveries: 0 });
      expect(await pathSwitches(fake)).toEqual([]);
      expect(await startsFromStandby(fake)).toEqual([{ stream: "s1", path: "wg:a", choice: "best", value: 1 }]);
    });

    test("video of a start's standby that arrives after the stream played from its own session is a path switch", async () => {
      const sources = new Set<string>();
      const standbyData = new Set<string>();
      const arrives = new Map<string, number>();
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources,
        standbyData,
        arrives,
        hotStandby: { on: true },
        standby: { policy },
      });
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      // Its own session opened and brings no video; its standby is hot, but no video comes of the
      // handover in time.
      standbyData.add(play(standbyEngine));
      await fake.instance.tick();
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.path).toBe("direct");

      // Then its own session delivers. The transcoder plays from it, and still waits for the
      // standby's video, as it does for a while after the handover gave up.
      sources.add(play(main));
      Object.assign(fake.real, { active: play(main), pending: play(standbyEngine), since: fake.clock.now });
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct" });
      arrives.set(play(standbyEngine), fake.clock.now + 5000);
      fake.clock.now += 5000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);
      expect(await startsFromStandby(fake)).toEqual([]);
    });

    test("a failover of a stream that never played is a path switch, also when its video arrives late", async () => {
      const standbyData = new Set<string>();
      const arrives = new Map<string, number>();
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set(),
        standbyData,
        arrives,
        hotStandby: { on: true },
        standby: { policy },
      });
      await fake.instance.tick();
      await settle();
      // Neither its own session nor its standby brings anything until its startup grace is over:
      // then its standby is hot, and recovery fails over to it, whose video comes only later.
      fake.clock.now += settings.startupGraceMs + 1000;
      standbyData.add(play(standbyEngine));
      const arrival = fake.clock.now + 60_000;
      arrives.set(play(standbyEngine), arrival);
      await fake.instance.tick();
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.view()).toMatchObject({ state: "stalled", path: "direct", recoveries: 1 });

      fake.clock.now = arrival;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);
      expect(await startsFromStandby(fake)).toEqual([]);
    });

    test("shows its recovery step again when a start from a standby during it brings no video", async () => {
      const hold: Hold = {};
      const standbyData = new Set<string>();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set(),
        standbyData,
        hotStandby: { on: true },
        hold,
      });
      await fake.instance.tick();
      await settle();
      // It never played: once its startup grace is over, the ladder restarts its pipeline, and its
      // standby races the new session, which takes long to open.
      const gate = latch();
      hold.sessionOn = new Map([[main.baseUrl, gate.promise]]);
      fake.clock.now += settings.startupGraceMs + 1000;
      const step = fake.instance.tick();
      await settle();
      const recovering = fake.instance.view();
      expect(recovering).toMatchObject({ state: "recovering", message: "no video after 61s; restart pipeline" });

      // Its standby is hot now, but the transcoder gets no video from it.
      standbyData.add(play(standbyEngine));
      await fake.instance.observe();
      await settle();
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.view()).toMatchObject({ state: "recovering", message: recovering.message, path: "direct" });
      gate.open();
      await step;
      expect(fake.instance.path).toBe("direct");
    });

    test("a stream that played before races nothing when it opens again: its failover is for that", async () => {
      const fake = await restarting();
      // The standby the stream had stays as it was, and the restart waits for its own session.
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", engine: { name: standbyEngine.name } }]);
      fake.open();
      await fake.step;
      expect(fake.instance.path).toBe("direct");
    });

    test("starts none before its engine has a path, as when the gateway's paths are unknown", async () => {
      const paths: PathStatus[] = [];
      const gate = latch();
      const fake = supervisor(paths, {
        created: [main, standbyEngine],
        sources: new Set(),
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
      });
      // It played on the direct path before, as after a controller restart.
      fake.instance.updateConfig({ ...stream, path: "direct" });
      const step = fake.instance.tick();
      await settle();
      // The paths come while its session opens: its engine has none at the gateway yet.
      paths.push(direct, vpn);
      await fake.instance.observe();
      await settle();
      expect(fake.instance.view().standbys).toEqual([]);
      expect(fake.creates()).toBe(1);
      gate.open();
      await step;
    });

    test("a stream that never plays keeps them for ten minutes from its start, then none", async () => {
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4), own(5), own(6)],
        sources: new Set(),
        standbyData: new Set(),
        hotStandby: { on: true },
      });
      await fake.instance.tick();
      await fake.instance.tick();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a" }]);
      const startedAt = fake.clock.now;
      // Checks until the clock is past `at` (recovery's waits move it on too).
      const checksUntil = async (at: number): Promise<void> => {
        while (fake.clock.now < at) {
          fake.clock.now += 10_000;
          await fake.instance.tick();
          await settle();
        }
      };
      await checksUntil(startedAt + 580_000);
      expect(fake.clock.now).toBeLessThan(startedAt + 600_000);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a" }]);
      await checksUntil(startedAt + 610_000);
      expect(fake.instance.view().standbys).toEqual([]);
      expect(fake.readers.at(-1)).toEqual([]);
    });
  });

  test("fails over to the hot standby before any other recovery step", async () => {
    const fake = await withStandby({ standby: { failoverAfterMs: 3_600_000 } });
    fake.sources.delete(play(main));
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().recoveries).toBe(1);
    expect(fake.restarted).toEqual([]);
    expect(fake.handovers).toEqual([play(standbyEngine)]);
  });

  test("a failover that brings no video leaves the stream where it was, and the ladder goes on", async () => {
    const standbyData = new Set([play(standbyEngine)]);
    const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
    const fake = await withStandby({ standbyData, standby: { policy } });
    fake.sources.delete(play(main));
    fake.sources.delete(play(standbyEngine));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    expect(fake.instance.view()).toMatchObject({ state: "stalled", engine: { name: main.name } });
    expect(fake.instance.view().message).toMatch(/^failing over to wg:a failed/);
    // The standby stays, but no failover tries it again for a while.
    expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a" }]);
    fake.clock.now += settings.startupGraceMs;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([play(standbyEngine)]);
    expect(fake.instance.view()).toMatchObject({ state: "recovering", path: "direct", recoveries: 2 });
    expect(fake.real.active).toBe(play(main));

    // The ladder's step brings the video back, not the failover that failed.
    fake.sources.add(play(main));
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct" });
    expect(await succeeded(fake)).toEqual({ "restart-pipeline": 1 });
  });

  test("a failover that gives up counts nothing when the stream then plays on by itself", async () => {
    const hold: Hold = {};
    const standbyData = new Set([play(standbyEngine)]);
    const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
    const fake = await withStandby({ standbyData, standby: { policy }, hold });
    fake.sources.delete(play(main));
    fake.sources.delete(play(standbyEngine));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    // The check sees the stall, and then the engine answers again while the failover waits.
    const gate = latch();
    hold.stats = new Map([[`${main.baseUrl}/stat`, gate.promise]]);
    const step = fake.instance.tick();
    await settle();
    fake.sources.add(play(main));
    hold.stats.clear();
    gate.open();
    await step;
    expect(fake.handovers).toEqual([play(standbyEngine)]);
    expect(fake.instance.view()).toMatchObject({ state: "stalled", path: "direct", recoveries: 1 });
    expect(fake.instance.view().message).toMatch(/^failing over to wg:a failed/);

    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct", recoveries: 1 });
    expect(await succeeded(fake)).toEqual({});
  });

  test("a path switch moves to the standby on the new path, even before it is hot", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
    fake.sources.delete(play(main));
    fake.paths[0] = { ...direct, up: false };
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.creates()).toBe(2);
    expect(fake.instance.view().engine?.name).toBe(standbyEngine.name);

    // The engine it left stays as the standby on its path for a while, in case the path comes back.
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
    expect(fake.removed).toEqual([]);
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.downGraceMs + 1000;
    await fake.instance.tick();
    await settle();
    expect(fake.removed).toEqual([main.containerId]);
    expect(fake.instance.view().standbys).toEqual([]);
  });

  test("starts a standby that brings no data again, and removes it after its third try", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.restarted).toEqual([standbyEngine.containerId, standbyEngine.containerId]);
    expect(fake.removed).toEqual([standbyEngine.containerId]);
    // The path stays listed while it waits for a new standby, with why the last one failed.
    expect(fake.instance.view().standbys).toEqual([
      { path: "wg:a", state: "failed", engine: null, reason: expect.stringMatching(/^no data for \d+s$/) as string },
    ]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("doesn't fail over while the transcoder can't be reached", async () => {
    const transcoderDown = { on: false };
    const fake = await withStandby({ transcoderDown });
    transcoderDown.on = true;
    for (let second = 0; second < 18; second += 2) {
      fake.clock.now += 2000;
      await fake.instance.tick();
    }
    expect(fake.instance.path).toBe("direct");
    expect(fake.handovers).toEqual([]);
  });

  test("doesn't fail over when the broadcast pauses on every path", async () => {
    const fake = await withStandby();
    fake.sources.clear();
    for (let second = 0; second < 18; second += 2) {
      fake.clock.now += 2000;
      await fake.instance.tick();
    }
    expect(fake.instance.path).toBe("direct");
    expect(fake.handovers).toEqual([]);
  });

  test("finishes a failover whose video arrives after it gave up", async () => {
    const standbyData = new Set([play(standbyEngine)]);
    const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
    const arrives = new Map<string, number>();
    const fake = await withStandby({ standbyData, arrives, standby: { policy } });
    fake.sources.delete(play(main));
    fake.sources.delete(play(standbyEngine));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    // The transcoder kept reading the standby, and its video comes now.
    arrives.set(play(standbyEngine), fake.clock.now);
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(standbyEngine.name);
    expect(fake.handovers).toEqual([play(standbyEngine)]);
    expect(fake.creates()).toBe(2);
    // The failover that gave up brought the video back after all.
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 1 });
    expect(await succeeded(fake)).toEqual({ failover: 1 });
  });

  test("leaves a standby alone while the transcoder still waits for its video", async () => {
    const standbyData = new Set([play(standbyEngine)]);
    const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
    // A standby that brings no data starts again at once.
    const fake = await withStandby({ standbyData, standby: { policy, warmupMs: 0 } });
    fake.sources.delete(play(main));
    fake.sources.delete(play(standbyEngine));
    fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    // The transcoder took over the standby's session from its reader, so no data comes from it
    // while the transcoder reads it. Starting it again would cut the video the transcoder waits for.
    standbyData.clear();
    await fake.instance.tick();
    await settle();
    expect(fake.restarted).toEqual([]);
    expect(fake.removed).toEqual([]);
  });

  test("starting a standby engine again waits for a start slot", async () => {
    const standbyStarts = new MoveSlots(1);
    const fake = await withStandby({ standbyData: new Set(), standbyStarts });
    // Another stream's standby starts meanwhile.
    expect(standbyStarts.tryTake()).toBe(true);
    for (let tick = 0; tick < 30; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.restarted).toEqual([]);
    standbyStarts.release();
    fake.clock.now += 5000;
    await fake.instance.tick();
    await settle();
    expect(fake.restarted).toEqual([standbyEngine.containerId]);
  });

  test("gives up on a path that keeps losing its standbys, until the path goes down", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    let removals = 0;
    for (let tick = 0; tick < 1000; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
      await settle();
      removals = fake.removed.length;
    }
    // Three rounds of three tries each, then no more.
    expect(removals).toBe(3);
    expect(fake.creates()).toBe(4);
    // It says so, rather than reading as if there were no other path to use.
    expect(fake.instance.view().standbys).toEqual([
      {
        path: "wg:a",
        state: "failed",
        engine: null,
        reason: expect.stringMatching(/^gave up, no data for \d+s$/) as string,
      },
    ]);

    fake.paths[1] = { ...vpn, up: false };
    await fake.instance.tick();
    fake.paths[1] = vpn;
    await fake.instance.tick();
    await settle();
    expect(fake.creates()).toBe(5);
    expect(fake.instance.view().standbys).toMatchObject([
      { path: "wg:a", state: expect.stringMatching(/starting|warming/) as string, reason: null },
    ]);
  });

  test("says why a standby is not hot: what its reader reports, and that its broadcast is stale", async () => {
    const standbyError = { value: "ffmpeg decoded no video from it" as string | null };
    const standbyStale = { on: false };
    const standbyData = new Set<string>();
    const fake = await withStandby({ standbyData, standbyError, standbyStale });
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toEqual([
      {
        path: "wg:a",
        state: "warming",
        engine: { name: standbyEngine.name, shared: false },
        reason: "ffmpeg decoded no video from it",
      },
    ]);
    standbyError.value = null;
    standbyStale.on = true;
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toMatchObject([
      { state: "warming", reason: "its broadcast sends no new data" },
    ]);
    // Once its data comes, there is nothing to say.
    standbyStale.on = false;
    standbyData.add(play(standbyEngine));
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toMatchObject([{ state: "hot", reason: null }]);
  });

  test("keeps the reader's note in the reason a failed standby gives, and says nothing once hot standby is off", async () => {
    const hotStandby = { on: true };
    const standbyError = { value: "the engine answered 500" as string | null };
    const fake = await withStandby({ standbyData: new Set(), standbyError, hotStandby });
    // After its first failed try it still exists, and gives that reason too.
    for (let tick = 0; tick < 200 && fake.restarted.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.instance.view().standbys).toMatchObject([
      { path: "wg:a", state: "failed", engine: { name: standbyEngine.name }, reason: "the engine answered 500" },
    ]);
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.instance.view().standbys).toMatchObject([
      { path: "wg:a", state: "failed", engine: null, reason: "the engine answered 500" },
    ]);
    hotStandby.on = false;
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toEqual([]);
  });

  test("gives a short phrase when a standby can't start, not the error with its address", async () => {
    const hotStandby = { on: false };
    const failEngineStarts = { on: false };
    const fake = await withStandby({ hotStandby, failEngineStarts, standbyData: new Set() });
    failEngineStarts.on = true;
    hotStandby.on = true;
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().standbys).toMatchObject([
      { path: "wg:a", state: "failed", engine: null, reason: "could not start its engine or session" },
    ]);
  });

  test("lists no path that failed standbys once the stream may no longer use the path", async () => {
    const allowed = { vpn: true };
    const pathAllowed = (path: string): boolean => path !== "wg:a" || allowed.vpn;
    const fake = await withStandby({ standbyData: new Set(), pathAllowed });
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "failed" }]);
    allowed.vpn = false;
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toEqual([]);
  });

  test("lists a path that waits for a standby only within the number of standbys it keeps", async () => {
    const fake = await withStandby({ standbyData: new Set(), standby: { maxPaths: 1 } }, [direct, vpn, vpnB]);
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    // The only slot went to the other path, which gets the standby now; the first waits behind it.
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().standbys.map(({ path }) => path)).toEqual(["wg:b"]);
  });

  test("forgets the failed rounds of a path the stream moves to", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    // The path gets a new standby after its wait, and the stream moves to that one.
    for (let tick = 0; tick < 200 && fake.creates() < 3; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.creates()).toBe(3);
    fake.sources.add(play(own(3)));
    fake.sources.delete(play(main));
    fake.paths[0] = { ...direct, up: false };
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().standbys.map(({ path }) => path)).not.toContain("wg:a");
  });

  test("removes its standbys once the stream hasn't played for a while, and starts none", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    fake.sources.clear();
    for (let tick = 0; tick < 90; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
      await settle();
      if (tick === 80) {
        expect(fake.instance.view().standbys).toEqual([]);
        expect(fake.removed).toContain(standbyEngine.containerId);
      }
    }
    // Meanwhile the recovery ladder goes on, but the stream keeps no standby.
    expect(fake.instance.view().standbys).toEqual([]);
    expect(fake.readers.at(-1)).toEqual([]);
  });

  test("moves to the standby once WireGuard only is on, and removes the engine it left", async () => {
    const policy = { wireguardOnly: false };
    const pathAllowed = (path: string): boolean => !policy.wireguardOnly || path !== "direct";
    const fake = await withStandby({ pathAllowed });
    policy.wireguardOnly = true;
    await fake.instance.tick();
    await settle();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view()).toMatchObject({ engine: { name: standbyEngine.name }, recoveries: 0 });
    expect(fake.creates()).toBe(2);
    expect(fake.removed).toEqual([main.containerId]);
    expect(fake.instance.view().standbys).toEqual([]);
    expect(fake.instance.assignments()).toEqual([{ ip: standbyEngine.ip, path: "wg:a" }]);
  });

  test("removes the standbys once hot standby is turned off", async () => {
    const hotStandby = { on: true };
    const fake = await withStandby({ hotStandby });
    hotStandby.on = false;
    await fake.instance.tick();
    await settle();
    expect(fake.removed).toEqual([standbyEngine.containerId]);
    expect(fake.unassigned).toEqual([standbyEngine.ip]);
    expect(fake.instance.view().standbys).toEqual([]);
    expect(fake.instance.assignments()).toEqual([{ ip: main.ip, path: "direct" }]);
    expect(fake.readers.at(-1)).toEqual([]);
  });

  test("keeps a standby on every other path, or on the best few", async () => {
    const all = await withStandby({}, [direct, vpn, vpnB]);
    // One starts per check.
    await all.instance.tick();
    await settle();
    expect(all.instance.view().standbys.map((standby) => standby.path)).toEqual(["wg:a", "wg:b"]);

    const best = await withStandby({ standby: { maxPaths: 1 } }, [direct, vpn, vpnB]);
    await best.instance.tick();
    await settle();
    expect(best.instance.view().standbys.map((standby) => standby.path)).toEqual(["wg:a"]);
  });

  test("starts no standby on a path the policy turned off", async () => {
    const fake = await withStandby({ pathAllowed: (path) => path !== "wg:a" }, [direct, vpn, vpnB]);
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().standbys.map((standby) => standby.path)).toEqual(["wg:b"]);
  });

  test("removes the standbys when the stream stops", async () => {
    const fake = await withStandby();
    await fake.instance.stop(true);
    expect(fake.removed).toContain(standbyEngine.containerId);
    expect(fake.readers.at(-1)).toEqual([]);
  });

  describe("with a favourite path", () => {
    const { favouriteAfterMs } = DEFAULT_STANDBY_SETTINGS;

    test("starts a stream on the favourite path", async () => {
      const fake = supervisor([direct, vpn], { favourite: { path: "wg:a" } });
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
    });

    test("moves a stream that plays to it once its standby there was hot for 20 s, as no recovery", async () => {
      const fake = await awayFrom("wg:a");
      // The standby is hot since the last check.
      await checkFor(fake, favouriteAfterMs / 1000 - 1);
      expect(fake.instance.path).toBe("direct");
      expect(fake.handovers).toEqual([]);

      fake.clock.now += 1000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      // It played all along, so it never showed anything else, and nothing started or went.
      expect(fake.instance.view()).toMatchObject({
        state: "playing",
        message: "moving to the favourite path; moving from direct to wg:a",
        engine: { name: standbyEngine.name, shared: false },
        recoveries: 0,
      });
      expect(fake.creates()).toBe(2);
      expect(fake.removed).toEqual([]);
      expect(fake.saved()).toMatchObject({ path: "wg:a", ownEngine: standbyEngine.name });
      expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);

      // The engine it left is the standby on its path, and the stream stays on the favourite.
      await checkFor(fake, 60);
      expect(fake.instance.view()).toMatchObject({ state: "playing", message: null, recoveries: 0 });
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().standbys).toMatchObject([
        { path: "direct", state: "hot", engine: { name: main.name } },
      ]);
      expect(fake.handovers).toHaveLength(1);
      expect(await succeeded(fake)).toEqual({});
    });

    test("moves at once to a path made the favourite while its standby was hot for long", async () => {
      const favourite = { path: null as string | null };
      const fake = await withStandby({ favourite });
      await checkFor(fake, 60);
      expect(fake.instance.path).toBe("direct");
      favourite.path = "wg:a";
      await checkFor(fake, 1);
      expect(fake.instance.path).toBe("wg:a");
      // A move, not a start.
      expect(await startsFromStandby(fake)).toEqual([]);
    });

    test("counts the 20 s again from when a standby that stopped getting data is hot again", async () => {
      const standbyData = new Set([play(standbyEngine)]);
      const fake = await awayFrom("wg:a", { standbyData });
      await checkFor(fake, 15);
      // No data for longer than a standby stays hot without. It was hot for 20 s meanwhile, but
      // with no data lately the stream does not move to it.
      standbyData.clear();
      await checkFor(fake, DEFAULT_STANDBY_SETTINGS.hotWithinMs / 1000 + 1);
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      standbyData.add(play(standbyEngine));
      await checkFor(fake, favouriteAfterMs / 1000);
      expect(fake.instance.path).toBe("direct");
      await checkFor(fake, 1);
      expect(fake.instance.path).toBe("wg:a");
    });

    test("does not move on a check the transcoder did not answer", async () => {
      const transcoderDown = { on: false };
      const fake = await awayFrom("wg:a", { transcoderDown });
      await checkFor(fake, favouriteAfterMs / 1000 - 1);
      transcoderDown.on = true;
      await checkFor(fake, 3);
      expect(fake.instance.path).toBe("direct");
      expect(fake.handovers).toEqual([]);

      // It answers again, and the standby got data all along: the stream moves on that check.
      transcoderDown.on = false;
      await checkFor(fake, 1);
      expect(fake.instance.path).toBe("wg:a");
    });

    test("leaves a stream that gets no video to its failover, which goes to the favourite path and counts", async () => {
      const fake = await awayFrom("wg:a");
      await checkFor(fake, 12);
      // Its video stops while the standby goes on. Until a failover is due it still counts as playing.
      fake.sources.delete(play(main));
      await checkFor(fake, DEFAULT_STANDBY_SETTINGS.failoverAfterMs / 1000 - 1);
      expect(fake.instance.path).toBe("direct");
      // The standby is hot for 20 s on this check, and no video came for 8 s: that is a failover.
      await checkFor(fake, 1);
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().recoveries).toBe(1);
      await checkFor(fake, 1);
      expect(await succeeded(fake)).toEqual({ failover: 1 });
    });

    test("moves no stream that doesn't play: one that starts again without video fails over instead", async () => {
      const favourite = { path: null as string | null };
      const fake = await restarting({ favourite });
      favourite.path = "wg:a";
      // Its engine brings no video after the restart, while its standby on the favourite path is
      // hot for 20 s by the time its new session opens.
      fake.sources.delete(play(main));
      fake.clock.now += favouriteAfterMs;
      await fake.instance.observe();
      fake.open();
      await fake.step;

      // It starts, so it doesn't play: nothing moves it while it has the time a start gets.
      await checkFor(fake, 10);
      expect(fake.instance.view().state).not.toBe("playing");
      expect(fake.instance.path).toBe("direct");
      expect(fake.handovers).toEqual([]);

      // Then it is a stall, and the failover to the favourite path's standby counts as one.
      await checkFor(fake, settings.startupGraceMs / 1000);
      expect(fake.instance.path).toBe("wg:a");
      // The restart by hand, and the failover.
      expect(fake.instance.view().recoveries).toBe(2);
      await checkFor(fake, 1);
      expect(await succeeded(fake)).toEqual({ failover: 1 });
    });

    test("starts the 20 s over when a standby's data stops for long while a step takes long", async () => {
      const favourite = { path: null as string | null };
      const standbyData = new Set([play(standbyEngine)]);
      const fake = await restarting({ favourite, standbyData });
      favourite.path = "wg:a";
      // No check runs while the step waits: only the timer asks the transcoder about the standbys.
      standbyData.clear();
      fake.clock.now += DEFAULT_STANDBY_SETTINGS.hotWithinMs + 1000;
      await fake.instance.observe();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      standbyData.add(play(standbyEngine));
      fake.clock.now += 1000;
      await fake.instance.observe();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
      fake.open();
      await fake.step;

      // Hot again for a second by now, not for the 12 s since the step began or the time before it.
      await checkFor(fake, favouriteAfterMs / 1000 - 2);
      expect(fake.instance.path).toBe("direct");
      expect(fake.handovers).toEqual([]);
      await checkFor(fake, 2);
      expect(fake.instance.path).toBe("wg:a");
    });

    test("finishes a move whose video arrives after it gave up, as no recovery", async () => {
      const standbyData = new Set([play(standbyEngine)]);
      const sources = new Set([play(main)]);
      const arrives = new Map<string, number>();
      // No second try meanwhile: the move that gave up is the one that finishes.
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = await awayFrom("wg:a", { standbyData, sources, arrives, standby: { policy } });
      await checkFor(fake, favouriteAfterMs / 1000);
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.path).toBe("direct");

      // The transcoder still waits for the standby's video, which comes now.
      arrives.set(play(standbyEngine), fake.clock.now);
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().engine?.name).toBe(standbyEngine.name);
      expect(fake.handovers).toHaveLength(1);
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
      expect(await succeeded(fake)).toEqual({});
      expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);
    });

    test("gives a path that was given up a new round of standbys once it is the favourite", async () => {
      const favourite = { path: null as string | null };
      const fake = await withStandby({ standbyData: new Set(), favourite });
      const run = async (): Promise<void> => {
        for (let tick = 0; tick < 1000; tick += 1) {
          fake.clock.now += 10_000;
          await fake.instance.tick();
          await settle();
        }
      };
      // Three rounds of three tries each, then no more.
      await run();
      expect(fake.removed).toHaveLength(3);
      expect(fake.creates()).toBe(4);

      favourite.path = "wg:a";
      await run();
      expect(fake.removed).toHaveLength(6);
      expect(fake.creates()).toBe(7);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "failed", engine: null }]);
    });

    test("stays where it is while hot standby is off", async () => {
      const fake = await awayFrom("wg:a", { hotStandby: { on: false } });
      await checkFor(fake, 60);
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view().standbys).toEqual([]);
      expect(fake.creates()).toBe(1);
    });

    test("stays where it is while the favourite is down, or the policy turned it off", async () => {
      const down = await awayFrom("wg:b", {}, [direct, vpn, { ...vpnB, up: false }]);
      await checkFor(down, 60);
      expect(down.instance.path).toBe("direct");
      expect(down.instance.view().standbys.map(({ path }) => path)).toEqual(["wg:a"]);

      const off = await awayFrom("wg:a", { pathAllowed: (path) => path !== "wg:a" });
      await checkFor(off, 60);
      expect(off.instance.path).toBe("direct");
      expect(off.instance.view().standbys).toEqual([]);
    });

    test("leaves a stream where it is when the move brings no video, and tries again once it is stable again", async () => {
      // The standby's reader gets data, but the stream's pipeline gets no video from it.
      const standbyData = new Set([play(standbyEngine)]);
      const sources = new Set([play(main)]);
      const fake = await awayFrom("wg:a", { standbyData, sources });
      await checkFor(fake, favouriteAfterMs / 1000);
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view().engine).toEqual({ name: main.name, shared: false });
      expect(fake.removed).toEqual([]);

      await checkFor(fake, 1);
      expect(fake.instance.view()).toMatchObject({ state: "playing", message: null, recoveries: 0 });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", engine: { name: standbyEngine.name } }]);

      // Its video comes now, but it has to be hot for 20 s again first.
      sources.add(play(standbyEngine));
      await checkFor(fake, favouriteAfterMs / 1000 - 2);
      expect(fake.handovers).toHaveLength(1);
      await checkFor(fake, 5);
      expect(fake.handovers).toHaveLength(2);
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().recoveries).toBe(0);
    });

    test("keeps its standby on the favourite path first, also when another path has the only one", async () => {
      const favourite = { path: null as string | null };
      const sources = new Set([play(main), play(standbyEngine), play(own(3))]);
      const fake = await withStandby({ favourite, sources, standby: { maxPaths: 1 } }, [direct, vpn, vpnB]);
      expect(fake.instance.view().standbys.map(({ path }) => path)).toEqual(["wg:a"]);

      favourite.path = "wg:b";
      await checkFor(fake, 2);
      expect(fake.removed).toEqual([standbyEngine.containerId]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:b", engine: { name: own(3).name } }]);
      await checkFor(fake, favouriteAfterMs / 1000 + 2);
      expect(fake.instance.path).toBe("wg:b");
    });

    test("leaves the other path its standby until a start slot is free for the favourite's", async () => {
      const favourite = { path: null as string | null };
      const standbyStarts = new MoveSlots(1);
      const sources = new Set([play(main), play(standbyEngine), play(own(3))]);
      const fake = await withStandby({ favourite, sources, standbyStarts, standby: { maxPaths: 1 } }, [
        direct,
        vpn,
        vpnB,
      ]);
      // Another stream's standby starts meanwhile.
      expect(standbyStarts.tryTake()).toBe(true);
      favourite.path = "wg:b";
      await checkFor(fake, 10);
      expect(fake.removed).toEqual([]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);

      standbyStarts.release();
      await checkFor(fake, 2);
      expect(fake.removed).toEqual([standbyEngine.containerId]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:b", engine: { name: own(3).name } }]);
    });

    test("two streams that check at once never drop a standby for a start slot only one of them gets", async () => {
      const favourite = { path: null as string | null };
      const standbyStarts = new MoveSlots(1);
      const paths = [direct, vpn, vpnB];
      const stream = async () => {
        const sources = new Set([play(main), play(standbyEngine), play(own(3))]);
        return withStandby({ favourite, sources, standbyStarts, standby: { maxPaths: 1 } }, paths);
      };
      const streams = [await stream(), await stream()];
      favourite.path = "wg:b";
      const standbys = (): string[] =>
        streams.map((fake) =>
          fake.instance
            .view()
            .standbys.map(({ path }) => path)
            .join(","),
        );
      // Both see the favourite path without a standby on the same check, and one slot is free.
      for (const fake of streams) {
        fake.clock.now += 1000;
      }
      await Promise.all(streams.map(async (fake) => fake.instance.tick()));
      // Before the background work goes on: one has the slot, and the other still has its standby.
      expect(standbys().toSorted((a, b) => a.localeCompare(b, "en"))).toEqual(["wg:a", "wg:b"]);
      await settle();
      expect(streams.map((fake) => fake.removed.length).toSorted((a, b) => a - b)).toEqual([0, 1]);

      // The slot is free again: the other one follows.
      for (const fake of streams) {
        await checkFor(fake, 2);
      }
      expect(standbys()).toEqual(["wg:b", "wg:b"]);
      expect(streams.map((fake) => fake.removed)).toEqual([[standbyEngine.containerId], [standbyEngine.containerId]]);
    });

    test("leaves the other path its standby while the favourite waits for its next try", async () => {
      // Only the standbys on wg:a get data: the favourite's never do.
      const standbyData = new Set<string>();
      const created = Array.from({ length: 12 }, (_, index) => own(index + 1));
      const fake = await awayFrom("wg:b", { standbyData, created, standby: { maxPaths: 1 } }, [direct, vpn, vpnB]);
      const paths: string[] = [];
      for (let tick = 0; tick < 2000; tick += 1) {
        standbyData.clear();
        for (const { ip, path } of fake.instance.assignments()) {
          if (path === "wg:a") {
            standbyData.add(`http://${ip}:6878/play`);
          }
        }
        fake.clock.now += 5000;
        await fake.instance.tick();
        await settle();
        paths.push(
          fake.instance
            .view()
            .standbys.filter(({ engine }) => engine !== null)
            .map(({ path }) => path)
            .join(","),
        );
      }
      // The favourite got three rounds of standbys, and each took the other path's standby once:
      // six engines went. While it waited between the rounds, and since it was given up, the other
      // path has kept its own.
      expect(fake.removed).toHaveLength(6);
      expect(fake.creates()).toBe(8);
      expect(paths.at(-1)).toBe("wg:a");
      expect(fake.instance.view().standbys.find(({ path }) => path === "wg:a")).toMatchObject({ state: "hot" });
      expect(fake.instance.path).toBe("direct");
    });

    test("fails over to the standby on the favourite path before a better one", async () => {
      const sources = new Set([play(main), play(standbyEngine), play(own(3))]);
      const fake = await awayFrom("wg:b", { sources }, [direct, vpn, vpnB]);
      await checkFor(fake, 2);
      expect(fake.instance.view().standbys).toMatchObject([
        { path: "wg:a", state: "hot", engine: { name: standbyEngine.name } },
        { path: "wg:b", state: "hot", engine: { name: own(3).name } },
      ]);
      sources.delete(play(main));
      fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:b");
      expect(fake.instance.view().recoveries).toBe(1);
    });
  });

  describe("with engines shared per path", () => {
    const onDirect = sharedOn("direct", 20);
    const onVpn = sharedOn("wg:a", 21);

    function sharedEngines(demotes = true) {
      const byPath = new Map([
        ["direct", onDirect],
        ["wg:a", onVpn],
      ]);
      const calls: string[] = [];
      const shared = {
        acquire: (path: string, _stream: string, role = "play") => {
          calls.push(`acquire ${path} as ${role}`);
          return Promise.resolve(byPath.get(path));
        },
        rejoin: (handle: EngineHandle, _stream: string, role = "play") => {
          calls.push(`rejoin ${handle.sharedPath ?? "?"} as ${role}`);
          return Promise.resolve(handle);
        },
        release: (handle: EngineHandle) => {
          calls.push(`release ${handle.sharedPath ?? "?"}`);
          return Promise.resolve();
        },
        releaseStandby: (handle: EngineHandle) => {
          calls.push(`release standby on ${handle.sharedPath ?? "?"}`);
          return Promise.resolve();
        },
        promote: (handle: EngineHandle) => {
          calls.push(`promote ${handle.sharedPath ?? "?"}`);
          return true;
        },
        demote: (handle: EngineHandle) => {
          calls.push(`demote ${handle.sharedPath ?? "?"}`);
          return demotes;
        },
        isCurrent: () => true,
        reportFailure: () => false,
        restart: () => true,
      } as unknown as SharedEngines;
      return { shared, calls };
    }

    test("a stream that took over its own engine after a controller restart keeps standbys until it moves to the shared engine", async () => {
      const pool = sharedEngines();
      const sources = new Set([play(main), play(standbyEngine), play(onDirect)]);
      const fake = supervisor([direct, vpn], {
        found: [main],
        ownEngine: main.name,
        savedSession: session,
        created: [standbyEngine, own(3)],
        shared: pool.shared,
        sharing: { on: true },
        sources,
      });
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view()).toMatchObject({
        state: "playing",
        engine: { name: main.name, shared: false },
        standbys: [{ path: "wg:a", state: "hot", engine: { name: standbyEngine.name, shared: false } }],
      });
      expect(pool.calls).toEqual([]);

      // Nobody reported watching it by then.
      fake.clock.now += IN_FULL_AFTER_RESTART_MS;
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view()).toMatchObject({ engine: { name: onDirect.name, shared: true }, standbys: [] });
      expect(fake.removed).toEqual(expect.arrayContaining([main.containerId, standbyEngine.containerId]));
    });

    test("keeps a standby session on the other path's shared engine, and fails over to it", async () => {
      const pool = sharedEngines();
      const sources = new Set([play(onDirect), play(onVpn)]);
      const fake = await withStandby({ shared: pool.shared, sharing: { on: true }, sources });
      expect(pool.calls).toEqual(["acquire direct as play", "acquire wg:a as standby"]);
      expect(fake.instance.view().standbys).toEqual([
        { path: "wg:a", state: "hot", engine: { name: onVpn.name, shared: true }, reason: null },
      ]);
      // The shared engines manage their gateway paths.
      expect(fake.instance.assignments()).toEqual([]);

      sources.delete(play(onDirect));
      fake.clock.now += settings.stallAfterMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().engine).toEqual({ name: onVpn.name, shared: true });
      expect(fake.creates()).toBe(0);
      expect(pool.calls.slice(2)).toEqual(["promote wg:a", "release direct"]);

      // The path it left gets a standby session on its shared engine.
      await fake.instance.tick();
      await settle();
      expect(pool.calls.at(-1)).toBe("acquire direct as standby");
    });

    test("starts from the other path's standby session if it delivers first, and keeps its own as the standby", async () => {
      const pool = sharedEngines();
      const gate = latch();
      const fake = supervisor([direct, vpn], {
        shared: pool.shared,
        sharing: { on: true },
        sources: new Set([play(onDirect), play(onVpn)]),
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[onDirect.baseUrl, gate.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view()).toMatchObject({ engine: { name: onVpn.name, shared: true }, recoveries: 0 });
      // The session the stream still opens on the direct path's engine is its standby session there.
      expect(pool.calls).toEqual([
        "acquire direct as play",
        "acquire wg:a as standby",
        "promote wg:a",
        "demote direct",
      ]);
      expect(fake.instance.view().standbys).toMatchObject([
        { path: "direct", state: "starting", engine: { name: onDirect.name, shared: true } },
      ]);

      gate.open();
      await settle();
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a" });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", state: "hot" }]);
      expect(fake.sessions()).toBe(2);
      expect(fake.stopped).toEqual([]);
      expect(pool.calls.slice(4)).toEqual([]);
      expect(fake.creates()).toBe(0);
    });

    test("stops the session it still opens on an engine that is gone, once it opens", async () => {
      const pool = sharedEngines(false);
      const gate = latch();
      const fake = supervisor([direct, vpn], {
        shared: pool.shared,
        sharing: { on: true },
        sources: new Set([play(onDirect), play(onVpn)]),
        hotStandby: { on: true },
        hold: { sessionOn: new Map([[onDirect.baseUrl, gate.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      expect(fake.instance.path).toBe("wg:a");
      // The direct path's engine was replaced meanwhile: the stream leaves it.
      expect(pool.calls.slice(2)).toEqual(["promote wg:a", "demote direct", "release direct"]);
      expect(fake.stopped).toEqual([]);
      gate.open();
      await settle();
      expect(fake.stopped).toEqual([`${onDirect.baseUrl}/cmd`]);
    });

    test("moves to the favourite path's shared engine once its standby session there is stable", async () => {
      const pool = sharedEngines();
      const sources = new Set([play(onDirect), play(onVpn)]);
      const favourite = { path: null as string | null };
      const fake = await withStandby({ shared: pool.shared, sharing: { on: true }, sources, favourite });
      favourite.path = "wg:a";
      for (let second = 0; second < DEFAULT_STANDBY_SETTINGS.favouriteAfterMs / 1000; second += 1) {
        fake.clock.now += 1000;
        await fake.instance.tick();
      }
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view()).toMatchObject({ engine: { name: onVpn.name, shared: true }, recoveries: 0 });
      expect(fake.creates()).toBe(0);
      expect(pool.calls.slice(2)).toEqual(["promote wg:a", "release direct"]);
    });

    test("a standby session that brings no data checks its shared engine before it opens again", async () => {
      const pool = sharedEngines();
      const sources = new Set([play(onDirect), play(onVpn)]);
      const fake = await withStandby({ shared: pool.shared, sharing: { on: true }, sources, standbyData: new Set() });
      for (let tick = 0; tick < 40 && !pool.calls.includes("rejoin wg:a as standby"); tick += 1) {
        fake.clock.now += 5000;
        await fake.instance.tick();
        await settle();
      }
      // Maybe no stream plays from that engine, and then nothing else would notice that it stopped.
      expect(pool.calls).toEqual(["acquire direct as play", "acquire wg:a as standby", "rejoin wg:a as standby"]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", engine: { name: onVpn.name } }]);
      expect(fake.creates()).toBe(0);
    });

    /** The sessions opened and stopped on the VPN's shared engine, in order. */
    const onVpnEvents = (events: readonly string[]): string[] =>
      events.filter((event) => event.includes(onVpn.baseUrl));

    test("a path switch takes the session its standby on the target's engine still opens, and opens none next to it", async () => {
      const pool = sharedEngines();
      const gate = latch();
      const sources = new Set([play(onDirect), play(onVpn)]);
      const hold: Hold = { sessionOn: new Map([[onVpn.baseUrl, gate.promise]]) };
      const fake = await withStandby({ shared: pool.shared, sharing: { on: true }, sources, hold });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "starting" }]);

      // The direct path goes down while the standby still opens its session on the VPN's engine.
      sources.delete(play(onDirect));
      fake.paths[0] = { ...direct, up: false };
      fake.clock.now += settings.stallAfterMs + 1000;
      const step = fake.instance.tick();
      await settle();
      expect(onVpnEvents(fake.events)).toEqual([`open ${onVpn.baseUrl}`]);
      gate.open();
      await step;
      // A second session there would end with the standby's, which stops once the stream plays there.
      expect(fake.instance.view()).toMatchObject({ path: "wg:a", engine: { name: onVpn.name, shared: true } });
      expect(onVpnEvents(fake.events)).toEqual([`open ${onVpn.baseUrl}`]);
      expect(pool.calls.slice(2)).toEqual(["promote wg:a", "release direct"]);
      expect(await secondSessionsAvoided(fake)).toEqual({ took: 1 });
      await fake.instance.tick();
      await settle();
      expect(onVpnEvents(fake.events)).toEqual([`open ${onVpn.baseUrl}`]);
    });

    test("a path switch takes the session of a standby that a failover failed to, and opens none next to it", async () => {
      const pool = sharedEngines();
      const sources = new Set([play(onDirect), play(onVpn)]);
      const standbyData = new Set([play(onVpn)]);
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = await withStandby({
        shared: pool.shared,
        sharing: { on: true },
        sources,
        standbyData,
        standby: { policy },
      });
      // A failover that brings no video leaves the standby blocked for a while.
      sources.delete(play(onDirect));
      sources.delete(play(onVpn));
      fake.clock.now += DEFAULT_STANDBY_SETTINGS.failoverAfterMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.view().message).toMatch(/^failing over to wg:a failed/);
      expect(fake.instance.path).toBe("direct");

      // The transcoder gives up on the handover, and the ladder goes on.
      fake.clock.now += settings.handoverTimeoutMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("direct");

      // The standby's video comes, and the direct path goes down: the path switch goes to its engine,
      // with no session of the stream's own next to the standby's.
      sources.add(play(onVpn));
      fake.paths[0] = { ...direct, up: false };
      fake.clock.now += settings.recoveryMaxDelayMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ path: "wg:a", engine: { name: onVpn.name, shared: true } });
      expect(onVpnEvents(fake.events)).toEqual([`open ${onVpn.baseUrl}`]);
      expect(await secondSessionsAvoided(fake)).toEqual({ took: 1 });
    });

    test("a path switch waits until the standby that went while it opened its session stopped it, then opens its own", async () => {
      const pool = sharedEngines();
      const gate = latch();
      const hotStandby = { on: true };
      const sources = new Set([play(onDirect), play(onVpn)]);
      const hold: Hold = { sessionOn: new Map([[onVpn.baseUrl, gate.promise]]) };
      const fake = await withStandby({ shared: pool.shared, sharing: { on: true }, sources, hotStandby, hold });
      // Hot standby is turned off while the standby opens its session: it goes once that is done.
      hotStandby.on = false;
      await fake.instance.tick();
      await settle();

      sources.delete(play(onDirect));
      fake.paths[0] = { ...direct, up: false };
      fake.clock.now += settings.stallAfterMs + 1000;
      const step = fake.instance.tick();
      await settle();
      expect(onVpnEvents(fake.events)).toEqual([`open ${onVpn.baseUrl}`]);
      gate.open();
      await step;
      // The standby's stop came first: a stop after the stream's own session opened would have ended it.
      expect(fake.instance.view()).toMatchObject({ path: "wg:a", engine: { name: onVpn.name, shared: true } });
      expect(onVpnEvents(fake.events)).toEqual([
        `open ${onVpn.baseUrl}`,
        `stop ${onVpn.baseUrl}/cmd`,
        `open ${onVpn.baseUrl}`,
      ]);
      expect(await secondSessionsAvoided(fake)).toEqual({ removed: 1 });
    });

    test("replaces the standbys of its own with sessions on shared engines once sharing is on", async () => {
      const pool = sharedEngines();
      const sharing = { on: false };
      const sources = new Set([play(main), play(standbyEngine), play(onDirect), play(onVpn)]);
      const fake = await withStandby({ shared: pool.shared, sharing, sources });
      sharing.on = true;
      for (let tick = 0; tick < 10; tick += 1) {
        fake.clock.now += 1000;
        await fake.instance.tick();
        await settle();
      }
      expect(fake.instance.view().engine).toEqual({ name: onDirect.name, shared: true });
      expect(fake.removed).toEqual(expect.arrayContaining([main.containerId, standbyEngine.containerId]));
      expect(fake.instance.view().standbys).toEqual([
        { path: "wg:a", state: "hot", engine: { name: onVpn.name, shared: true }, reason: null },
      ]);
      expect(fake.instance.assignments()).toEqual([]);
    });
  });
});

describe("the figures of a stream during a long step", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const replacement: EngineHandle = {
    ...engine,
    containerId: "c2",
    name: "aceswarm-engine-s1-2",
    generation: 2,
    ip: "172.31.250.11",
    baseUrl: "http://172.31.250.11:6878",
  };
  const oldStat = `${engine.baseUrl}/stat`;
  /** Peers of the engine the stream plays from and of the one it moves to. */
  const peersOf = (peers: { value: number }) => (statUrl: string) => (statUrl === oldStat ? peers.value : 2);

  /** A stream that plays from its own engine on the direct path, until the policy turns that path off. */
  async function playing() {
    const { state, pathAllowed } = policy(false);
    const hold: Hold = {};
    const peers = { value: 5 };
    const fake = supervisor([direct, vpn], {
      created: [engine, replacement],
      video: { on: true },
      handover: "delivers",
      pathAllowed,
      hold,
      peersOf: peersOf(peers),
    });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", lastFrameAt: iso(fake.clock.now) });
    /** Turns the direct path off: the move to the VPN waits for the new engine's session until `open`. */
    const move = async () => {
      const gate = latch();
      hold.session = gate.promise;
      state.on = true;
      const step = fake.instance.tick();
      await settle();
      return { step, open: gate.open };
    };
    return { ...fake, hold, peers, move };
  }

  test("a playing stream keeps its video time, peers and speed while it moves to another engine", async () => {
    const fake = await playing();
    const before = fake.clock.now;
    const moving = await fake.move();
    fake.clock.now += 40_000;
    fake.peers.value = 7;
    // No check ran for 40 s, so far: the old engine delivers all the while.
    expect(fake.instance.view()).toMatchObject({ lastFrameAt: iso(before), peers: { connected: 5 } });

    await fake.instance.observe();
    expect(fake.instance.view()).toMatchObject({ state: "switching", lastFrameAt: iso(fake.clock.now) });
    expect(fake.instance.view().peers.connected).toBe(7);

    moving.open();
    await moving.step;
    expect(fake.instance.path).toBe("wg:a");
  });

  test("shows no peers once the stream moved, until the new engine's are polled", async () => {
    const fake = await playing();
    const moving = await fake.move();
    moving.open();
    await moving.step;
    // The old engine's are gone, and the commit doesn't wait to poll the new one.
    expect(fake.instance.view().peers.connected).toBeNull();
    await fake.instance.observe();
    expect(fake.instance.view().peers.connected).toBe(2);
  });

  test("drops what an observation polled from an engine the stream has left", async () => {
    const fake = await playing();
    const moving = await fake.move();
    // The poll of the old engine is on its way when the move finishes.
    const answer = latch();
    fake.hold.stats = new Map([[oldStat, answer.promise]]);
    fake.peers.value = 9;
    fake.clock.now += 5000;
    const observing = fake.instance.observe();
    await settle();

    moving.open();
    await moving.step;
    expect(fake.instance.view().peers.connected).toBeNull();
    answer.open();
    await observing;
    // What it polled from the old engine does not come back.
    expect(fake.instance.view().peers.connected).toBeNull();
    await fake.instance.observe();
    expect(fake.instance.view().peers.connected).toBe(2);
  });

  test("shows no peers or speed once its session ended, until a new session is polled", async () => {
    const hold: Hold = {};
    const fake = supervisor([direct], { video: { on: true }, hold, peersOf: () => 5 });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().peers.connected).toBe(5);

    // The restart stops its session, and the engine refuses a new one.
    const refused = Promise.reject(new Error("engine said no"));
    refused.catch(() => undefined);
    hold.session = refused;
    fake.instance.requestRestart();
    await fake.instance.tick();
    const gone = { peers: { connected: null, active: null, uploading: null, countries: [] }, downloadKBps: null };
    expect(fake.instance.view()).toMatchObject({ state: "stalled", ...gone, uploadKBps: null });

    // Every later check only tries to start it again.
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "error", ...gone });

    hold.session = undefined;
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", peers: { connected: 5 } });
  });

  test("a failing check of the standbys does not hold up the start of a stream without a session", async () => {
    vi.spyOn(StreamStandbys.prototype, "maintain").mockRejectedValue(new Error("the standbys broke"));
    const fake = supervisor([direct], { video: { on: true } });
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "starting", message: "opening stream" });
  });

  test("keeps polling while it waits for a network path", async () => {
    const paths: PathStatus[] = [];
    const peers = { value: 3 };
    const fake = supervisor(paths, { peersOf: () => peers.value });
    // The gateway's paths are unknown: the engine starts without one, and its session opens.
    await fake.instance.tick();
    paths.push({ ...direct, up: false });
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "stalled", peers: { connected: 3 } });
    peers.value = 4;
    await fake.instance.tick();
    expect(fake.instance.view().peers.connected).toBe(4);
  });
});

describe("the timer that observes a long step", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("brings the view up to date while a step waits, and not before the step took a tick", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { state, pathAllowed } = policy(false);
    const hold: Hold = {};
    const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
    const next: EngineHandle = { ...engine, containerId: "c2", generation: 2, ip: "172.31.250.11" };
    const fake = supervisor([direct, vpn], { created: [engine, next], video: { on: true }, pathAllowed, hold });
    fake.instance.start();
    for (let tick = 0; tick < 3; tick += 1) {
      await vi.advanceTimersByTimeAsync(tick === 0 ? 0 : settings.tickMs);
      fake.clock.now += settings.tickMs;
    }
    expect(fake.instance.view()).toMatchObject({ state: "playing" });

    // The step that moves the stream waits for the new engine's session.
    hold.session = latch().promise;
    state.on = true;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    const polled = fake.clock.now;
    expect(fake.instance.view()).toMatchObject({ state: "switching", lastFrameAt: iso(polled) });

    // Less than a tick into the step, nothing is observed.
    fake.clock.now += settings.tickMs / 2;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    expect(fake.instance.view().lastFrameAt).toBe(iso(polled));

    fake.clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    expect(fake.instance.view().lastFrameAt).toBe(iso(fake.clock.now));

    vi.useRealTimers();
    await fake.instance.stop(false, 0);
  });

  test("stops observing when the stream stops, whatever step is still running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { state, pathAllowed } = policy(false);
    const hold: Hold = {};
    const polls = { count: 0 };
    const peersOf = () => {
      polls.count += 1;
      return 2;
    };
    const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
    const next: EngineHandle = { ...engine, containerId: "c2", generation: 2, ip: "172.31.250.11" };
    const fake = supervisor([direct, vpn], {
      created: [engine, next],
      video: { on: true },
      pathAllowed,
      hold,
      peersOf,
    });
    fake.instance.start();
    for (let tick = 0; tick < 3; tick += 1) {
      await vi.advanceTimersByTimeAsync(tick === 0 ? 0 : settings.tickMs);
      fake.clock.now += settings.tickMs;
    }
    const session = latch();
    hold.session = session.promise;
    state.on = true;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    fake.clock.now += 30_000;
    const before = polls.count;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    const observed = polls.count;
    expect(observed).toBeGreaterThan(before);

    // The step goes on, but nobody follows the stream any more: the timer is gone.
    const stopping = fake.instance.stop(false, 0);
    fake.clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(10 * settings.tickMs);
    expect(polls.count).toBe(observed);

    session.open();
    vi.useRealTimers();
    await stopping;
  });
});

/** The path of each of the stream's next `attempts` starts, each once the ladder's wait after the last is over. */
async function starts(fake: ReturnType<typeof supervisor>, attempts: number): Promise<(string | undefined)[]> {
  const paths: (string | undefined)[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await fake.instance.tick();
    paths.push(fake.assigned.at(-1)?.path);
    fake.clock.now += settings.recoveryMaxDelayMs;
  }
  return paths;
}

describe("a stream whose content does not load on its path", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.9 };
  const other: PathStatus = { ...direct, id: "wg:b", kind: "wireguard", label: "VPN 2", score: 0.8 };

  test("starts on each of its other paths in turn, and on none twice in a row", async () => {
    const loadFails = new Set(["direct", "wg:a", "wg:b"]);
    const fake = supervisor([direct, vpn, other], { loadFails });
    // Its content loads on none of them, as when its broadcast is off: it stays where it is.
    expect(await starts(fake, 4)).toEqual(["direct", "wg:a", "wg:b", "wg:b"]);
    expect(fake.instance.view().message).toContain("failed to load content");
    loadFails.delete("wg:b");
    expect(await starts(fake, 1)).toEqual(["wg:b"]);
    expect(fake.instance.path).toBe("wg:b");
    expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play`]);
  });

  test("starts again on a path where its content did not load once it played there since", async () => {
    const loadFails = new Set(["direct"]);
    const video = { on: true };
    const failSessions = { on: false };
    const handover = { value: "delivers" as "delivers" | "stops" };
    const created = [engine, own(2), own(3)];
    const fake = supervisor([direct, vpn], { loadFails, video, failSessions, created, handover });
    // Its content does not load on the direct path, for a moment: it starts on the VPN.
    expect(await starts(fake, 2)).toEqual(["direct", "wg:a"]);
    loadFails.delete("direct");
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a" });
    // It stalls there, and the ladder's fourth step moves it to the direct path, where it plays.
    video.on = false;
    for (let step = 0; step < 4; step += 1) {
      fake.clock.now += settings.startupGraceMs + 1000;
      await fake.instance.tick();
    }
    video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct" });
    // Its engine stops answering for a moment: restarting the pipeline fails, so the stream starts again.
    video.on = false;
    handover.value = "stops";
    failSessions.on = true;
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.view().message).toBe("restart pipeline failed: engine died");
    failSessions.on = false;
    fake.clock.now += 2000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
  });

  test("tries a path where its content loads, when its tries are further apart than the hold", async () => {
    const loadFails = new Set(["direct", "wg:a", "wg:b"]);
    const fake = supervisor([direct, vpn, other], { loadFails });
    const paths: (string | undefined)[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (attempt === 4) {
        loadFails.delete("wg:b");
      }
      await fake.instance.tick();
      paths.push(fake.assigned.at(-1)?.path);
      fake.clock.now += 6 * 60_000;
    }
    expect(paths).toEqual(["direct", "wg:a", "wg:b", "direct", "wg:a", "wg:b"]);
    expect(fake.instance.path).toBe("wg:b");
    expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play`]);
  });

  test("starts again on its path when its session failed some other way, and on another once it failed there twice", async () => {
    const once = supervisor([direct, vpn, other], { failFirstSession: true });
    expect(await starts(once, 2)).toEqual(["direct", "direct"]);
    expect(once.sessions()).toBe(2);
    const fake = supervisor([direct, vpn, other], { failSessions: { on: true } });
    expect(await starts(fake, 5)).toEqual(["direct", "direct", "wg:a", "wg:a", "wg:b"]);
  });
});

describe("a path that can't start streams", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };

  test("a new stream starts on another path, the favourite though it is", async () => {
    const fake = supervisor([direct, vpn], { startHealth: { direct: "failing" }, favourite: { path: "direct" } });
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
  });

  test("a stream that has a kept transport file starts on it from the file, which needs no lookup", async () => {
    const transportFile = { infohash: "c".repeat(40), data: "QUJD", keptAt: "2026-11-30T12:00:00.000Z" };
    for (const state of ["failing", "known-only"] as const) {
      const fake = supervisor([direct, vpn], {
        startHealth: { direct: state },
        favourite: { path: "direct" },
        transportFile,
      });
      await fake.instance.tick();
      expect(fake.instance.path).toBe("direct");
      expect(fake.fileOpens).toEqual([engine.baseUrl]);
      expect(fake.sessions()).toBe(0);
      expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play-file`]);
    }
    // Where the lookup works, it opens by its identifier: the engine looks the content up afresh.
    const ok = supervisor([direct, vpn], { startHealth: {}, favourite: { path: "direct" }, transportFile });
    await ok.instance.tick();
    expect(ok.fileOpens).toEqual([]);
    expect(ok.sessions()).toBe(1);
    // Without one, known-only is as failing.
    const without = supervisor([direct, vpn], { startHealth: { direct: "known-only" }, favourite: { path: "direct" } });
    await without.instance.tick();
    expect(without.instance.path).toBe("wg:a");
  });

  test("a new stream still starts on it while it only may not start streams", async () => {
    const fake = supervisor([direct, vpn], { startHealth: { direct: "suspect" } });
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
  });

  test("a stream that stalls there restarts its engine in place, then moves to another path without waiting for the dwell time", async () => {
    const health: Record<string, StartHealthState> = {};
    const fake = supervisor([direct, vpn], { created: [main, own(2)], startHealth: health, handover: "delivers" });
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    health["direct"] = "failing";
    // Two pipeline restarts and an engine restart in its container: their sessions are of a
    // content the engine has, which needs no lookup.
    await stallAndRecover(fake, 3);
    expect(fake.restarted).toEqual([engine.containerId]);
    expect(fake.instance.path).toBe("direct");
    // It played there for less than PATH_MIN_DWELL_SECONDS.
    await stallAndRecover(fake, 1);
    expect(fake.instance.path).toBe("wg:a");
    expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);
  });

  test("a stream that stalls there waits for the dwell time as before while the canary doesn't check the path", async () => {
    const health: Record<string, StartHealthState> = {};
    const fake = supervisor([direct, vpn], { startHealth: health, canaryChecks: { on: false } });
    await fake.instance.tick();
    health["direct"] = "failing";
    await stallAndRecover(fake, 4);
    expect(fake.restarted).toEqual([engine.containerId, engine.containerId]);
    expect(fake.instance.path).toBe("direct");
  });
});

describe("telling the transcoder whether the stream runs in full", () => {
  test("starts the pipeline with it, and tells the transcoder whenever it changes", async () => {
    const hotStandby = { on: false };
    const fake = supervisor([direct], { hotStandby });
    await fake.instance.tick();
    expect(fake.toldInFull).toEqual([false]);
    // The transcoder says what it was told: nothing more to tell.
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([false]);

    // Someone watches it, or Hyperactive is on.
    hotStandby.on = true;
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([false, true]);
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([false, true]);

    hotStandby.on = false;
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([false, true, false]);
  });

  test("keeps it re-encoding while the page's player plays the stream with the page hidden, without standbys", async () => {
    const hotStandby = { on: true };
    const pagePlays = { on: true };
    const fake = supervisor([direct], { hotStandby, pagePlays });
    await fake.instance.tick();
    expect(fake.toldInFull).toEqual([true]);
    // The page is hidden: it reports nobody watching, and its player plays on.
    hotStandby.on = false;
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([true]);
    // The player closed: it asks for the playlist no more.
    pagePlays.on = false;
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([true, false]);
  });
});
