import type { PipelineStatus, StreamState } from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import type { EngineSession } from "./acestream.ts";
import type { EngineHandle } from "./engines.ts";
import { lastSignOfVideo } from "./health.ts";
import type { ControllerMetrics } from "./metrics.ts";
import type { RecoverySteps } from "./recovery-steps.ts";
import type { OpenSession } from "./standby-engine.ts";
import { StartClock } from "./start-clock.ts";
import { StartRace } from "./start-race.ts";
import type { TakenStandby } from "./standby.ts";
import type { MovedStream, StreamEngines } from "./stream-engines.ts";
import type { StreamPaths } from "./stream-paths.ts";

/** A hot standby delivers within seconds; one that doesn't by then isn't waited for any longer. */
const HOT_HANDOVER_TIMEOUT_MS = 30_000;
/** How much newer than the stream's last video a standby's data must be, at most, to fail over to it. */
const FRESH_MARGIN_MS = 4000;
/** A stream keeps standbys only while it played within this long, or started within it and never played. */
const STANDBY_ACTIVE_MS = 10 * 60_000;
/** Why a standby could start a stream, for `ControllerMetrics.startsFromStandby`: see `StreamStandbys.takeHot`. */
const START_CHOICES = ["best", "stable"] as const;

/** Where a stream plays from right now, and what it shows, as its supervisor knows it. */
export interface PlayingStream {
  engine: EngineHandle | undefined;
  session: EngineSession | undefined;
  pipeline: PipelineStatus | undefined;
  path: string | null;
  state: StreamState;
  message: string | null;
}

/** What `StreamFailover` needs from the stream's supervisor. */
export interface StreamFailoverHost {
  logger: Logger;
  metrics: ControllerMetrics;
  settings: { handoverTimeoutMs: number; tickMs: number };
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The stream may fail over to a standby: it runs in full (see `ActivityModes`). */
  enabled: () => boolean;
  /** The stream shares its path's engine (it doesn't run in full, see `ActivityModes`). */
  sharing: () => boolean;
  playing: () => PlayingStream;
  /** The stream waits for its broadcast, which sends nothing new (see `StreamSupervisor`). */
  sourceStale: () => boolean;
  setState: (state: StreamState, message: string | null) => void;
  /** The stream's recovery steps, which a failover is one of. */
  steps: RecoverySteps;
  /**
   * The stream plays from the engine it moved to, on `path`; a move that is no path switch (a
   * start, see `openRacing`) says so with `switchingPath` false.
   */
  commit: (moved: MovedStream, path: string, switchingPath?: boolean) => Promise<void>;
  /** Opens a standby's session. */
  openSession: OpenSession;
  /** Opens the stream's own session, to start it. */
  openStream: OpenSession;
}

/**
 * A supervisor's use of its stream's hot standbys (see `StreamStandbys`): keeping them on every
 * check, and failing over to a hot one when the stream stops getting video.
 */
export class StreamFailover {
  private readonly engines: StreamEngines;
  private readonly paths: StreamPaths;
  private readonly host: StreamFailoverHost;
  /** When the stream last got video, as far as this supervisor saw. */
  private lastVideoAt: number | undefined;
  /** When this supervisor first checked the stream, which then started (enabled, or the controller started). */
  private startedAt: number | undefined;
  /** The stream's start while its own session opens, which its standbys race (see `openRacing`). */
  private race: StartRace | undefined;
  /** How long the stream took to start, and from where. */
  private readonly clock: StartClock;
  /**
   * The standby that the stream's last handover went to, when that was a start (see `startFrom`):
   * video from it that arrives after the handover gave up is a start too, not a path switch (see
   * `finishLateMoves`), unless the stream got video from another source meanwhile.
   */
  private startHandover: TakenStandby | undefined;

  constructor(engines: StreamEngines, paths: StreamPaths, host: StreamFailoverHost) {
    this.engines = engines;
    this.paths = paths;
    this.host = host;
    this.clock = new StartClock(host.metrics);
  }

  /** Keeps the stream's standbys on the other paths (see `StreamStandbys.maintain`). */
  async maintain(): Promise<void> {
    await this.check(this.paths.known, this.host.playing().path);
  }

