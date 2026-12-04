import { randomUUID } from "node:crypto";
import type { PipelineStatus, StartHealthState } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import { EngineError, type AcestreamClient, type EngineSession, type EngineStats } from "./acestream.ts";
import type { TranscoderClient } from "./clients.ts";
import type { EnginePaths } from "./engine-paths.ts";
import type { EngineHandle } from "./engines.ts";
import type { ControllerMetrics } from "./metrics.ts";
import { startSessionOfAnyKind } from "./playback.ts";
import { SavedPlayback, type RunningPlayback } from "./saved-playback.ts";
import { SessionBytes } from "./session-bytes.ts";
import { failedOpenResult, type OpenBy, type SessionOpens } from "./session-opens.ts";
import { isUnnamed, type KeptTransportFile, type StreamConfig, type StreamStore } from "./stream-store.ts";
import { StreamTitle } from "./stream-title.ts";
import { newestFrame } from "./stream-view.ts";
import { TransportFileKeeper } from "./transport-file.ts";

/**
 * How often a playing stream's last frame time is saved. The UI shows it by the minute, so a
 * controller that died without saving it is at most a minute off.
 */
const FRAME_SAVE_EVERY_MS = 60_000;

export interface StreamRecordDeps {
  ace: AcestreamClient;
  store: StreamStore;
  transcoder: TranscoderClient;
  logger: Logger;
  /** The gateway paths of the stream's own engines. */
  gateway: EnginePaths;
  /** Records every try to open a session, per network path. */
  opens?: SessionOpens | undefined;
  /** Where the stream data of the stream's sessions is counted (see `SessionBytes`); nowhere without it. */
  metrics?: Pick<ControllerMetrics, "sessionBytes"> | undefined;
  /** Told the path when the stream's own session failed there, and whether its content did not load (see `openSession`). */
  failedToOpen?: ((path: string, loadFailed: boolean) => void) | undefined;
}

/** A start of the stream from its kept transport file, on `engine`. */
interface FileStart {
  playbackUrl: string;
  engine: EngineHandle;
  infohash: string;
  /** The engine could not load the content by the stream's identifier just before. */
  afterFailedLookup: boolean;
}

/**
 * A stream's config as its supervisor knows it. What the supervisor learns about the stream (the
 * path it plays on, the kind of identifier the engine accepted, the session it plays from, when
 * it last had video) is saved in the stream store.
 */
export class StreamRecord {
  config: StreamConfig;
  /** The session the stream plays from, which a restarted controller takes over. */
  readonly playback: SavedPlayback;
  /** Keeps the stream's transport file, from the engines it plays from. */
  readonly transportFile: TransportFileKeeper;
  /** Counts the stream data of the sessions the stream plays from. */
  readonly bytes: SessionBytes;
  /** Names the stream after its broadcast while it has no name, from the engines it plays from. */
  readonly title: StreamTitle;
  private readonly deps: StreamRecordDeps;
  /** The last frame time the store has, and when it was last saved there. */
  private savedFrameAt: string | null;
  private frameSavedAt: number | undefined;
  /** The stream's last start from its kept transport file, until video comes from it (see `openSession`). */
  private fileStart: FileStart | undefined;
  /** The infohash of a kept file a start from which brought no video, until the stream plays again. */
  private doubtedFile: string | undefined;
  /**
   * How often the stream moved to another session (see `movedTo`): a start that opens from the
   * file after the stream moved meanwhile is no start of the stream's (a standby delivered first,
   * and the session it opens is that path's standby's).
   */
  private moves = 0;

  constructor(config: StreamConfig, deps: StreamRecordDeps) {
    this.config = config;
    this.deps = deps;
    this.savedFrameAt = config.lastFrameAt;
    this.playback = new SavedPlayback(config.id, deps, deps.logger);
    this.bytes = new SessionBytes(config.id, deps.metrics?.sessionBytes);
    this.transportFile = new TransportFileKeeper(config.id, {
      ace: deps.ace,
      store: deps.store,
      logger: deps.logger,
      kept: (transportFile) => {
        this.config = { ...this.config, transportFile };
      },
    });
    this.title = new StreamTitle(config.id, {
      ace: deps.ace,
      store: deps.store,
      logger: deps.logger,
      named: ({ name }) => {
        this.config = { ...this.config, name };
      },
    });
  }

  /**
   * Takes the config the user changed (its name, say), keeping the newer last frame time and the
   * kind of identifier the engine accepted. Only this record saves that kind, and the change may
   * have read the store just before it did: an older kind back with a newer last frame time would
   * leave the stream asking for a kind no engine took (see `openById`).
   */
  update(config: StreamConfig): void {
    this.config = {
      ...config,
      aceIdKind: this.config.aceIdKind,
      lastFrameAt: newestFrame(config.lastFrameAt, this.config.lastFrameAt),
    };
  }

