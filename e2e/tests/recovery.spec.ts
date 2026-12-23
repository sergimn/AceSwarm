import { expect, test } from "@playwright/test";
import {
  addStream,
  docker,
  engineContainers,
  enginePlace,
  engineRunsCounted,
  engineRunsEnded,
  metricValue,
  recoveriesSucceeded,
  resetStack,
  slatesCounted,
  streamById,
  waitForPlaying,
  type EngineRunEnded,
} from "./helpers.ts";
import { broadcasts, newestSegment, setBroadcastInput, setDirectPathBlocked, type Broadcast } from "./mesh.ts";

test.describe.configure({ mode: "serial" });

const bc: Broadcast[] = [];

const total = (counts: Record<string, number>): number => Object.values(counts).reduce((sum, count) => sum + count, 0);

test.beforeAll(async ({ request }) => {
  setDirectPathBlocked(false);
  await resetStack(request);
  bc.push(...(await broadcasts(3)));
});

test.afterAll(async () => {
  setDirectPathBlocked(false);
  if (bc[2] !== undefined) {
    await setBroadcastInput(bc[2], true);
  }
});

test("recovers a stream whose swarm stalls", async ({ request }) => {
  // In Hyperactive mode (resetStack) the stream has an engine of its own and would have hot
  // standbys, but with one path there is nowhere for a standby.
  // Without a WireGuard profile the direct path is the only one, so cutting the broadcast runner
  // off at this runner's firewall is a swarm that dries up: no path can help.
  const stream = await addStream(request, bc[0]!.infohash, "Flaky");
  const before = await waitForPlaying(request, stream.id);
  expect(before.standbys).toEqual([]);
  const recovered = total(await recoveriesSucceeded(request, stream.id));
  setDirectPathBlocked(true);
  try {
    await expect
      .poll(async () => (await streamById(request, stream.id))?.recoveries, { timeout: 180_000, intervals: [1000] })
      .toBeGreaterThan(before.recoveries);
    expect((await streamById(request, stream.id))?.state).not.toBe("playing");
  } finally {
    setDirectPathBlocked(false);
  }

  // Recovery keeps trying, so the stream plays again once the swarm is back.
  const playing = await waitForPlaying(request, stream.id, 240_000);
  expect(playing.path).toBe("direct");
  expect(playing.standbys).toEqual([]);
  expect(engineContainers(stream.id)).toHaveLength(1);
  // Now that video is back, the recovery counts as one that worked (the dashboard's "Recoveries per hour").
  expect(total(await recoveriesSucceeded(request, stream.id))).toBeGreaterThan(recovered);
});

test("restarting one engine leaves the other streams alone", async ({ request }) => {
  await resetStack(request);
  // Not the broadcast of the test before: that stream would have the same ID, its engine the same
  // name, and the wait for the engine sampler below could end with a sample of the engine that went.
  const victim = await addStream(request, bc[1]!.infohash, "Victim");
  const bystander = await addStream(request, bc[0]!.infohash, "Bystander");
  /** The engines of the victim that exited so far: the log also has those of the files before, by the same ID. */
  const exitedRuns = (): EngineRunEnded[] => engineRunsEnded(victim.id).filter((run) => run.reason === "exited");
  const exitedBefore = exitedRuns().length;
  await waitForPlaying(request, victim.id);
  const before = await waitForPlaying(request, bystander.id);

  const [engine] = engineContainers(victim.id);
  expect(engine).toBeDefined();
  // Once the controller's engine sampler has seen it: it notices an exit by what changed since.
  await expect.poll(async () => enginePlace(request, engine!), { timeout: 60_000 }).toBe("playing direct");
  docker("restart", "--time", "1", engine!);

  // The bystander keeps receiving new frames while the victim recovers.
  for (let check = 0; check < 10; check += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const current = await streamById(request, bystander.id);
    expect(current?.state).toBe("playing");
    expect(current?.recoveries).toBe(before.recoveries);
  }
  await waitForPlaying(request, victim.id);
  const after = await streamById(request, bystander.id);
  expect(Date.parse(after!.lastFrameAt!)).toBeGreaterThan(Date.parse(before.lastFrameAt!));

  // Nobody told the controller: its sampler saw that the engine's process had exited, and logged the
  // run that ended with it (the dashboards' "Engines restarted or removed") as one it did not end itself.
  await expect.poll(() => exitedRuns().slice(exitedBefore), { timeout: 60_000 }).toHaveLength(1);
  const exited = exitedRuns()[exitedBefore];
  expect(exited).toMatchObject({ msg: "engine exited", engine, role: "playing", path: "direct" });
  expect(exited!.lifetimeSeconds).toBeGreaterThan(5);
  expect(exited!.lifetimeSeconds).toBeLessThan(3600);
  expect((await engineRunsCounted(request, "own", "exited")).count).toBeGreaterThanOrEqual(1);
});