  /**
   * A check for a stream that plays from no session: it is starting, its last start failed, a
   * step stopped its session, or it waits for a path. It drops the standbys it no longer wants and
   * learns which are hot, but starts and changes none: the stream's next start may take another
   * path, whose standby would then go at once (see `observe` for the time a start runs).
   */
  async keepStandbys(): Promise<void> {
    await this.keep(false, this.host.playing().path);
  }

  /**
   * While one of the stream's steps takes long (see `StepWatch`): brings its standbys' data up to
   * date. While the stream's own session opens (see `openRacing`), it keeps its standbys on the
   * other paths, as a check of a stream that plays does, and once one of them may start the stream
   * (see `hotAtStart`), the start stops waiting for its own session. Otherwise a stream without a
   * session starts and changes none, as its checks do: also while its start moves to a standby,
   * whose path must get no other.
   */
  async observe(hasSession: boolean): Promise<void> {
    if (hasSession) {
      await this.engines.standbys.refreshReaders();
      return;
    }
    const { race } = this;
    await this.keep(race?.waiting === true && this.paths.known, race?.path ?? this.host.playing().path);
    if (race !== undefined && this.hotAtStart(race.path)) {
      race.standbyHot();
    }
  }

  /**
   * Opens the stream's own session on `engine`, which its standbys on the other paths race: while
   * it opens, they start and warm up (see `observe`), and once one of them may start the stream (see
   * `hotAtStart`), the stream starts from it (see `startFrom`), and its own engine becomes the
   * standby on its path, with the session it still opens. Returns the session, or undefined once
   * the stream started from a standby.
   *
   * Only a start races: the stream has had no video since it started. One that played and opens
   * again (a recovery step, or a restart by hand) has its failover for its standbys. Without hot
   * standby, or before the engine has its path at the gateway (its paths were unknown while it
   * started, say), it only opens the session: where the stream starts is not settled, and after a
   * controller restart, a standby must not start before the stream took over its engines from the
   * previous run.
   */
  async openRacing(engine: EngineHandle): Promise<EngineSession | undefined> {
    const path = engine.sharedPath ?? this.engines.gateway.pathOf(engine.ip);
    const opening = this.host.openStream(engine);
    if (path === undefined || !this.host.enabled() || this.lastVideoAt !== undefined) {
      return opening;
    }
    // A standby may take over first, and then the standby on the path opens with it.
    opening.catch(() => undefined);
    const race = new StartRace(path);
    this.race = race;
    try {
      // Not only from the next observation on: a standby that starts now delivers sooner.
      await this.keep(this.paths.known, path);
      for (;;) {
        if (this.hotAtStart(path) && (await this.startFrom(engine, path, opening))) {
          return undefined;
        }
        if ((await race.next(opening)) === "own") {
          return await opening;
        }
      }
    } finally {
      this.race = undefined;
    }
  }

  /**
   * A stream that started, and has had no video since, starts from a hot standby instead (see
   * `hotAtStart`): its own session opened, and brings nothing yet, or it failed to open, and the
   * next try waits. Returns true when the stream plays from the standby.
   */
  async startFromStandby(): Promise<boolean> {
    const { engine, pipeline, path } = this.host.playing();
    const unplayed = this.lastVideoAt === undefined && lastSignOfVideo(pipeline) === undefined;
    return engine !== undefined && path !== null && unplayed && this.hotAtStart(path) && this.startFrom(engine, path);
  }

  /**
   * A hot standby on another path than `path` can start the stream (see `startFrom`): the one on
   * the best path that has a standby, or one on a lower path once it is stable (see
   * `StreamStandbys.hasHot`). The stream stays where it starts, so a weak path that delivers first
   * must not win: a better one gets the time a lower one takes to be stable.
   */
  private hotAtStart(path: string): boolean {
    return this.host.enabled() && this.engines.standbys.hasHot(this.eligibleAt(path), 0, true);
  }

