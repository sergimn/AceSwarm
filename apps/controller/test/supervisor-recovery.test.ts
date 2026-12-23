/** The tests of a stream's supervisor: recovering a stream, and waiting for a broadcast that stopped. */

import { setImmediate } from "node:timers/promises";
import type { LiveEdgeView, PathStatus } from "@aceswarm/shared/api-types";
import { describe, expect, test } from "vitest";
import { SUPERVISOR_SETTINGS as settings } from "./fixtures.ts";
import {
  direct,
  engine,
  session,
  type Fakes,
  type Hold,
  supervisor,
  succeeded,
  iso,
  stale,
  lagging,
  own,
  play,
} from "./supervisor-harness.ts";

describe("a manual restart of a stream that has no session", () => {
  const SHORT = 1000;

  test("starts it at once instead of when the ladder's wait is over", async () => {
    const fake = supervisor([direct], { failFirstSession: true });
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "error", message: "engine died" });

    // Without a restart, the next start waits for the ladder.
    fake.clock.now += SHORT / 2;
    await fake.instance.tick();
    expect(fake.sessions()).toBe(1);

    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.sessions()).toBe(2);
    expect(fake.instance.view()).toMatchObject({ state: "starting", message: "opening stream", recoveries: 0 });
    expect(fake.restarted).toEqual([]);
  });

  test("starts a stream whose engine could not start at once", async () => {
    const failEngineStarts = { on: true };
    const fake = supervisor([direct], { failEngineStarts });
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "error", message: "docker said no" });
    failEngineStarts.on = false;
    fake.clock.now += SHORT / 2;
    await fake.instance.tick();
    expect(fake.creates()).toBe(1);

    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.creates()).toBe(2);
    expect(fake.sessions()).toBe(1);
    expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
  });

  test("starts the ladder's waits over", async () => {
    const failEngineStarts = { on: true };
    const fake = supervisor([direct], { failEngineStarts });
    // Three failed starts: the next one would wait four times the first delay.
    for (const wait of [0, 1001, 2001]) {
      fake.clock.now += wait;
      await fake.instance.tick();
    }
    expect(fake.creates()).toBe(3);
    fake.clock.now += 1001;
    await fake.instance.tick();
    expect(fake.creates()).toBe(3);

    // It fails again, but the waits count from this try on: the first delay again.
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.creates()).toBe(4);
    fake.clock.now += 1001;
    await fake.instance.tick();
    expect(fake.creates()).toBe(5);
  });

  test("tries only once per request", async () => {
    const failEngineStarts = { on: true };
    const fake = supervisor([direct], { failEngineStarts });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.creates()).toBe(2);
    // That start failed too: the ladder's wait applies again.
    fake.clock.now += SHORT / 2;
    await fake.instance.tick();
    expect(fake.creates()).toBe(2);
  });

  test("a request before the first check doesn't restart the engine it starts", async () => {
    const fake = supervisor([direct], { video: { on: true } });
    fake.instance.requestRestart();
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.creates()).toBe(1);
    expect(fake.restarted).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a request while it starts, and it starts, doesn't restart the engine it started", async () => {
    const { promise: sessionGate, resolve: open } = Promise.withResolvers<undefined>();
    const fake = supervisor([direct], { video: { on: true }, sessionGate });
    const starting = fake.instance.tick();
    await setImmediate();
    fake.instance.requestRestart();
    open(undefined);
    await starting;
    await fake.instance.tick();
    expect(fake.creates()).toBe(1);
    expect(fake.restarted).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a request while it starts, and it fails, starts it again at once", async () => {
    const { promise: sessionGate, resolve: open } = Promise.withResolvers<undefined>();
    const fake = supervisor([direct], { failFirstSession: true, sessionGate });
    const starting = fake.instance.tick();
    await setImmediate();
    fake.instance.requestRestart();
    open(undefined);
    await starting;
    expect(fake.instance.view().state).toBe("error");
    fake.clock.now += SHORT / 2;
    await fake.instance.tick();
    expect(fake.sessions()).toBe(2);
    expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
  });

  test("a request while no path is up waits for one, and doesn't restart the engine that starts then", async () => {
    const paths: PathStatus[] = [{ ...direct, up: false }];
    const fake = supervisor(paths, { video: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.creates()).toBe(0);
    expect(fake.instance.view().state).toBe("stalled");

    paths[0] = direct;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.creates()).toBe(1);
    expect(fake.restarted).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("a stream that has a session restarts as before", async () => {
    const fake = supervisor([direct], { video: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toEqual([engine.containerId]);
    // The engine's run ends with the reason the stream gives for the step.
    expect(fake.ended).toEqual([`${engine.containerId} restart: manual restart`]);
    expect(fake.instance.view()).toMatchObject({ message: "manual restart; restart engine", recoveries: 1 });
  });
});

describe("recoveries that brought video back", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };

  /** A stream that played, then stalled: its ladder took `steps` steps that brought no video. */
  async function stalled(steps: number, fakes: Fakes = {}, paths: PathStatus[] = [direct]) {
    const video = { on: true };
    const fake = supervisor(paths, { video, ...fakes });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    video.on = false;
    for (let step = 0; step < steps; step += 1) {
      fake.clock.now += settings.startupGraceMs + 1000;
      await fake.instance.tick();
    }
    expect(fake.instance.view().recoveries).toBe(steps);
    return { ...fake, video };
  }

  test("counts one recovery once the stream plays again, under the last step, not the steps tried before", async () => {
    // The pipeline twice, then the engine.
    const fake = await stalled(3);
    expect(fake.instance.view()).toMatchObject({ state: "recovering", message: "no video after 61s; restart engine" });
    // The restarted engine's run ends with what the stream recovers from.
    expect(fake.ended).toEqual([`${engine.containerId} restart: no video after 61s`]);
    expect(await succeeded(fake)).toEqual({});

    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 3 });
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });

    // It plays on: nothing more to count.
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });

    // The next outage counts by itself.
    fake.video.on = false;
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.view().recoveries).toBe(4);
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1, "restart-pipeline": 1 });
  });

  test("a stream that waits for its broadcast counts its tries as attempts, and one recovery once it is back", async () => {
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = await stalled(0, { liveEdge });
    for (let second = 0; second <= 240; second += 1) {
      fake.clock.now += 1000;
      liveEdge.value = stale(fake.clock.now);
      await fake.instance.tick();
    }
    expect(fake.instance.view().state).toBe("stale-source");
    expect(fake.instance.view().recoveries).toBe(5);
    expect(await succeeded(fake)).toEqual({});

    liveEdge.value = {
      state: "live",
      staleBecause: null,
      edgeAt: null,
      advancedAt: null,
      quietSince: null,
      behindSeconds: 0,
    };
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });
  });

  test("a restart by hand of a stream that doesn't play counts once it plays again", async () => {
    const fake = await stalled(1);
    fake.video.on = true;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ message: "manual restart; restart engine", recoveries: 2 });
    expect(await succeeded(fake)).toEqual({});
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });
  });

  test("a restart by hand of a stream that plays is only an attempt", async () => {
    const fake = await stalled(0);
    fake.video.on = true;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ message: "manual restart; restart engine", recoveries: 1 });
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({});
  });

  test("starts both counters at zero for every step, under the stream's id, before its first check", async () => {
    const fake = supervisor([direct]);
    const zero = ["restart-pipeline", "restart-engine", "switch-path", "failover"].map((action) => ({
      labels: { stream: "s1", action },
      value: 0,
    }));
    for (const counter of [fake.metrics.recoveries, fake.metrics.recoveriesSucceeded]) {
      const { values } = await counter.get();
      expect(values.map(({ labels, value }) => ({ labels, value }))).toEqual(zero);
    }
  });

  test("a restart by hand whose transcoder can't start leaves the credit with the step before it", async () => {
    const transcoderStartFails = { left: 0 };
    const fake = await stalled(1, { sessionIds: true, transcoderStartFails });
    transcoderStartFails.left = 1;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "stalled", recoveries: 2 });
    expect(fake.instance.view().message).toMatch(/^restart engine failed: transcoder said no/);

    // The transcoder still reads the session of the pipeline the first step started, not the one
    // the restart opened: the video that comes is not the restart's.
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({ "restart-pipeline": 1 });
  });

  test("a stream that starts, even after failed starts, recovered nothing", async () => {
    const video = { on: true };
    const fake = supervisor([direct], { failFirstSession: true, video });
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("error");
    fake.clock.now += settings.recoveryBaseDelayMs;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(await succeeded(fake)).toEqual({});
  });

  test("a step that fails after it stopped the session counts once the start that follows brings video", async () => {
    const hold: Hold = {};
    const fake = await stalled(0, { hold });
    const refused = Promise.reject(new Error("engine said no"));
    refused.catch(() => undefined);
    hold.session = refused;
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "stalled", recoveries: 1 });
    expect(fake.instance.view().message).toMatch(/^restart pipeline failed/);

    // The start after the ladder's wait opens the session the step could not.
    hold.session = undefined;
    fake.video.on = true;
    fake.clock.now += settings.recoveryBaseDelayMs;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 1 });
    expect(await succeeded(fake)).toEqual({ "restart-pipeline": 1 });
  });

  test("a path switch that brings no video leaves the credit with the step before it", async () => {
    const fake = await stalled(3, { created: [engine, own(2)], handover: "stops" }, [direct, vpn]);
    // Past the time a stream stays on a path, so the ladder's fourth step is a path switch.
    fake.clock.now += settings.pathMinDwellMs;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([play(own(2))]);
    expect(fake.instance.view()).toMatchObject({ state: "stalled", path: "direct", recoveries: 4 });
    expect(fake.instance.view().message).toMatch(/^switch path failed/);

    // The engine the third step restarted delivers after all: the stream never left it.
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct", engine: { name: engine.name } });
    expect(await succeeded(fake)).toEqual({ "restart-engine": 1 });
  });

  test("a path switch that works counts as the path switch", async () => {
    const fake = await stalled(3, { created: [engine, own(2)], handover: "delivers" }, [direct, vpn]);
    fake.clock.now += settings.pathMinDwellMs;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ path: "wg:a", recoveries: 4 });
    expect(await succeeded(fake)).toEqual({});
    fake.video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(await succeeded(fake)).toEqual({ "switch-path": 1 });
  });
});