test("waits for a broadcast that stops, never plays its old window, and plays it again once it is back", async ({
  request,
}) => {
  await resetStack(request);
  // The third broadcast, whose input this stops and starts: streams.spec measures how much an
  // engine of the first one uploads, and nothing should have disturbed that one.
  const stream = await addStream(request, bc[2]!.infohash, "Paused");
  /** The transcoder's count goes on from the files before, whose stream of this broadcast had the same ID. */
  const slatesBefore = slatesCounted(stream.id) ?? 0;
  await waitForPlaying(request, stream.id);
  await expect
    .poll(async () => (await streamById(request, stream.id))?.liveEdge?.state, { timeout: 30_000 })
    .toBe("live");
  const playlist = stream.hls.full;
  // What a player outside the page gets: the segments its playlist lists, and that playlist's sequence number.
  const external = async (): Promise<{ segments: string[]; sequence: number }> => {
    const response = await request.get(stream.hls.external);
    expect(response.status(), await response.text()).toBe(200);
    const text = await response.text();
    const segments = text.split("\n").filter((line) => line.endsWith(".ts"));
    return { segments, sequence: Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1]) };
  };
  const newestExternal = async (): Promise<string | undefined> => (await external()).segments.at(-1);
  const STREAM_SEGMENT = /^\.\.\/g\d+\/full\/seg_\d+\.ts$/;
  const SLATE_SEGMENT = /^\.\.\/slate\/seg_\d+\.ts$/;
  // While the stream plays, that is the stream's video.
  await expect.poll(newestExternal, { timeout: 30_000 }).toMatch(STREAM_SEGMENT);
  // How long the broadcast sent nothing new, as the dashboard's "Broadcast quiet for" shows it.
  const quietFor = async (): Promise<number | undefined> => {
    const response = await request.get("/metrics");
    expect(response.ok()).toBe(true);
    return metricValue(await response.text(), "aceswarm_stream_source_quiet_seconds", `stream="${stream.id}"`);
  };
  // While it plays, its live edge keeps moving: less than the stale threshold (30 s here).
  await expect.poll(quietFor, { timeout: 30_000 }).toBeLessThan(30);
  // The recoveries that had worked by the time it waits for the broadcast.
  let recovered: Record<string, number>;
  // What players outside the page got when the page's playlist was gone.
  let listed: Awaited<ReturnType<typeof external>>;

  // The source engine keeps running with the window it has, and so does the stream's engine:
  // data still comes for each new session, but the live edge stops (STALE_SOURCE_SECONDS: 30).
  await setBroadcastInput(bc[2]!, false);
  try {
    await expect
      .poll(async () => (await streamById(request, stream.id))?.state, { timeout: 120_000, intervals: [1000] })
      .toBe("stale-source");
    // It still says when it last had video, and nothing counts as new video from here on. This is
    // read as soon as the stream waits, before anything else: video wrongly counted while the
    // playlist expires (up to 45 s below) would show as a later time.
    const quiet = (await streamById(request, stream.id))?.lastFrameAt;
    expect(quiet).not.toBeNull();
    // Nothing older than the threshold stays published: no playlist, no thumbnail.
    await expect.poll(async () => (await request.get(playlist)).status(), { timeout: 45_000 }).toBe(404);
    // A player outside the page would give up on that, so its playlist goes on: with the slate
    // only, whose segments are MPEG-TS like the stream's own.
    listed = await external();
    expect(listed.segments.length).toBeGreaterThan(0);
    expect(listed.segments.filter((segment) => !SLATE_SEGMENT.test(segment))).toEqual([]);
    expect((await newestSegment(request, stream.hls.external))[0]).toBe(0x47);
    expect(slatesCounted(stream.id)).toBeGreaterThan(slatesBefore);
    // Its tries show as waiting for the broadcast too (each one is a new engine).
    const waiting = await streamById(request, stream.id);
    expect(waiting?.state).toBe("stale-source");
    expect(waiting?.message).toContain("broadcast");
    expect(waiting?.lastFrameAt).toBe(quiet);
    // The broadcast has been quiet for the stale threshold at least (30 s here).
    const quietAtFirst = await quietFor();
    expect(quietAtFirst).toBeGreaterThanOrEqual(30);
    let quietSoFar = quietAtFirst!;
    recovered = await recoveriesSucceeded(request, stream.id);

    // While it waits, new sessions bring the old window: none of it is published, and it doesn't
    // restart on every stall (a new session every 10 s here, STALE_SOURCE_RETRY_SECONDS).
    for (let check = 0; check < 30; check += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const current = await streamById(request, stream.id);
      expect(current?.state).toBe("stale-source");
      // The time of its last video stays where it was: the old window is no new video.
      expect(current?.lastFrameAt).toBe(quiet);
      expect((await request.get(playlist)).status()).toBe(404);
      expect((await request.get(stream.hls.thumbnail)).status()).toBe(404);
      // The playlist for players outside the page answers through every try, with the slate
      // only (the old window is not published there either), and keeps moving on.
      const now = await external();
      expect(now.segments.filter((segment) => !SLATE_SEGMENT.test(segment))).toEqual([]);
      expect(now.sequence).toBeGreaterThanOrEqual(listed.sequence);
      if (check === 29) {
        // One more segment of the slate every two seconds: over these 30 seconds, ten or more
        // left the six that the playlist lists.
        expect(now.sequence - listed.sequence).toBeGreaterThanOrEqual(8);
      }
      // How long the broadcast is quiet keeps counting: a try's new session, whose own live edge
      // is first seen when it opens, doesn't start it over, and it has a value all the time.
      const quietNow = await quietFor();
      expect(quietNow).toBeGreaterThanOrEqual(quietSoFar);
      quietSoFar = quietNow!;
    }
    const tries = (await streamById(request, stream.id))!.recoveries - waiting!.recoveries;
    expect(tries).toBeGreaterThanOrEqual(1);
    expect(tries).toBeLessThanOrEqual(4);
    // It grew through those tries by about the time they took.
    expect(quietSoFar).toBeGreaterThanOrEqual(quietAtFirst! + 25);
    // Tries that bring no video are attempts: none of them counts as a recovery that worked.
    expect(await recoveriesSucceeded(request, stream.id)).toEqual(recovered);
  } finally {
    await setBroadcastInput(bc[2]!, true);
  }

  // The next new session gets new data: it plays again, from video that is new.
  const back = await waitForPlaying(request, stream.id, 120_000);
  const resumedAt = Date.now();
  // One recovery worked, however many tries it took: the new engine that found the broadcast again.
  expect(await recoveriesSucceeded(request, stream.id)).toEqual({
    ...recovered,
    "restart-engine": (recovered["restart-engine"] ?? 0) + 1,
  });
  expect(back.liveEdge?.state).toBe("live");
  expect(Date.parse(back.liveEdge!.advancedAt!)).toBeGreaterThan(resumedAt - 15_000);
  expect((await newestSegment(request, playlist))[0]).toBe(0x47);
  // Players outside the page get the stream's video again, in the playlist they kept asking for.
  await expect.poll(newestExternal, { timeout: 30_000 }).toMatch(STREAM_SEGMENT);
  expect((await external()).sequence).toBeGreaterThan(listed.sequence);
  expect(engineContainers(stream.id)).toHaveLength(1);
});
