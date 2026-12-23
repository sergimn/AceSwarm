import { expect, test, type APIRequestContext } from "@playwright/test";
import type { BulkAddResponse, PathView, Snapshot, StreamView } from "@aceswarm/shared/api-types";
import {
  addStream,
  docker,
  engineSaysConnected,
  metricValue,
  pasteStream,
  resetStack,
  setMode,
  snapshot,
  streamById,
  waitForPlaying,
  waitForSteadyPlaying,
  watchStream,
} from "./helpers.ts";
import {
  MESH,
  broadcasts,
  lastAnnounce,
  remoteWireguardProfile,
  setDirectLookupBlocked,
  type Broadcast,
} from "./mesh.ts";

/**
 * A path that cannot start streams: the direct path answers its probes and carries peers, but the
 * engines' content lookup is blocked on it, as on a connection that blocks Acestream's lookup
 * servers and nothing else. A stream that already plays there plays on, and a new one can't load
 * its content there. The controller notices, from the failed starts, and calls the path suspect.
 * Its canary engine then can't load the content there either, so the path can't start streams,
 * until the lookup works again and the canary's next check opens a session. A stream that played
 * before still starts there meanwhile, from the transport file the controller kept of it, which
 * needs no lookup: so does a standby. It runs in Normal mode: the streams nobody watches play from
 * their path's shared engine, without standbys, and the test watches a stream when it needs its
 * standbys. See e2e/README.md.
 */
test.describe.configure({ mode: "serial" });

const PROFILE = "ci-lookup";
const VPN_PATH = `wg:${PROFILE}`;
/** Filled in as the tests go: they share two streams. */
const run = {
  broadcasts: [] as Broadcast[],
  /** The stream that plays on the direct path before the lookup is blocked. */
  playingId: "",
  /** The stream added during the block, which plays on the VPN. */
  vpnId: "",
  /** The stream added once the direct path can't start streams, which starts on the VPN. */
  laterId: "",
  /** What the canary counted on the direct path before the block (earlier specs may have counted). */
  canary: { opened: 0, loadFailed: 0, opens: 0, loadFailures: 0 },
  recoveries: 0,
  /** Stops watching the streams the test watches (see `watchStream`). */
  watchers: [] as { stop: () => Promise<void> }[],
};

async function patchSettings(request: APIRequestContext, data: Record<string, string | boolean | null>): Promise<void> {
  const response = await request.patch("/api/settings", { data });
  expect(response.ok(), await response.text()).toBe(true);
}

test.beforeAll(async ({ request }) => {
  setDirectLookupBlocked(false);
  await resetStack(request);
  await setMode(request, "normal");
  run.broadcasts = await broadcasts(3);
});

test.afterAll(async ({ request }) => {
  setDirectLookupBlocked(false);
  for (const watcher of run.watchers.splice(0)) {
    await watcher.stop();
  }
  await patchSettings(request, { favouritePath: null });
  // What is held against the direct path stays in the controller's memory through the next spec's
  // reset: a test that failed before the canary cleared it would have canaries start there.
  await expect
    .poll(async () => (await pathView(request, "direct"))?.startHealth, { timeout: 240_000, intervals: [2000] })
    .toBe("ok");
  await expect.poll(() => canaryEngines(), { timeout: 120_000 }).toEqual([]);
});

/** What a stream showed, each time it changed. */
interface Shown {
  /** Seconds since the watch began. */
  at: number;
  state: string;
  path: string | null;
  message: string | null;
  /** When the stream got into this state, by the controller's clock. */
  since: string;
}

