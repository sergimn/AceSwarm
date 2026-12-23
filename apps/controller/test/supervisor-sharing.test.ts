/** The tests of a stream's supervisor: streams that share their path's engine. */

import { setImmediate } from "node:timers/promises";
import type { LiveEdgeView, PathStatus, StartHealthState } from "@aceswarm/shared/api-types";
import { describe, expect, test } from "vitest";
import type { EngineHandle } from "../src/engines.ts";
import { type ControllerMetrics } from "../src/metrics.ts";
import type { FailureReport, SharedEngines } from "../src/shared-engines.ts";
import { SUPERVISOR_SETTINGS as settings } from "./fixtures.ts";
import {
  IN_FULL_AFTER_RESTART_MS,
  direct,
  engine,
  session,
  supervisor,
  stallAndRecover,
  stale,
  lagging,
} from "./supervisor-harness.ts";

describe("sharing one engine per path", () => {
  const sharedEngine: EngineHandle = {
    ...engine,
    containerId: "shared-1",
    name: "aceswarm-engine-shared-direct-1",
    streamId: "",
    ip: "172.31.250.20",
    baseUrl: "http://172.31.250.20:6878",
    sharedPath: "direct",
  };

  /** Shared engines that hand out `current`; `replace` makes another engine current. */
  function sharedEngines() {
    // `stale`: the engine is not current for a check (it was replaced), until the stream asks for it again.
    const state = { current: sharedEngine, stale: false };
    const acquired: string[] = [];
    const released: string[] = [];
    const reports: FailureReport[] = [];
    const restarts: string[] = [];
    const rejoined: string[] = [];
    const shared = {
      acquire: (path: string) => {
        acquired.push(path);
        state.stale = false;
        return Promise.resolve(state.current);
      },
      rejoin: (handle: EngineHandle) => {
        rejoined.push(handle.containerId);
        return Promise.resolve(state.current);
      },
      release: (handle: EngineHandle) => {
        released.push(handle.containerId);
        return Promise.resolve();
      },
      isCurrent: (handle: EngineHandle) => !state.stale && handle.containerId === state.current.containerId,
      reportFailure: (_handle: EngineHandle, _stream: string, report: FailureReport) => {
        reports.push(report);
        return report.watched && report.hadVideo;
      },
      restart: (handle: EngineHandle) => {
        restarts.push(handle.containerId);
        return true;
      },
    } as unknown as SharedEngines;
    return { shared, state, acquired, released, reports, restarts, rejoined };
  }

  test("plays from its path's shared engine, whose gateway path the shared engines manage", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared });
    await fake.instance.tick();
    expect(pool.acquired).toEqual(["direct"]);
    // Engines of its own from when it ran in full go for that.
    expect(fake.ended).toEqual(["all sharing"]);
    expect(fake.assignedWhenReady).toEqual([]);
    expect(fake.instance.assignments()).toEqual([]);
    expect(fake.instance.path).toBe("direct");
    expect(fake.instance.view().engine).toEqual({ name: sharedEngine.name, shared: true });
  });

  test("restarts only its session, and leaves the engine to the shared engines' rules", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared });
    await fake.instance.tick();
    await stallAndRecover(fake, 3);
    // The ladder's third step would restart its own engine: on a shared one it only says so.
    // It never played from the engine, which the shared engines take into account.
    expect(pool.reports).toEqual([
      { watched: false, wantsRestart: false, hadVideo: false },
      { watched: false, wantsRestart: false, hadVideo: false },
      { watched: false, wantsRestart: true, hadVideo: false },
    ]);
    expect(fake.restarted).toEqual([]);
    expect(fake.instance.view().recoveries).toBe(3);
  });

  test("says when someone watches it after it played from the engine, which replaces the engine", async () => {
    const pool = sharedEngines();
    const video = { on: true };
    const fake = supervisor([direct], { shared: pool.shared, viewers: 1, video });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    video.on = false;
    await stallAndRecover(fake, 1);
    expect(pool.reports).toEqual([{ watched: true, wantsRestart: false, hadVideo: true }]);
    expect(fake.instance.view().message).toContain("replacing the shared engine");
  });

  test("keeps counting how long the broadcast sent nothing new when a retry opens on a newer window", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    const lastNewData = fake.clock.now;

    // The broadcast stopped. Eleven minutes later a retry's session, which started a minute ago,
    // is stale too: its own edge was first seen then, but nothing new came since the broadcast stopped.
    video.on = false;
    fake.clock.now += 660_000;
    liveEdge.value = { ...stale(fake.clock.now), quietSince: new Date(lastNewData).toISOString() };
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({
      state: "stale-source",
      message: expect.stringContaining("no new data from the broadcast for 11m;") as string,
    });
  });

  test("doesn't blame the shared engine for a broadcast that sends nothing new", async () => {
    const pool = sharedEngines();
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { shared: pool.shared, viewers: 1, liveEdge });
    await fake.instance.tick();
    liveEdge.value = {
      state: "stale",
      staleBecause: "quiet",
      edgeAt: null,
      advancedAt: new Date(fake.clock.now - 61_000).toISOString(),
      quietSince: new Date(fake.clock.now - 61_000).toISOString(),
      behindSeconds: 0,
    };
    await stallAndRecover(fake, 3);
    expect(pool.reports).toEqual([]);
    expect(fake.instance.view().state).toBe("stale-source");
  });

  test("blames the shared engine for serving a broadcast that goes on too far behind", async () => {
    const pool = sharedEngines();
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { shared: pool.shared, viewers: 1, liveEdge });
    await fake.instance.tick();
    liveEdge.value = lagging(fake.clock.now);
    await stallAndRecover(fake, 1);
    expect(pool.reports).toHaveLength(1);
    expect(pool.reports[0]).toMatchObject({ wantsRestart: true });
    expect(fake.instance.view().state).not.toBe("stale-source");
  });

  test("doesn't blame the shared engine while its path is down", async () => {
    const pool = sharedEngines();
    const paths = [direct];
    const fake = supervisor(paths, { shared: pool.shared });
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    await stallAndRecover(fake, 1);
    expect(pool.reports).toEqual([]);
  });

  test("doesn't have the shared engine replaced on a path that can't start streams, while another can", async () => {
    const pool = sharedEngines();
    const video = { on: true };
    const health: Record<string, StartHealthState> = {};
    const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
    const fake = supervisor([direct, vpn], { shared: pool.shared, viewers: 1, video, startHealth: health });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    // A new engine could load nothing there: the streams on this one would all go with it.
    health["direct"] = "failing";
    video.on = false;
    await stallAndRecover(fake, 1);
    expect(pool.reports).toEqual([]);
    expect(fake.instance.view().message).not.toContain("replacing the shared engine");
  });

  test("starting again on the same shared engine checks that it still answers", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, failFirstSession: true });
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("error");
    await stallAndRecover(fake, 1);
    expect(pool.acquired).toEqual(["direct"]);
    expect(pool.rejoined).toEqual([sharedEngine.containerId]);
    expect(fake.instance.view().state).toBe("starting");
  });

  test("moves to the new engine once the shared one was replaced", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared });
    await fake.instance.tick();
    const replacement = { ...sharedEngine, containerId: "shared-2", name: "aceswarm-engine-shared-direct-2" };
    pool.state.current = replacement;
    await fake.instance.tick();
    expect(pool.acquired).toEqual(["direct", "direct"]);
    expect(pool.released).toEqual([sharedEngine.containerId]);
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
  });

  test("tells the transcoder whether it runs in full when it moves before it plays", async () => {
    const pool = sharedEngines();
    const runsInFull = { on: false };
    const fake = supervisor([direct], { shared: pool.shared, runsInFull });
    await fake.instance.tick();
    pool.state.current = { ...sharedEngine, containerId: "shared-2", name: "aceswarm-engine-shared-direct-2" };
    await fake.instance.tick();
    expect(fake.toldInFull).toEqual([false, false]);

    // Someone watches it: it goes to an engine of its own.
    runsInFull.on = true;
    await fake.instance.tick();
    expect(fake.instance.view().engine?.shared).toBe(false);
    expect(fake.toldInFull.at(-1)).toBe(true);
    expect(fake.transcoderStarts).toHaveLength(3);
    expect(fake.handovers).toEqual([]);
  });

  test("a move that ends on the shared engine the stream plays from opens no second session there", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared });
    await fake.instance.tick();
    expect(fake.events).toEqual([`open ${sharedEngine.baseUrl}`]);
    // The engine was not the path's current one when the stream checked, and is again when it moves there.
    pool.state.stale = true;
    await fake.instance.tick();
    expect(pool.acquired).toEqual(["direct", "direct"]);
    // A stop of either session would end both (the engine ends every session of a content at once).
    expect(fake.events).toEqual([`open ${sharedEngine.baseUrl}`]);
    expect(fake.instance.view()).toMatchObject({ engine: { name: sharedEngine.name, shared: true }, path: "direct" });
    expect(pool.released).toEqual([]);
    expect(await secondSessionsAvoided(fake)).toBe(1);
  });

  test("a move that ends on the same shared engine at another address opens a session there", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared });
    await fake.instance.tick();
    // The engine came back on another address: the stream's session was on the old one.
    const back = { ...sharedEngine, ip: "172.31.250.22", baseUrl: "http://172.31.250.22:6878" };
    pool.state.current = back;
    pool.state.stale = true;
    await fake.instance.tick();
    expect(fake.events.filter((event) => event.startsWith("open "))).toEqual([
      `open ${sharedEngine.baseUrl}`,
      `open ${back.baseUrl}`,
    ]);
    expect(await secondSessionsAvoided(fake)).toBe(0);
  });

  test("keeps the engine of its own it started to run in full when its move there failed", async () => {
    const pool = sharedEngines();
    const runsInFull = { on: false };
    const video = { on: true };
    const handover: { value: "delivers" | "stops" } = { value: "stops" };
    const fake = supervisor([direct], { shared: pool.shared, runsInFull, video, handover });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");

    // Someone watches it, but the new engine brings no video in time.
    runsInFull.on = true;
    video.on = false;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([`${engine.baseUrl}/play`]);
    expect(fake.instance.view().engine?.shared).toBe(true);
    expect(fake.removed).toEqual([]);
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);

    // It still plays from the shared engine meanwhile, which doesn't make it give up the new one.
    video.on = true;
    await fake.instance.tick();
    expect(fake.removed).toEqual([]);

    // The next try goes to the same engine, which delivers this time.
    handover.value = "delivers";
    video.on = false;
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([`${engine.baseUrl}/play`, `${engine.baseUrl}/play`]);
    expect(fake.revived).toEqual([engine.containerId]);
    expect(fake.instance.view().engine).toEqual({ name: engine.name, shared: false });
    expect(pool.released).toEqual([sharedEngine.containerId]);
  });

  test("removes the engine of its own it kept once it no longer runs in full", async () => {
    const pool = sharedEngines();
    const runsInFull = { on: false };
    const video = { on: true };
    const fake = supervisor([direct], { shared: pool.shared, runsInFull, video, handover: "stops" });
    await fake.instance.tick();
    await fake.instance.tick();
    runsInFull.on = true;
    video.on = false;
    await fake.instance.tick();
    expect(fake.removed).toEqual([]);

    runsInFull.on = false;
    video.on = true;
    await fake.instance.tick();
    expect(fake.removed).toEqual([engine.containerId]);
    expect(fake.instance.assignments()).toEqual([]);
  });

  test("moves to an engine of its own while it runs in full, and back after that", async () => {
    const pool = sharedEngines();
    const runsInFull = { on: false };
    const fake = supervisor([direct], { shared: pool.shared, runsInFull });
    await fake.instance.tick();

    runsInFull.on = true;
    await fake.instance.tick();
    expect(fake.assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
    expect(pool.released).toEqual([sharedEngine.containerId]);
    expect(fake.instance.view().engine).toEqual({ name: engine.name, shared: false });
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);

    runsInFull.on = false;
    await fake.instance.tick();
    expect(fake.removed).toEqual([engine.containerId]);
    // Its own engine goes because the stream shares now, not as after a move between its own engines.
    expect(fake.ended.at(-1)).toBe(`${engine.containerId} sharing`);
    expect(fake.unassigned).toEqual([engine.ip]);
    expect(fake.instance.view().engine).toEqual({ name: sharedEngine.name, shared: true });
  });

  test("a failed move to the shared engine stops the session it opened there", async () => {
    const pool = sharedEngines();
    const runsInFull = { on: true };
    const video = { on: true };
    const fake = supervisor([direct], { shared: pool.shared, runsInFull, video, handover: "stops" });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    // Nobody watches it any more, but the shared engine brings no video in time.
    runsInFull.on = false;
    video.on = false;
    await fake.instance.tick();
    expect(fake.instance.view().engine).toEqual({ name: engine.name, shared: false });
    expect(pool.released).toEqual([sharedEngine.containerId]);
    // The engine stays for other streams; the session nobody reads doesn't.
    expect(fake.stopped).toEqual([`${sharedEngine.baseUrl}/cmd`]);
  });

  test("a manual restart while the stream starts on the shared engine doesn't replace that engine", async () => {
    const pool = sharedEngines();
    const { promise: sessionGate, resolve: open } = Promise.withResolvers<undefined>();
    const fake = supervisor([direct], { shared: pool.shared, sessionGate, video: { on: true } });
    const starting = fake.instance.tick();
    await setImmediate();
    fake.instance.requestRestart();
    open(undefined);
    await starting;
    await fake.instance.tick();
    expect(pool.restarts).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a manual restart while the gateway's paths are unknown waits for them, then starts without a restart", async () => {
    const pool = sharedEngines();
    const paths: PathStatus[] = [];
    const fake = supervisor(paths, { shared: pool.shared, video: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view().message).toBe("waiting for the network gateway");
    expect(pool.acquired).toEqual([]);

    paths.push(direct);
    await fake.instance.tick();
    await fake.instance.tick();
    expect(pool.acquired).toEqual(["direct"]);
    expect(pool.restarts).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a manual restart replaces the shared engine and restarts the stream's session", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(pool.restarts).toEqual([sharedEngine.containerId]);
    expect(fake.restarted).toEqual([]);
  });

  test("a manual restart of a stream whose start failed starts it at once, and doesn't replace the engine", async () => {
    const pool = sharedEngines();
    const fake = supervisor([direct], { shared: pool.shared, failFirstSession: true });
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("error");
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.sessions()).toBe(2);
    expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
    // It started, so there was nothing to restart: the engine other streams play from stays.
    await fake.instance.tick();
    expect(pool.restarts).toEqual([]);
  });

  describe("after a controller restart", () => {
    const restarted = { found: [engine], ownEngine: engine.name, savedSession: session };

    test("takes over the engine of its own it played from, and moves to the shared engine once its viewers had time to report again", async () => {
      const pool = sharedEngines();
      const video = { on: true };
      const fake = supervisor([direct], { ...restarted, shared: pool.shared, video });
      await fake.instance.tick();
      // The picture goes on: the same engine, session and ffmpeg.
      expect(pool.acquired).toEqual([]);
      expect(fake.revived).toEqual([engine.containerId]);
      expect(fake.ended).toEqual([]);
      expect(fake.sessions()).toBe(0);
      expect(fake.transcoderStarts).toEqual([]);
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", engine: { name: engine.name, shared: false } });

      // Nobody reported watching it by then (the mode still has it share).
      fake.clock.now += IN_FULL_AFTER_RESTART_MS - 1000;
      await fake.instance.tick();
      expect(pool.acquired).toEqual([]);
      fake.clock.now += 1000;
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
      // Make-before-break: the transcoder keeps the picture until the shared engine delivers.
      expect(fake.handovers).toEqual([`${sharedEngine.baseUrl}/play`]);
      expect(fake.transcoderStarts).toEqual(fake.handovers);
      expect(fake.removed).toEqual([engine.containerId]);
      expect(fake.instance.view()).toMatchObject({ engine: { name: sharedEngine.name, shared: true }, recoveries: 0 });
    });

    test("stays on its engine once someone watches it again", async () => {
      const pool = sharedEngines();
      const runsInFull = { on: false };
      const fake = supervisor([direct], { ...restarted, shared: pool.shared, runsInFull, video: { on: true } });
      await fake.instance.tick();
      runsInFull.on = true;
      fake.clock.now += IN_FULL_AFTER_RESTART_MS;
      await fake.instance.tick();
      await fake.instance.tick();
      expect(pool.acquired).toEqual([]);
      expect(fake.instance.view()).toMatchObject({ state: "playing", engine: { name: engine.name, shared: false } });
    });

    test("in Hyperactive too, it runs in full until its viewers had time to report again", async () => {
      const pool = sharedEngines();
      const runsInFull = { on: true };
      const fake = supervisor([direct], { ...restarted, shared: pool.shared, runsInFull, video: { on: true } });
      await fake.instance.tick();
      await fake.instance.tick();
      // Hyperactive's time runs out right after the restart.
      runsInFull.on = false;
      await fake.instance.tick();
      expect(pool.acquired).toEqual([]);
      fake.clock.now += IN_FULL_AFTER_RESTART_MS;
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
    });

    test("a takeover that fails leaves the next try to the mode", async () => {
      const pool = sharedEngines();
      const fake = supervisor([direct], {
        ...restarted,
        shared: pool.shared,
        reviveFails: { on: true },
      });
      await fake.instance.tick();
      expect(fake.instance.view().state).toBe("error");
      expect(pool.acquired).toEqual([]);
      fake.clock.now += settings.recoveryBaseDelayMs;
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
      expect(fake.creates()).toBe(0);
    });

    test("starts on the shared engine when its own engine is gone", async () => {
      const pool = sharedEngines();
      const fake = supervisor([direct], {
        ownEngine: engine.name,
        savedSession: session,
        shared: pool.shared,
      });
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
      expect(fake.revived).toEqual([]);
      expect(fake.creates()).toBe(0);
    });

    test("only its first start keeps an engine of its own", async () => {
      const pool = sharedEngines();
      const fake = supervisor([direct], {
        found: [engine],
        shared: pool.shared,
        failFirstSession: true,
      });
      await fake.instance.tick();
      expect(pool.acquired).toEqual(["direct"]);
      // Only the first start looks for an engine of its own to keep.
      await fake.store.update("s1", { ownEngine: engine.name });
      fake.clock.now += settings.recoveryMaxDelayMs;
      await fake.instance.tick();
      expect(fake.revived).toEqual([]);
    });
  });
});

/** The moves that opened no second session next to the stream's own. */
async function secondSessionsAvoided(fake: { metrics: ControllerMetrics }): Promise<number | undefined> {
  const { values } = await fake.metrics.secondSessionsAvoided.get();
  return values[0]?.value;
}
