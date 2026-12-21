import type { StandbyReaderStatus, StandbySource } from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import {
  CHECK_PRIORITY,
  type CheckPriority,
  type DecodeCheck,
  type DecodeChecker,
  type DecodeResult,
} from "./decode-check.ts";
import { FollowBrake } from "./follow-brake.ts";
import { DEFAULT_LIVE_EDGE_SETTINGS, LiveEdge, type LiveEdgeSettings, type WatchLiveEdge } from "./live-edge.ts";
import { LastPcrs } from "./pcr.ts";
import { answerOf, isTextAnswer } from "./engine-answers.ts";
import { TsPackets } from "./ts-packets.ts";
import { LayoutChanges } from "./ts-tables.ts";

export interface StandbyReaderSettings {
  /** A connection that brings no data for this long is dropped and opened again. */
  idleTimeoutMs: number;
  /** Wait between two connections after one ended or failed. */
  retryMs: number;
}

export const DEFAULT_STANDBY_READER_SETTINGS: StandbyReaderSettings = {
  idleTimeoutMs: 30_000,
  retryMs: 2000,
};

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** What a reader works with besides its settings. */
interface ReaderDeps {
  fetch: Fetch;
  now: () => number;
  liveEdge: StandbyLiveEdge | undefined;
  decoder: DecodeChecker | undefined;
}

/** A connection that brought this much without one MPEG-TS packet of stream data gets a warning. */
const NOT_VIDEO_WARN_BYTES = 1024 * 1024;

/**
 * What a standby's reader last got from its session, for the pipeline that reads the session next
 * to tell what the change of reader cost (see `PipelineManager.start`).
 */
export interface StandbyTrail {
  /** When its last bytes came, whatever they were; undefined when none ever did. */
  lastBytesAt: number | undefined;
  /** The last PCR it got on a PID, if any: where in the broadcast it was (see `pcrOf`). */
  lastPcr: (pid: number) => number | undefined;
  /** Whether it still reads: its connection is open and brought the engine's stream. */
  reading: boolean;
}

/**
 * A standby's reader that reads on for the stream's pipeline, which opens the same session (see
 * `StandbyReaders.lend`): whoever has it closes it.
 */
export interface LentReader {
  /** What it last got, up to now (see `StandbyTrail`). */
  trail: () => StandbyTrail;
  /** Stops it and closes its connection; settles once that is closed. */
  close: () => Promise<void>;
}

/** How standby readers follow their sessions' live edges (see `LiveEdge`). */
export interface StandbyLiveEdge {
  watch: WatchLiveEdge;
  liveEdge?: LiveEdgeSettings | undefined;
}

/** What `StandbyReaders` takes besides its settings; tests replace the network and the clock. */
export interface StandbyReadersOptions {
  fetch?: Fetch;
  now?: () => number;
  liveEdge?: StandbyLiveEdge;
  decoder?: DecodeChecker;
}

/**
 * Reads one standby session's playback URL and throws the data away, so the engine keeps pulling
 * the stream from its peers as if a player were watching. Video goes nowhere: only the time of the
 * last data counts, which tells the controller that the standby is hot. A connection that ends,
 * fails or goes quiet is opened again.
 *
 * Only MPEG-TS packets that carry stream data count as data (see `TsPackets`): an engine can
 * send bytes that aren't video, such as zeros, and a standby that only has those can't take over.
 * With a decode checker, ffmpeg also checks that the data holds video it can decode (see
 * `createDecodeChecker`): when the data starts to come, and again every so often. Once a check
 * found no video, the data doesn't count until a later one does. Before the first check ends, it
 * counts: checks wait their turn, and a standby that brings no data for long is started again.
 * A check that is running when the broadcast changes its layout says nothing (see `relaidOut`).
 *
 * With the session's stat URL, only data that comes while its live edge moves counts: an engine
 * whose broadcast stopped still serves the old window it has, which would make it look hot.
 */
