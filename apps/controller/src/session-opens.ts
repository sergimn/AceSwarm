import type { PathStatus, PathView, StartHealthState } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import { EngineError, SessionRefusedError } from "./acestream.ts";
import type { EngineHandle } from "./engines.ts";
import type { PathStartMetrics } from "./path-start-metrics.ts";
import { PathStartHealth, type OpenResult, type OpenVia } from "./path-start-health.ts";

/**
 * What a session is opened for: a stream's start or restart, a standby, a move to another engine,
 * or a canary engine's check of a path (see `PathCanary`).
 */
export type OpenBy = "stream" | "standby" | "move" | "canary";

/** A try to open a session of a stream's content on an engine. */
export interface SessionOpen {
  stream: string;
  /** The stream's content, as the engine is asked for it. */
  aceId: string;
  engine: Pick<EngineHandle, "containerId" | "ip">;
  by: OpenBy;
  /** How the session is asked for; by the stream's identifier when not said. */
  via?: OpenVia;
  /** A failure to load the content here, while the stream loads elsewhere, settles that the path fails (see `OpenAttempt`). */
  decisive?: boolean;
}

export interface SessionOpensDeps {
  metrics: PathStartMetrics;
  /** The path an engine has at the gateway, by the engine's address; undefined for one without a path. */
  enginePath: (ip: string) => string | undefined;
  /** The path a stream plays from right now, or null while it doesn't play. */
  playingOn: (stream: string) => string | null;
  logger: Logger;
  now?: () => number;
}

/** What an engine answers when it can't get a content's transport file, as when its lookup is blocked. */
const LOAD_FAILED = "failed to load content";

/** Engines whose loaded contents are remembered; the oldest is forgotten past this. */
const REMEMBERED_ENGINES = 256;

/**
 * How long, after a stream that could not load its content on a path by its identifier played
 * there from its kept transport file, with no open by an identifier there since, sessions there
 * open from a kept transport file first (see `SessionOpens.lookupMayFail`).
 */
export const LOOKUP_FAILED_HOLD_MS = 30 * 60_000;

/**
 * How a failed try to open a session ended, from its error (see `OpenResult`). A start that tried
 * both kinds of id only failed to load the content when the engine said so for each of them: the
 * wrong kind is refused with the same words, quickly. One that tried only the kind an engine took
 * before (see `startSessionOfAnyKind`) has the one refusal to go by.
 */
export function failedOpenResult(error: unknown): OpenResult {
  if (!(error instanceof EngineError)) {
    return "other";
  }
  const refusals = error instanceof SessionRefusedError ? error.refusals : [error.message];
  return refusals.length > 0 && refusals.every((refusal) => refusal.includes(LOAD_FAILED)) ? "load-failed" : "other";
}

/**
 * Every try to open an engine session, of any stream and for any purpose, counted per network
 * path and added up into whether sessions start on each path (see `PathStartHealth`).
 *
 * A session that opens shows that the path starts streams only when the engine loaded the content
 * for it. An engine that already loaded the content (in the same container, which a restart keeps)
 * opens another session of it without the content lookup, also on a path where the lookup is
 * blocked. Such an open still counts in the metrics, but says nothing about the path, nor that the
 * stream loads there. Neither does an open from a stream's kept transport file, which needs no
 * lookup either, and which the engine accepts for a stale file too: a stream that played from it
 * shows that such streams start on the path (`playedFromFile`, `known-only`, see `PathStartHealth`).
 */
export class SessionOpens {
  private readonly deps: SessionOpensDeps;
  private readonly now: () => number;
  private readonly health: PathStartHealth;
  /** The contents each engine container opened a session of, by container id, oldest engine first. */
  private readonly loaded = new Map<string, Set<string>>();
  /**
   * When a stream last played on each path from its kept file after it could not load its content
   * there by its identifier, until a session opens there by an identifier.
   */
  private readonly lookupFailedAt = new Map<string, number>();
  /** The paths whose counts start at zero. */
  private readonly counted = new Set<string>();

  constructor(deps: SessionOpensDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    const logger = deps.logger.child({ component: "path-start-health" });
    this.health = new PathStartHealth({
      onChange: ({ why, ...change }) => {
        logger.info(change, `whether sessions start on a network path changed: ${why}`);
      },
    });
  }

  /**
   * Runs one try to open a session and records how it ended. It only counts when the engine had
   * the same path at the gateway from start to end: an engine without a path reaches nothing, and
   * answers the same as one whose lookup is blocked.
   */
  async run<T>(open: SessionOpen, attempt: () => Promise<T>): Promise<T> {
    const startedAt = this.now();
    const path = this.deps.enginePath(open.engine.ip);
    const hadContent = this.loaded.get(open.engine.containerId)?.has(open.aceId) === true;
    let result: OpenResult = "opened";
    try {
      return await attempt();
    } catch (error) {
      result = failedOpenResult(error);
      throw error;
    } finally {
      // Keeping count must never change how the try ends.
      try {
        if (result === "opened") {
          this.remember(open);
        }
        if (path !== undefined && path === this.deps.enginePath(open.engine.ip)) {
          this.record(open, path, result, { startedAt, hadContent });
        }
      } catch (error) {
        this.deps.logger.warn({ err: error }, "could not count a try to open a session");
      }
    }
  }