  /**
   * Notes the video a pipeline of the stream published, and saves the time of the last frame now
   * and then (see `FRAME_SAVE_EVERY_MS`). Every pipeline starts without any video, so the stream's
   * last frame time is the newest one any of its pipelines reported. `source` is the engine the
   * stream plays from with its session's stats, from which the stream keeps its transport file.
   */
  async sawVideo(
    pipeline: PipelineStatus | undefined,
    now: number,
    source?: { engine: EngineHandle; stats: EngineStats | undefined },
  ): Promise<void> {
    if (source !== undefined) {
      this.transportFile.saw(source.engine, source.stats?.infohash, this.keptFile());
      this.takeStoredTitle();
      this.title.saw(source.engine, source.stats?.infohash);
      const fileStart = this.fileStart;
      if (fileStart !== undefined && pipeline?.source === fileStart.playbackUrl && pipeline.lastFrameAt !== null) {
        this.fileStart = undefined;
        this.doubtedFile = undefined;
        this.deps.opens?.playedFromFile(fileStart.engine, fileStart.afterFailedLookup);
      }
    }
    this.note(pipeline);
    if (this.frameSavedAt === undefined || now - this.frameSavedAt >= FRAME_SAVE_EVERY_MS) {
      await this.saveLastFrame(now);
    }
  }

  /**
   * The stream stops, or the controller does: saves the time of its last frame, so that a stopped
   * stream still says how long ago it had video, also after a restart. A stream that goes for good
   * (`final`: disabled or removed) first asks for the video its pipeline published since the last
   * check, which can be minutes ago when a long step held the checks up. A stopping controller
   * doesn't wait for another service: its stream plays on, and the next run follows it.
   */
  async saveLastVideo(final: boolean): Promise<void> {
    if (final) {
      this.note(await this.deps.transcoder.status(this.config.id).catch(() => undefined));
    }
    await this.saveLastFrame();
  }

  private note(pipeline: PipelineStatus | undefined): void {
    const lastFrameAt = newestFrame(this.config.lastFrameAt, pipeline?.lastFrameAt ?? null);
    if (lastFrameAt !== this.config.lastFrameAt) {
      this.config = { ...this.config, lastFrameAt };
    }
  }

  private async saveLastFrame(savedAt?: number): Promise<void> {
    const { id, lastFrameAt } = this.config;
    if (lastFrameAt === this.savedFrameAt) {
      return;
    }
    this.frameSavedAt = savedAt;
    try {
      await this.deps.store.update(id, { lastFrameAt });
      this.savedFrameAt = lastFrameAt;
    } catch (error) {
      this.deps.logger.warn({ err: error }, "could not save the stream's last frame time");
    }
  }

  /**
   * The stream's kept transport file (see `TransportFileKeeper`), as the store has it: a keeper of an
   * earlier run of the stream may have kept it after this run began.
   */
  keptFile(): KeptTransportFile | null {
    const kept = this.deps.store.get(this.config.id)?.transportFile ?? null;
    if (kept?.keptAt !== this.config.transportFile?.keptAt) {
      this.config = { ...this.config, transportFile: kept };
    }
    return kept;
  }

  /**
   * Takes the name the store has while this record still has the stream's first name: an ask of an
   * earlier run of the stream (disabled and enabled again meanwhile) may have named it after this
   * run began, and this run's own asks stop once the store has a name (see `StreamTitle`).
   */
  private takeStoredTitle(): void {
    const stored = this.deps.store.get(this.config.id);
    if (stored !== undefined && isUnnamed(this.config) && !isUnnamed(stored)) {
      this.config = { ...this.config, name: stored.name };
    }
  }

  /**
   * The stream's next session can open from its kept transport file, so a path whose lookup fails
   * starts it too (see `openSession`): not while a start from it has brought no video yet, nor
   * once one brought none, until the stream plays again or keeps another file.
   */
  readonly opensFromFile = (): boolean => {
    const file = this.keptFile();
    return file !== null && this.fileStart === undefined && file.infohash !== this.doubtedFile;
  };

  /** Whether sessions start on a path, for any stream (see `SessionOpens.startHealth`). */
  readonly startHealth = (path: string): StartHealthState => this.deps.opens?.startHealth(path) ?? "ok";

  /**
   * Starts an engine session. `by` says what the session is for, which the count of tries per
   * network path keeps apart.
   *
   * A session opens by the stream's identifier, which the engine looks up. A stream with a kept
   * transport file opens from it, which needs no lookup, when the engine could not load the
   * content that way, and first where the lookup may fail (see `SessionOpens.lookupMayFail`), by
   * its identifier then only when the engine refuses the file. A file can stop working, as when
   * the broadcast started over under another infohash: so after a start from it that never brought
   * video, the stream's next start goes by its identifier alone, and the file is replaced once the
   * stream plays a new infohash. Meanwhile the stream doesn't count on the file to choose its path.
   *
   * When the stream's own session fails, `failedToOpen` is told the path the engine had as the open
   * began (a standby that started the stream meanwhile took the engine over), and whether the engine
   * could not load the content.
   */
  async openSession(engine: EngineHandle, by: OpenBy): Promise<EngineSession> {
    const path = engine.sharedPath ?? this.deps.gateway.pathOf(engine.ip);
    try {
      return await this.open(engine, by);
    } catch (error) {
      if (by === "stream" && path !== undefined) {
        this.deps.failedToOpen?.(path, failedOpenResult(error) === "load-failed");
      }
      throw error;
    }
  }

