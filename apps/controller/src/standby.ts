import type { PathAssignment, StandbyReaderStatus, StandbySource, StandbyView } from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import type { EngineSession } from "./acestream.ts";
import { EnginePaths } from "./engine-paths.ts";
import type { EngineHandle } from "./engines.ts";
import { lookupFails } from "./path-start-health.ts";
import { nextRecovery } from "./recovery.ts";
import type { StandbyContext, StandbySettings, StreamStandbysDeps, TakenStandby } from "./standby-deps.ts";
import { StandbyEngine, type StandbyEngineDeps } from "./standby-engine.ts";
import { bySource, learnFromReaders, openSessions, standbyViews } from "./standby-view.ts";

export { DEFAULT_STANDBY_SETTINGS } from "./standby-deps.ts";
export type { StandbyContext, StandbySettings, StreamStandbysDeps, TakenStandby } from "./standby-deps.ts";

/** Tries a standby gets (starting its engine, opening its session, warming up) before it goes. */
const STANDBY_MAX_FAILURES = 3;
/**
 * Standbys a path lost one after the other before it gets no new one until its status changes
 * (it goes down, or the stream moves): a path whose probes look fine can still block the stream.
 */
const STANDBY_MAX_PATH_ROUNDS = 3;

/**
 * A stream's hot standbys: on every other network path it may use (or the best `maxPaths` of
 * them), an engine that already pulls the stream, so that a failing stream can move to it within
 * seconds instead of waiting for a new engine to find its peers. Each is an engine of the stream's
 * own, or with engine sharing on, a session on the path's shared engine. The transcoder reads each
 * standby session and throws the data away (`StandbyReaders`), so the engine keeps downloading as
 * if someone watched it, and the time of its last data says whether it is hot.
 *
 * Standbys start, open their sessions and start again in the background, so the supervisor's
 * checks of the stream itself never wait for them, and they go in the background too. Only a few
 * start at once (`startSlots`).
 */
export class StreamStandbys {
  /** The gateway paths of the standbys' own engines, by engine address. */
  readonly gateway: EnginePaths;
  private readonly deps: StreamStandbysDeps;
  private readonly engineDeps: StandbyEngineDeps;
  private readonly logger: Logger;
  private readonly standbys = new Map<string, StandbyEngine>();
  /** Standbys that went and are not removed yet (some wait for their start to end). */
  private readonly leaving = new Set<StandbyEngine>();
  /**
   * Failed standbys per path, when the path may get a new one, why the last one failed, whether the
   * path could not start streams since, and whether that already gave it a round (`forgetPathRetries`).
   */
  private readonly pathRetries = new Map<
    string,
    { failures: number; retryAt: number; reason: string; wasFailing?: boolean; revived?: boolean }
  >();
  /** Whether standbys were wanted at the last check: hot standby is on and the stream played lately. */
  private wanted = false;
  /** The work running in the background, and the standby each is for. */
  private readonly running = new Map<Promise<void>, StandbyEngine>();
  /**
   * The paths of the standbys taken out for a move there (see `take`), until the stream plays from
   * one (`promoted`) or it goes back (`restore`): a check meanwhile starts no other standby there.
   */
  private readonly takenPaths = new Set<string>();
  /** How often the stream moved to a standby: a check during which it moved goes no further. */
  private moves = 0;
  /** The candidates of the last check, best first, to pick the best standby for a failover. */
  private ranking: readonly string[] = [];
  /** The path the stream played on at the last check: a move gives every path a new chance. */
  private lastCurrent: string | null | undefined;
  /** The favourite path of the last check: a new one gets a new chance. */
  private lastFavourite: string | undefined;
  /** Whether the stream may use a path, as of the last check. */
  private usable: ((path: string) => boolean) | undefined;
  /** The transcoder told when each standby last got data, on the last check. */
  private readersSynced = false;
  /**
   * The sources the transcoder was last told to read; unknown at first, so that the first check
   * also stops readers a previous run of the controller left.
   */
  private readerSources: string[] | undefined;

  constructor(deps: StreamStandbysDeps) {
    this.deps = deps;
    this.logger = deps.logger.child({ stream: deps.streamId, component: "standby" });
    this.gateway = new EnginePaths(deps.netgw);
    this.engineDeps = { ...deps, logger: this.logger, gateway: this.gateway };
  }

