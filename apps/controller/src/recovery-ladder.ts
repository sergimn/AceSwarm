import type { PipelineStatus, StreamState } from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import type { EngineSession } from "./acestream.ts";
import type { EngineHandle } from "./engines.ts";
import { duration, type Health } from "./health.ts";
import { nextRecovery, type RecoveryAction, type RecoveryPolicy, type RecoveryState } from "./recovery.ts";
import type { RecoverySteps } from "./recovery-steps.ts";
import type { SourceWait } from "./source-wait.ts";
import type { MovedStream, StreamEngines } from "./stream-engines.ts";
import type { PlayingStream, StreamFailover } from "./stream-failover.ts";
import type { StreamPaths } from "./stream-paths.ts";
import type { StreamRecord } from "./stream-record.ts";
import type { SupervisorDeps } from "./supervisor-deps.ts";

/** What the recovery ladder needs from the stream's supervisor (see `StreamSupervisor`). */
export interface RecoveryLadderHost {
  deps: SupervisorDeps;
  logger: Logger;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The ladder's waits between its steps. */
  policy: RecoveryPolicy;
  record: StreamRecord;
  paths: StreamPaths;
  engines: StreamEngines;
  failover: StreamFailover;
  steps: RecoverySteps;
  sourceWait: SourceWait;
  /** The stream shares its path's engine (it doesn't run in full, see `ActivityModes`). */
  sharing: () => boolean;
  playing: () => PlayingStream;
  setState: (state: StreamState, message: string | null) => void;
  /** The stream's own engine restarted in place: the stream's engine is `engine` now. */
  restarted: (engine: EngineHandle) => void;
  /** Opens a session on the engine and has the transcoder read it. */
  startPlayback: (engine: EngineHandle) => Promise<void>;
  /** Stops the stream's session; until a new one is polled, its figures are unknown. */
  stopSession: () => Promise<void>;
  /** The stream plays from the engine it moved to, on `target`. */
  commit: (moved: MovedStream, target: string, switchingPath: boolean) => Promise<void>;
}

/**
 * What a stream does when its video stops (see `recover`): a new session, a new engine of its own
 * or another path, one after the other with waits between them that double, or a hot standby at
 * once; and what a restart by hand does. The stream's supervisor keeps where the stream plays from.
 */
export class RecoveryLadder {
  /** The steps taken since the stream last played, and when the last one was. */
  recovery: RecoveryState = { failures: 0, lastActionAt: undefined };
  /** When the stream last switched path. */
  lastSwitchAt = 0;
  private readonly host: RecoveryLadderHost;
  private readonly deps: SupervisorDeps;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly policy: RecoveryPolicy;
  private readonly record: StreamRecord;
  private readonly paths: StreamPaths;
  private readonly engines: StreamEngines;
  private readonly failover: StreamFailover;
  private readonly steps: RecoverySteps;
  private readonly sourceWait: SourceWait;
  private readonly setState: (state: StreamState, message: string | null) => void;

  constructor(host: RecoveryLadderHost) {
    this.host = host;
    this.deps = host.deps;
    this.logger = host.logger;
    this.now = host.now;
    this.sleep = host.sleep;
    this.policy = host.policy;
    this.record = host.record;
    this.paths = host.paths;
    this.engines = host.engines;
    this.failover = host.failover;
    this.steps = host.steps;
    this.sourceWait = host.sourceWait;
    this.setState = host.setState;
  }

  /** The engine the stream plays from now. */
  private get engine(): EngineHandle | undefined {
    return this.host.playing().engine;
  }

  /** The stream's session on it. */
  private get session(): EngineSession | undefined {
    return this.host.playing().session;
  }

  /** The transcoder's pipeline that reads the session. */
  private get pipeline(): PipelineStatus | undefined {
    return this.host.playing().pipeline;
  }

  /** The path the stream is on. */
  private get path(): string | null {
    return this.host.playing().path;
  }

