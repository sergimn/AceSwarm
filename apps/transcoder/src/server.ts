import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import type { PipelineStatus, StandbyReaderStatus, StandbySource } from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import type { Service } from "@aceswarm/shared/service";
import { Counter, Gauge, Histogram } from "@prometheus-io/client";
import { z } from "zod";
import { FULL_MODES, fullFilesKept } from "./ffmpeg-args.ts";
import { DECODINGS } from "./key-frames.ts";
import { DEFAULT_LIVE_EDGE_SETTINGS, watchLiveEdge, type WatchLiveEdge } from "./live-edge.ts";
import { Pipeline, VARIANTS, type PipelineSettings, type Spawner, type Variant } from "./pipeline.ts";
import type { OpenSource } from "./source-reader.ts";
import { LAYOUT_CHANGE_KINDS } from "./ts-tables.ts";
import { DEFAULT_STANDBY_READER_SETTINGS, StandbyReaders, type StandbyReaderSettings } from "./standby-readers.ts";
import { StandbyTakeovers } from "./standby-takeover.ts";
import { createDecodeChecker, DEFAULT_DECODE_CHECK_SETTINGS, type DecodeChecker } from "./decode-check.ts";
import { ExternalPlaylist, steadyNow, type Slate } from "./external-playlist.ts";
import type { OnSegment } from "./playlist.ts";
import { makeSlate, SLATE_NAME, slateFile, type RunFfmpeg } from "./slate.ts";
import { DEFAULT_STUCK_LIMITS } from "./stuck-runs.ts";

const idParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });
const httpUrl = z.url({ protocol: /^https?$/ });
const startBody = z.object({ source: httpUrl, stat: httpUrl.optional() });
const startQuery = z.object({ handover: z.enum(["true", "false"]).default("false") });
/** A stream has a standby on at most a few other paths; the limit only guards against mistakes. */
const standbySource = z.union([httpUrl, z.object({ source: httpUrl, stat: httpUrl.optional() })]);
const standbysBody = z.object({ sources: z.array(standbySource).max(16) });
/**
 * How many times the pipeline opens a source again that it takes over from a standby's reader (see
 * `start`): a session that takes one reader turns it away while that reader reads, and for a
 * moment after it let go.
 */
const REOPENS_AFTER_RELEASE = 5;
/**
 * The playlists for players outside the page, such as VLC (see `ExternalPlaylist`). Their own
 * addresses also let the controller tell who asks for them. The stream's segments in them are its
 * ffmpeg runs' own files: a playlist names them relative to the stream.
 *
 * - `/hls/<id>/external/index.m3u8` has the full output's segments: H.264, whatever the broadcast
 *   has, and its audio tracks.
 * - `/hls/<id>/original/index.m3u8` has the broadcast's video as it is. Where the full output
 *   re-encodes it, those are the segments of the run's output of it (see `Generation.original`),
 *   and where the full output copies it, the full output's: for an H.264 broadcast the two
 *   playlists list the same segments. A player that has it plays on whichever the broadcast
 *   changes to.
 */
const EXTERNAL_PLAYLISTS = ["external", "original"] as const;
export type ExternalName = (typeof EXTERNAL_PLAYLISTS)[number];
/** A stream's playlists for players outside the page, and when one of them was last asked for. */
interface Externals {
  playlists: Record<ExternalName, ExternalPlaylist>;
  askedAt: number;
}
/**
 * A stream without a pipeline whose playlist for players outside the page nobody asked for in this
 * long loses it. The controller only asks for the streams that are enabled, and takes the playlist
 * away with the pipeline when one is disabled; this is for a request that came after that.
 */
const UNASKED_EXTERNAL_MS = 60_000;

/** What `PipelineManager` takes besides its settings: how it runs ffmpeg and reads its sources, which tests replace. */
export interface PipelineManagerOptions {
  spawner?: Spawner;
  standbySettings?: StandbyReaderSettings;
  watchLiveEdge?: WatchLiveEdge;
  decoder?: DecodeChecker;
  openSource?: OpenSource;
  clock?: () => number;
}

/**
 * Owns every pipeline and exposes them over HTTP, together with the HLS output. It also reads the
 * stream's standby sessions on other paths (see `StandbyReaders`), so they stay hot.
 */
