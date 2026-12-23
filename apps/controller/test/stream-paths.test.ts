import type { PathStatus, StartHealthState } from "@aceswarm/shared/api-types";
import { createLogger } from "@aceswarm/shared/logger";
import { describe, expect, it } from "vitest";
import type { Health } from "../src/health.ts";
import { FAILED_START_BLAME_MS, FAILED_START_HOLD_MS, StreamPaths } from "../src/stream-paths.ts";

function path(id: string, score: number, up = true): PathStatus {
  return {
    id,
    kind: id === "direct" ? "direct" : "wireguard",
    label: id,
    up,
    rttMs: 20,
    loss: 0,
    handshakeAgeSeconds: null,
    score,
    lastProbeAt: null,
    error: null,
  };
}

/** Every path may be used and starts streams, and none is the favourite. */
const ANY_PATH = {
  pathAllowed: () => true,
  pathLoad: () => new Map<string, number>(),
  favouritePath: () => null,
  startHealth: () => "ok" as const,
  canaryChecks: () => false,
  opensFromFile: () => false,
  strategy: "sticky-best" as const,
  logger: createLogger("test", "silent"),
};

/** A stream on the direct path that may also use two WireGuard paths, the first a bit better by its probes. */
function paths(): StreamPaths {
  const all = [path("direct", 1), path("wg:a", 0.9), path("wg:b", 0.85)];
  return new StreamPaths({
    ...ANY_PATH,
    paths: () => all,
  });
}

/** What the stream's history on `wg:a` does to its place among the standby candidates. */
function candidatesAfter(health: Health): string[] {
  const streamPaths = paths();
  for (let check = 0; check < 200; check += 1) {
    streamPaths.rememberHealth("wg:a", health);
  }
  return streamPaths.standbyCandidates("direct");
}

describe("what a stream remembers about its paths", () => {
  it("counts a stall against the path it happened on", () => {
    expect(paths().standbyCandidates("direct")).toEqual(["wg:a", "wg:b"]);
    const stalled: Health = { state: "stalled", healthy: false, reason: "no new video for 30s" };
    expect(candidatesAfter(stalled)).toEqual(["wg:b", "wg:a"]);
  });

  it("holds nothing against a path while the stream starts or its broadcast sends nothing new", () => {
    const starting: Health = { state: "starting", healthy: false, reason: "waiting for video" };
    const quiet: Health = { state: "stale-source", healthy: false, reason: "no new data from the broadcast for 61s" };
    expect(candidatesAfter(starting)).toEqual(["wg:a", "wg:b"]);
    expect(candidatesAfter(quiet)).toEqual(["wg:a", "wg:b"]);
  });

  it("holds nothing against a path for an engine that serves the broadcast too far behind", () => {
    const lagging: Health = {
      state: "stalled",
      healthy: false,
      reason: "the engine serves the broadcast 103s late",
      lagging: true,
    };
    expect(candidatesAfter(lagging)).toEqual(["wg:a", "wg:b"]);
  });
});

/** A stream that may use `all` except the paths in `off`, with `favourite` set. */
function withFavourite(favourite: string | null, all: PathStatus[], off: string[] = []): StreamPaths {
  return new StreamPaths({
    ...ANY_PATH,
    paths: () => all,
    pathAllowed: (id) => !off.includes(id),
    favouritePath: () => favourite,
  });
}

