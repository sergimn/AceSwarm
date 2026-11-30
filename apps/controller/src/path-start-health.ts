import type { StartHealthState } from "@aceswarm/shared/api-types";

/**
 * How a try to open a session ended: the engine opened it, the engine answered that it could not
 * load the content (what an engine answers when its content lookup is blocked), or anything else
 * (an engine that doesn't answer, a timeout), which says nothing about the path.
 */
export type OpenResult = "opened" | "load-failed" | "other";

/**
 * How a session was asked for: by the stream's identifier (its content ID or infohash), which the
 * engine looks up, or from the stream's kept transport file, which needs no lookup.
 */
export type OpenVia = "id" | "kept-file";

/** The path can't start a stream that has no kept transport file: its engines can't look the content up there. */
export function lookupFails(state: StartHealthState): boolean {
  return state === "failing" || state === "known-only";
}

/** One try to open a session of a stream on an engine that uses a path. */
export interface OpenAttempt {
  stream: string;
  path: string;
  result: OpenResult;
  /** When the try began and when it ended. */
  startedAt: number;
  endedAt: number;
  /** The path the stream plays from as the try ends, or null while it doesn't play. */
  playingOn: string | null;
  /** How the session was asked for; by the stream's identifier when not said. */
  via?: OpenVia;
  /**
   * The try settles it: if the content does not load here while the stream loads elsewhere, the
   * path fails at once, without a second stream. A canary engine's last try is (see `PathCanary`).
   */
  decisive?: boolean;
}

export interface StartHealth {
  state: StartHealthState;
  /**
   * When the path got into this state: when the try that put it there ended, also for a failure
   * held until its stream loaded elsewhere. Null while nothing was ever held against it.
   */
  since: number | null;
  /** Why it is not `ok`, in words; null while it is. */
  reason: string | null;
}

export interface StartHealthChange {
  path: string;
  from: StartHealthState;
  to: StartHealthState;
  /** What changed it, in words. */
  why: string;
  /** The streams whose failed tries are held against the path. */
  streams: string[];
}

export interface PathStartHealthOptions {
  /** How far apart a stream's failure on one path and its open on another may be (see `PathStartHealth`). */
  windowMs?: number;
  /** Told of each change of a path's state. */
  onChange?: (change: StartHealthChange) => void;
}

/** A failed try that may yet count against its path, by when it ended. */
interface Failure {
  stream: string;
  path: string;
  at: number;
  decisive: boolean;
}

interface PathLedger {
  state: StartHealthState;
  since: number | null;
  reason: string | null;
  /** The last failed try of each stream that counts against the path, by when it ended. */
  blamed: Map<string, number>;
  /** The gateway says the path is down: nothing counts against it meanwhile. */
  down: boolean;
  /** When the path came back up: a try that began before says nothing about the path as it is now. */
  upSince: number;
  /** When a session last opened here: a try that ended before no longer counts against the path. */
  openedAt: number;
  /** When a session last opened here from a kept transport file, since the path was last `ok`. */
  keptFileAt: number;
}

const OK: StartHealth = { state: "ok", since: null, reason: null };

const REASONS = {
  suspect: "one stream could not load its content here, while it loads on another path",
  failing: "several streams could not load their content here, while they load on other paths",
  checked: "a canary engine could not load a stream's content here, while it loads on another path",
  knownOnly:
    "streams could not load their content here, while they load on other paths, but sessions open here " +
    "from a stream's kept transport file: streams that have one start here",
} as const;

/**
 * Whether sessions start on each network path, from every try to open one there, of any stream
 * and for any purpose. A path can answer its probes and carry peers while the engines' content
 * lookup is blocked on it: streams that play there play on, and no new session opens.
 *
 * Only an engine's answer that it could not load the content counts against a path, and only when
 * the same stream loads on another path: it plays from one as the try ends, or it opened a session
 * on one within the window before or after. A stream whose source is gone fails on every path, and
 * that is not the path's doing. One such stream makes the path `suspect`; two of them within the
 * window make it `failing`, and so does a decisive try (a canary engine's). A session that opens on
 * the path makes it `ok` again, from any state.
 *
 * A session opened from a stream's kept transport file needs no lookup, so it doesn't make the path
 * `ok`, and its failure counts for nothing. It shows that streams with such a file start there: a
 * path that would be `failing` is `known-only` instead, until a session opens there by a stream's
 * identifier, or the path goes down.
 * Nothing counts while the gateway says the path is down, and a path that comes back up starts `ok`.
 */
export class PathStartHealth {
  private readonly windowMs: number;
  private readonly onChange: ((change: StartHealthChange) => void) | undefined;
  private readonly paths = new Map<string, PathLedger>();
  /** Failed tries of streams that were not seen to load elsewhere, until the window passes. */
  private held: Failure[] = [];
  /** When each stream last opened a session on each path, until the window passes. */
  private readonly opened = new Map<string, Map<string, number>>();

  constructor(options: PathStartHealthOptions = {}) {
    this.windowMs = options.windowMs ?? 120_000;
    this.onChange = options.onChange;
  }

  /** What is known of a path; `ok` for one nothing was recorded on. */
  get(path: string): StartHealth {
    const ledger = this.paths.get(path);
    return ledger === undefined ? OK : { state: ledger.state, since: ledger.since, reason: ledger.reason };
  }

