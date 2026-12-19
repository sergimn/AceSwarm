import type { PeerStats, PipelineStatus, StreamState, StreamView, PathAssignment } from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import type { EngineSession, EngineStats } from "./acestream.ts";
import { startingInFull } from "./clients.ts";
import type { EngineHandle } from "./engines.ts";
import { evaluateHealth } from "./health.ts";
import { sleep } from "./playback.ts";
import { leaveDisallowedPath } from "./policy-move.ts";
import { nextRecovery, type RecoveryPolicy } from "./recovery.ts";
import { RecoveryLadder } from "./recovery-ladder.ts";
import { RecoverySteps } from "./recovery-steps.ts";
import { SourceWait } from "./source-wait.ts";
import { StepLoop } from "./step-loop.ts";
import { StreamEngines, type MovedStream } from "./stream-engines.ts";
import { StreamFailover, type PlayingStream } from "./stream-failover.ts";
import { StreamPaths } from "./stream-paths.ts";
import { StreamRecord } from "./stream-record.ts";
import { streamView } from "./stream-view.ts";
import type { StreamConfig } from "./stream-store.ts";
import { IN_FULL_AFTER_RESTART_MS, type SupervisorDeps } from "./supervisor-deps.ts";

export type { SupervisorDeps, SupervisorSettings } from "./supervisor-deps.ts";

/**
 * Keeps one stream alive: owns its engine (or its place on its path's shared engine), playback
 * session, transcoder pipeline and network path, polls their health and walks the recovery ladder
 * when video stops (see `RecoveryLadder`).
 */
export class StreamSupervisor {
  /** Its config, with what it learned about the stream saved in the store. */
  private readonly record: StreamRecord;
  private readonly deps: SupervisorDeps;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly policy: RecoveryPolicy;
  /** Waiting for its broadcast while that sends nothing new. */
  private readonly sourceWait: SourceWait;

  private engine: EngineHandle | undefined;
  private session: EngineSession | undefined;
  private attemptStartedAt = 0;
  private pipeline: PipelineStatus | undefined;
  private stats: EngineStats | undefined;
  private peers: PeerStats | undefined;
  private state: StreamState = "starting";
  private stateSince: number;
  private message: string | null = null;
  /** The paths this stream may use, and its history on them. */
  private readonly paths: StreamPaths;
  /** The recovery steps it took, and which of them brought video back. */
  private readonly steps: RecoverySteps;
  private forceRestart = false;
  /** Its own engines (with their gateway paths) or its place on a shared engine, and its standbys. */
  readonly engines: StreamEngines;
  private bootstrapped = false;
  /** Until when it runs in full whatever the mode says (see `keepsOwnEngine`). */
  private inFullUntil = 0;
  /** Its hot standbys on the other paths, and failing over to them. */
  private readonly failover: StreamFailover;
  /** What it does when video stops, and on a restart by hand. */
  private readonly ladder: RecoveryLadder;

  /** Runs its steps, and keeps what the stream shows up to date while one takes long. */
  private readonly loop: StepLoop;