  /**
   * The user asked for a restart. A stream's own engine restarts. On a shared engine, the stream's
   * session restarts now and the engine is replaced in the background: this stream and every other
   * one on it then move over without losing their picture.
   */
  async restartByHand(engine: EngineHandle): Promise<void> {
    if (engine.sharedPath !== null) {
      this.deps.shared?.restart(engine);
    }
    // Someone stepped in: it acts now, and the ladder's waits start over from this step.
    this.recovery = { failures: 0, lastActionAt: undefined };
    await this.runAction("restart-engine", "manual restart", this.host.playing().state !== "playing");
    this.sourceWait.byHand(this.recovery);
  }

  /**
   * Walks the recovery ladder. With a stale source (its broadcast sends nothing new, see
   * `evaluateHealth`), the transcoder already stopped reading it and publishes none of it, and the
   * steps wait longer: each new session or engine is a try to find the broadcast moving again,
   * which only it coming back can make work. A hot standby still takes over, since a standby only
   * counts as hot while its own live edge moves: the broadcast is fine there.
   *
   * With a lagging engine the broadcast is there: a wait for it is over, and the ladder goes on
   * from where it was when the wait began, or after a restart by hand since (see `SourceWait.back`).
   * For a stream that played until the wait, the engine is replaced now, not when the wait's next
   * try was due. Should the next engines lag too, the ladder's usual waits, which double, keep
   * them from going back to back.
   */
  async recover(health: Health): Promise<void> {
    let { reason } = health;
    if (health.state === "stale-source") {
      this.sourceWait.begin(reason, this.pipeline?.liveEdge, this.recovery);
    } else if (health.lagging === true) {
      this.recovery = this.sourceWait.back(this.pipeline?.liveEdge) ?? this.recovery;
    }
    const waiting = this.sourceWait.waiting;
    // A hot standby takes over at once, before the ladder: it already pulls the stream.
    if (this.failover.hasHot()) {
      if (!waiting) {
        this.reportToSharedEngine({ wantsRestart: false });
      }
      await this.failover.failOver(`${reason}; failing over to a standby`);
      return;
    }
    // Either kind of stale source wants a new engine: the one it has keeps what it serves.
    const freshEngine = waiting || health.lagging === true;
    const decision = nextRecovery(this.recovery, this.sourceWait.waits(this.policy), this.canSwitchPath(), freshEngine);
    const wait = this.sourceWait.until(decision.notBefore, this.now(), this.pipeline?.liveEdge);
    if (wait > 0) {
      this.setState(this.sourceWait.state("stalled"), `${reason}; ${this.sourceWait.next} in ${duration(wait)}`);
      return;
    }
    // A broadcast that stopped is not the shared engine's fault: the other streams on it play on.
    if (!waiting && this.reportToSharedEngine({ wantsRestart: decision.action === "restart-engine" })) {
      reason += "; replacing the shared engine";
    }
    // A dead path cannot be fixed by restarting things locally: leave it, without waiting for the
    // ladder to reach a path switch. The delay above still applies, so a move that keeps failing
    // doesn't create and remove an engine on every tick.
    if (this.paths.isDown(this.path) && this.canSwitchPath()) {
      await this.runAction("switch-path", `${reason}; path ${this.path ?? "?"} is down`);
      return;
    }
    await this.runAction(decision.action, reason);
  }

  private canSwitchPath(): boolean {
    return this.paths.canSwitch(this.path, this.now() - this.lastSwitchAt, this.deps.settings.pathMinDwellMs);
  }

  /**
   * On a shared engine, other streams play from the same engine: the shared engines decide whether
   * it restarts. A path that is down says nothing about the engine: the stream leaves the path
   * instead. Nor is one replaced on a path that can't start streams (`avoided`): a new engine
   * could load nothing there, and its streams would all go. Returns true when it is being replaced.
   */
  private reportToSharedEngine(report: { wantsRestart: boolean }): boolean {
    const path = this.path;
    return (
      this.engine !== undefined &&
      !this.paths.isDown(path) &&
      !this.paths.avoided(path) &&
      this.engines.reportFailure(this.engine, { watched: (this.deps.viewers?.() ?? 0) > 0, ...report })
    );
  }

