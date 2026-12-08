import type { PathStatus, PathStrategyName } from "@aceswarm/shared/api-types";
import type { SessionOpens } from "./session-opens.ts";
import type { StreamEnginesDeps } from "./stream-engines.ts";

export interface SupervisorSettings {
  tickMs: number;
  stallAfterMs: number;
  startupGraceMs: number;
  recoveryBaseDelayMs: number;
  recoveryMaxDelayMs: number;
  /**
   * The first wait between tries while the broadcast sends nothing new (stale source); it doubles
   * up to `recoveryMaxDelayMs`. 30 s when not given.
   */
  staleSourceRetryMs?: number;
  handoverTimeoutMs: number;
  pathStrategy: PathStrategyName;
  pathMinDwellMs: number;
}

/** What a supervisor needs: its stream's engines' needs (see `StreamEngines`), and these. */
export interface SupervisorDeps extends StreamEnginesDeps {
  settings: SupervisorSettings;
  /** Latest network path status from the gateway (empty when it is unreachable). */
  paths: () => PathStatus[];
  /** Whether the network policy lets engines use a path (the direct path is off with WireGuard only). */
  pathAllowed?: (path: string) => boolean;
  /** Number of running streams per path. */
  pathLoad: () => ReadonlyMap<string, number>;
  /** Records every try to open a session, per network path (shared by every stream). */
  opens?: SessionOpens;
  /** Whether the canary checks a path that does not start streams (see `PathCanary.canCheck`). */
  canaryChecks?: (path: string) => boolean;
  /**
   * Whether the stream shares its path's engine with the other streams there, rather than have one
   * of its own (the mode decides, see `ActivityModes.runsInFull`, and it can change at any time).
   */
  sharedEngines?: () => boolean;
  /** Whether the stream keeps hot standbys on the other paths (the mode decides, as above). */
  hotStandby?: () => boolean;
  /** The favourite path, or null for none (the setting can change at any time). */
  favouritePath?: () => string | null;
  /** Number of players showing this stream: pages that show it full screen, and players outside the page. */
  viewers?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