  constructor(stream: StreamConfig, given: SupervisorDeps) {
    // Every pipeline the stream starts is told whether it runs in full (see `inFull`).
    const deps = { ...given, transcoder: startingInFull(given.transcoder, () => this.playsInFull()) };
    this.deps = deps;
    this.engines = new StreamEngines(stream.id, deps);
    this.logger = deps.logger.child({ stream: stream.id, aceId: stream.aceId });
    const failedToOpen = (path: string, loadFailed: boolean): void => {
      this.paths.failedToOpen(path, loadFailed);
    };
    const { gateway } = this.engines;
    this.record = new StreamRecord(stream, { ...deps, logger: this.logger, gateway, failedToOpen });
    const { startHealth, opensFromFile } = this.record;
    const pathDeps = { ...deps, startHealth, opensFromFile, strategy: deps.settings.pathStrategy };
    this.paths = new StreamPaths({ ...pathDeps, logger: this.logger });
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? sleep;
    this.policy = { baseDelayMs: deps.settings.recoveryBaseDelayMs, maxDelayMs: deps.settings.recoveryMaxDelayMs };
    this.sourceWait = new SourceWait(this.logger, this.policy, deps.settings.staleSourceRetryMs);
    this.stateSince = this.now();
    this.steps = new RecoverySteps(stream.id, deps.metrics, () => this.playing());
    this.loop = new StepLoop({
      delayMs: deps.settings.tickMs,
      now: this.now,
      logger: this.logger,
      step: async () => this.tick(),
      observe: async () => this.observe(),
    });
    this.failover = new StreamFailover(this.engines, this.paths, {
      ...deps,
      logger: this.logger,
      now: this.now,
      sleep: this.sleep,
      enabled: () => this.inFull(),
      sharing: () => this.sharing,
      playing: () => this.playing(),
      sourceStale: () => this.sourceWait.waiting,
      setState: this.setState,
      steps: this.steps,
      commit: async (moved, path, switchingPath = true) => this.commitMove(moved, path, switchingPath),
      openSession: async (engine) => this.record.openSession(engine, "standby"),
      openStream: async (engine) => this.record.openSession(engine, "stream"),
    });
    this.ladder = new RecoveryLadder({
      deps,
      logger: this.logger,
      now: this.now,
      sleep: this.sleep,
      policy: this.policy,
      record: this.record,
      paths: this.paths,
      engines: this.engines,
      failover: this.failover,
      steps: this.steps,
      sourceWait: this.sourceWait,
      setState: this.setState,
      sharing: () => this.sharing,
      playing: () => this.playing(),
      restarted: (engine) => {
        this.engine = engine;
      },
      startPlayback: async (engine) => this.startPlayback(engine),
      stopSession: async () => this.stopSessionQuietly(),
      commit: async (moved, target, switchingPath) => this.commitMove(moved, target, switchingPath),
    });
  }

  private get stream(): StreamConfig {
    return this.record.config;
  }

  get path(): string | null {
    return this.stream.path;
  }

  /** What this stream's own engines and standbys should use at the gateway (re-sent periodically). */
  assignments(): PathAssignment[] {
    return this.engines.assignments();
  }

  /**
   * True once the first start attempt finished, so `assignments()` is complete. A run that still
   * waits for the previous one has no engine yet, so it has nothing to assign.
   */
  get settled(): boolean {
    return this.bootstrapped || !this.loop.running || this.loop.waiting;
  }

  /** True once it tried to start an engine (or take over its last one), or doesn't need one. */
  get triedEngine(): boolean {
    return this.engines.tried || !this.loop.running;
  }

  /**
   * Starts supervising. With `previous`, the stream's earlier run being torn down (see `stop`), it
   * waits for that first: the teardown removes every engine, session and pipeline of the stream by
   * its id, and this run would take them over and then lose them.
   */
  start(previous?: Promise<void>): void {
    if (this.loop.running) {
      return;
    }
    if (previous !== undefined) {
      this.logger.info("waiting for the stream's previous run to stop before starting");
      this.setState("starting", "waiting for the previous run to stop");
    }
    this.loop.start(previous);
  }

  /**
   * Stops supervising. With `teardown`, also removes the engine and pipeline, once the step in
   * progress is done. Without, it waits at most `waitMs` for that step: opening a session or a
   * handover can take minutes, and the controller only stops this way to shut down. What the step
   * leaves, the next run takes over.
   */
  async stop(teardown: boolean, waitMs = Infinity): Promise<void> {
    await this.loop.stop(teardown ? Infinity : waitMs);
    // Before the pipeline goes: nobody follows the stream's video from here on.
    await this.record.saveLastVideo(teardown);
    if (teardown) {
      await this.teardown();
    }
  }