export class PipelineManager {
  private readonly pipelines = new Map<string, Pipeline>();
  /**
   * Streams whose pipeline is still stopping. It removes the stream's files as its last step, and
   * a new pipeline of the stream writes to the same place: that one starts after it.
   */
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly standbys = new Map<string, StandbyReaders>();
  /** What it costs a pipeline to take a standby's session over from its reader. */
  private readonly takeovers: StandbyTakeovers;
  /**
   * Each stream's playlists for players outside the page. A stream has them before its pipeline: a
   * player may ask while the stream's engine still starts.
   */
  private readonly externals = new Map<string, Externals>();
  /** What those players get while a stream has no new video, once it is made (see `prepareSlate`). */
  private slate: Slate | undefined;
  private readonly settings: PipelineSettings;
  private readonly logger: Logger;
  private readonly spawner: Spawner | undefined;
  private readonly standbySettings: StandbyReaderSettings;
  private readonly watchLiveEdge: WatchLiveEdge;
  private readonly openSource: OpenSource | undefined;
  /** The clock of the playlists for players outside the page (see `steadyNow`). */
  private readonly clock: () => number;
  /** Shared by every stream's standby readers, so that few decode checks run at once. */
  private readonly decoder: DecodeChecker;
  /** The streams whose layout gap histogram has been set to zero (see `start`). */
  private readonly gapsFromZero = new Set<string>();
  readonly generations: Counter<"stream" | "reason">;
  readonly handovers: Counter<"stream" | "result">;
  readonly layoutChanges: Counter<"stream" | "kind" | "run">;
  readonly layoutGaps: Histogram<"stream">;
  readonly slates: Counter<"stream">;