  /**
   * Takes the gateway's paths as it last reported them. A path that is down, or gone, loses what
   * was held against it: engines on a path that is down can't load content either, and their
   * streams open elsewhere meanwhile.
   */
  observe(paths: readonly { id: string; up: boolean }[], now: number): void {
    for (const { id, up } of paths) {
      const ledger = this.ledger(id);
      if (!up) {
        this.clear(id, ledger, now, "the path went down");
        ledger.down = true;
      } else if (ledger.down) {
        ledger.down = false;
        ledger.upSince = now;
      }
    }
    for (const [id, ledger] of this.paths) {
      if (paths.every((path) => path.id !== id)) {
        this.clear(id, ledger, now, "the path is gone");
        this.paths.delete(id);
      }
    }
  }

  record(attempt: OpenAttempt): void {
    const { stream, path, result, endedAt: at } = attempt;
    this.forget(at);
    if (attempt.via === "kept-file") {
      if (result === "opened") {
        this.keptFileOpened(path, at);
      }
      return;
    }
    if (result === "other") {
      return;
    }
    const ledger = this.ledger(path);
    if (result === "opened") {
      ledger.openedAt = at;
      this.clear(path, ledger, at, "a session opened here");
      this.opensOf(stream).set(path, at);
      // What the stream failed to load on other paths lately is now theirs: it loads here.
      const elsewhere = (failure: Failure): boolean => failure.stream === stream && failure.path !== path;
      const blamed = this.held.filter((failure) => elsewhere(failure));
      this.held = this.held.filter((failure) => !elsewhere(failure));
      for (const failure of blamed) {
        this.blame(failure);
      }
      return;
    }
    if (ledger.down || attempt.startedAt < ledger.upSince) {
      return;
    }
    const failure = { stream, path, at, decisive: attempt.decisive === true };
    if (this.loadsElsewhere(attempt)) {
      this.blame(failure);
    } else {
      this.held.push(failure);
    }
  }

  private ledger(path: string): PathLedger {
    let ledger = this.paths.get(path);
    if (ledger === undefined) {
      ledger = {
        state: "ok",
        since: null,
        reason: null,
        blamed: new Map(),
        down: false,
        upSince: -Infinity,
        openedAt: -Infinity,
        keptFileAt: -Infinity,
      };
      this.paths.set(path, ledger);
    }
    return ledger;
  }

  private opensOf(stream: string): Map<string, number> {
    let opens = this.opened.get(stream);
    if (opens === undefined) {
      opens = new Map();
      this.opened.set(stream, opens);
    }
    return opens;
  }

  /** The stream plays from another path, or opened a session on one within the window before. */
  private loadsElsewhere(attempt: OpenAttempt): boolean {
    if (attempt.playingOn !== null && attempt.playingOn !== attempt.path) {
      return true;
    }
    const opens = this.opened.get(attempt.stream);
    return opens?.keys().some((path) => path !== attempt.path) === true;
  }

  /** A session opened on the path from a stream's kept transport file. */
  private keptFileOpened(path: string, at: number): void {
    const ledger = this.ledger(path);
    if (ledger.down) {
      return;
    }
    ledger.keptFileAt = at;
    if (ledger.state === "failing") {
      this.set(path, ledger, "known-only", at, "a session opened here from a kept transport file", REASONS.knownOnly);
    }
  }

  /** Holds a failed try against its path, unless the path was down or opened a session since. */
  private blame(failure: Failure): void {
    const ledger = this.ledger(failure.path);
    if (ledger.down || failure.at <= ledger.openedAt) {
      return;
    }
    ledger.blamed.set(failure.stream, Math.max(failure.at, ledger.blamed.get(failure.stream) ?? -Infinity));
    // Only tries within the window of the newest one add up.
    const newest = Math.max(...ledger.blamed.values());
    for (const [stream, at] of ledger.blamed) {
      if (newest - at > this.windowMs) {
        ledger.blamed.delete(stream);
      }
    }
    const several = ledger.blamed.size > 1;
    let state: StartHealthState = several || failure.decisive || lookupFails(ledger.state) ? "failing" : "suspect";
    let reason: string = REASONS.suspect;
    if (state === "failing" && ledger.keptFileAt > -Infinity) {
      state = "known-only";
      reason = REASONS.knownOnly;
    } else if (state === "failing") {
      reason = failure.decisive && !several ? REASONS.checked : REASONS.failing;
    }
    const why = `stream ${failure.stream} could not load its content here${failure.decisive ? " (canary)" : ""}`;
    this.set(failure.path, ledger, state, failure.at, why, reason);
  }

  /** Drops what is held against a path, which is `ok` again. */
  private clear(path: string, ledger: PathLedger, now: number, why: string): void {
    this.held = this.held.filter((failure) => failure.path !== path);
    this.set(path, ledger, "ok", now, why, null);
    ledger.blamed.clear();
    ledger.keptFileAt = -Infinity;
  }

  private set(
    path: string,
    ledger: PathLedger,
    state: StartHealthState,
    now: number,
    why: string,
    reason: string | null,
  ): void {
    if (ledger.state === state) {
      return;
    }
    const change = { path, from: ledger.state, to: state, why, streams: ledger.blamed.keys().toArray() };
    ledger.state = state;
    ledger.since = now;
    ledger.reason = reason;
    this.onChange?.(change);
  }

  /** Forgets the failed tries and the opens that are older than the window. */
  private forget(now: number): void {
    this.held = this.held.filter((failure) => now - failure.at <= this.windowMs);
    for (const [stream, opens] of this.opened) {
      for (const [path, at] of opens) {
        if (now - at > this.windowMs) {
          opens.delete(path);
        }
      }
      if (opens.size === 0) {
        this.opened.delete(stream);
      }
    }
  }
}