  /**
   * The engine has this content already: a stream took over the session a previous run of the
   * controller left on it. Its next sessions of it open without the lookup.
   */
  tookOver(open: Pick<SessionOpen, "engine" | "aceId">): void {
    this.remember(open);
  }

  /**
   * Takes the gateway's paths as it last reported them: a path that is down has nothing held against
   * it. The counts of a path the gateway reports start at zero.
   */
  observe(paths: readonly PathStatus[]): void {
    this.health.observe(paths, this.now());
    for (const { id } of paths) {
      if (!this.counted.has(id)) {
        this.counted.add(id);
        this.deps.metrics.countFromZero(id);
      }
    }
    for (const path of this.lookupFailedAt.keys()) {
      if (paths.every(({ id, up }) => id !== path || !up)) {
        this.lookupFailedAt.delete(path);
      }
    }
  }

  /**
   * A stream played on the engine's path from a session opened from its kept transport file;
   * `afterFailedLookup` when the engine could not load its content there by its identifier just
   * before. It shows that streams with a kept file start there (see `PathStartHealth`), and in
   * the second case, that the lookup fails there and not the content.
   */
  playedFromFile(engine: Pick<EngineHandle, "ip">, afterFailedLookup: boolean): void {
    const path = this.deps.enginePath(engine.ip);
    if (path === undefined) {
      return;
    }
    const now = this.now();
    this.health.playedFromFile(path, now);
    if (afterFailedLookup) {
      this.lookupFailedAt.set(path, now);
    }
  }

  /**
   * The content lookup may fail on the engine's path, as far as the tries tell: the path is not
   * `ok`, or within `LOOKUP_FAILED_HOLD_MS` a stream played there from its kept transport file
   * after it could not load its content there by its identifier, with no session opening there by
   * an identifier since. It only decides which way a stream with a kept file opens first (see
   * `StreamRecord.openSession`).
   */
  lookupMayFail(engine: Pick<EngineHandle, "ip">): boolean {
    const path = this.deps.enginePath(engine.ip);
    if (path === undefined) {
      return false;
    }
    const failedAt = this.lookupFailedAt.get(path);
    const failedLately = failedAt !== undefined && this.now() - failedAt < LOOKUP_FAILED_HOLD_MS;
    return failedLately || this.startHealth(path) !== "ok";
  }

  /** Whether sessions start on the path, as far as the tries tell; `ok` for one nothing was tried on. */
  startHealth(path: string): StartHealthState {
    return this.health.get(path).state;
  }

  /** The gateway's paths with whether sessions start on each. */
  view(paths: readonly PathStatus[]): PathView[] {
    return paths.map((path) => {
      const { state, since, reason } = this.health.get(path.id);
      return {
        ...path,
        startHealth: state,
        startHealthSince: since === null ? null : new Date(since).toISOString(),
        startHealthReason: reason,
      };
    });
  }

  private remember({ engine, aceId }: Pick<SessionOpen, "engine" | "aceId">): void {
    const contents = this.loaded.get(engine.containerId) ?? new Set<string>();
    contents.add(aceId);
    // Newest last, so the first is the engine heard of longest ago.
    this.loaded.delete(engine.containerId);
    this.loaded.set(engine.containerId, contents);
    for (const container of this.loaded.keys()) {
      if (this.loaded.size <= REMEMBERED_ENGINES) {
        break;
      }
      this.loaded.delete(container);
    }
  }

  private record(
    open: SessionOpen,
    path: string,
    result: OpenResult,
    attempt: { startedAt: number; hadContent: boolean },
  ): void {
    const endedAt = this.now();
    const via = open.via ?? "id";
    const { startedAt } = attempt;
    this.deps.metrics.opens.inc({ path, result, by: open.by, via });
    this.deps.metrics.openSeconds.observe({ path, result, via }, (endedAt - startedAt) / 1000);
    if (result === "opened" && attempt.hadContent) {
      return;
    }
    if (result === "opened" && via === "id") {
      this.lookupFailedAt.delete(path);
      this.deps.metrics.lastOpen.set({ path }, endedAt / 1000);
    }
    const playingOn = this.deps.playingOn(open.stream);
    const decisive = open.decisive === true;
    this.health.record({ stream: open.stream, path, result, startedAt, endedAt, playingOn, decisive, via });
  }
}
