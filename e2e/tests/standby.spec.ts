import { expect, test, type APIRequestContext } from "@playwright/test";
import type { StreamState, StreamView } from "../../packages/shared/src/api-types.ts";
import {
  addStream,
  docker,
  engineContainers,
  enginePlace,
  gatewayAssignments,
  handoversCompleted,
  openApp,
  pipelineStarts,
  pipelineStatus,
  readFromTranscoder,
  recoveriesSucceeded,
  reportedEngines,
  resetStack,
  sharedEngineContainers,
  snapshot,
  standbyTakeovers,
  standbyTakeoversCounted,
  streamById,
  waitForPlaying,
  waitForSteadyPlaying,
  type StandbyTakeover,
} from "./helpers.ts";
import { broadcasts, remoteWireguardProfile, setBroadcastInput, type Broadcast } from "./mesh.ts";

/**
 * Hot standby: a stream on the direct path keeps a standby on the VPN that already pulls the
 * broadcast, so when the engine it plays from fails it moves to the standby within seconds,
 * without starting an engine or going through the recovery ladder. A stream that plays also moves
 * to the standby on the favourite path, once that one is stable. See e2e/README.md.
 *
 * The engine fails by being paused: it stops answering, as one that hangs. Cutting the direct path
 * off would not stall the stream here: its engine keeps getting the broadcast from the standby,
 * over the engines' network.
 *
 * Each move to a standby is a change of reader on the standby's session: the transcoder read it
 * and threw the data away, and now reads it for the stream. Every session is opened for several
 * readers, so the standby's reader reads on until the stream's reader has the stream: the spec
 * checks that each change went so, without a time when no reader got anything and without a run
 * of ffmpeg lost, notes what else it cost (how much of the broadcast came twice, how long the new
 * run took), and checks that an engine serves a second reader of a session that has one. The
 * arm64 leg of the E2E workflow runs the cases tagged `@arm64`, so all of it holds for the arm64
 * engine too.
 */
test.describe.configure({ mode: "serial" });

const PROFILE = "ci-standby";
const VPN_PATH = `wg:${PROFILE}`;
/** A failover takes seconds; the ladder would take minutes to move the stream. */
const FAILOVER_TIMEOUT_MS = 120_000;
/** Filled in by the first test; the tests share one stream. */
const run = { streamId: "", paused: [] as string[], broadcast: undefined as Broadcast | undefined };

async function patchSettings(request: APIRequestContext, data: Record<string, boolean>): Promise<void> {
  const response = await request.patch("/api/settings", { data });
  expect(response.ok(), await response.text()).toBe(true);
}

async function stream(request: APIRequestContext): Promise<StreamView> {
  const view = await streamById(request, run.streamId);
  if (view === undefined) {
    throw new Error(`stream ${run.streamId} disappeared`);
  }
  return view;
}

/** The stream's standbys, as "<path> <state>". */
async function standbys(request: APIRequestContext): Promise<string[]> {
  return (await stream(request)).standbys.map(({ path, state }) => `${path} ${state}`);
}

/** Pauses an engine container, so it stops answering like an engine that hangs. */
function pauseEngine(name: string): void {
  docker("pause", name);
  run.paused.push(name);
}

function unpauseEngines(): void {
  for (const name of run.paused.splice(0)) {
    try {
      docker("unpause", name);
    } catch {
      // The controller removed it meanwhile.
    }
  }
}

/** Notes when each segment of the playlist was first listed. */
async function noteSegments(
  request: APIRequestContext,
  playlist: string,
  firstSeen: Map<string, number>,
): Promise<void> {
  const response = await request.get(playlist);
  if (!response.ok()) {
    return;
  }
  const text = await response.text();
  for (const line of text.split("\n")) {
    if (line.length > 0 && !line.startsWith("#") && !firstSeen.has(line)) {
      firstSeen.set(line, Date.now());
    }
  }
}

