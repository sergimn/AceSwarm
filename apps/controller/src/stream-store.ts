import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { AceIdKind } from "@aceswarm/shared/ace-id";
import { z } from "zod";
import { Mutex, readJsonFile, writeJsonFile } from "./json-file.ts";
import { newestFrame } from "./stream-view.ts";

/** The longest transport file kept, as base64. Real ones are well under 1 KB. */
export const TRANSPORT_FILE_MAX_LENGTH = 64 * 1024;
export const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The longest stream name, in UTF-16 code units as zod and JavaScript count them. */
export const STREAM_NAME_MAX_LENGTH = 80;

const streamSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{6,32}$/),
  /** Acestream content ID or infohash. */
  aceId: z.string().regex(/^[0-9a-f]{40}$/),
  /** What `aceId` is, once known (the engine accepted it as that kind). */
  aceIdKind: z.enum(["content-id", "infohash"]).nullable().default(null),
  name: z.string().min(1).max(STREAM_NAME_MAX_LENGTH),
  enabled: z.boolean(),
  createdAt: z.string(),
  /** Last network path the stream used; kept so the sticky choice survives restarts. */
  path: z.string().nullable().default(null),
  /**
   * The container name of the stream's own engine it plays from; null on a shared engine. After a
   * restart the controller takes that one over, rather than a newer engine a failed move left.
   */
  ownEngine: z.string().nullable().default(null),
  /**
   * The engine session the transcoder reads, on the engine the stream plays from. After a restart
   * the controller takes it over, together with the ffmpeg still reading it, rather than opening
   * a new one: a new session needs a new ffmpeg, and players would wait for its first segment.
   */
  session: z.object({ playbackUrl: z.string(), statUrl: z.string(), commandUrl: z.string() }).nullable().default(null),
  /**
   * The last time players could get new video of the stream, from any of its sessions; null if it
   * never played. Kept so that a stream that stopped (disabled, or failing) still says how long
   * ago it had video, also after a restart.
   */
  lastFrameAt: z.string().nullable().default(null),
  /**
   * The stream's transport file (see `KeptTransportFile`); null until an engine gave one.
   */
  transportFile: z
    .object({
      infohash: z.string().regex(/^[0-9a-f]{40}$/),
      data: z.string().max(TRANSPORT_FILE_MAX_LENGTH).regex(BASE64),
      keptAt: z.string(),
    })
    .nullable()
    .default(null),
});

const fileSchema = z.object({
  version: z.literal(1),
  streams: z.array(streamSchema),
});

export type StreamConfig = z.infer<typeof streamSchema>;

/**
 * A stream's transport file, as an engine that got it from Acestream's lookup gave it: `data` is
 * the file in base64, `infohash` the content it is for, which the file itself does not show. An
 * engine handed the file finds the content's peers without the lookup, also on a path where the
 * lookup is blocked. `keptAt` is when it was last taken from an engine.
 */
export type KeptTransportFile = NonNullable<StreamConfig["transportFile"]>;

/** The name a stream gets when it is added without one. */
export function defaultStreamName(aceId: string): string {
  return `Stream ${aceId.slice(0, 6)}`;
}

/**
 * Whether a stream still has the name it got for having none (see `defaultStreamName`). A stream
 * someone named that by hand counts as one without a name too: the name is the same.
 */
export function isUnnamed(stream: Pick<StreamConfig, "aceId" | "name">): boolean {
  return stream.name === defaultStreamName(stream.aceId);
}

export class DuplicateStreamError extends Error {
  constructor(aceId: string) {
    super(`stream ${aceId} is already in the list`);
    this.name = "DuplicateStreamError";
  }
}

export interface NewStream {
  aceId: string;
  aceIdKind?: AceIdKind | null;
  name?: string | undefined;
  /** Whether the stream starts as soon as it is added (the default), or waits to be enabled. */
  enabled?: boolean | undefined;
}

/** What became of a stream given to `addMany`: the stream that has its identifier, new or not. */
export interface AddOutcome {
  stream: StreamConfig;
  added: boolean;
}

export type StreamPatch = Partial<
  Pick<
    StreamConfig,
    "name" | "enabled" | "path" | "aceIdKind" | "ownEngine" | "session" | "lastFrameAt" | "transportFile"
  >
>;

/**
 * Persists the list of streams in `<data>/streams.json`. The file is the source of truth, so
 * additions and removals survive restarts of every service.
 */
