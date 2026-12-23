import type { PathAssignment, PeerStats, PipelineStatus } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import type { AcestreamClient, EngineSession, EngineStats } from "./acestream.ts";
import type { NetgwClient, TranscoderClient } from "./clients.ts";
import { EnginePaths } from "./engine-paths.ts";
import type { EngineEndReason } from "./engine-runs.ts";
import type { EngineHandle, EngineManager, OnEngineAddress } from "./engines.ts";
import type { ControllerMetrics } from "./metrics.ts";
import {
  failOverTo,
  finishLateFailover,
  type EngineFailover,
  type FailoverHost,
  type LateFailover,
} from "./failover.ts";
import { exitedPipeline, handOverTo, type HandoverTiming } from "./playback.ts";
import { nextRecovery, type RecoveryPolicy, type RecoveryState } from "./recovery.ts";
import { staysOn } from "./second-sessions.ts";
import type { FailureReport, SharedEngines } from "./shared-engines.ts";
import { SpareEngine } from "./spare-engine.ts";
import { DEFAULT_STANDBY_SETTINGS, StreamStandbys, type StandbySettings } from "./standby.ts";
import type { MoveSlots } from "./stream-paths.ts";
import type { StreamStore } from "./stream-store.ts";

export interface StreamEnginesDeps {
  engines: EngineManager;
  /** Remembers the stream's own engine (see `startOwn`). */
  store: StreamStore;
  logger: Logger;
  /** A spare waits through two of the recovery ladder's longest delays (see `move`). */
  settings: { recoveryMaxDelayMs: number };
  ace: AcestreamClient;
  transcoder: TranscoderClient;
  /** Whether the stream runs in full, for each pipeline it starts (see `PipelineRequest.inFull`). */
  inFull: () => boolean;
  netgw: NetgwClient;
  metrics: ControllerMetrics;
  /** The engines that streams on the same path share, used by a stream that shares. */
  shared?: SharedEngines | undefined;
  /**
   * Limits how many streams start an engine of their own at once (shared by every stream), to move
   * off a path the policy turned off or off a shared engine once the stream runs in full.
   */
  policyMoves?: MoveSlots | undefined;
  /**
   * Limits how many spares there are at once (shared by every stream): each is an engine more. A
   * failed move without a free slot removes its engine. No limit without it.
   */
  spareSlots?: MoveSlots | undefined;
  /** Hot standbys on the other paths (see `StreamStandbys`). */
  standby?: StandbySettings | undefined;
  /** Limits how many standbys start at once (shared by every stream). */
  standbyStarts?: MoveSlots | undefined;
  now?: (() => number) | undefined;
}

/** How a stream moves between kinds of engine; see `moveToWanted`. */
export interface WantedEngineMove {
  /** The stream shares its path's engine (it doesn't run in full, see `ActivityModes`). */
  sharing: boolean;
  /** Failed moves wait like recovery steps do. */
  policy: RecoveryPolicy;
  now: number;
  logger: Logger;
  /** Moves the stream to an engine of the wanted kind on its path (see `move`). */
  move: () => Promise<void>;
}

/** Where the stream plays from once a move succeeded. */
export interface MovedStream {
  engine: EngineHandle;
  session: EngineSession;
  pipeline: PipelineStatus | undefined;
  /** The move opened `session` itself, rather than took a standby's or the spare's (see `SessionBytes`). */
  opened?: boolean;
}

export interface EngineMove {
  from: EngineHandle;
  /** The stream's session on `from`, stopped once the move is done. */
  session: EngineSession | undefined;
  target: string;
  /** Moves to the target path's shared engine instead of a new engine of the stream's own. */
  shared: boolean;
  /**
   * With a timing, the transcoder keeps the current picture until the new engine delivers video,
   * and the move fails (leaving the stream where it was) if it doesn't in time.
   */
  handover: HandoverTiming | undefined;
  openSession: (engine: EngineHandle) => Promise<EngineSession>;
  /** Runs once the stream plays from the new engine, before the old one goes. */
  commit: (moved: MovedStream) => Promise<void>;
}

