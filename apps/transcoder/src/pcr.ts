/** The base of a PCR counts in 90 kHz ticks. */
const TICKS_PER_MS = 90;
/** The base has 33 bits, so the clock starts over about every 26.5 hours. */
const WRAP_MS = 2 ** 33 / TICKS_PER_MS;

/** The PID of the MPEG-TS packet at `at`. */
function pidOf(data: Uint8Array, at: number): number {
  return (((data[at + 1] ?? 0) & 0x1f) << 8) | (data[at + 2] ?? 0);
}

/**
 * The program clock reference (PCR) of the MPEG-TS packet at `at`, in milliseconds of the
 * broadcast's own clock, when the packet carries one. A broadcast sends it several times a second,
 * on one of its PIDs: it is what tells where in the broadcast a piece of the stream is, whoever
 * reads it and whenever. Only its base counts here (the extension adds under a tick).
 */
export function pcrOf(data: Uint8Array, at: number): number | undefined {
  const hasAdaptationField = ((data[at + 3] ?? 0) & 0x20) !== 0;
  // An adaptation field with a PCR has its flags and the six bytes of the PCR.
  if (!hasAdaptationField || (data[at + 4] ?? 0) < 7 || ((data[at + 5] ?? 0) & 0x10) === 0) {
    return undefined;
  }
  // Not a shift for the first byte: it would leave the 32 bits a shift works on.
  const base =
    (data[at + 6] ?? 0) * 0x2_00_00_00 +
    ((data[at + 7] ?? 0) << 17) +
    ((data[at + 8] ?? 0) << 9) +
    ((data[at + 9] ?? 0) << 1) +
    ((data[at + 10] ?? 0) >> 7);
  return base / TICKS_PER_MS;
}

/**
 * How far `later` is ahead of `earlier` on the broadcast's clock, in ms: negative when it is
 * behind. Two readings are taken to be less than half a turn of the clock apart, so one from
 * before the clock started over and one from after it still compare.
 */
export function pcrAhead(later: number, earlier: number): number {
  const turn = (((later - earlier) % WRAP_MS) + WRAP_MS) % WRAP_MS;
  return turn > WRAP_MS / 2 ? turn - WRAP_MS : turn;
}

/** A PCR and the PID it came on. */
export interface PcrReading {
  pid: number;
  ms: number;
}

/** The first PCR among the packets a reader walks (a visitor for `TsPackets.push`). */
export class FirstPcr {
  reading: PcrReading | undefined;

  readonly packet = (data: Uint8Array, at: number): void => {
    if (this.reading !== undefined) {
      return;
    }
    const ms = pcrOf(data, at);
    if (ms !== undefined) {
      this.reading = { pid: pidOf(data, at), ms };
    }
  };
}

/**
 * The last PCR of each PID among the packets a reader walks (a visitor for `TsPackets.push`). By
 * PID, because a stream can carry several programs, each with a clock of its own.
 */
export class LastPcrs {
  private readonly byPid = new Map<number, number>();

  readonly packet = (data: Uint8Array, at: number): void => {
    const ms = pcrOf(data, at);
    if (ms !== undefined) {
      this.byPid.set(pidOf(data, at), ms);
    }
  };

  /** The last PCR that came on `pid`, if one did. */
  on(pid: number): number | undefined {
    return this.byPid.get(pid);
  }
}