  get settings(): StandbySettings {
    return this.deps.settings;
  }

  /**
   * One check: drops the standbys the stream no longer needs, has the transcoder read the others,
   * learns which of them are hot, and starts what is missing, in the background.
   */
  async maintain(context: StandbyContext): Promise<void> {
    const moves = this.moves;
    this.markStreamThere(context.current);
    const wanted = this.dropUnwanted(context);
    if (wanted && context.known) {
      this.usable = context.usable;
      this.dropUnneeded(context);
    }
    await this.syncReaders();
    this.noteHot();
    // A stream that moved meanwhile (its start, from a standby that delivered first, while what
    // observes it ran a check) is on another path than the one `context` is for.
    if (!wanted || !context.known || moves !== this.moves) {
      return;
    }
    this.forgetPathRetries(context);
    for (const standby of this.standbys.values()) {
      if (this.isHot(standby)) {
        standby.failures = 0;
        this.pathRetries.delete(standby.path);
      }
      this.advance(standby, context);
    }
    this.startMissing(context);
  }

  /**
   * Drops every standby when hot standby is off or the stream has not played lately, which every
   * check does, also one of a stream that has no session to play from. Returns whether standbys are
   * wanted at all.
   */
  dropUnwanted(context: Pick<StandbyContext, "enabled" | "active">): boolean {
    if (!context.enabled) {
      this.dropAll("hot standby is off");
    } else if (!context.active) {
      this.dropAll("the stream has not played lately");
    }
    this.wanted = context.enabled && context.active;
    return this.wanted;
  }

  /**
   * Learns when each standby last brought data, without changing what the transcoder reads. For
   * the time a step takes long and no check runs: a standby nobody asks about would count as warming
   * up after `hotWithinMs`, although the transcoder's reader still gets its data.
   */
  async refreshReaders(): Promise<void> {
    if (this.standbys.size === 0) {
      return;
    }
    const sessions = bySource(openSessions(this.standbys));
    try {
      const readers = await this.deps.transcoder.standbyStatus(this.deps.streamId);
      learnFromReaders(sessions, readers ?? []);
    } catch (error) {
      this.logger.debug({ err: describeError(error) }, "could not reach the transcoder for the standbys");
    }
    this.noteHot();
  }

  /**
   * Whether a standby is ready for a failover to a path that `eligible` accepts: hot, and with data
   * from `freshAfter` on, so that it still gets data now that the stream doesn't (see `hot`). With
   * `forStart`, ready to start the stream instead, which a standby on a lower path is only once it
   * is stable.
   */
  hasHot(eligible: (path: string) => boolean, freshAfter: number, forStart = false): boolean {
    return this.hot(eligible, freshAfter, forStart) !== undefined;
  }

  /** The best standby `hasHot` accepts, taken out for a failover (or a start, with `forStart`). */
  takeHot(eligible: (path: string) => boolean, freshAfter: number, forStart = false): TakenStandby | undefined {
    const taken = this.take(this.hot(eligible, freshAfter, forStart));
    // After the take: a standby on a better path, ready or not, which the start passed over, stays.
    return taken && { ...taken, lower: forStart && this.rank(taken.path) > this.bestRank(eligible) };
  }

  /**
   * The standby on `path`, taken out for a move there, once it is stable (see
   * `StandbyEngine.isStable`) and the transcoder answered on this check. One a move to it failed on
   * waits like after a failed failover, and has to be stable again from then on.
   */
  takeStable(path: string): TakenStandby | undefined {
    const standby = this.hot((candidate) => candidate === path, 0, false);
    return standby?.isStable(this.deps.settings) === true ? this.take(standby) : undefined;
  }

  /**
   * The standby on `path` once its session is open, hot or not, taken out for a move there. With
   * `blocked`, also one that a failover to failed (see `restore`).
   */
  takeOn(path: string, blocked = false): TakenStandby | undefined {
    return this.take(this.ready(blocked).find((standby) => standby.path === path));
  }

