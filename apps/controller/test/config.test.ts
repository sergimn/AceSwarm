import { describe, expect, it } from "vitest";
import {
  defaultEngineImage,
  ENGINE_MEMORY_OVERHEAD_MB,
  loadConfig,
  maxEngineMemoryCacheMb,
  minEngineMemoryMb,
} from "../src/config.ts";
import { engineEnvironment, engineMounts } from "../src/engines.ts";

/** The cache settings of an engine that keeps its cache in memory. */
const inMemory = { cacheDir: "", diskCacheMb: 256 };

describe("engine memory settings", () => {
  it("defaults to a memory cache that fits under the engine's memory limit, below the alert", () => {
    const config = loadConfig({});
    expect(config.ENGINE_MEMORY_CACHE_MB).toBe(128);
    expect(config.ENGINE_MEMORY_MB).toBe(512);
    expect(config.ENGINE_MEMORY_MB).toBeGreaterThanOrEqual(minEngineMemoryMb(config.ENGINE_MEMORY_CACHE_MB));
    expect((config.ENGINE_MEMORY_CACHE_MB + ENGINE_MEMORY_OVERHEAD_MB) / config.ENGINE_MEMORY_MB).toBeLessThan(0.85);
  });

  it("asks for 256 MB of room besides the cache, and for a full cache to stay under the 85% alert", () => {
    expect(minEngineMemoryMb(128)).toBe(386);
    expect(minEngineMemoryMb(256)).toBe(537);
    expect(minEngineMemoryMb(512)).toBe(838);
    expect(minEngineMemoryMb(768)).toBe(1139);
    expect(minEngineMemoryMb(1024)).toBe(1440);
  });

  it("refuses a limit too small for the memory cache, and says what to set", () => {
    expect(() => loadConfig({ ENGINE_MEMORY_MB: "768", ENGINE_MEMORY_CACHE_MB: "768" })).toThrow(
      /ENGINE_MEMORY_MB=768 is too small for ENGINE_MEMORY_CACHE_MB=768\. .*256 MB.*up to 200 MB.*at 85% of the limit.*at least 1139, or lower ENGINE_MEMORY_CACHE_MB to at most 452\n.*at ENGINE_MEMORY_MB/s,
    );
    // A limit too small for any cache only asks for a larger limit.
    expect(() => loadConfig({ ENGINE_MEMORY_MB: "200", ENGINE_MEMORY_CACHE_MB: "1" })).toThrow(/at least 257\n/);
    expect(() => loadConfig({ ENGINE_MEMORY_MB: "1138", ENGINE_MEMORY_CACHE_MB: "768" })).toThrow();
    expect(loadConfig({ ENGINE_MEMORY_MB: "1139", ENGINE_MEMORY_CACHE_MB: "768" }).ENGINE_MEMORY_CACHE_MB).toBe(768);
    expect(loadConfig({ ENGINE_MEMORY_MB: "768", ENGINE_MEMORY_CACHE_MB: "256" }).ENGINE_MEMORY_MB).toBe(768);
  });

  it("names the largest cache that fits a limit, consistently with the minimum limit", () => {
    expect(maxEngineMemoryCacheMb(768)).toBe(452);
    expect(maxEngineMemoryCacheMb(1024)).toBe(670);
    expect(maxEngineMemoryCacheMb(1440)).toBe(1024);
    for (let limitMb = 257; limitMb <= 4096; limitMb += 1) {
      const cacheMb = maxEngineMemoryCacheMb(limitMb);
      expect(minEngineMemoryMb(cacheMb), String(limitMb)).toBeLessThanOrEqual(limitMb);
      expect(minEngineMemoryMb(cacheMb + 1), String(limitMb)).toBeGreaterThan(limitMb);
    }
  });

  it("accepts any limit when the cache is left to the engine, and no limit at all", () => {
    expect(loadConfig({ ENGINE_MEMORY_MB: "300", ENGINE_MEMORY_CACHE_MB: "0" }).ENGINE_MEMORY_MB).toBe(300);
    expect(loadConfig({ ENGINE_MEMORY_MB: "0", ENGINE_MEMORY_CACHE_MB: "2048" }).ENGINE_MEMORY_CACHE_MB).toBe(2048);
  });

  it("rejects a cache size that is not a whole number of megabytes in range", () => {
    for (const value of ["512 --evil", "-1", "1.5", "1e15", "65537"]) {
      expect(() => loadConfig({ ENGINE_MEMORY_CACHE_MB: value, ENGINE_MEMORY_MB: "0" }), value).toThrow(
        /ENGINE_MEMORY_CACHE_MB/,
      );
    }
  });

  it("hands the cache size to the engine in bytes", () => {
    expect(
      engineEnvironment({
        gatewayIp: "172.31.250.2",
        dns: "1.1.1.1,9.9.9.9",
        memoryCacheMb: 512,
        logLevel: "info",
        extraFlags: "--x 1",
        ...inMemory,
      }),
    ).toEqual([
      "ACESWARM_GATEWAY=172.31.250.2",
      "ACESWARM_DNS=1.1.1.1,9.9.9.9",
      "ACESWARM_MEMORY_CACHE_BYTES=536870912",
      "ACESWARM_DISK_CACHE_BYTES=0",
      "ACESWARM_ENGINE_LOG_LEVEL=info",
      "ACESWARM_ENGINE_FLAGS=--x 1",
    ]);
    expect(
      engineEnvironment({ gatewayIp: "x", dns: "y", memoryCacheMb: 0, logLevel: "debug", extraFlags: "", ...inMemory }),
    ).toContain("ACESWARM_MEMORY_CACHE_BYTES=0");
  });
});

