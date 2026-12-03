import type {
  PathAssignment,
  PathStatus,
  PathView,
  Settings,
  Snapshot,
  StreamView,
  ViewerView,
  WireguardProfileView,
} from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import { DIRECT_PATH_ID, isPathAllowed, wireguardPathId, type NetworkPolicy } from "@aceswarm/shared/network-policy";
import type { AcestreamClient } from "./acestream.ts";
import type { NetgwClient, TranscoderClient } from "./clients.ts";
import type { KeptEngine } from "./engine-places.ts";
import type { EngineManager } from "./engines.ts";
import { Mutex } from "./json-file.ts";
import { PathCanary, playingStreams } from "./path-canary.ts";
import type { ControllerMetrics } from "./metrics.ts";
import type { NetworkPolicyStore } from "./network-policy-store.ts";
import { waitAtMost } from "./playback.ts";
import { SessionOpens } from "./session-opens.ts";
import type { SettingsStore } from "./settings-store.ts";
import type { SharedEngines } from "./shared-engines.ts";
import { DEFAULT_STANDBY_SETTINGS, type StandbySettings } from "./standby.ts";
import type { NewStream, StreamConfig, StreamPatch, StreamStore } from "./stream-store.ts";
import { MoveSlots } from "./stream-paths.ts";
import { streamView } from "./stream-view.ts";
import { StreamSupervisor, type SupervisorSettings } from "./supervisor.ts";
import type { Viewers } from "./viewers.ts";
import type { WireguardStore } from "./wireguard-store.ts";

/** A change the network policy does not allow, such as WireGuard only without any profile. */
export class NetworkPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkPolicyError";
  }
}

/** A favourite path that is neither the direct path nor a WireGuard profile's. */
export class UnknownPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnknownPathError";
  }
}

export interface OrchestratorDeps {
  store: StreamStore;
  wireguard: WireguardStore;
  policy: NetworkPolicyStore;
  /** Settings changed from the UI, such as engine sharing. */
  settingsStore: SettingsStore;
  /** The engines streams share, one per path, while engine sharing is on. */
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
  pathPollMs?: number;
  /** How long shutting down waits for each stream's step in progress (see `stop`). */
  stopWaitMs?: number;
}

