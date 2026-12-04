import type { Logger } from "@aceswarm/shared/logger";
import { describeError } from "@aceswarm/shared/http";
import type { AcestreamClient, EngineVersion } from "./acestream.ts";
import type { EngineLogLevel } from "./config.ts";
import type { ContainerDetails, DockerClient } from "./docker.ts";
import { engineRun, type EngineEndReason, type EngineRuns } from "./engine-runs.ts";

/**
 * The engine is gone: its container disappeared or exited, or its API never answered. Unlike an
 * error from the Docker API, which may pass, only a new engine helps.
 */
export class EngineGoneError extends Error {}

export interface EngineHandle {
  containerId: string;
  name: string;
  /** The stream that owns the engine; empty for a shared engine. */
  streamId: string;
  generation: number;
  ip: string;
  baseUrl: string;
  /** The network path of a shared engine, which every stream on that path uses; null for a stream's own engine. */
  sharedPath: string | null;
}

/**
 * Called while an engine starts, as soon as its container has an address and before its API
 * answers. The gateway blocks an engine until it has a network path, and a real engine's API only
 * answers once its first DNS lookups are done, so the path has to be set here: set once the API
 * answers, every start first sat through those lookups timing out. Called again if the address
 * changes; an error stops the start.
 */
export type OnEngineAddress = (engine: EngineHandle) => Promise<void>;

export interface EngineManagerOptions {
  stack: string;
  image: string;
  network: string;
  gatewayIp: string;
  httpPort: number;
  memoryMb: number;
  /** The engine's memory cache limit; 0 leaves it to the engine. */
  memoryCacheMb: number;
  /** Host folder for the engines' cache on disk (ENGINE_CACHE_DIR); empty keeps the cache in memory. */
  cacheDir: string;
  /** Size of each engine's cache on disk; only used with `cacheDir`. */
  diskCacheMb: number;
  /** How much the engine logs (ENGINE_LOG_LEVEL). */
  logLevel: EngineLogLevel;
  extraFlags: string;
  dns: string;
  readyTimeoutMs: number;
}

/** Where the engine image expects the host's cache folder (engine/entrypoint.sh). */
const ENGINE_CACHE_MOUNT = "/cache";

/**
 * The exit code of an engine whose entrypoint could not set up its cache folder (EX_CONFIG in
 * engine/entrypoint.sh). The engine's log says what went wrong.
 */
const ENGINE_CACHE_SETUP_EXIT_CODE = 78;

type EngineCacheOptions = Pick<EngineManagerOptions, "cacheDir" | "diskCacheMb">;

/** The environment of an engine container, which its entrypoint and start script read. */
export function engineEnvironment(
  options: Pick<EngineManagerOptions, "gatewayIp" | "dns" | "memoryCacheMb" | "logLevel" | "extraFlags"> &
    EngineCacheOptions,
): string[] {
  return [
    `ACESWARM_GATEWAY=${options.gatewayIp}`,
    `ACESWARM_DNS=${options.dns}`,
    `ACESWARM_MEMORY_CACHE_BYTES=${String(options.memoryCacheMb * 1024 * 1024)}`,
    // Above 0, the engine keeps its stream cache in the folder mounted at ENGINE_CACHE_MOUNT.
    `ACESWARM_DISK_CACHE_BYTES=${String(options.cacheDir === "" ? 0 : options.diskCacheMb * 1024 * 1024)}`,
    `ACESWARM_ENGINE_LOG_LEVEL=${options.logLevel}`,
    `ACESWARM_ENGINE_FLAGS=${options.extraFlags}`,
  ];
}

/**
 * The mounts of an engine container: the host's cache folder, when there is one. A bind mount given
 * this way fails when the folder is missing, where the older `Binds` form would make it.
 */
export function engineMounts(options: EngineCacheOptions): { Type: "bind"; Source: string; Target: string }[] {
  return options.cacheDir === "" ? [] : [{ Type: "bind", Source: options.cacheDir, Target: ENGINE_CACHE_MOUNT }];
}

