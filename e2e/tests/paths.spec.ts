import { expect, test } from "@playwright/test";
import {
  addProfileFromUi,
  addStream,
  compose,
  docker,
  engineSaysConnected,
  gatewayAssignments,
  openNetwork,
  resetStack,
  setMode,
  streamById,
  tryGatewayAssignments,
  waitForPlaying,
  waitForSteadyPlaying,
} from "./helpers.ts";
import { MESH, broadcasts, lastAnnounce, newestSegment, remoteWireguardProfile, setDirectPathBlocked } from "./mesh.ts";

/**
 * Network paths: real engines on this runner play a broadcast from a second runner, directly or
 * through a WireGuard server on a third runner. See e2e/README.md for the setup. It runs in Normal
 * mode: the stream, which nobody watches, plays from its path's shared engine, without a standby.
 * A hot standby on the VPN would keep it playing through the direct path's outage: the engines
 * swap pieces over the engines' network.
 */
test.describe.configure({ mode: "serial" });

const PROFILE = "ci-vpn";
const VPN_PATH = `wg:${PROFILE}`;
/** Filled in by the first steps; the tests share one stream. */
const run = { infohash: "", streamId: "" };

test.beforeAll(async ({ request }) => {
  setDirectPathBlocked(false);
  await resetStack(request);
  await setMode(request, "normal");
  run.infohash = (await broadcasts(1))[0]!.infohash;
});

test.afterAll(() => {
  setDirectPathBlocked(false);
});

test("plays a broadcast from another runner on the direct path", async ({ request }) => {
  const stream = await addStream(request, run.infohash, "Broadcast");
  run.streamId = stream.id;
  const playing = await waitForPlaying(request, stream.id);
  expect(playing.path).toBe("direct");
  expect(playing.engine?.shared).toBe(true);

  // The gateway sees the broadcast runner as a peer ("ES" in GEOIP_STATIC) on the direct path, and
  // the engine announced from this runner's own mesh address.
  await expect
    .poll(async () => (await streamById(request, run.streamId))?.peers.countries.map(({ code }) => code), {
      timeout: 60_000,
    })
    .toContain("ES");
  await expect.poll(async () => lastAnnounce(run.infohash, MESH.self), { timeout: 60_000 }).not.toBe("");

  // The transcoder turns the engine's MPEG-TS into HLS for the browser.
  const segment = await newestSegment(request, playing.hls.full);
  expect(segment.length).toBeGreaterThan(10_000);
  expect(segment[0]).toBe(0x47);
});

test("rejects WireGuard profiles with hooks", async ({ page }) => {
  const { dialog } = await openNetwork(page);
  const profile = (await remoteWireguardProfile()).replace("[Interface]", "[Interface]\nPostUp = touch /tmp/pwned");
  await dialog.getByLabel("Profile name").fill("hooked");
  await dialog.getByLabel("…or paste its contents").fill(profile);
  await dialog.getByRole("button", { name: "Save profile" }).click();
  await expect(dialog.getByRole("alert")).toContainText("hooks are not supported");
});

test("connects to the WireGuard server another runner generated the profile on", async ({ page }) => {
  await addProfileFromUi(page, PROFILE, await remoteWireguardProfile());
});