/**
 * The engines one stream plays from: engines of its own, whose gateway paths it manages, or its
 * place on its path's shared engine (see `SharedEngines`), whose path the shared engines manage.
 */
export class StreamEngines {
  /** The gateway paths of the stream's own engines, by engine address. */
  readonly gateway: EnginePaths;
  readonly streamId: string;
  private readonly deps: StreamEnginesDeps;
  private readonly logger: Logger;
  private readonly now: () => number;
  /** A new engine of its own whose move failed, kept for the next try. */
  private readonly spare: SpareEngine;
  /** Failed moves to the kind of engine the setting asks for, and when to try again. */
  private wanted: RecoveryState = { failures: 0, lastActionAt: undefined };
  /** The engine the stream last played from (container id). */
  private playedOn: string | undefined;
  private startTried = false;
  /** The highest generation of the stream's own engines so far, so a new one never reuses a name. */
  private generation = 0;
  /** Engines on the other paths that already pull the stream. */
  readonly standbys: StreamStandbys;

  constructor(streamId: string, deps: StreamEnginesDeps) {
    this.streamId = streamId;
    this.deps = deps;
    this.logger = deps.logger.child({ stream: streamId });
    this.now = deps.now ?? Date.now;
    this.gateway = new EnginePaths(deps.netgw);
    this.spare = new SpareEngine({ ...deps, gateway: this.gateway, logger: this.logger, now: this.now });
    // At zero, so that `increase()` sees its first.
    deps.metrics.secondSessionsAvoided.inc({ stream: streamId }, 0);
    this.standbys = new StreamStandbys({
      streamId,
      engines: deps.engines,
      ace: deps.ace,
      transcoder: deps.transcoder,
      netgw: deps.netgw,
      metrics: deps.metrics,
      logger: deps.logger,
      settings: deps.standby ?? DEFAULT_STANDBY_SETTINGS,
      startSlots: deps.standbyStarts,
      nextGeneration: () => this.nextGeneration(),
      now: this.now,
    });
  }

  /** What every engine of the stream should use at the gateway: its own, and its standbys'. */
  assignments(): PathAssignment[] {
    return [...this.gateway.list(), ...this.standbys.assignments()];
  }

  /** The engine kept from a failed move, if there is one, with the path it is on. */
  get kept(): { engine: string; path: string } | undefined {
    return this.spare.kept;
  }

  private nextGeneration(): number {
    this.generation += 1;
    return this.generation;
  }

  private sawGeneration(generation: number): void {
    this.generation = Math.max(this.generation, generation);
  }

  /**
   * Before the stream's first start: whether the engine of its own that it played from before the
   * controller restarted (the one the stream store remembers) still runs, for `startOwn` to take over.
   */
  async ownEngineRuns(): Promise<boolean> {
    const name = this.deps.store.get(this.streamId)?.ownEngine ?? null;
    const found = this.startTried || name === null ? [] : await this.deps.engines.find(this.streamId);
    return found.some((engine) => engine.name === name);
  }

