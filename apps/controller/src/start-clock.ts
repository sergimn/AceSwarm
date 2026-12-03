import type { PipelineStatus } from "@aceswarm/shared/api-types";
import type { ControllerMetrics } from "./metrics.ts";

/** Where a stream's first video came from: its own session, or a hot standby it moved to (see `StartClock`). */
export type StartFrom = "own" | "standby";

/**
 * Times a stream's start, from its supervisor's first check (the stream was added or enabled, or
 * the controller started) until the transcoder's first frame, into `aceswarm_stream_start_seconds`
 * by where that frame came from. Only the first video of a supervisor counts: what follows is
 * recovery. A stream that a previous run of the controller left playing, and that this run took
 * over, did not start: its ffmpeg began before.
 */
export class StartClock {
  private readonly metrics: Pick<ControllerMetrics, "streamStarts">;
  private from: StartFrom = "own";
  private timed = false;

  constructor(metrics: Pick<ControllerMetrics, "streamStarts">) {
    this.metrics = metrics;
  }

  /** The stream plays from a standby's engine now: it started from it, failed over or moved to it. */
  movedToStandby(): void {
    this.from = "standby";
  }

  /** The stream's pipeline at a check of a supervisor that began at `startedAt`: its first frame ends the start. */
  saw(pipeline: PipelineStatus | undefined, startedAt: number): void {
    if (this.timed || pipeline?.lastFrameAt === null || pipeline?.lastFrameAt === undefined) {
      return;
    }
    this.timed = true;
    if (Date.parse(pipeline.startedAt) < startedAt) {
      return;
    }
    const seconds = Math.max(0, Date.parse(pipeline.lastFrameAt) - startedAt) / 1000;
    this.metrics.streamStarts.observe({ from: this.from }, seconds);
  }
}
