import { expect, test, type APIRequestContext } from "@playwright/test";
import type { PathView, Snapshot, StreamView } from "@aceswarm/shared/api-types";
import { addStream, metricValue, resetStack, snapshot, waitForPlaying, waitForSteadyPlaying } from "./helpers.ts";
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
 * See e2e/README.md.
 */
test.describe.configure({ mode: "serial" });

const PROFILE = "ci-lookup";
const VPN_PATH = `wg:${PROFILE}`;
/** Filled in as the tests go: they share two streams. */
const run = {
  broadcasts: [] as Broadcast[],
  /** The stream that plays on the direct path before the lookup is blocked. */
  playingId: "",
  recoveries: 0,
};

async function patchSettings(request: APIRequestContext, data: Record<string, string | null>): Promise<void> {
  const response = await request.patch("/api/settings", { data });
  expect(response.ok(), await response.text()).toBe(true);
}

test.beforeAll(async ({ request }) => {
  setDirectLookupBlocked(false);
  await resetStack(request);
  run.broadcasts = await broadcasts(2);
});

test.afterAll(async ({ request }) => {
  setDirectLookupBlocked(false);
  await patchSettings(request, { favouritePath: null });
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

/** How many tries to open a session for a stream's start ended with "failed to load content" on the direct path. */
async function directLoadFailures(request: APIRequestContext): Promise<number> {
  const response = await request.get("/metrics");
  expect(response.ok()).toBe(true);
  const labels = 'path="direct",result="load-failed",by="stream"';
  return metricValue(await response.text(), "aceswarm_path_session_opens_total", labels) ?? 0;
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
  const stream = await addStream(request, run.broadcasts[0]!.infohash, "Playing before the block");
  run.playingId = stream.id;
  expect((await waitForPlaying(request, stream.id)).path).toBe("direct");
  // Its session opened there, on an engine that had to load the content: the path starts streams.
  expect((await pathView(request, "direct"))?.startHealth).toBe("ok");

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

test("a new stream cannot load its content on the direct path while its lookup is blocked, and starts on the VPN", async ({
  request,
}) => {
  test.setTimeout(600_000);
  const added = run.broadcasts[1]!;
  run.recoveries = (await waitForSteadyPlaying(request, run.playingId)).recoveries;
  const loadFailures = await directLoadFailures(request);

  const announced = {
    self: await lastAnnounce(added.infohash, MESH.self),
    wg: await lastAnnounce(added.infohash, MESH.wg),
  };
  setDirectLookupBlocked(true);
  const stream = await addStream(request, added.contentId, "Added during the block");
  // Each failed start takes about 90 s: the engine gives up on each kind of id after about 45 s.
  // It plays on the VPN a little over three minutes after it was added.
  const shown = await followUntilPlaying(request, stream.id, 360_000);
  note(`the stream added during the block:\n${timeline(shown)}`);
  test.info().annotations.push({ type: "added during the block", description: timeline(shown) });

  // It tried the direct path first (the favourite), where the engine answered that it could not
  // load the content, twice. It never had the content there: the tracker is in the transport file,
  // so an engine that had it would have announced from this runner's address. Every second failed
  // start tries the next path: the VPN, where the lookup works. The controller counts every start
  // that failed so; the stream shows each one for only a second or two.
  expect(await directLoadFailures(request), timeline(shown)).toBe(loadFailures + 2);
  const failed = shown.filter(({ state, path }) => state === "error" && path === "direct");
  expect(failed.length, timeline(shown)).toBeGreaterThan(0);
  for (const { message } of failed) {
    expect(message, timeline(shown)).toContain("failed to load content");
  }
  const onVpn = shown.findIndex(({ path }) => path === VPN_PATH);
  expect(onVpn, timeline(shown)).toBeGreaterThan(shown.lastIndexOf(failed.at(-1)!));
  expect(await lastAnnounce(added.infohash, MESH.self)).toBe(announced.self);

  const playing = await waitForPlaying(request, stream.id, 30_000);
  expect(playing.path, timeline(shown)).toBe(VPN_PATH);
  expect(playing.aceIdKind).toBe("content-id");
  await expect
    .poll(async () => (await lastAnnounce(added.infohash, MESH.wg)) > announced.wg, { timeout: 60_000 })
    .toBe(true);

  // The controller holds the two failed starts against the direct path, since the stream loads on
  // the VPN: one stream, so the path is suspect. It still answers its probes, and it stays up.
  const direct = await pathView(request, "direct");
  expect(direct?.up).toBe(true);
  expect(direct?.startHealth, timeline(shown)).toBe("suspect");
  expect(direct?.startHealthReason).toContain("could not load its content here");
  expect(direct?.startHealthSince).not.toBeNull();
  expect((await pathView(request, VPN_PATH))?.startHealth).toBe("ok");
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
  expect(direct?.startHealth).toBe("suspect");
});