  /**
   * The standby on `path`, taken out for a move to that path's shared engine. The stream must not
   * open a session of its own there next to its standby's: the engine ends every session of a
   * content on it when one of them stops, and the standby's stops once the stream plays there. So
   * the move waits for what the standby is doing (opening its session, say) and takes its session,
   * also from one that a failover failed to. Undefined when the standby has no session: `vacate`.
   */
  async claim(path: string): Promise<TakenStandby | undefined> {
    const ready = this.takeOn(path);
    if (ready !== undefined) {
      return ready;
    }
    await this.settle((standby) => standby.path === path);
    const taken = this.takeOn(path, true);
    if (taken !== undefined) {
      this.deps.metrics.secondSessionsAvoided.inc({ stream: this.deps.streamId, how: "took" });
    }
    return taken;
  }

  /**
   * Removes the stream's standby on `path`, and waits until it, and any that went from there, is
   * gone with its session stopped: the stream opens its own session on that shared engine next, and
   * a stop that came after would end it (see `claim`).
   */
  async vacate(path: string): Promise<void> {
    const standby = this.standbys.get(path);
    const there = (other: StandbyEngine): boolean => other.path === path;
    if (standby !== undefined || this.leaving.values().some(there)) {
      this.deps.metrics.secondSessionsAvoided.inc({ stream: this.deps.streamId, how: "removed" });
    }
    if (standby !== undefined) {
      this.drop(standby, "the stream moves to its path");
    }
    await this.settle(there);
  }

  /**
   * The standby whose session the transcoder plays from: a failover to it gave up waiting, and its
   * video arrived later. Taken out, for the stream to finish that failover.
   */
  takeBySource(source: string): TakenStandby | undefined {
    const read = this.standbys.values().find((standby) => !standby.busy && standby.session?.playbackUrl === source);
    return this.take(read);
  }

  /**
   * A failover to the standby failed: it goes back, and no failover tries it again for a while.
   * The transcoder stopped reading it, so the next check has it read again, and it has to bring
   * data from then on to count as hot. With `readersStopped`, the transcoder stops every reader of
   * the stream's: none counts as hot until the next check has them read again.
   */
  restore(taken: TakenStandby, readersStopped = false): void {
    const { standby } = taken;
    this.readersSynced &&= !readersStopped;
    standby.failedFailovers += 1;
    standby.blockedUntil = this.retryAfter(standby.failedFailovers);
    standby.lastDataAt = undefined;
    standby.hotSince = undefined;
    standby.openedAt = this.deps.now();
    this.takenPaths.delete(standby.path);
    if (this.standbys.has(standby.path)) {
      // Another standby took the path meanwhile: this one goes.
      standby.dropped = true;
      void this.track(this.remove(standby, "the path has another standby"), standby);
      return;
    }
    this.standbys.set(standby.path, standby);
  }

  /** The stream now plays from the taken standby's engine: the stream's own list takes its address. */
  promoted(taken: TakenStandby): void {
    this.takenPaths.delete(taken.path);
    this.moves += 1;
    taken.standby.promoted();
  }

  /**
   * The engine of its own the stream played from before it failed over, which becomes the standby
   * on its path. Its address has its path at the gateway already. A path that has a standby keeps
   * that one, and this engine goes. It opens a session on the next check. With `opening`, the
   * stream started, and a standby on another path delivered first: the engine may be the path's
   * shared engine, and the session the stream still opens there becomes the standby's.
   */
  async adopt(path: string, engine: EngineHandle, opening?: Promise<EngineSession>): Promise<void> {
    const standby = StandbyEngine.adopted(path, engine, this.engineDeps, opening);
    if (this.standbys.has(path) || this.usable?.(path) === false) {
      standby.dropped = true;
      const why = this.standbys.has(path) ? "the path has a standby already" : "the stream may not use its path";
      await this.remove(standby, why);
      return;
    }
    this.logger.info({ path, engine: engine.name }, "keeping the engine the stream left as the standby on its path");
    this.standbys.set(path, standby);
  }

  /** Whether the engine is one of the standbys', or one a standby is starting. */
  owns(engine: EngineHandle): boolean {
    return [...this.standbys.values(), ...this.leaving].some((standby) => standby.owns(engine));
  }

  /** The gateway paths of the standbys' own engines (re-sent periodically). */
  assignments(): PathAssignment[] {
    return this.gateway.list();
  }

