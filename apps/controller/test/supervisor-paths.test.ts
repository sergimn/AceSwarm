/** The tests of a stream's supervisor: the network paths a stream plays on, and its moves between them. */

import type { PathStatus, StartHealthState } from "@aceswarm/shared/api-types";
import { describe, expect, test } from "vitest";
import type { EngineHandle } from "../src/engines.ts";
import { MoveSlots } from "../src/stream-paths.ts";
import { SUPERVISOR_SETTINGS as settings } from "./fixtures.ts";
import {
  direct,
  engine,
  type Fakes,
  type Hold,
  supervisor,
  sessionBytes,
  succeeded,
  policy,
  stallAndRecover,
  own,
  main,
  pathSwitches,
} from "./supervisor-harness.ts";

describe("moving a stream to another path", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const replacement: EngineHandle = {
    ...engine,
    containerId: "c2",
    name: "aceswarm-engine-s1-2",
    generation: 2,
    ip: "172.31.250.11",
    baseUrl: "http://172.31.250.11:6878",
  };

  /** Starts the stream on the direct path, then takes that path down while no video arrives. */
  async function moveOffDirect(fakes: Fakes) {
    const paths = [direct, vpn];
    const fake = supervisor(paths, { created: [engine, replacement], ...fakes });
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    return { ...fake, paths };
  }

  /** Ticks until the stream tried to move `count` times in all. */
  async function untilMoves(fake: Awaited<ReturnType<typeof moveOffDirect>>, count: number) {
    for (let tick = 0; tick < 100 && fake.handovers.length < count; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    expect(fake.handovers).toHaveLength(count);
  }

  test("keeps the engine it started when the new path brings no video, and tries again on it", async () => {
    const video = { on: false };
    const fake = await moveOffDirect({ handover: "stops", video });
    const { instance, assigned, assignedWhenReady, removed, handovers } = fake;
    expect(assigned.at(-1)).toEqual({ ip: replacement.ip, path: "wg:a" });
    expect(removed).toEqual([]);
    // The kept engine stays on its path, so it keeps its peers.
    expect(instance.assignments()).toEqual([
      { ip: engine.ip, path: "direct" },
      { ip: replacement.ip, path: "wg:a" },
    ]);
    expect(instance.path).toBe("direct");
    expect(handovers).toEqual([`${replacement.baseUrl}/play`]);
    // Both the start and the move told the transcoder that the stream runs in full.
    expect(fake.toldInFull).toEqual([true, true]);
    // The metrics label it as kept, on the path it is on.
    expect(instance.engines.kept).toEqual({ engine: replacement.name, path: "wg:a" });

    await untilMoves(fake, 2);
    // No new engine: the same one, and the session it opened there, which the engine still knows.
    expect(assignedWhenReady).toHaveLength(2);
    expect(fake.revived).toEqual([replacement.containerId]);
    expect(fake.sessions()).toBe(2);
    expect(handovers).toEqual([`${replacement.baseUrl}/play`, `${replacement.baseUrl}/play`]);
    expect(removed).toEqual([]);
  });

  test("moves to the kept engine once it delivers, and remembers it", async () => {
    const handover: { value: "delivers" | "stops" } = { value: "stops" };
    const fake = await moveOffDirect({ handover, video: { on: false } });
    handover.value = "delivers";
    await untilMoves(fake, 2);
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
    expect(fake.removed).toEqual([engine.containerId]);
    // The engine it left goes because the stream moved.
    expect(fake.ended).toEqual([`${engine.containerId} moved`]);
    expect(fake.instance.assignments()).toEqual([{ ip: replacement.ip, path: "wg:a" }]);
    expect(fake.updates).toContainEqual({ ownEngine: replacement.name });
    expect(fake.assignedWhenReady).toHaveLength(2);
  });

  test("counts the stream data of the session a move opened from its start, and of the kept engine's from its first check", async () => {
    const stat = `${replacement.baseUrl}/stat`;
    const totals = new Map([[stat, { downloaded: 40_000_000, uploaded: 0 }]]);
    const handover: { value: "delivers" | "stops" } = { value: "stops" };
    const fake = await moveOffDirect({ handover, video: { on: false }, totals });
    // The kept engine's session downloaded on its own while the stream stayed where it was.
    handover.value = "delivers";
    await untilMoves(fake, 2);
    expect(fake.instance.path).toBe("wg:a");
    await fake.instance.tick();
    totals.set(stat, { downloaded: 41_000_000, uploaded: 0 });
    await fake.instance.tick();
    expect(await sessionBytes(fake)).toEqual({ down: 1_000_000, up: 0 });
  });

  test("counts the stream data of the session a move opened from its start", async () => {
    const totals = new Map([[`${replacement.baseUrl}/stat`, { downloaded: 5_000_000, uploaded: 0 }]]);
    const fake = await moveOffDirect({ handover: "delivers", video: { on: false }, totals });
    await untilMoves(fake, 1);
    expect(fake.instance.path).toBe("wg:a");
    await fake.instance.tick();
    expect(await sessionBytes(fake)).toEqual({ down: 5_000_000, up: 0 });
  });

  test("removes the kept engine after its third failed move, and the next try starts a new one", async () => {
    const third: EngineHandle = { ...replacement, containerId: "c3", ip: "172.31.250.12", baseUrl: "http://third:1" };
    const fake = await moveOffDirect({
      handover: "stops",
      video: { on: false },
      created: [engine, replacement, third],
    });
    await untilMoves(fake, 3);
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.ended).toEqual([`${replacement.containerId} move-failed`]);
    expect(fake.unassigned).toEqual([replacement.ip]);
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);

    await untilMoves(fake, 4);
    expect(fake.assignedWhenReady).toHaveLength(3);
    expect(fake.handovers.at(-1)).toBe(`${third.baseUrl}/play`);
  });

  test("opens a new session on the kept engine when the engine no longer knows the old one", async () => {
    const sessionsForgotten = { on: true };
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, sessionsForgotten });
    await untilMoves(fake, 2);
    expect(fake.sessions()).toBe(3);
    expect(fake.stopped).toContain(`${replacement.baseUrl}/cmd`);
    expect(fake.assignedWhenReady).toHaveLength(2);
  });

  test("starts a new engine when the kept one is gone", async () => {
    const third: EngineHandle = { ...replacement, containerId: "c3", ip: "172.31.250.12", baseUrl: "http://third:1" };
    const gone = new Set([replacement.containerId]);
    const fake = await moveOffDirect({
      handover: "stops",
      video: { on: false },
      created: [engine, replacement, third],
      gone,
    });
    await untilMoves(fake, 2);
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.assignedWhenReady).toHaveLength(3);
    expect(fake.handovers.at(-1)).toBe(`${third.baseUrl}/play`);
  });

  test("an engine restart in place keeps the kept engine's path", async () => {
    const fake = await moveOffDirect({ handover: "stops", video: { on: false } });
    // The direct path is back: no path move, so the ladder restarts the engine in place.
    fake.paths[0] = direct;
    for (let tick = 0; tick < 100 && fake.restarted.length === 0; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    expect(fake.restarted).toEqual([engine.containerId]);
    expect(fake.instance.assignments()).toContainEqual({ ip: replacement.ip, path: "wg:a" });
  });

  test("a new start of the stream removes the kept engine as the engine of a failed move", async () => {
    const hold: Hold = {};
    const found: EngineHandle[] = [];
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, hold, found });
    expect(fake.instance.engines.kept?.engine).toBe(replacement.name);
    found.push(engine, replacement);

    // The next step stops the stream's session and cannot open another: the stream starts over.
    const refused = Promise.reject(new Error("engine said no"));
    refused.catch(() => undefined);
    hold.session = refused;
    fake.paths[0] = direct;
    for (let tick = 0; tick < 100 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }

    // The start takes over the engine the stream had, and the other one goes.
    expect(fake.ended).toEqual([`${replacement.containerId} move-failed: the stream took over another of its engines`]);
    expect(fake.instance.engines.kept).toBeUndefined();
  });

  test("removes the engine it started, as before, while every slot for kept engines is taken", async () => {
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, spareSlots: new MoveSlots(0) });
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);
  });

  test("a kept engine holds its slot until it goes", async () => {
    const spareSlots = new MoveSlots(1);
    const video = { on: false };
    const fake = await moveOffDirect({ handover: "stops", video, spareSlots });
    await untilMoves(fake, 2);
    // Trying it again needs no second slot.
    expect(fake.removed).toEqual([]);
    expect(spareSlots.tryTake()).toBe(false);

    video.on = true;
    await fake.instance.tick();
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.ended).toEqual([`${replacement.containerId} move-failed: the stream plays again without it`]);
    expect(spareSlots.tryTake()).toBe(true);
  });

  test("moves to the kept engine once its video arrives after the move gave up", async () => {
    // The direct path dies, so its engine delivers nothing and the old ffmpeg has exited: with no
    // picture to keep, the new engine becomes the transcoder's only source, and it goes on reading it.
    const spareSlots = new MoveSlots(1);
    const sources = new Set([`${engine.baseUrl}/play`]);
    const paths = [direct, vpn];
    const fake = supervisor(paths, { created: [engine, replacement], sources, spareSlots });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    paths[0] = { ...direct, up: false };
    sources.clear();
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`]);
    expect(fake.real.active).toBe(`${replacement.baseUrl}/play`);
    expect(fake.instance.path).toBe("direct");
    expect(fake.removed).toEqual([]);

    // Its first video comes a little later.
    sources.add(`${replacement.baseUrl}/play`);
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
    expect(fake.removed).toEqual([engine.containerId]);
    expect(fake.instance.assignments()).toEqual([{ ip: replacement.ip, path: "wg:a" }]);
    expect(fake.updates).toContainEqual({ ownEngine: replacement.name });
    expect(fake.stopped).toContain(`${engine.baseUrl}/cmd`);
    expect(spareSlots.tryTake()).toBe(true);
    // The path switch that gave up brought the video back after all, which counts once it plays.
    expect(await succeeded(fake)).toEqual({});
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 1 });
    expect(fake.removed).toEqual([engine.containerId]);
    expect(await succeeded(fake)).toEqual({ "switch-path": 1 });
  });

  test("counts the move whose video arrived late, even when removing the engine it left failed", async () => {
    const sources = new Set([`${engine.baseUrl}/play`]);
    const paths = [direct, vpn];
    const spareSlots = new MoveSlots(1);
    const fake = supervisor(paths, { created: [engine, replacement], sources, spareSlots, failRemove: true });
    await fake.instance.tick();
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    sources.clear();
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.real.active).toBe(`${replacement.baseUrl}/play`);
    expect(fake.instance.path).toBe("direct");

    sources.add(`${replacement.baseUrl}/play`);
    await expect(fake.instance.tick()).rejects.toThrow("docker said no");
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 1 });
    expect(await succeeded(fake)).toEqual({ "switch-path": 1 });
  });

  test("keeps the kept engine when taking it over fails for a moment", async () => {
    const reviveFails = { on: true };
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, reviveFails });
    for (let tick = 0; tick < 100 && fake.revived.length === 0; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    expect(fake.revived).toEqual([replacement.containerId]);
    expect(fake.removed).toEqual([]);
    expect(fake.instance.assignments()).toContainEqual({ ip: replacement.ip, path: "wg:a" });

    reviveFails.on = false;
    await untilMoves(fake, 2);
    expect(fake.assignedWhenReady).toHaveLength(2);
    expect(fake.handovers.at(-1)).toBe(`${replacement.baseUrl}/play`);
  });

  test("removes the kept engine once taking it over failed again and again", async () => {
    const reviveFails = { on: true };
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, reviveFails });
    for (let tick = 0; tick < 100 && !fake.removed.includes(replacement.containerId); tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    // The failed move and two Docker errors.
    expect(fake.revived.filter((id) => id === replacement.containerId)).toHaveLength(2);
    expect(fake.removed).toContain(replacement.containerId);
  });

  test("follows the kept engine to its new address when it came back on one", async () => {
    const moved: EngineHandle = { ...replacement, ip: "172.31.250.13", baseUrl: "http://172.31.250.13:6878" };
    const fake = await moveOffDirect({
      handover: "stops",
      video: { on: false },
      reviveAs: new Map([[replacement.containerId, moved]]),
    });
    await untilMoves(fake, 2);
    expect(fake.unassigned).toContain(replacement.ip);
    expect(fake.instance.assignments()).toEqual([
      { ip: engine.ip, path: "direct" },
      { ip: moved.ip, path: "wg:a" },
    ]);
    // The old session's address is gone with it, so the move opened a new session there.
    expect(fake.handovers.at(-1)).toBe(`${moved.baseUrl}/play`);
  });

  test("removes the kept engine when the next move goes to another path", async () => {
    const other: PathStatus = { ...vpn, id: "wg:b", label: "VPN 2", score: 0.4 };
    const third: EngineHandle = { ...replacement, containerId: "c3", ip: "172.31.250.12", baseUrl: "http://third:1" };
    const paths = [direct, vpn, other];
    const fake = supervisor(paths, {
      created: [engine, replacement, third],
      handover: "stops",
      video: { on: false },
    });
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`]);

    paths[1] = { ...vpn, up: false };
    for (let tick = 0; tick < 100 && fake.handovers.length < 2; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
    }
    expect(fake.handovers.at(-1)).toBe(`${third.baseUrl}/play`);
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.instance.assignments()).toEqual([
      { ip: engine.ip, path: "direct" },
      { ip: third.ip, path: "wg:b" },
    ]);
  });

  test("frees the kept engine's slot when the stream is removed", async () => {
    const spareSlots = new MoveSlots(1);
    const fake = await moveOffDirect({ handover: "stops", video: { on: false }, spareSlots });
    expect(spareSlots.tryTake()).toBe(false);
    await fake.instance.stop(true);
    expect(spareSlots.tryTake()).toBe(true);
    expect(fake.instance.assignments()).toEqual([]);
  });

  test("removes the kept engine once the stream plays again on its own", async () => {
    const video = { on: false };
    const fake = await moveOffDirect({ handover: "stops", video });
    video.on = true;
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(fake.removed).toEqual([replacement.containerId]);
    expect(fake.instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);
  });

  test("removes the kept engine once no move tried it again for a while", async () => {
    const paths = [direct, vpn];
    const fake = supervisor(paths, { created: [engine, replacement], handover: "stops", video: { on: false } });
    await fake.instance.tick();
    paths[0] = { ...direct, up: false };
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.removed).toEqual([]);
    // The tunnel goes down too, so nothing moves to it any more.
    paths[1] = { ...vpn, up: false };
    fake.clock.now += 2 * settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    expect(fake.removed).toEqual([replacement.containerId]);
  });

  test("keeps the new engine once video arrives, even when removing the old one fails", async () => {
    const { instance, removed } = await moveOffDirect({ handover: "delivers", failRemove: true });
    expect(instance.path).toBe("wg:a");
    expect(removed).toEqual([engine.containerId]);
    expect(instance.assignments()).toEqual([{ ip: replacement.ip, path: "wg:a" }]);
  });
});

