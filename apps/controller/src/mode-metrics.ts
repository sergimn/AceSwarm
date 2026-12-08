import { ACTIVITY_MODES, type ActivityMode } from "@aceswarm/shared/api-types";
import { Counter, Gauge, type Registry } from "@prometheus-io/client";

/** Why the mode changed: the UI or the API asked for it, or Hyperactive's time was up, or the admin no longer allows it. */
export type ModeChangeReason = "asked" | "timeout" | "not-allowed";

export const MODE_CHANGE_REASONS: readonly ModeChangeReason[] = ["asked", "timeout", "not-allowed"];

/** The mode AceSwarm is in, and its changes (see `ActivityModes`). */
export class ModeMetrics {
  readonly changes: Counter<"from" | "to" | "reason">;

  constructor(registry: Registry, mode: () => ActivityMode | undefined) {
    const registers = [registry];
    this.changes = new Counter({
      name: "aceswarm_mode_changes_total",
      help:
        "Changes of AceSwarm's mode (hyperactive, normal), from one to another, by reason (asked: from the UI " +
        "or the API, timeout: Hyperactive was not asked for again within HIPERACTIVE_TIMEOUT, not-allowed: " +
        "the controller started in Hyperactive while ALLOW_HYPERACTIVE_MODE no longer allows it)",
      labelNames: ["from", "to", "reason"],
      registers,
    });
    new Gauge({
      name: "aceswarm_mode",
      help:
        "AceSwarm's mode: 1 for the one it is in (hyperactive: every stream has an engine of its own and hot " +
        "standbys; normal: only the streams someone watches do, the others share one engine per network path), " +
        "0 for the others",
      labelNames: ["mode"],
      registers,
      collect(this: Gauge<"mode">) {
        const current = mode();
        this.reset();
        if (current === undefined) {
          return;
        }
        for (const candidate of ACTIVITY_MODES) {
          this.set({ mode: candidate }, candidate === current ? 1 : 0);
        }
      },
    });
  }

  /** The changes that can happen at zero, so that the first one shows as an increase. */
  zero(): void {
    for (const reason of MODE_CHANGE_REASONS) {
      this.changes.inc({ from: "hyperactive", to: "normal", reason }, 0);
    }
    this.changes.inc({ from: "normal", to: "hyperactive", reason: "asked" }, 0);
  }
}