  /**
   * Takes over the stream's own engine, or creates one, leaving `current` if it is a shared engine
   * (it came to run in full while it had no session). The engine taken over is `current`,
   * or else the one the stream store remembers (the one it played from before the controller
   * restarted), or else the newest; its other engines go, a spare included. `onAddress` gives the
   * starting engine its path; its other addresses' paths go.
   */
  async startOwn(current: EngineHandle | undefined, onAddress: OnEngineAddress): Promise<EngineHandle> {
    this.startTried = true;
    if (current !== undefined && current.sharedPath !== null) {
      await this.release(current);
    }
    const all = await this.deps.engines.find(this.streamId);
    for (const engine of all) {
      this.sawGeneration(engine.generation);
    }
    // The standbys' engines stay: they pull the stream on the other paths.
    const found = all.filter((engine) => !this.standbys.owns(engine));
    const spare = this.spare.clear();
    const wanted = current?.sharedPath === null ? current.name : this.deps.store.get(this.streamId)?.ownEngine;
    const kept = found.find((engine) => engine.name === wanted) ?? found[0];
    for (const engine of found) {
      if (engine !== kept) {
        // The spare is the engine of a failed move; any other is one nothing used.
        const reason = engine.containerId === spare?.engine.containerId ? "move-failed" : "leftover";
        await this.deps.engines.remove(engine, reason, "the stream took over another of its engines");
      }
    }
    if (spare !== undefined && spare.engine.containerId !== kept?.containerId) {
      await this.gateway.drop(spare.engine.ip);
    } else if (spare?.session !== undefined) {
      // The stream starts a session of its own on it.
      await this.deps.ace.stopSession(spare.session.commandUrl).catch(() => undefined);
    }
    const assign = async (starting: EngineHandle): Promise<void> => {
      await this.gateway.keepOnly(starting.ip);
      await onAddress(starting);
    };
    if (kept !== undefined) {
      return this.remember(await this.deps.engines.revive(kept, assign));
    }
    const engine = await this.deps.engines.create(this.streamId, this.nextGeneration(), assign);
    this.deps.metrics.engineStarts.inc({ stream: this.streamId });
    return this.remember(engine);
  }

  /** Restarts the stream's own engine in place, for the reason `why`. A spare keeps its path. */
  async restartOwn(engine: EngineHandle, why: string, onAddress: OnEngineAddress): Promise<EngineHandle> {
    const assign = async (starting: EngineHandle): Promise<void> => {
      const spare = this.spare.current;
      await this.gateway.keepOnly(starting.ip, ...(spare === undefined ? [] : [spare.engine.ip]));
      await onAddress(starting);
    };
    return this.deps.engines.restart(engine, assign, why);
  }

  /**
   * The path's shared engine for a start attempt: `current` while it is still that, otherwise the
   * path's engine now (letting go of `current`). Removes the stream's own engines, from when it
   * ran in full.
   */
  async startShared(path: string, current: EngineHandle | undefined): Promise<EngineHandle> {
    this.startTried = true;
    const shared = this.required();
    if (current?.sharedPath === path && shared.isCurrent(current)) {
      // Its session failed to start again, so check that the engine still answers.
      return shared.rejoin(current, this.streamId);
    }
    if (current !== undefined) {
      await this.release(current, "sharing");
    }
    this.spare.clear();
    await this.gateway.dropAll();
    this.standbys.dropAll("the stream shares its path's engine now");
    // Until their engines are gone, also that of one that still starts, which goes once it started.
    await this.standbys.settle();
    await this.deps.engines.removeAllFor(this.streamId, "sharing");
    return this.remember(await shared.acquire(path, this.streamId));
  }

  /**
   * A stream on a shared engine failed and its recovery is acting. Returns true when the shared
   * engine is being replaced; false for the stream's own engine.
   */
  reportFailure(engine: EngineHandle, report: Omit<FailureReport, "hadVideo">): boolean {
    const hadVideo = this.playedOn === engine.containerId;
    return (
      engine.sharedPath !== null &&
      this.deps.shared?.reportFailure(engine, this.streamId, { ...report, hadVideo }) === true
    );
  }

