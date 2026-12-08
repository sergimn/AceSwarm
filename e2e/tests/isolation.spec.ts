import { expect, test } from "@playwright/test";
import type { Snapshot } from "../../packages/shared/src/api-types.ts";
import {
  addStream,
  compose,
  engineContainers,
  engineNetworkIp,
  fetchFromEngine,
  metricValue,
  openApp,
  resetStack,
  snapshot,
  waitForPlaying,
} from "./helpers.ts";
import { broadcasts } from "./mesh.ts";

// Engines run third-party P2P software, so they must not be able to steer the stack, for example
// by asking the gateway to move them off their VPN.
test("engines can't reach the gateway, controller or transcoder APIs", async ({ request }) => {
  await resetStack(request);
  const [broadcast] = await broadcasts(1);
  const stream = await addStream(request, broadcast!.infohash, "Isolation");
  await waitForPlaying(request, stream.id);
  const [engine] = engineContainers(stream.id);
  expect(engine).toBeDefined();

  // The gateway's firewall drops new connections from engines (and its API would refuse them).
  const gateway = fetchFromEngine(engine!, `http://${engineNetworkIp("netgw")}:8082/assignments`);
  expect(gateway.ok).toBe(false);
  expect(gateway.output).toContain("timed out");

  // The controller and transcoder are on the engines network to reach the engines, and refuse
  // requests coming from it.
  for (const url of [
    `http://${engineNetworkIp("controller")}:8080/api/streams`,
    `http://${engineNetworkIp("transcoder")}:8081/healthz`,
  ]) {
    const result = fetchFromEngine(engine!, url);
    expect(result.ok, url).toBe(false);
    expect(result.output, url).toContain("403");
  }
});

// Peers live on the public internet. Engines must not reach the host's published ports (rootless
// Podman exposes them on 169.254.1.2), the LAN or other private addresses, on any path.
test("the gateway drops engine connections to private addresses before any engine is allowed out", () => {
  const forward = compose("exec", "-T", "netgw", "iptables", "-S", "ACESWARM-FWD").split("\n");
  const jump = forward.findIndex((rule) => rule.includes("-j ACESWARM-DST"));
  const firstAccept = forward.findIndex((rule) => /-s \S+\/32 .*-j ACCEPT/.test(rule));
  expect(jump).toBeGreaterThan(-1);
  if (firstAccept !== -1) {
    expect(jump).toBeLessThan(firstAccept);
  }
  const destinations = compose("exec", "-T", "netgw", "iptables", "-S", "ACESWARM-DST");
  for (const network of ["169.254.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8"]) {
    expect(destinations).toContain(`-d ${network} -j DROP`);
  }
  // No exception lets engines through to any of them.
  expect(destinations).not.toMatch(/-j (RETURN|ACCEPT)/);
});

// Docker needs a normal engines network and Podman an internal one: ACESWARM_ENGINES_INTERNAL, which
// e2e/podman.sh sets on the Podman runner. The controller tells the two apart through its socket
// proxy, and finds the setting right on every runner, so the UI shows no warning.
test("the controller finds the engines network setting right for the container runtime", async ({ page, request }) => {
  const podman = process.env["E2E_RUNTIME"] === "podman";
  const runtime = podman ? "podman" : "docker";
  await expect
    .poll(async () => (await snapshot(request)).enginesNetwork, { timeout: 30_000 })
    .toEqual({ runtime, internal: podman, problem: null });
  const metrics = await (await request.get("/metrics")).text();
  const labels = `runtime="${runtime}",internal="${String(podman)}"`;
  expect(metricValue(metrics, "aceswarm_engines_network_setting_wrong", labels)).toBe(0);
  await openApp(page);
  // The summary is written from the first snapshot, which also decides on the warning.
  await expect(page.locator("#summary")).not.toBeEmpty();
  await expect(page.locator("#setup-problem")).toBeHidden();
});

// The page gets the snapshots of a controller that found the setting wrong.
test("the UI warns above the streams while the engines network setting is wrong", async ({ page, request }) => {
  const problem =
    "Ace Swarm runs on Podman, but its engines network is not internal. Set ACESWARM_ENGINES_INTERNAL=true in .env.";
  const current = async (): Promise<Snapshot> => ({
    ...(await snapshot(request)),
    enginesNetwork: { runtime: "podman", internal: false, problem },
  });
  await page.route("**/api/snapshot", async (route) => {
    await route.fulfill({ json: await current() });
  });
  await page.route("**/api/events", async (route) => {
    await route.fulfill({
      contentType: "text/event-stream",
      body: `retry: 1000\nevent: snapshot\ndata: ${JSON.stringify(await current())}\n\n`,
    });
  });
  await openApp(page);
  const warning = page.getByRole("alert").filter({ hasText: "The engines network setting doesn't suit Podman" });
  await expect(warning).toBeVisible();
  await expect(warning).toContainText(problem);
  // Above the streams, whatever streams there are.
  const [warningBox, gridBox] = [await warning.boundingBox(), await page.locator("#grid").boundingBox()];
  expect(warningBox!.y + warningBox!.height).toBeLessThanOrEqual(gridBox!.y);
});
