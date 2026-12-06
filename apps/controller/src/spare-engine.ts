import type { Logger } from "@aceswarm/shared/logger";
import type { AcestreamClient, EngineSession } from "./acestream.ts";
import type { EnginePaths } from "./engine-paths.ts";
import { EngineGoneError, type EngineHandle, type EngineManager } from "./engines.ts";
import type { EngineMove } from "./stream-engines.ts";
import type { MoveSlots } from "./stream-paths.ts";

/** Moves to the same spare that may fail before it goes (see `StreamEngines.move`). */
const SPARE_MAX_FAILURES = 3;

/**
 * A new engine of the stream's own that a move to `path` started, which answered but didn't
 * deliver video in time. The next move to that path tries it again instead of starting a new
 * engine, which would start from no peers. The session the move opened stays open meanwhile, so
 * the engine keeps its peers.
 */
export interface Spare {
  engine: EngineHandle;
  path: string;
  session: EngineSession | undefined;
  /** The failed move's commit, for when its video arrives late (see `StreamEngines.finishLateMove`). */
  commit: EngineMove["commit"];
  /** Moves to it that failed. */
  failures: number;
  /** When the last one failed. */
  failedAt: number;
}

/** What a stream's spare needs: its stream's engines' (see `StreamEngines`). */
export interface SpareEngineDeps {
  engines: EngineManager;
  ace: AcestreamClient;
  /** The gateway paths of the stream's own engines, the spare's among them. */
  gateway: EnginePaths;
  /** A spare waits through two of the recovery ladder's longest delays (see `expire`). */
  settings: { recoveryMaxDelayMs: number };
  /**
   * Limits how many spares there are at once (shared by every stream): each is an engine more. A
   * failed move without a free slot removes its engine. No limit without it.
   */
  spareSlots?: MoveSlots | undefined;
  logger: Logger;
  now: () => number;
}

/**
 * The engine a stream kept from a failed move to try again on it (see `Spare` and
 * `StreamEngines.move`), if there is one.
 */
export class SpareEngine {
  private readonly deps: SpareEngineDeps;
  private spare: Spare | undefined;

  constructor(deps: SpareEngineDeps) {
    this.deps = deps;
  }

  /** The spare, if there is one. */
  get current(): Spare | undefined {
    return this.spare;
  }

  /** The engine kept, if there is one, with the path it is on. */
  get kept(): { engine: string; path: string } | undefined {
    return this.spare === undefined ? undefined : { engine: this.spare.engine.name, path: this.spare.path };
  }

  /** Whether `engine` is the spare's. */
  is(engine: EngineHandle): boolean {
    return this.spare?.engine.containerId === engine.containerId;
  }

  /** Removes the spare once no move tried it again for the spare timeout. */
  async expire(): Promise<void> {
    // A path move during recovery comes back after an engine restart step in between.
    if (
      this.spare !== undefined &&
      this.deps.now() - this.spare.failedAt >= 2 * this.deps.settings.recoveryMaxDelayMs
    ) {
      await this.drop("no move tried it again in time");
    }
  }

  /**
   * A move to `engine`, a new engine of the stream's own that `answered`, failed: it stays as the
   * spare, with the `session` the move opened, until too many moves to it failed. Returns false
   * when it doesn't: it is the spare no longer, and the move lets go of it.
   */
  keep(
    engine: EngineHandle,
    answered: boolean,
    session: EngineSession | undefined,
    move: Pick<EngineMove, "target" | "commit">,
  ): boolean {
    const spare = this.is(engine) ? this.spare : undefined;
    const failures = (spare?.failures ?? 0) + 1;
    // A new spare needs a slot; the spare being tried again has one.
    if (
      answered &&
      failures < SPARE_MAX_FAILURES &&
      (spare !== undefined || this.deps.spareSlots?.tryTake() !== false)
    ) {
      this.spare = { engine, path: move.target, session, commit: move.commit, failures, failedAt: this.deps.now() };
      this.deps.logger.info({ engine: engine.name, failures }, "keeping the new engine to try again on it");
      return true;
    }
    if (spare !== undefined) {
      this.clear();
    }
    if (answered) {
      this.deps.logger.info({ engine: engine.name, failures }, "removing the new engine after its move failed");
    }
    return false;
  }

  /**
   * The spare's session, for a move to the spare, while the engine still knows it. One opened on an
   * address the engine no longer has is gone with that address.
   */
  async session(engine: EngineHandle): Promise<EngineSession | undefined> {
    const spare = this.spare;
    if (spare?.engine.containerId !== engine.containerId || spare.session === undefined) {
      return undefined;
    }
    const session = spare.session;
    spare.session = undefined;
    if (new URL(session.statUrl).hostname !== new URL(engine.baseUrl).hostname) {
      return undefined;
    }
    try {
      await this.deps.ace.stats(session.statUrl);
      return session;
    } catch {
      await this.deps.ace.stopSession(session.commandUrl).catch(() => undefined);
      return undefined;
    }
  }

  /**
   * The spare, for a move to `path`, once it answers. A spare on another path goes, and so does
   * one that is gone or doesn't answer; other errors (the Docker API failing for a moment) leave it
   * for the next try.
   */
  async take(path: string, starting: { engine: EngineHandle | undefined }): Promise<EngineHandle | undefined> {
    const spare = this.spare;
    if (spare === undefined) {
      return undefined;
    }
    if (spare.path !== path) {
      await this.drop(`the stream moves to ${path} instead`);
      return undefined;
    }
    try {
      const engine = await this.deps.engines.revive(spare.engine, async (handle) => {
        if (handle.ip !== spare.engine.ip) {
          // It restarted on a new address: its old one may go to another engine.
          await this.deps.gateway.drop(spare.engine.ip);
          spare.engine = handle;
        }
        starting.engine = handle;
        await this.deps.gateway.assign(handle.ip, path);
      });
      spare.engine = engine;
      this.deps.logger.info({ engine: engine.name, failures: spare.failures }, "trying the kept engine again");
      return engine;
    } catch (error) {
      starting.engine = undefined;
      if (!(error instanceof EngineGoneError)) {
        // A failed try too, so a container that keeps failing to start goes in time.
        spare.failures += 1;
        spare.failedAt = this.deps.now();
        if (spare.failures >= SPARE_MAX_FAILURES) {
          await this.drop(`taking it over failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        throw error;
      }
      await this.drop(`it stopped answering: ${error.message}`);
      return undefined;
    }
  }

  /** Forgets the spare, freeing its slot, and returns it; its engine is left alone. */
  clear(): Spare | undefined {
    const spare = this.spare;
    if (spare !== undefined) {
      this.spare = undefined;
      this.deps.spareSlots?.release();
    }
    return spare;
  }

  /** Removes the spare, if there is one. */
  async drop(why: string): Promise<void> {
    const spare = this.clear();
    if (spare === undefined) {
      return;
    }
    this.deps.logger.info({ engine: spare.engine.name, reason: why }, "removing the kept engine");
    await this.deps.gateway.drop(spare.engine.ip);
    await this.deps.engines.remove(spare.engine, "move-failed", why).catch((error: unknown) => {
      this.deps.logger.warn({ err: error, engine: spare.engine.name }, "could not remove the kept engine");
    });
  }
}