describe("WireGuard only", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const replacement: EngineHandle = {
    ...engine,
    containerId: "c2",
    name: "aceswarm-engine-s1-2",
    generation: 2,
    ip: "172.31.250.11",
    baseUrl: "http://172.31.250.11:6878",
  };
  test("never gives an engine the direct path, even when it scores best", async () => {
    const { pathAllowed } = policy(true);
    const { instance, assigned } = supervisor([direct, vpn], { pathAllowed });
    await instance.tick();
    expect(assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
    expect(instance.path).toBe("wg:a");
  });

  test("starts no engine while no WireGuard path is up, and starts one once a path is up", async () => {
    const { pathAllowed } = policy(true);
    const paths = [direct, { ...vpn, up: false }];
    const { instance, assigned, assignedWhenReady } = supervisor(paths, { pathAllowed });
    await instance.tick();
    await instance.tick();
    expect(assignedWhenReady).toEqual([]);
    expect(assigned).toEqual([]);
    expect(instance.view().state).toBe("stalled");
    expect(instance.view().message).toContain("WireGuard only is on");
    // Its paths are complete (it has none), so the orchestrator may sync the gateway.
    expect(instance.settled).toBe(true);

    paths[1] = vpn;
    await instance.tick();
    expect(assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
  });

  test("moves a stream off the direct path right away, without counting a recovery", async () => {
    const { state, pathAllowed } = policy(false);
    const { instance, assigned, removed, unassigned } = supervisor([direct, vpn], {
      created: [engine, replacement],
      handover: "delivers",
      pathAllowed,
    });
    await instance.tick();
    expect(instance.path).toBe("direct");

    state.on = true;
    await instance.tick();

    expect(instance.path).toBe("wg:a");
    expect(assigned.at(-1)).toEqual({ ip: replacement.ip, path: "wg:a" });
    expect(instance.assignments()).toEqual([{ ip: replacement.ip, path: "wg:a" }]);
    expect(removed).toEqual([engine.containerId]);
    expect(unassigned).toEqual([engine.ip]);
    expect(instance.view().recoveries).toBe(0);
  });

  test("a stream that plays again after it moved off the direct path recovered nothing", async () => {
    const { state, pathAllowed } = policy(false);
    const video = { on: true };
    const fake = supervisor([direct, vpn], {
      created: [engine, replacement],
      handover: "delivers",
      pathAllowed,
      video,
    });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    state.on = true;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(await succeeded(fake)).toEqual({});
  });

  test("waits before trying again when the move brings no video", async () => {
    const { state, pathAllowed } = policy(false);
    const { instance, assignedWhenReady, clock, handovers, revived } = supervisor([direct, vpn], {
      created: [engine, replacement],
      handover: "stops",
      pathAllowed,
    });
    await instance.tick();
    state.on = true;
    await instance.tick();
    expect(instance.path).toBe("direct");
    expect(assignedWhenReady).toHaveLength(2);
    expect(instance.view().message).toContain("moving off direct failed");

    // The next tick doesn't try again yet.
    await instance.tick();
    expect(handovers).toHaveLength(1);
    expect(instance.view().message).toMatch(/path direct is off; moving again in \d+s/);

    // It tries again on the engine it started, which stayed on its path meanwhile.
    clock.now += settings.recoveryMaxDelayMs;
    await instance.tick();
    expect(handovers).toHaveLength(2);
    expect(assignedWhenReady).toHaveLength(2);
    expect(revived).toEqual([replacement.containerId]);
  });

  test("never moves a stalled stream to the direct path, even when it scores better", async () => {
    const { pathAllowed } = policy(true);
    const paths = [direct, vpn];
    const { instance, assigned, clock } = supervisor(paths, { pathAllowed, created: [engine, replacement] });
    await instance.tick();
    expect(instance.path).toBe("wg:a");

    // The tunnel dies while direct stays up. Without the policy, the first recovery would move.
    paths[1] = { ...vpn, up: false };
    for (let tick = 0; tick < 40; tick += 1) {
      clock.now += 10_000;
      await instance.tick();
    }
    expect(instance.view().recoveries).toBeGreaterThan(3);
    expect(assigned.map(({ path }) => path)).not.toContain("direct");
    expect(instance.path).toBe("wg:a");
  });

  test("waits for the gateway instead of restarting the engine while its paths are unknown", async () => {
    const { state, pathAllowed } = policy(false);
    const paths: PathStatus[] = [direct, vpn];
    const { instance, assigned, restarted, assignedWhenReady } = supervisor(paths, { pathAllowed });
    await instance.tick();
    state.on = true;
    // The gateway restarts just then.
    paths.length = 0;
    for (let tick = 0; tick < 3; tick += 1) {
      await instance.tick();
    }
    expect(restarted).toEqual([]);
    expect(assignedWhenReady).toHaveLength(1);
    expect(assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
    expect(instance.view().message).toBe("waiting for the network gateway");
  });

  test("a manual restart puts the engine on a path it may use", async () => {
    const { state, pathAllowed } = policy(false);
    const { instance, assigned, restarted } = supervisor([direct, vpn], { pathAllowed });
    await instance.tick();
    state.on = true;
    instance.requestRestart();
    await instance.tick();
    expect(restarted).toEqual([engine.containerId]);
    expect(assigned.at(-1)).toEqual({ ip: engine.ip, path: "wg:a" });
    expect(instance.path).toBe("wg:a");
  });

  /** A playing stream whose direct engine stops just as WireGuard only goes on; the move fails. */
  async function lostDirect(fakes: Fakes = {}) {
    const { state, pathAllowed } = policy(false);
    const sources = new Set([`${engine.baseUrl}/play`]);
    const fake = supervisor([direct, vpn], { created: [engine, replacement], sources, pathAllowed, ...fakes });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    state.on = true;
    // Its ffmpeg has exited, so there is no picture to keep: the new engine is the only source.
    sources.clear();
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    expect(fake.real.active).toBe(`${replacement.baseUrl}/play`);
    return { ...fake, sources };
  }

  test("moves to the kept engine once its late video arrives, while it waits for a slot", async () => {
    const policyMoves = new MoveSlots(1);
    const fake = await lostDirect({ policyMoves });
    // Other streams are moving when it could try again.
    expect(policyMoves.tryTake()).toBe(true);
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    expect(fake.instance.view().message).toBe("path direct is off; other streams move first");

    fake.sources.add(`${replacement.baseUrl}/play`);
    fake.clock.now += 10_000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(replacement.name);
    expect(fake.removed).toEqual([engine.containerId]);
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`]);
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
  });

  test("trying the kept engine again doesn't open a second reader the transcoder would start", async () => {
    const arrives = new Map<string, number>();
    const fake = await lostDirect({ arrives });
    // One on each engine.
    expect(fake.sessions()).toBe(2);
    fake.clock.now += settings.recoveryMaxDelayMs;
    // Its video comes while the next move waits for it.
    arrives.set(`${replacement.baseUrl}/play`, fake.clock.now + 30_000);
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.revived).toEqual([replacement.containerId]);
    // The transcoder already read the kept session, so the move only waited for it.
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`]);
    expect(fake.sessions()).toBe(2);
    expect(fake.removed).toEqual([engine.containerId]);
  });

  test("starts a reader of its own on the kept engine when the one it waited for gives up", async () => {
    const arrives = new Map<string, number>();
    const exits = new Map<string, number>();
    const fake = await lostDirect({ arrives, exits });
    fake.clock.now += settings.recoveryMaxDelayMs;
    // The first move's ffmpeg is still reading the kept session, but not for long.
    exits.set(`${replacement.baseUrl}/play`, fake.clock.now + 5000);
    arrives.set(`${replacement.baseUrl}/play`, fake.clock.now + 30_000);
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.handovers).toEqual([`${replacement.baseUrl}/play`, `${replacement.baseUrl}/play`]);
    expect(fake.sessions()).toBe(2);
    expect(fake.removed).toEqual([engine.containerId]);
  });

  test("waits for a free slot before moving, so few streams move at once", async () => {
    const { state, pathAllowed } = policy(false);
    const policyMoves = new MoveSlots(1);
    const { instance, assignedWhenReady } = supervisor([direct, vpn], {
      created: [engine, replacement],
      handover: "delivers",
      pathAllowed,
      policyMoves,
    });
    await instance.tick();
    state.on = true;
    // Another stream is moving.
    expect(policyMoves.tryTake()).toBe(true);
    await instance.tick();
    expect(assignedWhenReady).toHaveLength(1);
    expect(instance.view().message).toBe("path direct is off; other streams move first");

    policyMoves.release();
    await instance.tick();
    expect(instance.path).toBe("wg:a");
    // The slot is free again once the move is done.
    expect(policyMoves.tryTake()).toBe(true);
  });

  test("stays on its WireGuard path when WireGuard only is turned off", async () => {
    const { state, pathAllowed } = policy(true);
    const { instance, assigned } = supervisor([direct, vpn], { pathAllowed });
    await instance.tick();
    state.on = false;
    await instance.tick();
    await instance.tick();
    expect(assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
    expect(instance.path).toBe("wg:a");
  });
});

