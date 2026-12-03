/**
 * A stream's start while its own session opens, which its standbys on the other paths race (see
 * `StreamFailover.openRacing`). On a path that can't load the stream, the session takes long to
 * fail (the engine's lookup gives up after about 45 seconds for each kind of id), and a standby on
 * another path may deliver long before. The step that opens the session waits for that open, or
 * until what observes the stream meanwhile (see `StepWatch`) finds a standby hot, whichever comes
 * first.
 */
export class StartRace {
  /** The path the stream's own engine starts on. */
  readonly path: string;
  private wake: (() => void) | undefined;

  constructor(path: string) {
    this.path = path;
  }

  /** Waits until `opening` settles ("own"), or `standbyHot` is called ("standby"), whichever comes first. */
  async next(opening: Promise<unknown>): Promise<"own" | "standby"> {
    const { promise, resolve } = Promise.withResolvers<"standby">();
    this.wake = () => {
      resolve("standby");
    };
    const own = opening.then(() => "own" as const).catch(() => "own" as const);
    try {
      return await Promise.race([own, promise]);
    } finally {
      this.wake = undefined;
    }
  }

  /** Whether the start waits (see `next`): not while it starts from a standby, say. */
  get waiting(): boolean {
    return this.wake !== undefined;
  }

  /** A standby is hot: the start stops waiting for its own session. */
  standbyHot(): void {
    this.wake?.();
  }
}
