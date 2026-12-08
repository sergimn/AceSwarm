import type { ActivityMode, ModeView } from "@aceswarm/shared/api-types";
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
}

export const DEFAULT_MODE_SETTINGS: ModeSettings = { hyperactiveAllowed: true, hyperactiveTimeoutMs: 600_000 };

export interface ActivityModesDeps {
  /** Keeps the mode, and when Hyperactive ends, across restarts. */
  store: SettingsStore;
  viewers: Pick<Viewers, "watchedWithin">;
  settings: ModeSettings;
  metrics?: ModeMetrics | undefined;
  logger: Logger;
  now?: () => number;
}

/**
 * The mode AceSwarm is in (see `ActivityMode`), and which streams run in full: an engine of their
 * own and a hot standby on each other path. In Hyperactive every stream does; in Normal only the
 * ones someone watches, while the others share one engine per path and have no standby. Each
 * stream's supervisor asks on every check, and moves its stream to the kind of engine it gets
 * (make-before-break, see `StreamEngines.moveToWanted`) and starts or drops its standbys.
 */
export class ActivityModes {
  private readonly deps: ActivityModesDeps;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly holdMs: number;
  /** The last of `start`, `request` and `check` (see `locked`). */
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: ActivityModesDeps) {
    this.deps = deps;
    this.logger = deps.logger.child({ component: "modes" });
    this.now = deps.now ?? Date.now;
    this.holdMs = deps.settings.watchedHoldMs ?? WATCHED_HOLD_MS;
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
   * its time ran out while the controller was down, or the admin no longer allows it.
   */
  async start(): Promise<void> {
    this.deps.metrics?.zero();
    await this.locked(async () => {
      const { mode, hyperactiveUntil } = this.deps.store.stored();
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

  /** Refuses a mode the admin doesn't allow (see `HyperactiveNotAllowedError`). */
  checkAllowed(mode: ActivityMode): void {
    if (mode === "hyperactive" && !this.deps.settings.hyperactiveAllowed) {
      throw new HyperactiveNotAllowedError();
    }
  }

  /** Asks for a mode. Hyperactive asked for again, while it is on, gets its whole time again. */
  async request(mode: ActivityMode): Promise<void> {
    this.checkAllowed(mode);
    await this.locked(async () => this.change(mode, mode === "hyperactive" ? this.deadline() : null, "asked"));
  }

  /** Every few seconds: Hyperactive goes back to Normal once nobody asked for it for its time. */
  async check(): Promise<void> {
    await this.locked(async () => this.expire());
  }

  /**
   * Runs `work` once the `start`, `request` or `check` before it is done, so that each decides from
   * what the one before saved: a check that read a deadline that ran out must not end Hyperactive
   * right after someone asked for it again, and a change must know which mode it changes from.
   */
  private async locked(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    await run;
  }

  /** Hyperactive becomes Normal once its time ran out, or the admin no longer allows it. */
  private async expire(): Promise<void> {
    const { mode, hyperactiveUntil } = this.deps.store.stored();
    if (mode !== "hyperactive") {
      return;
    }
    if (!this.deps.settings.hyperactiveAllowed) {
      await this.change("normal", null, "not-allowed");
    } else if (hyperactiveUntil !== null && this.now() >= hyperactiveUntil) {
      await this.change("normal", null, "timeout");
    }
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
    this.deps.metrics?.changes.inc({ from, to: mode, reason });
    const until = hyperactiveUntil === null ? undefined : new Date(hyperactiveUntil).toISOString();
    this.logger.info({ from, to: mode, reason, until }, "mode changed");
  }
}
