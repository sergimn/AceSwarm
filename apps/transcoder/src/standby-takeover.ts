import type { Logger } from "@aceswarm/shared/logger";
import { Counter, Histogram, type Registry } from "@prometheus-io/client";
import { pcrAhead } from "./pcr.ts";
import type { SourceStart } from "./source-reader.ts";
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
   * reader, and below zero, the pipeline got that much of it again. Null when either reader saw no
   * clock, or they saw it on different PIDs.
   */
  streamJumpMs: number | null;
  /** How many times the engine refused the pipeline's reader before it served it (see `SourceStart`). */
  refusals: number;
}

/** What the change of reader cost, from what the standby's reader last got and how the pipeline's began. */
export function measureTakeover(trail: StandbyTrail, start: SourceStart): Takeover {
  const { lastBytesAt } = trail;
  const before = start.pcr === undefined ? undefined : trail.lastPcr(start.pcr.pid);
  return {
    gapMs: lastBytesAt === undefined ? null : Math.max(0, start.at - lastBytesAt),
    streamJumpMs: start.pcr === undefined || before === undefined ? null : Math.round(pcrAhead(start.pcr.ms, before)),
    refusals: start.refusals,
  };
}

/** From a change of reader that lost nothing to one that waited out several refusals and reopens. */
const BUCKETS = [0.1, 0.25, 0.5, 1, 1.5, 2, 3, 5, 8, 13, 20, 30];

/**
 * Tells what each takeover of a standby's session cost (see `Takeover`), in the log and in the
 * metrics: a failover or a move to a standby is as quick as this lets it be.
 */
export class StandbyTakeovers {
  readonly gaps: Histogram<"stream">;
  readonly lost: Histogram<"stream">;
  readonly refusals: Counter<"stream">;
  /** The source each stream's pipeline is taking over from a standby's reader, until its stream comes. */
  private readonly pending = new Map<string, { source: string; trail: StandbyTrail }>();
  private readonly logger: Logger;

  constructor(logger: Logger, registers: Registry[] = []) {
    this.logger = logger;
    const takeover =
      "When the stream's pipeline took a hot standby's session over from the standby's reader (a failover or " +
      "a move to that standby)";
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
        `${takeover}, how much of the broadcast reached no reader, by the broadcast's own clock: from the last ` +
        "of it the standby's reader got to the first of it the pipeline got. 0 when the pipeline began where " +
        "the standby's reader ended, or before",
      labelNames: ["stream"],
      buckets: BUCKETS,
      registers,
    });
    this.refusals = new Counter({
      name: "aceswarm_pipeline_standby_takeover_refusals_total",
      help:
        "Times an engine refused the stream's pipeline as the reader of a hot standby's session that it was " +
        "taking over from the standby's reader: the engine answered with text instead of video (\"failed to " +
        'seek"), as it does while it counts another reader of the broadcast. The pipeline asks again a second later',
      labelNames: ["stream"],
      registers,
    });
  }

  /** The stream has a pipeline: its series start at 0, since Prometheus sees no increase in one that first comes with a value. */
  track(stream: string): void {
    this.gaps.zero({ stream });
    this.lost.zero({ stream });
    this.refusals.inc({ stream }, 0);
  }

  /**
   * The stream's pipeline opens `source` from now on, which a standby's reader read until now
   * (`trail`), or which had no such reader.
   */
  opening(stream: string, source: string, trail: StandbyTrail | undefined): void {
    if (trail === undefined) {
      this.pending.delete(stream);
    } else {
      this.pending.set(stream, { source, trail });
    }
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
    const takeover = measureTakeover(pending.trail, start);
    this.logger.info({ stream, ...takeover }, "took over a standby's session");
    if (takeover.gapMs !== null) {
      this.gaps.observe({ stream }, takeover.gapMs / 1000);
    }
    if (takeover.streamJumpMs !== null) {
      this.lost.observe({ stream }, Math.max(0, takeover.streamJumpMs) / 1000);
    }
    this.refusals.inc({ stream }, takeover.refusals);
    return takeover;
  }

  /** The stream stopped. */
  forget(stream: string): void {
    this.pending.delete(stream);
  }
}
