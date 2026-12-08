import type { Logger } from "@aceswarm/shared/logger";
import { waitAtMost } from "./playback.ts";
import type { StreamSupervisor } from "./supervisor.ts";

/**
 * The runs of streams being torn down (a stream disabled or removed, or AceSwarm fallen asleep), by
 * stream id. Tearing down removes every engine, session and pipeline of the stream by its id, so a
 * stream that starts again does so only once its previous run is gone (see `StreamSupervisor.start`).
 */
export class Teardowns {
  private readonly runs = new Map<string, Promise<void>>();
  private readonly logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  /** The teardown of the stream's previous run, while it is going. */
  get(id: string): Promise<void> | undefined {
    return this.runs.get(id);
  }

  has(id: string): boolean {
    return this.runs.has(id);
  }

  /** Waits for the stream's teardown, if one is going, but no longer than `ms`. */
  async wait(id: string, ms: number): Promise<void> {
    const run = this.runs.get(id);
    if (run !== undefined) {
      await waitAtMost(run, ms);
    }
  }

  /** Waits for every teardown going now, but no longer than `ms`. */
  async waitAll(ms: number): Promise<void> {
    await waitAtMost(
      Promise.all(this.runs.values()).then(() => undefined),
      ms,
    );
  }

  /**
   * Stops a stream's supervisor for good in the background, removing its engines, session and
   * pipeline once the step in progress is done. The stream's id stays here until then.
   */
  stop(id: string, supervisor: StreamSupervisor): void {
    const done: Promise<void> = supervisor
      .stop(true)
      .catch((error: unknown) => {
        this.logger.warn({ err: error, stream: id }, "could not stop the stream's previous run");
      })
      .finally(() => {
        if (this.runs.get(id) === done) {
          this.runs.delete(id);
        }
      });
    this.runs.set(id, done);
  }
}
