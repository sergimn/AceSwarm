import type { StandbyReaderStatus, StandbySource } from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import type { TranscoderClient } from "./clients.ts";
import type { StandbyEngine } from "./standby-engine.ts";
import { bySource, learnFromReaders, openSessions } from "./standby-view.ts";

/**
 * The transcoder's readers of a stream's standby sessions (see `StreamStandbys`): which sessions it
 * reads, and when each last brought data.
 */
export class StandbyReaderSync {
  private readonly streamId: string;
  private readonly transcoder: TranscoderClient;
  private readonly logger: Logger;
  /** The stream's standbys, by path. */
  private readonly standbys: ReadonlyMap<string, StandbyEngine>;
  /** The transcoder told when each standby last got data, on the last sync. */
  private told = false;
  /**
   * The sources the transcoder was last told to read; unknown at first, so that the first sync
   * also stops readers a previous run of the controller left.
   */
  private sources: string[] | undefined;

  constructor(
    deps: { streamId: string; transcoder: TranscoderClient; logger: Logger },
    standbys: ReadonlyMap<string, StandbyEngine>,
  ) {
    this.streamId = deps.streamId;
    this.transcoder = deps.transcoder;
    this.logger = deps.logger;
    this.standbys = standbys;
  }

  /** Whether the transcoder told when each standby last got data, on the last sync. */
  get synced(): boolean {
    return this.told;
  }

  /** The transcoder stopped every reader of the stream's: none counts as hot until the next sync. */
  stopped(): void {
    this.told = false;
  }

  /** Has the transcoder read every open standby session, and learns when each one last brought data. */
  async sync(): Promise<void> {
    const open = openSessions(this.standbys);
    const sessions = bySource(open);
    // With its stat URL, only data that comes while its live edge moves counts.
    const stats: StandbySource[] = open.map(({ session }) => ({ source: session.playbackUrl, stat: session.statUrl }));
    const sources = sessions.keys().toArray();
    this.told = false;
    if (sources.length === 0 && this.sources?.length === 0) {
      return;
    }
    let status: StandbyReaderStatus[] | undefined;
    try {
      status = await this.transcoder.setStandbys(this.streamId, stats);
    } catch (error) {
      this.logger.debug({ err: describeError(error) }, "could not reach the transcoder for the standbys");
      return;
    }
    this.told = status !== undefined;
    // A transcoder that reads standbys only for a stream with a pipeline reads nothing without one.
    this.sources = status === undefined ? [] : sources;
    learnFromReaders(sessions, status ?? []);
  }

  /** Learns when each standby last brought data, without changing what the transcoder reads. */
  async refresh(): Promise<void> {
    const sessions = bySource(openSessions(this.standbys));
    try {
      const readers = await this.transcoder.standbyStatus(this.streamId);
      learnFromReaders(sessions, readers ?? []);
    } catch (error) {
      this.logger.debug({ err: describeError(error) }, "could not reach the transcoder for the standbys");
    }
  }
}
