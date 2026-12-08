import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { ActivityMode, StreamView } from "../../packages/shared/src/api-types.ts";
import {
  addStream,
  engineContainers,
  metricValue,
  openApp,
  reportedEngines,
  resetStack,
  setMode,
  sharedEngineContainers,
  snapshot,
  stackEngines,
  stackUp,
  streamById,
  waitForPlaying,
  waitForSteadyPlaying,
  watchStream,
} from "./helpers.ts";
import { broadcasts, setBroadcastBlocked, setDirectPathBlocked, type Broadcast } from "./mesh.ts";

/**
 * Modes. In Normal, two streams that nobody watches share one engine on the direct path: a
 * failing stream leaves it alone, and a stream someone opens moves to an engine of its own, and
 * back a minute after they leave. Hyperactive mode, turned on in the Settings dialog, gives every
 * stream an engine of its own. ALLOW_HYPERACTIVE_MODE=false turns it off and keeps it off, and
 * HIPERACTIVE_TIMEOUT ends it by itself. The other stream keeps its picture throughout. Then
 * NORMAL_TIMEOUT puts AceSwarm to sleep: every engine goes, the page shows the sleeping screen,
 * and its Wake up button or a player outside the page wakes it up. See e2e/README.md.
 */
test.describe.configure({ mode: "serial" });

const bc: Broadcast[] = [];
/** Filled in by the first test; the tests share these two streams. */
const run = { watched: "", bystander: "", restarted: false };

test.beforeAll(async ({ request }) => {
  setDirectPathBlocked(false);
  await resetStack(request);
  bc.push(...(await broadcasts(2)));
});

test.afterAll(async ({ request }) => {
  for (const broadcast of bc) {
    setBroadcastBlocked(broadcast, false);
  }
  if (!run.restarted) {
    return;
  }
  await stackUp();
  await controllerIsUp(request);
});

async function controllerIsUp(request: APIRequestContext): Promise<void> {
  await expect
    .poll(async () => (await request.get("/healthz").catch(() => undefined))?.ok(), { timeout: 60_000 })
    .toBe(true);
}

async function stream(request: APIRequestContext, id: string): Promise<StreamView> {
  const view = await streamById(request, id);
  if (view === undefined) {
    throw new Error(`stream ${id} disappeared`);
  }
  return view;
}

/** The engine a stream plays from, by name ("" while it has none). */
async function engineOf(request: APIRequestContext, id: string): Promise<string> {
  return (await streamById(request, id))?.engine?.name ?? "";
}

/** Whether both streams play from a shared engine. */
async function bothShared(request: APIRequestContext): Promise<boolean> {
  const streams = await Promise.all([stream(request, run.watched), stream(request, run.bystander)]);
  return streams.every((view) => view.engine?.shared === true);
}

/**
 * Polls until `done` holds, checking all the while that the bystander keeps playing: it must
 * never stall, recover or lose its picture.
 */