  updateConfig(stream: StreamConfig): void {
    this.record.update(stream);
  }

  /**
   * The user asked for a restart. It happens on the next check: a running stream restarts, and one
   * that has no session yet (it is starting, or its last start failed) starts now instead of after
   * the ladder's wait.
   */
  requestRestart(): void {
    this.forceRestart = true;
  }

  view(): StreamView {
    const { state, stateSince, message, pipeline, stats, peers, engine } = this;
    const standbys = this.engines.standbys.view();
    const live = { state, stateSince, message, pipeline, stats, peers, recoveries: this.steps.taken, engine, standbys };
    return streamView(this.stream, this.deps.viewers?.() ?? 0, live);
  }

  /**
   * Whether the stream runs in full: the mode wants it to (someone watches it, or Hyperactive is
   * on), or it took over its own engine after a restart moments ago (see `keepsOwnEngine`). It
   * then keeps hot standbys, and the transcoder re-encodes a broadcast browsers can't play (see
   * `PipelineRequest.inFull`).
   */
  private inFull(): boolean {
    return this.deps.hotStandby?.() === true || this.now() < this.inFullUntil;
  }

  /**
   * Whether the transcoder re-encodes a broadcast browsers can't play (see `PipelineRequest.inFull`):
   * the stream runs in full, or the page's player still plays it where the page is hidden, which
   * reports nobody watching (see `SupervisorDeps.pagePlays`).
   */
  private playsInFull(): boolean {
    return this.inFull() || this.deps.pagePlays?.() === true;
  }

  /** The stream shares its path's engine with the other streams there. */
  private get sharing(): boolean {
    return this.deps.shared !== undefined && this.deps.sharedEngines?.() === true && this.now() >= this.inFullUntil;
  }

  /**
   * The stream's first start finds the engine of its own that it played from before the controller
   * restarted (see `StreamEngines.ownEngineRuns`). Where the mode would have it share its path's
   * engine, a start there would remove that engine and cut the picture, so it takes the engine and
   * its playback over instead. Whatever the mode, it then runs in full until its viewers, whom the
   * restart forgot, had time to report again (Hyperactive's time may run out meanwhile). If none did
   * by then, it moves to the shared engine make-before-break, as any stream nobody watches does.
   */
  private async keepsOwnEngine(): Promise<boolean> {
    if (!(await this.engines.ownEngineRuns())) {
      return false;
    }
    const forMs = this.deps.inFullAfterRestartMs ?? IN_FULL_AFTER_RESTART_MS;
    this.inFullUntil = this.now() + forMs;
    this.logger.info({ forSeconds: Math.round(forMs / 1000) }, "taking over the stream's own engine after a restart");
    return true;
  }

  /** Runs a single supervision step. Public for tests; the timer calls it in production. */
  async tick(): Promise<void> {
    await this.engines.expireSpare();
    if (this.engine === undefined || this.session === undefined) {
      this.startNowIfAsked();
      await this.failover.keepStandbys();
      if ((await this.failover.startFromStandby()) || (await this.bootstrap())) {
        // A restart asked for while it started changes nothing: the stream just started, and a
        // restart on the next check would replace the engine it started.
        this.forceRestart = false;
      }
      return;
    }
    if (this.forceRestart) {
      this.forceRestart = false;
      await this.ladder.restartByHand(this.engine);
      return;
    }
    if (this.engine.sharedPath === null && !this.engines.gateway.has(this.engine.ip)) {
      // The gateway blocks an engine until it has a path. This one started while the gateway's
      // paths were unknown (for example while it restarted), or no path it may use was up, or its
      // last assignment failed.
      await this.assignStartPath(this.engine);
      if (this.engines.gateway.has(this.engine.ip)) {
        // It was cut off until now: give it the usual time to find its peers.
        this.attemptStartedAt = this.now();
      } else if (this.paths.noneUsable()) {
        // Restarting the session or the engine can't help while there is nowhere to send it.
        this.setState("stalled", this.paths.waitingMessage());
        await this.poll();
        return;
      }
    }
    await this.poll();
    // Before any move: the engine a move kept, or a standby, may be what the transcoder already
    // plays from.
    if (await this.failover.finishLateMoves()) {
      return;
    }
    await this.failover.maintain();
    if (this.stream.path !== null && !this.paths.allowed(this.stream.path)) {
      await this.leaveDisallowedPath(this.engine);
      return;
    }
    if (await this.moveToWantedEngine(this.engine)) {
      return;
    }
    await this.check(this.engine);
  }