  /** The stream's pipeline, its session's stats and its engine's peers, as they are now. */
  async poll(
    engine: EngineHandle,
    session: EngineSession,
    previous: PipelineStatus | undefined,
  ): Promise<{ pipeline: PipelineStatus | undefined; stats: EngineStats | undefined; peers: PeerStats | undefined }> {
    const [pipeline, stats, peers] = await Promise.allSettled([
      this.deps.transcoder.status(this.streamId),
      this.deps.ace.stats(session.statUrl),
      this.deps.netgw.peers(engine.ip),
    ]);
    // The engine's, whether or not the stream still plays from it.
    this.deps.metrics.engineDiskCaches.saw(
      engine.name,
      stats.status === "fulfilled" ? stats.value.diskCache : undefined,
    );
    return {
      // A missing pipeline (for example after a transcoder restart) counts as exited.
      pipeline:
        pipeline.status === "fulfilled" ? (pipeline.value ?? exitedPipeline(previous, "pipeline not found")) : previous,
      stats: stats.status === "fulfilled" ? stats.value : undefined,
      peers: peers.status === "fulfilled" ? peers.value : undefined,
    };
  }

  /**
   * The stream receives video from the engine. A spare goes, unless the stream still wants to move
   * to an engine of its own: it plays from a shared engine while it runs in full.
   */
  async played(engine: EngineHandle, sharing: boolean): Promise<void> {
    this.playedOn = engine.containerId;
    if (engine.sharedPath === null || sharing) {
      await this.spare.drop("the stream plays again without it");
    }
  }

  /** Removes the spare once no move tried it again for the spare timeout (see `SpareEngine.expire`). */
  async expireSpare(): Promise<void> {
    await this.spare.expire();
  }

  /** It tried to start an engine, or to take over the one it had. */
  get tried(): boolean {
    return this.startTried;
  }

  /**
   * Moves the stream to the kind of engine the mode gives it, on its current path: to the path's
   * shared engine once it shares (or once that engine was replaced), or to an engine of its own once
   * it runs in full. Only a few streams start an engine of their own at once, and a
   * failed move waits before the next try. Returns true when it tried.
   */
  async moveToWanted(engine: EngineHandle, wanted: WantedEngineMove): Promise<boolean> {
    const onShared = engine.sharedPath !== null;
    const stale = onShared && !this.isCurrentShared(engine);
    if (wanted.sharing === onShared && !stale) {
      return false;
    }
    if (wanted.now < nextRecovery(this.wanted, wanted.policy, false).notBefore) {
      return false;
    }
    const slots = wanted.sharing ? undefined : this.deps.policyMoves;
    if (slots?.tryTake() === false) {
      return false;
    }
    const target = wanted.sharing ? "the shared engine" : "an engine of its own";
    wanted.logger.info({ from: engine.name }, `moving the stream to ${target}`);
    try {
      await wanted.move();
      this.wanted = { failures: 0, lastActionAt: undefined };
    } catch (error) {
      this.wanted = { failures: this.wanted.failures + 1, lastActionAt: wanted.now };
      wanted.logger.warn({ err: error }, `could not move the stream to ${target}`);
    } finally {
      slots?.release();
    }
    return true;
  }

  /**
   * Moves the stream from one engine to another, make-before-break (see `EngineMove`).
   *
   * A move to a new engine of the stream's own that fails once the engine answers keeps that engine
   * as a spare, with the session the move opened: on a slow swarm a new engine can take minutes to
   * find its peers, so the next move to the same path tries it again rather than a new engine that
   * starts from none (see `SpareEngine`). It goes after `SPARE_MAX_FAILURES` failed moves, once it
   * stops answering, or when the stream no longer needs it (see `played`, `expireSpare`). A kept
   * session the transcoder still reads (the old ffmpeg had exited, so there was no picture to keep)
   * gets no second reader: the move waits for it.
   */
  async move(move: EngineMove): Promise<void> {
    // The engine being started, once it has an address, so a failed move can let go of it.
    const starting: { engine: EngineHandle | undefined } = { engine: undefined };
    // The same engine, once it answers.
    let ready: EngineHandle | undefined;
    let opened: EngineSession | undefined;
    try {
      const engine = await this.forMove(move.from, move.target, move.shared, starting);
      ready = engine;
      if (staysOn(move, engine)) {
        this.deps.metrics.secondSessionsAvoided.inc({ stream: this.streamId });
        return;
      }
      const reused = await this.spare.session(engine);
      const session = reused ?? (await move.openSession(engine));
      opened = session;
      const { transcoder, inFull } = this.deps;
      const { playbackUrl: source, statUrl: stat } = session;
      const pipeline =
        move.handover === undefined
          ? await transcoder.start(this.streamId, { source, stat, inFull: inFull() })
          : await handOverTo(
              transcoder,
              this.streamId,
              { session, reused: reused !== undefined, inFull },
              move.handover,
            );
      // The move is done: a later failure must not remove the engine the stream now plays from.
      starting.engine = undefined;
      if (this.spare.is(engine)) {
        this.spare.clear();
      }
      await this.finish(move, { engine, session, pipeline, opened: reused === undefined });
    } catch (error) {
      if (starting.engine !== undefined) {
        await this.abandon(ready ?? starting.engine, ready !== undefined, opened, move);
      }
      throw error;
    }
  }