  /** The standbys, and the paths that wait for one while standbys are wanted (see `standbyViews`). */
  view(): StandbyView[] {
    const waiting = this.wanted ? { retries: this.pathRetries, ranking: this.ranking, limit: this.limit() } : undefined;
    return standbyViews(this.standbys, this.deps.settings.hotWithinMs, waiting);
  }

  /**
   * Removes the standbys with engines of their own, for a stream that starts sharing engines, and
   * waits until they are gone. It doesn't wait for the work on standby sessions on shared engines:
   * one that opens can take minutes, and the stream's start waits for this.
   */
  async dropOwn(why: string): Promise<void> {
    for (const standby of this.standbys.values()) {
      if (!standby.shared) {
        this.drop(standby, why);
      }
    }
    await this.settle((standby) => !standby.shared);
  }

  /** Removes every standby, in the background. */
  dropAll(why: string): void {
    for (const standby of this.standbys.values()) {
      this.drop(standby, why);
    }
  }

  /** Removes every standby and stops the transcoder's readers: the stream stops. */
  async teardown(): Promise<void> {
    this.dropAll("the stream stopped");
    await this.settle();
    await this.syncReaders();
  }

  /**
   * Waits until no standby work runs in the background (for teardown and tests), or with `only`,
   * none for the standbys it accepts.
   */
  async settle(only: (standby: StandbyEngine) => boolean = () => true): Promise<void> {
    for (;;) {
      const tasks = this.running
        .entries()
        .filter(([, standby]) => only(standby))
        .map(([task]) => task)
        .toArray();
      if (tasks.length === 0) {
        return;
      }
      await Promise.allSettled(tasks);
    }
  }

  // ---- checks ---------------------------------------------------------------------------------

  /**
   * Notes which standbys are on the shared engine the stream plays from, those that went and are not
   * removed yet too: a stop of their sessions would end the stream's own (see `StandbyEngine.streamThere`).
   */
  private markStreamThere(current: string | null): void {
    for (const standby of [...this.standbys.values(), ...this.leaving]) {
      standby.streamThere = standby.shared && standby.path === current;
    }
  }

  private dropUnneeded(context: StandbyContext): void {
    // Standbys keep their paths over better ones: moving a standby starts it again from no peers.
    const kept = this.standbys
      .values()
      .filter((standby) => context.candidates.includes(standby.path))
      .toArray()
      .toSorted((a, b) => context.candidates.indexOf(a.path) - context.candidates.indexOf(b.path));
    const extra = new Set(kept.slice(this.limit()).map((standby) => standby.path));
    for (const standby of this.standbys.values()) {
      const why = this.dropReason(standby, context, extra);
      if (why !== undefined) {
        this.drop(standby, why);
      }
    }
    this.ranking = context.candidates;
  }

  private dropReason(standby: StandbyEngine, context: StandbyContext, extra: ReadonlySet<string>): string | undefined {
    if (!context.usable(standby.path)) {
      return "the stream may not use its path";
    }
    if (standby.path === context.current) {
      return "the stream plays on its path now";
    }
    if (standby.shared !== context.sharing) {
      return context.sharing ? "streams share engines now" : "streams have engines of their own now";
    }
    if (standby.shared && standby.engine !== undefined && this.deps.shared?.isCurrent(standby.engine) !== true) {
      return "its shared engine was replaced";
    }
    if (!context.up(standby.path)) {
      const now = this.deps.now();
      standby.downSince ??= now;
      return now - standby.downSince >= this.deps.settings.downGraceMs ? "its path is down" : undefined;
    }
    standby.downSince = undefined;
    return extra.has(standby.path) ? "more standbys than STANDBY_MAX_PATHS" : undefined;
  }