describe("engine log level", () => {
  it("logs everything by default, and takes the engine's two quieter levels", () => {
    expect(loadConfig({}).ENGINE_LOG_LEVEL).toBe("debug");
    for (const level of ["debug", "info", "error"]) {
      expect(loadConfig({ ENGINE_LOG_LEVEL: level }).ENGINE_LOG_LEVEL).toBe(level);
    }
  });

  it("rejects a level the engine's start script doesn't know", () => {
    for (const level of ["warn", "DEBUG", "info --evil", ""]) {
      expect(() => loadConfig({ ENGINE_LOG_LEVEL: level }), level).toThrow(/ENGINE_LOG_LEVEL/);
    }
  });
});

describe("engine cache on disk", () => {
  it("keeps the cache in memory by default", () => {
    const config = loadConfig({});
    expect(config.ENGINE_CACHE_DIR).toBe("");
    expect(config.ENGINE_DISK_CACHE_MB).toBe(256);
    expect(engineMounts(inMemory)).toEqual([]);
    // The size alone changes nothing: without a folder there is no cache on disk.
    expect(
      engineEnvironment({
        gatewayIp: "x",
        dns: "y",
        memoryCacheMb: 128,
        logLevel: "debug",
        extraFlags: "",
        ...inMemory,
      }),
    ).toContain("ACESWARM_DISK_CACHE_BYTES=0");
  });

  it("mounts the folder into the engine and hands it the cache size in bytes", () => {
    const onDisk = { cacheDir: "/mnt/ssd/aceswarm cache", diskCacheMb: 300 };
    expect(engineMounts(onDisk)).toEqual([{ Type: "bind", Source: "/mnt/ssd/aceswarm cache", Target: "/cache" }]);
    expect(
      engineEnvironment({ gatewayIp: "x", dns: "y", memoryCacheMb: 128, logLevel: "debug", extraFlags: "", ...onDisk }),
    ).toEqual([
      "ACESWARM_GATEWAY=x",
      "ACESWARM_DNS=y",
      "ACESWARM_MEMORY_CACHE_BYTES=134217728",
      "ACESWARM_DISK_CACHE_BYTES=314572800",
      "ACESWARM_ENGINE_LOG_LEVEL=debug",
      "ACESWARM_ENGINE_FLAGS=",
    ]);
  });

  it("only takes the full path of a folder", () => {
    for (const dir of ["/mnt/ssd/aceswarm-cache", "/srv/cache/", "/mnt/My Disk/cache:1", "/var/lib/..cache"]) {
      expect(loadConfig({ ENGINE_CACHE_DIR: dir }).ENGINE_CACHE_DIR, dir).toBe(dir);
    }
    for (const dir of ["cache", "./cache", "~/cache", "/", "//", "/mnt/../etc", "/mnt/./cache", "/mnt/a\nb", " /mnt"]) {
      expect(() => loadConfig({ ENGINE_CACHE_DIR: dir }), dir).toThrow(/ENGINE_CACHE_DIR has to be the full path/);
    }
  });

  it("takes a cache size from 50 MB, the least the engine gives a stream", () => {
    expect(loadConfig({ ENGINE_DISK_CACHE_MB: "50" }).ENGINE_DISK_CACHE_MB).toBe(50);
    expect(loadConfig({ ENGINE_DISK_CACHE_MB: "20480" }).ENGINE_DISK_CACHE_MB).toBe(20_480);
    for (const value of ["49", "0", "-1", "1.5", "256 --evil", "1048577"]) {
      expect(() => loadConfig({ ENGINE_DISK_CACHE_MB: value }), value).toThrow(/ENGINE_DISK_CACHE_MB/);
    }
  });

  it("lets the memory limit go down to what an engine without a memory cache needs", () => {
    const onDisk = { ENGINE_CACHE_DIR: "/mnt/ssd/cache" };
    // Too small for the default 128 MB memory cache, which stays empty with the cache on disk.
    expect(() => loadConfig({ ENGINE_MEMORY_MB: "256" })).toThrow(/too small for ENGINE_MEMORY_CACHE_MB=128/);
    expect(loadConfig({ ...onDisk, ENGINE_MEMORY_MB: "256" }).ENGINE_MEMORY_MB).toBe(256);
    expect(loadConfig({ ...onDisk, ENGINE_MEMORY_MB: "0" }).ENGINE_MEMORY_MB).toBe(0);
    expect(() => loadConfig({ ...onDisk, ENGINE_MEMORY_MB: "255" })).toThrow(
      /ENGINE_MEMORY_MB=255 is too small\. With its cache on disk \(ENGINE_CACHE_DIR\) an engine still needs at least 256 MB/,
    );
  });

  it("takes the folder on every architecture, the arm64 engine included", () => {
    // The arm64 engine's shim answers the disk calls and shows it a smaller memory (engine/arm64-shim.py),
    // so the controller no longer refuses the folder there: the settings read the same on any machine.
    const onDisk = { ENGINE_CACHE_DIR: "/mnt/ssd/cache", ENGINE_DISK_CACHE_MB: "300" };
    expect(loadConfig(onDisk).ENGINE_CACHE_DIR).toBe("/mnt/ssd/cache");
    expect(loadConfig(onDisk).ENGINE_DISK_CACHE_MB).toBe(300);
    expect(loadConfig({})).toEqual(loadConfig({ ENGINE_DISK_CACHE_MB: "256" }));
    // A folder that is no folder is still the first thing to say.
    expect(() => loadConfig({ ENGINE_CACHE_DIR: "cache" })).toThrow(/has to be the full path/);
  });
});

