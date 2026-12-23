/** A stream's supervisor with fakes for everything around it, for the supervisor-*.test.ts files. */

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
import { EngineError, type AcestreamClient, type EngineDiskCache, type EngineSession } from "../src/acestream.ts";
import type { NetgwClient, TranscoderClient } from "../src/clients.ts";
import { EngineGoneError, type EngineHandle, type EngineManager, type OnEngineAddress } from "../src/engines.ts";
import { ControllerMetrics } from "../src/metrics.ts";
import type { SessionOpens } from "../src/session-opens.ts";
import type { SharedEngines } from "../src/shared-engines.ts";
import type { StandbySettings } from "../src/standby.ts";
import { isUnnamed, type KeptTransportFile, type StreamConfig, type StreamStore } from "../src/stream-store.ts";
import { MoveSlots } from "../src/stream-paths.ts";
import { StreamSupervisor } from "../src/supervisor.ts";
import { STANDBY_SETTINGS, SUPERVISOR_SETTINGS as settings } from "./fixtures.ts";

/** How long a stream that took over its own engine after a controller restart runs in full. */
export const IN_FULL_AFTER_RESTART_MS = 150_000;

export const direct: PathStatus = {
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

export const engine: EngineHandle = {
  containerId: "c1",
  name: "aceswarm-engine-s1-1",
  streamId: "s1",
  generation: 1,
  ip: "172.31.250.10",
  baseUrl: "http://172.31.250.10:6878",
  sharedPath: null,
};

export const session: EngineSession = {
  playbackUrl: "http://172.31.250.10:6878/play",
  statUrl: "http://172.31.250.10:6878/stat",
  commandUrl: "http://172.31.250.10:6878/cmd",
};

export const pipeline: PipelineStatus = {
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

export const stream: StreamConfig = {
  id: "s1",
  infohash: "a".repeat(40),
  name: "Test",
  enabled: true,
  createdAt: new Date(0).toISOString(),
  path: null,
  ownEngine: null,
  session: null,
  lastFrameAt: null,
  transportFile: null,
};

export interface Fakes {
  /** The engines give the transport file of what they play. */
  givesFile?: boolean;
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
  /** The shared engines, which the stream plays from while it doesn't run in full. */
  shared?: SharedEngines;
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
  /**
   * While on, the stream runs in full: on an engine of its own, with hot standbys on the other paths.
   * Not given, it plays from a shared engine with `shared`, and otherwise runs in full with none of
   * its standbys started.
   */
  runsInFull?: { on: boolean };
  /** Whether the page's player asks for the stream's full playlist (see `SupervisorDeps.pagePlays`). */
  pagePlays?: { on: boolean };
  standby?: Partial<StandbySettings>;
  /** Whether sessions start on each path (`ok` for one it doesn't name). */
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
export interface Hold {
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
    playedFromFile: () => undefined,
    startHealth,
    // As the real one on a path that is not ok: a stream with a kept transport file opens from it first.
    lookupMayFail: (engine: { ip: string }) =>
      startHealth(assigned.findLast(({ ip }) => ip === engine.ip)?.path) !== "ok",
  } as unknown as SessionOpens;
}

/** A supervisor whose dependencies are fakes; `paths` is what the gateway reports. */
export function supervisor(paths: PathStatus[], fakes: Fakes = {}) {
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
        ...(fakes.diskCaches?.has(statUrl) === true && { diskCache: fakes.diskCaches.get(statUrl) }),
      };
    },
    transportFile: (baseUrl: string, infohash: string) => {
      transportFileAsks.push({ baseUrl, infohash });
      return fakes.givesFile === true
        ? Promise.resolve("QWNlU3RyZWFtVHJhbnNwb3J0AAI=")
        : Promise.reject(new EngineError("transport file: cannot get transport file"));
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
    pathAllowed: fakes.pathAllowed ?? (() => true),
    policyMoves: fakes.policyMoves ?? new MoveSlots(2),
    spareSlots: fakes.spareSlots ?? new MoveSlots(2),
    shared: fakes.shared ?? ({ isCurrent: () => false } as unknown as SharedEngines),
    standbyStarts:
      fakes.standbyStarts ?? new MoveSlots(fakes.runsInFull === undefined && fakes.shared === undefined ? 0 : 10),
    opens: opensWith(fakes.startHealth ?? {}, assigned),
    canaryChecks: () => fakes.startHealth !== undefined && fakes.canaryChecks?.on !== false,
    inFullAfterRestartMs: IN_FULL_AFTER_RESTART_MS,
    runsInFull: () => fakes.runsInFull?.on ?? fakes.shared === undefined,
    pagePlays: () => fakes.pagePlays?.on === true,
    favouritePath: () => fakes.favourite?.path ?? null,
    standby: { ...STANDBY_SETTINGS, ...fakes.standby },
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
export async function sessionBytes(fake: { metrics: ControllerMetrics }): Promise<Record<string, number>> {
  const { values } = await fake.metrics.sessionBytes.get();
  return Object.fromEntries(
    values.map(({ labels, value }) => [(labels as { direction?: string }).direction ?? "", value]),
  );
}

/** The stream's recoveries that brought video back, by the step that counted (see `RecoverySteps`). */
export async function succeeded(fake: { metrics: ControllerMetrics }): Promise<Record<string, number>> {
  const { values } = await fake.metrics.recoveriesSucceeded.get();
  return Object.fromEntries(
    values
      .filter(({ value }) => value > 0)
      .map(({ labels, value }) => [String((labels as Record<string, unknown>)["action"]), value]),
  );
}

/** The starts timed so far (see `StartClock`), by where the first video came from: how many, and their seconds in all. */
export async function timedStarts(fake: { metrics: ControllerMetrics }): Promise<Record<string, [number, number]>> {
  const { values } = await fake.metrics.streamStarts.get();
  const of = (suffix: string, from: string): number =>
    values.find(({ metricName, labels }) => metricName?.endsWith(suffix) === true && labels.from === from)?.value ?? 0;
  return Object.fromEntries(
    ["own", "standby"]
      .filter((from) => of("_count", from) > 0)
      .map((from) => [from, [of("_count", from), of("_sum", from)]]),
  );
}

export const iso = (ms: number): string => new Date(ms).toISOString();

/** The policy as the orchestrator applies it; flip `on` to turn WireGuard only on or off. */
export function policy(on: boolean) {
  const state = { on };
  return { state, pathAllowed: (path: string) => !state.on || path !== "direct" };
}

/** Lets the stream stall: no video ever arrives, so every check after the grace is a failure. */
export async function stallAndRecover(fake: ReturnType<typeof supervisor>, steps: number) {
  for (let step = 0; step < steps; step += 1) {
    // Past the start's grace and the recovery delay.
    fake.clock.now += Math.max(settings.startupGraceMs, settings.recoveryMaxDelayMs) + 1000;
    await fake.instance.tick();
  }
}

/** A live edge the transcoder found stale: it last moved 61 s ago, and it is the same since. */
export function stale(now: number): LiveEdgeView {
  return {
    state: "stale",
    staleBecause: "quiet",
    edgeAt: new Date(0).toISOString(),
    advancedAt: new Date(now - 61_000).toISOString(),
    quietSince: new Date(now - 61_000).toISOString(),
    behindSeconds: 0,
  };
}

/** A session the transcoder stopped reading because its engine serves a broadcast that goes on 103 s late. */
export function lagging(now: number): LiveEdgeView {
  return {
    state: "stale",
    staleBecause: "behind",
    edgeAt: new Date(now - 2000).toISOString(),
    advancedAt: new Date(now - 1000).toISOString(),
    quietSince: new Date(now - 1000).toISOString(),
    behindSeconds: 103,
  };
}

/** The stream's own engine of this generation. */
export function own(generation: number): EngineHandle {
  const ip = `172.31.250.${String(9 + generation)}`;
  const name = `aceswarm-engine-s1-${String(generation)}`;
  return { ...engine, containerId: `c${String(generation)}`, name, generation, ip, baseUrl: `http://${ip}:6878` };
}

export const main = own(1);

export const play = (handle: EngineHandle): string => `${handle.baseUrl}/play`;

/** A promise that stays pending until `open` is called. */
export function latch() {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    promise,
    open: () => {
      resolve(undefined);
    },
  };
}

/** Lets the standbys' background work finish. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await setImmediate();
  }
}

/** The stream's path switches, as the metrics count them. */
export async function pathSwitches(fake: { metrics: ControllerMetrics }): Promise<unknown[]> {
  const { values } = await fake.metrics.pathSwitches.get();
  return values.map(({ labels, value }) => ({ ...labels, value }));
}

/** The engine that the streams on the direct path share. */
export const onDirect: EngineHandle = {
  ...engine,
  containerId: "shared-direct",
  name: "aceswarm-engine-shared-direct-1",
  streamId: "",
  ip: "172.31.250.20",
  baseUrl: "http://172.31.250.20:6878",
  sharedPath: "direct",
};

/** The direct path's shared engine: each call that takes it (which waits for `ready`) or lets go of it. */
export function sharedOnDirect(ready: Promise<unknown> = Promise.resolve()) {
  const calls: string[] = [];
  const shared = {
    acquire: async (path: string) => {
      calls.push(`acquire ${path}`);
      await ready;
      return onDirect;
    },
    release: (handle: EngineHandle) => {
      calls.push(`release ${handle.sharedPath ?? "?"}`);
      return Promise.resolve();
    },
    isCurrent: () => true,
    reportFailure: () => false,
  } as unknown as SharedEngines;
  return { shared, calls };
}
