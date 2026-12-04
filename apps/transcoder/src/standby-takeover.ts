import type { Logger } from "@aceswarm/shared/logger";
import { Counter, Histogram, type Registry } from "@prometheus-io/client";
import { pcrAhead } from "./pcr.ts";
import type { SourceRefusal, SourceStart } from "./source-reader.ts";
import type { StandbyTrail } from "./standby-readers.ts";

/**
 * What it cost to change the reader of a standby's session: from the standby's own reader, which
 * throws the data away, to the pipeline's, which feeds ffmpeg.
 */
export interface Takeover {
  /**
   * How long no reader got anything of the session, in ms: from the standby reader's last bytes to
   * the pipeline's first. Null when the standby's reader never got any.
   */
  gapMs: number | null;
  /**
   * How far in the broadcast the pipeline's first data is from the standby reader's last, in ms of
   * the broadcast's own clock (see `pcrOf`): above zero, that much of the broadcast reached no
   * reader, and below zero, the pipeline got that much of it again. It is known to the nearest
   * PCR, which a broadcast sends every 40 to 100 ms. Null when either reader saw no clock, when
   * they saw it on different PIDs, or when the two are further apart than `MAX_JUMP_MS`.
   */
  streamJumpMs: number | null;
  /**
   * How many times the engine answered the pipeline's reader with text in place of video before it
   * served it (`SourceRefusal` `text`): the reader asked again each time.
   */
  textAnswers: number;
  /**
   * How many times a reader of the pipeline ended without a byte of the stream before one got it
   * (`SourceRefusal` `failed`): each cost the ffmpeg run it was for, and the pipeline opened the
   * source again.
   */
  failedOpens: number;
}

/**
 * Two readings of the broadcast's clock further apart than this say nothing of each other: the
 * clock started over between them, as when the broadcaster's encoder starts again.
 */
const MAX_JUMP_MS = 60_000;

/** What the change of reader cost in time and in broadcast, from what the standby's reader last got and how the pipeline's began. */
export function measureTakeover(trail: StandbyTrail, start: SourceStart): Pick<Takeover, "gapMs" | "streamJumpMs"> {
  const { lastBytesAt } = trail;
  const before = start.pcr === undefined ? undefined : trail.lastPcr(start.pcr.pid);
  const jump = start.pcr === undefined || before === undefined ? undefined : Math.round(pcrAhead(start.pcr.ms, before));
  return {
    gapMs: lastBytesAt === undefined ? null : Math.max(0, start.at - lastBytesAt),
    streamJumpMs: jump === undefined || Math.abs(jump) > MAX_JUMP_MS ? null : jump,
  };
}

/** From a change of reader that lost nothing to one that waited out several refusals and reopens. */
const BUCKETS = [0.1, 0.25, 0.5, 1, 1.5, 2, 3, 5, 8, 13, 20, 30];
/** Every way an engine turns a reader away (see `SourceRefusal`). */
const REFUSALS = ["text", "failed"] as const satisfies readonly SourceRefusal[];

/** A takeover that waits for the pipeline's reader to get the stream. */
interface Pending {
  source: string;
  trail: StandbyTrail;
  textAnswers: number;
  failedOpens: number;
}

/**
 * Tells what each takeover of a standby's session cost (see `Takeover`), in the log and in the
 * metrics: a failover, a move or a start from a standby is as quick as this lets it be.
 */
export class StandbyTakeovers {
  readonly gaps: Histogram<"stream">;
  readonly lost: Histogram<"stream">;
  readonly refusals: Counter<"stream" | "how">;
  /** The source each stream's pipeline is taking over from a standby's reader, until its stream comes. */
  private readonly pending = new Map<string, Pending>();
  /** The streams whose series began at 0 (see `track`). */
  private readonly tracked = new Set<string>();
  private readonly logger: Logger;