  /** Moves the stream to a standby (see `failOverTo`). */
  async failover(failover: EngineFailover): Promise<void> {
    await failOverTo(this.failoverHost(), failover);
  }

  /** Finishes a failover whose video arrived late (see `finishLateFailover`). */
  async finishLateFailover(late: LateFailover): Promise<boolean> {
    return finishLateFailover(this.failoverHost(), late);
  }

  private failoverHost(): FailoverHost {
    return {
      streamId: this.streamId,
      logger: this.logger,
      gateway: this.gateway,
      standbys: this.standbys,
      transcoder: this.deps.transcoder,
      inFull: this.deps.inFull,
      ace: this.deps.ace,
      remember: async (engine) => this.remember(engine),
      release: async (engine) => this.release(engine),
    };
  }

  /**
   * The transcoder plays from the spare: a move to it failed after the old ffmpeg had exited, so
   * the new source became the transcoder's only one and it went on reading it, and video arrived
   * after the move gave up. Finishes that move, leaving `from` and its `session`. Returns true then.
   */
  async finishLateMove(
    from: EngineHandle,
    session: EngineSession | undefined,
    pipeline: PipelineStatus | undefined,
  ): Promise<boolean> {
    const spare = this.spare.current;
    const kept = spare?.session;
    if (
      spare === undefined ||
      kept === undefined ||
      pipeline?.source !== kept.playbackUrl ||
      pipeline.lastFrameAt === null
    ) {
      return false;
    }
    this.logger.info({ engine: spare.engine.name }, "video arrived late from the kept engine; moving to it");
    this.spare.clear();
    await this.finish({ from, session, commit: spare.commit }, { engine: spare.engine, session: kept, pipeline });
    return true;
  }

  /** The stream plays from the engine it moved to: commits the move and lets go of `from`. */
  private async finish(move: Pick<EngineMove, "from" | "session" | "commit">, moved: MovedStream): Promise<void> {
    // First, so that a restarted controller takes over the engine the transcoder already plays from.
    await this.remember(moved.engine);
    await move.commit(moved);
    if (move.session !== undefined) {
      await this.deps.ace.stopSession(move.session.commandUrl).catch(() => undefined);
    }
    // A move can end on the shared engine the stream came from (it was current again).
    if (moved.engine.containerId !== move.from.containerId) {
      await this.release(move.from, moved.engine.sharedPath === null ? "moved" : "sharing");
    }
  }

  /**
   * A move to `engine` failed before the stream played from it: lets go of it. A shared engine
   * stays for other streams, so the session nobody reads stops. A new engine of the stream's own
   * that `answered` stays as the spare, until too many moves to it failed.
   */
  private async abandon(
    engine: EngineHandle,
    answered: boolean,
    session: EngineSession | undefined,
    move: EngineMove,
  ): Promise<void> {
    if (engine.containerId === move.from.containerId) {
      // A move to the shared engine the stream is on (it was current again): it stays there.
      if (session !== undefined) {
        await this.deps.ace.stopSession(session.commandUrl).catch(() => undefined);
      }
      return;
    }
    if (engine.sharedPath !== null) {
      if (session !== undefined) {
        await this.deps.ace.stopSession(session.commandUrl).catch(() => undefined);
      }
      await this.release(engine).catch(() => undefined);
      return;
    }
    if (this.spare.keep(engine, answered, session, move)) {
      return;
    }
    await this.release(engine, "move-failed").catch(() => undefined);
  }

