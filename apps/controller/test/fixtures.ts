/** What the tests of the streams, their engines and the orchestrator set where it doesn't matter to them. */

import type { ModeSettings } from "../src/activity-modes.ts";
import type { OrchestratorDeps } from "../src/orchestrator-deps.ts";
import type { StandbySettings } from "../src/standby.ts";
import type { SupervisorSettings } from "../src/supervisor.ts";

export const SUPERVISOR_SETTINGS: SupervisorSettings = {
  tickMs: 1000,
  stallAfterMs: 20_000,
  startupGraceMs: 60_000,
  recoveryBaseDelayMs: 1000,
  recoveryMaxDelayMs: 60_000,
  staleSourceRetryMs: 30_000,
  handoverTimeoutMs: 30_000,
  pathStrategy: "sticky-best",
  pathMinDwellMs: 300_000,
};

export const STANDBY_SETTINGS: StandbySettings = {
  maxPaths: 0,
  failoverAfterMs: 8000,
  favouriteAfterMs: 20_000,
  warmupMs: 90_000,
  hotWithinMs: 10_000,
  downGraceMs: 120_000,
  policy: { baseDelayMs: 5000, maxDelayMs: 300_000 },
};

export const MODE_SETTINGS: ModeSettings = {
  hyperactiveAllowed: true,
  hyperactiveTimeoutMs: 600_000,
  normalTimeoutMs: 1_200_000,
};

/** The admin's settings for an orchestrator, without the canary. */
export const ORCHESTRATOR_SETTINGS = {
  settings: SUPERVISOR_SETTINGS,
  standby: STANDBY_SETTINGS,
  modes: MODE_SETTINGS,
  maxKeptEngines: 2,
  standbyStartsMax: 10,
  canary: { delayMs: 0, maxWaitMs: 0 },
  thumbnailsOnly: false,
} satisfies Partial<OrchestratorDeps>;
