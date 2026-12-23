/** The tests of a stream's supervisor: what goes on while a step of the supervisor takes long. */

import type { PathStatus } from "@aceswarm/shared/api-types";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { EngineHandle } from "../src/engines.ts";
import { StreamStandbys } from "../src/standby.ts";
import { SUPERVISOR_SETTINGS as settings } from "./fixtures.ts";
import { direct, engine, type Hold, supervisor, iso, policy, latch, settle } from "./supervisor-harness.ts";

describe("the figures of a stream during a long step", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const replacement: EngineHandle = {
    ...engine,
    containerId: "c2",
    name: "aceswarm-engine-s1-2",
    generation: 2,
    ip: "172.31.250.11",
    baseUrl: "http://172.31.250.11:6878",
  };
  const oldStat = `${engine.baseUrl}/stat`;
  /** Peers of the engine the stream plays from and of the one it moves to. */
  const peersOf = (peers: { value: number }) => (statUrl: string) => (statUrl === oldStat ? peers.value : 2);

  /** A stream that plays from its own engine on the direct path, until the policy turns that path off. */
  async function playing() {
    const { state, pathAllowed } = policy(false);
    const hold: Hold = {};
    const peers = { value: 5 };
    const fake = supervisor([direct, vpn], {
      created: [engine, replacement],
      video: { on: true },
      handover: "delivers",
      pathAllowed,
      hold,
      peersOf: peersOf(peers),
    });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", lastFrameAt: iso(fake.clock.now) });
    /** Turns the direct path off: the move to the VPN waits for the new engine's session until `open`. */
    const move = async () => {
      const gate = latch();
      hold.session = gate.promise;
      state.on = true;
      const step = fake.instance.tick();
      await settle();
      return { step, open: gate.open };
    };
    return { ...fake, hold, peers, move };
  }

  test("a playing stream keeps its video time, peers and speed while it moves to another engine", async () => {
    const fake = await playing();
    const before = fake.clock.now;
    const moving = await fake.move();
    fake.clock.now += 40_000;
    fake.peers.value = 7;
    // No check ran for 40 s, so far: the old engine delivers all the while.
    expect(fake.instance.view()).toMatchObject({ lastFrameAt: iso(before), peers: { connected: 5 } });

    await fake.instance.observe();
    expect(fake.instance.view()).toMatchObject({ state: "switching", lastFrameAt: iso(fake.clock.now) });
    expect(fake.instance.view().peers.connected).toBe(7);

    moving.open();
    await moving.step;
    expect(fake.instance.path).toBe("wg:a");
  });

  test("shows no peers once the stream moved, until the new engine's are polled", async () => {
    const fake = await playing();
    const moving = await fake.move();
    moving.open();
    await moving.step;
    // The old engine's are gone, and the commit doesn't wait to poll the new one.
    expect(fake.instance.view().peers.connected).toBeNull();
    await fake.instance.observe();
    expect(fake.instance.view().peers.connected).toBe(2);
  });

  test("drops what an observation polled from an engine the stream has left", async () => {
    const fake = await playing();
    const moving = await fake.move();
    // The poll of the old engine is on its way when the move finishes.
    const answer = latch();
    fake.hold.stats = new Map([[oldStat, answer.promise]]);
    fake.peers.value = 9;
    fake.clock.now += 5000;
    const observing = fake.instance.observe();
    await settle();

    moving.open();
    await moving.step;
    expect(fake.instance.view().peers.connected).toBeNull();
    answer.open();
    await observing;
    // What it polled from the old engine does not come back.
    expect(fake.instance.view().peers.connected).toBeNull();
    await fake.instance.observe();
    expect(fake.instance.view().peers.connected).toBe(2);
  });

  test("shows no peers or speed once its session ended, until a new session is polled", async () => {
    const hold: Hold = {};
    const fake = supervisor([direct], { video: { on: true }, hold, peersOf: () => 5 });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().peers.connected).toBe(5);

    // The restart stops its session, and the engine refuses a new one.
    const refused = Promise.reject(new Error("engine said no"));
    refused.catch(() => undefined);
    hold.session = refused;
    fake.instance.requestRestart();
    await fake.instance.tick();
    const gone = { peers: { connected: null, active: null, uploading: null, countries: [] }, downloadKBps: null };
    expect(fake.instance.view()).toMatchObject({ state: "stalled", ...gone, uploadKBps: null });

    // Every later check only tries to start it again.
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "error", ...gone });

    hold.session = undefined;
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", peers: { connected: 5 } });
  });

  test("a failing check of the standbys does not hold up the start of a stream without a session", async () => {
    vi.spyOn(StreamStandbys.prototype, "maintain").mockRejectedValue(new Error("the standbys broke"));
    const fake = supervisor([direct], { video: { on: true } });
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "starting", message: "opening stream" });
  });

  test("keeps polling while it waits for a network path", async () => {
    const paths: PathStatus[] = [];
    const peers = { value: 3 };
    const fake = supervisor(paths, { peersOf: () => peers.value });
    // The gateway's paths are unknown: the engine starts without one, and its session opens.
    await fake.instance.tick();
    paths.push({ ...direct, up: false });
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "stalled", peers: { connected: 3 } });
    peers.value = 4;
    await fake.instance.tick();
    expect(fake.instance.view().peers.connected).toBe(4);
  });
});

