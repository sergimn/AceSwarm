import { ACTIVITY_MODES, type ActivityMode } from "@aceswarm/shared/api-types";
import { Counter, Gauge, type Registry } from "@prometheus-io/client";

/**
 * Why the mode changed: the UI or the API asked for it, its time was up (Hyperactive's, or Normal's
 * with nobody watching), the admin no longer allows the mode (Hyperactive, or Asleep with a
 * NORMAL_TIMEOUT of 0), or a player outside the page asked
 * for a stream's playlist while AceSwarm was asleep.
 */
export type ModeChangeReason = "asked" | "timeout" | "not-allowed" | "external-player";

/** Every change that can happen, by its reason. */
const POSSIBLE_CHANGES: readonly { from: ActivityMode; to: ActivityMode; reason: ModeChangeReason }[] = [
  { from: "hyperactive", to: "normal", reason: "asked" },
  { from: "hyperactive", to: "normal", reason: "timeout" },
  { from: "hyperactive", to: "normal", reason: "not-allowed" },
  { from: "normal", to: "hyperactive", reason: "asked" },
  { from: "normal", to: "asleep", reason: "timeout" },
  { from: "asleep", to: "normal", reason: "asked" },
  { from: "asleep", to: "normal", reason: "not-allowed" },
  { from: "asleep", to: "normal", reason: "external-player" },
  { from: "asleep", to: "hyperactive", reason: "asked" },
];

/** The mode AceSwarm is in, and its changes (see `ActivityModes`). */
export class ModeMetrics {
  readonly changes: Counter<"from" | "to" | "reason">;

  constructor(registry: Registry, mode: () => ActivityMode | undefined) {
    const registers = [registry];
    this.changes = new Counter({
      name: "aceswarm_mode_changes_total",
      help:
        "Changes of AceSwarm's mode (hyperactive, normal, asleep), from one to another, by reason (asked: from " +
        "the UI or the API, timeout: Hyperactive was not asked for again within HIPERACTIVE_TIMEOUT, or nobody " +
        "watched a stream in Normal for NORMAL_TIMEOUT, not-allowed: the controller started in a mode the admin no " +
        "longer allows, Hyperactive with ALLOW_HYPERACTIVE_MODE=false or Asleep with NORMAL_TIMEOUT=0, external-player: a player outside the page asked for a " +
        "stream's playlist while asleep)",
      labelNames: ["from", "to", "reason"],
      registers,
    });
    new Gauge({
      name: "aceswarm_mode",
      help:
        "AceSwarm's mode: 1 for the one it is in (hyperactive: every stream has an engine of its own and hot " +
        "standbys; normal: only the streams someone watches do, the others share one engine per network path; " +
        "asleep: no engine runs), 0 for the others",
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
    for (const change of POSSIBLE_CHANGES) {
      this.changes.inc(change, 0);
    }
  }
}
