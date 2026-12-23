import type { Logger } from "@aceswarm/shared/logger";
import type { AcestreamClient } from "./acestream.ts";
import type { EngineHandle } from "./engines.ts";
import {
  BASE64,
  TRANSPORT_FILE_MAX_LENGTH,
  type KeptTransportFile,
  type StreamConfig,
  type StreamStore,
} from "./stream-store.ts";

/** Engines already asked for the file are remembered; the oldest is forgotten past this. */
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
 * Whether `data` is a transport file as an engine gives one (see `KeptTransportFile`): base64, and
 * no longer than what is kept.
 */
export function isTransportFile(data: string): boolean {
  return data.length <= TRANSPORT_FILE_MAX_LENGTH && BASE64.test(data);
}

/**
 * Keeps the transport file (see `KeptTransportFile`) of a stream that came without one: one that
 * was added by its infohash, which needed no lookup of it (see `InfohashLookup`). While the stream
 * has none, the engine it plays from is asked for it in the background: the stream never waits for
 * it. An engine that did not give it (one that opened the content from a file it was handed can't)
 * is asked again only after `TRANSPORT_FILE_RETRY_MS`.
 */
export class TransportFileKeeper {
  private readonly stream: Pick<StreamConfig, "id" | "infohash">;
  private readonly deps: TransportFileKeeperDeps;
  private readonly now: () => number;
  /** When each engine was last asked, by its container, oldest first. */
  private readonly asked = new Map<string, number>();
  private pending: Promise<void> = Promise.resolve();

  constructor(stream: Pick<StreamConfig, "id" | "infohash">, deps: TransportFileKeeperDeps) {
    this.stream = stream;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** The stream has a session on `engine`. `kept` is the file the stream has now. */
  saw(engine: Pick<EngineHandle, "containerId" | "baseUrl">, kept: KeptTransportFile | null): void {
    if (kept !== null) {
      return;
    }
    const now = this.now();
    const askedAt = this.asked.get(engine.containerId);
    if (askedAt !== undefined && now - askedAt < TRANSPORT_FILE_RETRY_MS) {
      return;
    }
    this.asked.delete(engine.containerId);
    this.asked.set(engine.containerId, now);
    for (const old of this.asked.keys()) {
      if (this.asked.size <= REMEMBERED_ASKS) {
        break;
      }
      this.asked.delete(old);
    }
    this.pending = this.pending.then(async () => this.keep(engine.baseUrl));
  }

  /** Resolves once every ask so far has ended. */
  async settled(): Promise<void> {
    await this.pending;
  }

  private async keep(baseUrl: string): Promise<void> {
    const logger = this.deps.logger;
    try {
      const data = await this.deps.ace.transportFile(baseUrl, this.stream.infohash);
      if (!isTransportFile(data)) {
        logger.warn({ length: data.length }, "the engine gave a transport file that is not base64, or too long");
        return;
      }
      const file: KeptTransportFile = { data, keptAt: new Date(this.now()).toISOString() };
      if ((await this.deps.store.update(this.stream.id, { transportFile: file })) === undefined) {
        return;
      }
      this.deps.kept(file);
      logger.info({ bytes: Buffer.from(data, "base64").length }, "kept the stream's transport file");
    } catch (error) {
      logger.info({ err: error }, "could not keep the stream's transport file");
    }
  }
}
