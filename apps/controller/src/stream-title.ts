import type { Logger } from "@aceswarm/shared/logger";
import type { AcestreamClient } from "./acestream.ts";
import type { EngineHandle } from "./engines.ts";
import { isUnnamed, STREAM_NAME_MAX_LENGTH, type StreamConfig, type StreamStore } from "./stream-store.ts";

/** Engines already asked for the title are remembered; the oldest is forgotten past this. */
const REMEMBERED_ASKS = 32;
/** An engine that gave no title is asked again after this, while the stream still has no name. */
export const TITLE_RETRY_MS = 10 * 60_000;
/**
 * Characters that show nothing or turn the direction of the text around: soft hyphens, zero-width
 * spaces and marks, word joiners and invisible operators, byte order marks, the direction controls
 * and the Hangul fillers. A title of only those would make an empty-looking name, and one that
 * turns the text around would turn the name around in the grid and in Grafana. The joiners that
 * make one emoji or one written word of several characters (see `JOINERS`) stay.
 */
const INVISIBLE =
  /[\u{AD}\u{61C}\u{115F}\u{1160}\u{180E}\u{200B}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{3164}\u{FEFF}\u{FFA0}]/gu;
/** The zero-width non-joiner and joiner, which show nothing on their own. */
const JOINERS = /[\u{200C}\u{200D}]/gu;

/**
 * A broadcast's title as a stream name: invisible characters are left out (see `INVISIBLE`),
 * control characters and line breaks become spaces, runs of spaces one, and it is cut to the
 * longest name the API takes, between two characters. Undefined when nothing is left.
 */
export function nameFromTitle(title: unknown): string | undefined {
  if (typeof title !== "string") {
    return undefined;
  }
  const cleaned = title
    .replaceAll(INVISIBLE, "")
    .replaceAll(/[\p{Cc}\s]+/gu, " ")
    .trim();
  // The limit counts UTF-16 code units, as the API's does, and the cut falls between two code
  // points, so a character outside the Basic Multilingual Plane is never cut in two.
  let name = "";
  for (const character of cleaned) {
    if (name.length + character.length > STREAM_NAME_MAX_LENGTH) {
      break;
    }
    name += character;
  }
  name = name.trimEnd();
  return name.replaceAll(JOINERS, "").trim().length > 0 ? name : undefined;
}

export interface StreamTitleDeps {
  ace: Pick<AcestreamClient, "contentName">;
  store: Pick<StreamStore, "get" | "nameIfUnnamed">;
  logger: Logger;
  /** Told when the stream was named after its broadcast. */
  named: (stream: StreamConfig) => void;
  now?: () => number;
}

/**
 * Names a stream that was added without a name after its broadcast's own title, which the engine
 * it plays from knows once the session opened (`get_media_files`). A stream whose infohash was
 * looked up got the title with it (see `InfohashLookup`); this is for one added by its infohash.
 * Only a stream that still has the name it got for having none (see `isUnnamed`) is named: a name
 * someone gave it is never replaced, and once named it keeps that name, whatever the broadcast is
 * called later. The stream never waits for it; an engine that gave no title is asked again only
 * after `TITLE_RETRY_MS`. None is asked any more once the title turned out to be the first name
 * itself.
 */
export class StreamTitle {
  private readonly stream: Pick<StreamConfig, "id" | "infohash">;
  private readonly deps: StreamTitleDeps;
  private readonly now: () => number;
  /** When each engine was last asked, by its container, oldest first. */
  private readonly asked = new Map<string, number>();
  private pending: Promise<void> = Promise.resolve();
  /** The broadcast's title is the stream's first name: asking again would give it again. */
  private done = false;

  constructor(stream: Pick<StreamConfig, "id" | "infohash">, deps: StreamTitleDeps) {
    this.stream = stream;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** The stream has a session on `engine`. */
  saw(engine: Pick<EngineHandle, "containerId" | "baseUrl">): void {
    const stream = this.deps.store.get(this.stream.id);
    if (this.done || stream === undefined || !isUnnamed(stream)) {
      return;
    }
    const now = this.now();
    const askedAt = this.asked.get(engine.containerId);
    if (askedAt !== undefined && now - askedAt < TITLE_RETRY_MS) {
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
    this.pending = this.pending.then(async () => this.name(engine.baseUrl));
  }

  /** Resolves once every ask so far has ended. */
  async settled(): Promise<void> {
    await this.pending;
  }

  private async name(baseUrl: string): Promise<void> {
    const logger = this.deps.logger;
    try {
      const title = await this.deps.ace.contentName(baseUrl, this.stream.infohash);
      const name = nameFromTitle(title);
      if (name === undefined) {
        logger.info("the engine knows no title for the stream's broadcast");
        return;
      }
      const named = await this.deps.store.nameIfUnnamed(this.stream.id, name);
      // The title is the stream's first name itself: the stream stays one without a name.
      const stream = this.deps.store.get(this.stream.id);
      this.done = stream !== undefined && isUnnamed(stream) && stream.name === name;
      if (named !== undefined) {
        this.deps.named(named);
        logger.info({ name }, "named the stream after its broadcast");
      }
    } catch (error) {
      logger.info({ err: error }, "could not learn the title of the stream's broadcast");
    }
  }
}