describe("the timer that observes a long step", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("brings the view up to date while a step waits, and not before the step took a tick", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { state, pathAllowed } = policy(false);
    const hold: Hold = {};
    const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
    const next: EngineHandle = { ...engine, containerId: "c2", generation: 2, ip: "172.31.250.11" };
    const fake = supervisor([direct, vpn], { created: [engine, next], video: { on: true }, pathAllowed, hold });
    fake.instance.start();
    for (let tick = 0; tick < 3; tick += 1) {
      await vi.advanceTimersByTimeAsync(tick === 0 ? 0 : settings.tickMs);
      fake.clock.now += settings.tickMs;
    }
    expect(fake.instance.view()).toMatchObject({ state: "playing" });

    // The step that moves the stream waits for the new engine's session.
    hold.session = latch().promise;
    state.on = true;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    const polled = fake.clock.now;
    expect(fake.instance.view()).toMatchObject({ state: "switching", lastFrameAt: iso(polled) });

    // Less than a tick into the step, nothing is observed.
    fake.clock.now += settings.tickMs / 2;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    expect(fake.instance.view().lastFrameAt).toBe(iso(polled));

    fake.clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    expect(fake.instance.view().lastFrameAt).toBe(iso(fake.clock.now));

    vi.useRealTimers();
    await fake.instance.stop(false, 0);
  });

  test("stops observing when the stream stops, whatever step is still running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { state, pathAllowed } = policy(false);
    const hold: Hold = {};
    const polls = { count: 0 };
    const peersOf = () => {
      polls.count += 1;
      return 2;
    };
    const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
    const next: EngineHandle = { ...engine, containerId: "c2", generation: 2, ip: "172.31.250.11" };
    const fake = supervisor([direct, vpn], {
      created: [engine, next],
      video: { on: true },
      pathAllowed,
      hold,
      peersOf,
    });
    fake.instance.start();
    for (let tick = 0; tick < 3; tick += 1) {
      await vi.advanceTimersByTimeAsync(tick === 0 ? 0 : settings.tickMs);
      fake.clock.now += settings.tickMs;
    }
    const session = latch();
    hold.session = session.promise;
    state.on = true;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    fake.clock.now += 30_000;
    const before = polls.count;
    await vi.advanceTimersByTimeAsync(settings.tickMs);
    const observed = polls.count;
    expect(observed).toBeGreaterThan(before);

    // The step goes on, but nobody follows the stream any more: the timer is gone.
    const stopping = fake.instance.stop(false, 0);
    fake.clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(10 * settings.tickMs);
    expect(polls.count).toBe(observed);

    session.open();
    vi.useRealTimers();
    await stopping;
  });
});