describe("the favourite path", () => {
  const all = [path("direct", 1), path("wg:a", 0.9), path("wg:b", 0.85)];

  it("comes first among the standby candidates, whatever its score", () => {
    expect(withFavourite("wg:b", all).standbyCandidates("direct")).toEqual(["wg:b", "wg:a"]);
    expect(withFavourite("direct", all).standbyCandidates("wg:a")).toEqual(["direct", "wg:b"]);
    // The stream plays on it: the others in their order.
    expect(withFavourite("direct", all).standbyCandidates("direct")).toEqual(["wg:a", "wg:b"]);
    expect(withFavourite(null, all).standbyCandidates("direct")).toEqual(["wg:a", "wg:b"]);
  });

  it("counts only while the stream may move to it: it is up, and the policy allows it", () => {
    expect(withFavourite("wg:b", all).favourite()).toBe("wg:b");
    expect(withFavourite(null, all).favourite()).toBeUndefined();
    const down = [path("direct", 1), path("wg:a", 0.9), path("wg:b", 0.85, false)];
    expect(withFavourite("wg:b", down).favourite()).toBeUndefined();
    expect(withFavourite("wg:b", down).standbyCandidates("direct")).toEqual(["wg:a"]);
    // WireGuard only turns the direct path off.
    expect(withFavourite("direct", all, ["direct"]).favourite()).toBeUndefined();
    // A path the gateway doesn't have, or while its paths are unknown.
    expect(withFavourite("wg:gone", all).favourite()).toBeUndefined();
    expect(withFavourite("wg:b", []).favourite()).toBeUndefined();
  });

  it("is where a stream starts, unless the path it used last is up", () => {
    expect(withFavourite("wg:b", all).forStart(null)).toBe("wg:b");
    expect(withFavourite("wg:b", all).forStart("wg:a")).toBe("wg:a");
    expect(withFavourite(null, all).forStart(null)).toBe("direct");
    // One where a session of the stream could not load its content comes after the others.
    const failed = withFavourite("wg:b", all);
    failed.failedToOpen("wg:b", true);
    expect(failed.forStart(null)).toBe("direct");
  });
});

/**
 * A stream whose favourite is the direct path, where sessions start as `health` says for each path,
 * and which the canary checks while they don't (unless `canaryChecks` says otherwise).
 */
function withStartHealth(
  health: Record<string, StartHealthState>,
  all: PathStatus[],
  canaryChecks: (path: string) => boolean = () => true,
  opensFromFile = false,
): StreamPaths {
  return new StreamPaths({
    ...ANY_PATH,
    paths: () => all,
    favouritePath: () => "direct",
    startHealth: (id) => health[id] ?? "ok",
    canaryChecks,
    opensFromFile: () => opensFromFile,
  });
}

describe("a path that can't start streams", () => {
  const all = [path("direct", 1), path("wg:a", 0.9), path("wg:b", 0.85)];

  it("is left out of a start, a path switch, the standbys and the favourite path", () => {
    const streamPaths = withStartHealth({ direct: "failing" }, all);
    expect(streamPaths.avoided("direct")).toBe(true);
    expect(streamPaths.forStart(null)).toBe("wg:a");
    // Also for a stream whose saved path it is.
    expect(streamPaths.forStart("direct")).toBe("wg:a");
    expect(streamPaths.switchTarget("wg:a")).toBe("wg:b");
    expect(streamPaths.standbyCandidates("wg:a")).toEqual(["wg:b"]);
    expect(streamPaths.favourite()).toBeUndefined();
    expect(streamPaths.hasAlternative("wg:a")).toBe(true);
    expect(withStartHealth({ direct: "failing", "wg:b": "failing" }, all).hasAlternative("wg:a")).toBe(false);
  });

  it("is still chosen while it only may not start streams", () => {
    const streamPaths = withStartHealth({ direct: "suspect" }, all);
    expect(streamPaths.avoided("direct")).toBe(false);
    expect(streamPaths.forStart(null)).toBe("direct");
    expect(streamPaths.standbyCandidates("wg:a")).toEqual(["direct", "wg:b"]);
    expect(streamPaths.favourite()).toBe("direct");
  });

  it("is chosen like any other while the canary doesn't check it, so that a stream's try finds when it works again", () => {
    // The canary is off, or no stream plays on another path to check it with.
    const streamPaths = withStartHealth({ direct: "failing" }, all, () => false);
    expect(streamPaths.avoided("direct")).toBe(false);
    expect(streamPaths.forStart(null)).toBe("direct");
    expect(streamPaths.standbyCandidates("wg:a")).toEqual(["direct", "wg:b"]);
    expect(streamPaths.favourite()).toBe("direct");
    expect(streamPaths.canSwitch("direct", 0, 300_000)).toBe(false);
  });

  it("is chosen when no other path that is up can start streams, rather than wait", () => {
    const streamPaths = withStartHealth({ direct: "failing", "wg:a": "failing" }, [
      ...all.slice(0, 2),
      path("wg:b", 0.85, false),
    ]);
    expect(streamPaths.avoided("direct")).toBe(false);
    expect(streamPaths.forStart(null)).toBe("direct");
    expect(streamPaths.switchTarget("direct")).toBe("wg:a");
    expect(streamPaths.standbyCandidates("direct")).toEqual(["wg:a"]);
  });

  it("is chosen like any other by a stream that opens from its kept transport file, which needs no lookup", () => {
    for (const state of ["failing", "known-only"] as const) {
      const streamPaths = withStartHealth({ direct: state }, all, () => true, true);
      expect(streamPaths.failing("direct")).toBe(false);
      expect(streamPaths.avoided("direct")).toBe(false);
      expect(streamPaths.forStart(null)).toBe("direct");
      expect(streamPaths.standbyCandidates("wg:a")).toEqual(["direct", "wg:b"]);
      expect(streamPaths.favourite()).toBe("direct");
      expect(streamPaths.canSwitch("direct", 0, 300_000)).toBe(false);
    }
  });

  it("starts only streams with a kept transport file while it is known-only: one without is kept off it", () => {
    const streamPaths = withStartHealth({ direct: "known-only" }, all);
    expect(streamPaths.failing("direct")).toBe(true);
    expect(streamPaths.avoided("direct")).toBe(true);
    expect(streamPaths.forStart(null)).toBe("wg:a");
    expect(streamPaths.standbyCandidates("wg:a")).toEqual(["wg:b"]);
  });

  it("is left by a stream that stalls there without waiting for the dwell time, when another path can start streams", () => {
    const streamPaths = withStartHealth({ direct: "failing" }, all);
    expect(streamPaths.canSwitch("direct", 0, 300_000)).toBe(true);
    expect(streamPaths.canSwitch("wg:a", 0, 300_000)).toBe(false);
    const everywhere = withStartHealth({ direct: "failing", "wg:a": "failing", "wg:b": "failing" }, all);
    expect(everywhere.canSwitch("direct", 0, 300_000)).toBe(false);
  });
});

