import type { PathView, StartHealthState } from "@aceswarm/shared/api-types";
import { Counter, Gauge, type Registry } from "@prometheus-io/client";

const STATES: readonly StartHealthState[] = ["ok", "suspect", "failing"];

/** Whether sessions start on each network path, and every try to open one (see `PathStartHealth`). */
export class PathStartMetrics {
  readonly opens: Counter<"path" | "result" | "by">;
  readonly lastOpen: Gauge<"path">;

  constructor(registry: Registry, paths: () => PathView[]) {
    const registers = [registry];
    this.opens = new Counter({
      name: "aceswarm_path_session_opens_total",
      help:
        "Tries to open an engine session, per network path of the engine, by result (opened, load-failed: " +
        "the engine could not load the content, other) and by what it was for (stream: a start or restart, " +
        "standby, move)",
      labelNames: ["path", "result", "by"],
      registers,
    });
    this.lastOpen = new Gauge({
      name: "aceswarm_path_last_session_open_timestamp_seconds",
      help: "When an engine session last opened on each network path; no value until one did since the controller started",
      labelNames: ["path"],
      registers,
    });
    new Gauge({
      name: "aceswarm_path_start_health",
      help:
        "Whether sessions start on each network path (1 for the current state): ok, suspect (one stream could " +
        "not load its content there while it loads on another path) or failing (several streams could not); " +
        "no value while the path is down",
      labelNames: ["path", "state"],
      registers,
      collect(this: Gauge<"path" | "state">) {
        this.reset();
        // A path that is down starts nothing, whatever the tries on it said.
        const up = paths().filter((path) => path.up);
        for (const path of up) {
          for (const state of STATES) {
            this.set({ path: path.id, state }, state === path.startHealth ? 1 : 0);
          }
        }
      },
    });
  }
}
