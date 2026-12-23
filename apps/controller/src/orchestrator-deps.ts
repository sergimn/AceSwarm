import type { EnginesNetworkView } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import type { AcestreamClient } from "./acestream.ts";
import type { ModeSettings } from "./activity-modes.ts";
import type { NetgwClient, TranscoderClient } from "./clients.ts";
import type { EngineManager } from "./engines.ts";
import type { ControllerMetrics } from "./metrics.ts";
import type { NetworkPolicyStore } from "./network-policy-store.ts";
import type { SettingsStore } from "./settings-store.ts";
import type { SharedEngines } from "./shared-engines.ts";
import type { StandbySettings } from "./standby.ts";
import type { StreamStore } from "./stream-store.ts";
import type { SupervisorSettings } from "./supervisor.ts";
import type { Viewers } from "./viewers.ts";
import type { WireguardStore } from "./wireguard-store.ts";

/** What the orchestrator works with, and what the admin set for it. */
export interface OrchestratorDeps {
  store: StreamStore;
  wireguard: WireguardStore;
  policy: NetworkPolicyStore;
  /** Settings changed from the UI, such as the mode. */
  settingsStore: SettingsStore;
  /** The engines streams share, one per path: the ones nobody watches, in Normal. */
  shared: SharedEngines;
  /** Who watches which stream: pages that show it full screen, and players outside the page. */
  viewers: Viewers;
  engines: EngineManager;
  ace: AcestreamClient;
  transcoder: TranscoderClient;
  netgw: NetgwClient;
  metrics: ControllerMetrics;
  logger: Logger;
  settings: SupervisorSettings;
  /** How many streams at once may keep the new engine of a failed move (see `StreamEngines.move`). */
  maxKeptEngines?: number;
  /** When the canary engine checks a path that may not start streams (see `PathCanary`); off without it, or with a delay of 0. */
  canary?: { delayMs: number; maxWaitMs: number };
  /** Hot standbys on the other paths (see `StreamStandbys`). */
  standby?: StandbySettings;
  /** How many standbys start at once across every stream (10 by default). */
  standbyStartsMax?: number;
  /** The admin allows thumbnails only in the tiles (LOW_CPU_PREVIEWS); off by default. */
  thumbnailsOnly?: boolean;
  /** Whether the engines network suits the container runtime (see `EnginesNetworkCheck`). */
  enginesNetwork: () => EnginesNetworkView;
  /** What the admin set about the modes (see `ActivityModes`). */
  modes?: ModeSettings;
  /** How often the mode checks whether Hyperactive's or Normal's time is up (5 s by default). */
  modeCheckMs?: number;
  pathPollMs?: number;
  /** How long shutting down waits for each stream's step in progress (see `stop`). */
  stopWaitMs?: number;
  /** How long a player's playlist request waits for the stream's last run to go (`TEARDOWN_WAIT_MS` by default). */
  teardownWaitMs?: number;
}