  /**
   * Saves the name of the stream's own engine it plays from (none on a shared engine) in the stream
   * store, so that a restarted controller takes over that one rather than a spare. Returns the engine.
   * Failing to save only matters after a restart, so it doesn't fail the start or move.
   */
  private async remember(engine: EngineHandle): Promise<EngineHandle> {
    const ownEngine = engine.sharedPath === null ? engine.name : null;
    if (this.deps.store.get(this.streamId)?.ownEngine !== ownEngine) {
      await this.deps.store.update(this.streamId, { ownEngine }).catch((error: unknown) => {
        this.logger.warn({ err: error }, "could not remember the stream's engine");
      });
    }
    return engine;
  }

  /** Whether the engine is the one new sessions on its shared path go to (false for the stream's own). */
  isCurrentShared(engine: EngineHandle): boolean {
    return this.deps.shared?.isCurrent(engine) === true;
  }

  /**
   * An engine on `path` for a move away from `current`: the path's shared engine with `shared`,
   * otherwise the engine an earlier move to `path` kept, or else a new engine of the stream's own.
   * `starting` holds it as soon as it has an address, so a failed move can let go of it.
   */
  private async forMove(
    current: EngineHandle,
    path: string,
    shared: boolean,
    starting: { engine: EngineHandle | undefined },
  ): Promise<EngineHandle> {
    if (shared) {
      await this.spare.drop("the stream moves to the shared engine");
      const handle = await this.required().acquire(path, this.streamId);
      starting.engine = handle;
      return handle;
    }
    const spare = await this.spare.take(path, starting);
    if (spare !== undefined) {
      return spare;
    }
    if (current.sharedPath === null) {
      this.sawGeneration(current.generation);
    }
    const next = await this.deps.engines.create(this.streamId, this.nextGeneration(), async (handle) => {
      if (starting.engine !== undefined && starting.engine.ip !== handle.ip) {
        // It restarted on a new address while starting: its old one may go to another engine.
        await this.gateway.drop(starting.engine.ip);
      }
      starting.engine = handle;
      await this.gateway.assign(handle.ip, path);
    });
    this.deps.metrics.engineStarts.inc({ stream: this.streamId });
    return next;
  }

  /**
   * Lets go of an engine: leaves a shared one (which goes once nobody uses it), removes its own.
   * `reason` is why its own goes: by default, the stream moved to another engine.
   */
  async release(engine: EngineHandle, reason: EngineEndReason = "moved"): Promise<void> {
    if (engine.sharedPath !== null) {
      await this.deps.shared?.release(engine, this.streamId, this.playedOn === engine.containerId);
      return;
    }
    await this.gateway.drop(engine.ip);
    await this.deps.engines.remove(engine, reason);
  }

  /** Lets go of every engine of the stream: its place on a shared engine, its standbys and its own engines. */
  async releaseAll(engine: EngineHandle | undefined): Promise<void> {
    if (engine !== undefined && engine.sharedPath !== null) {
      await this.deps.shared?.release(engine, this.streamId, this.playedOn === engine.containerId);
    }
    await this.standbys.teardown();
    this.spare.clear();
    await this.gateway.dropAll();
    await this.deps.engines.removeAllFor(this.streamId, "stopped");
  }

  private required(): SharedEngines {
    if (this.deps.shared === undefined) {
      throw new Error("engine sharing is not available");
    }
    return this.deps.shared;
  }
}
