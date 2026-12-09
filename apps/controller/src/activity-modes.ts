import type { ActivityMode, ModeView, RequestableMode } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import type { ModeChangeReason, ModeMetrics } from "./mode-metrics.ts";
import type { SettingsStore } from "./settings-store.ts";
import type { Viewers } from "./viewers.ts";

/**
 * How long a stream keeps running in full in Normal after its last viewer left: someone who goes
 * back to the grid and opens it again, or flips between streams, finds it as it was, and the
 * stream doesn't move to the shared engine and back meanwhile.
 */
export const WATCHED_HOLD_MS = 60_000;

/** Hyperactive was asked for while the admin doesn't allow it (ALLOW_HYPERACTIVE_MODE). */
export class HyperactiveNotAllowedError extends Error {
  constructor() {
    super("Hyperactive mode is turned off on this server (ALLOW_HYPERACTIVE_MODE).");
    this.name = "HyperactiveNotAllowedError";
  }
}

/** What the admin set in `.env` about the modes. */
export interface ModeSettings {
  /** The UI and the API may turn Hyperactive on (ALLOW_HYPERACTIVE_MODE). */
  hyperactiveAllowed: boolean;
  /** How long Hyperactive lasts after it was last asked for (HIPERACTIVE_TIMEOUT); 0 never ends it. */
  hyperactiveTimeoutMs: number;
  /** How long a stream runs in full after its last viewer left (`WATCHED_HOLD_MS` by default; tests shorten it). */
  watchedHoldMs?: number;
  /**
   * How long Normal lasts with nobody watching any stream before AceSwarm falls asleep
   * (NORMAL_TIMEOUT); 0 never does. 20 minutes when not given.
   */
  normalTimeoutMs?: number;
}

/** NORMAL_TIMEOUT's default: 20 minutes. */
const DEFAULT_NORMAL_TIMEOUT_MS = 1_200_000;

export const DEFAULT_MODE_SETTINGS: ModeSettings = {
  hyperactiveAllowed: true,
  hyperactiveTimeoutMs: 600_000,
  normalTimeoutMs: DEFAULT_NORMAL_TIMEOUT_MS,
};

/** Why AceSwarm wakes up (see `ActivityModes.wake`): the page's Wake up, or a player outside the page. */
export type WakeReason = "asked" | "external-player";

export interface ActivityModesDeps {
  /** Keeps the mode, and when Hyperactive ends, across restarts. */
  store: SettingsStore;
  viewers: Pick<Viewers, "watchedWithin" | "lastWatched">;
  settings: ModeSettings;
  /** Called after every change of mode, once it is saved: the orchestrator stops or starts the streams. */
  changed?: (from: ActivityMode, to: ActivityMode) => void;
  metrics?: ModeMetrics | undefined;
  logger: Logger;
  now?: () => number;
  /**
   * A clock that only goes forward, for Normal's time (`performance.now` by default): the wall clock
   * may jump, as when a Raspberry Pi with no battery for its clock sets it once it boots.
   */
  monotonic?: () => number;
}

/**
 * The mode AceSwarm is in (see `ActivityMode`), and which streams run in full: an engine of their
 * own and a hot standby on each other path. In Hyperactive every stream does; in Normal only the
 * ones someone watches, while the others share one engine per path and have no standby. Each
 * stream's supervisor asks on every check, and moves its stream to the kind of engine it gets
 * (make-before-break, see `StreamEngines.moveToWanted`) and starts or drops its standbys. Asleep,
 * no stream runs at all: the orchestrator stops every stream when AceSwarm falls asleep, and starts
 * them again when it wakes up (see `changed`).
 */