class StandbyReader {
  readonly source: string;
  private readonly watch: { readonly edge: LiveEdge; stop: () => void } | undefined;
  private readonly settings: StandbyReaderSettings;
  private readonly logger: Logger;
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private readonly closed = new AbortController();
  /** Settles once the reader stopped for good, its last connection closed. */
  private readonly done: Promise<void>;
  private attempt: AbortController | undefined;
  private state: StandbyReaderStatus["state"] = "connecting";
  private bytes = 0;
  private lastDataAt: number | undefined;
  /** When bytes last came, video or not (see `StandbyTrail`). */
  private lastBytesAt: number | undefined;
  /** Where in the broadcast it is, by the clock the broadcast sends (see `StandbyTrail`). */
  private readonly pcrs = new LastPcrs();
  private error: string | null = null;
  private readonly decoder: DecodeChecker | undefined;
  /** Whether the last decode check found video; undefined before the first one ended. */
  private decodes: boolean | undefined;
  /** Checks in a row that found no video: the wait before the next one doubles with each. */
  private failedChecks = 0;
  /** Checks in a row that said nothing: the wait before the next one doubles with these too. */
  private quietChecks = 0;
  private check: DecodeCheck | undefined;
  private nextCheckAt = 0;
  /** The check that is running ended because the broadcast changed its layout (see `relaidOut`). */
  private endedByLayout = false;
  /** The broadcast changed its layout, and no check started on the new one yet. */
  private relaid = false;
  /** Holds back how often a check starts for tables that keep changing. */
  private readonly brake: FollowBrake;

  constructor(source: StandbySource, settings: StandbyReaderSettings, logger: Logger, deps: ReaderDeps) {
    const { liveEdge, now } = deps;
    this.source = source.source;
    this.settings = settings;
    this.logger = logger;
    this.fetch = deps.fetch;
    this.now = now;
    this.brake = new FollowBrake(now);
    this.decoder = deps.decoder;
    this.watch =
      source.stat === undefined || liveEdge === undefined
        ? undefined
        : liveEdge.watch(source.stat, new LiveEdge(liveEdge.liveEdge ?? DEFAULT_LIVE_EDGE_SETTINGS, now));
    this.done = this.run();
  }

  status(): StandbyReaderStatus {
    return {
      source: this.source,
      state: this.state,
      bytes: this.bytes,
      lastDataAt: this.lastDataAt === undefined ? null : new Date(this.lastDataAt).toISOString(),
      error: this.error,
      liveEdge: this.watch?.edge.view() ?? null,
    };
  }

  /** What it last got (see `StandbyTrail`). */
  trail(): StandbyTrail {
    const reading = this.state === "receiving" && !this.isClosed();
    return { lastBytesAt: this.lastBytesAt, lastPcr: (pid) => this.pcrs.on(pid), reading };
  }

  /** Stops reading at once, closing the connection. Settles once the connection is closed. */
  async close(): Promise<void> {
    this.closed.abort();
    this.attempt?.abort();
    this.watch?.stop();
    this.check?.stop();
    this.decoder?.cancel(this);
    await this.done;
  }

  /** A method, so that a check after an `await` sees `close()` calls made meanwhile. */
  private isClosed(): boolean {
    return this.closed.signal.aborted;
  }

  private async run(): Promise<void> {
    while (!this.isClosed()) {
      this.state = "connecting";
      try {
        await this.readOnce();
        this.error = "the engine ended the stream";
      } catch (error) {
        if (this.isClosed()) {
          return;
        }
        this.error = describeError(error);
      }
      this.state = "waiting";
      this.logger.debug({ source: this.source, error: this.error }, "standby reader disconnected; connecting again");
      await abortableSleep(this.settings.retryMs, this.closed.signal);
    }
  }