  constructor(service: Service, settings: PipelineSettings, logger: Logger, options: PipelineManagerOptions = {}) {
    this.settings = settings;
    this.clock = options.clock ?? steadyNow;
    this.logger = logger;
    this.takeovers = new StandbyTakeovers(logger, [service.registry]);
    this.spawner = options.spawner;
    this.standbySettings = options.standbySettings ?? DEFAULT_STANDBY_READER_SETTINGS;
    this.watchLiveEdge = options.watchLiveEdge ?? watchLiveEdge;
    this.openSource = options.openSource;
    this.decoder =
      options.decoder ??
      createDecodeChecker(
        { ...DEFAULT_DECODE_CHECK_SETTINGS, ffmpegPath: settings.ffmpegPath },
        {
          onCannotStart: (error) => {
            logger.warn({ error: describeError(error) }, "ffmpeg can't start, so no standby's video is checked");
          },
        },
      );
    const registers = [service.registry];
    this.generations = new Counter({
      name: "aceswarm_pipeline_starts_total",
      help: "ffmpeg runs started per stream, by reason",
      labelNames: ["stream", "reason"],
      registers,
    });
    this.handovers = new Counter({
      name: "aceswarm_pipeline_handovers_total",
      help: "Make-before-break handovers per stream, by result",
      labelNames: ["stream", "result"],
      registers,
    });
    this.layoutChanges = new Counter({
      name: "aceswarm_pipeline_layout_changes_total",
      help:
        "Changes of the layout of the stream's broadcast that its ffmpeg followed mid-stream, by kind (codec: " +
        "the video's codec changed; pid: the video moved to another PID; other: something else ffmpeg needs, " +
        "such as the first audio stream) and by run (new: a new ffmpeg run took over; same: the same run reads " +
        "on over a move to other PIDs). Tables that change around the streams ffmpeg needs don't count",
      labelNames: ["stream", "kind", "run"],
      registers,
    });
    this.layoutGaps = new Histogram({
      name: "aceswarm_pipeline_layout_change_gap_seconds",
      help:
        "At each layout change of the stream's broadcast that its ffmpeg followed, how long players got no new " +
        "video frame: from the last one before it to the first one after it, once that came. ffmpeg tells of " +
        "its frames once a second, so a change without a pause shows about 1 second",
      labelNames: ["stream"],
      // A move the same run reads on over takes a second or two, a new run a few seconds, a change
      // in the middle of a group of pictures up to two key frame intervals.
      buckets: [0.5, 1, 1.5, 2, 3, 5, 8, 13, 20, 30, 60],
      registers,
    });
    this.slates = new Counter({
      name: "aceswarm_pipeline_slates_total",
      help:
        "Times a player outside the page (see aceswarm_stream_viewers) got the slate, the picture that says the " +
        "stream has no video right now, where the stream's video was before: no new segment of it came " +
        "for some seconds. Counted when a player asks, once for each time the video stops coming, in each of " +
        "the stream's two playlists for such players (the compatible one and the original); the slate a " +
        "stream starts with doesn't count",
      labelNames: ["stream"],
      registers,
    });
    // The client calls collect() on every scrape; one gauge refreshes all of them. It is registered
    // before the gauges it fills, because a scrape reads each metric in turn: the ones before it
    // would show the previous scrape's values.
    const total: Gauge = new Gauge({
      name: "aceswarm_pipelines",
      help: "Number of pipelines",
      registers,
      collect: () => {
        running.reset();
        fps.reset();
        lastFrame.reset();
        decoding.reset();
        fullMode.reset();
        videoCodec.reset();
        standbyReaders.reset();
        for (const [stream, readers] of this.standbys) {
          for (const reader of readers.status()) {
            standbyReaders.inc({ stream, state: reader.state });
          }
        }
        for (const status of this.list()) {
          running.set({ stream: status.id }, status.state === "running" ? 1 : 0);
          if (status.fps !== null) {
            fps.set({ stream: status.id }, status.fps);
          }
          if (status.lastFrameAt !== null) {
            lastFrame.set({ stream: status.id }, Date.parse(status.lastFrameAt) / 1000);
          }
        }
        for (const [stream, pipeline] of this.pipelines) {
          // A stream before its first run has none of these.
          const current = pipeline.decoding();
          if (current === undefined) {
            continue;
          }
          for (const candidate of DECODINGS) {
            decoding.set({ stream, decoding: candidate }, candidate === current ? 1 : 0);
          }
          const { mode, videoCodec: codec } = pipeline.status();
          for (const candidate of FULL_MODES) {
            fullMode.set({ stream, mode: candidate }, candidate === mode ? 1 : 0);
          }
          if (codec !== null) {
            videoCodec.set({ stream, codec }, 1);
          }
        }
        total.set(this.pipelines.size);
      },
    });
    const running = new Gauge({
      name: "aceswarm_pipeline_running",
      help: "1 while the stream's ffmpeg is producing video",
      labelNames: ["stream"],
      registers,
    });
    const fps = new Gauge({
      name: "aceswarm_pipeline_fps",
      help:
        "Frames per second the stream's ffmpeg processes, as it reports it: its average since it started. " +
        "No value while no ffmpeg runs for the stream",
      labelNames: ["stream"],
      registers,
    });
    const lastFrame = new Gauge({
      name: "aceswarm_pipeline_last_frame_timestamp_seconds",
      help: "Unix time of the last video frame of the stream that players could get",
      labelNames: ["stream"],
      registers,
    });
    const decoding = new Gauge({
      name: "aceswarm_pipeline_decoding",
      help:
        "How the stream's ffmpeg run decodes the broadcast, or its last run while none runs (1 for that way, 0 for the others): " +
        "key-frames (key frames only, which gave a frame), key-frames-waiting (key frames only, no frame yet), " +
        "all-frames-fallback (every frame, because key frames only gave none in time, as for a broadcast without IDR frames), " +
        "all-frames (every frame, as PREVIEW_MODE=video, or a re-encoded full stream, need). " +
        "No value before its first run",
      labelNames: ["stream", "decoding"],
      registers,
    });
    const fullMode = new Gauge({
      name: "aceswarm_pipeline_full_mode",
      help:
        "What the stream's ffmpeg run does with the video of the full screen output, or its last run while none " +
        "runs (1 for that mode, 0 for the other): copy (H.264, passed on as it is) or transcode (re-encoded to " +
        "H.264). No value before its first run",
      labelNames: ["stream", "mode"],
      registers,
    });
    const videoCodec = new Gauge({
      name: "aceswarm_pipeline_video_codec",
      help:
        "The codec of the video of the stream's source, as ffmpeg names it (1 for the current one only): what " +
        "ffmpeg found, or else what the source's program tables say. No value before its first run, or while " +
        "neither tells",
      labelNames: ["stream", "codec"],
      registers,
    });
    const standbyReaders = new Gauge({
      name: "aceswarm_standby_readers",
      help: "Standby sessions on other paths the transcoder reads to keep them hot, by state",
      labelNames: ["stream", "state"],
      registers,
    });
  }