export class ActivityModes {
  private readonly deps: ActivityModesDeps;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly monotonic: () => number;
  /**
   * Where Normal's time counts from, on the monotonic clock: when someone last watched a stream, but
   * never before AceSwarm last woke up or left Hyperactive (or the controller started).
   */
  private idleSince: number;
  /** The last `Viewers.lastWatched` that `idleFor` took in: each is moved to the monotonic clock once. */
  private watchedSeen: number | undefined;
  /** The last of `start`, `request`, `wake` and `check` (see `locked`). */
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: ActivityModesDeps) {
    this.deps = deps;
    this.logger = deps.logger.child({ component: "modes" });
    this.now = deps.now ?? Date.now;
    this.holdMs = deps.settings.watchedHoldMs ?? WATCHED_HOLD_MS;
    this.monotonic = deps.monotonic ?? (() => performance.now());
    this.idleSince = this.monotonic();
  }

  get mode(): ActivityMode {
    return this.deps.store.mode;
  }

  view(): ModeView {
    return { mode: this.mode, hyperactiveAllowed: this.deps.settings.hyperactiveAllowed };
  }

  /** Whether the stream runs in full: an engine of its own and hot standbys, rather than a place on its path's shared engine. */
  runsInFull(stream: string): boolean {
    return this.mode === "hyperactive" || this.deps.viewers.watchedWithin(stream, this.holdMs);
  }

  /**
   * Takes up the mode the settings file kept, once it is loaded: Hyperactive goes on with the time
   * it had left, at most HIPERACTIVE_TIMEOUT (which may be shorter or 0 now), and becomes Normal if
   * its time ran out while the controller was down, or the admin no longer allows it. Asleep stays
   * asleep, unless NORMAL_TIMEOUT is 0 now, which keeps AceSwarm awake. Normal gets its whole
   * NORMAL_TIMEOUT again.
   */
  async start(): Promise<void> {
    this.deps.metrics?.zero();
    this.idleSince = this.monotonic();
    await this.locked(async () => {
      const { mode, hyperactiveUntil } = this.deps.store.stored();
      if (mode === "asleep" && this.normalTimeoutMs === 0) {
        await this.change("normal", null, "not-allowed");
      }
      if (mode !== "hyperactive") {
        return;
      }
      const until = this.deadline();
      const later = until === null || hyperactiveUntil === null || hyperactiveUntil > until;
      if (until !== hyperactiveUntil && later) {
        await this.deps.store.update({ hyperactiveUntil: until });
      }
      await this.expire();
    });
  }

  /**
   * Normal's time starts over: the orchestrator calls this once the streams are launched, as a
   * start that took longer than NORMAL_TIMEOUT (an engine image pulled on a slow link) must not put
   * AceSwarm to sleep at its first check.
   */
  restartIdleTime(): void {
    this.idleSince = this.monotonic();
  }

  /** Refuses a mode the admin doesn't allow (see `HyperactiveNotAllowedError`). */
  checkAllowed(mode: RequestableMode): void {
    if (mode === "hyperactive" && !this.deps.settings.hyperactiveAllowed) {
      throw new HyperactiveNotAllowedError();
    }
  }

  /**
   * Asks for a mode. Hyperactive asked for again, while it is on, gets its whole time again. Either
   * wakes AceSwarm up.
   */
  async request(mode: RequestableMode): Promise<void> {
    this.checkAllowed(mode);
    await this.locked(async () => this.change(mode, mode === "hyperactive" ? this.deadline() : null, "asked"));
  }

  /**
   * Wakes AceSwarm up into Normal, if it is asleep, for `reason`; `before` runs first then, in turn
   * with the checks (the player that wakes it counts as a viewer before the streams start). Returns
   * true when it was asleep.
   */
  async wake(reason: WakeReason, before?: () => void): Promise<boolean> {
    let woke = false;
    await this.locked(async () => {
      if (this.mode !== "asleep") {
        return;
      }
      before?.();
      await this.change("normal", null, reason);
      woke = true;
    });
    return woke;
  }

  /**
   * Every few seconds: Hyperactive goes back to Normal once nobody asked for it for its time, and
   * Normal falls asleep once nobody watched any stream for its time.
   */
  async check(): Promise<void> {
    await this.locked(async () => this.expire());
  }

  /**
   * Runs `work` once the `start`, `request`, `wake` or `check` before it is done, so that each decides from
   * what the one before saved: a check that read a deadline that ran out must not end Hyperactive
   * right after someone asked for it again, and a change must know which mode it changes from.
   */
  private async locked(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    await run;
  }

  /**
   * Hyperactive becomes Normal once its time ran out, or the admin no longer allows it. Normal
   * becomes Asleep once nobody watched any stream for NORMAL_TIMEOUT, counted from when it last
   * woke up or left Hyperactive at the earliest.
   */
  private async expire(): Promise<void> {
    const { mode, hyperactiveUntil } = this.deps.store.stored();
    if (mode === "normal") {
      const timeoutMs = this.normalTimeoutMs;
      if (timeoutMs > 0 && this.idleFor() >= timeoutMs) {
        await this.change("asleep", null, "timeout");
      }
      return;
    }
    if (mode !== "hyperactive") {
      return;
    }
    if (!this.deps.settings.hyperactiveAllowed) {
      await this.change("normal", null, "not-allowed");
    } else if (hyperactiveUntil !== null && this.now() >= hyperactiveUntil) {
      await this.change("normal", null, "timeout");
    }
  }

  /**
   * How long nobody watched any stream, on the monotonic clock. The viewers say when on the wall
   * clock (`Viewers.lastWatched`, now while someone watches): each new answer is taken in as how
   * long ago that was, so that a jump of the wall clock afterwards doesn't count as time nobody
   * watched.
   */
  private idleFor(): number {
    const watched = this.deps.viewers.lastWatched();
    if (watched !== undefined && watched !== this.watchedSeen) {
      this.watchedSeen = watched;
      this.idleSince = Math.max(this.idleSince, this.monotonic() - Math.max(0, this.now() - watched));
    }
    return this.monotonic() - this.idleSince;
  }

  private get normalTimeoutMs(): number {
    return this.deps.settings.normalTimeoutMs ?? DEFAULT_NORMAL_TIMEOUT_MS;
  }

  /** When Hyperactive asked for now ends; null when it doesn't by itself. */
  private deadline(): number | null {
    const timeoutMs = this.deps.settings.hyperactiveTimeoutMs;
    return timeoutMs === 0 ? null : this.now() + timeoutMs;
  }

  private async change(mode: ActivityMode, hyperactiveUntil: number | null, reason: ModeChangeReason): Promise<void> {
    const from = this.mode;
    await this.deps.store.update({ mode, hyperactiveUntil });
    if (from === mode) {
      return;
    }
    if (mode !== "asleep") {
      this.idleSince = this.monotonic();
    }
    this.deps.metrics?.changes.inc({ from, to: mode, reason });
    const until = hyperactiveUntil === null ? undefined : new Date(hyperactiveUntil).toISOString();
    this.logger.info({ from, to: mode, reason, until }, "mode changed");
    this.deps.changed?.(from, mode);
  }
}
