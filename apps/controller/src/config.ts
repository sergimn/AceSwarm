import { envBool, envInt, parseEnv } from "@aceswarm/shared/env";
import { buildInfo, isReleaseVersion } from "@aceswarm/shared/version";
import { z } from "zod";
import { parseInternal } from "./engines-network.ts";

/**
 * The engine image of the controller's own version, which compose.yaml also names: a release's
 * engine, or main's newest (`edge`) for any other build.
 */
export function defaultEngineImage(version: string): string {
  const tag = isReleaseVersion(version) ? version : "edge";
  return `ghcr.io/sergimn/aceswarm-engine:${tag}`;
}

/**
 * What an engine uses besides its memory cache, as the dashboards count it: 146 to 162 MB in
 * testing, rounded up so that an engine at the minimum limit stays clear of the memory alert.
 */
export const ENGINE_MEMORY_OVERHEAD_MB = 200;
/** Share of its limit, in percent, above which an engine sets off the AceSwarmEngineMemoryHigh alert. */
const ENGINE_MEMORY_ALERT_PERCENT = 85;
/** Room an engine needs besides its memory cache, whatever the alert says. */
const ENGINE_MEMORY_MIN_ROOM_MB = 256;

/**
 * The smallest memory limit that suits an engine with this memory cache: 256 MB of room besides
 * the cache, and enough that an engine with a full cache stays under the memory alert.
 */
export function minEngineMemoryMb(cacheMb: number): number {
  return Math.max(
    cacheMb + ENGINE_MEMORY_MIN_ROOM_MB,
    Math.ceil(((cacheMb + ENGINE_MEMORY_OVERHEAD_MB) * 100) / ENGINE_MEMORY_ALERT_PERCENT),
  );
}

/** The largest memory cache that suits this memory limit (the inverse of minEngineMemoryMb). */
export function maxEngineMemoryCacheMb(limitMb: number): number {
  return Math.min(
    limitMb - ENGINE_MEMORY_MIN_ROOM_MB,
    Math.floor((limitMb * ENGINE_MEMORY_ALERT_PERCENT) / 100) - ENGINE_MEMORY_OVERHEAD_MB,
  );
}

/** The engine never gives a stream less cache on disk than this (its `live_cache_min_size`). */
const MIN_ENGINE_DISK_CACHE_MB = 50;

/**
 * Whether this can be the host folder of ENGINE_CACHE_DIR: a full, plain path. Control characters
 * are out because the path travels in a Docker API call and in log lines.
 */
function isHostFolder(dir: string): boolean {
  if (!dir.startsWith("/") || /\p{Cc}/u.test(dir)) {
    return false;
  }
  const parts = dir.split("/").filter((part) => part.length > 0);
  return parts.length > 0 && parts.every((part) => part !== "." && part !== "..");
}

/** A number of minutes, fractions too (0.5 is half a minute); at most a year. */
function minutes(defaultValue: number): z.ZodDefault<z.ZodCoercedNumber> {
  return z.coerce.number().min(0).max(525_600).default(defaultValue);
}

/** Docker API endpoint. Always a socket proxy, never the raw socket. */
const dockerHost = z
  .string()
  .default("tcp://docker-proxy:2375")
  .transform((value) => value.replace(/^tcp:\/\//, "http://").replace(/\/+$/, ""));

/** Label value that marks engines owned by this stack, so several stacks can share a host. */
const stackName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]*$/)
  .default("aceswarm");

/** How much an engine logs (ENGINE_LOG_LEVEL), as engine/start-*.sh take it. */
export const ENGINE_LOG_LEVELS = ["debug", "info", "error"] as const;
export type EngineLogLevel = (typeof ENGINE_LOG_LEVELS)[number];

