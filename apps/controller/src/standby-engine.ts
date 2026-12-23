import type { StandbyState } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import type { AcestreamClient, EngineSession } from "./acestream.ts";
import type { EnginePaths } from "./engine-paths.ts";
import { EngineGoneError, type EngineHandle, type EngineManager } from "./engines.ts";
import type { ControllerMetrics } from "./metrics.ts";

/** What one standby needs; `StreamStandbys` shares these between a stream's standbys. */
export interface StandbyEngineDeps {
  streamId: string;
  engines: EngineManager;
  ace: AcestreamClient;
  metrics: ControllerMetrics;
  logger: Logger;
  /** The gateway paths of the standbys' engines. */
  gateway: EnginePaths;
  /** A generation number no other engine of the stream has (see `StreamEngines`). */
  nextGeneration: () => number;
  now: () => number;
}

/** Opens a session of the stream on an engine (see `StreamRecord.openSession`). */
export type OpenSession = (engine: EngineHandle) => Promise<EngineSession>;

/**
 * How old the last data of a stable standby may be when the stream moves to it (see `isStable`).
 * Less than a hot standby's may be: a standby stays hot for a while after its data stopped.
 */
const STABLE_FRESH_MS = 4000;

/**
 * One hot standby of a stream: an engine of the stream's own on another network path.
 * `StreamStandbys` decides when it starts, starts again and goes; this does the work.
 */
export class StandbyEngine {
  readonly path: string;
  /** Once its API answers. */
  engine: EngineHandle | undefined;
  session: EngineSession | undefined;
  /** When its session opened (or a failed failover gave it a new start). */
  openedAt: number | undefined;
  /** When the transcoder's reader last got data from its session. */
  lastDataAt: number | undefined;
  /**
   * Since when it is hot without a break, as the checks saw it: it was hot at each of them from
   * then on (see `StreamStandbys.takeStable`). Undefined while it is not hot.
   */
  hotSince: number | undefined;
  /** Starting, opening its session or starting again, in the background. */
  busy = false;
  /** Failed tries since it was last hot. */
  failures = 0;
  /** Why the last try failed, as the stream's view says it (see `StandbyView.reason`). */
  failure: string | undefined;
  /** What the transcoder's reader of its session says is wrong with it, from the last answer. */
  readerNote: string | undefined;
  /** No new try before this time. */
  retryAt = 0;
  /** A failover to it failed: no other one before this time. */
  blockedUntil = 0;
  failedFailovers = 0;
  /** Since when its path is down. */
  downSince: number | undefined;
  /** It went while busy: whatever its background work leaves is removed once that ends. */
  dropped = false;
  /**
   * The session the stream still opened on the engine when a standby on another path delivered
   * first, which becomes this standby's (see `adopted`).
   */
  private opening: Promise<EngineSession> | undefined;
  /** The generation of its engine, reserved as soon as it starts. */
  private generation: number | undefined;
  /** The address of its engine, which the gateway routes through the path. */
  private ip: string | undefined;
  private readonly deps: StandbyEngineDeps;

  constructor(path: string, deps: StandbyEngineDeps) {
    this.path = path;
    this.deps = deps;
  }

  /**
   * An engine of the stream's own that already runs, with its path at the gateway. `opening` is the
   * session the stream still opens on it, if any, which its next open waits for rather than open
   * another one: two sessions of one stream on one engine would only load it twice.
   */
  static adopted(
    path: string,
    engine: EngineHandle,
    deps: StandbyEngineDeps,
    opening?: Promise<EngineSession>,
  ): StandbyEngine {
    const standby = new StandbyEngine(path, deps);
    standby.engine = engine;
    standby.opening = opening;
    standby.generation = engine.generation;
    standby.ip = engine.ip;
    deps.gateway.adopt(engine.ip, path);
    return standby;
  }

  isHot(hotWithinMs: number): boolean {
    return (
      this.session !== undefined && this.lastDataAt !== undefined && this.deps.now() - this.lastDataAt <= hotWithinMs
    );
  }

  /** Notes, on a check, whether it is hot: `hotSince` goes on while it is, and starts over once it is not. */
  noteHot(hotWithinMs: number): void {
    if (this.isHot(hotWithinMs)) {
      this.hotSince ??= this.deps.now();
    } else {
      this.hotSince = undefined;
    }
  }

  /**
   * Whether the stream may move to it for good, as to its favourite path: it was hot at every check
   * for `favouriteAfterMs`, and its last data is at most `STABLE_FRESH_MS` old.
   */
  isStable(settings: { hotWithinMs: number; favouriteAfterMs: number }): boolean {
    const now = this.deps.now();
    return (
      this.isHot(settings.hotWithinMs) &&
      this.hotSince !== undefined &&
      now - this.hotSince >= settings.favouriteAfterMs &&
      now - (this.lastDataAt ?? 0) <= STABLE_FRESH_MS
    );
  }

  state(hotWithinMs: number): StandbyState {
    if (this.isHot(hotWithinMs)) {
      return "hot";
    }
    if (!this.busy && this.failures > 0 && this.deps.now() < this.retryAt) {
      return "failed";
    }
    return this.session === undefined ? "starting" : "warming";
  }