/** Owns one supervisor per enabled stream and applies changes coming from the API. */
export class Orchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly logger: Logger;
  private readonly supervisors = new Map<string, StreamSupervisor>();
  /**
   * The supervisors being torn down (a stream disabled or removed), by stream id. Tearing down
   * removes every engine, session and pipeline of the stream by its id, so a stream enabled again
   * starts only once its previous run is gone (see `stopRun`).
   */
  private readonly teardowns = new Map<string, Promise<void>>();
  /** The gateway's paths from its last answer; empty while it doesn't answer: the streams treat them as unknown. */
  private paths: PathStatus[] = [];
  /** What the last answer said, kept for the UI while the gateway doesn't answer: health is then unknown. */
  private lastKnownPaths: PathStatus[] = [];
  /** Whether the gateway answered the last time it was asked for its paths. */
  private gatewayReachable = false;
  private pathTimer: NodeJS.Timeout | undefined;
  /** When each running stream was started: by enabling or adding it, or by this controller starting. */
  private readonly startedAt = new Map<string, number>();
  /** Set once every stored stream has a supervisor; until then the list of engine paths is incomplete. */
  private launched = false;
  /** Serializes policy and profile changes, so "WireGuard only needs a profile" always holds. */
  private readonly networkChanges = new Mutex();
  /**
   * Streams moving off the direct path when WireGuard only is turned on, or off a shared engine
   * when sharing is turned off, at most two at a time: each move starts an engine, and N at once
   * would briefly need twice the engines' memory.
   */
  private readonly policyMoves = new MoveSlots(2);
  /** Engines kept after a failed move to try again on them; each is an engine more, so only a few. */
  private readonly spareSlots: MoveSlots;
  /**
   * Standbys starting, at most `standbyStartsMax` at a time across every stream: each starts an
   * engine (or a session on a path's shared engine), and starting them all at once would load the host.
   */
  private readonly standbyStarts: MoveSlots;
  private readonly standby: StandbySettings;
  /** Every try to open a session, added up into whether sessions start on each network path. */
  private readonly opens: SessionOpens;
  /** Checks a path that may not start streams with an engine of its own; undefined while it is off. */
  private readonly canary: PathCanary | undefined;

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.spareSlots = new MoveSlots(deps.maxKeptEngines ?? 2);
    this.standbyStarts = new MoveSlots(deps.standbyStartsMax ?? 10);
    this.standby = deps.standby ?? DEFAULT_STANDBY_SETTINGS;
    this.logger = deps.logger.child({ component: "orchestrator" });
    this.opens = new SessionOpens({
      metrics: deps.metrics.pathStarts,
      // As the gateway takes them: an engine it would refuse reaches nothing.
      enginePath: (ip) => this.gatewayAssignments().find((assignment) => assignment.ip === ip)?.path,
      playingOn: (stream) => {
        const view = this.supervisors.get(stream)?.view();
        return view?.state === "playing" ? view.path : null;
      },
      logger: deps.logger,
    });
    const canary = deps.canary;
    this.canary =
      canary === undefined || canary.delayMs === 0
        ? undefined
        : new PathCanary({
            ...canary,
            engines: deps.engines,
            ace: deps.ace,
            gateway: deps.netgw,
            opens: this.opens,
            paths: () => (this.gatewayReachable ? this.pathViews() : []),
            pathAllowed: (path) => isPathAllowed(this.deps.policy.get(), path),
            playing: () => playingStreams(this.supervisors.values().map((supervisor) => supervisor.view())),
            runs: deps.metrics.pathStarts.canaryRuns,
            logger: deps.logger,
          });
  }

  async start(): Promise<void> {
    await this.deps.store.load();
    const settingsError = await this.deps.settingsStore.load();
    if (settingsError !== null) {
      this.logger.error({ error: settingsError }, "settings unreadable; using the defaults until they are saved again");
    }
    await this.deps.wireguard.init();
    const policyError = await this.deps.policy.load();
    if (policyError !== null) {
      this.logger.error(
        { error: policyError },
        "network policy unreadable; WireGuard only stays on until it is saved again",
      );
    }
    await this.refreshPaths();
    this.pathTimer = setInterval(() => {
      void this.refreshPaths();
    }, this.deps.pathPollMs ?? 5000);

    try {
      await this.deps.engines.ensureImage();
      // A disabled stream has no engine: one left by a teardown that failed, or that the last
      // controller was stopped in the middle of, would run for as long as the stream stays disabled.
      const wanted = new Set(
        this.deps.store
          .list()
          .filter((stream) => stream.enabled)
          .map((stream) => stream.id),
      );
      const removed = await this.deps.engines.removeOrphans(wanted);
      if (removed > 0) {
        this.logger.info({ removed }, "removed engines of deleted and disabled streams");
      }
    } catch (error) {
      this.logger.error({ err: error }, "docker is not reachable yet; streams will retry");
    }

    for (const stream of this.deps.store.list()) {
      if (stream.enabled) {
        this.launch(stream);
      }
    }
    this.launched = true;
  }

  /**
   * Stops supervision but leaves engines, sessions and pipelines running, so that a restarted
   * controller takes them over and players see no gap. It waits at most `stopWaitMs` for steps in
   * progress, and for the streams being torn down to be gone: Docker and Podman kill a container
   * that hasn't stopped after 10 seconds. What a teardown leaves, the next start removes.
   */
  async stop(): Promise<void> {
    if (this.pathTimer !== undefined) {
      clearInterval(this.pathTimer);
    }
    const waitMs = this.deps.stopWaitMs ?? 2000;
    const tornDown = Promise.all(this.teardowns.values()).then(() => undefined);
    await Promise.all([
      ...this.supervisors.values().map((supervisor) => supervisor.stop(false, waitMs)),
      waitAtMost(tornDown, waitMs),
    ]);
    this.supervisors.clear();
    this.startedAt.clear();
  }

  /**
   * When the stream was last started: enabled, added, or taken up by this controller as it
   * started. Undefined while it is disabled. Video from before then is from an earlier run.
   */
  runningSince(id: string): number | undefined {
    return this.startedAt.get(id);
  }

  snapshot(): Snapshot {
    return {
      generatedAt: new Date().toISOString(),
      streams: this.deps.store.list().map((stream) => this.view(stream)),
      paths: this.pathViews(),
      gatewayReachable: this.gatewayReachable,
      pathStrategy: this.deps.settings.pathStrategy,
      wireguardOnly: this.deps.policy.get().wireguardOnly,
      sharedEngines: {
        enabled: this.deps.settingsStore.get().sharedEngines,
        maxFailures: this.deps.shared.settings.maxFailures,
        failureWindowSeconds: Math.round(this.deps.shared.settings.failureWindowMs / 1000),
      },
      hotStandby: {
        enabled: this.deps.settingsStore.get().hotStandby,
        maxPaths: this.standby.maxPaths,
        failoverSeconds: Math.round(this.standby.failoverAfterMs / 1000),
      },
      favouritePath: {
        path: this.deps.settingsStore.get().favouritePath,
        stableSeconds: Math.round(this.standby.favouriteAfterMs / 1000),
      },
      tilePreviews: { thumbnailsOnly: this.deps.thumbnailsOnly === true },
      viewerPingSeconds: Math.round(this.deps.viewers.pingMs / 1000),
    };
  }

  /** The gateway's paths as it last reported them, with whether sessions start on each. */
  pathViews(): PathView[] {
    return this.opens.view(this.lastKnownPaths);
  }

  getSettings(): Settings {
    return this.deps.settingsStore.get();
  }

  /**
   * Changes settings. Turning engine sharing on or off takes effect on every stream's next check:
   * each one moves to the kind of engine the setting asks for without losing its picture. Turning
   * hot standby on or off starts or removes every stream's standbys on its next check. A favourite
   * path has to be the direct path or a WireGuard profile's; it may be down, or off: streams move
   * to it once they may and it is stable (see `StreamFailover.moveToFavourite`).
   */
  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    const favourite = patch.favouritePath;
    if (favourite === undefined || favourite === null || favourite === DIRECT_PATH_ID) {
      return this.saveSettings(patch);
    }
    // With the profile changes: a profile removed meanwhile would leave its path the favourite.
    return this.networkChanges.run(async () => {
      const profiles = await this.deps.wireguard.list();
      if (profiles.every((profile) => wireguardPathId(profile.name) !== favourite)) {
        throw new UnknownPathError(`There is no network path "${favourite}".`);
      }
      return this.saveSettings(patch);
    });
  }

  private async saveSettings(patch: Partial<Settings>): Promise<Settings> {
    const before = this.deps.settingsStore.get();
    const after = await this.deps.settingsStore.update(patch);
    if (after.sharedEngines !== before.sharedEngines) {
      this.logger.info({ sharedEngines: after.sharedEngines }, "engine sharing changed");
    }
    if (after.hotStandby !== before.hotStandby) {
      this.logger.info({ hotStandby: after.hotStandby }, "hot standby changed");
    }
    if (after.favouritePath !== before.favouritePath) {
      this.logger.info({ favouritePath: after.favouritePath }, "favourite path changed");
    }
    return after;
  }

  /** A player reported the stream it shows full screen (`null` once it closed). */
  reportViewer(viewer: string, stream: string | null, device: string): boolean {
    if (stream !== null && this.deps.store.get(stream) === undefined) {
      return false;
    }
    this.deps.viewers.report(viewer, stream, device);
    return true;
  }

  /**
   * Whether the stream has a playlist for players outside the page: it is in the list and enabled,
   * and no earlier run of it is still being torn down. The transcoder drops that run's playlist
   * with its pipeline, so a player that got it would see the next one start over.
   */
  hasExternalPlaylist(stream: string): boolean {
    return this.deps.store.get(stream)?.enabled === true && !this.teardowns.has(stream);
  }

  /**
   * A player outside the page got the stream's playlist: it watches the stream (see `Viewers.poll`),
   * unless the stream was disabled or removed while its request was on the way.
   */
  reportExternalPlayer(stream: string, address: string, userAgent: string | undefined): void {
    if (this.hasExternalPlaylist(stream)) {
      this.deps.viewers.poll(stream, address, userAgent);
    }
  }

  viewers(): ViewerView[] {
    return this.deps.viewers.list();
  }

  /** The engines that streams kept after a failed move to try it again, with the path each is on. */
  keptEngines(): KeptEngine[] {
    return this.supervisors
      .values()
      .flatMap(({ engines }) => (engines.kept === undefined ? [] : [engines.kept]))
      .toArray();
  }

  networkPolicy(): NetworkPolicy {
    return this.deps.policy.get();
  }

  /**
   * Turns WireGuard only on or off. Turning it on needs at least one profile. The gateway reloads
   * the policy right away and cuts engines off the direct path; their supervisors then move them.
   */
  async setNetworkPolicy(policy: NetworkPolicy): Promise<NetworkPolicy> {
    return this.networkChanges.run(async () => {
      const changed = policy.wireguardOnly !== this.deps.policy.get().wireguardOnly;
      // A file that could not be read is written again even with the same value, so the gateway
      // stops reporting it. Writing "on" always needs a profile.
      const save = changed || this.deps.policy.needsSave;
      if (save && policy.wireguardOnly) {
        const profiles = await this.deps.wireguard.list();
        if (profiles.length === 0) {
          throw new NetworkPolicyError("Add a WireGuard profile before turning on WireGuard only.");
        }
      }
      if (save) {
        await this.deps.policy.save(policy);
        this.logger.info({ wireguardOnly: policy.wireguardOnly }, "network policy saved");
      }
      // Also when nothing changed: saving the same value again retries a reload that failed.
      await this.reloadGateway();
      return this.deps.policy.get();
    });
  }

  getStream(id: string): StreamView | undefined {
    const stream = this.deps.store.get(id);
    return stream === undefined ? undefined : this.view(stream);
  }

  async addStream(input: NewStream): Promise<StreamView> {
    const stream = await this.deps.store.add(input);
    this.logger.info({ stream: stream.id, aceId: stream.aceId }, "stream added");
    this.launch(stream);
    return this.view(stream);
  }

  /**
   * Adds the streams of a list that aren't there yet, saved together, and starts the enabled ones.
   * Says for each one, in the order given, whether it was added, with the stream that has its
   * identifier: the new one, or the one that was there.
   */
  async addStreams(inputs: readonly NewStream[]): Promise<{ stream: StreamView; added: boolean }[]> {
    const outcomes = await this.deps.store.addMany(inputs);
    for (const { stream, added } of outcomes) {
      if (!added) {
        continue;
      }
      this.logger.info({ stream: stream.id, aceId: stream.aceId, enabled: stream.enabled }, "stream added");
      if (stream.enabled) {
        this.launch(stream);
      }
    }
    return outcomes.map(({ stream, added }) => ({ stream: this.view(stream), added }));
  }

  async updateStream(id: string, patch: Pick<StreamPatch, "name" | "enabled">): Promise<StreamView | undefined> {
    // A stream being disabled loses its supervisor, which knows when it last had video: that is
    // saved with the change, so the stream shows it from the first moment it is off.
    const stopping = patch.enabled === false ? this.supervisors.get(id) : undefined;
    const updated = await this.deps.store.update(
      id,
      stopping === undefined ? patch : { ...patch, lastFrameAt: stopping.view().lastFrameAt },
    );
    if (updated === undefined) {
      return undefined;
    }
    if (!updated.enabled) {
      // Nobody watches a stream that is off. A page says so itself once it knows; a player outside
      // the page says nothing, and would count until its last request is old enough.
      this.deps.viewers.forgetStream(id);
    }
    const supervisor = this.supervisors.get(id);
    if (updated.enabled && supervisor === undefined) {
      this.launch(updated);
    } else if (updated.enabled || supervisor === undefined) {
      supervisor?.updateConfig(updated);
    } else {
      this.supervisors.delete(id);
      this.startedAt.delete(id);
      this.stopRun(id, supervisor);
    }
    return this.view(updated);
  }

  async removeStream(id: string): Promise<boolean> {
    const removed = await this.deps.store.remove(id);
    this.deps.viewers.forgetStream(id);
    const supervisor = this.supervisors.get(id);
    this.supervisors.delete(id);
    this.startedAt.delete(id);
    if (supervisor !== undefined) {
      this.stopRun(id, supervisor);
    } else if (removed) {
      // Behind a teardown still going, which removes the same engines.
      const previous = this.teardowns.get(id) ?? Promise.resolve();
      void previous.then(async () => this.deps.engines.removeAllFor(id, "stopped")).catch(() => undefined);
    }
    if (removed) {
      this.logger.info({ stream: id }, "stream removed");
    }
    return removed;
  }

  restartStream(id: string): boolean {
    const supervisor = this.supervisors.get(id);
    supervisor?.requestRestart();
    return supervisor !== undefined;
  }

  async listProfiles(): Promise<WireguardProfileView[]> {
    return this.deps.wireguard.list();
  }

  async saveProfile(name: string, text: string): Promise<WireguardProfileView> {
    return this.networkChanges.run(async () => {
      const profile = await this.deps.wireguard.save(name, text);
      await this.reloadGateway();
      return profile;
    });
  }

  /** Removes a profile. While WireGuard only is on, the last one stays: streams would have no path. */
  async removeProfile(name: string): Promise<boolean> {
    return this.networkChanges.run(async () => {
      if (this.deps.policy.get().wireguardOnly) {
        const profiles = await this.deps.wireguard.list();
        if (profiles.length === 1 && profiles[0]?.name === name) {
          throw new NetworkPolicyError(
            "WireGuard only is on, so the last profile can't be removed. Turn WireGuard only off first.",
          );
        }
      }
      const removed = await this.deps.wireguard.remove(name);
      if (removed) {
        try {
          if (this.deps.settingsStore.get().favouritePath === wireguardPathId(name)) {
            // Its path is gone with it: a profile added under the same name later is another VPN.
            await this.saveSettings({ favouritePath: null });
          }
        } finally {
          // Also when the settings could not be saved: the gateway still runs the profile's tunnel.
          await this.reloadGateway();
        }
      }
      return removed;
    });
  }

  pathLoad(): Map<string, number> {
    const load = new Map<string, number>();
    for (const supervisor of this.supervisors.values()) {
      if (supervisor.path !== null) {
        load.set(supervisor.path, (load.get(supervisor.path) ?? 0) + 1);
      }
    }
    return load;
  }

  private async reloadGateway(): Promise<void> {
    try {
      await this.deps.netgw.reload();
    } catch (error) {
      this.logger.warn({ err: error }, "network gateway reload failed");
    }
    await this.refreshPaths();
  }

  private async refreshPaths(): Promise<void> {
    try {
      this.paths = await this.deps.netgw.paths();
      this.lastKnownPaths = this.paths;
      this.gatewayReachable = true;
      this.opens.observe(this.paths);
    } catch (error) {
      this.logger.debug({ err: describeError(error) }, "network gateway unreachable");
      this.paths = [];
      this.gatewayReachable = false;
      return;
    }
    await this.syncAssignments();
    await this.sweepSharedEngines();
    if (this.launched) {
      this.canary?.tick();
    }
  }

  /**
   * Removes shared engines nobody uses: the paths' engines that nobody used for a while, and,
   * once every stream had the chance to take its engine, the ones left from a previous run. A
   * stream still waiting for a path it may use (the gateway restarting, WireGuard only with no
   * tunnel up yet) would take over the engine of its previous run.
   */
  private async sweepSharedEngines(): Promise<void> {
    if (!this.launched) {
      return;
    }
    try {
      await this.deps.shared.sweepIdle(this.deps.settingsStore.get().sharedEngines);
      const tried = this.supervisors.values().every((supervisor) => supervisor.triedEngine);
      if (this.allSettled() && tried) {
        await this.deps.shared.sweepOrphans();
      }
    } catch (error) {
      this.logger.debug({ err: describeError(error) }, "could not look for unused shared engines");
    }
  }

  private allSettled(): boolean {
    return this.launched && this.supervisors.values().every((supervisor) => supervisor.settled);
  }

  /**
   * Sends the gateway every engine's path. The gateway keeps them only in memory and blocks
   * engines it has no path for, so this restores them after a gateway restart and lets it drop
   * engines that are gone. It waits until every stream finished starting, so a controller restart
   * never sends an incomplete list.
   */
  private async syncAssignments(): Promise<void> {
    if (!this.allSettled()) {
      return;
    }
    try {
      const rejected = await this.deps.netgw.sync(this.gatewayAssignments());
      if (rejected.length > 0) {
        this.logger.warn({ rejected }, "the network gateway refused some engine paths");
      }
    } catch (error) {
      this.logger.debug({ err: describeError(error) }, "could not sync engine paths");
    }
  }

  /** The path of every engine, as the streams, the shared engines and the canary hold them. */
  private assignments(): PathAssignment[] {
    const own = this.supervisors.values().flatMap((supervisor) => supervisor.assignments());
    return [...own, ...this.deps.shared.assignments(), ...(this.canary?.assignments() ?? [])];
  }

  /**
   * The paths of the engines that the gateway takes. Engines still waiting to leave a path the
   * policy turned off are left out, as are those on a path the gateway doesn't know: it would only
   * refuse them.
   */
  private gatewayAssignments(): PathAssignment[] {
    const known = new Set(this.paths.map((path) => path.id));
    const policy = this.deps.policy.get();
    return this.assignments().filter(
      (assignment) => known.has(assignment.path) && isPathAllowed(policy, assignment.path),
    );
  }

  private launch(stream: StreamConfig): void {
    const supervisor = new StreamSupervisor(stream, {
      engines: this.deps.engines,
      ace: this.deps.ace,
      transcoder: this.deps.transcoder,
      netgw: this.deps.netgw,
      store: this.deps.store,
      metrics: this.deps.metrics,
      logger: this.deps.logger,
      settings: this.deps.settings,
      paths: () => this.paths,
      pathAllowed: (path) => isPathAllowed(this.deps.policy.get(), path),
      policyMoves: this.policyMoves,
      spareSlots: this.spareSlots,
      standby: this.standby,
      standbyStarts: this.standbyStarts,
      pathLoad: () => this.pathLoad(),
      opens: this.opens,
      canaryChecks: (path) => this.canary?.canCheck(path) === true,
      shared: this.deps.shared,
      sharedEngines: () => this.deps.settingsStore.get().sharedEngines,
      hotStandby: () => this.deps.settingsStore.get().hotStandby,
      favouritePath: () => this.deps.settingsStore.get().favouritePath,
      viewers: () => this.deps.viewers.count(stream.id),
    });
    this.supervisors.set(stream.id, supervisor);
    this.startedAt.set(stream.id, Date.now());
    // A stream enabled again while its previous run is still being torn down starts behind it.
    supervisor.start(this.teardowns.get(stream.id));
  }

  /**
   * Stops a stream's supervisor for good in the background, removing its engines, session and
   * pipeline once the step in progress is done. The stream's id stays in `teardowns` until then.
   */
  private stopRun(id: string, supervisor: StreamSupervisor): void {
    const done: Promise<void> = supervisor
      .stop(true)
      .catch((error: unknown) => {
        this.logger.warn({ err: error, stream: id }, "could not stop the stream's previous run");
      })
      .finally(() => {
        if (this.teardowns.get(id) === done) {
          this.teardowns.delete(id);
        }
      });
    this.teardowns.set(id, done);
  }

  private view(stream: StreamConfig): StreamView {
    return this.supervisors.get(stream.id)?.view() ?? streamView(stream, this.deps.viewers.count(stream.id));
  }
}