test("moves the stream to the VPN when the direct path loses the broadcast", async ({ request }) => {
  const before = await waitForPlaying(request, run.streamId);
  expect(before.path).toBe("direct");
  const vpnBefore = await lastAnnounce(run.infohash, MESH.wg);

  setDirectPathBlocked(true);
  // The engine still says it is connected to the Internet: it asks large websites (Google,
  // Wikipedia, Amazon, Microsoft), which the direct path still reaches. Asked at once, before
  // recovery restarts it: the engine tries the websites at each call.
  const engine = (await streamById(request, run.streamId))?.engine?.name;
  expect(engine).toBeDefined();
  expect(engineSaysConnected(engine!)).toBe(true);
  // Recovery restarts the session, then the session again where an engine of its own would
  // restart (the shared engine is replaced instead, as every stream on it fails), then moves the
  // stream to the other path's shared engine.
  await expect
    .poll(async () => (await streamById(request, run.streamId))?.path, { timeout: 300_000, intervals: [2000] })
    .toBe(VPN_PATH);
  const playing = await waitForPlaying(request, run.streamId);
  expect(playing.path).toBe(VPN_PATH);
  expect(playing.recoveries).toBeGreaterThan(before.recoveries);
  // The swarm is still the broadcast runner, now reached through the tunnel.
  await expect
    .poll(async () => (await streamById(request, run.streamId))?.peers.countries.map(({ code }) => code), {
      timeout: 60_000,
    })
    .toContain("ES");

  // The engine's traffic now leaves through the WireGuard server's runner.
  await expect
    .poll(async () => (await lastAnnounce(run.infohash, MESH.wg)) > vpnBefore, { timeout: 60_000 })
    .toBe(true);
  expect(gatewayAssignments().map(({ path }) => path)).toContain(VPN_PATH);
});

test("blocks engines while the gateway has no path for them, then restores their VPN path", async ({ request }) => {
  // The stream plays from the VPN's shared engine now.
  const engine = (await waitForPlaying(request, run.streamId)).engine?.name;
  expect(engine).toContain("shared");
  const ip = docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", engine!).trim();

  // Freeze the controller, so it can't send the paths again, to see what the gateway does alone.
  // By container ID: Podman's API leaves paused containers out of its list of running ones, so
  // `compose unpause` finds nothing to unpause there and the controller would stay frozen.
  const [controller] = compose("ps", "-q", "controller").split("\n", 1);
  expect(controller).toBeTruthy();
  docker("pause", controller!);
  try {
    compose("restart", "netgw");
    await expect.poll(() => tryGatewayAssignments(), { timeout: 60_000 }).toBeDefined();
    expect(gatewayAssignments().map((assignment) => assignment.ip)).not.toContain(ip);
    const rules = compose("exec", "-T", "netgw", "iptables", "-S");
    expect(rules).toContain("-P FORWARD DROP");
    // No accept rule for the engine: it can't reach anything, not even through the direct path.
    expect(rules).not.toContain(`-s ${ip}/32`);
  } finally {
    docker("unpause", controller!);
  }

  // The controller sends every engine's path again, so the stream goes back to its VPN. The
  // direct path still can't reach the broadcast, so the VPN is the only place it can play.
  await expect
    .poll(() => tryGatewayAssignments()?.find((assignment) => assignment.ip === ip)?.path, { timeout: 60_000 })
    .toBe(VPN_PATH);
  const playing = await waitForPlaying(request, run.streamId);
  expect(playing.path).toBe(VPN_PATH);
});

test("stays on the VPN when the direct path works again", async ({ request }) => {
  // The gateway restart above cut the engine off for a few seconds; let any stall it caused pass.
  const before = await waitForSteadyPlaying(request, run.streamId);
  setDirectPathBlocked(false);
  // Sticky path selection: a working stream never moves just because another path is fine too.
  for (let check = 0; check < 15; check += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const current = await streamById(request, run.streamId);
    expect(current?.path).toBe(VPN_PATH);
    expect(current?.state).toBe("playing");
    expect(current?.recoveries).toBe(before.recoveries);
  }
});

test("goes back to the direct path when the VPN profile is removed", async ({ request }) => {
  const directBefore = await lastAnnounce(run.infohash, MESH.self);
  const response = await request.delete(`/api/wireguard/${PROFILE}`);
  expect(response.ok(), await response.text()).toBe(true);

  await expect
    .poll(async () => (await streamById(request, run.streamId))?.path, { timeout: 180_000, intervals: [2000] })
    .toBe("direct");
  await waitForPlaying(request, run.streamId);
  await expect
    .poll(async () => (await lastAnnounce(run.infohash, MESH.self)) > directBefore, { timeout: 60_000 })
    .toBe(true);
});