/** How many takeovers of a standby's session and handovers the transcoder told of for the stream so far. */
function movesTold(): { takeovers: number; handovers: number } {
  return { takeovers: standbyTakeovers(run.streamId).length, handovers: handoversCompleted(run.streamId).length };
}

/**
 * How long the stream's next handover took, after the `seen` the transcoder told of before: it
 * completes with the new source's first segment, seconds after the takeover. Undefined when the
 * transcoder tells of none in time, so that the note never has an older move's.
 */
async function nextHandover(seen: number): Promise<number | undefined> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const took = handoversCompleted(run.streamId)[seen];
    if (took !== undefined || Date.now() > deadline) {
      return took;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/**
 * Waits for the transcoder to tell of the stream's next takeover of a standby's session, after the
 * ones it told of before (`seen`, from `movesTold` before the move), and notes what it cost in the
 * report and the job's log.
 */
async function noteTakeover(what: string, seen: ReturnType<typeof movesTold>): Promise<StandbyTakeover> {
  await expect
    .poll(() => standbyTakeovers(run.streamId).length, { timeout: 60_000, intervals: [2000] })
    .toBeGreaterThan(seen.takeovers);
  const takeover = standbyTakeovers(run.streamId)[seen.takeovers]!;
  const handover = await nextHandover(seen.handovers);
  const said = [
    `the readers changed by ${takeover.how}`,
    `no reader got anything for ${String(takeover.gapMs)} ms`,
    `${String(takeover.streamJumpMs)} ms of the broadcast reached no reader (below zero: came twice)`,
    `the engine answered the new reader with text ${String(takeover.textAnswers)} times`,
    `${String(takeover.failedOpens)} of its opens ended without a byte`,
    `the new source took ${String(handover)} ms from the start of its first run to its first segment`,
  ];
  const description = `${what} (${process.arch}): ${said.join(", ")}`;
  test.info().annotations.push({ type: "standby takeover", description });
  process.stdout.write(`[standby takeover] ${description}\n`);
  // The session was opened for several readers: the standby's reader read on until the stream's
  // had the stream, so the engine turned no reader away, and no run of ffmpeg was lost to that.
  expect(takeover).toMatchObject({ how: "overlap", gapMs: 0, textAnswers: 0, failedOpens: 0 });
  // The metrics count it on top of the ones before: a stream's series don't start over when its
  // standbys come back, which they did since the last takeover.
  const measured = standbyTakeovers(run.streamId).filter(({ gapMs }) => gapMs !== null).length;
  await expect.poll(() => standbyTakeoversCounted(run.streamId)).toBe(measured);
  return takeover;
}

/** Polls until the stream plays on `path`, and returns every state it showed meanwhile. */
async function statesUntilOn(request: APIRequestContext, path: string): Promise<Set<StreamState>> {
  const states = new Set<StreamState>();
  const deadline = Date.now() + FAILOVER_TIMEOUT_MS;
  for (;;) {
    const view = await stream(request);
    states.add(view.state);
    if (view.path === path && view.state === "playing") {
      return states;
    }
    expect(Date.now(), `stream never played on ${path}; states: ${[...states].join(", ")}`).toBeLessThan(deadline);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

test.beforeAll(async ({ request }) => {
  await resetStack(request);
  await patchSettings(request, { hotStandby: true });
});

test.afterAll(async ({ request }) => {
  unpauseEngines();
  if (run.broadcast !== undefined) {
    await setBroadcastInput(run.broadcast, true);
  }
  await request.patch("/api/settings", { data: { hotStandby: false, sharedEngines: false, favouritePath: null } });
});

test("keeps a hot standby on the VPN once the stream plays", { tag: "@arm64" }, async ({ request }) => {
  // The last one (the third, or the arm64 runner's second): the last case stops and starts its
  // input, which keeps that away from the first one, whose engine's uploads the next spec measures.
  const broadcast = (await broadcasts(1)).at(-1);
  run.broadcast = broadcast;
  run.streamId = (await addStream(request, broadcast!.infohash, "Standby")).id;
  const playing = await waitForPlaying(request, run.streamId);
  expect(playing.path).toBe("direct");
  // With one path, there is nowhere for a standby.
  expect(playing.standbys).toEqual([]);

  const response = await request.post("/api/wireguard", {
    data: { name: PROFILE, config: await remoteWireguardProfile() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await expect
    .poll(async () => (await standbys(request)).join(", "), { timeout: 240_000, intervals: [2000] })
    .toBe(`${VPN_PATH} hot`);
  // An engine of its own on the VPN, routed through the tunnel.
  expect(engineContainers(run.streamId)).toHaveLength(2);
  // The dashboard's "Engines running" counts the standby's engine too.
  await expect.poll(() => reportedEngines(request)).toEqual({ own: 2, shared: 0 });
  expect(gatewayAssignments().map(({ path }) => path)).toContain(VPN_PATH);
  expect((await stream(request)).path).toBe("direct");
});

const failsOver = "fails over to the standby within seconds when the engine it plays from stops answering";
test(failsOver, { tag: "@arm64" }, async ({ request }) => {
  const before = await waitForSteadyPlaying(request, run.streamId);
  const standbyEngine = before.standbys[0]?.engine?.name;
  expect(standbyEngine).toBeTruthy();
  expect(before.engine?.name).toBeTruthy();
  // The engine gauges tell the two containers apart by what they are for (sampled every 15 s).
  const place = { timeout: 60_000 };
  await expect.poll(async () => enginePlace(request, before.engine!.name), place).toBe("playing direct");
  await expect.poll(async () => enginePlace(request, standbyEngine!), place).toBe(`standby ${VPN_PATH}`);
  const engines = engineContainers(run.streamId).toSorted((a, b) => a.localeCompare(b, "en"));
  const recovered = await recoveriesSucceeded(request, run.streamId);
  const told = movesTold();

  pauseEngine(before.engine!.name);
  const pausedAt = Date.now();
  let states: Set<StreamState>;
  try {
    states = await statesUntilOn(request, VPN_PATH);
  } finally {
    unpauseEngines();
  }
  const tookSeconds = Math.round((Date.now() - pausedAt) / 1000);
  const description = `on the standby ${String(tookSeconds)}s after its engine stopped answering`;
  test.info().annotations.push({ type: "failover", description });

  // A failover, not the ladder: it never restarted anything, and took seconds, where the ladder
  // takes minutes to move a stream.
  expect(states.has("recovering")).toBe(false);
  expect(tookSeconds).toBeLessThan(60);
  await noteTakeover("failover to a standby's own engine", told);
  const after = await stream(request);
  expect(after.engine?.name).toBe(standbyEngine);
  // The same container has the other role now: its gauges follow the failover.
  await expect.poll(async () => enginePlace(request, standbyEngine!), place).toBe(`playing ${VPN_PATH}`);
  expect(after.recoveries).toBe(before.recoveries + 1);
  // The failover brought the video back, so it counts as a recovery that worked once the stream plays.
  await expect
    .poll(async () => recoveriesSucceeded(request, run.streamId))
    .toEqual({ ...recovered, failover: (recovered["failover"] ?? 0) + 1 });
  // No engine started: the one it left becomes the standby on the direct path.
  expect(engineContainers(run.streamId).toSorted((a, b) => a.localeCompare(b, "en"))).toEqual(engines);
  await expect.poll(async () => (await stream(request)).standbys.map(({ path }) => path)).toEqual(["direct"]);
});

const staysPut = "the engine it left gets hot again as the direct path's standby, and the stream stays put";
test(staysPut, { tag: "@arm64" }, async ({ request }) => {
  await expect
    .poll(async () => (await standbys(request)).join(", "), { timeout: 240_000, intervals: [2000] })
    .toBe("direct hot");
  // The container the stream played from is the standby in the gauges too.
  const standbyEngine = (await stream(request)).standbys[0]?.engine?.name;
  expect(standbyEngine).toBeTruthy();
  await expect.poll(async () => enginePlace(request, standbyEngine!), { timeout: 60_000 }).toBe("standby direct");
  // Sticky: a healthy stream never moves to a standby that is just as good.
  const before = await waitForSteadyPlaying(request, run.streamId);
  for (let check = 0; check < 5; check += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(await stream(request)).toMatchObject({ path: VPN_PATH, state: "playing", recoveries: before.recoveries });
  }
});

test("a second reader of the session the stream plays from", { tag: "@arm64" }, async ({ request }) => {
  const before = await waitForSteadyPlaying(request, run.streamId);
  const source = pipelineStatus(run.streamId)?.source;
  expect(source).toBeTruthy();
  const starts = pipelineStarts(run.streamId);

  // What the engine answers one more reader of the session ffmpeg reads. By default it serves one
  // reader of a broadcast at a time and turns the next away, with "failed to seek" inside an answer
  // that is not well-formed HTTP. AceSwarm opens every session for several readers.
  const second = readFromTranscoder(source!, 8000);
  const said = [
    `answered ${second.answers.map((answer) => JSON.stringify(answer)).join(", then ")}`,
    `${String(second.bytes)} bytes`,
    second.ended ? "ended by the engine" : "still open after 8 s",
    `error ${String(second.error)}`,
    `begins with ${JSON.stringify(second.head.slice(0, 300))}`,
  ];
  const description = `a second reader of a session with a reader (${process.arch}): ${said.join(", ")}`;
  test.info().annotations.push({ type: "second reader", description });
  process.stdout.write(`[second reader] ${description}\n`);
  // It gets the stream too: more than a head and a few packets of it, and the engine doesn't end it.
  expect(second.head).not.toContain("failed to seek");
  expect(second.error).toBeNull();
  expect(second.ended).toBe(false);
  expect(second.bytes).toBeGreaterThan(100_000);

  // The reader it has is not disturbed: the stream plays on from the same ffmpeg run.
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const after = await waitForSteadyPlaying(request, run.streamId);
  expect(after.recoveries).toBe(before.recoveries);
  expect(after.engine?.name).toBe(before.engine?.name);
  expect(pipelineStarts(run.streamId)).toEqual(starts);
  expect(pipelineStatus(run.streamId)?.source).toBe(source);
});

const movesToFavourite =
  "moves to the favourite path once its standby there is stable, without a recovery or a new engine";
test(movesToFavourite, { tag: "@arm64" }, async ({ page, request }) => {
  // Two moves, each after a standby got hot and stayed so for 20 s, then a third standby to get hot.
  test.setTimeout(900_000);
  const before = await waitForSteadyPlaying(request, run.streamId);
  expect(before.path).toBe(VPN_PATH);
  const standbyEngine = before.standbys[0]?.engine?.name;
  expect(standbyEngine).toBeTruthy();
  const engines = engineContainers(run.streamId).toSorted((a, b) => a.localeCompare(b, "en"));
  const recovered = await recoveriesSucceeded(request, run.streamId);
  const told = movesTold();

  await openApp(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const favourite = page.getByRole("dialog", { name: "Settings" }).getByRole("group", { name: "Favourite path" });
  const none = favourite.getByRole("button", { name: "None", exact: true });
  const direct = favourite.getByRole("button", { name: "Direct", exact: true });
  const vpn = favourite.getByRole("button", { name: PROFILE, exact: true });
  await expect(none).toHaveAttribute("aria-pressed", "true");
  // Both paths are up, so neither is greyed out.
  await expect(direct).not.toHaveClass(/unavailable/);
  await expect(vpn).not.toHaveClass(/unavailable/);

  // The standby on the direct path has been hot since the test before: the stream moves to it.
  await direct.click();
  await expect(direct).toHaveAttribute("aria-pressed", "true");
  await expect(none).toHaveAttribute("aria-pressed", "false");
  expect((await snapshot(request)).favouritePath).toEqual({ path: "direct", stableSeconds: 20 });
  const states = await statesUntilOn(request, "direct");
  // It played all along, so it is no recovery, and it never showed anything but playing.
  expect([...states]).toEqual(["playing"]);
  const onDirect = await stream(request);
  expect(onDirect.engine?.name).toBe(standbyEngine);
  await noteTakeover("move of a stream that plays to its standby on the favourite path", told);
  expect(onDirect.recoveries).toBe(before.recoveries);
  expect(await recoveriesSucceeded(request, run.streamId)).toEqual(recovered);
  // No engine started or went: the one it left becomes the standby on the VPN.
  expect(engineContainers(run.streamId).toSorted((a, b) => a.localeCompare(b, "en"))).toEqual(engines);
  await expect.poll(async () => (await stream(request)).standbys.map(({ path }) => path)).toEqual([VPN_PATH]);

  // Back to the VPN, where the tests after this one expect it: the engine it left has to get hot
  // as a standby first, and stay so for 20 s.
  const toldOnDirect = movesTold();
  await vpn.click();
  await expect(vpn).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(
      async () => {
        const view = await stream(request);
        return `${view.path ?? "none"} ${view.state}`;
      },
      { timeout: 300_000, intervals: [2000] },
    )
    .toBe(`${VPN_PATH} playing`);
  await noteTakeover("move back to its standby on the VPN", toldOnDirect);
  expect((await stream(request)).recoveries).toBe(before.recoveries);
  expect(engineContainers(run.streamId).toSorted((a, b) => a.localeCompare(b, "en"))).toEqual(engines);

  // With no favourite again, it stays there, also once the direct path's standby is stable.
  await none.click();
  await expect(none).toHaveAttribute("aria-pressed", "true");
  expect((await snapshot(request)).favouritePath.path).toBeNull();
  await expect
    .poll(async () => (await standbys(request)).join(", "), { timeout: 240_000, intervals: [2000] })
    .toBe("direct hot");
  for (let check = 0; check < 10; check += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(await stream(request)).toMatchObject({ path: VPN_PATH, recoveries: before.recoveries });
  }
});

test("with engines shared per path, the standby is a session on the other path's engine", async ({ request }) => {
  await patchSettings(request, { sharedEngines: true });
  await expect
    .poll(
      async () => {
        const view = await stream(request);
        const standby = view.standbys.map(
          ({ path, state, engine }) => `${path} ${state} shared=${String(engine?.shared)}`,
        );
        return `${view.path ?? "none"} shared=${String(view.engine?.shared)}; ${standby.join(", ")}`;
      },
      { timeout: 300_000, intervals: [2000] },
    )
    .toBe(`${VPN_PATH} shared=true; direct hot shared=true`);
  // The engines of its own are gone: one shared engine per path plays the stream and its standby.
  await expect.poll(() => engineContainers(run.streamId), { timeout: 60_000 }).toEqual([]);
  expect(sharedEngineContainers()).toHaveLength(2);
  expect((await snapshot(request)).hotStandby.enabled).toBe(true);
});

test("fails over to the direct path's shared engine when the VPN's engine stops answering", async ({ request }) => {
  const before = await waitForSteadyPlaying(request, run.streamId);
  expect(before.engine?.shared).toBe(true);
  const told = movesTold();
  pauseEngine(before.engine!.name);
  let states: Set<StreamState>;
  try {
    states = await statesUntilOn(request, "direct");
  } finally {
    unpauseEngines();
  }
  expect(states.has("recovering")).toBe(false);
  await noteTakeover("failover to a standby session on a shared engine", told);
  const after = await stream(request);
  expect(after.engine?.shared).toBe(true);
  expect(after.recoveries).toBe(before.recoveries + 1);
});

test("turning hot standby off removes the standbys", async ({ page, request }) => {
  await openApp(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const toggle = page
    .getByRole("dialog", { name: "Settings" })
    .getByRole("switch", { name: "Hot standby on other paths" });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  expect((await snapshot(request)).hotStandby.enabled).toBe(false);
  await expect.poll(async () => standbys(request), { timeout: 60_000 }).toEqual([]);
  // The stream plays on.
  expect((await stream(request)).state).toBe("playing");
});

test("a broadcast that stops: neither engine feeds the other's old window into the stream", async ({ request }) => {
  // Two engines of its own pull the broadcast: the one it plays from and the standby on the other
  // path. Once the broadcast stops, each still has the old window, and they are each other's
  // peers: a new session or a new engine of either one gets that window from the other.
  await patchSettings(request, { hotStandby: true, sharedEngines: false });
  await expect
    .poll(
      async () => {
        const view = await stream(request);
        const standby = view.standbys.map(({ state, engine }) => `${state} shared=${String(engine?.shared)}`);
        return `${view.state} shared=${String(view.engine?.shared)}; ${standby.join(", ")}`;
      },
      { timeout: 300_000, intervals: [2000] },
    )
    .toBe("playing shared=false; hot shared=false");
  expect(engineContainers(run.streamId)).toHaveLength(2);
  const playlist = (await stream(request)).hls.full;
  const firstSeen = new Map<string, number>();
  await noteSegments(request, playlist, firstSeen);

  await setBroadcastInput(run.broadcast!, false);
  const stoppedAt = Date.now();
  /** STALE_SOURCE_SECONDS in e2e/compose.e2e.yaml: after this, all it has is old. */
  const staleAfterMs = 30_000;
  const playingAt: number[] = [];
  try {
    // It waits for the broadcast, and its standby goes: it would only load the same window.
    const deadline = stoppedAt + 150_000;
    for (;;) {
      const view = await stream(request);
      if (view.state === "playing") {
        playingAt.push(Date.now());
      }
      await noteSegments(request, playlist, firstSeen);
      if (view.state === "stale-source" && view.standbys.length === 0 && engineContainers(run.streamId).length === 1) {
        break;
      }
      expect(Date.now(), `still ${view.state} with ${String(view.standbys.length)} standbys`).toBeLessThan(deadline);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    // What it published before leaves the playlist once it is older than the threshold.
    await expect.poll(async () => (await request.get(playlist)).status(), { timeout: 45_000 }).toBe(404);
    // While it waits, its new sessions and engines get the old window: none of it is published.
    for (let check = 0; check < 30; check += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const view = await stream(request);
      expect(view.state).toBe("stale-source");
      expect(view.standbys).toEqual([]);
      await noteSegments(request, playlist, firstSeen);
      expect((await request.get(playlist)).status()).toBe(404);
    }
  } finally {
    await setBroadcastInput(run.broadcast!, true);
  }
  // Video from the last seconds before it stopped may still come, from either engine; nothing
  // listed later than the threshold, or played then, can be anything but old.
  const late = [...firstSeen].filter(([, at]) => at > stoppedAt + staleAfterMs).map(([uri]) => uri);
  expect(late).toEqual([]);
  expect(playingAt.filter((at) => at > stoppedAt + staleAfterMs)).toEqual([]);

  // Back: it plays from new data, and gets its standby again.
  const back = await waitForPlaying(request, run.streamId, 180_000);
  expect(back.liveEdge?.state).toBe("live");
  expect(Date.parse(back.liveEdge!.advancedAt!)).toBeGreaterThan(Date.now() - 15_000);
  await expect
    .poll(async () => (await stream(request)).standbys.map(({ state }) => state), {
      timeout: 300_000,
      intervals: [2000],
    })
    .toEqual(["hot"]);
  expect(engineContainers(run.streamId)).toHaveLength(2);
});
