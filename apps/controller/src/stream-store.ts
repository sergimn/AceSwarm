import { join } from "node:path";
import { streamIdOf } from "@aceswarm/shared/ace-id";
import { z } from "zod";
import { Mutex, readJsonFile, writeJsonFile } from "./json-file.ts";
import { newestFrame } from "./stream-view.ts";

/** The longest transport file kept, as base64. Real ones are well under 1 KB. */
export const TRANSPORT_FILE_MAX_LENGTH = 64 * 1024;
export const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The longest stream name, in UTF-16 code units as zod and JavaScript count them. */
export const STREAM_NAME_MAX_LENGTH = 80;

const STREAM_ID = /^[0-9a-f]{10}$/;
const HASH = /^[0-9a-f]{40}$/;

const streamSchema = z.object({
  /** The first 10 characters of the infohash (see `streamIdOf`). */
  id: z.string().regex(STREAM_ID),
  infohash: z.string().regex(HASH),
  name: z.string().min(1).max(STREAM_NAME_MAX_LENGTH),
  enabled: z.boolean(),
  createdAt: z.string(),
  /** Last network path the stream used; kept so the sticky choice survives restarts. */
  path: z.string().nullable(),
  /**
   * The container name of the stream's own engine it plays from; null on a shared engine. After a
   * restart the controller takes that one over, rather than a newer engine a failed move left.
   */
  ownEngine: z.string().nullable(),
  /**
   * The engine session the transcoder reads, on the engine the stream plays from. After a restart
   * the controller takes it over, together with the ffmpeg still reading it, rather than opening
   * a new one: a new session needs a new ffmpeg, and players would wait for its first segment.
   */
  session: z.object({ playbackUrl: z.string(), statUrl: z.string(), commandUrl: z.string() }).nullable(),
  /**
   * The last time players could get new video of the stream, from any of its sessions; null if it
   * never played. Kept so that a stream that stopped (disabled, or failing) still says how long
   * ago it had video, also after a restart.
   */
  lastFrameAt: z.string().nullable(),
  /**
   * The stream's transport file (see `KeptTransportFile`); null until an engine gave one.
   */
  transportFile: z
    .object({
      data: z.string().max(TRANSPORT_FILE_MAX_LENGTH).regex(BASE64),
      keptAt: z.string(),
    })
    .nullable(),
});

const pendingSchema = z.object({
  /** The first 10 characters of `given`, until the stream has its infohash and the ID that goes with it. */
  id: z.string().regex(STREAM_ID),
  infohash: z.null(),
  /** What the stream was added with: a content ID, or an infohash that nothing said was one. */
  given: z.string().regex(HASH),
  /** The name it was given, if any. */
  name: z.string().min(1).max(STREAM_NAME_MAX_LENGTH).nullable(),
  enabled: z.boolean(),
  createdAt: z.string(),
});

const fileSchema = z.object({
  version: z.literal(1),
  streams: z.array(z.union([streamSchema, pendingSchema])),
});

export type StreamConfig = z.infer<typeof streamSchema>;

/**
 * A stream in the list that waits for its infohash (see `InfohashLookup`). Nothing runs for it yet:
 * it becomes a `StreamConfig`, in the same place of the list, once an engine gave the infohash.
 */
export type PendingStream = z.infer<typeof pendingSchema>;

/**
 * A stream's transport file, as an engine that got it from Acestream's lookup gave it: `data` is
 * the file in base64. An engine handed the file finds the content's peers without the lookup, also
 * on a path where the lookup is blocked. `keptAt` is when it was taken from an engine.
 */
export type KeptTransportFile = NonNullable<StreamConfig["transportFile"]>;

/** The name a stream gets when it is added without one, from its infohash (or its ID, which starts alike). */
export function defaultStreamName(infohash: string): string {
  return `Stream ${infohash.slice(0, 6)}`;
}

/**
 * Whether a stream still has the name it got for having none (see `defaultStreamName`). A stream
 * someone named that by hand counts as one without a name too: the name is the same.
 */
export function isUnnamed(stream: Pick<StreamConfig, "infohash" | "name">): boolean {
  return stream.name === defaultStreamName(stream.infohash);
}

