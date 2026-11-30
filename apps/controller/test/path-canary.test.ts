import type { PathStatus } from "@aceswarm/shared/api-types";
import { createLogger } from "@aceswarm/shared/logger";
import { Registry } from "@prometheus-io/client";
import { describe, expect, it } from "vitest";
import { EngineError, type EngineSession } from "../src/acestream.ts";
import type { EngineHandle, OnEngineAddress } from "../src/engines.ts";
import { PathCanary, playingStreams, type PlayingStream } from "../src/path-canary.ts";
import { PathStartMetrics } from "../src/path-start-metrics.ts";
import { SessionOpens } from "../src/session-opens.ts";

const MINUTE = 60_000;
const CANARY_IP = "172.30.0.99";
const STREAM_ENGINE = { containerId: "c-direct", ip: "172.30.0.10" };
const VPN_ENGINE = { containerId: "c-vpn", ip: "172.30.0.11" };

function path(id: string, up = true): PathStatus {
  return {
    id,
    kind: id === "direct" ? "direct" : "wireguard",
    label: id,
    up,
    rttMs: 20,
    loss: 0,
    handshakeAgeSeconds: null,
    score: 1,
    lastProbeAt: null,
    error: null,
  };
}

const LOAD_FAILED = "start session: failed to load content";

interface Rig {
  canary: PathCanary;
  opens: SessionOpens;
  registry: Registry;
  clock: { now: number };
  statuses: PathStatus[];
  playing: PlayingStream[];
  /** What each content does when a session of it is asked for on the canary engine. */
  answers: Map<string, "open" | "load-failed" | "other">;
  calls: string[];
  /** Whether the canary engine starts. */
  engineStarts: { ok: boolean };
  /** How many removals of the canary engine fail from now on. */
  failedRemovals: { left: number };
  /** The canary's gateway assignments when each session was asked for. */
  routedAtOpen: unknown[];
}

function rig(): Rig {
  const registry = new Registry();
  const metrics = new PathStartMetrics(registry, () => []);
  const clock = { now: Date.parse("2026-11-30T02:00:00.000Z") };
  const statuses = [path("direct"), path("wg:one")];
  const playing: PlayingStream[] = [];
  const answers = new Map<string, "open" | "load-failed" | "other">();
  const calls: string[] = [];
  const engineStarts = { ok: true };
  const failedRemovals = { left: 0 };
  const routedAtOpen: unknown[] = [];
  const streamEngines = new Map([
    [STREAM_ENGINE.ip, "direct"],
    [VPN_ENGINE.ip, "wg:one"],
  ]);
  // The canary's engine has its path at the gateway while it checks.
  const late: { canary?: PathCanary } = {};
  const opens: SessionOpens = new SessionOpens({
    metrics,
    enginePath: (ip) => streamEngines.get(ip) ?? late.canary?.assignments().find((entry) => entry.ip === ip)?.path,
    playingOn: (stream) => playing.find((entry) => entry.stream === stream)?.path ?? null,
    logger: createLogger("test", "silent"),
    now: () => clock.now,
  });
  const canary = new PathCanary({
    engines: {
      canaryName: (id) => `test-engine-canary-${id}`,
      createCanary: async (id: string, onAddress?: OnEngineAddress): Promise<EngineHandle> => {
        calls.push(`create ${id}`);
        const handle = {
          containerId: `c-canary-${id}`,
          name: `test-engine-canary-${id}`,
          streamId: "",
          generation: 0,
          ip: CANARY_IP,
          baseUrl: `http://${CANARY_IP}:6878`,
          sharedPath: null,
        };
        await onAddress?.(handle);
        if (!engineStarts.ok) {
          throw new Error("engine did not become ready: timeout");
        }
        return handle;
      },
      remove: (handle, reason) => {
        calls.push(`remove ${handle.name} ${reason ?? ""}`);
        if (failedRemovals.left > 0) {
          failedRemovals.left -= 1;
          return Promise.reject(new Error("docker: connection refused"));
        }
        return Promise.resolve();
      },
    },
    ace: {
      startSession: (_baseUrl, aceId, kind): Promise<EngineSession> => {
        calls.push(`open ${aceId} ${kind}`);
        routedAtOpen.push(late.canary?.assignments());
        const answer = answers.get(aceId) ?? "open";
        if (answer === "load-failed") {
          return Promise.reject(new EngineError(LOAD_FAILED));
        }
        if (answer === "other") {
          return Promise.reject(new EngineError("start session: empty response"));
        }
        return Promise.resolve({ playbackUrl: "p", statUrl: "s", commandUrl: `stop ${aceId}` });
      },
      stopSession: (commandUrl) => {
        calls.push(commandUrl);
        return Promise.resolve();
      },
    },
    gateway: {
      assign: ({ ip, path: id }) => {
        calls.push(`assign ${ip} ${id}`);
        return Promise.resolve();
      },
      unassign: (ip) => {
        calls.push(`unassign ${ip}`);
        return Promise.resolve();
      },
    },
    opens,
    paths: () => opens.view(statuses),
    pathAllowed: () => true,
    playing: () => playing,
    runs: metrics.canaryRuns,
    logger: createLogger("test", "silent"),
    delayMs: MINUTE,
    maxWaitMs: 4 * MINUTE,
    now: () => clock.now,
  });
  late.canary = canary;
  return {
    canary,
    opens,
    registry,
    clock,
    statuses,
    playing,
    answers,
    calls,
    engineStarts,
    failedRemovals,
    routedAtOpen,
  };
}