async function whileBystanderPlays(
  request: APIRequestContext,
  done: () => Promise<boolean>,
  timeout: number,
): Promise<void> {
  const before = await stream(request, run.bystander);
  const deadline = Date.now() + timeout;
  while (!(await done())) {
    expect(Date.now(), "timed out").toBeLessThan(deadline);
    const bystander = await stream(request, run.bystander);
    expect(bystander.state, bystander.message ?? "").toBe("playing");
    expect(bystander.recoveries).toBe(before.recoveries);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/** Opens the first stream in the full screen player, as a viewer would. */
async function watch(page: Page): Promise<void> {
  await openApp(page);
  await page.locator(".tile", { hasText: "Watched" }).click();
  await expect(page.getByRole("dialog", { name: "Player" })).toBeVisible();
}

async function metrics(request: APIRequestContext): Promise<string> {
  const response = await request.get("/metrics");
  expect(response.ok()).toBe(true);
  return await response.text();
}

/** How many times the mode changed so, by the controller's count (0 when it has none). */
function modeChanges(text: string, from: ActivityMode, to: ActivityMode, reason: string): number {
  // The labels in any order: the registry adds a service label of its own.
  const labels = `(?=[^}]*from="${from}")(?=[^}]*to="${to}")(?=[^}]*reason="${reason}")`;
  return metricValue(text, "aceswarm_mode_changes_total", labels) ?? 0;
}

/** The Settings dialog, opened from the rail. */
async function openSettings(page: Page): Promise<ReturnType<Page["getByRole"]>> {
  await openApp(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("Normal mode moves the streams nobody watches onto one engine per path", async ({ request }) => {
  const watched = await addStream(request, bc[0]!.infohash, "Watched");
  const bystander = await addStream(request, bc[1]!.infohash, "Bystander");
  run.watched = watched.id;
  run.bystander = bystander.id;
  await waitForPlaying(request, watched.id);
  const before = await waitForSteadyPlaying(request, bystander.id);
  // Hyperactive mode, from resetStack: an engine of its own each.
  expect(before.engine?.shared).toBe(false);
  expect(engineContainers(watched.id)).toHaveLength(1);
  const changed = modeChanges(await metrics(request), "hyperactive", "normal", "asked");

  await setMode(request, "normal");
  expect((await snapshot(request)).mode).toEqual({ mode: "normal", hyperactiveAllowed: true });

  // Each stream moves make-before-break: the bystander never stops playing, and the moves aren't
  // recoveries.
  await whileBystanderPlays(request, () => bothShared(request), 240_000);
  const [engine] = sharedEngineContainers();
  expect(sharedEngineContainers()).toEqual([engine]);
  expect(await engineOf(request, watched.id)).toBe(engine);
  expect(await engineOf(request, bystander.id)).toBe(engine);
  // Their own engines are gone, and so are their standbys: there are none to have with one path.
  await expect.poll(() => [...engineContainers(watched.id), ...engineContainers(bystander.id)]).toEqual([]);
  // The dashboard's "Engines running" counts the shared engine, once.
  await expect.poll(() => reportedEngines(request)).toEqual({ own: 0, shared: 1 });
  await waitForPlaying(request, watched.id);

  const text = await metrics(request);
  expect(metricValue(text, "aceswarm_mode", 'mode="normal"')).toBe(1);
  expect(metricValue(text, "aceswarm_mode", 'mode="hyperactive"')).toBe(0);
  expect(modeChanges(text, "hyperactive", "normal", "asked")).toBe(changed + 1);
});

test("one stream failing restarts only its own session, not the shared engine", async ({ request }) => {
  // Three recovery steps of about a startup grace each, then playing again.
  test.setTimeout(600_000);
  const engine = await engineOf(request, run.watched);
  const before = await stream(request, run.watched);
  // Cut the watched stream's broadcast off while nobody watches it: it is a stream like any other.
  setBroadcastBlocked(bc[0]!, true);
  try {
    await whileBystanderPlays(
      request,
      async () => (await stream(request, run.watched)).recoveries >= before.recoveries + 3,
      240_000,
    );
    // Three steps of its ladder, the third of which would restart its own engine.
    expect(sharedEngineContainers()).toEqual([engine]);
    expect(await engineOf(request, run.bystander)).toBe(engine);
    expect(await metrics(request)).not.toContain("aceswarm_shared_engine_restarts_total{");
  } finally {
    setBroadcastBlocked(bc[0]!, false);
  }
  await waitForPlaying(request, run.watched, 240_000);
  expect(await engineOf(request, run.watched)).toBe(engine);
});

test("counts the player as a viewer, with a throwaway id", async ({ page, request }) => {
  await watch(page);
  await expect.poll(async () => (await stream(request, run.watched)).viewers).toBe(1);
  expect((await stream(request, run.bystander)).viewers).toBe(0);
  const viewers = (await (await request.get("/api/viewers")).json()) as { viewer: string; stream: string }[];
  expect(viewers).toHaveLength(1);
  expect(viewers[0]?.stream).toBe(run.watched);
  expect(viewers[0]?.viewer).toMatch(/^[0-9a-f]{16}$/);
  expect(await metrics(request)).toMatch(
    new RegExp(
      String.raw`aceswarm_viewer_watching\{viewer="${viewers[0]!.viewer}",device="[^"]+",stream="${run.watched}"[^}]*\} 1`,
    ),
  );
  // Nothing is stored in the browser: a new visit is a new viewer.
  expect(await page.context().cookies()).toEqual([]);
  expect(await page.evaluate<number>("localStorage.length + sessionStorage.length")).toBe(0);
  await page.reload();
  await page.locator(".tile", { hasText: "Watched" }).click();
  const ids = async () =>
    ((await (await request.get("/api/viewers")).json()) as { viewer: string }[]).map(({ viewer }) => viewer);
  await expect.poll(ids).toHaveLength(1);
  expect(await ids()).not.toContain(viewers[0]!.viewer);

  // Closing the player stops counting the viewer right away.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Player" })).toBeHidden();
  await expect.poll(async () => (await stream(request, run.watched)).viewers).toBe(0);
});

test("a stream someone watches moves to an engine of its own, and back to the shared engine a minute after they leave", async ({
  page,
  request,
}) => {
  test.setTimeout(480_000);
  const shared = await engineOf(request, run.bystander);
  expect(sharedEngineContainers()).toEqual([shared]);
  const before = await waitForPlaying(request, run.watched);
  await watch(page);
  await expect.poll(async () => (await stream(request, run.watched)).viewers).toBe(1);

  // It moves make-before-break: it plays all along, without a recovery, while the bystander stays
  // on the shared engine.
  await whileBystanderPlays(
    request,
    async () => {
      const view = await stream(request, run.watched);
      expect(view.recoveries).toBe(before.recoveries);
      return view.engine?.shared === false && view.state === "playing";
    },
    240_000,
  );
  const [own] = engineContainers(run.watched);
  expect(own).toBeDefined();
  expect(await engineOf(request, run.watched)).toBe(own);
  expect(await engineOf(request, run.bystander)).toBe(shared);
  await expect.poll(() => reportedEngines(request)).toEqual({ own: 1, shared: 1 });

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Player" })).toBeHidden();
  await expect.poll(async () => (await stream(request, run.watched)).viewers).toBe(0);
  const left = Date.now();
  // It stays on its own engine for a minute after its last viewer left, so someone who opens it
  // again finds it there.
  await whileBystanderPlays(request, () => Promise.resolve(Date.now() - left > 40_000), 60_000);
  expect(await engineOf(request, run.watched)).toBe(own);
  await whileBystanderPlays(request, async () => (await stream(request, run.watched)).engine?.shared === true, 180_000);
  expect(Date.now() - left).toBeGreaterThan(55_000);
  expect(await engineOf(request, run.watched)).toBe(shared);
  await expect.poll(() => engineContainers(run.watched), { timeout: 60_000 }).toEqual([]);
  const after = await waitForPlaying(request, run.watched);
  expect(after.recoveries).toBe(before.recoveries);
});

test("Hyperactive mode, turned on in the Settings dialog, gives every stream an engine of its own", async ({
  page,
  request,
}) => {
  const changed = modeChanges(await metrics(request), "normal", "hyperactive", "asked");
  const dialog = await openSettings(page);
  // The last setting: a button that turns it on, and nothing that turns it off.
  const turnOn = dialog.getByRole("button", { name: "Hyperactive mode Turn on", exact: true });
  const on = dialog.getByRole("button", { name: "Hyperactive mode On", exact: true });
  const hint = dialog.locator("#hyperactive-hint");
  await expect(turnOn).toBeVisible();
  await expect(turnOn).not.toHaveAttribute("aria-disabled");
  await expect(hint).toContainText("Off: a stream someone watches has an engine of its own");
  await expect(dialog.locator(".setting").last()).toContainText("Hyperactive mode");

  await turnOn.click();
  await expect(page.getByRole("status").filter({ hasText: "Hyperactive mode is on" })).toBeVisible();
  await expect(on).toBeVisible();
  await expect(on).toHaveClass(/\bon\b/);
  await expect(hint).toContainText("On: every stream has an engine of its own");
  expect((await snapshot(request)).mode).toEqual({ mode: "hyperactive", hyperactiveAllowed: true });

  // Both streams move to engines of their own, make-before-break, and the shared engine goes at
  // once: nothing comes back to it in Hyperactive mode.
  await whileBystanderPlays(
    request,
    () => Promise.resolve(engineContainers(run.watched).length === 1 && engineContainers(run.bystander).length === 1),
    240_000,
  );
  await expect.poll(() => sharedEngineContainers(), { timeout: 120_000 }).toEqual([]);
  for (const id of [run.watched, run.bystander]) {
    const view = await waitForPlaying(request, id);
    expect(view.engine).toEqual({ name: engineContainers(id)[0], shared: false });
  }
  await expect.poll(() => reportedEngines(request)).toEqual({ own: 2, shared: 0 });

  // Pressed again, it stays on and starts its time over: the mode doesn't change.
  await on.click();
  await expect(page.getByRole("status").filter({ hasText: "Hyperactive mode is on" }).first()).toBeVisible();
  const text = await metrics(request);
  expect(modeChanges(text, "normal", "hyperactive", "asked")).toBe(changed + 1);
  expect(metricValue(text, "aceswarm_mode", 'mode="hyperactive"')).toBe(1);
});

test("with ALLOW_HYPERACTIVE_MODE=false, Hyperactive mode ends when the controller starts, and nothing can turn it on", async ({
  page,
  request,
}) => {
  test.setTimeout(480_000);
  run.restarted = true;
  // As an edit of .env and `docker compose up -d` do: compose recreates the controller alone, and
  // it takes the streams over. A shorter VIEWER_PING_SECONDS shortens the wait below.
  await stackUp({ ALLOW_HYPERACTIVE_MODE: "false", VIEWER_PING_SECONDS: "10" });
  await controllerIsUp(request);
  await expect
    .poll(async () => (await snapshot(request)).mode, { timeout: 30_000 })
    .toEqual({ mode: "normal", hyperactiveAllowed: false });
  // A new run of the controller counts from 0.
  expect(modeChanges(await metrics(request), "hyperactive", "normal", "not-allowed")).toBe(1);
  // The new run takes the streams over on their own engines, so the picture goes on, and gives
  // their viewers, if they had any, two and a half times VIEWER_PING_SECONDS (25 s here) to report
  // again. Nobody does, so then they move to the shared engine, make-before-break.
  await waitForPlaying(request, run.bystander);
  await whileBystanderPlays(request, () => bothShared(request), 240_000);

  const refused = await request.patch("/api/settings", { data: { mode: "hyperactive" } });
  expect(refused.status()).toBe(403);
  expect(await refused.text()).toContain("ALLOW_HYPERACTIVE_MODE");

  // The button is greyed out, says why, and a press changes nothing.
  const dialog = await openSettings(page);
  const button = dialog.getByRole("button", { name: "Hyperactive mode Turn on", exact: true });
  const tip = dialog.locator("#hyperactive-tip");
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(button).toHaveAccessibleDescription(/turned off on this server/);
  await expect(tip).toBeHidden();
  await button.hover();
  await expect(tip).toBeVisible();
  await expect(tip).toHaveText("Hyperactive mode is turned off on this server (ALLOW_HYPERACTIVE_MODE in its .env).");
  // Playwright waits for a control marked aria-disabled to be enabled before it clicks; a person doesn't.
  await button.click({ force: true });
  await expect(button).toHaveText("Turn on");
  expect((await snapshot(request)).mode.mode).toBe("normal");
});

test("Hyperactive mode ends by itself after HIPERACTIVE_TIMEOUT, and the streams share again", async ({
  page,
  request,
}) => {
  test.setTimeout(480_000);
  // Half a minute. The variable takes minutes, and fractions of one.
  await stackUp({ HIPERACTIVE_TIMEOUT: "0.5" });
  await controllerIsUp(request);
  await expect
    .poll(async () => (await snapshot(request)).mode, { timeout: 30_000 })
    .toEqual({ mode: "normal", hyperactiveAllowed: true });
  await waitForPlaying(request, run.bystander);

  const dialog = await openSettings(page);
  await dialog.getByRole("button", { name: "Hyperactive mode Turn on", exact: true }).click();
  const on = dialog.getByRole("button", { name: "Hyperactive mode On", exact: true });
  await expect(on).toBeVisible();
  const pressed = Date.now();
  // Nothing says when it ends: the dialog shows it on, as long as it is.
  await expect(dialog.locator("#hyperactive-hint")).not.toContainText("minute");

  // It ends 30 s after the press (the controller looks every 5 s), and the dialog follows.
  await expect
    .poll(async () => (await snapshot(request)).mode.mode, { timeout: 90_000, intervals: [1000] })
    .toBe("normal");
  expect(Date.now() - pressed).toBeGreaterThan(25_000);
  await expect(dialog.getByRole("button", { name: "Hyperactive mode Turn on", exact: true })).toBeVisible();
  const text = await metrics(request);
  expect(modeChanges(text, "normal", "hyperactive", "asked")).toBe(1);
  expect(modeChanges(text, "hyperactive", "normal", "timeout")).toBe(1);

  // Whatever moved meanwhile, both streams end on the shared engine, and the bystander plays on.
  await whileBystanderPlays(request, () => bothShared(request), 300_000);
  await expect.poll(() => sharedEngineContainers(), { timeout: 60_000 }).toHaveLength(1);
  await expect
    .poll(() => [...engineContainers(run.watched), ...engineContainers(run.bystander)], { timeout: 120_000 })
    .toEqual([]);
});

/** The mode, as the snapshot says. */
async function modeNow(request: APIRequestContext): Promise<ActivityMode> {
  return (await snapshot(request)).mode.mode;
}

test("with NORMAL_TIMEOUT, AceSwarm falls asleep once nobody watches, and wakes up from the page or for a player outside it", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  // Half a minute with nobody watching, counted from the controller's start, which comes after this.
  const started = Date.now();
  await stackUp({ NORMAL_TIMEOUT: "0.5" });
  await controllerIsUp(request);
  await expect.poll(() => modeNow(request), { timeout: 120_000, intervals: [1000] }).toBe("asleep");
  expect(Date.now() - started).toBeGreaterThanOrEqual(29_000);
  // Every engine goes, the shared one too, and the streams stay enabled, stopped.
  await expect.poll(() => stackEngines(), { timeout: 120_000, intervals: [2000] }).toEqual([]);
  for (const id of [run.watched, run.bystander]) {
    expect(await stream(request, id)).toMatchObject({ enabled: true, state: "stopped", engine: null });
  }
  expect(modeChanges(await metrics(request), "normal", "asleep", "timeout")).toBe(1);

  // The playlist of every stream for IPTV apps doesn't wake it up, and the API can't put it to sleep.
  expect((await request.get("/iptv.m3u8")).ok()).toBe(true);
  expect((await request.patch("/api/settings", { data: { mode: "asleep" } })).status()).toBe(400);
  expect(await modeNow(request)).toBe("asleep");

  // The page shows only the sleeping screen, with its one button, which has the focus.
  await openApp(page);
  const screen = page.getByRole("dialog", { name: "Ace Swarm is asleep" });
  await expect(screen).toBeVisible();
  await expect(screen).toContainText("may take 2–3 minutes to show images");
  const wake = screen.getByRole("button", { name: "Wake up" });
  await expect(wake).toBeFocused();
  await expect(screen.getByRole("button")).toHaveCount(1);
  // Back and the arrows don't take it away.
  for (const key of ["Escape", "Backspace", "ArrowLeft", "ArrowDown"]) {
    await page.keyboard.press(key);
    await expect(screen).toBeVisible();
    await expect(wake).toBeFocused();
  }
  // Someone watches as soon as it is awake, which keeps it so.
  await page.keyboard.press("Enter");
  await expect(screen).toBeHidden({ timeout: 15_000 });
  expect(await modeNow(request)).toBe("normal");
  const watching = await watchStream(request, run.watched);
  try {
    await waitForPlaying(request, run.watched, 240_000);
    // The other plays too, so that its run is quick to go when AceSwarm falls asleep again, from
    // the shared engine, as nobody watches it.
    await waitForPlaying(request, run.bystander, 240_000);
    expect((await stream(request, run.bystander)).engine?.shared).toBe(true);
  } finally {
    await watching.stop();
  }
  expect(modeChanges(await metrics(request), "asleep", "normal", "asked")).toBe(1);

  // Nobody watches: half a minute after the viewer left it sleeps again, and a player outside the page
  // that asks for a stream's playlist wakes it up. It gets the playlist, with the waiting picture
  // until the stream plays.
  await expect.poll(() => modeNow(request), { timeout: 150_000, intervals: [1000] }).toBe("asleep");
  const playlist = await request.get(`/hls/${run.bystander}/external/index.m3u8`, {
    headers: { "user-agent": "VLC/3.0.20 LibVLC/3.0.20" },
  });
  expect(playlist.ok()).toBe(true);
  expect(await playlist.text()).toContain("#EXTM3U");
  expect(await modeNow(request)).toBe("normal");
  // The player counts as a viewer of its stream (for 30 s after its last request), which starts
  // again in full: on an engine of its own, where it shared before.
  expect((await stream(request, run.bystander)).viewers).toBe(1);
  expect(modeChanges(await metrics(request), "asleep", "normal", "external-player")).toBe(1);
  await expect.poll(() => engineContainers(run.bystander).length, { timeout: 60_000 }).toBeGreaterThan(0);
});
