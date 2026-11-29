import { spawnSync } from "node:child_process";
import { expect, test, type APIRequestContext } from "@playwright/test";
import {
  addStream,
  composeAsyncWithin,
  docker,
  gatewayAssignments,
  gatewayRequest,
  resetStack,
  snapshot,
  streamById,
  waitForPlaying,
  waitForSteadyPlaying,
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
 * its content there. See e2e/README.md.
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
  /** The stream added while the lookup is blocked. */
  addedId: "",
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
}

/** Follows a stream until it plays, or for `timeout`: its state, path and message, each time one changes. */
async function followUntilPlaying(request: APIRequestContext, id: string, timeout: number): Promise<Shown[]> {
  const started = Date.now();
  const shown: Shown[] = [];
  while (Date.now() - started < timeout) {
    const view = await streamById(request, id);
    const last = shown.at(-1);
    if (
      view !== undefined &&
      (last?.state !== view.state || last.path !== view.path || last.message !== view.message)
    ) {
      shown.push({
        at: Math.round((Date.now() - started) / 1000),
        state: view.state,
        path: view.path,
        message: view.message,
      });
    }
    if (view?.state === "playing") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return shown;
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
  test.setTimeout(900_000);
  const added = run.broadcasts[1]!;
  run.recoveries = (await waitForSteadyPlaying(request, run.playingId)).recoveries;

  const announced = {
    self: await lastAnnounce(added.infohash, MESH.self),
    wg: await lastAnnounce(added.infohash, MESH.wg),
  };
  setDirectLookupBlocked(true);
  const stream = await addStream(request, added.contentId, "Added during the block");
  run.addedId = stream.id;
  const shown = await followUntilPlaying(request, stream.id, 780_000);
  note(`the stream added during the block:\n${timeline(shown)}`);
  test.info().annotations.push({ type: "added during the block", description: timeline(shown) });

  // It tried the direct path first (the favourite), where the engine answered that it could not
  // load the content. It never had the content there: the tracker is in the transport file, so an
  // engine that had it would have announced from this runner's address.
  const failed = shown.filter(({ state, path }) => state === "error" && path === "direct");
  expect(failed.length, timeline(shown)).toBeGreaterThan(0);
  for (const { message } of failed) {
    expect(message, timeline(shown)).toContain("failed to load content");
  }
  expect(await lastAnnounce(added.infohash, MESH.self)).toBe(announced.self);

  // Every second failed start tries the next path: the VPN, where the lookup works.
  const playing = await waitForPlaying(request, stream.id, 30_000);
  expect(playing.path, timeline(shown)).toBe(VPN_PATH);
  expect(playing.aceIdKind).toBe("content-id");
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
  const direct = (await snapshot(request)).paths.find((path) => path.id === "direct");
  expect(direct?.up).toBe(true);
  expect(direct?.loss).toBe(0);
});

// ---- TEMPORARY: measurements for the pull request's text. Removed before the review. --------------

interface Answer {
  ms: number;
  status?: number;
  body?: string;
  error?: string;
}

/** Asks an engine for a session from the controller's container (the engines' API is not published). */
async function getstream(engineIp: string, parameter: "id" | "infohash", value: string): Promise<Answer> {
  const script = `
    const [url] = process.argv.slice(1);
    const started = Date.now();
    let answer;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(150000) });
      answer = { status: response.status, body: await response.text() };
    } catch (error) {
      answer = { error: String(error) };
    }
    console.log(JSON.stringify({ ms: Date.now() - started, ...answer }));
  `;
  const pid = `probe-${String(Date.now())}`;
  const url = `http://${engineIp}:6878/ace/getstream?${parameter}=${value}&format=json&pid=${pid}`;
  const output = await composeAsyncWithin(
    180_000,
    "exec",
    "-T",
    "controller",
    "node",
    "--input-type=module",
    "-e",
    script,
    url,
  );
  const answer = JSON.parse(output) as Answer;
  const command = /"command_url":\s*"([^"]+)"/.exec(answer.body ?? "")?.[1];
  if (command !== undefined) {
    // A session nobody reads: stop it.
    const stop = `await fetch(process.argv[1]).catch(() => undefined);`;
    await composeAsyncWithin(
      30_000,
      "exec",
      "-T",
      "controller",
      "node",
      "--input-type=module",
      "-e",
      stop,
      `${command}?method=stop`,
    ).catch(() => undefined);
  }
  return answer;
}