  /** One connection, until it ends, fails or brings no data for the idle timeout. */
  private async readOnce(): Promise<void> {
    const attempt = new AbortController();
    this.attempt = attempt;
    let timer: NodeJS.Timeout | undefined;
    const idle = `no data for ${String(Math.round(this.settings.idleTimeoutMs / 1000))}s`;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        attempt.abort(new Error(idle));
      }, this.settings.idleTimeoutMs);
      timer.unref();
    };
    arm();
    const packets = new TsPackets();
    const layouts = new LayoutChanges();
    let withoutVideo = 0;
    try {
      // The playback URL redirects to the stream itself.
      const response = await this.fetch(this.source, { signal: attempt.signal, redirect: "follow" });
      const body = await streamOf(response);
      const visit = (data: Uint8Array, at: number): void => {
        layouts.packet(data, at);
        this.pcrs.packet(data, at);
      };
      for await (const chunk of body) {
        this.bytes += (chunk as Uint8Array).byteLength;
        this.lastBytesAt = this.now();
        const video = packets.push(chunk as Uint8Array, visit) > 0;
        if (layouts.changed()) {
          this.relaidOut();
        }
        this.decodeCheck(chunk as Uint8Array, video);
        const decodes = this.decoder === undefined || this.decodes !== false;
        if (video && decodes && (this.watch === undefined || this.watch.edge.publishable())) {
          this.lastDataAt = this.now();
        }
        this.state = "receiving";
        this.error = this.decodes === false ? "ffmpeg decoded no video from it" : null;
        const before = withoutVideo;
        withoutVideo = video ? 0 : withoutVideo + (chunk as Uint8Array).byteLength;
        if (withoutVideo >= NOT_VIDEO_WARN_BYTES) {
          this.error = "the engine sends data that isn't MPEG-TS video";
          if (before < NOT_VIDEO_WARN_BYTES) {
            this.logger.warn(
              { source: this.source, bytes: withoutVideo },
              "standby gets data that isn't MPEG-TS video",
            );
          }
        }
        arm();
      }
    } catch (error) {
      throw attempt.signal.aborted && !this.closed.signal.aborted ? (attempt.signal.reason as Error) : error;
    } finally {
      clearTimeout(timer);
      attempt.abort();
      // A check needs data that follows on; the next connection starts one of its own.
      this.check?.stop();
      this.decoder?.cancel(this);
    }
  }

  /**
   * Feeds the running decode check every chunk, so that ffmpeg gets the stream without gaps, or
   * asks for one on MPEG-TS video when it is time. A standby whose last check failed asks first,
   * since its data doesn't count meanwhile, then one never checked.
   */
  private decodeCheck(chunk: Uint8Array, video: boolean): void {
    if (this.decoder === undefined) {
      return;
    }
    const due = this.now() >= this.nextCheckAt && (!this.relaid || this.brake.mayFollow());
    if (this.check === undefined && video && due) {
      const check = this.decoder.start(this, this.checkPriority());
      if (check !== undefined) {
        this.brake.followed(this.relaid);
        this.relaid = false;
        this.check = check;
        void check.result.then((result) => {
          this.checked(check, result);
        });
      }
    }
    this.check?.feed(chunk);
  }

  /**
   * The broadcast changed its layout mid-stream: its video moved to another PID or codec (see
   * `TsTables`). ffmpeg stays on the streams it found when it started, so a check that is running
   * would get no more video and fail a standby that is fine: it ends without an answer. The next
   * check comes at once, as what the last one found may not hold for the new layout; for tables
   * that keep changing it comes later each time, as a pipeline's ffmpeg does (see `FollowBrake`),
   * so that they don't start a check at every change.
   */
  private relaidOut(): void {
    this.brake.changed();
    this.relaid = true;
    this.nextCheckAt = this.now();
    this.endedByLayout = this.check !== undefined;
    this.check?.stop();
  }

  private checkPriority(): CheckPriority {
    if (this.decodes === undefined) {
      return CHECK_PRIORITY.first;
    }
    return this.decodes ? CHECK_PRIORITY.routine : CHECK_PRIORITY.afterFailure;
  }

  private checked(check: DecodeCheck, result: DecodeResult): void {
    if (this.check !== check) {
      return;
    }
    this.check = undefined;
    const settings = this.decoder?.settings;
    if (this.isClosed() || settings === undefined) {
      return;
    }
    const backoff = (tries: number): number => Math.min(settings.retryMs * 2 ** (tries - 1), settings.maxRetryMs);
    // A check that says nothing (stopped with its connection, data that stopped coming, ffmpeg
    // that couldn't start) leaves the answer as it was. The next one comes a little later, later
    // each time in a row: at most a minute later for a standby whose video decodes, and never
    // sooner than the failures before it allow for one whose video didn't.
    const endedByLayout = this.endedByLayout;
    this.endedByLayout = false;
    if (result === "inconclusive" && endedByLayout) {
      // Not a check that went quiet: the next one is already due (see `relaidOut`).
      return;
    }
    if (result === "inconclusive") {
      this.quietChecks += 1;
      const wait = backoff(this.quietChecks);
      this.nextCheckAt =
        this.now() +
        (this.decodes === true
          ? Math.min(wait, settings.intervalMs)
          : Math.max(wait, this.failedChecks > 0 ? backoff(this.failedChecks) : 0));
      return;
    }
    const decoded = result === "decoded";
    this.quietChecks = 0;
    this.failedChecks = decoded ? 0 : this.failedChecks + 1;
    this.nextCheckAt = this.now() + (decoded ? settings.intervalMs : backoff(this.failedChecks));
    if (this.decodes !== decoded) {
      if (decoded) {
        this.logger.info({ source: this.source }, "standby video decodes");
      } else {
        this.logger.warn({ source: this.source }, "ffmpeg decoded no video from the standby");
      }
    }
    this.decodes = decoded;
  }
}