/** The stream as the snapshot shows it; undefined when the snapshot didn't answer. */
async function tryStreamById(request: APIRequestContext, id: string): Promise<StreamView | undefined> {
  try {
    const response = await request.get("/api/snapshot");
    return response.ok() ? ((await response.json()) as Snapshot).streams.find((stream) => stream.id === id) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Follows a stream until it plays, or for `timeout`: its state, path and message, each time one
 * changes, or the stream gets into its state again. It looks four times a second: a failed start
 * shows as an error for only about a second, until the next try (RECOVERY_BASE_DELAY_SECONDS in
 * compose.e2e.yaml), so one can be missed; the next start then shows as a new entry. A read that
 * fails is skipped: hundreds of them are made.
 */
async function followUntilPlaying(request: APIRequestContext, id: string, timeout: number): Promise<Shown[]> {
  const started = Date.now();
  const shown: Shown[] = [];
  while (Date.now() - started < timeout) {
    const view = await tryStreamById(request, id);
    const last = shown.at(-1);
    if (
      view !== undefined &&
      (last?.state !== view.state ||
        last.path !== view.path ||
        last.message !== view.message ||
        last.since !== view.stateSince)
    ) {
      shown.push({
        at: Math.round((Date.now() - started) / 1000),
        state: view.state,
        path: view.path,
        message: view.message,
        since: view.stateSince,
      });
    }
    if (view?.state === "playing") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return shown;
}

async function pathView(request: APIRequestContext, id: string): Promise<PathView | undefined> {
  return (await snapshot(request)).paths.find((path) => path.id === id);
}

/** A counter of the controller's, with these labels; 0 before it counted anything. */
async function counted(request: APIRequestContext, name: string, labels: string): Promise<number> {
  const response = await request.get("/metrics");
  expect(response.ok()).toBe(true);
  return metricValue(await response.text(), name, labels) ?? 0;
}

/** The engine a stream plays from, by name; undefined while it has none. */
async function engineOf(request: APIRequestContext, streamId: string): Promise<string | undefined> {
  return (await streamById(request, streamId))?.engine?.name;
}

/**
 * Whether the engine a stream plays from on this path says it is connected to the Internet, as the
 * controller exports it: 1 or 0, undefined before the engine first answered. The controller asks
 * every engine once a minute.
 */
async function engineConnected(
  request: APIRequestContext,
  streamId: string,
  path: string,
): Promise<number | undefined> {
  const engine = await engineOf(request, streamId);
  if (engine === undefined) {
    return undefined;
  }
  const response = await request.get("/metrics");
  expect(response.ok()).toBe(true);
  // A shared engine's series has no stream: it is the path's.
  const labels = `(?=[^}]*engine="${engine}")(?=[^}]*path="${path}")`;
  return metricValue(await response.text(), "aceswarm_engine_connected", labels);
}

/**
 * Adds a stream that someone watches from its start, so that it starts on an engine of its own
 * with its standbys: it is added disabled, watched, then enabled. The watcher goes in
 * `run.watchers`.
 */
async function addWatched(
  request: APIRequestContext,
  infohash: string,
  name: string,
): Promise<{ stream: StreamView; watcher: { stop: () => Promise<void> } }> {
  const added = await request.post("/api/streams/bulk", { data: { text: `infohash=${infohash}`, enabled: false } });
  expect(added.status(), await added.text()).toBe(200);
  const { results } = (await added.json()) as BulkAddResponse;
  const id = results[0]?.stream?.id;
  expect(id, JSON.stringify(results)).toBeDefined();
  const named = await request.patch(`/api/streams/${id!}`, { data: { name } });
  expect(named.ok(), await named.text()).toBe(true);
  const watcher = await watchStream(request, id!);
  run.watchers.push(watcher);
  await setEnabled(request, id!, true);
  return { stream: (await streamById(request, id!))!, watcher };
}

/** Where a stream plays from and which standbys it has, in words. */
function whereIs(view: StreamView | undefined): string {
  const standbyList = (view?.standbys ?? []).map(({ path, state }) => `${path} ${state}`);
  const withStandbys = standbyList.length === 0 ? "no standbys" : `standbys: ${standbyList.join(", ")}`;
  return `${view?.path ?? "no path"} on ${view?.engine?.name ?? "no engine"}; ${withStandbys}`;
}

/**
 * Stops watching a stream, and waits until it plays from its path's shared engine again, without
 * standbys. Returns what the stream showed meanwhile, each time its path, engine or standbys
 * changed, so that a check after it can say where the stream went.
 */
async function stopWatching(
  request: APIRequestContext,
  id: string,
  watcher: { stop: () => Promise<void> },
): Promise<string[]> {
  run.watchers.splice(run.watchers.indexOf(watcher), 1);
  await watcher.stop();
  const began = Date.now();
  const shown: string[] = [];
  // A minute after its last viewer left, it moves to the shared engine, and its standbys go.
  await expect
    .poll(
      async () => {
        const view = await streamById(request, id);
        const seen = whereIs(view);
        const seconds = Math.round((Date.now() - began) / 1000);
        if (shown.at(-1)?.endsWith(seen) !== true) {
          shown.push(`${String(seconds)}s ${seen}`);
        }
        return `shared=${String(view?.engine?.shared)}; ${String(view?.standbys.length)} standbys`;
      },
      { timeout: 240_000, intervals: [2000] },
    )
    .toBe("shared=true; 0 standbys");
  return shown;
}

/**
 * How many tries to open a session on the direct path ended so, for what: `result` is opened or
 * load-failed ("failed to load content"), `by` stream (a stream's start), standby or canary, `via`
 * id (the stream's infohash, which the engine looks up) or kept-file (its kept transport file).
 */
async function directOpens(request: APIRequestContext, result: string, by: string, via = "id"): Promise<number> {
  const labels = `path="direct",result="${result}",by="${by}",via="${via}"`;
  return counted(request, "aceswarm_path_session_opens_total", labels);
}

async function setEnabled(request: APIRequestContext, id: string, enabled: boolean): Promise<void> {
  const response = await request.patch(`/api/streams/${id}`, { data: { enabled } });
  expect(response.ok(), await response.text()).toBe(true);
}

/** The stream's standbys, as "<path> <state>". */
async function standbys(request: APIRequestContext, id: string): Promise<string[]> {
  return ((await streamById(request, id))?.standbys ?? []).map(({ path, state }) => `${path} ${state}`);
}

/** How many of the canary's checks of the direct path ended with this result. */
async function directCanaryRuns(request: APIRequestContext, result: string): Promise<number> {
  return counted(request, "aceswarm_path_canary_runs_total", `path="direct",result="${result}"`);
}

/** What the canary counted on the direct path: its checks by result, and its tries to open a session. */
async function directCanary(request: APIRequestContext): Promise<typeof run.canary> {
  return {
    opened: await directCanaryRuns(request, "opened"),
    loadFailed: await directCanaryRuns(request, "load-failed"),
    opens: await directOpens(request, "opened", "canary"),
    loadFailures: await directOpens(request, "load-failed", "canary"),
  };
}

/** Names of the canary engine containers, stopped ones too. */
function canaryEngines(): string[] {
  return docker("ps", "-a", "--filter", "label=aceswarm.canary", "--format", "{{.Names}}")
    .split("\n")
    .filter((name) => name.length > 0);
}

/**
 * Waits until the direct path's start health is `state`, and returns the path. A check takes the
 * canary engine's start and one or two tries to open a session (up to about 45 s each), after the
 * wait before it (60 s at most here): three and a half minutes at worst, with a check in progress
 * when the state can change. Five minutes leave room for slow engine starts.
 */
async function directBecomes(request: APIRequestContext, state: string): Promise<PathView> {
  await expect
    .poll(async () => (await pathView(request, "direct"))?.startHealth, { timeout: 300_000, intervals: [2000] })
    .toBe(state);
  return (await pathView(request, "direct"))!;
}

/** Prints a line into the job's log, like the other specs' measurements. */
function note(line: string): void {
  process.stdout.write(`[lookup-blocked] ${line}\n`);
}

function timeline(shown: readonly Shown[]): string {
  return shown
    .map(({ at, state, path, message }) => `${String(at)}s ${state} on ${path ?? "no path"}: ${message ?? "-"}`)
    .join("\n");
}

test("plays a stream on the direct path, with a WireGuard path up beside it", async ({ request }) => {
  const opened = await directOpens(request, "opened", "stream");
  const stream = await addStream(request, run.broadcasts[0]!.infohash, "Playing before the block");
  run.playingId = stream.id;
  expect((await waitForPlaying(request, stream.id)).path).toBe("direct");
  // Its session opened there, on an engine that had to load the content: the path starts streams.
  expect(await directOpens(request, "opened", "stream")).toBeGreaterThan(opened);
  expect((await pathView(request, "direct"))?.startHealth).toBe("ok");
  // That engine looked the content up, so it gives the controller the transport file it got.
  await expect
    .poll(async () => (await streamById(request, stream.id))?.transportFileKeptAt ?? null, { timeout: 60_000 })
    .not.toBeNull();
  expect(
    await counted(request, "aceswarm_stream_transport_file_kept_timestamp_seconds", `stream="${stream.id}"`),
  ).toBeGreaterThan(0);

  const profile = await request.post("/api/wireguard", {
    data: { name: PROFILE, config: await remoteWireguardProfile() },
  });
  expect(profile.ok(), await profile.text()).toBe(true);
  await expect
    .poll(async () => (await snapshot(request)).paths.find((path) => path.id === VPN_PATH)?.up, { timeout: 90_000 })
    .toBe(true);
  // A new stream starts on the favourite path, whatever the two paths' probes say at that moment.
  await patchSettings(request, { favouritePath: "direct" });
});

test("a new stream cannot load its content on the direct path while its lookup is blocked, and starts from its standby on the VPN", async ({
  request,
}) => {
  // Two minutes more than the new stream needs: the engine's first answer on whether it is
  // connected can take that long.
  test.setTimeout(720_000);
  const added = run.broadcasts[1]!;
  run.recoveries = (await waitForSteadyPlaying(request, run.playingId)).recoveries;
  const loadFailures = await directOpens(request, "load-failed", "stream");
  run.canary = await directCanary(request);
  // Before the block, the engine on the direct path says it is connected to the Internet: it
  // reaches the large websites it tries.
  await expect.poll(() => engineConnected(request, run.playingId, "direct"), { timeout: 120_000 }).toBe(1);

  const announced = {
    self: await lastAnnounce(added.infohash, MESH.self),
    wg: await lastAnnounce(added.infohash, MESH.wg),
  };
  setDirectLookupBlocked(true);
  // Watched from its start: it gets an engine of its own and hot standbys, which race its start.
  const { stream, watcher } = await addWatched(request, added.infohash, "Added during the block");
  run.vpnId = stream.id;
  // It starts on the direct path, the favourite, where the engine gives up on its
  // lookup, and so its session fails to open, after about 45 s. Its standby on the VPN, where the
  // lookup works, starts at once and delivers long before that, and the stream starts from it.
  const shown = await followUntilPlaying(request, stream.id, 180_000);
  note(`the stream added during the block:\n${timeline(shown)}`);
  test.info().annotations.push({ type: "added during the block", description: timeline(shown) });

  const playing = await waitForPlaying(request, stream.id, 30_000);
  expect(playing.path, timeline(shown)).toBe(VPN_PATH);
  // A start, not a recovery, and before its own session on the direct path gave up.
  expect(
    shown.filter(({ state }) => state === "error"),
    timeline(shown),
  ).toEqual([]);
  expect(playing.recoveries).toBe(0);
  // Its standby on the VPN, its only other path, was on the best path that had one: it could start
  // the stream as soon as it was hot, without waiting to be stable.
  const started = `stream="${stream.id}",path="${VPN_PATH}",choice="best"`;
  expect(await counted(request, "aceswarm_stream_starts_from_standby_total", started)).toBe(1);
  expect(await directOpens(request, "load-failed", "stream"), timeline(shown)).toBe(loadFailures);
  // Its own engine on the direct path is its standby there now, with the session it still opens.
  expect((await standbys(request, stream.id)).map((standby) => standby.split(" ", 1)[0])).toContain("direct");
  // No favourite path until the stream shares an engine, so that it stays on the VPN meanwhile. It
  // has a kept file, so its standby on the direct path can get data with the lookup blocked, and a
  // stream moves to the standby on its favourite path once that has had data for 20 s, also while
  // nobody watches it and it is about to share. When that came before the minute after its last
  // viewer left was over, the stream ended on the direct path (seen in CI), and this test failed.
  await patchSettings(request, { favouritePath: null });

  // That session fails as the start would have: the engine could not load the content there. It
  // never had the content there: the tracker is in the transport file, so an engine that had it
  // would have announced from this runner's address. The controller counts the failure against the
  // direct path, since the stream loads on the VPN: one stream, so the path is suspect. It still
  // answers its probes, and it stays up. Read at once: the canary's check (the next test) can make
  // it failing from 15 s on.
  await expect
    .poll(async () => directOpens(request, "load-failed", "stream"), { timeout: 150_000, intervals: [1000] })
    .toBe(loadFailures + 1);
  const direct = await pathView(request, "direct");
  expect(direct?.up).toBe(true);
  expect(direct?.startHealth, timeline(shown)).toBe("suspect");
  expect(direct?.startHealthReason).toContain("could not load its content here");
  expect(direct?.startHealthSince).not.toBeNull();
  expect((await pathView(request, VPN_PATH))?.startHealth).toBe("ok");
  expect(await lastAnnounce(added.infohash, MESH.self)).toBe(announced.self);

  // The tests that follow run without standbys: nobody watches it any more, so it moves to the
  // VPN's shared engine. The other stream, which nobody watched, never had any.
  const moved = await stopWatching(request, stream.id, watcher);
  expect((await streamById(request, stream.id))?.path, `what it showed until it shared:\n${moved.join("\n")}`).toBe(
    VPN_PATH,
  );
  // Nobody watches it and it has no standbys now, so it stays where it is: the later tests start
  // from the favourite path they had before.
  await patchSettings(request, { favouritePath: "direct" });
  expect(await standbys(request, run.playingId)).toEqual([]);
  await expect
    .poll(async () => (await lastAnnounce(added.infohash, MESH.wg)) > announced.wg, { timeout: 60_000 })
    .toBe(true);
});

test("the stream that played on the direct path before the block plays on there, and the path stays up", async ({
  request,
}) => {
  // Its peers, the tracker and the gateway's probe target are on the mesh, which the block leaves alone.
  const playing = await waitForSteadyPlaying(request, run.playingId);
  expect(playing.path).toBe("direct");
  expect(playing.recoveries).toBe(run.recoveries);
  const direct = await pathView(request, "direct");
  expect(direct?.up).toBe(true);
  // A stream that plays on opens no session, so nothing says that the path starts streams again.
  expect(direct?.startHealth).not.toBe("ok");
});

test("the engine on the direct path says it is not connected to the Internet during the block, and the VPN's engine says it is", async ({
  request,
}) => {
  // The engine asks large websites (Google, Wikipedia, Amazon, Microsoft) on port 443, and the block
  // drops every TCP connection from the direct path to outside the mesh, theirs too. A block of
  // Acestream's lookup servers alone would leave the engine connected.
  await expect.poll(() => engineConnected(request, run.playingId, "direct"), { timeout: 120_000 }).toBe(0);
  await expect.poll(() => engineConnected(request, run.vpnId, VPN_PATH), { timeout: 120_000 }).toBe(1);
  // Asked at this moment: the engine tries the websites at each call.
  const engine = await engineOf(request, run.playingId);
  expect(engine).toBeDefined();
  const asked = Date.now();
  expect(engineSaysConnected(engine!)).toBe(false);
  test.info().annotations.push({
    type: "engine on the blocked direct path",
    description: `said it is not connected after ${String(Date.now() - asked)} ms`,
  });
  // It plays on all the same: its peers are on the mesh.
  expect((await waitForSteadyPlaying(request, run.playingId)).path).toBe("direct");
});

test("a canary engine can't load the VPN stream's content on the direct path either, so the path can't start streams", async ({
  request,
}) => {
  test.setTimeout(420_000);
  // PATH_CANARY_DELAY_SECONDS (compose.e2e.yaml) after the path became suspect, a canary engine of
  // the controller's own starts on the direct path, and opens a session of the stream that plays on
  // the VPN. The engine gives up on it after about 45 s. The
  // other stream plays on the direct path, so it tells nothing about it.
  const direct = await directBecomes(request, "failing");
  expect(direct.up).toBe(true);
  expect(direct.startHealthReason).toContain("a canary engine could not load");
  // The try counts as it ends, and the check once its engine is gone, which takes a few seconds:
  // each check removes its engine once it is done.
  await expect.poll(() => canaryEngines(), { timeout: 60_000 }).toEqual([]);
  await expect
    .poll(async () => (await directCanary(request)).loadFailed, { timeout: 30_000 })
    .toBeGreaterThan(run.canary.loadFailed);
  const canary = await directCanary(request);
  // Counted on the direct path: the gateway routed the canary engine through it.
  expect(canary.loadFailures).toBeGreaterThan(run.canary.loadFailures);
  expect(canary.opens).toBe(run.canary.opens);
  expect(canary.opened).toBe(run.canary.opened);

  // Neither stream noticed.
  const playing = await waitForSteadyPlaying(request, run.playingId);
  expect(playing.path).toBe("direct");
  expect(playing.recoveries).toBe(run.recoveries);
  expect((await waitForSteadyPlaying(request, run.vpnId)).path).toBe(VPN_PATH);
});

test("the stream that played on the direct path starts there again, from its kept transport file", async ({
  request,
}) => {
  test.setTimeout(420_000);
  expect((await pathView(request, "direct"))?.startHealth).toBe("failing");
  const fromFile = await directOpens(request, "opened", "stream", "kept-file");
  const loadFailures = await directOpens(request, "load-failed", "stream");
  // A histogram's series have the registry's service label before their own.
  const timed = '[^}]*path="direct",result="opened",via="kept-file"';
  const timedBefore = await counted(request, "aceswarm_path_session_open_seconds_count", timed);
  // Turned off, it leaves the direct path's shared engine, which stays two minutes with nobody on
  // it, so turned on again it comes back to that engine: one that played the content before. The
  // next case has a new engine, which never had it, open it from the kept file.
  expect(await engineOf(request, run.playingId)).toContain("shared-direct");
  await setEnabled(request, run.playingId, false);
  await expect.poll(() => engineOf(request, run.playingId), { timeout: 60_000 }).toBeUndefined();
  await setEnabled(request, run.playingId, true);
  const shown = await followUntilPlaying(request, run.playingId, 300_000);
  note(`the stream that played before the block, turned off and on:\n${timeline(shown)}`);
  test.info().annotations.push({ type: "restarted during the block", description: timeline(shown) });

  // The direct path is its favourite and its own, and its lookup is blocked: the engine opened the
  // session from the file, with no lookup, and no try by the stream's infohash failed there.
  const playing = await waitForPlaying(request, run.playingId, 30_000);
  expect(playing.path, timeline(shown)).toBe("direct");
  expect(
    shown.filter(({ path }) => path !== null && path !== "direct"),
    timeline(shown),
  ).toEqual([]);
  expect(await directOpens(request, "opened", "stream", "kept-file"), timeline(shown)).toBeGreaterThan(fromFile);
  expect(await directOpens(request, "load-failed", "stream"), timeline(shown)).toBe(loadFailures);
  // How long it took is timed with the others.
  expect(await counted(request, "aceswarm_path_session_open_seconds_count", timed)).toBeGreaterThan(timedBefore);

  // It needs no lookup, so the path still can't start a stream that has no kept file; it starts
  // the ones that have one, as the video from the file shows.
  await expect
    .poll(async () => (await pathView(request, "direct"))?.startHealth, { timeout: 30_000 })
    .toBe("known-only");
  const direct = await pathView(request, "direct");
  expect(direct?.up).toBe(true);
  expect(direct?.startHealthReason).toContain("kept transport file");
  run.recoveries = (await waitForSteadyPlaying(request, run.playingId)).recoveries;
});

test("a standby of the stream on the VPN starts on the direct path, from that stream's kept transport file", async ({
  request,
}) => {
  test.setTimeout(420_000);
  // Its engine on the VPN looked it up, so the controller kept its file there.
  await expect
    .poll(async () => (await streamById(request, run.vpnId))?.transportFileKeptAt ?? null, { timeout: 60_000 })
    .not.toBeNull();
  const fromFile = await directOpens(request, "opened", "standby", "kept-file");
  // Without a favourite path for now: the stream has a file, so the direct path is no longer kept
  // from it, and as the favourite it would move to its standby there once that is stable.
  await patchSettings(request, { favouritePath: null });
  // Watched, it moves to an engine of its own on the VPN, and gets its standby.
  const watcher = await watchStream(request, run.vpnId);
  run.watchers.push(watcher);
  await expect
    .poll(async () => (await standbys(request, run.vpnId)).join(", "), { timeout: 300_000, intervals: [2000] })
    .toBe("direct hot");
  expect(await directOpens(request, "opened", "standby", "kept-file")).toBeGreaterThan(fromFile);
  expect((await pathView(request, "direct"))?.startHealth).toBe("known-only");

  await stopWatching(request, run.vpnId, watcher);
  await patchSettings(request, { favouritePath: "direct" });
  // The streams play on where they were.
  expect((await waitForSteadyPlaying(request, run.vpnId)).path).toBe(VPN_PATH);
  const playing = await waitForSteadyPlaying(request, run.playingId);
  expect(playing.path).toBe("direct");
  run.recoveries = playing.recoveries;
});

test("a new stream added while the direct path can't start streams starts on the VPN, without trying the direct path", async ({
  request,
}) => {
  test.setTimeout(300_000);
  // It starts only streams that have a kept file, and this one has none yet.
  expect((await pathView(request, "direct"))?.startHealth).toBe("known-only");
  const loadFailures = await directOpens(request, "load-failed", "stream");
  const stream = await addStream(request, run.broadcasts[2]!.infohash, "Added while the direct path fails");
  run.laterId = stream.id;
  // The direct path is the favourite, but it can't start streams: the stream goes to the VPN at
  // once, rather than lose a minute and a half on two failed starts there.
  const shown = await followUntilPlaying(request, stream.id, 180_000);
  note(`the stream added while the direct path fails:\n${timeline(shown)}`);
  const playing = await waitForPlaying(request, stream.id, 30_000);
  expect(playing.path, timeline(shown)).toBe(VPN_PATH);
  expect(
    shown.filter(({ path }) => path === "direct"),
    timeline(shown),
  ).toEqual([]);
  expect(await directOpens(request, "load-failed", "stream")).toBe(loadFailures);
});

test("the infohash of a content ID added while the direct path can't look it up comes from an engine on the VPN", async ({
  request,
}) => {
  // The third stream's content ID: once its infohash is known, the list has that stream already.
  const again = await pasteStream(request, `acestream://${run.broadcasts[2]!.contentId}`, "Added by its content ID");
  await expect
    .poll(async () => (await streamById(request, again.id))?.message, { timeout: 60_000, intervals: [500] })
    .toContain('already in the list as "Added while the direct path fails"');
  await expect.poll(async () => streamById(request, again.id), { timeout: 60_000 }).toBeUndefined();
});

test("once the lookup works again, the canary's next check opens a session on the direct path, which starts streams again", async ({
  request,
}) => {
  // The default 480 s: a check in progress as the block is lifted may try two streams before the
  // next one, and three streams then have to play steadily.
  setDirectLookupBlocked(false);
  // The canary checks a path that can't start streams again after a wait that doubles each time, up
  // to PATH_CANARY_MAX_WAIT_SECONDS (60 s here).
  const direct = await directBecomes(request, "ok");
  expect(direct.startHealthReason).toBeNull();
  await expect.poll(() => canaryEngines(), { timeout: 60_000 }).toEqual([]);
  await expect.poll(async () => (await directCanary(request)).opened, { timeout: 30_000 }).toBe(run.canary.opened + 1);
  expect((await directCanary(request)).opens).toBe(run.canary.opens + 1);

  // Sticky paths: the streams on the VPN stay there, and the other on the direct path.
  expect((await waitForSteadyPlaying(request, run.vpnId)).path).toBe(VPN_PATH);
  expect((await waitForSteadyPlaying(request, run.laterId)).path).toBe(VPN_PATH);
  const playing = await waitForSteadyPlaying(request, run.playingId);
  expect(playing.path).toBe("direct");
  expect(playing.recoveries).toBe(run.recoveries);
});

test("once the block is lifted, the engine on the direct path says it is connected to the Internet again", async ({
  request,
}) => {
  await expect.poll(() => engineConnected(request, run.playingId, "direct"), { timeout: 120_000 }).toBe(1);
});