  /**
   * Starts the next step of a standby that isn't ready yet, or starts it again if it brings no data.
   * Nothing happens on a path that is down. Starting an engine, or starting one again, waits for a
   * start slot.
   */
  private advance(standby: StandbyEngine, context: StandbyContext): void {
    const now = this.deps.now();
    if (this.waits(standby, context, now)) {
      return;
    }
    if (standby.session === undefined && standby.engine !== undefined) {
      this.run(standby, "could not open a session", () => standby.open(context.openSession));
      return;
    }
    const quietMs = now - (standby.lastDataAt ?? standby.openedAt ?? now);
    const startsEngine = standby.engine === undefined || !standby.shared;
    if (standby.engine !== undefined && (this.isHot(standby) || quietMs < this.deps.settings.warmupMs)) {
      return;
    }
    const slot = startsEngine ? this.takeSlot() : undefined;
    if (slot === false) {
      // Other standbys start first.
      return;
    }
    if (standby.engine === undefined) {
      this.run(standby, "could not start its engine or session", () => standby.start(context.openSession), slot);
      return;
    }
    // Without data for too long, it starts again, unless that was its last try.
    // What the reader reports is the reason it brings no data, so that is what the UI says.
    const quiet = `no data for ${String(Math.round(quietMs / 1000))}s`;
    const note = standby.readerNote;
    if (this.fail(standby, note === undefined ? quiet : `${quiet}: ${note}`, note ?? quiet)) {
      slot?.();
      return;
    }
    this.run(standby, "could not start again", () => standby.startAgain(context.openSession), slot);
  }

  /**
   * Nothing to do for the standby now: it is busy or went, waits for its next try, its path is down,
   * or the transcoder reads its session itself (so its reader brings no data).
   */
  private waits(standby: StandbyEngine, context: StandbyContext, now: number): boolean {
    const url = standby.session?.playbackUrl;
    const taken = url !== undefined && context.transcoderSources.includes(url);
    return standby.busy || standby.dropped || taken || now < standby.retryAt || !context.up(standby.path);
  }

  /**
   * A new standby on the best path that has none, one per check, while a start slot is free. With
   * as many standbys as `STANDBY_MAX_PATHS` allows, only the favourite path still gets one: the
   * standby the stream needs least goes for it, once the favourite's has its start slot, so that
   * the stream is never left without one while it waits for a slot.
   */
  private startMissing(context: StandbyContext): void {
    const now = this.deps.now();
    const missing = (candidate: string): boolean =>
      !this.standbys.has(candidate) &&
      !this.takenPaths.has(candidate) &&
      candidate !== context.sparePath &&
      now >= (this.pathRetries.get(candidate)?.retryAt ?? 0);
    const full = this.standbys.size >= this.limit();
    const wanted = full ? [context.favourite].filter((path) => path !== undefined) : context.candidates;
    const path = wanted.find((candidate) => missing(candidate));
    const slot = path === undefined ? false : this.takeSlot();
    if (path === undefined || slot === false) {
      return;
    }
    if (full) {
      this.makeRoom();
    }
    const standby = new StandbyEngine(path, context.sharing, this.engineDeps);
    this.standbys.set(path, standby);
    this.logger.info({ path, shared: standby.shared }, "starting a standby");
    this.run(standby, "could not start its engine or session", () => standby.start(context.openSession), slot);
  }

  /** Drops the standby on the worst path, or first one whose path is down, for the favourite path's. */
  private makeRoom(): void {
    const worst = this.standbys
      .values()
      .toArray()
      .toSorted((a, b) => this.rank(b.path) - this.rank(a.path))[0];
    if (worst !== undefined) {
      this.drop(worst, "the favourite path gets its standby");
    }
  }

  /** A start slot (see `startSlots`): its release, undefined without a limit, false while all are taken. */
  private takeSlot(): (() => void) | undefined | false {
    const slots = this.deps.startSlots;
    if (slots === undefined) {
      return undefined;
    }
    return slots.tryTake()
      ? () => {
          slots.release();
        }
      : false;
  }

