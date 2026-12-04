import type { Logger } from "@aceswarm/shared/logger";
import type { ContainerDetails, ContainerSummary, DockerClient } from "./docker.ts";
import type { EngineRuns } from "./engine-runs.ts";

/**
 * Memory an idle engine uses before it holds any stream data: about 145 MiB with the x86 engine in
 * testing, less on some hosts. From there its memory grows by about the stream data it keeps, until
 * its memory cache reaches the cap (ENGINE_MEMORY_CACHE_MB), and then stays flat.
 */
export const IDLE_ENGINE_MEMORY_BYTES = 145 * 1024 * 1024;

/**
 * Readings this soon after an engine started don't count as its idle memory: the engine may still
 * be loading (it took about 3 s on the x86 engine in CI) and use far less than once it runs.
 */
export const ENGINE_LOADING_MS = 20_000;

/** Memory of one engine container. */
export interface EngineMemory {
  stream: string;
  /** Container name; a stream briefly has two engines while it moves to another network path. */
  engine: string;
  /** The network path of a shared engine, from its container's label; null for a stream's own engine. */
  sharedPath: string | null;
  /** The network path a canary engine checks, from its container's label; absent for every other engine. */
  canaryPath?: string;
  /** Its address on the engines network, which the gateway knows it by; empty when it has none. */
  ip: string;
  usedBytes: number;
  limitBytes: number;
  /** The engine's memory cache cap (`--memory-cache-limit`); null when it has none. */
  cacheLimitBytes: number | null;
  /**
   * Estimated stream data in the engine's memory cache. Engines don't report it, so this is the
   * memory used above an idle engine's, at most the cap (see estimateCacheBytes). An engine with
   * its cache on disk has none: 0, and no cap.
   */
  cacheBytes: number;
  /** Whether the engine keeps its cache on disk (ENGINE_CACHE_DIR); absent when it keeps it in memory. */
  cacheOnDisk?: true;
}

/** A size in bytes that an engine container was started with, from its environment; null when unset or 0. */
function engineBytes(env: readonly string[] | null | undefined, name: string): number | null {
  const prefix = `${name}=`;
  const value = env?.findLast((entry) => entry.startsWith(prefix))?.slice(prefix.length);
  if (value === undefined || !/^\d+$/.test(value)) {
    return null;
  }
  const bytes = Number(value);
  return bytes > 0 && Number.isSafeInteger(bytes) ? bytes : null;
}

/** The memory cache cap an engine container was started with, from its environment. */
export function engineCacheLimit(env: readonly string[] | null | undefined): number | null {
  return engineBytes(env, "ACESWARM_MEMORY_CACHE_BYTES");
}

/**
 * Whether an engine container was started with its cache on disk (ENGINE_CACHE_DIR). Its memory
 * cache then stays empty, and its memory stays near an idle engine's.
 */
export function engineCacheOnDisk(env: readonly string[] | null | undefined): boolean {
  return engineBytes(env, "ACESWARM_DISK_CACHE_BYTES") !== null;
}

/**
 * Estimated memory cache use: the memory above an idle engine's, at most the cap. The idle memory is
 * the engine's lowest reading once it finished loading, which an engine sampled soon after it
 * started shows, or IDLE_ENGINE_MEMORY_BYTES when that is lower (an engine first seen with a full
 * cache, such as after a controller restart).
 */
export function estimateCacheBytes(usedBytes: number, lowestBytes: number, cacheLimitBytes: number | null): number {
  const aboveIdle = Math.max(0, usedBytes - Math.min(lowestBytes, IDLE_ENGINE_MEMORY_BYTES));
  return cacheLimitBytes === null ? aboveIdle : Math.min(aboveIdle, cacheLimitBytes);
}

/** Engine containers running, by kind. */
export interface EngineCount {
  /** Engines of one stream: the one it plays from, its standbys on other paths, one it keeps to retry a move. */
  own: number;
  /** Engines of a network path that all its streams share. */
  shared: number;
  /** Canary engines, which check whether sessions start on a network path: one at most. */
  canary: number;
}