  /** Why it is not hot, as far as is known (see `StandbyView.reason`), given its `state()`. */
  reason(state: StandbyState): string | null {
    if (state === "failed") {
      return this.failure ?? null;
    }
    return state === "warming" ? (this.readerNote ?? null) : null;
  }

  /** Whether the engine is this standby's, or the one it is starting. */
  owns(engine: EngineHandle): boolean {
    return this.engine?.containerId === engine.containerId || this.generation === engine.generation;
  }

  /** Starts its engine, then opens its session. */
  async start(openSession: OpenSession): Promise<void> {
    await this.startEngine();
    if (!this.dropped) {
      await this.open(openSession);
    }
  }

  /** Opens its session on its engine. An engine that doesn't answer goes. */
  async open(openSession: OpenSession): Promise<void> {
    const engine = this.engine;
    if (engine === undefined) {
      return;
    }
    const opening = this.opening;
    this.opening = undefined;
    try {
      this.session = await (opening ?? openSession(engine));
    } catch (error) {
      if (!(await this.answers(engine))) {
        await this.forgetEngine(engine.containerId, "it does not answer");
      }
      throw error;
    }
    this.openedAt = this.deps.now();
    this.lastDataAt = undefined;
    this.hotSince = undefined;
    this.readerNote = undefined;
    this.deps.logger.info({ path: this.path, engine: engine.name }, "standby session open; waiting for data");
  }

  /** It brought no data: its engine starts again. */
  async startAgain(openSession: OpenSession): Promise<void> {
    const engine = this.engine;
    if (engine === undefined) {
      return;
    }
    await this.stopSession();
    try {
      const route = async (handle: EngineHandle): Promise<void> => this.route(handle.ip);
      this.engine = await this.deps.engines.restart(engine, route, "the standby brought no data");
    } catch (error) {
      if (error instanceof EngineGoneError) {
        await this.forgetEngine(engine.containerId, "it is gone or does not answer after a restart");
      }
      throw error;
    }
    if (!this.dropped) {
      await this.open(openSession);
    }
  }

  /** Removes it: its session and its engine. */
  async dispose(why: string): Promise<void> {
    const opening = this.opening;
    this.opening = undefined;
    // Nobody waits for it: the session stops once it opens.
    void opening?.then(async (session) => this.deps.ace.stopSession(session.commandUrl)).catch(() => undefined);
    await this.stopSession();
    const engine = this.engine;
    if (engine !== undefined) {
      await this.forgetEngine(engine.containerId, why);
      this.deps.logger.info({ path: this.path, engine: engine.name, reason: why }, "removed the standby");
    } else if (this.generation !== undefined) {
      await this.forgetEngine(this.deps.engines.ownName(this.deps.streamId, this.generation), why);
    }
  }

  /** The stream plays from its engine now: the engine's address leaves the standbys' gateway list. */
  promoted(): void {
    if (this.ip === undefined) {
      return;
    }
    this.deps.gateway.forget(this.ip);
    this.ip = undefined;
  }

  async stopSession(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (session !== undefined) {
      await this.deps.ace.stopSession(session.commandUrl).catch(() => undefined);
    }
  }

  private async startEngine(): Promise<void> {
    const generation = this.deps.nextGeneration();
    this.generation = generation;
    try {
      this.engine = await this.deps.engines.create(this.deps.streamId, generation, async (handle) => {
        await this.route(handle.ip);
      });
    } catch (error) {
      // A container that never answered is left behind by the start.
      await this.forgetEngine(this.deps.engines.ownName(this.deps.streamId, generation), "it did not start");
      throw error;
    }
    this.deps.metrics.engineStarts.inc({ stream: this.deps.streamId });
    if (this.ip !== this.engine.ip) {
      await this.route(this.engine.ip);
    }
  }

  /**
   * Removes the container of its engine, and its path at the gateway; the next try starts a new
   * one. `why` says in the log what the engine goes for.
   */
  private async forgetEngine(idOrName: string, why: string): Promise<void> {
    this.engine = undefined;
    // `owns` knows the container by its generation until it is gone: removing it takes a while.
    const { generation } = this;
    if (this.ip !== undefined) {
      await this.deps.gateway.drop(this.ip);
      this.ip = undefined;
    }
    const engine = { containerId: idOrName, name: idOrName };
    await this.deps.engines.remove(engine, "standby-removed", why).catch((error: unknown) => {
      this.deps.logger.warn({ err: error, engine: idOrName }, "could not remove a standby engine");
    });
    if (this.generation === generation) {
      this.generation = undefined;
    }
  }

  private async route(ip: string): Promise<void> {
    if (this.ip !== undefined && this.ip !== ip) {
      await this.deps.gateway.drop(this.ip);
    }
    this.ip = ip;
    await this.deps.gateway.assign(ip, this.path);
  }

  private async answers(engine: EngineHandle): Promise<boolean> {
    try {
      await this.deps.ace.version(engine.baseUrl);
      return true;
    } catch {
      return false;
    }
  }
}