  private async open(engine: EngineHandle, by: OpenBy): Promise<EngineSession> {
    const file = this.keptFile();
    const moves = this.moves;
    const unplayed = by === "stream" ? this.fileStart : undefined;
    if (unplayed !== undefined) {
      this.fileStart = undefined;
      this.doubtedFile = unplayed.infohash;
    }
    if (file === null || unplayed !== undefined) {
      return this.openById(engine, by);
    }
    if (this.deps.opens?.lookupMayFail(engine) === true) {
      return (await this.openFromFile(engine, { by, moves }, file, false)) ?? (await this.openById(engine, by));
    }
    try {
      return await this.openById(engine, by);
    } catch (error) {
      const loadFailed = failedOpenResult(error) === "load-failed";
      const session = loadFailed ? await this.openFromFile(engine, { by, moves }, file, true) : undefined;
      if (session === undefined) {
        throw error;
      }
      return session;
    }
  }

  /**
   * A session from the kept transport file; undefined when the engine refused it.
   * `afterFailedLookup` when the engine could not load the content by the stream's identifier.
   * `moves`: how often the stream had moved when the open began (see `moves`).
   */
  private async openFromFile(
    engine: EngineHandle,
    { by, moves }: { by: OpenBy; moves: number },
    file: KeptTransportFile,
    afterFailedLookup: boolean,
  ): Promise<EngineSession | undefined> {
    const { id: stream, aceId } = this.config;
    const open = async (): Promise<EngineSession> =>
      this.deps.ace.startSessionFromFile(engine.baseUrl, file.data, randomUUID());
    try {
      const session = await (this.deps.opens?.run({ stream, aceId, engine, by, via: "kept-file" }, open) ?? open());
      if (by === "stream" && moves === this.moves) {
        this.fileStart = { playbackUrl: session.playbackUrl, engine, infohash: file.infohash, afterFailedLookup };
      }
      return session;
    } catch (error) {
      if (!(error instanceof EngineError)) {
        throw error;
      }
      this.deps.logger.info(
        { err: error, infohash: file.infohash },
        "the engine did not open the stream's kept transport file",
      );
      return undefined;
    }
  }

  /**
   * A session by the stream's identifier; remembers which kind of identifier the engine accepted.
   * A stream that had video was started by an identifier of the kind saved, so an engine took it:
   * it is not asked for the other kind when it can't load the content. One that never played has
   * a kind only what was pasted says, if any, which an engine may refuse as the wrong one.
   */
  private async openById(engine: EngineHandle, by: OpenBy): Promise<EngineSession> {
    const { id, aceId, aceIdKind, lastFrameAt } = this.config;
    const open = async (): ReturnType<typeof startSessionOfAnyKind> =>
      startSessionOfAnyKind(this.deps.ace, engine.baseUrl, aceId, aceIdKind, lastFrameAt !== null);
    const { session, kind } = await (this.deps.opens?.run({ stream: id, aceId, engine, by }, open) ?? open());
    if (by === "stream") {
      // It plays whatever the engine found: the infohash its kept file is replaced with, if another.
      this.doubtedFile = undefined;
    }
    if (this.config.aceIdKind !== kind) {
      this.deps.logger.info({ kind }, "engine accepted the stream identifier");
      this.config = { ...this.config, aceIdKind: kind };
      await this.deps.store.update(this.config.id, { aceIdKind: kind });
    }
    return session;
  }

  /**
   * The stream plays from `session` now, which a move or a failover opened: a start from the kept
   * file before it no longer plays, and says nothing more about the file (see `openSession`).
   * `opened` when the move opened the session itself, rather than took a standby's or the spare's:
   * its stream data then counts from its start (see `SessionBytes`).
   */
  async movedTo(session: EngineSession, opened = false): Promise<void> {
    this.bytes.playing(session, opened);
    this.moves += 1;
    this.fileStart = undefined;
    this.doubtedFile = undefined;
    await this.playback.save(session);
  }

  /**
   * The playback a previous run of the controller left on the engine, if it can be taken over (see
   * `SavedPlayback.takeOver`). The engine then has the stream's content already.
   */
  async takeOver(engine: EngineHandle, now: number): Promise<RunningPlayback | undefined> {
    const running = await this.playback.takeOver(engine, now);
    if (running !== undefined) {
      this.deps.opens?.tookOver({ engine, aceId: this.config.aceId });
    }
    return running;
  }

  /** Routes an engine of the stream's own through `path` at the gateway, and saves it as the stream's path. */
  async applyPath(engine: EngineHandle, path: string | null): Promise<void> {
    if (path === null) {
      return;
    }
    try {
      await this.deps.gateway.assign(engine.ip, path);
      await this.persistPath(path);
    } catch (error) {
      this.deps.logger.warn({ err: error, path }, "could not assign network path");
    }
  }

  async persistPath(path: string): Promise<void> {
    if (this.config.path === path) {
      return;
    }
    this.config = { ...this.config, path };
    await this.deps.store.update(this.config.id, { path });
  }
}
