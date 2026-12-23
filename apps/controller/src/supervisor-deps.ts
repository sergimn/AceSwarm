import type { PathStatus, PathStrategyName } from "@aceswarm/shared/api-types";
import type { SessionOpens } from "./session-opens.ts";
import type { StreamEnginesDeps } from "./stream-engines.ts";

/**
 * How long a stream that took over its own engine after a controller restart runs in full by
 * default (see `SupervisorDeps.inFullAfterRestartMs`): as long as a page's report counts with the
 * default VIEWER_PING_SECONDS.
 */
export const IN_FULL_AFTER_RESTART_MS = 150_000;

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
export interface SupervisorDeps extends Omit<StreamEnginesDeps, "inFull"> {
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
  /**
   * Whether the page's player asked for the stream's full playlist moments ago (see
   * `Viewers.pagePlays`). A hidden page reports nobody watching, so the stream gives up its own
   * engine and standbys, but its player plays on: the transcoder keeps re-encoding for it.
   */
  pagePlays?: () => boolean;
  /**
   * How long a stream that took over its own engine at its first start (after a controller restart)
   * runs in full, whatever the mode says: the restart forgot who watched it, and this gives their
   * players time to report again (see `Viewers.timeoutMs`). `IN_FULL_AFTER_RESTART_MS` by default.
   */
  inFullAfterRestartMs?: number;
  /** The favourite path, or null for none (the setting can change at any time). */
  favouritePath?: () => string | null;
  /** Number of players showing this stream: pages that show it full screen, and players outside the page. */
  viewers?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