  /**
   * A path that went down, or a stream that moved, gives every path a new chance. So does making
   * another path the favourite, for that path: a favourite that was left out for a while (down, or
   * kept off while it can't start streams) is no new one when it is back.
   *
   * A path that could not start streams (`failing` or `known-only`, see `PathStartHealth`) after its standbys
   * failed gets its next round at once when it can again, once: they may have failed for that. Not
   * more, and not more rounds: one stream's content may not load there whatever the path's state
   * says, and the standbys' own failures can change it.
   */
  private forgetPathRetries(context: StandbyContext): void {
    if (context.favourite !== undefined && context.favourite !== this.lastFavourite) {
      this.lastFavourite = context.favourite;
      this.pathRetries.delete(context.favourite);
    }
    if (context.current !== this.lastCurrent) {
      this.lastCurrent = context.current;
      this.pathRetries.clear();
      return;
    }
    for (const [path, retry] of this.pathRetries) {
      if (!context.up(path)) {
        this.pathRetries.delete(path);
      } else if (lookupFails(context.startHealth?.(path) ?? "ok")) {
        retry.wasFailing = true;
      } else if (retry.wasFailing === true && retry.revived !== true) {
        retry.revived = true;
        retry.retryAt = 0;
      }
    }
  }

  private limit(): number {
    return this.deps.settings.maxPaths === 0 ? Infinity : this.deps.settings.maxPaths;
  }

  // ---- background work ------------------------------------------------------------------------

  /**
   * Runs `work` in the background. When it throws, the error is logged, and the stream's view gives
   * `couldNot` instead: an error starts with the address of a request, which says nothing to the UI.
   */
  private run(standby: StandbyEngine, couldNot: string, work: () => Promise<void>, done?: () => void): void {
    standby.busy = true;
    const task = (async () => {
      try {
        await work();
      } catch (error) {
        if (!standby.dropped) {
          this.fail(standby, describeError(error), couldNot);
        }
      } finally {
        standby.busy = false;
        done?.();
      }
      if (!standby.dropped) {
        return;
      }
      await this.remove(standby, "it went while starting");
    })();
    void this.track(task, standby);
  }

  private async track(task: Promise<void>, standby: StandbyEngine): Promise<void> {
    this.running.set(task, standby);
    try {
      await task;
    } catch (error) {
      this.logger.warn({ err: error }, "standby work failed");
    } finally {
      this.running.delete(task);
    }
  }

  /**
   * A try failed: waits before the next one, and after the last one, the standby goes (returns
   * true). `why` is logged, and `shown` (by default the same) is the reason the stream's view gives.
   */
  private fail(standby: StandbyEngine, why: string, shown = why): boolean {
    standby.failures += 1;
    standby.failure = shown;
    standby.retryAt = this.retryAfter(standby.failures);
    const last = standby.failures >= STANDBY_MAX_FAILURES;
    this.logger.warn(
      { path: standby.path, failures: standby.failures, reason: why },
      last ? "standby failed; removing it" : "standby failed; trying again",
    );
    if (!last) {
      return false;
    }
    // The path gets a new standby later, after a longer wait each time, and none after a few rounds.
    const previous = this.pathRetries.get(standby.path);
    const failures = (previous?.failures ?? 0) + STANDBY_MAX_FAILURES;
    const done = failures >= STANDBY_MAX_FAILURES * STANDBY_MAX_PATH_ROUNDS;
    this.pathRetries.set(standby.path, {
      failures,
      retryAt: done ? Infinity : this.retryAfter(failures),
      reason: shown,
      // What `forgetPathRetries` saw of the path's state, and did for it.
      wasFailing: previous?.wasFailing === true,
      revived: previous?.revived === true,
    });
    if (done) {
      this.logger.warn({ path: standby.path }, "no new standby on the path until it goes down or the stream moves");
    }
    this.drop(standby, why);
    return true;
  }

  private retryAfter(failures: number): number {
    const now = this.deps.now();
    return nextRecovery({ failures, lastActionAt: now }, this.deps.settings.policy, false).notBefore;
  }

  /**
   * Takes the standby out. Its engine (or its place on a shared engine) goes in the background, once
   * nothing runs on it: removing a container can take seconds, and the stream's checks don't wait.
   */
  private drop(standby: StandbyEngine, why: string): void {
    if (this.standbys.get(standby.path) === standby) {
      this.standbys.delete(standby.path);
    }
    if (standby.dropped) {
      return;
    }
    standby.dropped = true;
    if (standby.busy) {
      this.leaving.add(standby);
      this.logger.info({ path: standby.path, reason: why }, "removing the standby once it finished starting");
      return;
    }
    void this.track(this.remove(standby, why), standby);
  }

