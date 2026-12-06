import type { Logger } from "@aceswarm/shared/logger";
import { lookupFails } from "./path-start-health.ts";
import type { StandbyContext } from "./standby-deps.ts";
import type { PathRetry } from "./standby-view.ts";

/** Tries a standby gets (starting its engine, opening its session, warming up) before it goes. */
export const STANDBY_MAX_FAILURES = 3;
/**
 * Standbys a path lost one after the other before it gets no new one until its status changes
 * (it goes down, or the stream moves): a path whose probes look fine can still block the stream.
 */
const STANDBY_MAX_PATH_ROUNDS = 3;

/**
 * Failed standbys on a path, when the path may get a new one, why the last one failed, whether the
 * path could not start streams since, and whether that already gave it a round (see `forget`).
 */
interface PathRound extends PathRetry {
  failures: number;
  wasFailing?: boolean;
  revived?: boolean;
}

/**
 * The paths of a stream that lost their standbys one after the other (see `StreamStandbys`), and
 * when each may get a new one: after a longer wait each round, and none after a few rounds until
 * the path's status changes.
 */
export class StandbyPathRetries {
  private readonly logger: Logger;
  private readonly rounds = new Map<string, PathRound>();
  /** The path the stream played on at the last check: a move gives every path a new chance. */
  private lastCurrent: string | null | undefined;
  /** The favourite path of the last check: a new one gets a new chance. */
  private lastFavourite: string | undefined;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  /** By path, the paths that wait for a new standby (or were given up). */
  get all(): ReadonlyMap<string, PathRetry> {
    return this.rounds;
  }

  /** When the path may get a new standby. */
  retryAt(path: string): number {
    return this.rounds.get(path)?.retryAt ?? 0;
  }

  /** The path gets a new standby without waiting: its standby is hot, or the stream moves there. */
  delete(path: string): void {
    this.rounds.delete(path);
  }

  /**
   * The path's standby failed its last try: the path gets a new standby later, after a longer wait
   * each time (`retryAfter`, by failures), and none after a few rounds. `reason` is what the
   * stream's view gives for it.
   */
  lost(path: string, reason: string, retryAfter: (failures: number) => number): void {
    const previous = this.rounds.get(path);
    const failures = (previous?.failures ?? 0) + STANDBY_MAX_FAILURES;
    const done = failures >= STANDBY_MAX_FAILURES * STANDBY_MAX_PATH_ROUNDS;
    this.rounds.set(path, {
      failures,
      retryAt: done ? Infinity : retryAfter(failures),
      reason,
      // What `forget` saw of the path's state, and did for it.
      wasFailing: previous?.wasFailing === true,
      revived: previous?.revived === true,
    });
    if (done) {
      this.logger.warn({ path }, "no new standby on the path until it goes down or the stream moves");
    }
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
  forget(context: Pick<StandbyContext, "favourite" | "current" | "up" | "startHealth">): void {
    if (context.favourite !== undefined && context.favourite !== this.lastFavourite) {
      this.lastFavourite = context.favourite;
      this.rounds.delete(context.favourite);
    }
    if (context.current !== this.lastCurrent) {
      this.lastCurrent = context.current;
      this.rounds.clear();
      return;
    }
    for (const [path, retry] of this.rounds) {
      if (!context.up(path)) {
        this.rounds.delete(path);
      } else if (lookupFails(context.startHealth?.(path) ?? "ok")) {
        retry.wasFailing = true;
      } else if (retry.wasFailing === true && retry.revived !== true) {
        retry.revived = true;
        retry.retryAt = 0;
      }
    }
  }
}
