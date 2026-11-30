import { randomUUID } from "node:crypto";
import type { AceIdKind } from "@aceswarm/shared/ace-id";
import type { PathAssignment, PathView, StreamView } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import type { Counter } from "@prometheus-io/client";
import type { AcestreamClient } from "./acestream.ts";
import type { NetgwClient } from "./clients.ts";
import type { EngineHandle, EngineManager } from "./engines.ts";
import { failedOpenResult, type SessionOpens } from "./session-opens.ts";

/**
 * How a canary's check of a path ended: a session opened, the engine could not load the content,
 * nothing could be compared with (no stream plays on another path), or anything else (the engine
 * didn't start or answer, the gateway refused it), which says nothing about the path.
 */
export type CanaryResult = "opened" | "load-failed" | "not-run" | "error";

export const CANARY_RESULTS: readonly CanaryResult[] = ["opened", "load-failed", "not-run", "error"];

/** The streams that play right now, from the streams' views, with what a canary needs of each. */
export function playingStreams(views: Iterable<StreamView>): PlayingStream[] {
  return Iterator.from(views)
    .flatMap(({ id, state, path, aceId, aceIdKind }) =>
      state === "playing" && path !== null && aceIdKind !== null ? [{ stream: id, path, aceId, kind: aceIdKind }] : [],
    )
    .toArray();
}

/** A stream that plays right now: the path it plays from, its content and the kind of id the engine took. */
export interface PlayingStream {
  stream: string;
  path: string;
  aceId: string;
  kind: AceIdKind;
}

export interface PathCanaryDeps {
  engines: Pick<EngineManager, "createCanary" | "canaryName" | "remove">;
  ace: Pick<AcestreamClient, "startSession" | "stopSession">;
  gateway: Pick<NetgwClient, "assign" | "unassign">;
  opens: Pick<SessionOpens, "run">;
  /** The gateway's paths as it last reported them, with whether sessions start on each. */
  paths: () => PathView[];
  /** Whether the network policy lets engines use the path. */
  pathAllowed: (path: string) => boolean;
  /** The streams that play right now. */
  playing: () => PlayingStream[];
  /** Counts each check, by path and result. */
  runs: Counter<"path" | "result">;
  logger: Logger;
  /**
   * How long a path stays suspect before its first check. The wait before each next check doubles
   * from it: twice this after the first check, four times after the second, and so on.
   */
  delayMs: number;
  /** The longest wait between two checks of a path that still doesn't start streams. */
  maxWaitMs: number;
  now?: () => number;
}

/**
 * When a path that doesn't start streams is checked next, how long the wait after that is, and how
 * many checks in a row ended in an `error`.
 */
interface Due {
  at: number;
  waitMs: number;
  errors: number;
}

/** How many streams one check tries at most: as many as make a path `failing` (see `PathStartHealth`). */
const STREAMS_PER_CHECK = 2;

/** Checks of a path in a row that end in an `error` before it is no longer one the canary checks (see `canCheck`). */
const ERRORS_IN_A_ROW = 3;

/**
 * Checks, with an engine of its own, whether sessions start on a network path that the count of
 * tries says may not (`suspect`) or does not (`failing`) start them. It answers the two questions
 * the count can't answer quickly by itself: whether one stream's failure is the path's, and whether
 * the path works again, since once it fails nothing else may try it.
 *
 * A check starts a canary engine on the path and opens a session of a stream that plays right now
 * from another path, with the kind of id that engine took, and so needs no stream that wants the
 * path. The canary reads nothing and serves no viewer: it is removed as soon as the session opened
 * or failed. Its tries count like every other (by `canary`), and the last one is decisive: when it
 * can't load the content, the path fails at once. A check tries a second stream when the first
 * can't load its content, as the count wants two streams. A path is first checked once it has been
 * `suspect` for `delayMs`, and then after a wait that doubles each time, up to `maxWaitMs`, for as
 * long as it does not start streams.
 *
 * There is one canary at a time for the whole stack, apart from the standbys' start slots: it
 * neither waits for a standby nor holds one up. A path that is down, gone or turned off by the
 * network policy is not checked.
 */