/** The last frame times a supervisor saved to the store, in order. */
const frameSaves = (updates: Record<string, unknown>[]): unknown[] =>
  updates.filter((update) => "lastFrameAt" in update).map((update) => update["lastFrameAt"]);

describe("the time of a stream's last video", () => {
  test("stays while recovery starts the pipeline over, until new video comes", async () => {
    const sources = new Set([session.playbackUrl]);
    const { instance, clock, real, transcoderStarts } = supervisor([direct], { sources });
    await instance.tick();
    await instance.tick();
    const played = iso(clock.now);
    expect(instance.view()).toMatchObject({ state: "playing", lastFrameAt: played });

    // The video stops, and recovery starts the pipeline over. The new pipeline has no frame yet,
    // which used to show as a stream that never played.
    sources.clear();
    clock.now += settings.stallAfterMs + 1000;
    await instance.tick();
    expect(transcoderStarts).toHaveLength(2);
    expect(real.lastFrameAt).toBeNull();
    expect(instance.view()).toMatchObject({ state: "recovering", lastFrameAt: played });

    sources.add(session.playbackUrl);
    clock.now += 5000;
    await instance.tick();
    expect(instance.view()).toMatchObject({ state: "playing", lastFrameAt: iso(clock.now) });
  });

  test("is saved once a minute while the stream plays, and when it stops", async () => {
    const { instance, clock, updates, saved } = supervisor([direct], { video: { on: true } });
    await instance.tick();
    expect(frameSaves(updates)).toEqual([]);
    // The first video is saved at once: a stream that played is never one that never did.
    await instance.tick();
    const first = iso(clock.now);
    expect(frameSaves(updates)).toEqual([first]);

    for (let second = 1; second < 60; second += 1) {
      clock.now += 1000;
      await instance.tick();
    }
    expect(frameSaves(updates)).toEqual([first]);
    clock.now += 1000;
    await instance.tick();
    expect(frameSaves(updates)).toEqual([first, iso(clock.now)]);

    // Stopping doesn't wait for the minute to pass. A stopping controller saves what the last
    // check saw, without asking the transcoder again: the stream plays on without it.
    clock.now += 5000;
    await instance.tick();
    const checked = iso(clock.now);
    clock.now += 1500;
    await instance.stop(false);
    expect(frameSaves(updates)).toEqual([first, iso(clock.now - 6500), checked]);
    expect(saved().lastFrameAt).toBe(checked);
  });

  test("is not saved again while no new video comes", async () => {
    const video = { on: true };
    const { instance, clock, updates } = supervisor([direct], { video });
    await instance.tick();
    await instance.tick();
    video.on = false;
    for (let minute = 0; minute < 3; minute += 1) {
      clock.now += 61_000;
      await instance.tick();
    }
    await instance.stop(false);
    expect(frameSaves(updates)).toHaveLength(1);
  });

  test("counts the frames that came after the last check, when the stream is removed or disabled", async () => {
    const { instance, clock, saved } = supervisor([direct], { video: { on: true } });
    await instance.tick();
    await instance.tick();
    // The pipeline went on for a while after the last check.
    clock.now += 30_000;
    await instance.stop(true);
    expect(saved().lastFrameAt).toBe(iso(clock.now));
    expect(instance.view()).toMatchObject({ state: "stopped", lastFrameAt: iso(clock.now) });
  });

  test("starts from the saved one, and a change of the config keeps the newer of the two", async () => {
    const before = iso(500);
    const { instance, clock, saved } = supervisor([direct], { video: { on: true }, lastFrameAt: before });
    // The stream played in an earlier run and has no video yet in this one.
    await instance.tick();
    expect(instance.view().lastFrameAt).toBe(before);
    await instance.tick();
    const played = iso(clock.now);
    expect(instance.view().lastFrameAt).toBe(played);

    clock.now += 1000;
    // A rename comes with the stored config, whose frame time is the one last saved.
    instance.updateConfig({ ...saved(), name: "Renamed", lastFrameAt: before });
    expect(instance.view()).toMatchObject({ name: "Renamed", lastFrameAt: played });
  });
});

