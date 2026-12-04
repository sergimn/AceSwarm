import type { Counter } from "@prometheus-io/client";
import type { EngineSession, EngineStats } from "./acestream.ts";

/** The highest totals seen of a session, from the polls that had them (see `grown`). */
interface Totals {
  statUrl: string;
  downloaded: number | null;
  uploaded: number | null;
}

/**
 * What a session's total grew by since `before`. The engine's totals only grow during a session,
 * so a lower one is an older answer that came after a newer one (two polls can overlap while a step
 * takes long, see `StreamSupervisor.observe`): it counts nothing. Nor does one the engine left out,
 * now or before.
 */
function grown(now: number | null, before: number | null): number {
  return now === null || before === null ? 0 : Math.max(0, now - before);
}

/** The higher of two totals, either of which the engine may have left out. */
function highest(now: number | null, before: number | null): number | null {
  if (now === null) {
    return before;
  }
  return before === null ? now : Math.max(now, before);
}

/**
 * Counts the stream data that the session a stream plays from downloads from its peers and uploads
 * to them (`aceswarm_stream_session_bytes_total`), from the `downloaded` and `uploaded` totals of
 * its stats, which the engine keeps per session from the session's start. Each poll adds what they
 * grew by since the poll before.
 *
 * A session that the stream opened to play from and then played from (a start, or a move that
 * opened it) counts from its start: its first poll adds all its totals. Any other counts from its
 * first poll: one a previous run of the controller left, which that run counted, and a standby's,
 * which downloaded on its own path for a failover that had not come yet (standbys are not counted).
 * That includes the session a start opened on its own engine when a standby won the start (see
 * `StreamFailover.openRacing`), which that engine then kept as a standby, and one a failed move left
 * on the spare. A poll whose stats failed counts nothing; the next one counts what it missed. A
 * total lower than the highest one seen counts nothing either (see `grown`).
 */
export class SessionBytes {
  private readonly stream: string;
  private readonly counter: Counter<"stream" | "direction"> | undefined;
  /** The session the stream started to play from that it opened for that, until its first poll. */
  private fromStart: EngineSession | undefined;
  private last: Totals | undefined;

  constructor(stream: string, counter: Counter<"stream" | "direction"> | undefined) {
    this.stream = stream;
    this.counter = counter;
    // From zero: Prometheus sees no increase in a series that first shows up with a value.
    counter?.inc({ stream, direction: "down" }, 0);
    counter?.inc({ stream, direction: "up" }, 0);
  }

  /**
   * The stream plays from `session` now. `opened` when it opened the session to play from (a start,
   * or a move that opened it): its totals then count from its start. Otherwise (a previous run's, a
   * standby's, the spare's) they count from its first poll.
   */
  playing(session: EngineSession, opened: boolean): void {
    this.fromStart = opened ? session : undefined;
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
    const fromStart = previous === undefined && this.fromStart === session;
    if (previous === undefined) {
      // Its first poll: the mark is used, or about a session the stream no longer plays from.
      this.fromStart = undefined;
    }
    const before = previous ?? (fromStart ? { downloaded: 0, uploaded: 0 } : stats);
    const down = grown(stats.downloaded, before.downloaded);
    const up = grown(stats.uploaded, before.uploaded);
    this.counter?.inc({ stream: this.stream, direction: "down" }, down);
    this.counter?.inc({ stream: this.stream, direction: "up" }, up);
    this.last = {
      statUrl: session.statUrl,
      downloaded: highest(stats.downloaded, before.downloaded),
      uploaded: highest(stats.uploaded, before.uploaded),
    };
    const told = stats.uploaded !== null && before.uploaded !== null && (previous !== undefined || fromStart);
    return told ? { ...stats, uploadGrew: up > 0 } : stats;
  }
}