  /** Acts on the stream's health: it plays, it still starts, or it recovers. */
  private async check(engine: EngineHandle): Promise<void> {
    const health = evaluateHealth({
      now: this.now(),
      attemptStartedAt: this.attemptStartedAt,
      pipeline: this.pipeline,
      engineStatus: this.stats?.status,
      stallAfterMs: this.deps.settings.stallAfterMs,
      startupGraceMs: this.deps.settings.startupGraceMs,
    });
    this.paths.rememberHealth(this.stream.path, health);
    if (health.healthy) {
      await this.onVideo(engine);
    } else if (health.state !== "starting" && health.state !== "buffering") {
      await this.ladder.recover(health);
    } else if (!(await this.failover.startFromStandby())) {
      this.setState(this.sourceWait.state(health.state), this.sourceWait.starting(health.reason));
    }
  }

  /** Video arrives: the stream plays, unless it has been quiet long enough to fail over to a hot standby. */
  private async onVideo(engine: EngineHandle): Promise<void> {
    if (await this.failover.failOverEarly()) {
      return;
    }
    await this.engines.played(engine, this.sharing);
    if (this.ladder.recovery.failures > 0) {
      const { failures } = this.ladder.recovery;
      this.logger.info({ failures, sourceStale: this.sourceWait.waiting }, "stream recovered");
    }
    this.ladder.recovery = { failures: 0, lastActionAt: undefined };
    this.sourceWait.end();
    this.steps.played();
    this.setState("playing", null);
    await this.failover.moveToFavourite();
  }

  /**
   * A restart was asked for while there is no session to restart: the stream starts now, rather than
   * when the ladder's wait after a failed start is over. The ladder starts over from there, like it
   * does when a running stream restarts by hand.
   */
  private startNowIfAsked(): void {
    if (!this.forceRestart) {
      return;
    }
    this.forceRestart = false;
    this.logger.info("manual restart; the stream has no session, starting it now");
    this.ladder.recovery = { failures: 0, lastActionAt: undefined };
    this.sourceWait.byHand(this.ladder.recovery);
  }

  private readonly setState = (state: StreamState, message: string | null): void => {
    if (state !== this.state) {
      this.logger.info({ from: this.state, to: state, reason: message }, "stream state changed");
      this.state = state;
      this.stateSince = this.now();
    }
    this.message = message;
  };

  private playing(): PlayingStream {
    const { engine, session, pipeline, state, message } = this;
    return { engine, session, pipeline, path: this.stream.path, state, message };
  }