/** A stream on three paths, the direct one best by its probes, on a clock the test sets. */
function onClock(all = [path("direct", 1), path("wg:a", 0.9), path("wg:b", 0.85)]) {
  const clock = { now: 0 };
  const streamPaths = new StreamPaths({
    ...ANY_PATH,
    paths: () => all,
    now: () => clock.now,
  });
  return { clock, streamPaths };
}

/** The paths of a stream's starts, one per gap, that all fail (to load its content while `loadFails`), each a gap after the last. */
function tries(streamPaths: StreamPaths, clock: { now: number }, gaps: number[], loadFails = () => true) {
  const starts: (string | undefined)[] = [];
  let remembered: string | null = null;
  for (const gapMs of gaps) {
    const start = streamPaths.forStart(remembered);
    starts.push(start);
    streamPaths.failedToOpen(start ?? "none", loadFails());
    remembered = start ?? null;
    clock.now += gapMs;
  }
  return starts;
}

/** The stream's history on each path. */
function memoryOf(streamPaths: StreamPaths): Map<string, number> {
  return (streamPaths as unknown as { memory: Map<string, number> }).memory;
}

describe("a path where a session of the stream could not load its content", () => {
  it("comes after the stream's other paths for its starts: it starts on each in turn, and on none twice in a row", () => {
    const { clock, streamPaths } = onClock();
    // Its content loads on none of them: it stays where it is, while they all failed lately.
    expect(
      tries(
        streamPaths,
        clock,
        Array.from({ length: 5 }, () => 90_000),
      ),
    ).toEqual(["direct", "wg:a", "wg:b", "wg:b", "wg:b"]);
    // Then from the one where that was longest ago.
    clock.now = FAILED_START_HOLD_MS;
    expect(streamPaths.forStart("wg:b")).toBe("direct");
  });

  it("starts on each path in turn also when its tries are further apart than the hold, never on two alone", () => {
    const { clock, streamPaths } = onClock();
    expect(
      tries(
        streamPaths,
        clock,
        Array.from({ length: 7 }, () => 6 * 60_000),
      ),
    ).toEqual(["direct", "wg:a", "wg:b", "direct", "wg:a", "wg:b", "direct"]);
  });

  it("starts on each path in turn on the recovery ladder's delays", () => {
    const { clock, streamPaths } = onClock();
    // 5 s doubling up to 300 s between tries, and a minute for each failed open.
    const gaps = [5, 10, 20, 40, 80, 160, 300, 300, 300, 300, 300, 300].map((delay) => (delay + 60) * 1000);
    // It stays while they all failed within the hold.
    expect(tries(streamPaths, clock, gaps)).toEqual([
      // Each in turn, then it stays.
      "direct",
      "wg:a",
      "wg:b",
      "wg:b",
      "wg:b",
      "wg:b",
      // Each in turn again.
      "direct",
      "wg:a",
      "wg:b",
      "direct",
      "wg:a",
      "wg:b",
    ]);
  });

  it("is chosen like any other again once the stream played, there or elsewhere", () => {
    const { streamPaths } = onClock();
    streamPaths.failedToOpen("direct", true);
    streamPaths.rememberHealth("direct", { state: "starting", healthy: false, reason: "waiting for video" });
    expect(streamPaths.forStart("direct")).toBe("wg:a");
    streamPaths.rememberHealth("direct", { state: "playing", healthy: true, reason: "receiving video" });
    expect(streamPaths.forStart("direct")).toBe("direct");
    streamPaths.failedToOpen("direct", true);
    streamPaths.rememberHealth("wg:a", { state: "playing", healthy: true, reason: "receiving video" });
    expect(streamPaths.forStart("direct")).toBe("direct");
  });

  it("counts only the paths that are up: with every other one down, it is chosen again", () => {
    const { streamPaths } = onClock([path("direct", 1), path("wg:a", 0.9, false)]);
    streamPaths.failedToOpen("direct", true);
    expect(streamPaths.forStart("direct")).toBe("direct");
    // Also when the stream's last path is down: then where that was longest ago.
    const { clock, streamPaths: three } = onClock([path("direct", 1), path("wg:a", 0.9), path("wg:b", 0.85, false)]);
    three.failedToOpen("direct", true);
    clock.now = 1000;
    three.failedToOpen("wg:a", true);
    expect(three.forStart("wg:b")).toBe("direct");
  });

  it("ranks lower for the stream once it plays elsewhere soon after: among its standby candidates, and as the target of a path switch", () => {
    const { clock, streamPaths } = onClock();
    expect(streamPaths.standbyCandidates("direct")).toEqual(["wg:a", "wg:b"]);
    expect(streamPaths.switchTarget("direct")).toBe("wg:a");
    streamPaths.failedToOpen("wg:a", true);
    expect(streamPaths.standbyCandidates("direct")).toEqual(["wg:a", "wg:b"]);
    clock.now = FAILED_START_BLAME_MS;
    streamPaths.rememberHealth("direct", { state: "playing", healthy: true, reason: "receiving video" });
    expect(streamPaths.standbyCandidates("direct")).toEqual(["wg:b", "wg:a"]);
    expect(streamPaths.switchTarget("direct")).toBe("wg:b");
  });

  it("counts against a path once, and not when the stream plays elsewhere only long after, as after its broadcast was off", () => {
    const playing: Health = { state: "playing", healthy: true, reason: "receiving video" };
    const { clock, streamPaths } = onClock();
    tries(streamPaths, clock, [90_000, 90_000, 90_000]);
    expect(memoryOf(streamPaths).size).toBe(0);
    clock.now += 60 * 60_000;
    streamPaths.rememberHealth("wg:b", playing);
    expect(memoryOf(streamPaths).keys().toArray()).toEqual(["wg:b"]);
    // Failures just before it plays elsewhere count, once.
    const soon = onClock();
    tries(soon.streamPaths, soon.clock, [30_000, 30_000]);
    soon.streamPaths.rememberHealth("wg:b", playing);
    soon.streamPaths.rememberHealth("wg:b", playing);
    expect(memoryOf(soon.streamPaths).get("direct")).toBeCloseTo(0.25);
    expect(memoryOf(soon.streamPaths).get("wg:a")).toBeCloseTo(0.25);
  });

  it("is a path where the stream's session failed for another reason, only once it failed there twice, and counts nothing against it", () => {
    const { clock, streamPaths } = onClock();
    expect(tries(streamPaths, clock, [30_000, 30_000, 30_000, 30_000], () => false)).toEqual([
      "direct",
      "direct",
      "wg:a",
      "wg:a",
    ]);
    streamPaths.rememberHealth("wg:b", { state: "playing", healthy: true, reason: "receiving video" });
    expect(memoryOf(streamPaths).has("direct")).toBe(false);
  });
});