  constructor(logger: Logger, registers: Registry[] = []) {
    this.logger = logger;
    const takeover =
      "When the stream's pipeline took a hot standby's session over from the standby's reader (a failover, a " +
      "move to that standby, or a start from it)";
    this.gaps = new Histogram({
      name: "aceswarm_pipeline_standby_takeover_gap_seconds",
      help: `${takeover}, how long no reader got anything of the session: from the standby reader's last bytes to the pipeline's first`,
      labelNames: ["stream"],
      buckets: BUCKETS,
      registers,
    });
    this.lost = new Histogram({
      name: "aceswarm_pipeline_standby_takeover_lost_seconds",
      help:
        `${takeover}, how much of the broadcast reached no reader of that session, by the broadcast's own ` +
        "clock: from the last of it the standby's reader got to the first of it the pipeline got, to the " +
        "nearest clock reference (they come 40 to 100 ms apart). 0 when the pipeline began before where the " +
        "standby's reader ended",
      labelNames: ["stream"],
      buckets: BUCKETS,
      registers,
    });
    this.refusals = new Counter({
      name: "aceswarm_pipeline_standby_takeover_refusals_total",
      help:
        "Times an engine turned the stream's pipeline away as the reader of a hot standby's session that it " +
        "was taking over from the standby's reader, as engines do while they count another reader of the " +
        'broadcast, by how (text: it answered with a short text in place of video, "failed to seek", and the ' +
        "reader asked again a second later; failed: the reader ended without a byte of the stream, as when " +
        "the engine's answer is one the HTTP client rejects, which cost an ffmpeg run before the pipeline " +
        "opened the source again)",
      labelNames: ["stream", "how"],
      registers,
    });
  }

  /**
   * The stream has standbys or a pipeline: its series start at 0, since Prometheus sees no increase
   * in one that first comes with a value. Once for each stream: a stream's standbys come and go
   * (the only one goes with each takeover), and setting a histogram to zero again would wipe what
   * it counted.
   */
  track(stream: string): void {
    if (this.tracked.has(stream)) {
      return;
    }
    this.tracked.add(stream);
    this.gaps.zero({ stream });
    this.lost.zero({ stream });
    for (const how of REFUSALS) {
      this.refusals.inc({ stream, how }, 0);
    }
  }

  /**
   * The stream's pipeline opens `source` from now on, which a standby's reader read until now
   * (`trail`), or which had no such reader.
   */
  opening(stream: string, source: string, trail: StandbyTrail | undefined): void {
    if (trail === undefined) {
      this.pending.delete(stream);
    } else {
      this.pending.set(stream, { source, trail, textAnswers: 0, failedOpens: 0 });
    }
  }

  /** The engine turned a reader of the stream's pipeline away from `source`: it counts when a takeover waits for it. */
  refused(stream: string, source: string, how: SourceRefusal): void {
    const pending = this.pending.get(stream);
    if (pending?.source !== source) {
      return;
    }
    if (how === "text") {
      pending.textAnswers += 1;
    } else {
      pending.failedOpens += 1;
    }
    this.refusals.inc({ stream, how });
  }

  /**
   * The engine's stream began to come for the stream's pipeline, from `source`. Returns what the
   * takeover cost when this ends one; a source that is opened again later is no takeover.
   */
  started(stream: string, source: string, start: SourceStart): Takeover | undefined {
    const pending = this.pending.get(stream);
    if (pending?.source !== source) {
      return undefined;
    }
    this.pending.delete(stream);
    const { textAnswers, failedOpens } = pending;
    const takeover = { ...measureTakeover(pending.trail, start), textAnswers, failedOpens };
    this.logger.info({ stream, ...takeover }, "took over a standby's session");
    if (takeover.gapMs !== null) {
      this.gaps.observe({ stream }, takeover.gapMs / 1000);
    }
    if (takeover.streamJumpMs !== null) {
      this.lost.observe({ stream }, Math.max(0, takeover.streamJumpMs) / 1000);
    }
    return takeover;
  }

  /** The stream stopped. */
  forget(stream: string): void {
    this.pending.delete(stream);
  }
}