export class PathCanary {
  private readonly deps: PathCanaryDeps;
  private readonly now: () => number;
  private readonly logger: Logger;
  /** The paths that don't start streams, by id, with when each is checked next. */
  private readonly due = new Map<string, Due>();
  /** The check in progress. */
  private running: Promise<void> | undefined;
  /** The canary engine's address and path at the gateway, while it has one. */
  private assignment: PathAssignment | undefined;
  /** Moves the first stream a check tries, so that one stream doesn't stand for every check. */
  private turn = 0;
  /** The paths whose canary engine could not be removed, and when it is tried again. */
  private readonly unremoved = new Set<string>();
  private retryRemovalAt = 0;
  /** The paths streams played from at the last read of the paths. */
  private playingPaths: ReadonlySet<string> = new Set();

  constructor(deps: PathCanaryDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger.child({ component: "path-canary" });
  }

  /** The canary engine's path at the gateway, for the list the controller sends it. */
  assignments(): PathAssignment[] {
    return this.assignment === undefined ? [] : [this.assignment];
  }

  /** Whether a check is in progress. */
  get checking(): boolean {
    return this.running !== undefined;
  }

  /**
   * Whether the path, while it doesn't start streams, gets checked: a stream played on another path
   * at the last read of the paths, to check it with, and its last checks did not all end in an
   * `error` (an engine that doesn't start, say). Only then are new sessions kept off a path that
   * can't start streams (see `StreamPaths.avoided`): nothing else would find that it works again,
   * as no stream tries it.
   */
  canCheck(path: string): boolean {
    const errors = this.due.get(path)?.errors ?? 0;
    return errors < ERRORS_IN_A_ROW && this.playingPaths.values().some((playing) => playing !== path);
  }

  /**
   * Called every time the gateway's paths are read: notes the paths that don't start streams, and
   * starts the check that is due, unless one is in progress. Resolves at once; `settled` waits.
   */
  tick(): void {
    const now = this.now();
    this.playingPaths = new Set(this.deps.playing().map((stream) => stream.path));
    const candidates = this.deps
      .paths()
      .filter((path) => path.up && path.startHealth !== "ok" && this.deps.pathAllowed(path.id));
    for (const id of this.due.keys()) {
      if (candidates.every((path) => path.id !== id)) {
        this.due.delete(id);
      }
    }
    for (const path of candidates) {
      if (!this.due.has(path.id)) {
        this.due.set(path.id, { at: now + this.deps.delayMs, waitMs: this.deps.delayMs, errors: 0 });
        this.countFromZero(path.id);
      }
    }
    if (this.running !== undefined) {
      return;
    }
    if (this.unremoved.size > 0 && now >= this.retryRemovalAt) {
      // A canary engine holds an engine's memory, and the check of a path that is ok now won't come.
      this.running = this.removeUnremoved().finally(() => {
        this.running = undefined;
      });
      return;
    }
    const next = this.due
      .entries()
      .filter(([, due]) => due.at <= now)
      .reduce<[string, Due] | undefined>(
        (first, entry) => (first === undefined || entry[1].at < first[1].at ? entry : first),
        undefined,
      );
    if (next === undefined) {
      return;
    }
    const [path] = next;
    this.running = this.check(path)
      .catch((error: unknown) => {
        this.logger.warn({ err: error, path }, "the canary check failed");
      })
      .finally(() => {
        this.running = undefined;
      });
  }

  /**
   * Starts the path's counts at zero before its first check: Prometheus sees no increase in a series
   * that first shows up with a value, and the first check of a path is often the one that matters.
   */
  private countFromZero(path: string): void {
    for (const result of CANARY_RESULTS) {
      this.deps.runs.inc({ path, result }, 0);
    }
  }

  /** Waits for the check in progress, if there is one. */
  async settled(): Promise<void> {
    await this.running;
  }