  /** Takes a step of the ladder; one without `credit` is only an attempt (see `RecoverySteps.take`). */
  private async runAction(action: RecoveryAction, reason: string, credit = true): Promise<void> {
    const engine = this.engine;
    if (engine === undefined) {
      return;
    }
    this.recovery = { failures: this.recovery.failures + 1, lastActionAt: this.now() };
    this.logger.warn({ action, reason, failures: this.recovery.failures }, "recovering stream");
    this.setState(this.sourceWait.state("recovering"), `${reason}; ${action.replace("-", " ")}`);
    try {
      await this.steps.take(action, async () => this.runStep(action, engine, reason), credit);
    } catch (error) {
      this.setState(this.sourceWait.state("stalled"), `${action.replace("-", " ")} failed: ${describeError(error)}`);
      this.logger.warn({ err: error, action }, "recovery action failed");
    }
  }

  private async runStep(action: RecoveryAction, engine: EngineHandle, reason: string): Promise<void> {
    if (action === "restart-pipeline") {
      await this.host.stopSession();
      await this.host.startPlayback(engine);
    } else if (action === "restart-engine") {
      await this.runRestartInPlace(engine, reason);
    } else {
      await this.switchPath(engine, reason);
    }
  }

  /**
   * Moves the stream to another network path, make-before-break: a second engine starts on the
   * new path (or the path's shared engine is used) and the transcoder only cuts over once it
   * delivers video, then the old engine goes.
   */
  async switchPath(engine: EngineHandle, reason: string): Promise<void> {
    const from = this.path ?? "none";
    const target = this.paths.switchTarget(from);
    // A standby already pulls the stream there: a hot one anywhere, or else the one on the target.
    const standby = await this.failover.takeForMove(target);
    if (standby !== undefined) {
      await this.failover.moveTo(engine, standby, "moving to the standby");
      return;
    }
    if (target === undefined && !this.paths.allowed(from)) {
      // Restarting in place would put the engine back on a path it may not use.
      throw new Error("no path it may use is up");
    }
    if (target === undefined) {
      this.logger.info({ path: from }, "no better path; restarting engine instead");
      await this.runRestartInPlace(engine, reason);
      return;
    }
    this.setState(this.sourceWait.state("switching"), `moving from ${from} to ${target}`);
    await this.moveTo(engine, target, { switchingPath: true, handover: true });
  }

  /**
   * Moves the stream from `engine` to another one on `target`: a new engine of its own, or the
   * path's shared engine while the stream shares. With `handover`, the transcoder keeps the current
   * picture until the new engine delivers video, and the move fails (leaving the stream where it
   * was) if it doesn't.
   */
  async moveTo(
    engine: EngineHandle,
    target: string,
    options: { switchingPath: boolean; handover: boolean },
  ): Promise<void> {
    const { handoverTimeoutMs: timeoutMs, tickMs: pollMs } = this.deps.settings;
    await this.engines.move({
      from: engine,
      session: this.session,
      target,
      shared: this.host.sharing(),
      handover: options.handover
        ? { timeoutMs, pollMs, now: this.now, sleep: this.sleep, starting: this.steps.handingOver }
        : undefined,
      openSession: async (engine) => this.record.openSession(engine, "move"),
      commit: async (moved) => this.host.commit(moved, target, options.switchingPath),
    });
  }

  private async runRestartInPlace(engine: EngineHandle, reason: string): Promise<void> {
    await this.host.stopSession();
    if (engine.sharedPath !== null) {
      // Other streams play from it: only this stream's session restarts. The shared engines
      // replace the engine itself when their rules say so (see `recover`).
      await this.host.startPlayback(engine);
      return;
    }
    // Its own path, unless the policy turned that off (a manual restart right after WireGuard only
    // was turned on, say): then the path a start attempt would get.
    const last = this.path;
    const path = last === null || this.paths.allowed(last) ? last : (this.paths.forStart(last) ?? null);
    const restarted = await this.engines.restartOwn(engine, reason, async (starting) =>
      this.record.applyPath(starting, path),
    );
    this.host.restarted(restarted);
    if (!this.engines.gateway.has(restarted.ip)) {
      await this.record.applyPath(restarted, path);
    }
    await this.host.startPlayback(restarted);
  }
}