  /** Starts the stream's engine and session. Returns true once the stream started. */
  private async bootstrap(): Promise<boolean> {
    if (this.ladder.recovery.lastActionAt !== undefined) {
      const { notBefore } = nextRecovery(this.ladder.recovery, this.sourceWait.waits(this.policy), false);
      if (this.now() < notBefore) {
        return false;
      }
    }
    try {
      if (this.paths.noneUsable()) {
        // No engine until there is a path for it: the gateway would only block it.
        this.setState("stalled", this.paths.waitingMessage());
        return false;
      }
      // The first start keeps the engine of its own it played from, whatever the mode says.
      if (!(await this.keepsOwnEngine()) && this.sharing) {
        return await this.bootstrapShared();
      }
      this.setState(this.sourceWait.state("starting"), "starting engine");
      this.engine = await this.engines.startOwn(this.engine, async (starting) => this.assignStartPath(starting));
      if (!this.engines.gateway.has(this.engine.ip)) {
        // The gateway's paths were not known yet while it started, or the assignment failed.
        await this.assignStartPath(this.engine);
      }
      this.setState(this.sourceWait.state("starting"), "opening stream");
      await this.startPlayback(this.engine);
      return true;
    } catch (error) {
      // A stream that didn't start has no picture to keep: the mode decides its next try.
      this.inFullUntil = 0;
      this.ladder.recovery = { failures: this.ladder.recovery.failures + 1, lastActionAt: this.now() };
      this.setState(this.sourceWait.state("error"), describeError(error));
      this.logger.warn({ err: error }, "could not start stream");
      return false;
    } finally {
      this.bootstrapped = true;
    }
  }

  /** Starts the stream on its path's shared engine. Returns true once the stream started. */
  private async bootstrapShared(): Promise<boolean> {
    if (!this.paths.known) {
      // The shared engine to use depends on the path.
      this.setState(this.sourceWait.state("starting"), "waiting for the network gateway");
      return false;
    }
    const path = this.paths.forStart(this.stream.path);
    if (path === undefined) {
      this.setState(this.sourceWait.state("stalled"), this.paths.waitingMessage());
      return false;
    }
    this.setState(this.sourceWait.state("starting"), "starting engine");
    this.engine = await this.engines.startShared(path, this.engine);
    await this.record.persistPath(path);
    this.setState(this.sourceWait.state("starting"), "opening stream");
    await this.startPlayback(this.engine);
    return true;
  }

  /** Moves the stream to the kind of engine the setting asks for (see `StreamEngines.moveToWanted`). */
  private async moveToWantedEngine(engine: EngineHandle): Promise<boolean> {
    const path = this.stream.path;
    if (path === null || !this.paths.known || this.paths.isDown(path)) {
      // Recovery has to find the stream a path first.
      return false;
    }
    return this.engines.moveToWanted(engine, {
      sharing: this.sharing,
      policy: this.policy,
      now: this.now(),
      logger: this.logger,
      move: async () => this.ladder.moveTo(engine, path, { switchingPath: false, handover: this.state === "playing" }),
    });
  }

  /**
   * Brings the stream's pipeline, stats and peers up to date, and its standbys' data (see
   * `StepWatch`, which calls it while a step takes long). A stream without a session keeps its
   * standbys meanwhile, which race its start (see `StreamFailover.observe`). Public for tests.
   */
  async observe(): Promise<void> {
    await Promise.all([this.poll(), this.failover.observe(this.session !== undefined)]);
  }

  private async poll(): Promise<void> {
    const { engine, session, pipeline } = this;
    if (engine === undefined || session === undefined) {
      return;
    }
    const polled = await this.engines.poll(engine, session, pipeline);
    if (this.engine !== engine || this.session !== session || this.pipeline !== pipeline) {
      // The stream moved or restarted meanwhile: what was polled is about what it left.
      return;
    }
    this.pipeline = polled.pipeline;
    // Before the step goes on: a recovery replaces the pipeline, and its video with it.
    await this.record.sawVideo(this.pipeline, this.now(), { engine, stats: polled.stats });
    // With what its session's stream data grew by counted.
    this.stats = this.record.bytes.saw(session, polled.stats);
    this.peers = polled.peers;
    await this.followInFull();
  }

  /**
   * Tells the transcoder whether the stream runs in full (see `playsInFull`), when its pipeline says
   * otherwise: the mode changed, someone began or stopped watching or playing it, or the transcoder
   * or the controller restarted.
   * A transcoder that doesn't say is older than the setting, and always re-encodes.
   */
  private async followInFull(): Promise<void> {
    const { pipeline } = this;
    const inFull = this.playsInFull();
    if (pipeline?.inFull === undefined || pipeline.inFull === inFull) {
      return;
    }
    // The next poll's status shows it: the pipeline's status is not replaced here, as steps tell
    // by it whether the stream moved meanwhile.
    try {
      await this.deps.transcoder.setInFull(this.stream.id, inFull);
    } catch (error) {
      this.logger.warn({ err: error, inFull }, "could not tell the transcoder whether the stream runs in full");
    }
  }