const schema = z
  .object({
    PORT: envInt(8080),
    DATA_DIR: z.string().default("/data"),
    UI_DIR: z.string().default(new URL("../public", import.meta.url).pathname),
    DOCKER_HOST: dockerHost,
    STACK_NAME: stackName,
    // Unset, the engine of the controller's own version: see loadConfig.
    ENGINE_IMAGE: z.string(),
    ENGINE_NETWORK: z.string().default("aceswarm_engines"),
    /**
     * The engines network is internal (ACESWARM_ENGINES_INTERNAL, which compose.yaml also gives the
     * network). The controller only checks that it suits the container runtime: see `EnginesNetworkCheck`.
     */
    ENGINES_NETWORK_INTERNAL: z
      .string()
      .optional()
      .transform((value) => (value === undefined ? undefined : parseInternal(value))),
    /** Address of the network gateway on the engines network; engines use it as default route. */
    ENGINE_GATEWAY_IP: z.ipv4().default("172.31.250.2"),
    /**
     * Addresses Docker gives containers on the engines network (its ip_range), engines included.
     * Requests from them are refused: engines run untrusted P2P software. The network's gateway
     * address is outside the range, because published ports can arrive through it.
     */
    ENGINE_IP_RANGE: z.cidrv4().default("172.31.250.128/25"),
    ENGINE_HTTP_PORT: envInt(6878),
    /** Memory limit of each engine container; 0 sets none. */
    ENGINE_MEMORY_MB: envInt(512),
    /**
     * How much stream data an engine keeps in memory (the engine's `--memory-cache-limit`). Without a
     * cap an engine grows for over an hour, to about 1.7 GB in testing. 0 leaves it to the engine.
     */
    ENGINE_MEMORY_CACHE_MB: z.coerce.number().int().min(0).max(65_536).default(128),
    /**
     * A folder on the host where engines keep their stream cache instead of in memory; empty keeps
     * it in memory. It is mounted into every engine, which makes a folder of its own in it (see
     * engine/entrypoint.sh). The container runtime does not make the folder: a path under a disk
     * that is not mounted then fails, rather than fill the disk below it.
     */
    ENGINE_CACHE_DIR: z
      .string()
      .default("")
      .refine((dir) => dir === "" || isHostFolder(dir), {
        message:
          "ENGINE_CACHE_DIR has to be the full path of a folder on the host, such as /mnt/ssd/aceswarm-cache " +
          '(it starts with "/", is not "/" itself, and has no "." or ".." parts)',
      }),
    /**
     * Size of the cache on disk of each engine, which then stops growing and is written over in
     * place (the engine's `--disk-cache-limit`). The engine gives every stream it plays at least 50 MB.
     */
    ENGINE_DISK_CACHE_MB: z.coerce.number().int().min(MIN_ENGINE_DISK_CACHE_MB).max(1_048_576).default(256),
    /** How often engine memory is sampled for the metrics. */
    ENGINE_STATS_SECONDS: envInt(15),
    /**
     * How much each engine logs: `debug` (all it has to say), `info` (the x86_64 engine's own
     * default) or `error`. Every line says its level (engine/sitecustomize.py). Engines started after
     * a change use it.
     */
    ENGINE_LOG_LEVEL: z.enum(ENGINE_LOG_LEVELS).default("debug"),
    ENGINE_EXTRA_FLAGS: z.string().default(""),
    /** DNS servers for engines, reached through the gateway like the rest of their traffic. */
    ENGINE_DNS: z.string().default("1.1.1.1,9.9.9.9"),
    ENGINE_READY_TIMEOUT_SECONDS: envInt(90),
    /** Names that exist only on the backend network, so these calls never cross the engines network. */
    TRANSCODER_URL: z.string().default("http://transcoder-api:8081"),
    NETGW_URL: z.string().default("http://netgw-api:8082"),
    PATH_STRATEGY: z.enum(["sticky-best", "round-robin"]).default("sticky-best"),
    /** After a path switch, wait this long before another switch unless the path goes down. */
    PATH_MIN_DWELL_SECONDS: envInt(300),
    TICK_MS: envInt(2000),
    STALL_SECONDS: envInt(20),
    STARTUP_GRACE_SECONDS: envInt(90),
    RECOVERY_BASE_DELAY_SECONDS: envInt(5),
    RECOVERY_MAX_DELAY_SECONDS: envInt(300),
    /**
     * While a stream's broadcast sends nothing new (the transcoder found its live edge stale, see
     * STALE_SOURCE_SECONDS there), the first wait before the next new engine. It doubles
     * up to RECOVERY_MAX_DELAY_SECONDS, and the stream keeps trying until the broadcast is back.
     */
    STALE_SOURCE_RETRY_SECONDS: z.coerce.number().int().min(1).default(30),
    HANDOVER_TIMEOUT_SECONDS: envInt(120),
    /**
     * How many streams at once may keep the new engine of a failed move, to try again on it rather
     * than on a new one that starts from no peers. Each is an engine more; 0 turns this off.
     */
    MAX_KEPT_ENGINES: envInt(2),
    /**
     * A network path that may not start streams (one stream could not load its content there while
     * it loads elsewhere) is checked by a canary engine of its own once it has been so for this
     * long, and a path that still doesn't start streams again after a wait that doubles each time,
     * up to PATH_CANARY_MAX_WAIT_SECONDS. 0 turns the canary off.
     */
    PATH_CANARY_DELAY_SECONDS: envInt(60),
    PATH_CANARY_MAX_WAIT_SECONDS: z.coerce.number().int().min(1).default(600),
    /**
     * Hot standby (a switch in the UI, on by default) keeps an engine on every other path that
     * already pulls each stream. This limits how many other paths each stream keeps one on, best
     * first; 0 means all of them.
     */
    STANDBY_MAX_PATHS: envInt(0),
    /**
     * How many standbys start at once across all streams: each starts an engine (or a session on a
     * path's shared engine, which may have to start first), which costs memory and CPU while it
     * starts. A stream that starts already races its standbys on the other paths, so a controller
     * that starts many streams wants many at once.
     */
    STANDBY_START_CONCURRENCY_MAX: z.coerce.number().int().min(1).default(10),
    /**
     * A stream with a hot standby fails over once no new video came for this long, before the stall
     * that STALL_SECONDS waits for.
     */
    STANDBY_FAILOVER_SECONDS: z.coerce.number().int().min(1).default(8),
    /**
     * With a favourite path chosen (under Settings in the UI) and hot standby on, a stream on another
     * path moves to it once its standby there was hot for this long without a break.
     */
    FAVOURITE_PATH_STABLE_SECONDS: z.coerce.number().int().min(1).default(20),
    /**
     * A path's shared engine restarts once more than this many of its streams
     * failed within SHARED_ENGINE_FAILURE_WINDOW_SECONDS (or when the stream someone watches fails).
     */
    SHARED_ENGINE_MAX_FAILURES: envInt(2),
    SHARED_ENGINE_FAILURE_WINDOW_SECONDS: envInt(60),
    /**
     * How often a player showing a stream full screen reports it; it counts as gone after missing two.
     * Players report at most every 5 s.
     */
    VIEWER_PING_SECONDS: z.coerce.number().int().min(5).default(60),
    /**
     * The tiles only show thumbnails, on every screen: browsers can't choose Live video under
     * Settings. The transcoder reads the same setting and makes no live previews.
     */
    LOW_CPU_PREVIEWS: envBool(false),
    /** Settings in the UI may turn Hyperactive mode on; the controller refuses it otherwise. */
    ALLOW_HYPERACTIVE_MODE: envBool(true),
    /**
     * Minutes after Hyperactive mode was last asked for that it goes back to Normal; 0 never does.
     * HYPERACTIVE_TIMEOUT is read too, when this one is not set (see `loadConfig`).
     */
    HIPERACTIVE_TIMEOUT: minutes(10),
    /** Minutes with nobody watching any stream after which Normal mode falls asleep; 0 never does. */
    NORMAL_TIMEOUT: minutes(20),
  })
  .superRefine((config, ctx) => {
    // An engine whose full cache doesn't fit under its limit is killed over and over, or sets off
    // the memory alert for good.
    const cacheMb = config.ENGINE_MEMORY_CACHE_MB;
    const limitMb = config.ENGINE_MEMORY_MB;
    if (config.ENGINE_CACHE_DIR !== "") {
      // With the cache on disk the memory cache stays empty, so only the engine itself has to fit.
      const minMb = minEngineMemoryMb(0);
      if (limitMb !== 0 && limitMb < minMb) {
        ctx.addIssue({
          code: "custom",
          path: ["ENGINE_MEMORY_MB"],
          message:
            `ENGINE_MEMORY_MB=${String(limitMb)} is too small. With its cache on disk (ENGINE_CACHE_DIR) an ` +
            `engine still needs at least ${String(minMb)} MB`,
        });
      }
      return;
    }
    const minMb = minEngineMemoryMb(cacheMb);
    if (cacheMb === 0 || limitMb === 0 || limitMb >= minMb) {
      return;
    }
    // Leaving the cache to the engine is no way out: uncapped, an engine outgrows any small limit.
    const maxCacheMb = maxEngineMemoryCacheMb(limitMb);
    ctx.addIssue({
      code: "custom",
      path: ["ENGINE_MEMORY_MB"],
      message:
        `ENGINE_MEMORY_MB=${String(limitMb)} is too small for ENGINE_MEMORY_CACHE_MB=${String(cacheMb)}. An ` +
        `engine needs at least ${String(ENGINE_MEMORY_MIN_ROOM_MB)} MB besides its cache, and with a full cache ` +
        `it uses up to ${String(ENGINE_MEMORY_OVERHEAD_MB)} MB more than the cache, which has to stay under the ` +
        `memory alert at ${String(ENGINE_MEMORY_ALERT_PERCENT)}% of the limit. Raise ENGINE_MEMORY_MB to at ` +
        `least ${String(minMb)}` +
        (maxCacheMb >= 1 ? `, or lower ENGINE_MEMORY_CACHE_MB to at most ${String(maxCacheMb)}` : ""),
    });
  });