export class DuplicateStreamError extends Error {
  constructor(aceId: string) {
    super(`stream ${aceId} is already in the list`);
    this.name = "DuplicateStreamError";
  }
}

export interface NewStream {
  /** A content ID or an infohash: 40 lower case hexadecimal characters. */
  aceId: string;
  /** Whether `aceId` is known to be an infohash. Otherwise the stream waits for its infohash first. */
  isInfohash: boolean;
  name?: string | undefined;
  /** Whether the stream starts as soon as it is added (the default), or waits to be enabled. */
  enabled?: boolean | undefined;
}

/** What became of a stream given to `addMany`: the stream that has its identifier, new or not. */
export interface AddOutcome {
  stream: StreamConfig | PendingStream;
  added: boolean;
}

export type StreamPatch = Partial<
  Pick<StreamConfig, "name" | "enabled" | "path" | "ownEngine" | "session" | "lastFrameAt" | "transportFile">
>;

/** What an engine answered about a pending stream (see `InfohashLookup`). */
export interface FoundStream {
  infohash: string;
  /** The name of its broadcast, for a stream that was given none; undefined when it has none. */
  title: string | undefined;
  transportFile: KeptTransportFile | null;
}

/**
 * What became of a pending stream whose infohash was found: the stream it is now, or the other one
 * in the list that has the infohash already (the pending one then stays as it is).
 */
export type Settled = { stream: StreamConfig } | { duplicateOf: StreamConfig | PendingStream };

function newStream(infohash: string, from: Pick<StreamConfig, "name" | "enabled" | "createdAt">): StreamConfig {
  return {
    id: streamIdOf(infohash),
    infohash,
    ...from,
    path: null,
    ownEngine: null,
    session: null,
    lastFrameAt: null,
    transportFile: null,
  };
}

/**
 * Persists the list of streams in `<data>/streams.json`. The file is the source of truth, so
 * additions and removals survive restarts of every service.
 */
export class StreamStore {
  private readonly path: string;
  private readonly mutex = new Mutex();
  private entries: (StreamConfig | PendingStream)[] = [];

  constructor(dataDir: string) {
    this.path = join(dataDir, "streams.json");
  }

  async load(): Promise<void> {
    const raw = await readJsonFile(this.path);
    this.entries = raw === undefined ? [] : fileSchema.parse(raw).streams;
  }

  /** The streams that have their infohash, in the list's order. */
  list(): StreamConfig[] {
    return this.entries.filter((entry) => entry.infohash !== null).map((stream) => ({ ...stream }));
  }