describe("a broadcast that sends nothing new (stale source)", () => {
  test("waits for the broadcast with growing waits instead of restarting on every stall", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    const opened = fake.sessions();

    // The transcoder found the source's live edge stale: it stopped reading it.
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.sessions()).toBe(opened + 1);
    expect(fake.instance.view()).toMatchObject({
      state: "stale-source",
      message: "no new data from the broadcast for 61s; restart engine",
    });

    // The new session only has the old window too.
    const states = new Set<string>();
    const actions: number[] = [];
    for (let second = 1; second <= 240; second += 1) {
      fake.clock.now += 1000;
      liveEdge.value = stale(fake.clock.now);
      const before = fake.sessions() + fake.restarted.length;
      await fake.instance.tick();
      states.add(fake.instance.view().state);
      if (fake.sessions() + fake.restarted.length > before) {
        actions.push(second);
      }
    }
    // 30 s, then 60 s (the stale waits double, up to RECOVERY_MAX_DELAY_SECONDS: 60 s here).
    expect(actions).toEqual([30, 90, 150, 210]);
    // Every try replaces the engine, the one at the start too.
    expect(fake.restarted).toHaveLength(5);
    expect([...states]).toEqual(["stale-source"]);
    expect(fake.instance.view().message).toMatch(
      /^no new data from the broadcast for 61s; trying a new engine in \d+s$/,
    );
  });

  test("restarts at once by hand while it waits, and its waits start over from there", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    // Three tries already, the last one a minute ago: the next one would come in a minute.
    for (const step of [0, 30, 60]) {
      fake.clock.now += step * 1000 + 1;
      liveEdge.value = stale(fake.clock.now);
      await fake.instance.tick();
    }
    expect(fake.restarted).toHaveLength(3);
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view().message).toMatch(/trying a new engine in \d+s$/);

    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(4);
    expect(fake.instance.view()).toMatchObject({ state: "stale-source", message: "manual restart; restart engine" });
    // The next try comes after the first wait again (30 s), not after the longer one it was at.
    fake.clock.now += 29_000;
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(4);
    fake.clock.now += 2000;
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(5);
  });

  test("plays again once a new session's live edge moves, and waits as usual after that", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("stale-source");

    // A try while it waits shows as waiting for the broadcast, not as a start.
    liveEdge.value = {
      state: "waiting",
      staleBecause: null,
      edgeAt: null,
      advancedAt: null,
      quietSince: null,
      behindSeconds: null,
    };
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({
      state: "stale-source",
      message: "waiting for the broadcast; waiting for video",
    });

    liveEdge.value = {
      state: "live",
      staleBecause: null,
      edgeAt: null,
      advancedAt: null,
      quietSince: null,
      behindSeconds: 0,
    };
    video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", message: null });

    // A stall after that is an ordinary one again.
    video.on = false;
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({
      state: "recovering",
      message: "no video after 63s; restart pipeline",
    });
  });
});

