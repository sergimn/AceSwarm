import type { Counter } from "@prometheus-io/client";
import type { EngineSession, EngineStats } from "./acestream.ts";

/** A session's totals at the last poll that had them. */
interface Totals {
  statUrl: string;
  downloaded: number | null;
  uploaded: number | null;
}

/**
 * What a session's total grew by since `before`. A total lower than before was started over by
 * the engine, so all of it is new. One the engine left out, now or before, counts nothing.
 */
function grown(now: number | null, before: number | null): number {
  if (now === null || before === null) {
    return 0;
  }
  return now >= before ? now - before : now;
}

/**
 * Counts the stream data that the session a stream plays from downloads from its peers and uploads
 * to them (`aceswarm_stream_session_bytes_total`), from the `downloaded` and `uploaded` totals of
 * its stats, which the engine keeps per session from the session's start. Each poll adds what they
 * grew by since the poll before.
 *
 * A session that the stream opened to play from (its start, or a move) counts from its start: its
 * first poll adds all its totals. Any other counts from its first poll: one a previous run of the
 * controller left, which that run counted, and a standby's, which downloaded on its own path for a
 * failover that had not come yet (standbys are not counted). A poll whose stats failed counts
 * nothing; the next one counts what it missed.
 */
export class SessionBytes {
  private readonly stream: string;
  private readonly counter: Counter<"stream" | "direction"> | undefined;
  /** The sessions the stream opened to play from: their totals count from their start. */
  private readonly own = new WeakSet<EngineSession>();
  private last: Totals | undefined;

  constructor(stream: string, counter: Counter<"stream" | "direction"> | undefined) {
    this.stream = stream;
    this.counter = counter;
    // From zero: Prometheus sees no increase in a series that first shows up with a value.
    counter?.inc({ stream, direction: "down" }, 0);
    counter?.inc({ stream, direction: "up" }, 0);
  }

  /** The stream opened `session` to play from, not for a standby: its totals count from its start. */
  opened(session: EngineSession): void {
    this.own.add(session);
  }

  /**
   * A poll of the session the stream plays from: counts what its totals grew by, and returns its
   * stats with whether it uploaded since the poll before (`uploadGrew`), when that can be told.
   */
  saw(session: EngineSession, stats: EngineStats | undefined): EngineStats | undefined {
    if (stats === undefined) {
      return undefined;
    }
    const previous = this.last?.statUrl === session.statUrl ? this.last : undefined;
    const fromStart = previous === undefined && this.own.has(session);
    const before = previous ?? (fromStart ? { downloaded: 0, uploaded: 0 } : stats);
    const down = grown(stats.downloaded, before.downloaded);
    const up = grown(stats.uploaded, before.uploaded);
    this.counter?.inc({ stream: this.stream, direction: "down" }, down);
    this.counter?.inc({ stream: this.stream, direction: "up" }, up);
    this.last = {
      statUrl: session.statUrl,
      downloaded: stats.downloaded ?? before.downloaded,
      uploaded: stats.uploaded ?? before.uploaded,
    };
    const told = stats.uploaded !== null && before.uploaded !== null && (previous !== undefined || fromStart);
    return told ? { ...stats, uploadGrew: up > 0 } : stats;
  }
}