/** The engine's stream in its answer; throws when it answered with something else. */
async function streamOf(response: Response): Promise<NonNullable<Response["body"]>> {
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new Error(`the engine answered ${String(response.status)}`);
  }
  if (isTextAnswer(response)) {
    // Not its stream: what an engine says to a reader it turns away (see `EngineReader`).
    throw new Error(`the engine answered "${await answerOf(response)}" instead of video`);
  }
  return response.body;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The standby readers of one stream, one per standby session on another network path. The
 * controller sends the complete list on every check; readers it no longer lists stop.
 */
export class StandbyReaders {
  private readonly readers = new Map<string, StandbyReader>();
  private readonly settings: StandbyReaderSettings;
  private readonly logger: Logger;
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private readonly liveEdge: StandbyLiveEdge | undefined;
  private readonly decoder: DecodeChecker | undefined;

  constructor(logger: Logger, settings: StandbyReaderSettings, options: StandbyReadersOptions = {}) {
    this.logger = logger;
    this.settings = settings;
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.liveEdge = options.liveEdge;
    this.decoder = options.decoder;
  }

  /** Reads exactly these sources from now on (a bare URL is a source without a stat URL). */
  set(sources: readonly (string | StandbySource)[]): StandbyReaderStatus[] {
    const wanted = sources.map((source) => (typeof source === "string" ? { source } : source));
    for (const [source, reader] of this.readers) {
      if (wanted.every((candidate) => candidate.source !== source)) {
        void reader.close();
        this.readers.delete(source);
      }
    }
    for (const source of wanted) {
      if (!this.readers.has(source.source)) {
        const reader = new StandbyReader(source, this.settings, this.logger, {
          fetch: this.fetch,
          now: this.now,
          liveEdge: this.liveEdge,
          decoder: this.decoder,
        });
        this.readers.set(source.source, reader);
      }
    }
    return this.status();
  }

  /**
   * Hands on the reader of a source that the stream's pipeline reads from now on, for its ffmpeg;
   * undefined when the source has none. The reader reads on and is no longer one of these: the
   * session keeps a reader while the pipeline's connects (see `StandbyTakeovers`, which closes it).
   */
  lend(source: string): LentReader | undefined {
    const reader = this.readers.get(source);
    this.readers.delete(source);
    return reader;
  }

  status(): StandbyReaderStatus[] {
    return this.readers
      .values()
      .map((reader) => reader.status())
      .toArray();
  }

  get size(): number {
    return this.readers.size;
  }

  closeAll(): void {
    for (const reader of this.readers.values()) {
      void reader.close();
    }
    this.readers.clear();
  }
}
