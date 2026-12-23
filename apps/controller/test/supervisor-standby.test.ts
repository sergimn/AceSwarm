/** The tests of a stream's supervisor: hot standbys on the other paths. */

import type { PathStatus } from "@aceswarm/shared/api-types";
import { describe, expect, test } from "vitest";
import { type ControllerMetrics } from "../src/metrics.ts";
import { MoveSlots } from "../src/stream-paths.ts";
import { type StreamSupervisor } from "../src/supervisor.ts";
import { STANDBY_SETTINGS, SUPERVISOR_SETTINGS as settings } from "./fixtures.ts";
import {
  IN_FULL_AFTER_RESTART_MS,
  direct,
  engine,
  session,
  stream,
  type Fakes,
  type Hold,
  supervisor,
  sessionBytes,
  succeeded,
  timedStarts,
  own,
  main,
  play,
  latch,
  settle,
  pathSwitches,
  onDirect,
  sharedOnDirect,
} from "./supervisor-harness.ts";

const standbyEngine = own(2);

/** Checks the stream once a second, for `seconds`. */
async function checkFor(fake: { instance: StreamSupervisor; clock: { now: number } }, seconds: number): Promise<void> {
  for (let second = 0; second < seconds; second += 1) {
    fake.clock.now += 1000;
    await fake.instance.tick();
    await settle();
  }
}

/** The starts that the stream's standbys made, as the metrics count them; `all` keeps the ones still at zero. */
async function startsFromStandby(fake: { metrics: ControllerMetrics }, all = false): Promise<unknown[]> {
  const { values } = await fake.metrics.startsFromStandby.get();
  return values.filter(({ value }) => all || value > 0).map(({ labels, value }) => ({ ...labels, value }));
}

