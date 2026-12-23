/** The tests of a stream's supervisor: starting a stream, and what its supervisor tells and learns while it plays. */

import { setImmediate } from "node:timers/promises";
import type { PathStatus } from "@aceswarm/shared/api-types";
import { describe, expect, test, vi } from "vitest";
import type { EngineDiskCache } from "../src/acestream.ts";
import type { EngineHandle } from "../src/engines.ts";
import { defaultStreamName } from "../src/stream-store.ts";
import { SUPERVISOR_SETTINGS as settings } from "./fixtures.ts";
import { direct, engine, stream, supervisor, sessionBytes, timedStarts, sharedOnDirect } from "./supervisor-harness.ts";

test("times the stream's start, from its first check to its first video", async () => {
  const fake = supervisor([direct], { sources: new Set([`${engine.baseUrl}/play`]) });
  await fake.instance.tick();
  fake.clock.now += 7000;
  await fake.instance.tick();
  expect(fake.instance.view().state).toBe("playing");
  expect(await timedStarts(fake)).toEqual({ own: [1, 7] });
  // Only its first video: what follows is recovery.
  fake.clock.now += 60_000;
  await fake.instance.tick();
  expect(await timedStarts(fake)).toEqual({ own: [1, 7] });
});

test("gives an engine a path at start when the gateway's paths are known", async () => {
  const { instance, assigned } = supervisor([direct]);
  await instance.tick();
  expect(assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
  expect(instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);
  expect(instance.settled).toBe(true);

  // Later ticks don't assign it again; the orchestrator re-sends it with the full list.
  await instance.tick();
  expect(assigned).toHaveLength(1);
});

test("gives a starting engine its path before its API answers", async () => {
  // The gateway blocks an engine without a path, and a real engine's API only answers once its
  // first DNS lookups are done: assigning the path after that made every start wait them out.
  const { instance, assignedWhenReady } = supervisor([direct]);
  await instance.tick();
  expect(assignedWhenReady).toEqual([[{ ip: engine.ip, path: "direct" }]]);
});

test("keeps the transport file of what it plays, from the engine it plays from", async () => {
  const fake = supervisor([direct], { video: { on: true }, givesFile: true });
  await fake.instance.tick();
  await fake.instance.tick();
  // The file is asked for in the background.
  await setImmediate();
  expect(fake.transportFileAsks).toEqual([{ baseUrl: engine.baseUrl, infohash: stream.infohash }]);
  expect(fake.saved().transportFile).toMatchObject({ data: "QWNlU3RyZWFtVHJhbnNwb3J0AAI=" });

  // The stream has it now: it shows, and the next polls ask for nothing.
  expect(fake.instance.view().transportFileKeptAt).toBe(fake.saved().transportFile?.keptAt);
  await fake.instance.tick();
  await setImmediate();
  expect(fake.transportFileAsks).toHaveLength(1);
});

test("counts the stream data of the session it opened from the session's start", async () => {
  const totals = new Map<string, { downloaded: number; uploaded: number }>();
  const fake = supervisor([direct], { video: { on: true }, totals });
  await fake.instance.tick();
  expect(await sessionBytes(fake)).toEqual({ down: 0, up: 0 });
  // The first check after the start sees what the session got since it opened.
  totals.set(`${engine.baseUrl}/stat`, { downloaded: 12_000_000, uploaded: 0 });
  await fake.instance.tick();
  expect(await sessionBytes(fake)).toEqual({ down: 12_000_000, up: 0 });
  totals.set(`${engine.baseUrl}/stat`, { downloaded: 13_000_000, uploaded: 65_536 });
  await fake.instance.tick();
  expect(await sessionBytes(fake)).toEqual({ down: 13_000_000, up: 65_536 });
  expect(fake.instance.view().engineStatus).toBe("dl");
});

test("keeps what the engine it plays from says of its cache, for the metrics", async () => {
  const diskCache = { activeBytes: 40_000_000, inactiveBytes: 0, limitBytes: 67_108_864, freeBytes: 9_000_000_000 };
  const diskCaches = new Map<string, EngineDiskCache>();
  const fake = supervisor([direct], { video: { on: true }, diskCaches });
  await fake.instance.tick();
  expect(fake.metrics.engineDiskCaches.of(engine.name)).toBeUndefined();
  diskCaches.set(`${engine.baseUrl}/stat`, diskCache);
  await fake.instance.tick();
  expect(fake.metrics.engineDiskCaches.of(engine.name)).toEqual(diskCache);
});

test("names a stream added without a name after its broadcast, from the engine it plays from", async () => {
  const fake = supervisor([direct], { video: { on: true }, name: defaultStreamName(stream.infohash) });
  await fake.instance.tick();
  await fake.instance.tick();
  // The title is asked for in the background.
  await setImmediate();
  expect(fake.contentNameAsks).toEqual([{ baseUrl: engine.baseUrl, infohash: stream.infohash }]);
  expect(fake.saved().name).toBe("Channel One HD");
  // The API, the UI, the IPTV playlist and the metrics show the name the stream has now.
  expect(fake.instance.view().name).toBe("Channel One HD");
  await fake.instance.tick();
  await setImmediate();
  expect(fake.contentNameAsks).toHaveLength(1);
});

test("takes the title an earlier run of the stream gave it, without asking for it", async () => {
  const fake = supervisor([direct], {
    video: { on: true },
    name: defaultStreamName(stream.infohash),
  });
  // The run before the stream was disabled and enabled again named it after this run began.
  await fake.store.update(stream.id, { name: "Channel One HD" });
  await fake.instance.tick();
  await fake.instance.tick();
  await setImmediate();
  expect(fake.instance.view().name).toBe("Channel One HD");
  expect(fake.contentNameAsks).toEqual([]);
});

test("never asks for the title of a stream that has a name", async () => {
  const fake = supervisor([direct], { video: { on: true } });
  await fake.instance.tick();
  await fake.instance.tick();
  await setImmediate();
  expect(fake.contentNameAsks).toEqual([]);
  expect(fake.instance.view().name).toBe("Test");
});

test("assigns a path once the gateway's paths are known, when the stream started without them", async () => {
  const paths: PathStatus[] = [];
  const { instance, assigned } = supervisor(paths);
  await instance.tick();
  expect(assigned).toEqual([]);
  expect(instance.assignments()).toEqual([]);

  // The gateway is back: without a path, it would keep blocking the engine.
  paths.push(direct);
  await instance.tick();
  expect(assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
  expect(instance.path).toBe("direct");
});

test("waits without restarting anything while no path is up, then gives the engine time to start", async () => {
  const paths: PathStatus[] = [];
  const { instance, assigned, restarted, clock } = supervisor(paths);
  // The gateway's paths are unknown while the stream starts, so its engine has no path yet.
  await instance.tick();
  paths.push({ ...direct, up: false });
  clock.now += settings.startupGraceMs + 1000;
  await instance.tick();
  await instance.tick();
  expect(assigned).toEqual([]);
  expect(restarted).toEqual([]);
  expect(instance.view()).toMatchObject({ state: "stalled", message: "no network path is up; waiting for one" });

  // A path comes up: the engine was cut off until now, so it gets the startup grace again instead
  // of being restarted straight away for having shown no video.
  paths[0] = direct;
  await instance.tick();
  expect(assigned).toEqual([{ ip: engine.ip, path: "direct" }]);
  expect(instance.view()).toMatchObject({ state: "starting", recoveries: 0 });
});

test("stops sending the address of an engine that was replaced", async () => {
  const replacement: EngineHandle = { ...engine, containerId: "c2", generation: 2, ip: "172.31.250.11" };
  const { instance, assigned, unassigned, clock } = supervisor([direct], {
    created: [engine, replacement],
    failFirstSession: true,
  });
  await instance.tick();
  expect(instance.assignments()).toEqual([{ ip: engine.ip, path: "direct" }]);

  // The engine died before playing; the next start gets a new engine on a new address.
  clock.now += 60_000;
  await instance.tick();

  expect(assigned.at(-1)).toEqual({ ip: replacement.ip, path: "direct" });
  expect(unassigned).toEqual([engine.ip]);
  expect(instance.assignments()).toEqual([{ ip: replacement.ip, path: "direct" }]);
});

describe("starting behind the stream's previous run", () => {
  test("does nothing until that run is gone, and says what it waits for", async () => {
    const fake = supervisor([direct], { video: { on: true } });
    const previous = Promise.withResolvers<undefined>();
    fake.instance.start(previous.promise);
    expect(fake.instance.view()).toMatchObject({ state: "starting", message: "waiting for the previous run to stop" });
    // It has no engine to assign yet, so the others needn't wait for it.
    expect(fake.instance.settled).toBe(true);
    expect(fake.instance.triedEngine).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.creates()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);

    previous.resolve(undefined);
    await vi.waitFor(() => {
      expect(fake.transcoderStarts).toHaveLength(1);
    });
    expect(fake.creates()).toBe(1);
    await fake.instance.stop(true);
  });

  test("starts when that run's teardown failed", async () => {
    const fake = supervisor([direct], { video: { on: true } });
    fake.instance.start(Promise.reject(new Error("docker said no")));
    await vi.waitFor(() => {
      expect(fake.transcoderStarts).toHaveLength(1);
    });
    await fake.instance.stop(true);
    // Its engines go because the stream stopped.
    expect(fake.ended).toEqual(["all stopped"]);
  });

  test("stopped meanwhile, it starts nothing and is torn down once that run is gone", async () => {
    const fake = supervisor([direct]);
    const previous = Promise.withResolvers<undefined>();
    fake.instance.start(previous.promise);
    let stopped = false;
    const stopping = fake.instance.stop(true).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stopped).toBe(false);

    previous.resolve(undefined);
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.creates()).toBe(0);
    expect(fake.transcoderStarts).toEqual([]);
    expect(fake.instance.view().state).toBe("stopped");
  });
});

describe("telling the transcoder whether the stream runs in full", () => {
  test("starts the pipeline with it, and tells the transcoder whenever it changes", async () => {
    const runsInFull = { on: false };
    const fake = supervisor([direct], { runsInFull, shared: sharedOnDirect().shared });
    await fake.instance.tick();
    expect(fake.toldInFull).toEqual([false]);
    // The transcoder says what it was told: nothing more to tell.
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([false]);

    // Someone watches it, or Hyperactive is on.
    runsInFull.on = true;
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([false, true]);
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([false, true]);

    runsInFull.on = false;
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([false, true, false]);
  });

  test("keeps it re-encoding while the page's player plays the stream with the page hidden, without standbys", async () => {
    const runsInFull = { on: true };
    const pagePlays = { on: true };
    const fake = supervisor([direct], { runsInFull, pagePlays });
    await fake.instance.tick();
    expect(fake.toldInFull).toEqual([true]);
    // The page is hidden: it reports nobody watching, and its player plays on.
    runsInFull.on = false;
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([true]);
    // The player closed: it asks for the playlist no more.
    pagePlays.on = false;
    await fake.instance.observe();
    expect(fake.toldInFull).toEqual([true, false]);
  });
});
