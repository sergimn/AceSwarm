import type { Logger } from "@aceswarm/shared/logger";
import { Counter, Histogram, type Registry } from "@prometheus-io/client";
import { pcrAhead } from "./pcr.ts";
import type { SourceStart } from "./source-reader.ts";
import type { LentReader, StandbyTrail } from "./standby-readers.ts";

/**
 * What it cost to change the reader of a standby's session: from the standby's own reader, which
 * throws the data away, to the pipeline's, which feeds ffmpeg.
 */
export interface Takeover {
  /**
   * How long no reader got anything of the session at the change, in ms: from the standby reader's
   * last bytes to the pipeline's first, and 0 when the standby's reader still read then. Null when
   * the standby's reader never got any.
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
}

/**
 * Two readings of the broadcast's clock further apart than this say nothing of each other: the
 * clock started over between them, as when the broadcaster's encoder starts again.
 */
const MAX_JUMP_MS = 60_000;

/** What the change of reader cost in time and in broadcast, from what the standby's reader last got and how the pipeline's began. */
export function measureTakeover(trail: StandbyTrail, start: SourceStart): Takeover {
  const { lastBytesAt } = trail;
  const before = start.pcr === undefined ? undefined : trail.lastPcr(start.pcr.pid);
  const jump = start.pcr === undefined || before === undefined ? undefined : Math.round(pcrAhead(start.pcr.ms, before));
  // A reader that still reads has the same data on its way: when its last bytes came says nothing.
  const gap = lastBytesAt === undefined ? null : Math.max(0, start.at - lastBytesAt);
  return {
    gapMs: gap !== null && trail.reading ? 0 : gap,
    streamJumpMs: jump === undefined || Math.abs(jump) > MAX_JUMP_MS ? null : jump,
  };
}

/** From a change of reader that lost nothing to one whose standby had stopped reading long before. */
const BUCKETS = [0.1, 0.25, 0.5, 1, 1.5, 2, 3, 5, 8, 13, 20, 30];

/** A takeover that waits for the pipeline's reader to get the stream. */
interface Pending {
  source: string;
  /** The standby's reader, which reads on until then. */
  reader: LentReader;
}

/**
 * Changes the reader of a standby's session that a stream's pipeline takes over, and tells what
 * each takeover cost (see `Takeover`), in the log and in the metrics: a failover, a move or a
 * start from a standby is as quick as this lets it be.
 *
 * The standby's reader reads on while the pipeline's connects, so that the session is never
 * without a reader, and stops once the pipeline's has the stream. That takes a session opened for
 * several readers, as the controller opens every one (see `AcestreamClient.startSession`).
 */
export class StandbyTakeovers {
  readonly count: Counter<"stream">;
  readonly gaps: Histogram<"stream">;
  readonly lost: Histogram<"stream">;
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
    this.count = new Counter({
      name: "aceswarm_pipeline_standby_takeovers_total",
      help:
        "Times the stream's pipeline took a hot standby's session over from the standby's reader (a failover, " +
        "a move to that standby, or a start from it)",
      labelNames: ["stream"],
      registers,
    });
    this.gaps = new Histogram({
      name: "aceswarm_pipeline_standby_takeover_gap_seconds",
      help:
        `${takeover}, how long no reader got anything of the session: from the standby reader's last bytes ` +
        "to the pipeline's first. 0 when the standby's reader still read then",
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
    this.count.inc({ stream }, 0);
  }

  /**
   * The stream's pipeline opens `source` from now on. With `reader`, a standby's reader had it
   * until now, and reads on for the takeover. One that began before goes on when the pipeline opens
   * the same source once more.
   */
  opening(stream: string, source: string, reader: LentReader | undefined): void {
    if (reader === undefined && this.pending.get(stream)?.source === source) {
      return;
    }
    this.forget(stream);
    if (reader !== undefined) {
      this.pending.set(stream, { source, reader });
    }
  }

  /** The source the stream's pipeline is taking over, whose standby reader is no longer the standbys' own. */
  taking(stream: string): string | undefined {
    return this.pending.get(stream)?.source;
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
    const takeover = measureTakeover(pending.reader.trail(), start);
    void pending.reader.close();
    this.logger.info({ stream, ...takeover }, "took over a standby's session");
    this.count.inc({ stream });
    if (takeover.gapMs !== null) {
      this.gaps.observe({ stream }, takeover.gapMs / 1000);
    }
    if (takeover.streamJumpMs !== null) {
      this.lost.observe({ stream }, Math.max(0, takeover.streamJumpMs) / 1000);
    }
    return takeover;
  }

  /**
   * The stream's pipeline no longer opens the source it was taking over (`source`, or whichever it
   * was): the stream stopped, the handover to it failed, its run ended before anything came, or it
   * goes to another. The standby's reader stops.
   */
  forget(stream: string, source?: string): void {
    const pending = this.pending.get(stream);
    if (pending === undefined || (source !== undefined && pending.source !== source)) {
      return;
    }
    this.pending.delete(stream);
    void pending.reader.close();
  }
}