export const ROLE_LABEL = "aceswarm.role";
export const STACK_LABEL = "aceswarm.stack";
const STREAM_LABEL = "aceswarm.stream";
const GENERATION_LABEL = "aceswarm.generation";
const SHARED_PATH_LABEL = "aceswarm.shared-path";
/** The network path a canary engine checks (see `PathCanary`); it belongs to no stream. */
export const CANARY_LABEL = "aceswarm.canary";

/** A path id ("direct", "wg:<profile>") as it can appear in a container name. */
function nameSafe(path: string): string {
  return path.replaceAll(/[^a-zA-Z0-9_.-]/g, "-");
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Creates engine containers on demand through the Docker socket proxy: one per stream, or one per
 * network path that every stream on it shares (see `SharedEngines`). Engines are labelled with the
 * stack and their stream or path, so the controller can adopt them after a restart and remove
 * orphans. A stream or path can briefly have two engines (two "generations") while streams move
 * from one to the other.
 */
export class EngineManager {
  private readonly docker: DockerClient;
  private readonly ace: AcestreamClient;
  private readonly options: EngineManagerOptions;
  private readonly logger: Logger;
  /** Told about every run of an engine that a restart or a removal ends. */
  private readonly runs: EngineRuns | undefined;
  /** What each engine said about itself when it last became ready, by container name. */
  private readonly versions = new Map<string, EngineVersion>();

  constructor(
    docker: DockerClient,
    ace: AcestreamClient,
    options: EngineManagerOptions,
    logger: Logger,
    runs?: EngineRuns,
  ) {
    this.docker = docker;
    this.ace = ace;
    this.options = options;
    this.logger = logger.child({ component: "engines" });
    this.runs = runs;
  }

  /** Pulls the engine image when it is not on the host yet. */
  async ensureImage(): Promise<void> {
    if (await this.docker.imageExists(this.options.image)) {
      return;
    }
    this.logger.info({ image: this.options.image }, "pulling engine image");
    await this.docker.pullImage(this.options.image);
  }

  /** Engines that already exist for a stream, newest generation first. */
  async find(streamId: string): Promise<EngineHandle[]> {
    const containers = await this.docker.listContainers({
      [STACK_LABEL]: this.options.stack,
      [ROLE_LABEL]: "engine",
      [STREAM_LABEL]: streamId,
    });
    const handles: EngineHandle[] = [];
    for (const container of containers) {
      const details = await this.docker.inspectContainer(container.Id);
      if (details !== undefined) {
        handles.push(this.toHandle(details));
      }
    }
    return handles.toSorted((a, b) => b.generation - a.generation);
  }

  /** The container name of a stream's own engine of that generation. */
  ownName(streamId: string, generation: number): string {
    return `${this.options.stack}-engine-${streamId}-${String(generation)}`;
  }

  /** Creates and starts a stream's own engine, then waits until its HTTP API answers. */
  async create(streamId: string, generation: number, onAddress?: OnEngineAddress): Promise<EngineHandle> {
    const name = this.ownName(streamId, generation);
    const handle = await this.createContainer(name, { [STREAM_LABEL]: streamId }, generation, onAddress);
    this.logger.info({ streamId, generation, container: name }, "engine started");
    return handle;
  }

  /** Creates and starts the shared engine of a network path, then waits until its HTTP API answers. */
  async createShared(path: string, generation: number, onAddress?: OnEngineAddress): Promise<EngineHandle> {
    const name = `${this.options.stack}-engine-shared-${nameSafe(path)}-${String(generation)}`;
    const handle = await this.createContainer(name, { [SHARED_PATH_LABEL]: path }, generation, onAddress);
    this.logger.info({ path, generation, container: name }, "shared engine started");
    return handle;
  }

  /** The container name of the canary engine that checks a network path. */
  canaryName(path: string): string {
    return `${this.options.stack}-engine-canary-${nameSafe(path)}`;
  }

  /**
   * Creates and starts a canary engine, which checks whether sessions start on a network path
   * (see `PathCanary`), then waits until its HTTP API answers. There is one at a time, so it has
   * no generation. It belongs to no stream: a controller that starts removes it as a leftover.
   */
  async createCanary(path: string, onAddress?: OnEngineAddress): Promise<EngineHandle> {
    const name = this.canaryName(path);
    const handle = await this.createContainer(name, { [CANARY_LABEL]: path }, 0, onAddress);
    this.logger.info({ path, container: name }, "canary engine started");
    return handle;
  }

  /** Shared engines that already exist, newest generation first; all of them, or those of one path. */
  async findShared(path?: string): Promise<EngineHandle[]> {
    const containers = await this.docker.listContainers({
      [STACK_LABEL]: this.options.stack,
      [ROLE_LABEL]: "engine",
      ...(path !== undefined && { [SHARED_PATH_LABEL]: path }),
    });
    const handles: EngineHandle[] = [];
    for (const container of containers) {
      if (container.Labels[SHARED_PATH_LABEL] === undefined) {
        continue;
      }
      const details = await this.docker.inspectContainer(container.Id);
      if (details !== undefined) {
        handles.push(this.toHandle(details));
      }
    }
    return handles.toSorted((a, b) => b.generation - a.generation);
  }

  private async createContainer(
    name: string,
    owner: Record<string, string>,
    generation: number,
    onAddress?: OnEngineAddress,
  ): Promise<EngineHandle> {
    const existing = await this.docker.inspectContainer(name);
    if (existing !== undefined) {
      await this.remove({ containerId: existing.Id, name }, "leftover", "a new engine takes its name");
    }
    const id = await this.docker.createContainer(name, {
      Image: this.options.image,
      Env: engineEnvironment(this.options),
      Labels: {
        [STACK_LABEL]: this.options.stack,
        [ROLE_LABEL]: "engine",
        ...owner,
        [GENERATION_LABEL]: String(generation),
      },
      HostConfig: {
        NetworkMode: this.options.network,
        // Only used by the entrypoint to point the default route at the gateway; the engine itself
        // runs as an unprivileged user without capabilities.
        CapAdd: ["NET_ADMIN"],
        Init: true,
        RestartPolicy: { Name: "unless-stopped" },
        Memory: this.options.memoryMb * 1024 * 1024,
        LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
        Mounts: engineMounts(this.options),
      },
    });
    await this.docker.startContainer(id);
    return this.waitReady(id, onAddress);
  }

  /** Restarts an engine in its container. `why` says in the log what the restart is for. */
  async restart(handle: EngineHandle, onAddress?: OnEngineAddress, why?: string): Promise<EngineHandle> {
    this.logger.info({ container: handle.name }, "restarting engine");
    await this.endRun(handle.containerId, "restart", why, async () => {
      await this.docker.restartContainer(handle.containerId);
    });
    return this.waitReady(handle.containerId, onAddress);
  }

  /** Makes sure an adopted engine is running and answering. */
  async revive(handle: EngineHandle, onAddress?: OnEngineAddress): Promise<EngineHandle> {
    const details = await this.docker.inspectContainer(handle.containerId);
    if (details === undefined) {
      throw new EngineGoneError(`engine ${handle.name} disappeared`);
    }
    if (!details.State.Running) {
      await this.docker.startContainer(handle.containerId);
    }
    return this.waitReady(handle.containerId, onAddress);
  }

  /**
   * Removes an engine's container, which `containerId` may also name. `reason` is why its run ends
   * (see `EngineEndReason`), and `why` says more in the log.
   */
  async remove(
    handle: Pick<EngineHandle, "containerId" | "name">,
    reason: EngineEndReason = "leftover",
    why?: string,
  ): Promise<void> {
    this.logger.info({ container: handle.name }, "removing engine");
    await this.endRun(handle.containerId, reason, why, async () => {
      await this.docker.removeContainer(handle.containerId);
    });
    this.versions.delete(handle.name);
  }

  /** What the engine said about itself when it last became ready, by its container's name; undefined before. */
  versionOf(engine: string): EngineVersion | undefined {
    return this.versions.get(engine);
  }

  /** Removes every engine of the stream's own, its standbys' included. */
  async removeAllFor(streamId: string, reason: EngineEndReason, why?: string): Promise<void> {
    const handles = await this.find(streamId);
    for (const handle of handles) {
      await this.remove(handle, reason, why);
    }
  }

  /**
   * Restarts or removes a container (`act`), and tells how long the run that ends with it lasted.
   * The run is read before: afterwards the container is gone, or only knows its new run.
   */
  private async endRun(
    idOrName: string,
    reason: EngineEndReason,
    why: string | undefined,
    act: () => Promise<void>,
  ): Promise<void> {
    // Not being able to read the run must not keep the engine from being restarted or removed.
    const details =
      this.runs === undefined ? undefined : await this.docker.inspectContainer(idOrName).catch(() => undefined);
    const run = details === undefined ? undefined : engineRun(details, Date.now());
    const ended = run === undefined ? undefined : this.runs?.ending(run);
    try {
      await act();
    } catch (error) {
      ended?.();
      throw error;
    }
    ended?.(reason, why);
  }

  /**
   * Removes engines of this stack whose stream is not in `keepStreamIds`: the ones of deleted
   * streams, and of disabled ones (the caller passes the enabled streams). Shared engines belong to
   * a path rather than a stream: `SharedEngines` removes the ones nobody uses. A canary engine
   * belongs to no stream either: one here is a leftover of an earlier controller's check.
   */
  async removeOrphans(keepStreamIds: ReadonlySet<string>): Promise<number> {
    const containers = await this.docker.listContainers({
      [STACK_LABEL]: this.options.stack,
      [ROLE_LABEL]: "engine",
    });
    let removed = 0;
    for (const container of containers) {
      if (container.Labels[SHARED_PATH_LABEL] !== undefined) {
        continue;
      }
      const streamId = container.Labels[STREAM_LABEL];
      if (streamId !== undefined && keepStreamIds.has(streamId)) {
        continue;
      }
      const name = (container.Names[0] ?? container.Id).replace(/^\//, "");
      const why =
        container.Labels[CANARY_LABEL] === undefined ? "its stream is gone or disabled" : "its check was cut short";
      await this.remove({ containerId: container.Id, name }, "leftover", why);
      removed += 1;
    }
    return removed;
  }

  private async waitReady(containerId: string, onAddress?: OnEngineAddress): Promise<EngineHandle> {
    const deadline = Date.now() + this.options.readyTimeoutMs;
    let lastProblem = "not started";
    let announcedIp = "";
    while (Date.now() < deadline) {
      const details = await this.docker.inspectContainer(containerId);
      if (details === undefined) {
        throw new EngineGoneError("engine container vanished while starting");
      }
      // The runtime starts an engine again when it exits (its restart policy), so an engine that
      // cannot set up its cache folder shows as exited or as restarting, with that exit code.
      if (details.State.Status !== "running" && details.State.ExitCode === ENGINE_CACHE_SETUP_EXIT_CODE) {
        throw new EngineGoneError(
          "engine could not set up its cache on disk: the container runtime has to be able to write to the " +
            "folder ENGINE_CACHE_DIR names, the folder has to let other users in (mode 755), and its " +
            "filesystem has to keep Linux owners and permissions " +
            "(the engine's log says what failed)",
        );
      }
      if (!details.State.Running && details.State.Status === "exited") {
        throw new EngineGoneError(`engine exited with code ${String(details.State.ExitCode)}`);
      }
      const handle = this.toHandle(details);
      if (handle.ip.length > 0) {
        if (handle.ip !== announcedIp) {
          announcedIp = handle.ip;
          await onAddress?.(handle);
        }
        try {
          this.versions.set(handle.name, await this.ace.version(handle.baseUrl));
          return handle;
        } catch (error) {
          lastProblem = describeError(error);
        }
      }
      await sleep(1000);
    }
    throw new EngineGoneError(`engine did not become ready: ${lastProblem}`);
  }

  private toHandle(details: ContainerDetails): EngineHandle {
    const ip = details.NetworkSettings.Networks[this.options.network]?.IPAddress ?? "";
    return {
      containerId: details.Id,
      name: details.Name.replace(/^\//, ""),
      streamId: details.Config.Labels[STREAM_LABEL] ?? "",
      generation: Number.parseInt(details.Config.Labels[GENERATION_LABEL] ?? "0", 10),
      ip,
      baseUrl: `http://${ip}:${String(this.options.httpPort)}`,
      sharedPath: details.Config.Labels[SHARED_PATH_LABEL] ?? null,
    };
  }
}