  /**
   * Starts the stream from the hot standby `hotAtStart` accepts, make-before-break like a failover,
   * but as a start: it is no recovery and no path switch. The stream's own engine on `path` becomes
   * the standby there, with the session it still opens (`opening`), if any; a session it opened
   * stops. Returns true once the stream plays from the standby; a standby that brings no video goes
   * back, as after a failed failover, and while the stream's own session still opens, the stream
   * shows what it showed before, a recovery step's "recovering" say.
   */
  private async startFrom(engine: EngineHandle, path: string, opening?: Promise<EngineSession>): Promise<boolean> {
    const standby = this.engines.standbys.takeHot(this.eligibleAt(path), 0, true);
    if (standby === undefined) {
      return false;
    }
    this.host.logger.info({ from: path, to: standby.path }, "a standby delivered first; starting the stream from it");
    const stale = this.host.sourceStale();
    const shown = this.host.playing();
    try {
      await this.handOver(engine, standby, stale ? "stale-source" : "starting", "a standby delivered first", {
        opening,
      });
      return true;
    } catch (error) {
      this.host.logger.warn({ err: error, path: standby.path }, "could not start the stream from the standby");
      // What failed came after the move (see `failOverTo`): the stream plays from the standby.
      if (this.host.playing().engine !== engine) {
        return true;
      }
      // With a session, the check that follows says what the stream shows.
      if (opening !== undefined) {
        this.host.setState(shown.state, shown.message);
      } else if (this.host.playing().session === undefined) {
        const message = `starting from ${standby.path} failed: ${describeError(error)}`;
        this.host.setState(stale ? "stale-source" : "error", message);
      }
      return false;
    }
  }

  /** A check of a stream that has no session, which it runs before or during its start. */
  private async keep(known: boolean, current: string | null): Promise<void> {
    try {
      await this.check(known, current);
    } catch (error) {
      // The start must not wait for it.
      this.host.logger.warn({ err: error }, "could not keep the standbys of a stream that has no session");
    }
  }

  private async check(known: boolean, current: string | null): Promise<void> {
    const { paths } = this;
    const { pipeline } = this.host.playing();
    const now = this.host.now();
    if (pipeline?.lastFrameAt !== null && pipeline?.lastFrameAt !== undefined) {
      this.lastVideoAt = Math.max(this.lastVideoAt ?? 0, Date.parse(pipeline.lastFrameAt));
      // Video from another source than the standby a start gave up on: should that standby's video
      // still arrive, the stream switches paths (see `finishLateMoves`).
      if (pipeline.source !== this.startHandover?.session.playbackUrl) {
        this.startHandover = undefined;
      }
    }
    this.startedAt ??= now;
    this.clock.saw(pipeline, this.startedAt);
    const candidates = paths.standbyCandidates(current);
    if (this.lastVideoAt === undefined) {
      // From zero, so that a start after Prometheus scraped the zero shows as an increase (the
      // first check comes right as the stream starts, and a standby only seconds later).
      for (const path of candidates) {
        for (const choice of START_CHOICES) {
          this.host.metrics.startsFromStandby.inc(this.startLabels(path, choice), 0);
        }
      }
    }
    await this.engines.standbys.maintain({
      enabled: this.host.enabled(),
      sharing: this.host.sharing(),
      known,
      current,
      candidates,
      favourite: this.favourite(current),
      usable: (path) => paths.allowed(path) && paths.exists(path),
      up: (path) => !paths.isDown(path),
      startHealth: (path) => paths.startHealth(path),
      // While the broadcast sends nothing new, standbys would only load the same old window: they
      // go, and come back once the stream plays again. A stream that never played since it
      // started counts from its start, so that its standbys race it there (see `openRacing`).
      active: !this.host.sourceStale() && now - (this.lastVideoAt ?? this.startedAt) < STANDBY_ACTIVE_MS,
      sparePath: this.engines.kept?.path,
      transcoderSources: [pipeline?.source, pipeline?.pendingSource].filter(
        (source): source is string => typeof source === "string" && source !== "",
      ),
      openSession: this.host.openSession,
    });
  }

  /** A hot standby is ready to take over. */
  hasHot(): boolean {
    return this.host.enabled() && this.engines.standbys.hasHot(this.eligible, this.freshAfter());
  }