  /** Removes a standby that went; `owns` still knows its engine until it is gone. */
  private async remove(standby: StandbyEngine, why: string): Promise<void> {
    this.leaving.add(standby);
    try {
      await standby.dispose(why);
    } finally {
      this.leaving.delete(standby);
    }
  }

  // ---- transcoder -----------------------------------------------------------------------------

  /** Has the transcoder read every open standby session, and learns when each one last brought data. */
  private async syncReaders(): Promise<void> {
    const open = openSessions(this.standbys);
    const sessions = bySource(open);
    // With its stat URL, only data that comes while its live edge moves counts.
    const stats: StandbySource[] = open.map(({ session }) => ({ source: session.playbackUrl, stat: session.statUrl }));
    const sources = sessions.keys().toArray();
    this.readersSynced = false;
    if (sources.length === 0 && this.readerSources?.length === 0) {
      return;
    }
    let status: StandbyReaderStatus[] | undefined;
    try {
      status = await this.deps.transcoder.setStandbys(this.deps.streamId, stats);
    } catch (error) {
      this.logger.debug({ err: describeError(error) }, "could not reach the transcoder for the standbys");
      return;
    }
    this.readersSynced = status !== undefined;
    // A transcoder that reads standbys only for a stream with a pipeline reads nothing without one.
    this.readerSources = status === undefined ? [] : sources;
    learnFromReaders(sessions, status ?? []);
  }

  // ---- helpers --------------------------------------------------------------------------------

  /** Notes since when each standby is hot without a break, as of this check. */
  private noteHot(): void {
    for (const standby of this.standbys.values()) {
      standby.noteHot(this.deps.settings.hotWithinMs);
    }
  }

  private isHot(standby: StandbyEngine): boolean {
    return standby.isHot(this.deps.settings.hotWithinMs);
  }

  /**
   * The best standby for a failover. Its data must come from this check, and from `freshAfter` on:
   * when the transcoder can't be reached, or the broadcast pauses on every path, the standbys' last
   * data is as old as the stream's last video, and moving would not help.
   *
   * For a start (see `StreamFailover.startFrom`), the standby on the best path that `eligible`
   * accepts counts at once, but one on a lower path only once it is stable (see
   * `StandbyEngine.isStable`), as for a move to the favourite path: the stream stays on the path it
   * starts on, and the path that delivers first may be a weak one. The best path is the best that
   * has a standby, ready or not: one that is still starting may yet deliver.
   */
  private hot(eligible: (path: string) => boolean, freshAfter: number, forStart: boolean): StandbyEngine | undefined {
    const best = this.bestRank(eligible);
    const fits = (standby: StandbyEngine): boolean =>
      (standby.lastDataAt ?? 0) >= freshAfter &&
      eligible(standby.path) &&
      (!forStart || this.rank(standby.path) === best || standby.isStable(this.deps.settings));
    return this.readersSynced ? this.ready().find((standby) => this.isHot(standby) && fits(standby)) : undefined;
  }

  /** The rank of the best path `eligible` accepts that has a standby, ready or not. */
  private bestRank(eligible: (path: string) => boolean): number {
    return Math.min(...this.standbys.keys().map((path) => (eligible(path) ? this.rank(path) : Infinity)));
  }

  /** Standbys a failover can take, best path first; with `blocked`, also those a failover failed to. */
  private ready(blocked = false): StandbyEngine[] {
    const now = this.deps.now();
    return this.standbys
      .values()
      .filter(
        (standby) =>
          !standby.busy &&
          !standby.dropped &&
          standby.engine !== undefined &&
          standby.session !== undefined &&
          (blocked || now >= standby.blockedUntil),
      )
      .toArray()
      .toSorted((a, b) => this.rank(a.path) - this.rank(b.path));
  }

  private rank(path: string): number {
    const index = this.ranking.indexOf(path);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  }

  private take(standby: StandbyEngine | undefined): TakenStandby | undefined {
    if (standby?.engine === undefined || standby.session === undefined) {
      return undefined;
    }
    this.standbys.delete(standby.path);
    this.takenPaths.add(standby.path);
    // The stream moves to its path: a failed round there no longer says anything.
    this.pathRetries.delete(standby.path);
    return { path: standby.path, engine: standby.engine, session: standby.session, hot: this.isHot(standby), standby };
  }
}