function engineIp(name: string): string {
  return docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name).trim();
}

/** What an engine logged since `since` about its servers and its content, stdout and stderr alike. */
function engineLog(name: string, since: Date): string {
  const { stdout, stderr } = spawnSync("docker", ["logs", "--since", since.toISOString(), name], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return `${stdout}\n${stderr}`
    .split("\n")
    .filter((line) => /connect|torrent|load|server|fail|error|timeout|http/i.test(line))
    .slice(-150)
    .join("\n");
}

function say(what: string, answer: Answer): void {
  const told = answer.error ?? `HTTP ${String(answer.status)} ${(answer.body ?? "").slice(0, 300)}`;
  note(`${what}: ${String(answer.ms)} ms, ${told}`);
}

test("TEMPORARY: measures what engines answer while the lookup is blocked", async ({ request }) => {
  test.setTimeout(900_000);
  const [first, second] = run.broadcasts;
  const playing = await streamById(request, run.playingId);
  const added = await streamById(request, run.addedId);
  const directEngine = playing!.engine!.name;
  const vpnEngine = added!.engine!.name;
  const directIp = engineIp(directEngine);
  const vpnIp = engineIp(vpnEngine);
  const since = new Date();
  note(`engines: ${directEngine} ${directIp} on direct, ${vpnEngine} ${vpnIp} on the VPN`);
  note(`assignments: ${JSON.stringify(gatewayAssignments())}`);

  say(
    "second session of the content it plays, engine on direct",
    await getstream(directIp, "infohash", first!.infohash),
  );
  say("content it does not have, by content ID, engine on direct", await getstream(directIp, "id", second!.contentId));
  say(
    "content it does not have, by infohash, engine on direct",
    await getstream(directIp, "infohash", second!.infohash),
  );
  note(`log of ${directEngine}:\n${engineLog(directEngine, since)}`);

  // For the other report: an engine that loaded its content through the tunnel, moved to direct.
  const moved = gatewayRequest("PUT", `/assignments/${vpnIp}`, { path: "direct" });
  note(`moved ${vpnIp} to direct at the gateway: ${JSON.stringify(moved)}`);
  try {
    const before = await streamById(request, run.addedId);
    for (let waited = 5; waited <= 60; waited += 5) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const view = await streamById(request, run.addedId);
      note(
        `${String(waited)}s on direct: ${view?.state ?? "?"}, recoveries ${String(view?.recoveries)} (${String(before?.recoveries)} before), peers ${JSON.stringify(view?.peers)}, download ${String(view?.downloadKBps)} kB/s`,
      );
    }
    note(`assignments: ${JSON.stringify(gatewayAssignments())}`);
    note(
      `announces of the moved stream: ${JSON.stringify({ self: await lastAnnounce(second!.infohash, MESH.self), wg: await lastAnnounce(second!.infohash, MESH.wg) })}`,
    );
    say(
      "second session of the content it plays, engine moved from the VPN to direct",
      await getstream(vpnIp, "id", second!.contentId),
    );
    note(`log of ${vpnEngine}:\n${engineLog(vpnEngine, since)}`);
  } finally {
    const back = gatewayRequest("PUT", `/assignments/${vpnIp}`, { path: VPN_PATH });
    note(`moved ${vpnIp} back to the VPN: ${JSON.stringify(back)}`);
  }
});