describe("hot standby settings", () => {
  it("keeps standbys on every other path by default, and fails over after 8 s without video", () => {
    const config = loadConfig({});
    expect(config.STANDBY_MAX_PATHS).toBe(0);
    expect(config.STANDBY_FAILOVER_SECONDS).toBe(8);
    expect(loadConfig({ STANDBY_MAX_PATHS: "1", STANDBY_FAILOVER_SECONDS: "3" })).toMatchObject({
      STANDBY_MAX_PATHS: 1,
      STANDBY_FAILOVER_SECONDS: 3,
    });
    expect(() => loadConfig({ STANDBY_FAILOVER_SECONDS: "0" })).toThrow();
  });

  it("starts up to 10 standbys at once by default, and at least one", () => {
    expect(loadConfig({}).STANDBY_START_CONCURRENCY_MAX).toBe(10);
    expect(loadConfig({ STANDBY_START_CONCURRENCY_MAX: "2" }).STANDBY_START_CONCURRENCY_MAX).toBe(2);
    expect(() => loadConfig({ STANDBY_START_CONCURRENCY_MAX: "0" })).toThrow();
  });

  it("moves a stream to the favourite path once it was stable there for 20 s", () => {
    expect(loadConfig({}).FAVOURITE_PATH_STABLE_SECONDS).toBe(20);
    expect(loadConfig({ FAVOURITE_PATH_STABLE_SECONDS: "45" }).FAVOURITE_PATH_STABLE_SECONDS).toBe(45);
    expect(() => loadConfig({ FAVOURITE_PATH_STABLE_SECONDS: "0" })).toThrow();
  });
});

describe("tile previews", () => {
  it("leaves the choice to each browser unless the admin turned on low CPU previews", () => {
    expect(loadConfig({}).LOW_CPU_PREVIEWS).toBe(false);
    // compose.yaml passes "false" while the line in .env stays commented out.
    expect(loadConfig({ LOW_CPU_PREVIEWS: "false" }).LOW_CPU_PREVIEWS).toBe(false);
    for (const value of ["true", "TRUE", "1", "yes", "on"]) {
      expect(loadConfig({ LOW_CPU_PREVIEWS: value }).LOW_CPU_PREVIEWS, value).toBe(true);
    }
  });
});

describe("engines network setting", () => {
  it("is read from what compose.yaml passes, and unknown when an older one passes nothing", () => {
    expect(loadConfig({}).ENGINES_NETWORK_INTERNAL).toBeUndefined();
    expect(loadConfig({ ENGINES_NETWORK_INTERNAL: "true" }).ENGINES_NETWORK_INTERNAL).toBe(true);
    expect(loadConfig({ ENGINES_NETWORK_INTERNAL: "yes" }).ENGINES_NETWORK_INTERNAL).toBe(true);
    expect(loadConfig({ ENGINES_NETWORK_INTERNAL: "false" }).ENGINES_NETWORK_INTERNAL).toBe(false);
  });
});

