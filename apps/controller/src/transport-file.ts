import type { Logger } from "@aceswarm/shared/logger";
import type { AcestreamClient } from "./acestream.ts";
import type { EngineHandle } from "./engines.ts";
import { BASE64, TRANSPORT_FILE_MAX_LENGTH, type KeptTransportFile, type StreamStore } from "./stream-store.ts";

/** Engines already asked for a content's file are remembered; the oldest is forgotten past this. */
const REMEMBERED_ASKS = 32;
/** An engine that did not give the file is asked again after this, while the stream still has none. */
export const TRANSPORT_FILE_RETRY_MS = 10 * 60_000;

export interface TransportFileKeeperDeps {
  ace: Pick<AcestreamClient, "transportFile">;
  store: Pick<StreamStore, "update">;
  logger: Logger;
  /** Told of each file kept, which the stream then has. */
  kept: (file: KeptTransportFile) => void;
  now?: () => number;
}

/**
 * Keeps a stream's transport file (see `KeptTransportFile`). Whenever an engine the stream plays
 * from reports a content the stream has no file for, that engine is asked for the file in the
 * background: the stream never waits for it. An engine that did not give it is asked again only
 * after `TRANSPORT_FILE_RETRY_MS`. A file that changed (the broadcast started over
 * under another infohash) replaces the one kept. An engine that can't give it (one that opened the
 * content from a file it was handed, say) leaves the kept one alone.
 */
export class TransportFileKeeper {
  private readonly streamId: string;
  private readonly deps: TransportFileKeeperDeps;
  private readonly now: () => number;
  /** When each engine was last asked, by "<engine container> <infohash>", oldest first. */
  private readonly asked = new Map<string, number>();
  private pending: Promise<void> = Promise.resolve();

  constructor(streamId: string, deps: TransportFileKeeperDeps) {
    this.streamId = streamId;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /**
   * The stream plays from `engine`, which says the session plays `infohash`. `kept` is the file
   * the stream has now.
   */
  saw(
    engine: Pick<EngineHandle, "containerId" | "baseUrl">,
    infohash: string | undefined,
    kept: KeptTransportFile | null,
  ): void {
    if (infohash === undefined || kept?.infohash === infohash) {
      return;
    }
    const ask = `${engine.containerId} ${infohash}`;
    const now = this.now();
    const askedAt = this.asked.get(ask);
    if (askedAt !== undefined && now - askedAt < TRANSPORT_FILE_RETRY_MS) {
      return;
    }
    this.asked.delete(ask);
    this.asked.set(ask, now);
    for (const old of this.asked.keys()) {
      if (this.asked.size <= REMEMBERED_ASKS) {
        break;
      }
      this.asked.delete(old);
    }
    this.pending = this.pending.then(async () => this.keep(engine.baseUrl, infohash));
  }

  /** Resolves once every ask so far has ended. */
  async settled(): Promise<void> {
    await this.pending;
  }

  private async keep(baseUrl: string, infohash: string): Promise<void> {
    const logger = this.deps.logger;
    try {
      const data = await this.deps.ace.transportFile(baseUrl, infohash);
      if (data.length > TRANSPORT_FILE_MAX_LENGTH || !BASE64.test(data)) {
        logger.warn(
          { infohash, length: data.length },
          "the engine gave a transport file that is not base64, or too long",
        );
        return;
      }
      const file: KeptTransportFile = { infohash, data, keptAt: new Date(this.now()).toISOString() };
      if ((await this.deps.store.update(this.streamId, { transportFile: file })) === undefined) {
        return;
      }
      this.deps.kept(file);
      logger.info({ infohash, bytes: Buffer.from(data, "base64").length }, "kept the stream's transport file");
    } catch (error) {
      logger.info({ err: error, infohash }, "could not keep the stream's transport file");
    }
  }
}
