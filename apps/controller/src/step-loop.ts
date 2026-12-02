import type { Logger } from "@aceswarm/shared/logger";
import { waitAtMost } from "./playback.ts";
import { StepWatch } from "./step-watch.ts";

export interface StepLoopOptions {
  /** How long to wait between the end of one step and the start of the next. */
  delayMs: number;
  now: () => number;
  logger: Logger;
  /** One supervision step. A step that throws is logged, and the loop goes on. */
  step: () => Promise<void>;
  /** Brings what the stream shows up to date while a step takes long (see `StepWatch`). */
  observe: () => Promise<void>;
}

/**
 * Runs a stream's supervision steps one after another, `delayMs` apart, and has the stream
 * observed while one of them takes long.
 */
export class StepLoop {
  private readonly options: StepLoopOptions;
  private readonly watch: StepWatch;
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> = Promise.resolve();
  private active = false;
  private waitingForPrevious = false;

  constructor(options: StepLoopOptions) {
    this.options = options;
    this.watch = new StepWatch(options.delayMs, options.now, options.logger, options.observe);
  }

  get running(): boolean {
    return this.active;
  }

  /** True while the first step waits for `previous` (see `start`). */
  get waiting(): boolean {
    return this.waitingForPrevious;
  }

  /**
   * The first step runs at once, or, with `previous`, once that has settled (a failure of it is
   * ignored). `stop` waits for it too, so a loop stopped while it waits ends after `previous`.
   */
  start(previous?: Promise<void>): void {
    if (this.active) {
      return;
    }
    this.active = true;
    this.watch.start();
    if (previous === undefined) {
      this.schedule(0);
      return;
    }
    this.waitingForPrevious = true;
    this.current = previous
      .catch(() => undefined)
      .then(() => {
        this.waitingForPrevious = false;
        this.schedule(0);
      });
  }

  /**
   * No step starts after this. Waits at most `waitMs` for the one in progress, and for an
   * observation of it: a step can take minutes, and what it leaves the next run takes over.
   */
  async stop(waitMs: number): Promise<void> {
    this.active = false;
    clearTimeout(this.timer);
    const done = Promise.all([this.current, this.watch.stop()]).then(() => undefined);
    await waitAtMost(done, waitMs);
  }

  private schedule(delayMs: number): void {
    if (!this.active) {
      return;
    }
    this.timer = setTimeout(() => {
      this.current = this.watch
        .during(this.options.step)
        .catch((error: unknown) => {
          this.options.logger.error({ err: error }, "supervisor tick failed");
        })
        .finally(() => {
          this.schedule(this.options.delayMs);
        });
    }, delayMs);
  }
}