describe("Hyperactive mode", () => {
  it("is allowed by default, and lasts 10 minutes after it was last asked for", () => {
    const config = loadConfig({});
    expect(config.ALLOW_HYPERACTIVE_MODE).toBe(true);
    expect(config.HIPERACTIVE_TIMEOUT).toBe(10);
    expect(loadConfig({ ALLOW_HYPERACTIVE_MODE: "false" }).ALLOW_HYPERACTIVE_MODE).toBe(false);
  });

  it("takes minutes, fractions of one, and 0 for never", () => {
    expect(loadConfig({ HIPERACTIVE_TIMEOUT: "30" }).HIPERACTIVE_TIMEOUT).toBe(30);
    expect(loadConfig({ HIPERACTIVE_TIMEOUT: "0.5" }).HIPERACTIVE_TIMEOUT).toBe(0.5);
    expect(loadConfig({ HIPERACTIVE_TIMEOUT: "0" }).HIPERACTIVE_TIMEOUT).toBe(0);
    for (const value of ["-1", "ten", "600000"]) {
      expect(() => loadConfig({ HIPERACTIVE_TIMEOUT: value }), value).toThrow(/HIPERACTIVE_TIMEOUT/);
    }
  });

  it("reads HYPERACTIVE_TIMEOUT when HIPERACTIVE_TIMEOUT is not set, and an empty one as not set", () => {
    expect(loadConfig({ HYPERACTIVE_TIMEOUT: "25" }).HIPERACTIVE_TIMEOUT).toBe(25);
    expect(loadConfig({ HIPERACTIVE_TIMEOUT: "15", HYPERACTIVE_TIMEOUT: "25" }).HIPERACTIVE_TIMEOUT).toBe(15);
    // compose.yaml passes both, empty when .env doesn't set them.
    expect(loadConfig({ HIPERACTIVE_TIMEOUT: "", HYPERACTIVE_TIMEOUT: "" }).HIPERACTIVE_TIMEOUT).toBe(10);
    expect(loadConfig({ HIPERACTIVE_TIMEOUT: "", HYPERACTIVE_TIMEOUT: "25" }).HIPERACTIVE_TIMEOUT).toBe(25);
    expect(loadConfig({ HIPERACTIVE_TIMEOUT: " ", HYPERACTIVE_TIMEOUT: "" }).HIPERACTIVE_TIMEOUT).toBe(10);
  });
});

describe("Asleep", () => {
  it("comes after 20 minutes with nobody watching by default, also when compose.yaml passes it empty", () => {
    expect(loadConfig({}).NORMAL_TIMEOUT).toBe(20);
    expect(loadConfig({ NORMAL_TIMEOUT: "" }).NORMAL_TIMEOUT).toBe(20);
    expect(loadConfig({ NORMAL_TIMEOUT: " " }).NORMAL_TIMEOUT).toBe(20);
  });

  it("takes minutes, fractions of one, and 0 for never", () => {
    expect(loadConfig({ NORMAL_TIMEOUT: "45" }).NORMAL_TIMEOUT).toBe(45);
    expect(loadConfig({ NORMAL_TIMEOUT: "0.5" }).NORMAL_TIMEOUT).toBe(0.5);
    expect(loadConfig({ NORMAL_TIMEOUT: "0" }).NORMAL_TIMEOUT).toBe(0);
    for (const value of ["-1", "twenty", "600000"]) {
      expect(() => loadConfig({ NORMAL_TIMEOUT: value }), value).toThrow(/NORMAL_TIMEOUT/);
    }
  });
});

describe("defaultEngineImage", () => {
  it("names the engine of the controller's own release, or main's newest for any other build", () => {
    expect(defaultEngineImage("1.2.0")).toBe("ghcr.io/sergimn/aceswarm-engine:1.2.0");
    expect(defaultEngineImage("1.3.0-rc.1")).toBe("ghcr.io/sergimn/aceswarm-engine:1.3.0-rc.1");
    expect(defaultEngineImage("edge")).toBe("ghcr.io/sergimn/aceswarm-engine:edge");
    expect(defaultEngineImage("dev")).toBe("ghcr.io/sergimn/aceswarm-engine:edge");
  });

  it("is the engine of the version the config's environment names, unless ENGINE_IMAGE is set", () => {
    expect(loadConfig({ ACESWARM_VERSION: "1.2.0" }).ENGINE_IMAGE).toBe("ghcr.io/sergimn/aceswarm-engine:1.2.0");
    expect(loadConfig({}).ENGINE_IMAGE).toBe("ghcr.io/sergimn/aceswarm-engine:edge");
    expect(loadConfig({ ACESWARM_VERSION: "1.2.0", ENGINE_IMAGE: "example/engine:1" }).ENGINE_IMAGE).toBe(
      "example/engine:1",
    );
  });
});