  private async check(path: string): Promise<void> {
    const elsewhere = this.deps.playing().filter((stream) => stream.path !== path);
    if (elsewhere.length === 0) {
      this.finish(path, "not-run", "no stream plays on another path to compare with");
      return;
    }
    const first = this.turn % elsewhere.length;
    this.turn += 1;
    const streams = [...elsewhere.slice(first), ...elsewhere.slice(0, first)].slice(0, STREAMS_PER_CHECK);
    let outcome: { result: CanaryResult; detail: string };
    try {
      const engine = await this.deps.engines.createCanary(path, async (handle) => {
        await this.route(handle.ip, path);
      });
      if (this.assignment?.ip !== engine.ip) {
        await this.route(engine.ip, path);
      }
      outcome = await this.tryStreams(engine, streams);
    } catch (error) {
      outcome = { result: "error", detail: error instanceof Error ? error.message : String(error) };
    } finally {
      await this.removeEngine(path);
    }
    this.finish(path, outcome.result, outcome.detail);
  }

  /** Opens a session of each stream in turn, until one opens or fails for another reason than the content. */
  private async tryStreams(
    engine: EngineHandle,
    streams: readonly PlayingStream[],
  ): Promise<{ result: CanaryResult; detail: string }> {
    let detail = "";
    for (const [index, { stream, aceId, kind }] of streams.entries()) {
      const decisive = index === streams.length - 1;
      try {
        const session = await this.deps.opens.run({ stream, aceId, engine, by: "canary", decisive }, async () =>
          this.deps.ace.startSession(engine.baseUrl, aceId, kind, randomUUID()),
        );
        await this.deps.ace.stopSession(session.commandUrl).catch(() => undefined);
        return { result: "opened", detail: `stream ${stream} opened` };
      } catch (error) {
        detail = `stream ${stream}: ${error instanceof Error ? error.message : String(error)}`;
        if (failedOpenResult(error) !== "load-failed") {
          return { result: "error", detail };
        }
      }
    }
    return { result: "load-failed", detail };
  }

  private async route(ip: string, path: string): Promise<void> {
    const previous = this.assignment;
    // Before the gateway hears of it: a sync of every engine's path meanwhile keeps it.
    this.assignment = { ip, path };
    if (previous !== undefined && previous.ip !== ip) {
      await this.deps.gateway.unassign(previous.ip).catch(() => undefined);
    }
    await this.deps.gateway.assign({ ip, path });
  }

  /**
   * Removes the canary engine and its path at the gateway; also one that never answered. An engine
   * that can't be removed now is removed again at the first read of the paths `delayMs` later.
   */
  private async removeEngine(path: string): Promise<void> {
    const assignment = this.assignment;
    this.assignment = undefined;
    if (assignment !== undefined) {
      await this.deps.gateway.unassign(assignment.ip).catch(() => undefined);
    }
    const name = this.deps.engines.canaryName(path);
    try {
      await this.deps.engines.remove({ containerId: name, name }, "checked", "it checked its path");
      this.unremoved.delete(path);
    } catch (error) {
      // Once, rather than at every try while the engines can't be reached.
      if (!this.unremoved.has(path)) {
        this.logger.warn({ err: error, engine: name }, "could not remove the canary engine; trying again");
      }
      this.unremoved.add(path);
      this.retryRemovalAt = this.now() + this.deps.delayMs;
    }
  }

  private async removeUnremoved(): Promise<void> {
    for (const path of this.unremoved) {
      await this.removeEngine(path);
    }
  }

  /** Counts the check, and sets when the path is checked next, unless it starts streams now. */
  private finish(path: string, result: CanaryResult, detail: string): void {
    this.deps.runs.inc({ path, result });
    this.logger.info({ path, result, detail }, "canary engine checked a network path");
    const due = this.due.get(path);
    if (due === undefined) {
      return;
    }
    if (result === "opened") {
      this.due.delete(path);
      return;
    }
    due.errors = result === "error" ? due.errors + 1 : 0;
    due.waitMs = Math.min(due.waitMs * 2, this.deps.maxWaitMs);
    due.at = this.now() + due.waitMs;
  }
}