  /**
   * The stream still counts as playing, but no new video came for `failoverAfterMs` and a standby
   * is hot: it fails over now rather than once the stall shows. Returns true when it tried.
   */
  async failOverEarly(): Promise<boolean> {
    // A layout change of the broadcast counts as its video (see `lastSignOfVideo`): the standbys
    // read the same broadcast, so a move would not bring the picture back any sooner.
    const lastVideoAt = lastSignOfVideo(this.host.playing().pipeline);
    if (lastVideoAt === undefined || !this.hasHot()) {
      return false;
    }
    const quietMs = this.host.now() - lastVideoAt;
    if (quietMs < this.engines.standbys.settings.failoverAfterMs) {
      return false;
    }
    await this.failOver(`no new video for ${String(Math.round(quietMs / 1000))}s; failing over to a standby`);
    return true;
  }

  /**
   * Fails over to the best hot standby, as a recovery step. A failover that fails leaves the stream
   * where it was, and recovery's next step comes on a later check.
   */
  async failOver(reason: string): Promise<void> {
    const { engine } = this.host.playing();
    const standby = engine === undefined ? undefined : this.engines.standbys.takeHot(this.eligible, this.freshAfter());
    if (engine === undefined || standby === undefined) {
      return;
    }
    this.host.logger.warn({ reason, to: standby.path }, "failing over to a standby");
    try {
      await this.host.steps.take("failover", async () => this.moveTo(engine, standby, reason));
    } catch (error) {
      const state = this.host.sourceStale() ? "stale-source" : "stalled";
      this.host.setState(state, `failing over to ${standby.path} failed: ${describeError(error)}`);
      this.host.logger.warn({ err: error, path: standby.path }, "could not fail over to the standby");
    }
  }

  /**
   * Moves a stream that plays to the favourite path once its standby there is stable (see
   * `StreamStandbys.takeStable`), make-before-break like a failover. This is no recovery, and it
   * does not wait for `PATH_MIN_DWELL_SECONDS`: the stream plays where it is, and shows as playing
   * while it moves. A stream that gets no video is left to its failover and its recovery, which
   * count as such and try the favourite path's standby first. A move that fails leaves the stream
   * where it was, and the standby has to be stable again, after a wait. Returns true when it tried.
   */
  async moveToFavourite(): Promise<boolean> {
    const { engine, path } = this.host.playing();
    const favourite = this.favourite(path);
    if (engine === undefined || favourite === undefined || !this.host.enabled()) {
      return false;
    }
    const standby = this.engines.standbys.takeStable(favourite);
    if (standby === undefined) {
      return false;
    }
    this.host.logger.info({ from: path, to: favourite }, "the favourite path is stable; moving the stream to it");
    try {
      await this.handOver(engine, standby, "playing", "moving to the favourite path");
    } catch (error) {
      this.host.logger.warn({ err: error, path: favourite }, "could not move the stream to the favourite path");
    }
    return true;
  }

  /** The favourite path while a stream on `current` is to move there: it is another path it may use, and up. */
  private favourite(current: string | null): string | undefined {
    const favourite = this.paths.favourite();
    return favourite === current ? undefined : favourite;
  }

  /**
   * A standby for a path move: a hot one on any path the stream may use, or else the one on
   * `target`, hot or not. Undefined when hot standby is off or there is none. With engines shared
   * per path, the one on `target` is also one that is still opening its session or that a failover
   * failed to (see `StreamStandbys.claim`).
   */
  async takeForMove(target: string | undefined): Promise<TakenStandby | undefined> {
    if (!this.host.enabled()) {
      return undefined;
    }
    const { standbys } = this.engines;
    const hot = standbys.takeHot(this.eligible, this.freshAfter());
    if (hot !== undefined || target === undefined) {
      return hot;
    }
    return this.host.sharing() ? standbys.claim(target) : standbys.takeOn(target);
  }

  /**
   * Moves the stream to a standby, make-before-break. A hot one delivers within seconds, so it gets
   * a short handover; one still warming up gets the usual one.
   */
  async moveTo(engine: EngineHandle, standby: TakenStandby, reason: string): Promise<void> {
    await this.handOver(engine, standby, this.host.sourceStale() ? "stale-source" : "switching", reason);
  }

