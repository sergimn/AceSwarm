import { Gauge, type Registry } from "@prometheus-io/client";
import type { EngineDiskCache, EngineVersion } from "./acestream.ts";
import type { EngineMemory } from "./engine-resources.ts";

/**
 * The labels of the engine gauges. `engine` is the container's name, which every new engine
 * changes; `role` and `path` say what the engine is for (see `EngineRole`) and stay the same from
 * one engine to the next, so a dashboard that leaves `engine` out draws one line for each place.
 */
export const ENGINE_LABELS = ["stream", "engine", "role", "path"] as const;

type EngineLabel = (typeof ENGINE_LABELS)[number];

/** The gauges of each engine, filled anew at every scrape. */
export type EngineGauges = Record<
  "memory" | "memoryLimit" | "cache" | "cacheLimit" | "connected" | "diskCacheLimit" | "diskFree",
  Gauge<EngineLabel>
> & {
  info: Gauge<EngineLabel | "version" | "platform">;
  diskCache: Gauge<EngineLabel | "state">;
};

/** What the engine gauges show besides the engines' containers, read at scrape time. */
export interface EngineSources {
  /** What the engine with this container name said about itself; undefined while unknown. No info series without it. */
  engineVersion?: (engine: string) => EngineVersion | undefined;
  /**
   * Whether the engine of this container said it is connected to the Internet when it was last
   * asked (see `EngineConnections.of`); undefined when it gave no answer. Without it, engines have no
   * such series.
   */
  engineConnected?: (engine: string) => boolean | undefined;
  /**
   * What the engine of this container last said of its cache (see `EngineDiskCaches.of`); undefined
   * when it said nothing lately. Only engines with their cache on disk have such series.
   */
  engineDiskCache?: (engine: string) => EngineDiskCache | undefined;
}

export function engineGauges(registers: Registry[]): EngineGauges {
  const gauge = (name: string, help: string): Gauge<EngineLabel> =>
    new Gauge({ name, help, labelNames: ENGINE_LABELS, registers });
  return {
    memory: gauge(
      "aceswarm_engine_memory_bytes",
      "Memory used by each engine container, without reclaimable page cache. role and path: what the engine is for",
    ),
    memoryLimit: gauge("aceswarm_engine_memory_limit_bytes", "Memory limit of each engine container"),
    cache: gauge(
      "aceswarm_engine_memory_cache_bytes",
      "Estimated stream data in each engine's memory cache: its memory above an idle engine's, at most the cap; 0 with the cache on disk",
    ),
    cacheLimit: gauge(
      "aceswarm_engine_memory_cache_limit_bytes",
      "Memory cache cap of each engine (ENGINE_MEMORY_CACHE_MB when it started); missing when it has none, or keeps its cache on disk",
    ),
    info: new Gauge({
      name: "aceswarm_engine_info",
      help:
        "What each engine said about itself when it last became ready (value is always 1): its version and the " +
        "platform it was built for (empty when it doesn't say). role and path: what the engine is for",
      labelNames: [...ENGINE_LABELS, "version", "platform"],
      registers,
    }),
    connected: gauge(
      "aceswarm_engine_connected",
      "Whether each engine says it is connected to the Internet (get_network_connection_status): 1 when it is, " +
        "0 when it is not, as it last answered (asked every minute); no value before its first answer, nor after " +
        "an ask it did not answer. The engine is connected when it can open a TCP connection to port 443 of " +
        "www.google.com, www.wikipedia.org, www.amazon.com or www.microsoft.com, so this says nothing of " +
        "Acestream's lookup servers",
    ),
    diskCache: new Gauge({
      name: "aceswarm_engine_disk_cache_bytes",
      help:
        "Stream data in the cache of each engine with its cache on disk (ENGINE_CACHE_DIR), as the engine says in " +
        "the stats of the sessions streams play from (disk_cache_stats), by what the engine counts it as: active " +
        "(active_inuse) or inactive (inactive_inuse). Read with every check of a stream that plays from the " +
        "engine, and kept for up to 30 s after the last check that gave them: an engine no stream plays from (a " +
        "hot standby, a kept engine, the canary) has no value after that, and one with its cache in memory none",
      labelNames: [...ENGINE_LABELS, "state"],
      registers,
    }),
    diskCacheLimit: gauge(
      "aceswarm_engine_disk_cache_limit_bytes",
      "Limit of each engine's cache on disk, as the engine says (disk_cache_limit, from ENGINE_DISK_CACHE_MB); " +
        "the same engines as aceswarm_engine_disk_cache_bytes",
    ),
    diskFree: gauge(
      "aceswarm_engine_disk_cache_free_bytes",
      "Free space on the disk that holds each engine's cache folder (ENGINE_CACHE_DIR), as the engine says " +
        "(avail in disk_cache_stats); the engines on one disk say the same. The same engines as " +
        "aceswarm_engine_disk_cache_bytes",
    ),
  };
}

/** Sets the gauges of one engine, under these labels. */
export function setEngineFigures(
  gauges: EngineGauges,
  engine: EngineMemory,
  labels: Record<EngineLabel, string>,
  sources: EngineSources,
): void {
  gauges.memory.set(labels, engine.usedBytes);
  gauges.memoryLimit.set(labels, engine.limitBytes);
  gauges.cache.set(labels, engine.cacheBytes);
  if (engine.cacheLimitBytes !== null) {
    gauges.cacheLimit.set(labels, engine.cacheLimitBytes);
  }
  const version = sources.engineVersion?.(engine.engine);
  if (version !== undefined) {
    gauges.info.set({ ...labels, version: version.version, platform: version.platform ?? "" }, 1);
  }
  const connected = sources.engineConnected?.(engine.engine);
  if (connected !== undefined) {
    gauges.connected.set(labels, connected ? 1 : 0);
  }
  // An engine with its cache in memory answers with figures of a disk cache it doesn't use.
  const disk = engine.cacheOnDisk ? sources.engineDiskCache?.(engine.engine) : undefined;
  if (disk === undefined) {
    return;
  }
  gauges.diskCache.set({ ...labels, state: "active" }, disk.activeBytes);
  gauges.diskCache.set({ ...labels, state: "inactive" }, disk.inactiveBytes);
  gauges.diskCacheLimit.set(labels, disk.limitBytes);
  gauges.diskFree.set(labels, disk.freeBytes);
}