  /** It is on a path the policy turned off (see `leaveDisallowedPath`). */
  private async leaveDisallowedPath(engine: EngineHandle): Promise<void> {
    this.ladder.recovery = await leaveDisallowedPath({
      paths: this.paths,
      from: this.stream.path,
      recovery: this.ladder.recovery,
      policy: this.policy,
      slots: this.deps.policyMoves,
      now: this.now,
      logger: this.logger,
      setState: this.setState,
      switchPath: async () => this.ladder.switchPath(engine, "the stream may not use its path"),
    });
  }

  /** The stream plays from the engine it moved to, on `target`. */
  private async commitMove(moved: MovedStream, target: string, switchingPath: boolean): Promise<void> {
    const from = this.stream.path ?? "none";
    this.engine = moved.engine;
    this.session = moved.session;
    this.pipeline = moved.pipeline;
    // The peers and speed it showed were the old engine's; the next check polls the new one's. Not
    // here: the old engine goes once the commit is done, and a poll would hold that up.
    this.stats = undefined;
    this.peers = undefined;
    await this.record.movedTo(moved.session, moved.opened);
    this.attemptStartedAt = this.now();
    await this.record.persistPath(target);
    if (switchingPath) {
      this.ladder.lastSwitchAt = this.now();
      this.deps.metrics.pathSwitches.inc({ stream: this.stream.id, from, to: target });
    }
    this.logger.info({ from, to: target, engine: moved.engine.name }, "stream moved to another engine");
  }

  /**
   * Opens a session on the engine and has the transcoder read it. The stream's first start after a
   * controller restart takes over the playback the previous run left instead, when there is one
   * (see `SavedPlayback`): nothing starts then, and health counts from when its ffmpeg started.
   * The stream's standbys race the open, and one that delivers first wins (see
   * `StreamFailover.openRacing`): the stream then plays from it already.
   */
  private async startPlayback(engine: EngineHandle): Promise<void> {
    const running = await this.record.takeOver(engine, this.now());
    const session = running?.session ?? (await this.failover.openRacing(engine));
    if (session === undefined) {
      return;
    }
    // One this start opened counts its stream data from its start (see `SessionBytes`).
    this.record.bytes.playing(session, running === undefined);
    this.session = session;
    this.attemptStartedAt = running?.startedAt ?? this.now();
    this.stats = running?.stats;
    const { playbackUrl: source, statUrl: stat } = session;
    this.pipeline = running?.pipeline ?? (await this.deps.transcoder.start(this.stream.id, { source, stat }));
    // Once the transcoder reads it.
    await this.record.playback.save(session);
  }

  /** Gives the engine the path for a start attempt, once the gateway's paths are known. */
  private async assignStartPath(engine: EngineHandle): Promise<void> {
    if (!this.paths.known) {
      return;
    }
    await this.record.applyPath(engine, this.paths.forStart(this.stream.path) ?? null);
  }

  private async stopSessionQuietly(): Promise<void> {
    await this.record.playback.stop(this.session);
    this.session = undefined;
    // The figures were the session's: until a new one is polled, they are unknown.
    this.stats = undefined;
    this.peers = undefined;
  }

  private async teardown(): Promise<void> {
    await this.deps.transcoder.stop(this.stream.id).catch(() => undefined);
    await this.stopSessionQuietly();
    await this.engines.releaseAll(this.engine).catch((error: unknown) => {
      this.logger.warn({ err: error }, "could not remove engines");
    });
    this.engine = undefined;
    this.setState("stopped", null);
  }
}