  list(): PipelineStatus[] {
    return this.pipelines
      .values()
      .map((pipeline) => pipeline.status())
      .toArray();
  }

  get(id: string): Pipeline | undefined {
    return this.pipelines.get(id);
  }

  async start(id: string, source: string, handover: boolean, stat?: string): Promise<PipelineStatus> {
    await this.stopping.get(id);
    let pipeline = this.pipelines.get(id);
    if (pipeline === undefined) {
      const { playlists } = this.externalOf(id, this.clock());
      pipeline = new Pipeline(
        id,
        this.settings,
        this.logger,
        {
          generationStarted: (stream, reason) => {
            this.generations.inc({ stream, reason });
          },
          handover: (stream, result, source) => {
            this.handovers.inc({ stream, result });
            if (result === "failed") {
              this.takeovers.forget(stream, source);
            }
          },
          layoutChanged: (stream, kind, run) => {
            this.layoutChanges.inc({ stream, kind, run });
          },
          layoutGap: (stream, ms) => {
            this.layoutGaps.observe({ stream }, ms / 1000);
          },
          sourceStarted: (stream, from, start) => {
            this.takeovers.started(stream, from, start);
          },
          sourceRefused: (stream, from, how) => {
            this.takeovers.refused(stream, from, how);
          },
          fullSegment: this.segmentsTo(playlists.external),
          originalSegment: this.segmentsTo(playlists.original),
        },
        { spawner: this.spawner, watchLiveEdge: this.watchLiveEdge, openSource: this.openSource },
      );
      this.pipelines.set(id, pipeline);
      // Every series of the stream starts at 0: Prometheus sees no increase in one that first comes with a value.
      for (const kind of LAYOUT_CHANGE_KINDS) {
        for (const run of ["new", "same"] as const) {
          this.layoutChanges.inc({ stream: id, kind, run }, 0);
        }
      }
      // Once for each stream: its pipeline is made again after every stop, and a histogram set to zero
      // again would wipe what it counted.
      if (!this.gapsFromZero.has(id)) {
        this.gapsFromZero.add(id);
        this.layoutGaps.zero({ stream: id });
      }
      this.takeovers.track(id);
      // Here and not with the stream's playlist for players outside the page, which there can be
      // before a pipeline: only a stream that had video can count a slate in its place.
      this.slates.inc({ stream: id }, 0);
    }
    // A standby that becomes the source: the pipeline reads it from now on, for ffmpeg. The
    // standby's reader reads on until the pipeline's has the stream, or until the engine turns the
    // pipeline away because the session takes one reader (see `StandbyTakeovers`): the pipeline
    // then opens the source again if its run fails before any video.
    const takeover = this.takeovers.opening(id, source, this.standbys.get(id)?.lend(source));
    try {
      await pipeline.start(source, handover, takeover ? REOPENS_AFTER_RELEASE : 0, stat);
    } catch (error) {
      this.takeovers.forget(id, source);
      throw error;
    }
    return pipeline.status();
  }

  /**
   * Reads exactly these standby sources of the stream from now on, leaving out any that ffmpeg
   * reads or is taking over (see `StandbyTakeovers`). Also before the stream has a pipeline: the
   * standbys of a stream that starts race its own start (the controller tells which one won by
   * starting the pipeline on it).
   */
  setStandbys(id: string, sources: readonly (string | StandbySource)[]): StandbyReaderStatus[] {
    const status = this.pipelines.get(id)?.status();
    const read = new Set([status?.source, status?.pendingSource, this.takeovers.taking(id)]);
    const wanted = sources
      .map((source) => (typeof source === "string" ? { source } : source))
      .filter(({ source }) => !read.has(source));
    let readers = this.standbys.get(id);
    if (readers === undefined) {
      if (wanted.length === 0) {
        return [];
      }
      readers = new StandbyReaders(this.logger.child({ stream: id }), this.standbySettings, {
        fetch,
        now: Date.now,
        liveEdge: { watch: this.watchLiveEdge, liveEdge: this.settings.liveEdge },
        decoder: this.decoder,
      });
      this.standbys.set(id, readers);
      // A stream can start from a standby, before it has a pipeline: that takeover counts from zero too.
      this.takeovers.track(id);
    }
    const result = readers.set(wanted);
    if (readers.size === 0) {
      this.standbys.delete(id);
    }
    return result;
  }

