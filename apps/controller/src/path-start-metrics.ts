import type { PathView, StartHealthState } from "@aceswarm/shared/api-types";
import { Counter, Gauge, Histogram, type Registry } from "@prometheus-io/client";
import type { OpenResult, OpenVia } from "./path-start-health.ts";
import type { OpenBy } from "./session-opens.ts";

const STATES: readonly StartHealthState[] = ["ok", "suspect", "failing", "known-only"];
const RESULTS: readonly OpenResult[] = ["opened", "load-failed", "other"];
const PURPOSES: readonly OpenBy[] = ["stream", "standby", "move", "canary"];
const VIAS: readonly OpenVia[] = ["id", "kept-file"];

/** Whether sessions start on each network path, and every try to open one (see `PathStartHealth`). */
export class PathStartMetrics {
  readonly opens: Counter<"path" | "result" | "by" | "via">;
  /** How long each of those tries took. */
  readonly openSeconds: Histogram<"path" | "result" | "via">;
  readonly lastOpen: Gauge<"path">;
  /** The canary engine's checks (see `PathCanary`). */
  readonly canaryRuns: Counter<"path" | "result">;

  constructor(registry: Registry, paths: () => PathView[]) {
    const registers = [registry];
    this.opens = new Counter({
      name: "aceswarm_path_session_opens_total",
      help:
        "Tries to open an engine session, per network path of the engine, by result (opened, load-failed: " +
        "the engine could not load the content, other) and by what it was for (stream: a start or restart, " +
        "standby, move, canary: a canary engine's check of the path) and by how it was asked for (id: by the " +
        "stream's content ID or infohash, which the engine looks up; kept-file: from the stream's kept " +
        "transport file, which needs no lookup)",
      labelNames: ["path", "result", "by", "via"],
      registers,
    });
    this.openSeconds = new Histogram({
      name: "aceswarm_path_session_open_seconds",
      help:
        "How long each try to open an engine session took, from the request to the engine's answer, per " +
        "network path of the engine, by result and by how it was asked for (as aceswarm_path_session_opens_total); " +
        "a try by identifier that tried both kinds of id is one try, timed over both",
      labelNames: ["path", "result", "via"],
      // A tenth of a second to three minutes, with bounds on either side of the times a blocked
      // lookup takes: an engine answers after about 45 s per kind of id (or at once when the lookup's
      // servers refuse it), and a request times out after 90 s per kind.
      buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 40, 50, 60, 80, 100, 120, 180],
      registers,
    });
    this.canaryRuns = new Counter({
      name: "aceswarm_path_canary_runs_total",
      help:
        "Checks of a network path that may not start streams by a canary engine of its own, by result " +
        "(opened, load-failed: the engine could not load the content, not-run: no stream played on another " +
        "path to compare with, error: anything else, such as an engine that didn't start)",
      labelNames: ["path", "result"],
      registers,
    });
    this.lastOpen = new Gauge({
      name: "aceswarm_path_last_session_open_timestamp_seconds",
      help:
        "When an engine session last opened on each network path, by a stream's identifier, on an engine that " +
        "had to load its content; no value until one did since the controller started",
      labelNames: ["path"],
      registers,
    });
    new Gauge({
      name: "aceswarm_path_start_health",
      help:
        "Whether sessions start on each network path (1 for the current state): ok, suspect (one stream could " +
        "not load its content there while it loads on another path), failing (several streams could not, or " +
        "a canary engine could not) or known-only (they could not, but a stream played there from its kept " +
        "transport file, so streams that have one start there); " +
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

  /**
   * Starts the counts of the tries on a path at zero, before its first try: Prometheus sees no
   * increase in a series that first shows up with a value, and the first failed try on a path is
   * often the one that matters.
   */
  countFromZero(path: string): void {
    for (const result of RESULTS) {
      for (const via of VIAS) {
        this.openSeconds.zero({ path, result, via });
        for (const by of PURPOSES) {
          this.opens.inc({ path, result, by, via }, 0);
        }
      }
    }
  }
}