/** The path of each of the stream's next `attempts` starts, each once the ladder's wait after the last is over. */
async function starts(fake: ReturnType<typeof supervisor>, attempts: number): Promise<(string | undefined)[]> {
  const paths: (string | undefined)[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await fake.instance.tick();
    paths.push(fake.assigned.at(-1)?.path);
    fake.clock.now += settings.recoveryMaxDelayMs;
  }
  return paths;
}

describe("a stream whose content does not load on its path", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.9 };
  const other: PathStatus = { ...direct, id: "wg:b", kind: "wireguard", label: "VPN 2", score: 0.8 };

  test("starts on each of its other paths in turn, and on none twice in a row", async () => {
    const loadFails = new Set(["direct", "wg:a", "wg:b"]);
    const fake = supervisor([direct, vpn, other], { loadFails });
    // Its content loads on none of them, as when its broadcast is off: it stays where it is.
    expect(await starts(fake, 4)).toEqual(["direct", "wg:a", "wg:b", "wg:b"]);
    expect(fake.instance.view().message).toContain("failed to load content");
    loadFails.delete("wg:b");
    expect(await starts(fake, 1)).toEqual(["wg:b"]);
    expect(fake.instance.path).toBe("wg:b");
    expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play`]);
  });

  test("starts again on a path where its content did not load once it played there since", async () => {
    const loadFails = new Set(["direct"]);
    const video = { on: true };
    const failSessions = { on: false };
    const handover = { value: "delivers" as "delivers" | "stops" };
    const created = [engine, own(2), own(3)];
    const fake = supervisor([direct, vpn], { loadFails, video, failSessions, created, handover });
    // Its content does not load on the direct path, for a moment: it starts on the VPN.
    expect(await starts(fake, 2)).toEqual(["direct", "wg:a"]);
    loadFails.delete("direct");
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a" });
    // It stalls there, and the ladder's fourth step moves it to the direct path, where it plays.
    video.on = false;
    for (let step = 0; step < 4; step += 1) {
      fake.clock.now += settings.startupGraceMs + 1000;
      await fake.instance.tick();
    }
    video.on = true;
    fake.clock.now += 1000;
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct" });
    // Its engine stops answering for a moment: restarting the pipeline fails, so the stream starts again.
    video.on = false;
    handover.value = "stops";
    failSessions.on = true;
    fake.clock.now += settings.startupGraceMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.view().message).toBe("restart pipeline failed: engine died");
    failSessions.on = false;
    fake.clock.now += 2000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
  });

  test("tries a path where its content loads, when its tries are further apart than the hold", async () => {
    const loadFails = new Set(["direct", "wg:a", "wg:b"]);
    const fake = supervisor([direct, vpn, other], { loadFails });
    const paths: (string | undefined)[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (attempt === 4) {
        loadFails.delete("wg:b");
      }
      await fake.instance.tick();
      paths.push(fake.assigned.at(-1)?.path);
      fake.clock.now += 6 * 60_000;
    }
    expect(paths).toEqual(["direct", "wg:a", "wg:b", "direct", "wg:a", "wg:b"]);
    expect(fake.instance.path).toBe("wg:b");
    expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play`]);
  });

  test("starts again on its path when its session failed some other way, and on another once it failed there twice", async () => {
    const once = supervisor([direct, vpn, other], { failFirstSession: true });
    expect(await starts(once, 2)).toEqual(["direct", "direct"]);
    expect(once.sessions()).toBe(2);
    const fake = supervisor([direct, vpn, other], { failSessions: { on: true } });
    expect(await starts(fake, 5)).toEqual(["direct", "direct", "wg:a", "wg:a", "wg:b"]);
  });
});

