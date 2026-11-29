import { pesStart, tsDiff, type PacketParts } from "./es-headers.ts";
import { formatOf, isAudio, videoCodecOf, type Layout } from "./ts-tables.ts";

/**
 * How much of the broadcast an audio track that a run only copies along may send nothing of before
 * the run goes on without it: 5 seconds, in 90 kHz ticks. It is half of what ffmpeg takes for a
 * break (see `QuietTracks`), so that what the stream loses on its way while a track is quiet
 * doesn't take the track's own timestamps past that.
 */
export const QUIET_TICKS = 450_000;
/** The longest step in the leading stream's timestamps that counts as the broadcast going on, not as a jump in it: 1 second. */
const STEP_TICKS = 90_000;

interface Track {
  /** How much of the broadcast the run had got when the track last sent. */
  heard: number;
  out: boolean;
}

/**
 * Leaves an audio track that a run only copies along (see `fullAudio` in `ffmpeg-args.ts`) out of
 * the run for good once it sent nothing for `QUIET_TICKS` of the broadcast.
 *
 * ffmpeg takes a step of more than 10 seconds in one stream's timestamps for a break in the whole
 * input, and moves every stream's timestamps by it. A track that was quiet for longer than that
 * while the others went on has such a step when it is back, and the others then have the same
 * step the other way with their next packet: ffmpeg moves its timestamps back and forth with every
 * packet, for as long as the run lasts. Each time that lands on an AC-3 or E-AC-3 packet it is off
 * by one audio frame, so the output's video comes a few percent short of its own time (50 frames
 * in 1.9 seconds, measured), and the page's player stops every few seconds to wait for it. A run
 * that never gets the track again has none of that: its copy of the track ends where the track
 * went quiet, and the stream's next run has the track again.
 *
 * The time is the broadcast's own, by the timestamps of the stream that leads the run: its first
 * video stream, or its first audio stream where it has no video. A stretch that the stream lost
 * on its way is a jump in that stream's timestamps too, and counts as no time at all: every track
 * misses it alike, and ffmpeg takes that as one break. The video and the first audio stream are
 * never left out: the run's outputs are made of them.
 *
 * Only where the tables tell which stream is the first audio stream ffmpeg takes: one program
 * whose streams are each video or what ffmpeg takes for audio from the tables alone (see
 * `isAudio`). Anywhere else nothing is left out: taking another stream for the first one would
 * leave the page without sound.
 */
export class QuietTracks {
  private readonly lead: number | undefined;
  private readonly tracks = new Map<number, Track>();
  /** The leading stream's last timestamp, and how much of the broadcast the run got by it, in ticks. */
  private last: number | undefined;
  private played = 0;

  constructor(layout: Layout) {
    const [program] = layout.programs;
    const streams =
      layout.programs.length === 1 ? (program?.streams ?? []).filter((entry) => formatOf(entry) !== undefined) : [];
    const video = streams.find((entry) => videoCodecOf(entry) !== undefined);
    const audio = streams.filter((entry) => videoCodecOf(entry) === undefined);
    if (audio.some((entry) => !isAudio(entry))) {
      return;
    }
    this.lead = (video ?? audio[0])?.pid;
    for (const entry of audio.slice(1)) {
      this.tracks.set(entry.pid, { heard: 0, out: false });
    }
  }

  /**
   * Whether the run's ffmpeg gets this packet (the 188 bytes at `at`, with the timestamps it would
   * get them with), on the PID it knows the stream by: false for a track that is left out.
   */
  takes(pid: number, data: Uint8Array, at: number, parts: PacketParts): boolean {
    const track = this.tracks.get(pid);
    if (track !== undefined) {
      track.out ||= this.played - track.heard > QUIET_TICKS;
      track.heard = this.played;
      return !track.out;
    }
    const pes = pid === this.lead && parts.unitStart ? pesStart(data, at, parts) : undefined;
    const time = pes?.dts ?? pes?.pts;
    if (time !== undefined) {
      const step = this.last === undefined ? 0 : tsDiff(time, this.last);
      this.played += step > 0 && step < STEP_TICKS ? step : 0;
      this.last = time;
    }
    return true;
  }
}