  /**
   * Hands the stream over to a standby, showing `state` and why meanwhile. With `start`, the stream
   * starts from it (see `startFrom`), with the session it still opens on `engine`, if any.
   */
  private async handOver(
    engine: EngineHandle,
    standby: TakenStandby,
    state: StreamState,
    reason: string,
    start?: { opening: Promise<EngineSession> | undefined },
  ): Promise<void> {
    const { path, session } = this.host.playing();
    this.startHandover = start === undefined ? undefined : standby;
    this.host.setState(state, `${reason}; moving from ${path ?? "none"} to ${standby.path}`);
    const { handoverTimeoutMs, tickMs } = this.host.settings;
    const timeoutMs = standby.hot ? Math.min(handoverTimeoutMs, HOT_HANDOVER_TIMEOUT_MS) : handoverTimeoutMs;
    const { now, sleep, steps } = this.host;
    await this.engines.failover({
      from: engine,
      fromPath: path,
      session,
      standby,
      start,
      handover: { timeoutMs, pollMs: Math.min(tickMs, 1000), now, sleep, starting: steps.handingOver },
      commit: async (moved, to) => {
        if (start !== undefined) {
          this.countStart(standby);
        }
        await this.committed(moved, to, start === undefined);
      },
    });
  }

  /** The stream plays from a standby's engine now (see `StreamFailoverHost.commit`). */
  private async committed(moved: MovedStream, to: string, switchingPath: boolean): Promise<void> {
    this.clock.movedToStandby();
    await this.host.commit(moved, to, switchingPath);
  }

  /** Counts a start that `standby` made (see `startFrom`), by why it could. */
  private countStart(standby: TakenStandby): void {
    this.host.metrics.startsFromStandby.inc(this.startLabels(standby.path, standby.lower === true ? "stable" : "best"));
  }

  private startLabels(path: string, choice: (typeof START_CHOICES)[number]): Record<string, string> {
    return { stream: this.engines.streamId, path, choice };
  }

  /**
   * The transcoder already plays from an engine a move kept, or a standby, that the move or
   * failover gave up on: finishes that one. Returns true when the stream moved.
   */
  async finishLateMoves(): Promise<boolean> {
    const { engine, path, session, pipeline } = this.host.playing();
    if (engine === undefined) {
      return false;
    }
    try {
      return (
        (await this.engines.finishLateMove(engine, session, pipeline)) ||
        (await this.engines.finishLateFailover({
          from: engine,
          fromPath: path,
          session,
          pipeline,
          // Late video of a start from a standby (see `startFrom`) is no path switch either.
          commit: async (moved, to) => {
            const start = this.startHandover;
            const late = moved.session.playbackUrl === start?.session.playbackUrl;
            if (late) {
              this.countStart(start);
            }
            await this.committed(moved, to, !late);
          },
        }))
      );
    } finally {
      // Also when letting go of the engine it left failed afterwards: the stream moved all the same.
      const moved = this.host.playing().session;
      if (moved !== undefined && moved !== session) {
        this.host.steps.arrivedLate(moved);
      }
    }
  }

  /**
   * A standby counts for a failover only with data newer than the stream's last video, by half the
   * failover delay (at most `FRESH_MARGIN_MS`): one that stopped with the stream (the transcoder restarting, a broadcast that
   * pauses everywhere) would not help. Without the pipeline's status, nothing counts.
   */
  private freshAfter(): number {
    const { pipeline } = this.host.playing();
    if (pipeline === undefined) {
      return Infinity;
    }
    return (
      (lastSignOfVideo(pipeline) ?? 0) + Math.min(this.engines.standbys.settings.failoverAfterMs / 2, FRESH_MARGIN_MS)
    );
  }

  /** Paths a standby may take the stream to: another one that is up and allowed. */
  private readonly eligible = (path: string): boolean => this.eligibleAt(this.host.playing().path)(path);

  /** Paths a standby may take a stream on `current` to: another one that is up and allowed. */
  private eligibleAt(current: string | null): (path: string) => boolean {
    const { paths } = this;
    return (path) => path !== current && paths.allowed(path) && !paths.isDown(path);
  }
}