describe("a path that can't start streams", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };

  test("a new stream starts on another path, the favourite though it is", async () => {
    const fake = supervisor([direct, vpn], { startHealth: { direct: "failing" }, favourite: { path: "direct" } });
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
  });

  test("a stream that has a kept transport file starts on it from the file, which needs no lookup", async () => {
    const transportFile = { data: "QUJD", keptAt: "2026-11-30T12:00:00.000Z" };
    for (const state of ["failing", "known-only"] as const) {
      const fake = supervisor([direct, vpn], {
        startHealth: { direct: state },
        favourite: { path: "direct" },
        transportFile,
      });
      await fake.instance.tick();
      expect(fake.instance.path).toBe("direct");
      expect(fake.fileOpens).toEqual([engine.baseUrl]);
      expect(fake.sessions()).toBe(0);
      expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play-file`]);
    }
    // Where the lookup works, it opens by its infohash: the engine looks the content up afresh.
    const ok = supervisor([direct, vpn], { startHealth: {}, favourite: { path: "direct" }, transportFile });
    await ok.instance.tick();
    expect(ok.fileOpens).toEqual([]);
    expect(ok.sessions()).toBe(1);
    // Without one, known-only is as failing.
    const without = supervisor([direct, vpn], { startHealth: { direct: "known-only" }, favourite: { path: "direct" } });
    await without.instance.tick();
    expect(without.instance.path).toBe("wg:a");
  });

  test("a new stream still starts on it while it only may not start streams", async () => {
    const fake = supervisor([direct, vpn], { startHealth: { direct: "suspect" } });
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
  });

  test("a stream that stalls there restarts its engine in place, then moves to another path without waiting for the dwell time", async () => {
    const health: Record<string, StartHealthState> = {};
    const fake = supervisor([direct, vpn], { created: [main, own(2)], startHealth: health, handover: "delivers" });
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    health["direct"] = "failing";
    // Two pipeline restarts and an engine restart in its container: their sessions are of a
    // content the engine has, which needs no lookup.
    await stallAndRecover(fake, 3);
    expect(fake.restarted).toEqual([engine.containerId]);
    expect(fake.instance.path).toBe("direct");
    // It played there for less than PATH_MIN_DWELL_SECONDS.
    await stallAndRecover(fake, 1);
    expect(fake.instance.path).toBe("wg:a");
    expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);
  });

  test("a stream that stalls there waits for the dwell time as before while the canary doesn't check the path", async () => {
    const health: Record<string, StartHealthState> = {};
    const fake = supervisor([direct, vpn], { startHealth: health, canaryChecks: { on: false } });
    await fake.instance.tick();
    health["direct"] = "failing";
    await stallAndRecover(fake, 4);
    expect(fake.restarted).toEqual([engine.containerId, engine.containerId]);
    expect(fake.instance.path).toBe("direct");
  });
});