  /** The stream's standby readers; undefined while it has neither a pipeline nor a reader. */
  standbyStatus(id: string): StandbyReaderStatus[] | undefined {
    return this.standbys.get(id)?.status() ?? (this.pipelines.has(id) ? [] : undefined);
  }

  /**
   * Makes the slate (see `makeSlate`). Until it is there, and when it can't be made, the playlists
   * for players outside the page have the streams' own segments only.
   */
  async prepareSlate(run?: RunFfmpeg): Promise<void> {
    const { ffmpegPath, hlsDir, plan } = this.settings;
    try {
      this.slate = await makeSlate({ ffmpegPath, hlsDir, ...plan }, run);
      this.logger.info({ segments: this.slate.segments.length }, "slate ready");
    } catch (error) {
      this.logger.warn(
        { error: describeError(error) },
        "could not make the slate: players outside the page get no picture while a stream has no video",
      );
    }
  }

  /**
   * Hands a pipeline's segments on to a playlist for players outside the page, with one reading
   * of the clock for all the segments one look of the pipeline finds (they come with the same
   * `at`): the playlist tells by their time which came together.
   */
  private segmentsTo(playlist: ExternalPlaylist): OnSegment {
    let look: { at: number; now: number } | undefined;
    return (generation, segment, at) => {
      if (look?.at !== at) {
        look = { at, now: this.clock() };
      }
      playlist.add(generation, segment, look.now);
    };
  }

  /** One of the stream's playlists for players outside the page as it is now; undefined while it lists nothing. */
  async externalPlaylist(id: string, at?: number, name: ExternalName = "external"): Promise<string | undefined> {
    await this.pipelines.get(id)?.sync();
    const now = at ?? this.clock();
    const external = this.externalOf(id, now);
    external.askedAt = now;
    return external.playlists[name].render(now);
  }

  /** The file of a segment of the slate, by its name in a playlist. */
  slatePath(file: string): string | undefined {
    return slateFile(this.slate, file);
  }

  private externalOf(id: string, now: number): Externals {
    let external = this.externals.get(id);
    if (external === undefined) {
      for (const [stream, { askedAt }] of this.externals) {
        if (!this.pipelines.has(stream) && now - askedAt > UNASKED_EXTERNAL_MS) {
          this.externals.delete(stream);
        }
      }
      // Both go by the same rules: the output with the broadcast's own video keeps as many files
      // as the full output, and is started again like it when it writes none (see `StuckRuns`).
      const make = (): ExternalPlaylist =>
        new ExternalPlaylist({
          windowSize: this.settings.plan.playlistSize,
          filesKept: fullFilesKept(this.settings.plan.playlistSize, this.settings.plan.segmentSeconds),
          staleAfterMs: (this.settings.liveEdge ?? DEFAULT_LIVE_EDGE_SETTINGS).staleAfterMs,
          longestSegmentMs: (this.settings.stuck ?? DEFAULT_STUCK_LIMITS).fullOutputStallMs,
          slate: () => this.slate,
          onSlate: () => {
            this.slates.inc({ stream: id });
          },
        });
      external = { playlists: { external: make(), original: make() }, askedAt: now };
      this.externals.set(id, external);
    }
    return external;
  }

  async stop(id: string): Promise<boolean> {
    const pipeline = this.pipelines.get(id);
    this.pipelines.delete(id);
    this.externals.delete(id);
    this.takeovers.forget(id);
    this.standbys.get(id)?.closeAll();
    this.standbys.delete(id);
    if (pipeline === undefined) {
      return false;
    }
    const stopped = pipeline.stop().finally(() => {
      if (this.stopping.get(id) === stopped) {
        this.stopping.delete(id);
      }
    });
    this.stopping.set(id, stopped);
    await stopped;
    return true;
  }