/** The kind of an engine, from its container's labels. */
function kindOf(container: ContainerSummary): keyof EngineCount {
  if (container.Labels["aceswarm.canary"] !== undefined) {
    return "canary";
  }
  return container.Labels["aceswarm.shared-path"] === undefined ? "own" : "shared";
}

/** Who an engine container is for, from its labels (see `EngineMemory`). */
function ownerOf(container: ContainerSummary): Pick<EngineMemory, "stream" | "engine" | "sharedPath" | "canaryPath"> {
  const canaryPath = container.Labels["aceswarm.canary"];
  return {
    stream: container.Labels["aceswarm.stream"] ?? "",
    engine: (container.Names[0] ?? container.Id).replace(/^\//, ""),
    sharedPath: container.Labels["aceswarm.shared-path"] ?? null,
    ...(canaryPath !== undefined && { canaryPath }),
  };
}

/** Counts the running engines of a container list; paused, restarting or stopped ones don't count. */
function countRunning(containers: readonly ContainerSummary[]): EngineCount {
  const count: EngineCount = { own: 0, shared: 0, canary: 0 };
  for (const container of containers) {
    if (container.State === "running") {
      count[kindOf(container)] += 1;
    }
  }
  return count;
}

export interface EngineResourceOptions {
  stack: string;
  /** The engines network, which each engine's address is read from. */
  network: string;
  /** Called once for every out-of-memory kill seen. */
  onOomKill: (stream: string) => void;
  /** Told about every run of an engine that ended because its process exited. */
  runs?: Pick<EngineRuns, "end" | "keep">;
  now?: () => number;
}

/**
 * Samples the memory of every engine of the stack and notices the engines whose process exited, so
 * the dashboards show how close engines run to their limit (ENGINE_MEMORY_MB), how full their
 * memory cache is, and how long engines last. The container runtime restarts an engine that exits,
 * such as one the kernel killed for running out of memory, which only shows in its inspect data:
 * the last exit time changes, and OOMKilled is set after such a kill.
 */
export class EngineResourceMonitor {
  private readonly docker: DockerClient;
  private readonly options: EngineResourceOptions;
  private readonly logger: Logger;
  /** Undefined before the first sample, or when the last one could not list the engines. */
  private count: EngineCount | undefined;
  private memory: EngineMemory[] = [];
  /** The last exit time seen per container id, and when the run it was in at that look started. */
  private readonly lastExit = new Map<string, { startedAt: string; finishedAt: string }>();
  /** Lowest memory reading per container id once it finished loading, since its last start. */
  private readonly lowest = new Map<string, { startedAt: string; bytes: number }>();

  constructor(docker: DockerClient, options: EngineResourceOptions, logger: Logger) {
    this.docker = docker;
    this.options = options;
    this.logger = logger.child({ component: "engine-resources" });
  }

  latest(): EngineMemory[] {
    return this.memory;
  }

  /** The engines running at the last sample; undefined before the first, or when it could not list them. */
  running(): EngineCount | undefined {
    return this.count;
  }

  async sample(): Promise<void> {
    let containers: ContainerSummary[];
    try {
      containers = await this.docker.listContainers({
        "aceswarm.stack": this.options.stack,
        "aceswarm.role": "engine",
      });
    } catch (error) {
      // An old count would pass for the engines running now.
      this.count = undefined;
      throw error;
    }
    this.count = countRunning(containers);
    const memory: EngineMemory[] = [];
    const seen = new Set<string>();
    for (const container of containers) {
      seen.add(container.Id);
      const owner = ownerOf(container);
      const details = await this.docker.inspectContainer(container.Id);
      if (details !== undefined) {
        this.checkExit(details, owner);
      }
      if (container.State !== "running") {
        continue;
      }
      const usage = await this.docker.memoryUsage(container.Id);
      if (usage === undefined) {
        continue;
      }
      const ip = details?.NetworkSettings.Networks[this.options.network]?.IPAddress ?? "";
      if (engineCacheOnDisk(details?.Config.Env)) {
        // Nothing to estimate: the stream data is in a file, and what the engine uses above its
        // idle memory is not a cache.
        memory.push({ ...owner, ip, ...usage, cacheLimitBytes: null, cacheBytes: 0, cacheOnDisk: true });
        continue;
      }
      const cacheLimitBytes = engineCacheLimit(details?.Config.Env);
      const cacheBytes = estimateCacheBytes(
        usage.usedBytes,
        this.lowestBytes(details, usage.usedBytes),
        cacheLimitBytes,
      );
      memory.push({ ...owner, ip, ...usage, cacheLimitBytes, cacheBytes });
    }
    for (const id of this.lastExit.keys()) {
      if (!seen.has(id)) {
        this.lastExit.delete(id);
      }
    }
    for (const id of this.lowest.keys()) {
      if (!seen.has(id)) {
        this.lowest.delete(id);
      }
    }
    this.options.runs?.keep(seen);
    this.memory = memory;
  }

  /**
   * Updates and returns the container's lowest memory reading once it finished loading; a restart
   * starts it over. While it loads, IDLE_ENGINE_MEMORY_BYTES stands in. An unreadable start time
   * counts as loaded.
   */
  private lowestBytes(details: ContainerDetails | undefined, usedBytes: number): number {
    if (details === undefined) {
      return usedBytes;
    }
    const startedAt = details.State.StartedAt;
    if ((this.options.now ?? Date.now)() - Date.parse(startedAt) < ENGINE_LOADING_MS) {
      return IDLE_ENGINE_MEMORY_BYTES;
    }
    const previous = this.lowest.get(details.Id);
    const bytes = previous?.startedAt === startedAt ? Math.min(previous.bytes, usedBytes) : usedBytes;
    this.lowest.set(details.Id, { startedAt, bytes });
    return bytes;
  }

  /**
   * Notices that the engine's process exited since the last sample, and tells the runs that ended.
   * That is also how a restart or a removal by the controller looks, which the engine manager tells
   * with its reason (see `EngineRuns`): only a run nobody told yet counts here.
   */
  private checkExit(
    details: ContainerDetails,
    owner: Pick<EngineMemory, "stream" | "engine" | "sharedPath" | "canaryPath">,
  ): void {
    const { stream, engine } = owner;
    const { StartedAt: startedAt, FinishedAt: finishedAt, OOMKilled: oomKilled } = details.State;
    const previous = this.lastExit.get(details.Id);
    this.lastExit.set(details.Id, { startedAt, finishedAt });
    // The first sample of a container only records its last exit, which may predate this process.
    if (previous === undefined || previous.finishedAt === finishedAt) {
      return;
    }
    const exit = oomKilled ? "oom-killed" : "exited";
    const endedAt = Date.parse(finishedAt);
    const started = Date.parse(startedAt);
    const told = (ranFrom: string, until: number, reason: "oom-killed" | "exited"): void => {
      // A container that never started says year 1, which is no run.
      if (Date.parse(ranFrom) > 0 && Date.parse(ranFrom) <= until) {
        this.options.runs?.end({ containerId: details.Id, ...owner, startedAt: ranFrom, endedAt: until }, reason);
      }
    };
    if (started > endedAt) {
      // It runs again: the run the last sample saw ended. An engine that started and exited more
      // than once since then counts as one run.
      told(previous.startedAt, endedAt, exit);
    } else {
      // It has not started again: the run it is in ended. So did the one the last sample saw, if
      // that was another: when and how is not known, but it was over when this one started.
      if (previous.startedAt !== startedAt) {
        told(previous.startedAt, started, "exited");
      }
      told(startedAt, endedAt, exit);
    }
    if (!oomKilled) {
      return;
    }
    this.logger.warn(
      { stream, engine, limitMb: this.limitMb(engine) },
      "engine was killed for running out of memory; raise ENGINE_MEMORY_MB, or lower ENGINE_MEMORY_CACHE_MB (set it if it is 0)",
    );
    this.options.onOomKill(stream);
  }

  private limitMb(engine: string): number | undefined {
    const limit = this.memory.find((entry) => entry.engine === engine)?.limitBytes;
    return limit === undefined ? undefined : Math.round(limit / 1024 / 1024);
  }
}