  /** The whole list, with the streams that still wait for their infohash. */
  listAll(): (StreamConfig | PendingStream)[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  /** The stream with this ID, if it has its infohash. */
  get(id: string): StreamConfig | undefined {
    const entry = this.entries.find((candidate) => candidate.id === id);
    return entry === undefined || entry.infohash === null ? undefined : { ...entry };
  }

  /** The stream with this ID while it waits for its infohash. */
  getPending(id: string): PendingStream | undefined {
    const entry = this.entries.find((candidate) => candidate.id === id);
    return entry?.infohash === null ? { ...entry } : undefined;
  }

  async add(input: NewStream): Promise<StreamConfig | PendingStream> {
    const [outcome] = await this.addMany([input]);
    if (outcome?.added !== true) {
      throw new DuplicateStreamError(input.aceId);
    }
    return outcome.stream;
  }

  /**
   * Adds the streams of a list that aren't in the store yet, with one write of the file: a long
   * list takes as long as one stream, and after a crash it is there whole or not at all. Says for
   * each one, in the order given, whether it was added and which stream has its identifier. Two
   * identifiers that start alike count as one: IDs are only their first characters (see
   * `streamIdOf`). A content ID of a stream that has its infohash looks new here; `settle` tells.
   */
  async addMany(inputs: readonly NewStream[]): Promise<AddOutcome[]> {
    return this.mutex.run(async () => {
      const byId = new Map(this.entries.map((entry) => [entry.id, entry]));
      const next = [...this.entries];
      const outcomes = inputs.map((input): AddOutcome => {
        const id = streamIdOf(input.aceId);
        const existing = byId.get(id);
        if (existing !== undefined) {
          return { stream: { ...existing }, added: false };
        }
        const given = input.name?.trim() ?? "";
        const name = given === "" ? null : given;
        const common = { enabled: input.enabled ?? true, createdAt: new Date().toISOString() };
        const stream = input.isInfohash
          ? newStream(input.aceId, { ...common, name: name ?? defaultStreamName(input.aceId) })
          : { id, infohash: null, given: input.aceId, name, ...common };
        byId.set(id, stream);
        next.push(stream);
        return { stream: { ...stream }, added: true };
      });
      if (next.length > this.entries.length) {
        await this.persist(next);
      }
      return outcomes;
    });
  }

  /**
   * Gives a pending stream the infohash an engine found for it, and with it its ID, its broadcast's
   * title as its name when it has none, and its transport file. Undefined when the stream is gone.
   */
  async settle(id: string, found: FoundStream): Promise<Settled | undefined> {
    return this.mutex.run(async () => {
      const index = this.entries.findIndex((entry) => entry.id === id && entry.infohash === null);
      const pending = this.entries[index];
      if (pending === undefined) {
        return;
      }
      const { infohash, title, transportFile } = found;
      const other = this.entries.find((entry) => entry !== pending && entry.id === streamIdOf(infohash));
      if (other !== undefined) {
        return { duplicateOf: { ...other } };
      }
      const { enabled, createdAt } = pending;
      const name = pending.name ?? title ?? defaultStreamName(infohash);
      const stream = streamSchema.parse({ ...newStream(infohash, { name, enabled, createdAt }), transportFile });
      await this.persist(this.entries.with(index, stream));
      return { stream: { ...stream } };
    });
  }

  async update(id: string, patch: StreamPatch): Promise<StreamConfig | undefined> {
    return this.replace(id, (current) => {
      // The last frame time only moves forward: whoever saves one may know less than the store does
      // (a run waiting for the one before it, say, which saves a newer one as it ends).
      const lastFrameAt =
        patch.lastFrameAt === undefined ? current.lastFrameAt : newestFrame(current.lastFrameAt, patch.lastFrameAt);
      return { ...current, ...patch, lastFrameAt };
    });
  }

  async updatePending(
    id: string,
    patch: Partial<Pick<PendingStream, "name" | "enabled">>,
  ): Promise<PendingStream | undefined> {
    return this.mutex.run(async () => {
      const index = this.entries.findIndex((entry) => entry.id === id && entry.infohash === null);
      const current = this.entries[index];
      if (current === undefined) {
        return;
      }
      const updated = pendingSchema.parse({ ...current, ...patch });
      await this.persist(this.entries.with(index, updated));
      return { ...updated };
    });
  }

  /**
   * Names a stream that still has the name it got for having none (see `defaultStreamName`), and
   * leaves one that has another alone: a name someone gave it wins, also one given a moment ago.
   * Gives the stream when it was named.
   */
  async nameIfUnnamed(id: string, name: string): Promise<StreamConfig | undefined> {
    return this.replace(id, (current) =>
      !isUnnamed(current) || current.name === name ? undefined : { ...current, name },
    );
  }

  /** Removes the stream, whether or not it has its infohash. */
  async remove(id: string): Promise<boolean> {
    return this.mutex.run(async () => {
      const next = this.entries.filter((entry) => entry.id !== id);
      if (next.length === this.entries.length) {
        return false;
      }
      await this.persist(next);
      return true;
    });
  }

  /** Changes a stream that has its infohash, unless `change` gives nothing. */
  private async replace(
    id: string,
    change: (current: StreamConfig) => StreamConfig | undefined,
  ): Promise<StreamConfig | undefined> {
    return this.mutex.run(async () => {
      const index = this.entries.findIndex((entry) => entry.id === id);
      const current = this.entries[index];
      const changed = current === undefined || current.infohash === null ? undefined : change(current);
      if (changed === undefined) {
        return;
      }
      const updated = streamSchema.parse(changed);
      await this.persist(this.entries.with(index, updated));
      return { ...updated };
    });
  }

  private async persist(entries: (StreamConfig | PendingStream)[]): Promise<void> {
    await writeJsonFile(this.path, { version: 1, streams: entries });
    this.entries = entries;
  }
}