export type Config = z.infer<typeof schema>;

/** The timeouts' variables that compose passes empty when `.env` doesn't set them (see compose.yaml). */
const TIMEOUT_VARIABLES = new Set(["HIPERACTIVE_TIMEOUT", "HYPERACTIVE_TIMEOUT", "NORMAL_TIMEOUT"]);

/**
 * The same variables, with an empty timeout left out (so that it has its default, where a number
 * read from "" would be 0, which never times out), and HYPERACTIVE_TIMEOUT taken for
 * HIPERACTIVE_TIMEOUT when only that is set: the mode's name has a "y".
 */
function withAliases(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const set = Object.fromEntries(
    Object.entries(env).filter(([name, value]) => !TIMEOUT_VARIABLES.has(name) || value?.trim() !== ""),
  );
  set["HIPERACTIVE_TIMEOUT"] ??= set["HYPERACTIVE_TIMEOUT"];
  return set;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const set = withAliases(env);
  set["ENGINE_IMAGE"] ??= defaultEngineImage(buildInfo(env).version);
  return parseEnv(schema, set);
}

const cleanupSchema = z.object({ DOCKER_HOST: dockerHost, STACK_NAME: stackName });

export type CleanupConfig = z.infer<typeof cleanupSchema>;

/** The settings of the cleanup service (`src/cleanup.ts`), which shares the controller's image. */
export function loadCleanupConfig(env: Record<string, string | undefined> = process.env): CleanupConfig {
  return parseEnv(cleanupSchema, env);
}