export class StreamStore {
  private readonly path: string;
  private readonly mutex = new Mutex();
  private streams: StreamConfig[] = [];

  constructor(dataDir: string) {
    this.path = join(dataDir, "streams.json");
  }

  async load(): Promise<void> {
    const raw = await readJsonFile(this.path);
    this.streams = raw === undefined ? [] : fileSchema.parse(raw).streams;
  }

  list(): StreamConfig[] {
    return this.streams.map((stream) => ({ ...stream }));
  }

  get(id: string): StreamConfig | undefined {
    const stream = this.streams.find((candidate) => candidate.id === id);
    return stream === undefined ? undefined : { ...stream };
  }

  async add(input: NewStream): Promise<StreamConfig> {
    const [outcome] = await this.addMany([input]);
    if (outcome?.added !== true) {
      throw new DuplicateStreamError(input.aceId);
    }
    return outcome.stream;
  }

  /**
   * Adds the streams of a list that aren't in the store yet, with one write of the file: a long
   * list takes as long as one stream, and after a crash it is there whole or not at all. Says for
   * each one, in the order given, whether it was added and which stream has its identifier.
   */
  async addMany(inputs: readonly NewStream[]): Promise<AddOutcome[]> {
    return this.mutex.run(async () => {
      const byAceId = new Map(this.streams.map((stream) => [stream.aceId, stream]));
      const ids = new Set(this.streams.map((stream) => stream.id));
      const next = [...this.streams];
      const outcomes = inputs.map((input): AddOutcome => {
        const existing = byAceId.get(input.aceId);
        if (existing !== undefined) {
          return { stream: { ...existing }, added: false };
        }
        let id: string;
        do {
          id = randomBytes(5).toString("hex");
        } while (ids.has(id));
        const name = input.name?.trim();
        const stream: StreamConfig = {
          id,
          aceId: input.aceId,
          aceIdKind: input.aceIdKind ?? null,
          name: name === undefined || name.length === 0 ? defaultStreamName(input.aceId) : name,
          enabled: input.enabled ?? true,
          createdAt: new Date().toISOString(),
          path: null,
          ownEngine: null,
          session: null,
          lastFrameAt: null,
          transportFile: null,
        };
        ids.add(id);
        byAceId.set(stream.aceId, stream);
        next.push(stream);
        return { stream: { ...stream }, added: true };
      });
      if (next.length > this.streams.length) {
        await this.persist(next);
      }
      return outcomes;
    });
  }

  async update(id: string, patch: StreamPatch): Promise<StreamConfig | undefined> {
    return this.mutex.run(async () => {
      const index = this.streams.findIndex((stream) => stream.id === id);
      const current = this.streams[index];
      if (current === undefined) {
        return;
      }
      // The last frame time only moves forward: whoever saves one may know less than the store does
      // (a run waiting for the one before it, say, which saves a newer one as it ends).
      const lastFrameAt =
        patch.lastFrameAt === undefined ? current.lastFrameAt : newestFrame(current.lastFrameAt, patch.lastFrameAt);
      const updated = streamSchema.parse({ ...current, ...patch, lastFrameAt });
      const next = [...this.streams];
      next[index] = updated;
      await this.persist(next);
      return { ...updated };
    });
  }

  /**
   * Names a stream that still has the name it got for having none (see `defaultStreamName`), and
   * leaves one that has another alone: a name someone gave it wins, also one given a moment ago.
   * Gives the stream when it was named.
   */
  async nameIfUnnamed(id: string, name: string): Promise<StreamConfig | undefined> {
    return this.mutex.run(async () => {
      const index = this.streams.findIndex((stream) => stream.id === id);
      const current = this.streams[index];
      if (current === undefined || !isUnnamed(current) || current.name === name) {
        return;
      }
      const updated = streamSchema.parse({ ...current, name });
      const next = [...this.streams];
      next[index] = updated;
      await this.persist(next);
      return { ...updated };
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.mutex.run(async () => {
      const next = this.streams.filter((stream) => stream.id !== id);
      if (next.length === this.streams.length) {
        return false;
      }
      await this.persist(next);
      return true;
    });
  }

  private async persist(streams: StreamConfig[]): Promise<void> {
    await writeJsonFile(this.path, { version: 1, streams });
    this.streams = streams;
  }
}