describe("an engine that serves a broadcast that goes on too far behind (lagging)", () => {
  test("is replaced at once when a wait for the broadcast ends on it, also after the wait's early try", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    // The broadcast stops: the stream waits for it.
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("stale-source");
    expect(fake.restarted).toHaveLength(1);

    // The live edge moves again: the wait's one early try opens a new engine.
    fake.clock.now += settings.startupGraceMs + 1000;
    const moved = new Date(fake.clock.now).toISOString();
    liveEdge.value = {
      state: "waiting",
      staleBecause: null,
      edgeAt: moved,
      advancedAt: moved,
      quietSince: moved,
      behindSeconds: 0,
    };
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);
    expect(fake.instance.view().state).toBe("stale-source");

    // That engine serves the broadcast 103 s late, and the transcoder stopped reading it. The wait's
    // next try is half a minute away and its early try is used: the engine is replaced now.
    fake.clock.now += 3000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(3);
    expect(fake.instance.view()).toMatchObject({
      state: "recovering",
      message: "the engine serves the broadcast 103s late; restart engine",
    });

    // Every next engine lags too: they are not replaced back to back, the usual waits double.
    const states = new Set<string>();
    const actions: number[] = [];
    for (let second = 1; second <= 40; second += 1) {
      fake.clock.now += 1000;
      liveEdge.value = lagging(fake.clock.now);
      const before = fake.restarted.length;
      await fake.instance.tick();
      states.add(fake.instance.view().state);
      if (fake.restarted.length > before) {
        actions.push(second);
      }
    }
    expect(actions).toEqual([1, 3, 7, 15, 31]);
    expect(states.has("stale-source")).toBe(false);
    expect(fake.instance.view().message).toMatch(/^the engine serves the broadcast 103s late; retrying in \d+s$/);

    // The broadcast stops again: the stream waits for it again, with the longer waits.
    fake.clock.now += 1000;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(8);
    expect(fake.instance.view()).toMatchObject({ state: "stale-source" });
    expect(fake.instance.view().message).toMatch(/trying a new engine in \d+s$/);
  });

  test("keeps doubling the waits when every engine lags and is slow to show where it serves", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;

    // What a transcoder says of engines that each take 20 s to show a live position, 103 s behind a
    // broadcast that goes on. A session sees new data once it watched its edge move for 3 s, and a
    // session far behind is "behind" only while one saw new data within the last 60 s: engines
    // replaced as soon as they show up never do, so after a minute of them it says "quiet" for a moment.
    const startMs = 20_000;
    let newDataAt = fake.clock.now;
    let startedAt = fake.clock.now - startMs;
    let seenAt: number | undefined = fake.clock.now - 3000;
    let engines = fake.restarted.length;
    const replacedAt: number[] = [];
    let waits = 0;
    let waiting = false;
    for (let second = 1; second <= 1800; second += 1) {
      fake.clock.now += 1000;
      const now = fake.clock.now;
      if (now - startedAt < startMs) {
        liveEdge.value = null;
      } else {
        seenAt ??= now;
        newDataAt = now - seenAt >= 3000 ? now : newDataAt;
        liveEdge.value = {
          ...lagging(now),
          staleBecause: now - newDataAt <= 60_000 ? "behind" : "quiet",
          quietSince: new Date(newDataAt).toISOString(),
        };
      }
      await fake.instance.tick();
      if (fake.restarted.length > engines) {
        engines = fake.restarted.length;
        startedAt = now;
        seenAt = undefined;
        replacedAt.push(second);
      }
      const waitsNow = fake.instance.view().state === "stale-source";
      waits += waitsNow && !waiting ? 1 : 0;
      waiting = waitsNow;
    }
    const gaps = replacedAt.slice(1).map((at, index) => at - (replacedAt[index] ?? 0));
    // The first engines go as soon as they show up, 20 s apart: the ladder's waits of 1 to 16 s
    // are over by then (the fourth one goes 3 s later, once the transcoder says "behind" again).
    // Then the waits go on doubling, to 32 s and the longest one, and stay there. A ladder that
    // started over at each wait would keep the engines 20 s apart for good.
    expect(gaps.slice(0, 6)).toEqual([20, 20, 20, 23, 20, 32]);
    expect(new Set(gaps.slice(6))).toEqual(new Set([settings.recoveryMaxDelayMs / 1000]));
    expect(replacedAt).toHaveLength(34);
    // "Waiting for source" showed for that one moment, not again and again while engines lag.
    expect(waits).toBe(1);
  });

  test("waits its turn after a restart by hand during the wait, which started the ladder over", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("stale-source");
    fake.clock.now += 5000;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);

    // The engine of the restart by hand lags: it goes after the ladder's first wait from that
    // restart, not at once as it would on the ladder from before the wait.
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);
    expect(fake.instance.view()).toMatchObject({
      state: "stalled",
      message: "the engine serves the broadcast 103s late; retrying in 1s",
    });
    fake.clock.now += 1000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(3);
  });

  test("is replaced at once when the wait went on for long after a restart by hand", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    fake.clock.now += 5000;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);

    // The broadcast stays off for ten more minutes: the wait's tries go on, a minute apart by then.
    for (let second = 1; second <= 600; second += 1) {
      fake.clock.now += 1000;
      liveEdge.value = stale(fake.clock.now);
      await fake.instance.tick();
    }
    const tries = fake.restarted.length;
    expect(tries).toBeGreaterThan(8);
    expect(fake.instance.view().state).toBe("stale-source");

    // It is back, and the engine of the last try lags. Those tries were for a broadcast that sent
    // nothing: the engine goes now, not after the wait they would add up to on the usual ladder.
    fake.clock.now += 1000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(tries + 1);
    expect(fake.instance.view()).toMatchObject({
      state: "recovering",
      message: "the engine serves the broadcast 103s late; restart engine",
    });
  });

  test("goes on from a fresh ladder after a restart by hand of a stream that had no session", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const failSessions = { on: false };
    const fake = supervisor([direct], { video, liveEdge, failSessions });
    await fake.instance.tick();
    await fake.instance.tick();
    video.on = false;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    // A restart by hand: the wait remembers the ladder after it, one step in.
    fake.clock.now += 5000;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(2);
    // The wait's next try can't open a session: the stream has none.
    failSessions.on = true;
    fake.clock.now += 30_001;
    liveEdge.value = stale(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(3);
    expect(fake.instance.view().message).toBe("restart engine failed: engine died");
    failSessions.on = false;

    // A restart by hand starts it now, and the ladder over: the wait remembers that one instead.
    fake.clock.now += 1000;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({
      state: "stale-source",
      message: "opening stream",
    });

    // Its engine lags, and so does the next one: the first goes at once, the second after the
    // ladder's first wait (1 s). On the ladder the wait remembered before, that would be its second (2 s).
    fake.clock.now += 1000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(4);
    fake.clock.now += 1000;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    expect(fake.restarted).toHaveLength(5);
  });

  test("is replaced at once when a stream that played falls behind, and counts as a recovery", async () => {
    const video = { on: true };
    const liveEdge: { value: LiveEdgeView | null } = { value: null };
    const fake = supervisor([direct], { video, liveEdge });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    const recoveries = fake.instance.view().recoveries;

    video.on = false;
    liveEdge.value = lagging(fake.clock.now);
    await fake.instance.tick();
    // A new engine, not a new session on the one that lags.
    expect(fake.restarted).toHaveLength(1);
    expect(fake.instance.view()).toMatchObject({
      state: "recovering",
      message: "the engine serves the broadcast 103s late; restart engine",
      recoveries: recoveries + 1,
    });
  });
});
