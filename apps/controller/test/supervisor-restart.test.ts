/** The tests of a stream's supervisor: taking over engines and playback after a controller restart, and shutting down. */

import { describe, expect, test } from "vitest";
import type { EngineHandle } from "../src/engines.ts";
import type { SharedEngines } from "../src/shared-engines.ts";
import { SUPERVISOR_SETTINGS as settings } from "./fixtures.ts";
import { direct, engine, session, pipeline, supervisor, sessionBytes, timedStarts } from "./supervisor-harness.ts";

describe("taking over engines after a controller restart", () => {
  const newer: EngineHandle = { ...engine, containerId: "c2", name: "aceswarm-engine-s1-2", generation: 2 };

  test("takes over the engine the stream played from, not a newer one a failed move left", async () => {
    const fake = supervisor([direct], { found: [newer, engine], ownEngine: engine.name });
    await fake.instance.tick();
    expect(fake.revived).toEqual([engine.containerId]);
    expect(fake.removed).toEqual([newer.containerId]);
    expect(fake.instance.view().engine?.name).toBe(engine.name);
  });

  test("takes over the newest engine when it doesn't know which one the stream played from", async () => {
    const fake = supervisor([direct], { found: [newer, engine] });
    await fake.instance.tick();
    expect(fake.revived).toEqual([newer.containerId]);
    expect(fake.removed).toEqual([engine.containerId]);
    expect(fake.updates).toContainEqual({ ownEngine: newer.name });
  });
});

describe("taking over the playback after a controller restart", () => {
  const restarted = { found: [engine], ownEngine: engine.name, savedSession: session };

  test("takes over the session and the ffmpeg reading it, so the picture never stops", async () => {
    const fake = supervisor([direct], { ...restarted, video: { on: true } });
    await fake.instance.tick();
    expect(fake.sessions()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);
    expect(fake.stopped).toEqual([]);
    expect(fake.saved().session).toEqual(session);

    await fake.instance.tick();
    expect(fake.instance.view()).toMatchObject({ state: "playing", recoveries: 0 });
    expect(fake.sessions()).toBe(0);
    // It did not start: its ffmpeg began before this run.
    expect(await timedStarts(fake)).toEqual({});
  });

  test("counts its session's stream data from the first check, not what the previous run counted", async () => {
    const totals = new Map([[session.statUrl, { downloaded: 900_000_000, uploaded: 0 }]]);
    const fake = supervisor([direct], { ...restarted, video: { on: true }, totals });
    await fake.instance.tick();
    await fake.instance.tick();
    expect(await sessionBytes(fake)).toEqual({ down: 0, up: 0 });
    totals.set(session.statUrl, { downloaded: 901_000_000, uploaded: 0 });
    await fake.instance.tick();
    expect(await sessionBytes(fake)).toEqual({ down: 1_000_000, up: 0 });
  });

  test("on a shared engine too", async () => {
    const shared: EngineHandle = { ...engine, containerId: "shared-1", streamId: "", sharedPath: "direct" };
    const pool = {
      acquire: () => Promise.resolve(shared),
      isCurrent: () => true,
      release: () => Promise.resolve(),
    } as unknown as SharedEngines;
    const fake = supervisor([direct], { savedSession: session, shared: pool });
    await fake.instance.tick();
    expect(fake.sessions()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);
  });

  test("counts health from when that playback started, without a new startup grace", async () => {
    // The ffmpeg it took over never showed video.
    const fake = supervisor([direct], restarted);
    fake.clock.now = Date.parse(pipeline.startedAt) + settings.startupGraceMs + 1000;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("recovering");
  });

  test("starts the stream when the transcoder reads another source, and stops the old session", async () => {
    const old = { ...session, playbackUrl: `${engine.baseUrl}/old`, commandUrl: `${engine.baseUrl}/old-cmd` };
    const fake = supervisor([direct], { ...restarted, savedSession: old });
    await fake.instance.tick();
    expect(fake.stopped).toEqual([old.commandUrl]);
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play`]);
    expect(fake.saved().session?.playbackUrl).toBe(`${engine.baseUrl}/play`);
  });

  test("starts the stream when the previous run stopped in the middle of a move", async () => {
    const old = { ...session, playbackUrl: `${engine.baseUrl}/old`, commandUrl: `${engine.baseUrl}/old-cmd` };
    const fake = supervisor([direct], { ...restarted, savedSession: old, sources: new Set([old.playbackUrl]) });
    // The transcoder plays from the saved session, and still waits for video from another engine,
    // which it would cut over to.
    fake.real.active = old.playbackUrl;
    fake.real.pending = "http://172.31.250.77:6878/play";
    fake.real.since = fake.clock.now;
    await fake.instance.tick();
    expect(fake.stopped).toEqual([old.commandUrl]);
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toEqual([`${engine.baseUrl}/play`]);
    expect(fake.real.pending).toBeUndefined();
  });

  test("tries again once the transcoder answers, rather than starting the stream while it can't be reached", async () => {
    const transcoderDown = { on: true };
    const fake = supervisor([direct], { ...restarted, video: { on: true }, transcoderDown });
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("error");
    expect(fake.sessions()).toBe(0);
    expect(fake.stopped).toEqual([]);
    expect(fake.saved().session).toEqual(session);

    transcoderDown.on = false;
    fake.clock.now += settings.recoveryMaxDelayMs;
    await fake.instance.tick();
    await fake.instance.tick();
    expect(fake.instance.view().state).toBe("playing");
    expect(fake.sessions()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);
    expect(fake.stopped).toEqual([]);
  });

  test("starts the stream when the engine no longer knows the session", async () => {
    const fake = supervisor([direct], { ...restarted, sessionsForgotten: { on: true } });
    await fake.instance.tick();
    expect(fake.stopped).toEqual([]);
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toHaveLength(1);
  });

  test("starts the stream when the engine came back on another address", async () => {
    const moved: EngineHandle = { ...engine, ip: "172.31.250.99", baseUrl: "http://172.31.250.99:6878" };
    const fake = supervisor([direct], { ...restarted, reviveAs: new Map([[engine.containerId, moved]]) });
    await fake.instance.tick();
    expect(fake.sessions()).toBe(1);
    expect(fake.transcoderStarts).toEqual([`${moved.baseUrl}/play`]);
    // Whatever engine has its old address now, it shouldn't pull the stream for nobody.
    expect(fake.stopped).toEqual([session.commandUrl]);
    expect(fake.saved().session?.playbackUrl).toBe(`${moved.baseUrl}/play`);
  });

  test("forgets the session once it stops, and remembers the next one", async () => {
    const fake = supervisor([direct], { ...restarted, video: { on: true } });
    await fake.instance.tick();
    fake.instance.requestRestart();
    await fake.instance.tick();
    expect(fake.updates).toContainEqual({ session: null });
    expect(fake.saved().session).toEqual(session);
    expect(fake.sessions()).toBe(1);
  });
});

test("shutting down waits only a moment for a step in progress", async () => {
  const fake = supervisor([direct], { hangSessions: true });
  fake.instance.start();
  // The first tick starts the engine, then waits forever for its session.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = Date.now();
  await fake.instance.stop(false, 50);
  expect(Date.now() - started).toBeLessThan(1000);
});