  async stopAll(): Promise<void> {
    const streams = new Set([...this.pipelines.keys(), ...this.standbys.keys()]);
    await Promise.all(streams.values().map(async (id) => this.stop(id)));
  }

  /** Removes output left behind by a previous run (the HLS directory is a tmpfs volume). */
  async clean(): Promise<void> {
    await rm(this.settings.hlsDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function registerRoutes(service: Service, manager: PipelineManager): void {
  const { app } = service;

  app.get("/pipelines", () => manager.list());

  app.get("/pipelines/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const pipeline = params.success ? manager.get(params.data.id) : undefined;
    return pipeline === undefined ? reply.code(404).send({ error: "pipeline not found" }) : pipeline.status();
  });

  app.put("/pipelines/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = startBody.safeParse(request.body);
    const query = startQuery.safeParse(request.query);
    return params.success && body.success && query.success
      ? manager.start(params.data.id, body.data.source, query.data.handover === "true", body.data.stat)
      : reply.code(400).send({ error: "expected /pipelines/:id?handover=bool with { source, stat? }" });
  });

  app.get("/standbys/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const status = params.success ? manager.standbyStatus(params.data.id) : undefined;
    return status ?? reply.code(404).send({ error: "no pipeline and no standby readers" });
  });

  app.put("/standbys/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = standbysBody.safeParse(request.body);
    return params.success && body.success
      ? manager.setStandbys(params.data.id, body.data.sources)
      : reply.code(400).send({ error: "expected /standbys/:id with { sources }" });
  });

  app.delete("/pipelines/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    return params.success && (await manager.stop(params.data.id))
      ? reply.code(204).send()
      : reply.code(404).send({ error: "pipeline not found" });
  });

  app.get("/hls/:id/:variant/index.m3u8", async (request, reply) => {
    const { id, variant } = request.params as { id: string; variant: string };
    const external = idParams.safeParse({ id }).success
      ? EXTERNAL_PLAYLISTS.find((name) => name === variant)
      : undefined;
    const pipeline = manager.get(id);
    if (external === undefined && (pipeline === undefined || !VARIANTS.includes(variant as Variant))) {
      return reply.code(404).send({ error: "no such stream" });
    }
    const playlist =
      external === undefined
        ? await pipeline?.playlist(variant as Variant)
        : await manager.externalPlaylist(id, undefined, external);
    if (playlist === undefined) {
      return reply.code(404).send({ error: "no segments yet" });
    }
    return reply
      .header("content-type", "application/vnd.apple.mpegurl")
      .header("cache-control", "no-cache")
      .send(playlist);
  });

  app.get("/hls/:id/thumbnail.jpg", async (request, reply) => {
    const { id } = request.params as { id: string };
    const path = manager.get(id)?.thumbnailPath();
    return path === undefined
      ? reply.code(404).send({ error: "no thumbnail yet" })
      : reply.header("content-type", "image/jpeg").header("cache-control", "no-cache").send(createReadStream(path));
  });

  app.get(`/hls/:id/${SLATE_NAME}/:file`, async (request, reply) => {
    const { id, file = "" } = request.params as Partial<Record<string, string>>;
    const path = idParams.safeParse({ id }).success ? manager.slatePath(file) : undefined;
    if (path === undefined) {
      return reply.code(404).send({ error: "segment not found" });
    }
    return reply
      .header("content-type", "video/mp2t")
      .header("cache-control", "max-age=60")
      .send(createReadStream(path));
  });

  app.get("/hls/:id/:generation/:variant/:file", async (request, reply) => {
    const { id = "", generation = "", variant = "", file = "" } = request.params as Partial<Record<string, string>>;
    const path = manager.get(id)?.segmentPath(generation, variant, file);
    if (path === undefined) {
      return reply.code(404).send({ error: "segment not found" });
    }
    return reply
      .header("content-type", "video/mp2t")
      .header("cache-control", "max-age=60")
      .send(createReadStream(path));
  });
}