const content = (letter: string): string => letter.repeat(40);

/** Stream `a` plays on the VPN, and its start on the direct path could not load its content: the direct path is suspect. */
async function directSuspect(setup: Rig): Promise<void> {
  setup.playing.push({ stream: "a", path: "wg:one", aceId: content("a"), kind: "content-id" });
  await expect(
    setup.opens.run({ stream: "a", engine: STREAM_ENGINE, aceId: content("a"), by: "stream" }, () =>
      Promise.reject(new EngineError(LOAD_FAILED)),
    ),
  ).rejects.toThrow();
  expect(setup.opens.view(setup.statuses)[0]?.startHealth).toBe("suspect");
}

function direct(setup: Rig): string | undefined {
  return setup.opens.view(setup.statuses)[0]?.startHealth;
}

async function tickAt(setup: Rig, ms: number): Promise<void> {
  setup.clock.now += ms;
  setup.canary.tick();
  await setup.canary.settled();
}

describe("PathCanary", () => {
  it("does nothing while every path starts streams", async () => {
    const setup = rig();
    setup.playing.push({ stream: "a", path: "wg:one", aceId: content("a"), kind: "content-id" });
    await tickAt(setup, 0);
    await tickAt(setup, 10 * MINUTE);
    expect(setup.calls).toEqual([]);
    expect(await setup.registry.metrics()).not.toContain("aceswarm_path_canary_runs_total{");
  });

  it("counts every result of a path from zero once it may not start streams, before its first check", async () => {
    const setup = rig();
    await directSuspect(setup);
    await tickAt(setup, 0);
    const scrape = await setup.registry.metrics();
    for (const result of ["opened", "load-failed", "not-run", "error"]) {
      expect(scrape).toContain(`aceswarm_path_canary_runs_total{path="direct",result="${result}"} 0`);
    }
    expect(scrape).not.toContain('aceswarm_path_canary_runs_total{path="wg:one"');
  });

  it("checks a suspect path once the delay passed, and says ok when a session of a stream that plays elsewhere opens", async () => {
    const setup = rig();
    await directSuspect(setup);
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE - 1000);
    expect(setup.calls).toEqual([]);

    await tickAt(setup, 1000);
    expect(setup.calls).toEqual([
      "create direct",
      `assign ${CANARY_IP} direct`,
      `open ${content("a")} content-id`,
      `stop ${content("a")}`,
      `unassign ${CANARY_IP}`,
      "remove test-engine-canary-direct checked",
    ]);
    expect(direct(setup)).toBe("ok");
    expect(setup.canary.assignments()).toEqual([]);
    const scrape = await setup.registry.metrics();
    expect(scrape).toContain('aceswarm_path_canary_runs_total{path="direct",result="opened"} 1');
    expect(scrape).toContain('aceswarm_path_session_opens_total{path="direct",result="opened",by="canary",via="id"} 1');

    // The path starts streams: nothing more to check.
    await tickAt(setup, 10 * MINUTE);
    expect(setup.calls).toHaveLength(6);
  });

  it("has the gateway route the canary engine while it checks", async () => {
    const setup = rig();
    await directSuspect(setup);
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE);
    expect(setup.routedAtOpen).toEqual([[{ ip: CANARY_IP, path: "direct" }]]);
  });

  it("makes the path failing when the only stream that plays elsewhere can't load its content there", async () => {
    const setup = rig();
    await directSuspect(setup);
    setup.answers.set(content("a"), "load-failed");
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE);
    expect(direct(setup)).toBe("failing");
    expect(setup.calls.at(-1)).toBe("remove test-engine-canary-direct checked");
    expect(await setup.registry.metrics()).toContain(
      'aceswarm_path_canary_runs_total{path="direct",result="load-failed"} 1',
    );
  });

  it("tries a second stream that plays elsewhere before it says the path fails", async () => {
    const setup = rig();
    await directSuspect(setup);
    setup.playing.push({ stream: "b", path: "wg:one", aceId: content("b"), kind: "infohash" });
    setup.answers.set(content("a"), "load-failed");
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE);
    // b's content loads: a's failure was a's.
    expect(setup.calls.filter((call) => call.startsWith("open "))).toEqual([
      `open ${content("a")} content-id`,
      `open ${content("b")} infohash`,
    ]);
    expect(direct(setup)).toBe("ok");
  });

  it("says failing when neither of two streams that play elsewhere loads its content there", async () => {
    const setup = rig();
    await directSuspect(setup);
    setup.playing.push({ stream: "b", path: "wg:one", aceId: content("b"), kind: "content-id" });
    setup.answers.set(content("a"), "load-failed");
    setup.answers.set(content("b"), "load-failed");
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE);
    expect(direct(setup)).toBe("failing");
  });

  it("checks a path that fails again after a wait that doubles, up to the longest, until it starts streams", async () => {
    const setup = rig();
    await directSuspect(setup);
    setup.answers.set(content("a"), "load-failed");
    await tickAt(setup, 0);
    const checks = (): number => setup.calls.filter((call) => call === "create direct").length;
    for (const [wait, expected] of [
      [MINUTE, 1],
      [2 * MINUTE - 1000, 1],
      [1000, 2],
      [4 * MINUTE, 3],
      // At most 4 minutes apart.
      [4 * MINUTE, 4],
    ] as const) {
      await tickAt(setup, wait);
      expect(checks()).toBe(expected);
    }
    setup.answers.set(content("a"), "open");
    await tickAt(setup, 4 * MINUTE);
    expect(checks()).toBe(5);
    expect(direct(setup)).toBe("ok");
  });

  it("does not run without a stream that plays on another path, and tries again later", async () => {
    const setup = rig();
    await directSuspect(setup);
    setup.playing[0] = { stream: "a", path: "direct", aceId: content("a"), kind: "content-id" };
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE);
    expect(setup.calls).toEqual([]);
    expect(await setup.registry.metrics()).toContain(
      'aceswarm_path_canary_runs_total{path="direct",result="not-run"} 1',
    );
    expect(direct(setup)).toBe("suspect");
  });

  it("removes a canary engine that never answered, and holds nothing more against the path", async () => {
    const setup = rig();
    await directSuspect(setup);
    setup.engineStarts.ok = false;
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE);
    expect(setup.calls).toEqual([
      "create direct",
      `assign ${CANARY_IP} direct`,
      `unassign ${CANARY_IP}`,
      "remove test-engine-canary-direct checked",
    ]);
    expect(direct(setup)).toBe("suspect");
    expect(await setup.registry.metrics()).toContain('aceswarm_path_canary_runs_total{path="direct",result="error"} 1');
  });

  it("removes a canary engine that could not be removed a delay later, also once the path is ok", async () => {
    const setup = rig();
    await directSuspect(setup);
    setup.failedRemovals.left = 2;
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE);
    expect(direct(setup)).toBe("ok");
    const removals = (): string[] => setup.calls.filter((call) => call.startsWith("remove "));
    expect(removals()).toEqual(["remove test-engine-canary-direct checked"]);
    // Not at every read of the paths: once the canary's delay passed, and again a delay later.
    await tickAt(setup, MINUTE - 1);
    expect(removals()).toHaveLength(1);
    await tickAt(setup, 1);
    expect(removals()).toHaveLength(2);
    await tickAt(setup, MINUTE);
    expect(removals()).toHaveLength(3);
    // Removed: nothing more to do.
    await tickAt(setup, MINUTE);
    expect(removals()).toHaveLength(3);
    expect(setup.calls.filter((call) => call.startsWith("create "))).toEqual(["create direct"]);
  });

  it("can check a path while a stream plays on another one", () => {
    const setup = rig();
    setup.canary.tick();
    expect(setup.canary.canCheck("direct")).toBe(false);
    setup.playing.push({ stream: "a", path: "direct", aceId: content("a"), kind: "content-id" });
    setup.canary.tick();
    // It needs a stream that loads elsewhere: one on the path itself may have loaded there before.
    expect(setup.canary.canCheck("direct")).toBe(false);
    expect(setup.canary.canCheck("wg:one")).toBe(true);
    setup.playing.push({ stream: "b", path: "wg:one", aceId: content("b"), kind: "content-id" });
    setup.canary.tick();
    expect(setup.canary.canCheck("direct")).toBe(true);
  });

  it("no longer can check a path whose last three checks ended in an error, until one gives a result", async () => {
    const setup = rig();
    await directSuspect(setup);
    await tickAt(setup, 0);
    expect(setup.canary.canCheck("direct")).toBe(true);
    setup.engineStarts.ok = false;
    // The first check after a minute, the next ones after waits that double up to four minutes.
    for (const wait of [MINUTE, 2 * MINUTE, 4 * MINUTE]) {
      expect(setup.canary.canCheck("direct")).toBe(true);
      await tickAt(setup, wait);
    }
    expect(setup.calls.filter((call) => call.startsWith("create "))).toHaveLength(3);
    // Streams try the path themselves now, rather than be kept off it with nothing to clear it.
    expect(setup.canary.canCheck("direct")).toBe(false);
    setup.engineStarts.ok = true;
    setup.answers.set(content("a"), "load-failed");
    await tickAt(setup, 4 * MINUTE);
    expect(direct(setup)).toBe("failing");
    expect(setup.canary.canCheck("direct")).toBe(true);
  });

  it("counts another failure of the engine as an error, which says nothing about the path", async () => {
    const setup = rig();
    await directSuspect(setup);
    setup.playing.push({ stream: "b", path: "wg:one", aceId: content("b"), kind: "content-id" });
    setup.answers.set(content("a"), "other");
    await tickAt(setup, 0);
    await tickAt(setup, MINUTE);
    // It doesn't go on to the second stream.
    expect(setup.calls.filter((call) => call.startsWith("open "))).toHaveLength(1);
    expect(direct(setup)).toBe("suspect");
  });

  it("does not check a path that is down", async () => {
    const setup = rig();
    await directSuspect(setup);
    await tickAt(setup, 0);
    setup.statuses[0] = path("direct", false);
    setup.opens.observe(setup.statuses);
    setup.statuses[0] = path("direct");
    // Back up, and ok: what it failed before it went down no longer counts.
    await tickAt(setup, MINUTE);
    expect(setup.calls).toEqual([]);
  });

  it("checks one path at a time", async () => {
    const setup = rig();
    setup.statuses.push(path("wg:two"));
    await directSuspect(setup);
    // b plays on the second VPN, and could not load its content on the first.
    setup.playing.push({ stream: "b", path: "wg:two", aceId: content("b"), kind: "content-id" });
    await expect(
      setup.opens.run({ stream: "b", engine: VPN_ENGINE, aceId: content("b"), by: "standby" }, () =>
        Promise.reject(new EngineError(LOAD_FAILED)),
      ),
    ).rejects.toThrow();
    expect(setup.opens.view(setup.statuses).map((entry) => entry.startHealth)).toEqual(["suspect", "suspect", "ok"]);
    await tickAt(setup, 0);
    setup.clock.now += MINUTE;
    setup.canary.tick();
    setup.canary.tick();
    expect(setup.canary.checking).toBe(true);
    const creates = (): string[] => setup.calls.filter((call) => call.startsWith("create "));
    expect(creates()).toEqual(["create direct"]);
    await setup.canary.settled();
    expect(setup.canary.checking).toBe(false);
    // The other path was due meanwhile: the next read of the paths checks it.
    await tickAt(setup, 0);
    expect(creates()).toEqual(["create direct", "create wg:one"]);
    expect(setup.opens.view(setup.statuses).map((entry) => entry.startHealth)).toEqual(["ok", "ok", "ok"]);
  });
});

describe("playingStreams", () => {
  it("lists the streams that play, with their path and the kind of id their engine took", () => {
    const view = {
      id: "a",
      state: "playing",
      path: "direct",
      aceId: content("a"),
      aceIdKind: "infohash",
    } as const;
    const views = [
      view,
      { ...view, id: "b", state: "stalled" },
      { ...view, id: "c", path: null },
      { ...view, id: "d", aceIdKind: null },
    ];
    expect(playingStreams(views as never)).toEqual([
      { stream: "a", path: "direct", aceId: content("a"), kind: "infohash" },
    ]);
  });
});