describe("hot standby on the other paths", () => {
  const vpn: PathStatus = { ...direct, id: "wg:a", kind: "wireguard", label: "VPN", score: 0.5 };
  const vpnB: PathStatus = { ...direct, id: "wg:b", kind: "wireguard", label: "VPN B", score: 0.4 };

  /** A stream that starts on the direct path, whose own session opens once `open` is called. */
  async function opening() {
    const gate = latch();
    const hold: Hold = { sessionOn: new Map([[main.baseUrl, gate.promise]]) };
    const sources = new Set([play(main), play(standbyEngine)]);
    const fake = supervisor([direct, vpn], {
      created: [main, standbyEngine, own(3), own(4)],
      sources,
      runsInFull: { on: true },
      hold,
    });
    const step = fake.instance.tick();
    await settle();
    return { ...fake, sources, step, open: gate.open };
  }

  /** A stream playing on the direct path, with a standby on the VPN whose reader got data (unless `standbyData` says otherwise). */
  async function withStandby(fakes: Fakes = {}, paths: PathStatus[] = [direct, vpn]) {
    const sources = new Set([play(main), play(standbyEngine)]);
    const fake = supervisor(paths, {
      created: [main, standbyEngine, own(3), own(4)],
      sources,
      runsInFull: { on: true },
      ...fakes,
    });
    // Starts the engine and the stream. Its standby starts as its session opens, which races it.
    await fake.instance.tick();
    await fake.instance.tick();
    await settle();
    await fake.instance.tick();
    return { ...fake, paths, sources };
  }

  /**
   * A stream playing on the direct path with a hot standby (see `withStandby`), and `path` made
   * the favourite then: a stream that starts with a favourite starts on it.
   */
  async function awayFrom(path: string, fakes: Fakes = {}, paths: PathStatus[] = [direct, vpn]) {
    const favourite = { path: null as string | null };
    const fake = await withStandby({ favourite, ...fakes }, paths);
    favourite.path = path;
    return fake;
  }

  /** A manual restart whose new session never opens until `open` is called. */
  async function restarting(fakes: Fakes = {}) {
    const hold: Hold = {};
    const fake = await withStandby({ hold, ...fakes });
    const gate = latch();
    hold.session = gate.promise;
    fake.instance.requestRestart();
    const step = fake.instance.tick();
    await settle();
    return { ...fake, step, open: gate.open };
  }

  /** Restarts the stream by hand while its engine refuses every new session. */
  async function stuck(fakes: Fakes = {}) {
    const hold: Hold = {};
    const fake = await withStandby({ hold, ...fakes });
    const refused = Promise.reject(new Error("engine said no"));
    refused.catch(() => undefined);
    hold.session = refused;
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("stalled");
    return { ...fake, hold };
  }

  test("keeps a hot standby on the other path once the stream plays", async () => {
    const fake = await withStandby();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(fake.instance.view().standbys).toEqual([
      { path: "wg:a", state: "hot", engine: { name: standbyEngine.name }, reason: null },
    ]);
    expect(fake.instance.assignments()).toEqual([
      { ip: main.ip, path: "direct" },
      { ip: standbyEngine.ip, path: "wg:a" },
    ]);
    // The transcoder reads the standby session, so the engine keeps pulling the stream.
    expect(fake.readers.at(-1)).toEqual([play(standbyEngine)]);
  });

  test("fails over to the hot standby soon after video stops, without starting an engine", async () => {
    const fake = await withStandby();
    fake.sources.delete(play(main));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    // A failover, not a start.
    expect(await startsFromStandby(fake)).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ engine: { name: standbyEngine.name, shared: false }, recoveries: 1 });
    expect(fake.real.active).toBe(play(standbyEngine));
    // The start and the failover both told the transcoder that the stream runs in full.
    expect(fake.toldInFull).toEqual([true, true]);
    expect(fake.creates()).toBe(2);
    expect(fake.removed).toEqual([]);
    expect(fake.restarted).toEqual([]);
    expect(fake.stopped).toEqual([`${main.baseUrl}/cmd`]);
    // The engine it left becomes the standby on its path.
    expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
    expect(fake.instance.assignments()).toEqual([
      { ip: standbyEngine.ip, path: "wg:a" },
      { ip: main.ip, path: "direct" },
    ]);

    expect(await succeeded(fake)).toEqual({});
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().state).toBe("playing");
    // The failover brought the video back.
    expect(await succeeded(fake)).toEqual({ failover: 1 });
    // It opened a new session there, which the transcoder reads.
    await fake.instance.tick();
    expect(fake.readers.at(-1)).toEqual([play(main)]);
  });

  test("stays on its engine while the transcoder follows a layout change of the broadcast", async () => {
    const fake = await withStandby();
    // The broadcast pauses, then moves its video: the transcoder starts ffmpeg again on the same session.
    fake.sources.delete(play(main));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    fake.real.layoutChangedAt = new Date(fake.clock.now - 1000).toISOString();
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(fake.handovers).toEqual([]);

    // The video is back within the few seconds that takes.
    fake.clock.now += 4000;
    fake.sources.add(play(main));
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(fake.instance.path).toBe("direct");
  });

  test("fails over when no video comes of a layout change", async () => {
    const fake = await withStandby();
    fake.sources.delete(play(main));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    fake.real.layoutChangedAt = new Date(fake.clock.now - 1000).toISOString();
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.handovers).toEqual([play(standbyEngine)]);
  });

  test("counts the time without video from a layout change, though a standby has newer data by then", async () => {
    const fake = await withStandby();
    // No frame for longer than a failover takes, but the broadcast changed its layout five seconds
    // ago. The standby got data since, so it would do for a failover: it is only too soon for one.
    fake.sources.delete(play(main));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    fake.real.layoutChangedAt = new Date(fake.clock.now - 5000).toISOString();
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    expect(fake.handovers).toEqual([]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("does not fail over to a standby whose data stopped with the layout change", async () => {
    const standbyData = new Set([play(standbyEngine)]);
    const fake = await withStandby({ standbyData });
    const lastFrameAt = fake.clock.now;
    // The stream's video stops; the standby still gets data five seconds later.
    fake.sources.delete(play(main));
    fake.clock.now = lastFrameAt + 5000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");

    // Then the broadcast changes its layout, and nothing comes of it on any path. Long enough
    // after the change for a failover, the standby is still hot, and its data is newer than the
    // stream's last frame: but not newer than the change, so it stopped with the stream.
    standbyData.clear();
    fake.real.layoutChangedAt = new Date(lastFrameAt + 6000).toISOString();
    fake.clock.now = lastFrameAt + 6000 + STANDBY_SETTINGS.failoverAfterMs + 500;
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
    expect(fake.instance.path).toBe("direct");
    expect(fake.handovers).toEqual([]);
  });

  test("remembers the engine and session it failed over to, for a restarted controller", async () => {
    const fake = await withStandby();
    expect(fake.saved()).toMatchObject({ ownEngine: main.name, session: { playbackUrl: play(main) } });
    fake.sources.delete(play(main));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.saved()).toMatchObject({
      ownEngine: standbyEngine.name,
      path: "wg:a",
      session: { playbackUrl: play(standbyEngine), commandUrl: `${standbyEngine.baseUrl}/cmd` },
    });
  });

  test("a restarted controller takes over the playback, removes the standby it finds and starts a new one", async () => {
    const saved = { playbackUrl: play(main), statUrl: `${main.baseUrl}/stat`, commandUrl: `${main.baseUrl}/cmd` };
    const next = own(3);
    const fake = supervisor([direct, vpn], {
      found: [standbyEngine, main],
      ownEngine: main.name,
      savedSession: saved,
      created: [next],
      sources: new Set([play(main), play(next)]),
      runsInFull: { on: true },
    });
    // The previous run's ffmpeg still reads the stream's session.
    fake.real.active = play(main);
    await fake.instance.tick();
    expect(fake.removed).toEqual([standbyEngine.containerId]);
    expect(fake.sessions()).toBe(0);

    await fake.instance.tick();
    await settle();
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0, engine: { name: main.name } });
    expect(fake.instance.view().standbys).toEqual([
      { path: "wg:a", state: "hot", engine: { name: next.name }, reason: null },
    ]);
    // Only the new standby opened a session, and no ffmpeg started: the stream's own went on.
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toEqual([]);
    // The first check stops the readers the previous run left at the transcoder.
    expect(fake.readers[0]).toEqual([]);
  });

  describe("while a restart takes long", () => {
    test("keeps a standby hot while no check runs", async () => {
      const fake = await restarting();
      fake.clock.now += 30_000;
      // Nobody asked the transcoder for 30 s, so its last data looks old.
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      await fake.instance.observe();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
      // The restart stopped the stream's session: nothing to show of it until the new one is polled.
      expect(fake.instance.view()).toMatchObject({ peers: { connected: null }, downloadKBps: null });
      fake.open();
      await fake.step;
    });

    test("goes on when the transcoder can't be reached", async () => {
      const transcoderDown = { on: false };
      const fake = await restarting({ transcoderDown });
      transcoderDown.on = true;
      fake.clock.now += 30_000;
      await expect(fake.instance.observe()).resolves.toBeUndefined();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      fake.open();
      await fake.step;
    });

    test("doesn't take the data of a standby that stopped for hot", async () => {
      const standbyData = new Set([play(standbyEngine)]);
      const fake = await restarting({ standbyData });
      standbyData.clear();
      fake.clock.now += 30_000;
      await fake.instance.observe();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      fake.open();
      await fake.step;
    });
  });

  describe("while the stream can't open a session", () => {
    test("keeps learning which standbys are hot", async () => {
      const fake = await stuck();
      for (let check = 0; check < 5; check += 1) {
        fake.clock.now += 6000;
        await fake.instance.tick();
      }
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
    });

    test("removes its standbys once it shares its path's engine", async () => {
      const runsInFull = { on: true };
      const { shared } = sharedOnDirect();
      const fake = await stuck({ runsInFull, shared });
      expect(fake.instance.view().standbys).toHaveLength(1);
      runsInFull.on = false;
      fake.clock.now += 6000;
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view().standbys).toEqual([]);
      expect(fake.removed).toEqual(expect.arrayContaining([main.containerId, standbyEngine.containerId]));
    });

    test("removes its standbys once it has not played for a while", async () => {
      const fake = await stuck();
      expect(fake.instance.view().standbys).toHaveLength(1);
      fake.clock.now += 11 * 60_000;
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view().standbys).toEqual([]);
    });
  });

  describe("while the stream starts", () => {
    test("starts a standby on the other path as its own session opens, and starts from it once it is hot", async () => {
      const fake = await opening();
      expect(fake.instance.path).toBe("direct");
      // At once, not on the next observation: a standby that starts now delivers sooner.
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      expect(fake.instance.assignments()).toEqual([
        { ip: main.ip, path: "direct" },
        { ip: standbyEngine.ip, path: "wg:a" },
      ]);

      // A long step: what observes the stream meanwhile keeps its standbys, as a check would. Once
      // the standby is hot, the start stops waiting for its own session and starts from it.
      await fake.instance.observe();
      await settle();
      // The transcoder reads it, though the stream has no pipeline yet.
      expect(fake.readers.at(-1)).toEqual([play(standbyEngine)]);
      await fake.instance.observe();
      await fake.step;
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.real.active).toBe(play(standbyEngine));
      // A start, not a recovery: no step counts, and the stream shows as starting until it plays.
      expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
      // Its own engine becomes the standby on the direct path, with the session it still opens.
      expect(fake.instance.view().standbys).toMatchObject([
        { path: "direct", state: "starting", engine: { name: main.name } },
      ]);
      expect(fake.sessions()).toBe(1);

      fake.open();
      await settle();
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a", recoveries: 0 });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", state: "hot" }]);
      expect(Object.keys(await timedStarts(fake))).toEqual(["standby"]);
      // One session on each engine: the one it opened on the direct path is that standby's.
      expect(fake.sessions()).toBe(2);
      expect(fake.stopped).toEqual([]);
      expect(fake.instance.assignments()).toEqual([
        { ip: standbyEngine.ip, path: "wg:a" },
        { ip: main.ip, path: "direct" },
      ]);
      expect(fake.creates()).toBe(2);
    });

    test("counts the stream data of the session its own engine kept for a standby from the first check after a failover to it", async () => {
      const ownStat = `${main.baseUrl}/stat`;
      const standbyStat = `${standbyEngine.baseUrl}/stat`;
      const totals = new Map([
        [ownStat, { downloaded: 3_000_000_000, uploaded: 1_000_000 }],
        [standbyStat, { downloaded: 50_000_000, uploaded: 0 }],
      ]);
      const gate = latch();
      const sources = new Set([play(main), play(standbyEngine)]);
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4)],
        sources,
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
        totals,
      });
      // The standby wins the start, and the session the stream opened stays on its engine, as the
      // standby on the direct path.
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      gate.open();
      await settle();
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a" });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", state: "hot" }]);
      // The standby's session counts from the stream's first check of it.
      totals.set(standbyStat, { downloaded: 51_000_000, uploaded: 0 });
      await fake.instance.tick();
      expect(await sessionBytes(fake)).toEqual({ down: 1_000_000, up: 0 });

      sources.delete(play(standbyEngine));
      fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("direct");
      await fake.instance.tick();
      await settle();
      // What it downloaded as a standby was never played: the count goes on from its first check.
      totals.set(ownStat, { downloaded: 3_002_000_000, uploaded: 1_000_000 });
      await fake.instance.tick();
      expect(await sessionBytes(fake)).toEqual({ down: 3_000_000, up: 0 });
    });

    test("holds it against the path when its own session there could not load its content after the standby started it", async () => {
      const gate = latch();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4)],
        sources: new Set([play(main), play(standbyEngine)]),
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
        loadFails: new Set(["direct"]),
      });
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      expect(fake.instance.path).toBe("wg:a");
      // Its own session on the direct path, which the standby there now has, could not load the content.
      gate.open();
      await settle();
      await fake.instance.tick();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "wg:a" });
      const { memory } = (fake.instance as unknown as { paths: { memory: Map<string, number> } }).paths;
      expect(memory.get("direct")).toBeCloseTo(0.25);
    });

    test("what observes it while it moves to the standby starts no other standby there", async () => {
      const gate = latch();
      const pause = latch();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4)],
        sources: new Set([play(main)]),
        standbyData: new Set([play(standbyEngine)]),
        // The transcoder gets video from it a few seconds into the handover.
        arrives: new Map([[play(standbyEngine), 6000]]),
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]), sleep: pause.promise },
      });
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await settle();
      expect(fake.instance.view().message).toContain("a standby delivered first");
      // The handover waits for video: an observation now finds no standby on the path it moves to.
      await fake.instance.observe();
      await settle();
      expect(fake.creates()).toBe(2);
      pause.open();
      await step;
      await settle();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
      expect(fake.creates()).toBe(2);
      gate.open();
    });

    test("goes on waiting for its own session when the standby brings it no video", async () => {
      const gate = latch();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set([play(main)]),
        // Its reader gets data, but the transcoder gets no video from it.
        standbyData: new Set([play(standbyEngine)]),
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await settle();
      // The standby goes back, and the transcoder stops reading it: the stream has no source of its
      // own yet that it would keep.
      expect(fake.instance.view()).toMatchObject({ state: "starting", message: "opening stream", path: "direct" });
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.transcoderStops()).toBe(1);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", engine: { name: standbyEngine.name } }]);
      // Nor is it tried again at once.
      await fake.instance.observe();
      expect(fake.handovers).toHaveLength(1);

      gate.open();
      await step;
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct", recoveries: 0 });
      expect(fake.real.active).toBe(play(main));
    });

    test("starts from the standby on its next check when its own session failed to open", async () => {
      const refused = Promise.withResolvers<undefined>();
      const standbyData = new Set<string>();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set([play(standbyEngine)]),
        standbyData,
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, refused.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      refused.reject(new Error("engine said no"));
      await step;
      expect(fake.instance.view()).toMatchObject({ state: "error", path: "direct" });

      standbyData.add(play(standbyEngine));
      await settle();
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
      // Its engine on the direct path became the standby there, which goes once it can't open a
      // session either (the fake engine doesn't answer the check that follows): the path gets a new
      // one later.
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct" }]);
      await settle();
      expect(fake.removed).toEqual([main.containerId]);
      expect(fake.creates()).toBe(2);
    });

    test("says why it could not start from the standby on its next check, while its next start waits", async () => {
      const refused = Promise.withResolvers<undefined>();
      const standbyData = new Set<string>();
      const transcoderStartFails = { left: 0 };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set([play(standbyEngine)]),
        standbyData,
        transcoderStartFails,
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, refused.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      refused.reject(new Error("engine said no"));
      await step;
      standbyData.add(play(standbyEngine));
      transcoderStartFails.left = 1;
      await settle();
      await fake.instance.tick();
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view()).toMatchObject({
        state: "error",
        message: "starting from wg:a failed: transcoder said no",
      });
    });

    test("lets go of its own engine as the standby there also when saving where it plays fails", async () => {
      const gate = latch();
      const failPathUpdates = { on: false };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4)],
        sources: new Set([play(main), play(standbyEngine)]),
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
        failPathUpdates,
      });
      const step = fake.instance.tick();
      await settle();
      failPathUpdates.on = true;
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      // It plays from the standby: its own engine is the standby on the direct path, with the
      // session it still opens.
      expect(fake.instance.view().engine).toEqual({ name: standbyEngine.name, shared: false });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
      expect(fake.instance.assignments()).toEqual([
        { ip: standbyEngine.ip, path: "wg:a" },
        { ip: main.ip, path: "direct" },
      ]);
      gate.open();
      await settle();
      expect(fake.sessions()).toBe(2);
      expect(fake.stopped).toEqual([]);
      expect(fake.creates()).toBe(2);
    });

    test("plays from its own session when that opens first, and keeps the standby", async () => {
      const fake = await opening();
      fake.open();
      await fake.step;
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct", recoveries: 0 });
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
      expect(fake.creates()).toBe(2);
    });

    test("starts from its standby once that is hot, when its own session opened and brings no video", async () => {
      const gate = latch();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set([play(standbyEngine)]),
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[standbyEngine.baseUrl, gate.promise]]) },
      });
      await fake.instance.tick();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "starting", path: "direct" });
      expect(fake.real.active).toBe(play(main));
      gate.open();
      await settle();
      // Within the startup grace: the path that delivers first wins, rather than a failover later.
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.real.active).toBe(play(standbyEngine));
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
      // Its own engine becomes the standby on the direct path, with a new session: the one that
      // brought nothing stops.
      expect(fake.stopped).toEqual([`${main.baseUrl}/cmd`]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
      expect(fake.creates()).toBe(2);
    });

    describe("on more than one other path", () => {
      const lower = own(3);

      /**
       * A stream that starts on the direct path, whose own session opens once `open` is called. Its
       * standby on the lower of the two other paths (wg:b) gets data, but the one on the better path
       * (wg:a) gets none until a test says so (`standbyData`); the transcoder gets video from either.
       */
      async function racing() {
        const gate = latch();
        const standbyData = new Set([play(lower)]);
        const sources = new Set([play(standbyEngine), play(lower)]);
        const fake = supervisor([direct, vpn, vpnB], {
          created: [main, standbyEngine, lower, own(4)],
          sources,
          standbyData,
          runsInFull: { on: true },
          hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
        });
        const step = fake.instance.tick();
        await settle();
        // Its standbys start one per observation, the better path first.
        await fake.instance.observe();
        await settle();
        await fake.instance.observe();
        await settle();
        expect(fake.instance.view().standbys).toMatchObject([
          { path: "wg:a", state: "warming", engine: { name: standbyEngine.name } },
          { path: "wg:b", state: "hot", engine: { name: lower.name } },
        ]);
        return { ...fake, step, standbyData, open: gate.open };
      }

      /** Observes the stream every five seconds for `seconds`, as while its own session opens. */
      async function observeFor(fake: Awaited<ReturnType<typeof racing>>, seconds: number): Promise<void> {
        for (let second = 0; second < seconds; second += 5) {
          fake.clock.now += 5000;
          await fake.instance.observe();
          await settle();
        }
      }

      test("starts from a standby on a lower path only once it is stable, while the better one warms up", async () => {
        const fake = await racing();
        // From zero on every path, so that the first start on one shows as an increase.
        expect(await startsFromStandby(fake, true)).toEqual(
          ["direct", "wg:a", "wg:b"].flatMap((path) =>
            ["best", "stable"].map((choice) => ({ stream: "s1", path, choice, value: 0 })),
          ),
        );
        // The lower path delivers first, but the stream would stay there: it waits for the better
        // path, or until the lower one has delivered steadily for a while.
        await observeFor(fake, STANDBY_SETTINGS.favouriteAfterMs / 1000 - 5);
        expect(fake.instance.path).toBe("direct");
        expect(fake.handovers).toEqual([]);
        expect(fake.instance.view()).toMatchObject({ state: "starting", message: "opening stream" });

        await observeFor(fake, 5);
        await fake.step;
        expect(fake.instance.path).toBe("wg:b");
        expect(fake.handovers).toEqual([play(lower)]);
        expect(fake.instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
        // Its own engine is the standby on the direct path, with the session it still opens.
        expect(fake.instance.view().standbys).toMatchObject([
          { path: "direct", engine: { name: main.name } },
          { path: "wg:a", engine: { name: standbyEngine.name } },
        ]);
        expect(await pathSwitches(fake)).toEqual([]);
        expect(await startsFromStandby(fake)).toEqual([{ stream: "s1", path: "wg:b", choice: "stable", value: 1 }]);
        fake.open();
        await settle();
      });

      test("starts from the standby on the better path at once once that is hot, though a lower one delivered first", async () => {
        const fake = await racing();
        await observeFor(fake, 10);
        expect(fake.instance.path).toBe("direct");

        fake.standbyData.add(play(standbyEngine));
        fake.clock.now += 1000;
        await fake.instance.observe();
        await fake.step;
        expect(fake.instance.path).toBe("wg:a");
        expect(fake.handovers).toEqual([play(standbyEngine)]);
        expect(fake.instance.view().standbys).toMatchObject([
          { path: "direct", engine: { name: main.name } },
          { path: "wg:b", state: "hot", engine: { name: lower.name } },
        ]);
        expect(await startsFromStandby(fake)).toEqual([{ stream: "s1", path: "wg:a", choice: "best", value: 1 }]);
        fake.open();
        await settle();
      });

      test("what observes it while it moves to a standby starts no standby on another path either", async () => {
        const gate = latch();
        const pause = latch();
        const standbyStarts = new MoveSlots(1);
        const fake = supervisor([direct, vpn, vpnB], {
          created: [main, standbyEngine, lower, own(4)],
          sources: new Set([play(main)]),
          standbyData: new Set([play(standbyEngine)]),
          // The transcoder gets video from it a few seconds into the handover.
          arrives: new Map([[play(standbyEngine), 6000]]),
          runsInFull: { on: true },
          standbyStarts,
          hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]), sleep: pause.promise },
        });
        const step = fake.instance.tick();
        await settle();
        // Other streams' standbys hold the only start slot: the one on wg:b waits for it.
        expect(standbyStarts.tryTake()).toBe(true);
        await fake.instance.observe();
        await settle();
        expect(fake.instance.view().message).toContain("a standby delivered first");
        // The slot is free while the handover waits for video: an observation now starts nothing.
        standbyStarts.release();
        await fake.instance.observe();
        await settle();
        expect(fake.creates()).toBe(2);
        pause.open();
        await step;
        expect(fake.instance.path).toBe("wg:a");
        expect(fake.creates()).toBe(2);
        // Its checks start the one on wg:b once it plays.
        await fake.instance.tick();
        await settle();
        expect(fake.creates()).toBe(3);
        expect(fake.instance.view().standbys.map(({ path }) => path)).toEqual(["direct", "wg:b"]);
        gate.open();
      });
    });

    test("finishes a start from its standby whose video arrives after the handover gave up, as no path switch", async () => {
      const standbyData = new Set<string>();
      const arrives = new Map<string, number>();
      // No second try meanwhile: the start that gave up is the one that finishes.
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set(),
        standbyData,
        arrives,
        runsInFull: { on: true },
        standby: { policy },
      });
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "starting", path: "direct" });
      // Its own session opened and brings no video. Its standby gets hot, but the transcoder gets
      // video from it only after the handover gave up.
      standbyData.add(play(standbyEngine));
      const arrival = fake.clock.now + 60_000;
      arrives.set(play(standbyEngine), arrival);
      await fake.instance.tick();
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.path).toBe("direct");
      expect(await startsFromStandby(fake)).toEqual([]);

      fake.clock.now = arrival;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view()).toMatchObject({ engine: { name: standbyEngine.name }, recoveries: 0 });
      expect(await pathSwitches(fake)).toEqual([]);
      expect(await startsFromStandby(fake)).toEqual([{ stream: "s1", path: "wg:a", choice: "best", value: 1 }]);
    });

    test("video of a start's standby that arrives after the stream played from its own session is a path switch", async () => {
      const sources = new Set<string>();
      const standbyData = new Set<string>();
      const arrives = new Map<string, number>();
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources,
        standbyData,
        arrives,
        runsInFull: { on: true },
        standby: { policy },
      });
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      // Its own session opened and brings no video; its standby is hot, but no video comes of the
      // handover in time.
      standbyData.add(play(standbyEngine));
      await fake.instance.tick();
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.path).toBe("direct");

      // Then its own session delivers. The transcoder plays from it, and still waits for the
      // standby's video, as it does for a while after the handover gave up.
      sources.add(play(main));
      Object.assign(fake.real, { active: play(main), pending: play(standbyEngine), since: fake.clock.now });
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct" });
      arrives.set(play(standbyEngine), fake.clock.now + 5000);
      fake.clock.now += 5000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);
      expect(await startsFromStandby(fake)).toEqual([]);
    });

    test("a failover of a stream that never played is a path switch, also when its video arrives late", async () => {
      const standbyData = new Set<string>();
      const arrives = new Map<string, number>();
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set(),
        standbyData,
        arrives,
        runsInFull: { on: true },
        standby: { policy },
      });
      await fake.instance.tick();
      await settle();
      // Neither its own session nor its standby brings anything until its startup grace is over:
      // then its standby is hot, and recovery fails over to it, whose video comes only later.
      fake.clock.now += settings.startupGraceMs + 1000;
      standbyData.add(play(standbyEngine));
      const arrival = fake.clock.now + 60_000;
      arrives.set(play(standbyEngine), arrival);
      await fake.instance.tick();
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.view()).toMatchObject({ state: "stalled", path: "direct", recoveries: 1 });

      fake.clock.now = arrival;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);
      expect(await startsFromStandby(fake)).toEqual([]);
    });

    test("shows its recovery step again when a start from a standby during it brings no video", async () => {
      const hold: Hold = {};
      const standbyData = new Set<string>();
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        sources: new Set(),
        standbyData,
        runsInFull: { on: true },
        hold,
      });
      await fake.instance.tick();
      await settle();
      // It never played: once its startup grace is over, the ladder restarts its pipeline, and its
      // standby races the new session, which takes long to open.
      const gate = latch();
      hold.sessionOn = new Map([[main.baseUrl, gate.promise]]);
      fake.clock.now += settings.startupGraceMs + 1000;
      const step = fake.instance.tick();
      await settle();
      const recovering = fake.instance.view();
      expect(recovering).toMatchObject({ state: "recovering", message: "no video after 61s; restart pipeline" });

      // Its standby is hot now, but the transcoder gets no video from it.
      standbyData.add(play(standbyEngine));
      await fake.instance.observe();
      await settle();
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.view()).toMatchObject({ state: "recovering", message: recovering.message, path: "direct" });
      gate.open();
      await step;
      expect(fake.instance.path).toBe("direct");
    });

    test("a stream that played before races nothing when it opens again: its failover is for that", async () => {
      const fake = await restarting();
      // The standby the stream had stays as it was, and the restart waits for its own session.
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", engine: { name: standbyEngine.name } }]);
      fake.open();
      await fake.step;
      expect(fake.instance.path).toBe("direct");
    });

    test("starts none before its engine has a path, as when the gateway's paths are unknown", async () => {
      const paths: PathStatus[] = [];
      const gate = latch();
      const fake = supervisor(paths, {
        created: [main, standbyEngine],
        sources: new Set(),
        runsInFull: { on: true },
        hold: { sessionOn: new Map([[main.baseUrl, gate.promise]]) },
      });
      // It played on the direct path before, as after a controller restart.
      fake.instance.updateConfig({ ...stream, path: "direct" });
      const step = fake.instance.tick();
      await settle();
      // The paths come while its session opens: its engine has none at the gateway yet.
      paths.push(direct, vpn);
      await fake.instance.observe();
      await settle();
      expect(fake.instance.view().standbys).toEqual([]);
      expect(fake.creates()).toBe(1);
      gate.open();
      await step;
    });

    test("a stream that never plays keeps them for ten minutes from its start, then none", async () => {
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine, own(3), own(4), own(5), own(6)],
        sources: new Set(),
        standbyData: new Set(),
        runsInFull: { on: true },
      });
      await fake.instance.tick();
      await fake.instance.tick();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a" }]);
      const startedAt = fake.clock.now;
      // Checks until the clock is past `at` (recovery's waits move it on too).
      const checksUntil = async (at: number): Promise<void> => {
        while (fake.clock.now < at) {
          fake.clock.now += 10_000;
          await fake.instance.tick();
          await settle();
        }
      };
      await checksUntil(startedAt + 580_000);
      expect(fake.clock.now).toBeLessThan(startedAt + 600_000);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a" }]);
      await checksUntil(startedAt + 610_000);
      expect(fake.instance.view().standbys).toEqual([]);
      expect(fake.readers.at(-1)).toEqual([]);
    });
  });

  test("fails over to the hot standby before any other recovery step", async () => {
    const fake = await withStandby({ standby: { failoverAfterMs: 3_600_000 } });
    fake.sources.delete(play(main));
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().recoveries).toBe(1);
    expect(fake.restarted).toEqual([]);
    expect(fake.handovers).toEqual([play(standbyEngine)]);
  });

  test("a failover that brings no video leaves the stream where it was, and the ladder goes on", async () => {
    const standbyData = new Set([play(standbyEngine)]);
    const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
    const fake = await withStandby({ standbyData, standby: { policy } });
    fake.sources.delete(play(main));
    fake.sources.delete(play(standbyEngine));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    expect(fake.instance.view()).toMatchObject({ state: "stalled", engine: { name: main.name } });
    expect(fake.instance.view().message).toMatch(/^failing over to wg:a failed/);
    // The standby stays, but no failover tries it again for a while.
    expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a" }]);
    fake.clock.now += settings.startupGraceMs;
    await fake.instance.tick();
    expect(fake.handovers).toEqual([play(standbyEngine)]);
    expect(fake.instance.view()).toMatchObject({ state: "recovering", path: "direct", recoveries: 2 });
    expect(fake.real.active).toBe(play(main));

    // The ladder's step brings the video back, not the failover that failed.
    fake.sources.add(play(main));
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct" });
    expect(await succeeded(fake)).toEqual({ "restart-pipeline": 1 });
  });

  test("a failover that gives up counts nothing when the stream then plays on by itself", async () => {
    const hold: Hold = {};
    const standbyData = new Set([play(standbyEngine)]);
    const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
    const fake = await withStandby({ standbyData, standby: { policy }, hold });
    fake.sources.delete(play(main));
    fake.sources.delete(play(standbyEngine));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    // The check sees the stall, and then the engine answers again while the failover waits.
    const gate = latch();
    hold.stats = new Map([[`${main.baseUrl}/stat`, gate.promise]]);
    const step = fake.instance.tick();
    await settle();
    fake.sources.add(play(main));
    hold.stats.clear();
    gate.open();
    await step;
    expect(fake.handovers).toEqual([play(standbyEngine)]);
    expect(fake.instance.view()).toMatchObject({ state: "stalled", path: "direct", recoveries: 1 });
    expect(fake.instance.view().message).toMatch(/^failing over to wg:a failed/);

    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", path: "direct", recoveries: 1 });
    expect(await succeeded(fake)).toEqual({});
  });

  test("a path switch moves to the standby on the new path, even before it is hot", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
    fake.sources.delete(play(main));
    fake.paths[0] = { ...direct, up: false };
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.creates()).toBe(2);
    expect(fake.instance.view().engine?.name).toBe(standbyEngine.name);

    // The engine it left stays as the standby on its path for a while, in case the path comes back.
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().standbys).toMatchObject([{ path: "direct", engine: { name: main.name } }]);
    expect(fake.removed).toEqual([]);
    fake.clock.now += STANDBY_SETTINGS.downGraceMs + 1000;
    await fake.instance.tick();
    await settle();
    expect(fake.removed).toEqual([main.containerId]);
    expect(fake.instance.view().standbys).toEqual([]);
  });

  test("starts a standby that brings no data again, and removes it after its third try", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.restarted).toEqual([standbyEngine.containerId, standbyEngine.containerId]);
    expect(fake.removed).toEqual([standbyEngine.containerId]);
    // The path stays listed while it waits for a new standby, with why the last one failed.
    expect(fake.instance.view().standbys).toEqual([
      { path: "wg:a", state: "failed", engine: null, reason: expect.stringMatching(/^no data for \d+s$/) as string },
    ]);
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
  });

  test("doesn't fail over while the transcoder can't be reached", async () => {
    const transcoderDown = { on: false };
    const fake = await withStandby({ transcoderDown });
    transcoderDown.on = true;
    for (let second = 0; second < 18; second += 2) {
      fake.clock.now += 2000;
      await fake.instance.tick();
    }
    expect(fake.instance.path).toBe("direct");
    expect(fake.handovers).toEqual([]);
  });

  test("doesn't fail over when the broadcast pauses on every path", async () => {
    const fake = await withStandby();
    fake.sources.clear();
    for (let second = 0; second < 18; second += 2) {
      fake.clock.now += 2000;
      await fake.instance.tick();
    }
    expect(fake.instance.path).toBe("direct");
    expect(fake.handovers).toEqual([]);
  });

  test("finishes a failover whose video arrives after it gave up", async () => {
    const standbyData = new Set([play(standbyEngine)]);
    const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
    const arrives = new Map<string, number>();
    const fake = await withStandby({ standbyData, arrives, standby: { policy } });
    fake.sources.delete(play(main));
    fake.sources.delete(play(standbyEngine));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    // The transcoder kept reading the standby, and its video comes now.
    arrives.set(play(standbyEngine), fake.clock.now);
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().engine?.name).toBe(standbyEngine.name);
    expect(fake.handovers).toEqual([play(standbyEngine)]);
    expect(fake.creates()).toBe(2);
    // The failover that gave up brought the video back after all.
    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 1 });
    expect(await succeeded(fake)).toEqual({ failover: 1 });
  });

  test("leaves a standby alone while the transcoder still waits for its video", async () => {
    const standbyData = new Set([play(standbyEngine)]);
    const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
    // A standby that brings no data starts again at once.
    const fake = await withStandby({ standbyData, standby: { policy, warmupMs: 0 } });
    fake.sources.delete(play(main));
    fake.sources.delete(play(standbyEngine));
    fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("direct");
    // The transcoder took over the standby's session from its reader, so no data comes from it
    // while the transcoder reads it. Starting it again would cut the video the transcoder waits for.
    standbyData.clear();
    await fake.instance.tick();
    await settle();
    expect(fake.restarted).toEqual([]);
    expect(fake.removed).toEqual([]);
  });

  test("starting a standby engine again waits for a start slot", async () => {
    const standbyStarts = new MoveSlots(1);
    const fake = await withStandby({ standbyData: new Set(), standbyStarts });
    // Another stream's standby starts meanwhile.
    expect(standbyStarts.tryTake()).toBe(true);
    for (let tick = 0; tick < 30; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.restarted).toEqual([]);
    standbyStarts.release();
    fake.clock.now += 5000;
    await fake.instance.tick();
    await settle();
    expect(fake.restarted).toEqual([standbyEngine.containerId]);
  });

  test("gives up on a path that keeps losing its standbys, until the path goes down", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    let removals = 0;
    for (let tick = 0; tick < 1000; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
      await settle();
      removals = fake.removed.length;
    }
    // Three rounds of three tries each, then no more.
    expect(removals).toBe(3);
    expect(fake.creates()).toBe(4);
    // It says so, rather than reading as if there were no other path to use.
    expect(fake.instance.view().standbys).toEqual([
      {
        path: "wg:a",
        state: "failed",
        engine: null,
        reason: expect.stringMatching(/^gave up, no data for \d+s$/) as string,
      },
    ]);

    fake.paths[1] = { ...vpn, up: false };
    await fake.instance.tick();
    fake.paths[1] = vpn;
    await fake.instance.tick();
    await settle();
    expect(fake.creates()).toBe(5);
    expect(fake.instance.view().standbys).toMatchObject([
      { path: "wg:a", state: expect.stringMatching(/starting|warming/) as string, reason: null },
    ]);
  });

  test("says why a standby is not hot: what its reader reports, and that its broadcast is stale", async () => {
    const standbyError = { value: "ffmpeg decoded no video from it" as string | null };
    const standbyStale = { on: false };
    const standbyData = new Set<string>();
    const fake = await withStandby({ standbyData, standbyError, standbyStale });
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toEqual([
      {
        path: "wg:a",
        state: "warming",
        engine: { name: standbyEngine.name },
        reason: "ffmpeg decoded no video from it",
      },
    ]);
    standbyError.value = null;
    standbyStale.on = true;
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toMatchObject([
      { state: "warming", reason: "its broadcast sends no new data" },
    ]);
    // Once its data comes, there is nothing to say.
    standbyStale.on = false;
    standbyData.add(play(standbyEngine));
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toMatchObject([{ state: "hot", reason: null }]);
  });

  test("keeps the reader's note in the reason a failed standby gives, and says nothing once hot standby is off", async () => {
    const runsInFull = { on: true };
    const standbyError = { value: "the engine answered 500" as string | null };
    const fake = await withStandby({ standbyData: new Set(), standbyError, runsInFull });
    // After its first failed try it still exists, and gives that reason too.
    for (let tick = 0; tick < 200 && fake.restarted.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.instance.view().standbys).toMatchObject([
      { path: "wg:a", state: "failed", engine: { name: standbyEngine.name }, reason: "the engine answered 500" },
    ]);
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.instance.view().standbys).toMatchObject([
      { path: "wg:a", state: "failed", engine: null, reason: "the engine answered 500" },
    ]);
    runsInFull.on = false;
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toEqual([]);
  });

  test("gives a short phrase when a standby can't start, not the error with its address", async () => {
    // Other streams' standbys start first.
    const standbyStarts = new MoveSlots(1);
    standbyStarts.tryTake();
    const failEngineStarts = { on: false };
    const fake = await withStandby({ standbyStarts, failEngineStarts, standbyData: new Set() });
    failEngineStarts.on = true;
    standbyStarts.release();
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().standbys).toMatchObject([
      { path: "wg:a", state: "failed", engine: null, reason: "could not start its engine or session" },
    ]);
  });

  test("lists no path that failed standbys once the stream may no longer use the path", async () => {
    const allowed = { vpn: true };
    const pathAllowed = (path: string): boolean => path !== "wg:a" || allowed.vpn;
    const fake = await withStandby({ standbyData: new Set(), pathAllowed });
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "failed" }]);
    allowed.vpn = false;
    await fake.instance.tick();
    expect(fake.instance.view().standbys).toEqual([]);
  });

  test("lists a path that waits for a standby only within the number of standbys it keeps", async () => {
    const fake = await withStandby({ standbyData: new Set(), standby: { maxPaths: 1 } }, [direct, vpn, vpnB]);
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    // The only slot went to the other path, which gets the standby now; the first waits behind it.
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().standbys.map(({ path }) => path)).toEqual(["wg:b"]);
  });

  test("forgets the failed rounds of a path the stream moves to", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    for (let tick = 0; tick < 200 && fake.removed.length === 0; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    // The path gets a new standby after its wait, and the stream moves to that one.
    for (let tick = 0; tick < 200 && fake.creates() < 3; tick += 1) {
      fake.clock.now += 5000;
      await fake.instance.tick();
      await settle();
    }
    expect(fake.creates()).toBe(3);
    fake.sources.add(play(own(3)));
    fake.sources.delete(play(main));
    fake.paths[0] = { ...direct, up: false };
    fake.clock.now += settings.stallAfterMs + 1000;
    await fake.instance.tick();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view().standbys.map(({ path }) => path)).not.toContain("wg:a");
  });

  test("removes its standbys once the stream hasn't played for a while, and starts none", async () => {
    const fake = await withStandby({ standbyData: new Set() });
    fake.sources.clear();
    for (let tick = 0; tick < 90; tick += 1) {
      fake.clock.now += 10_000;
      await fake.instance.tick();
      await settle();
      if (tick === 80) {
        expect(fake.instance.view().standbys).toEqual([]);
        expect(fake.removed).toContain(standbyEngine.containerId);
      }
    }
    // Meanwhile the recovery ladder goes on, but the stream keeps no standby.
    expect(fake.instance.view().standbys).toEqual([]);
    expect(fake.readers.at(-1)).toEqual([]);
  });

  test("moves to the standby once WireGuard only is on, and removes the engine it left", async () => {
    const policy = { wireguardOnly: false };
    const pathAllowed = (path: string): boolean => !policy.wireguardOnly || path !== "direct";
    const fake = await withStandby({ pathAllowed });
    policy.wireguardOnly = true;
    await fake.instance.tick();
    await settle();
    expect(fake.instance.path).toBe("wg:a");
    expect(fake.instance.view()).toMatchObject({ engine: { name: standbyEngine.name }, recoveries: 0 });
    expect(fake.creates()).toBe(2);
    expect(fake.removed).toEqual([main.containerId]);
    expect(fake.instance.view().standbys).toEqual([]);
    expect(fake.instance.assignments()).toEqual([{ ip: standbyEngine.ip, path: "wg:a" }]);
  });

  test("removes the standbys once hot standby is turned off", async () => {
    const runsInFull = { on: true };
    const fake = await withStandby({ runsInFull });
    runsInFull.on = false;
    await fake.instance.tick();
    await settle();
    expect(fake.removed).toEqual([standbyEngine.containerId]);
    expect(fake.unassigned).toEqual([standbyEngine.ip]);
    expect(fake.instance.view().standbys).toEqual([]);
    expect(fake.instance.assignments()).toEqual([{ ip: main.ip, path: "direct" }]);
    expect(fake.readers.at(-1)).toEqual([]);
  });

  test("keeps a standby on every other path, or on the best few", async () => {
    const all = await withStandby({}, [direct, vpn, vpnB]);
    // One starts per check.
    await all.instance.tick();
    await settle();
    expect(all.instance.view().standbys.map((standby) => standby.path)).toEqual(["wg:a", "wg:b"]);

    const best = await withStandby({ standby: { maxPaths: 1 } }, [direct, vpn, vpnB]);
    await best.instance.tick();
    await settle();
    expect(best.instance.view().standbys.map((standby) => standby.path)).toEqual(["wg:a"]);
  });

  test("starts no standby on a path the policy turned off", async () => {
    const fake = await withStandby({ pathAllowed: (path) => path !== "wg:a" }, [direct, vpn, vpnB]);
    await fake.instance.tick();
    await settle();
    expect(fake.instance.view().standbys.map((standby) => standby.path)).toEqual(["wg:b"]);
  });

  test("removes the standbys when the stream stops", async () => {
    const fake = await withStandby();
    await fake.instance.stop(true);
    expect(fake.removed).toContain(standbyEngine.containerId);
    expect(fake.readers.at(-1)).toEqual([]);
  });

  describe("with a favourite path", () => {
    const { favouriteAfterMs } = STANDBY_SETTINGS;

    test("starts a stream on the favourite path", async () => {
      const fake = supervisor([direct, vpn], { favourite: { path: "wg:a" } });
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.assigned).toEqual([{ ip: engine.ip, path: "wg:a" }]);
    });

    test("moves a stream that plays to it once its standby there was hot for 20 s, as no recovery", async () => {
      const fake = await awayFrom("wg:a");
      // The standby is hot since the last check.
      await checkFor(fake, favouriteAfterMs / 1000 - 1);
      expect(fake.instance.path).toBe("direct");
      expect(fake.handovers).toEqual([]);

      fake.clock.now += 1000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      // It played all along, so it never showed anything else, and nothing started or went.
      expect(fake.instance.view()).toMatchObject({
        state: "playing",
        message: "moving to the favourite path; moving from direct to wg:a",
        engine: { name: standbyEngine.name, shared: false },
        recoveries: 0,
      });
      expect(fake.creates()).toBe(2);
      expect(fake.removed).toEqual([]);
      expect(fake.saved()).toMatchObject({ path: "wg:a", ownEngine: standbyEngine.name });
      expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);

      // The engine it left is the standby on its path, and the stream stays on the favourite.
      await checkFor(fake, 60);
      expect(fake.instance.view()).toMatchObject({ state: "playing", message: null, recoveries: 0 });
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().standbys).toMatchObject([
        { path: "direct", state: "hot", engine: { name: main.name } },
      ]);
      expect(fake.handovers).toHaveLength(1);
      expect(await succeeded(fake)).toEqual({});
    });

    test("moves at once to a path made the favourite while its standby was hot for long", async () => {
      const favourite = { path: null as string | null };
      const fake = await withStandby({ favourite });
      await checkFor(fake, 60);
      expect(fake.instance.path).toBe("direct");
      favourite.path = "wg:a";
      await checkFor(fake, 1);
      expect(fake.instance.path).toBe("wg:a");
      // A move, not a start.
      expect(await startsFromStandby(fake)).toEqual([]);
    });

    test("counts the 20 s again from when a standby that stopped getting data is hot again", async () => {
      const standbyData = new Set([play(standbyEngine)]);
      const fake = await awayFrom("wg:a", { standbyData });
      await checkFor(fake, 15);
      // No data for longer than a standby stays hot without. It was hot for 20 s meanwhile, but
      // with no data lately the stream does not move to it.
      standbyData.clear();
      await checkFor(fake, STANDBY_SETTINGS.hotWithinMs / 1000 + 1);
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      standbyData.add(play(standbyEngine));
      await checkFor(fake, favouriteAfterMs / 1000);
      expect(fake.instance.path).toBe("direct");
      await checkFor(fake, 1);
      expect(fake.instance.path).toBe("wg:a");
    });

    test("does not move on a check the transcoder did not answer", async () => {
      const transcoderDown = { on: false };
      const fake = await awayFrom("wg:a", { transcoderDown });
      await checkFor(fake, favouriteAfterMs / 1000 - 1);
      transcoderDown.on = true;
      await checkFor(fake, 3);
      expect(fake.instance.path).toBe("direct");
      expect(fake.handovers).toEqual([]);

      // It answers again, and the standby got data all along: the stream moves on that check.
      transcoderDown.on = false;
      await checkFor(fake, 1);
      expect(fake.instance.path).toBe("wg:a");
    });

    test("leaves a stream that gets no video to its failover, which goes to the favourite path and counts", async () => {
      const fake = await awayFrom("wg:a");
      await checkFor(fake, 12);
      // Its video stops while the standby goes on. Until a failover is due it still counts as playing.
      fake.sources.delete(play(main));
      await checkFor(fake, STANDBY_SETTINGS.failoverAfterMs / 1000 - 1);
      expect(fake.instance.path).toBe("direct");
      // The standby is hot for 20 s on this check, and no video came for 8 s: that is a failover.
      await checkFor(fake, 1);
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().recoveries).toBe(1);
      await checkFor(fake, 1);
      expect(await succeeded(fake)).toEqual({ failover: 1 });
    });

    test("moves no stream that doesn't play: one that starts again without video fails over instead", async () => {
      const favourite = { path: null as string | null };
      const fake = await restarting({ favourite });
      favourite.path = "wg:a";
      // Its engine brings no video after the restart, while its standby on the favourite path is
      // hot for 20 s by the time its new session opens.
      fake.sources.delete(play(main));
      fake.clock.now += favouriteAfterMs;
      await fake.instance.observe();
      fake.open();
      await fake.step;

      // It starts, so it doesn't play: nothing moves it while it has the time a start gets.
      await checkFor(fake, 10);
      expect(fake.instance.view().state).not.toBe("playing");
      expect(fake.instance.path).toBe("direct");
      expect(fake.handovers).toEqual([]);

      // Then it is a stall, and the failover to the favourite path's standby counts as one.
      await checkFor(fake, settings.startupGraceMs / 1000);
      expect(fake.instance.path).toBe("wg:a");
      // The restart by hand, and the failover.
      expect(fake.instance.view().recoveries).toBe(2);
      await checkFor(fake, 1);
      expect(await succeeded(fake)).toEqual({ failover: 1 });
    });

    test("starts the 20 s over when a standby's data stops for long while a step takes long", async () => {
      const favourite = { path: null as string | null };
      const standbyData = new Set([play(standbyEngine)]);
      const fake = await restarting({ favourite, standbyData });
      favourite.path = "wg:a";
      // No check runs while the step waits: only the timer asks the transcoder about the standbys.
      standbyData.clear();
      fake.clock.now += STANDBY_SETTINGS.hotWithinMs + 1000;
      await fake.instance.observe();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "warming" }]);
      standbyData.add(play(standbyEngine));
      fake.clock.now += 1000;
      await fake.instance.observe();
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);
      fake.open();
      await fake.step;

      // Hot again for a second by now, not for the 12 s since the step began or the time before it.
      await checkFor(fake, favouriteAfterMs / 1000 - 2);
      expect(fake.instance.path).toBe("direct");
      expect(fake.handovers).toEqual([]);
      await checkFor(fake, 2);
      expect(fake.instance.path).toBe("wg:a");
    });

    test("finishes a move whose video arrives after it gave up, as no recovery", async () => {
      const standbyData = new Set([play(standbyEngine)]);
      const sources = new Set([play(main)]);
      const arrives = new Map<string, number>();
      // No second try meanwhile: the move that gave up is the one that finishes.
      const policy = { baseDelayMs: 600_000, maxDelayMs: 600_000 };
      const fake = await awayFrom("wg:a", { standbyData, sources, arrives, standby: { policy } });
      await checkFor(fake, favouriteAfterMs / 1000);
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.path).toBe("direct");

      // The transcoder still waits for the standby's video, which comes now.
      arrives.set(play(standbyEngine), fake.clock.now);
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().engine?.name).toBe(standbyEngine.name);
      expect(fake.handovers).toHaveLength(1);
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
      expect(await succeeded(fake)).toEqual({});
      expect(await pathSwitches(fake)).toEqual([{ stream: "s1", from: "direct", to: "wg:a", value: 1 }]);
    });

    test("gives a path that was given up a new round of standbys once it is the favourite", async () => {
      const favourite = { path: null as string | null };
      const fake = await withStandby({ standbyData: new Set(), favourite });
      const run = async (): Promise<void> => {
        for (let tick = 0; tick < 1000; tick += 1) {
          fake.clock.now += 10_000;
          await fake.instance.tick();
          await settle();
        }
      };
      // Three rounds of three tries each, then no more.
      await run();
      expect(fake.removed).toHaveLength(3);
      expect(fake.creates()).toBe(4);

      favourite.path = "wg:a";
      await run();
      expect(fake.removed).toHaveLength(6);
      expect(fake.creates()).toBe(7);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "failed", engine: null }]);
    });

    test("stays where it is while no standby can start there", async () => {
      const fake = await awayFrom("wg:a", { standbyStarts: new MoveSlots(0) });
      await checkFor(fake, 60);
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view().standbys).toEqual([]);
      expect(fake.creates()).toBe(1);
    });

    test("stays where it is while the favourite is down, or the policy turned it off", async () => {
      const down = await awayFrom("wg:b", {}, [direct, vpn, { ...vpnB, up: false }]);
      await checkFor(down, 60);
      expect(down.instance.path).toBe("direct");
      expect(down.instance.view().standbys.map(({ path }) => path)).toEqual(["wg:a"]);

      const off = await awayFrom("wg:a", { pathAllowed: (path) => path !== "wg:a" });
      await checkFor(off, 60);
      expect(off.instance.path).toBe("direct");
      expect(off.instance.view().standbys).toEqual([]);
    });

    test("leaves a stream where it is when the move brings no video, and tries again once it is stable again", async () => {
      // The standby's reader gets data, but the stream's pipeline gets no video from it.
      const standbyData = new Set([play(standbyEngine)]);
      const sources = new Set([play(main)]);
      const fake = await awayFrom("wg:a", { standbyData, sources });
      await checkFor(fake, favouriteAfterMs / 1000);
      expect(fake.handovers).toEqual([play(standbyEngine)]);
      expect(fake.instance.path).toBe("direct");
      expect(fake.instance.view().engine).toEqual({ name: main.name, shared: false });
      expect(fake.removed).toEqual([]);

      await checkFor(fake, 1);
      expect(fake.instance.view()).toMatchObject({ state: "playing", message: null, recoveries: 0 });
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", engine: { name: standbyEngine.name } }]);

      // Its video comes now, but it has to be hot for 20 s again first.
      sources.add(play(standbyEngine));
      await checkFor(fake, favouriteAfterMs / 1000 - 2);
      expect(fake.handovers).toHaveLength(1);
      await checkFor(fake, 5);
      expect(fake.handovers).toHaveLength(2);
      expect(fake.instance.path).toBe("wg:a");
      expect(fake.instance.view().recoveries).toBe(0);
    });

    test("keeps its standby on the favourite path first, also when another path has the only one", async () => {
      const favourite = { path: null as string | null };
      const sources = new Set([play(main), play(standbyEngine), play(own(3))]);
      const fake = await withStandby({ favourite, sources, standby: { maxPaths: 1 } }, [direct, vpn, vpnB]);
      expect(fake.instance.view().standbys.map(({ path }) => path)).toEqual(["wg:a"]);

      favourite.path = "wg:b";
      await checkFor(fake, 2);
      expect(fake.removed).toEqual([standbyEngine.containerId]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:b", engine: { name: own(3).name } }]);
      await checkFor(fake, favouriteAfterMs / 1000 + 2);
      expect(fake.instance.path).toBe("wg:b");
    });

    test("leaves the other path its standby until a start slot is free for the favourite's", async () => {
      const favourite = { path: null as string | null };
      const standbyStarts = new MoveSlots(1);
      const sources = new Set([play(main), play(standbyEngine), play(own(3))]);
      const fake = await withStandby({ favourite, sources, standbyStarts, standby: { maxPaths: 1 } }, [
        direct,
        vpn,
        vpnB,
      ]);
      // Another stream's standby starts meanwhile.
      expect(standbyStarts.tryTake()).toBe(true);
      favourite.path = "wg:b";
      await checkFor(fake, 10);
      expect(fake.removed).toEqual([]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:a", state: "hot" }]);

      standbyStarts.release();
      await checkFor(fake, 2);
      expect(fake.removed).toEqual([standbyEngine.containerId]);
      expect(fake.instance.view().standbys).toMatchObject([{ path: "wg:b", engine: { name: own(3).name } }]);
    });

    test("two streams that check at once never drop a standby for a start slot only one of them gets", async () => {
      const favourite = { path: null as string | null };
      const standbyStarts = new MoveSlots(1);
      const paths = [direct, vpn, vpnB];
      const stream = async () => {
        const sources = new Set([play(main), play(standbyEngine), play(own(3))]);
        return withStandby({ favourite, sources, standbyStarts, standby: { maxPaths: 1 } }, paths);
      };
      const streams = [await stream(), await stream()];
      favourite.path = "wg:b";
      const standbys = (): string[] =>
        streams.map((fake) =>
          fake.instance
            .view()
            .standbys.map(({ path }) => path)
            .join(","),
        );
      // Both see the favourite path without a standby on the same check, and one slot is free.
      for (const fake of streams) {
        fake.clock.now += 1000;
      }
      await Promise.all(streams.map(async (fake) => fake.instance.tick()));
      // Before the background work goes on: one has the slot, and the other still has its standby.
      expect(standbys().toSorted((a, b) => a.localeCompare(b, "en"))).toEqual(["wg:a", "wg:b"]);
      await settle();
      expect(streams.map((fake) => fake.removed.length).toSorted((a, b) => a - b)).toEqual([0, 1]);

      // The slot is free again: the other one follows.
      for (const fake of streams) {
        await checkFor(fake, 2);
      }
      expect(standbys()).toEqual(["wg:b", "wg:b"]);
      expect(streams.map((fake) => fake.removed)).toEqual([[standbyEngine.containerId], [standbyEngine.containerId]]);
    });

    test("leaves the other path its standby while the favourite waits for its next try", async () => {
      // Only the standbys on wg:a get data: the favourite's never do.
      const standbyData = new Set<string>();
      const created = Array.from({ length: 12 }, (_, index) => own(index + 1));
      const fake = await awayFrom("wg:b", { standbyData, created, standby: { maxPaths: 1 } }, [direct, vpn, vpnB]);
      const paths: string[] = [];
      for (let tick = 0; tick < 2000; tick += 1) {
        standbyData.clear();
        for (const { ip, path } of fake.instance.assignments()) {
          if (path === "wg:a") {
            standbyData.add(`http://${ip}:6878/play`);
          }
        }
        fake.clock.now += 5000;
        await fake.instance.tick();
        await settle();
        paths.push(
          fake.instance
            .view()
            .standbys.filter(({ engine }) => engine !== null)
            .map(({ path }) => path)
            .join(","),
        );
      }
      // The favourite got three rounds of standbys, and each took the other path's standby once:
      // six engines went. While it waited between the rounds, and since it was given up, the other
      // path has kept its own.
      expect(fake.removed).toHaveLength(6);
      expect(fake.creates()).toBe(8);
      expect(paths.at(-1)).toBe("wg:a");
      expect(fake.instance.view().standbys.find(({ path }) => path === "wg:a")).toMatchObject({ state: "hot" });
      expect(fake.instance.path).toBe("direct");
    });

    test("fails over to the standby on the favourite path before a better one", async () => {
      const sources = new Set([play(main), play(standbyEngine), play(own(3))]);
      const fake = await awayFrom("wg:b", { sources }, [direct, vpn, vpnB]);
      await checkFor(fake, 2);
      expect(fake.instance.view().standbys).toMatchObject([
        { path: "wg:a", state: "hot", engine: { name: standbyEngine.name } },
        { path: "wg:b", state: "hot", engine: { name: own(3).name } },
      ]);
      sources.delete(play(main));
      fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.path).toBe("wg:b");
      expect(fake.instance.view().recoveries).toBe(1);
    });
  });

  describe("of a stream that comes from or goes to a shared engine", () => {
    test("a stream that took over its own engine after a controller restart keeps standbys until it moves to the shared engine", async () => {
      const pool = sharedOnDirect();
      const sources = new Set([play(main), play(standbyEngine), play(onDirect)]);
      const fake = supervisor([direct, vpn], {
        found: [main],
        ownEngine: main.name,
        savedSession: session,
        created: [standbyEngine, own(3)],
        shared: pool.shared,
        sources,
      });
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view()).toMatchObject({
        state: "playing",
        engine: { name: main.name, shared: false },
        standbys: [{ path: "wg:a", state: "hot", engine: { name: standbyEngine.name } }],
      });
      expect(pool.calls).toEqual([]);

      // Nobody reported watching it by then.
      fake.clock.now += IN_FULL_AFTER_RESTART_MS;
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view()).toMatchObject({ engine: { name: onDirect.name, shared: true }, standbys: [] });
      expect(fake.removed).toEqual(expect.arrayContaining([main.containerId, standbyEngine.containerId]));
    });

    test("starts from a standby if someone watches it while its shared engine starts, and leaves that engine at once", async () => {
      const engineReady = latch();
      const sessionOpen = latch();
      const pool = sharedOnDirect(engineReady.promise);
      const sources = new Set([onDirect, standbyEngine, own(3)].map((handle) => play(handle)));
      const runsInFull = { on: false };
      const fake = supervisor([direct, vpn], {
        created: [standbyEngine, own(3)],
        shared: pool.shared,
        sources,
        runsInFull,
        hold: { sessionOn: new Map([[onDirect.baseUrl, sessionOpen.promise]]) },
      });
      const step = fake.instance.tick();
      await settle();
      expect(pool.calls).toEqual(["acquire direct"]);
      // Someone watches it, and its session on the shared engine takes long to open.
      runsInFull.on = true;
      engineReady.open();
      await settle();
      await fake.instance.observe();
      await settle();
      await fake.instance.observe();
      await step;
      expect(fake.instance.view()).toMatchObject({
        path: "wg:a",
        engine: { name: standbyEngine.name, shared: false },
        recoveries: 0,
        standbys: [],
      });
      expect(pool.calls).toEqual(["acquire direct", "release direct"]);
      expect(fake.stopped).toEqual([]);

      // Nobody reads the session that opens there now.
      sessionOpen.open();
      await settle();
      expect(fake.stopped).toEqual([`${onDirect.baseUrl}/cmd`]);

      // The direct path gets a standby of the stream's own, as every other path does.
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({
        state: "playing",
        path: "wg:a",
        standbys: [{ path: "direct", state: "hot", engine: { name: own(3).name } }],
      });
      expect(pool.calls).toEqual(["acquire direct", "release direct"]);
    });

    test("starts on the shared engine once the standbys that raced its start are gone", async () => {
      const pool = sharedOnDirect();
      const sessionOpen = latch();
      const runsInFull = { on: true };
      const fake = supervisor([direct, vpn], {
        created: [main, standbyEngine],
        shared: pool.shared,
        runsInFull,
        failFirstSession: true,
        hold: { sessionOn: new Map([[standbyEngine.baseUrl, sessionOpen.promise]]) },
      });
      await fake.instance.tick();
      await settle();
      expect(fake.instance.view()).toMatchObject({ standbys: [{ path: "wg:a", state: "starting" }] });

      // Nobody watches it any more: it starts again on the shared engine.
      runsInFull.on = false;
      fake.clock.now += 600_000;
      const step = fake.instance.tick();
      await settle();
      expect(pool.calls).toEqual([]);
      sessionOpen.open();
      await step;
      expect(pool.calls).toEqual(["acquire direct"]);
      expect(fake.stopped).toEqual([`${standbyEngine.baseUrl}/cmd`]);
      expect(fake.removed).toEqual([main.containerId, standbyEngine.containerId]);
      expect(fake.instance.view()).toMatchObject({ engine: { name: onDirect.name, shared: true }, standbys: [] });
    });

    test("fails over from the shared engine to a standby of its own", async () => {
      const pool = sharedOnDirect();
      const sources = new Set([play(onDirect), play(standbyEngine)]);
      const runsInFull = { on: false };
      const fake = supervisor([direct, vpn], {
        created: [standbyEngine, own(3)],
        shared: pool.shared,
        sources,
        runsInFull,
        // Other streams start engines of their own first, so it stays on the shared one meanwhile.
        policyMoves: new MoveSlots(0),
      });
      await fake.instance.tick();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({ state: "playing", standbys: [] });
      expect(fake.creates()).toBe(0);

      runsInFull.on = true;
      await fake.instance.tick();
      await settle();
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({
        engine: { name: onDirect.name, shared: true },
        standbys: [{ path: "wg:a", state: "hot", engine: { name: standbyEngine.name } }],
      });

      sources.delete(play(onDirect));
      fake.clock.now += STANDBY_SETTINGS.failoverAfterMs + 1000;
      await fake.instance.tick();
      expect(fake.instance.view()).toMatchObject({
        path: "wg:a",
        engine: { name: standbyEngine.name, shared: false },
        recoveries: 1,
      });
      expect(pool.calls).toEqual(["acquire direct", "release direct"]);
      expect(fake.stopped).toEqual([`${onDirect.baseUrl}/cmd`]);
    });
  });
});
