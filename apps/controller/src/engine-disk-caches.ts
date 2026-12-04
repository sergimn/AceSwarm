import type { EngineDiskCache } from "./acestream.ts";

/**
 * How long what an engine said of its cache counts: several of a stream's polls (TICK_MS, 2 s by
 * default), so that a poll or two without the figures leaves no gap, while an engine no stream
 * polls any more (it became a standby, or went) soon has none.
 */
export const DISK_CACHE_FRESH_MS = 30_000;

/**
 * What each engine last said of its cache, from the stat answers of the sessions streams play
 * from (see `StreamEngines.poll`), for the metrics only. The engine gives the figures only there,
 * so an engine that no stream plays from (a hot standby, a kept engine, the canary) has none.
 */
export class EngineDiskCaches {
  private readonly now: () => number;
  /** By container name, with when it was said. */
  private readonly said = new Map<string, { cache: EngineDiskCache; at: number }>();

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** What a stat answer of a session on this engine said; one without the figures changes nothing. */
  saw(engine: string, cache: EngineDiskCache | undefined): void {
    const now = this.now();
    for (const [name, { at }] of this.said) {
      if (now - at > DISK_CACHE_FRESH_MS) {
        this.said.delete(name);
      }
    }
    if (cache !== undefined) {
      this.said.set(engine, { cache, at: now });
    }
  }

  /** What the engine last said, within `DISK_CACHE_FRESH_MS`; undefined otherwise. */
  of(engine: string): EngineDiskCache | undefined {
    const said = this.said.get(engine);
    return said === undefined || this.now() - said.at > DISK_CACHE_FRESH_MS ? undefined : said.cache;
  }
}
