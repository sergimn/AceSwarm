import { expect, test } from "@playwright/test";
import {
  compose,
  docker,
  engineContainers,
  enginePlace,
  engineRunsCounted,
  engineRunsEnded,
  iptvPlaylist,
  metricValue,
  openApp,
  pasteStream,
  resetStack,
  snapshot,
  streamById,
  waitForInfohash,
  waitForPlaying,
  type EngineRunEnded,
} from "./helpers.ts";
import { broadcasts, MESH, type Broadcast } from "./mesh.ts";

test.describe.configure({ mode: "serial" });

/** The broadcasts on the broadcast runner; each test plays its own. */
const bc: Broadcast[] = [];
/**
 * What the metrics say the first broadcast's stream uploaded before this file adds it: a stream has
 * its ID from its broadcast, so its counts go on from those of the files before.
 */
const uploaded = { before: 0 };

test.beforeAll(async ({ request }) => {
  await resetStack(request);
  bc.push(...(await broadcasts(3)));
  uploaded.before =
    metricValue(
      await (await request.get("/metrics")).text(),
      "aceswarm_stream_session_bytes_total",
      `stream="${bc[0]!.infohash.slice(0, 10)}",direction="up"`,
    ) ?? 0;
});

test("adds a stream by its acestream:// link from the UI and shows its live stats", async ({ page, request }) => {
  const { contentId, infohash } = bc[0]!;
  await openApp(page);
  await expect(page.locator("#empty")).toBeVisible();

  await page.getByRole("button", { name: "Add a stream" }).click();
  const dialog = page.getByRole("dialog", { name: "Add stream" });
  await dialog.getByLabel("Acestream ID or infohash").fill(`acestream://${contentId}`);
  await dialog.getByLabel("Name").fill("Test pattern");
  await dialog.getByRole("button", { name: "Add stream" }).click();
  await expect(dialog).toBeHidden();

  const tile = page.locator(".tile", { hasText: "Test pattern" });
  await expect(tile).toBeVisible();
  await expect(tile).toHaveAttribute("data-state", "playing", { timeout: 180_000 });

  // Stats show on hover (and on focus with a remote).
  await tile.hover();
  const stats = tile.locator(".tile-stats");
  await expect(stats).toBeVisible();
  await expect(stats.locator(".stat", { hasText: "Freshness" })).toContainText("Now");
  await expect(stats.locator(".stat", { hasText: "Peers" })).toContainText(/[1-9]\d* (sending|connected)/);
  // The broadcast runner is the peer, placed in Spain (GEOIP_STATIC in e2e/compose.e2e.yaml).
  await expect(stats.locator(".country-code")).toHaveText(["ES"]);
  await expect(stats.locator(".fi.fi-es")).toBeAttached();
  await expect(stats.locator(".stat", { hasText: "Download" })).toContainText(/KiB\/s|MiB\/s/);

  // The link carries a content ID. The stream is known by its infohash alone, which an engine looked
  // up, together with the transport file.
  const { streams } = await snapshot(request);
  expect(streams).toHaveLength(1);
  expect(streams[0]).toMatchObject({ id: infohash.slice(0, 10), infohash, name: "Test pattern" });
  expect(streams[0]?.transportFileKeptAt).not.toBeNull();
  // The player's stats window says the stream's ID, the one its metrics have.
  await tile.click();
  const player = page.getByRole("dialog", { name: "Player" });
  await expect(player.locator('.player-stat[data-stat="id"] dd')).toHaveText(infohash.slice(0, 10));
  await player.getByRole("button", { name: "Back" }).click();
  await expect(player).toBeHidden();
  const metrics = await (await request.get("/metrics")).text();
  expect(metrics).toMatch(
    new RegExp(`^aceswarm_stream_info{[^}]*stream="${infohash.slice(0, 10)}"[^}]*infohash="${infohash}"`, "m"),
  );
  expect(metrics).not.toContain(contentId.slice(0, 10));
});

test("shows ages by the controller's clock when the browser's clock is wrong", async ({ page }) => {
  // A TV whose clock is 5 minutes fast, as one whose time was never set can be: measured against
  // it, every frame would be minutes old.
  await page.addInitScript(() => {
    const real = Date.now.bind(Date);
    Date.now = () => real() + 5 * 60_000;
  });
  await openApp(page);
  // The page's clock really is that far off the controller's.
  const skewMs = await page.evaluate(async () => {
    const generatedAt = ((await (await fetch("/api/snapshot")).json()) as { generatedAt: string }).generatedAt;
    return Date.now() - Date.parse(generatedAt);
  });
  expect(skewMs).toBeGreaterThan(4 * 60_000);

  const tile = page.locator(".tile", { hasText: "Test pattern" });
  await expect(tile).toHaveAttribute("data-state", "playing", { timeout: 60_000 });
  await tile.hover();
  const age = tile.locator(".stat", { hasText: "Freshness" }).locator(".stat-value");
  await expect(age).toHaveText("Now");
  await expect(age).toHaveClass(/\bfresh\b/);

  // The player's "Last frame" is measured on the same clock.
  await tile.click();
  const player = page.getByRole("dialog", { name: "Player" });
  await expect(player.locator('.player-stat[data-stat="last-frame"] dd')).toHaveText("Now");
  await player.getByRole("button", { name: "Back" }).click();
  await expect(player).toBeHidden();
});

test("says when it hears nothing from the controller, and recovers when it does again", async ({ page }) => {
  // Every connection to the event stream is refused, as a reverse proxy does while the controller
  // restarts: the browser gives up on the stream for good, and the page opens new ones.
  await page.route("**/api/events", (route) => route.fulfill({ status: 502, body: "bad gateway" }));
  await openApp(page);
  const tile = page.locator(".tile", { hasText: "Test pattern" });
  await expect(tile).toHaveAttribute("data-state", "playing", { timeout: 60_000 });
  await tile.hover();
  const age = tile.locator(".stat", { hasText: "Freshness" }).locator(".stat-value");
  await expect(age).toHaveText("Now");

  // No snapshot follows the first: after a few seconds what the page shows is old, and it says so.
  await expect(page.locator("body")).toHaveAttribute("data-stale", "", { timeout: 30_000 });
  await expect(page.locator("#connection")).toHaveText(/^Reconnecting… last update \d+s ago$/);
  await expect(age).toHaveText(/^\d+s ago$/);
  await expect(age).not.toHaveClass(/\bfresh\b/);

  // The player covers the top bar, so it says so too, and its overlay stays up: it would fade after
  // 4 s, which leaves a frozen picture with no cue.
  await tile.click();
  const player = page.getByRole("dialog", { name: "Player" });
  await expect(player.locator(".player-connection")).toHaveText(/^Reconnecting… last update \d+s ago$/);
  // Its clock shows too, whether or not the browser let it enter full screen.
  await expect(player.locator(".player-clock")).toHaveText(/^\d\d:\d\d$/);
  await page.waitForTimeout(5500);
  await expect(player).toHaveClass(/\bshow-overlay\b/);
  await player.getByRole("button", { name: "Back" }).click();
  await expect(player).toBeHidden();

  // Once the controller answers again, a new event stream opens by itself.
  await page.unroute("**/api/events");
  await expect(page.locator("body")).not.toHaveAttribute("data-stale", "", { timeout: 30_000 });
  await expect(page.locator("#connection")).toHaveText("Live");
  await expect(age).toHaveText("Now");
});

test("exports the engine's place, its memory cache cap and estimated use, and the peers it uploads to", async ({
  request,
}) => {
  const stream = (await snapshot(request)).streams.find((candidate) => candidate.infohash === bc[0]!.infohash);
  expect(stream).toBeDefined();
  const value = async (series: string): Promise<number | undefined> => {
    const text = await (await request.get("/metrics")).text();
    const match = new RegExp(String.raw`^${series} (\S+)$`, "m").exec(text);
    return match === null ? undefined : Number(match[1]);
  };
  // Prometheus adds labels of its own, such as service.
  const engine = String.raw`\{stream="${stream!.id}",engine="[^"]+"[^}]*\}`;
  // The default ENGINE_MEMORY_CACHE_MB (128).
  await expect
    .poll(() => value(`aceswarm_engine_memory_cache_limit_bytes${engine}`), { timeout: 60_000 })
    .toBe(128 * 1024 * 1024);
  // The engine the stream plays from says so, with its network path, whatever its container is called.
  const playing = String.raw`\{stream="${stream!.id}",engine="[^"]+",role="playing",path="[^"]+"[^}]*\}`;
  await expect.poll(() => value(`aceswarm_engine_memory_bytes${playing}`), { timeout: 60_000 }).toBeGreaterThan(0);
  const cache = await value(`aceswarm_engine_memory_cache_bytes${engine}`);
  expect(cache).toBeGreaterThanOrEqual(0);
  expect(cache).toBeLessThanOrEqual(128 * 1024 * 1024);
  // The broadcast runner is the only peer and needs nothing from us, so the engine reports no upload
  // and no peer counts as uploading, in any of six gateway samples in a row soon after playback
  // starts. The gateway alone sometimes counted the engine's other traffic to it as an upload.
  const uploading = String.raw`aceswarm_stream_peers\{stream="${stream!.id}",kind="uploading"[^}]*\}`;
  await expect.poll(() => value(uploading)).toBeDefined();
  for (let sample = 0; sample < 6; sample++) {
    const count = await value(uploading);
    if (count !== 0) {
      // Which remote it was: the gateway's connections of the engine, with their byte counters.
      await test
        .info()
        .attach("gateway flows of the engine", { body: engineFlows(stream!.id), contentType: "text/plain" });
    }
    expect(count, `sample ${String(sample)}`).toBe(0);
    expect((await streamById(request, stream!.id))?.uploadKBps, `sample ${String(sample)}`).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
});

test("exports what the engine exchanged with the broadcast runner, by its address, under the engine's place", async ({
  request,
}) => {
  const stream = (await snapshot(request)).streams.find((candidate) => candidate.infohash === bc[0]!.infohash);
  expect(stream).toBeDefined();
  // The broadcast runner is the engine's peer, placed in Spain (GEOIP_STATIC in e2e/compose.e2e.yaml).
  // Its series carry the labels of the engine the stream plays from.
  const peer = [
    `stream="${stream!.id}"`,
    'engine="[^"]+"',
    'role="playing"',
    'path="[^"]+"',
    `peer="${MESH.source.replaceAll(".", String.raw`\.`)}"`,
    'country="ES"',
    'direction="down"',
  ].join(",");
  const value = async (name: string): Promise<number | undefined> =>
    metricValue(await (await request.get("/metrics")).text(), name, peer);
  const attachFlows = async (): Promise<void> => {
    await test
      .info()
      .attach("gateway flows of the engine", { body: engineFlows(stream!.id), contentType: "text/plain" });
  };

  // What the peer sent the engine since the controller first saw the two together, which a scrape
  // does, this one at the latest: the count starts at zero then, and the stream plays, so it is
  // megabytes within seconds.
  try {
    await expect
      .poll(() => value("aceswarm_engine_peer_bytes_total"), { timeout: 60_000 })
      .toBeGreaterThan(1024 * 1024);
    // It goes on, and only up: the gateway counts every few seconds, and the controller asks it as often.
    const before = await value("aceswarm_engine_peer_bytes_total");
    expect(before).toBeDefined();
    await expect.poll(() => value("aceswarm_engine_peer_bytes_total"), { timeout: 60_000 }).toBeGreaterThan(before!);
    // And how fast, between the gateway's last two samples: there is no value while nothing moves.
    await expect.poll(() => value("aceswarm_engine_peer_speed_bytes"), { timeout: 60_000 }).toBeGreaterThan(0);
  } catch (error) {
    await attachFlows();
    throw error;
  }
});

test("exports what the engine's stats say: how far behind live it serves, its session's status and data, its version", async ({
  page,
  request,
}) => {
  const stream = (await snapshot(request)).streams.find((candidate) => candidate.infohash === bc[0]!.infohash);
  expect(stream).toBeDefined();
  const ofStream = `stream="${stream!.id}"`;
  const metrics = async (): Promise<string> => await (await request.get("/metrics")).text();
  const value = async (name: string, labels = ofStream): Promise<number | undefined> =>
    metricValue(await metrics(), name, labels);

  // The engine serves the live broadcast close to its edge: seconds behind, far from the stale threshold.
  // The value the poll saw: a later read could come while the engine buffers for a moment, without one.
  const behind: { seconds?: number | undefined } = {};
  await expect
    .poll(
      async () => {
        behind.seconds = await value("aceswarm_stream_live_edge_behind_seconds");
        return behind.seconds;
      },
      { timeout: 60_000 },
    )
    .toBeDefined();
  expect(behind.seconds).toBeGreaterThanOrEqual(0);
  expect(behind.seconds).toBeLessThan(60);

  // It downloads, as its engine says, and what its session downloaded keeps growing. The broadcast
  // runner, its only peer, needs nothing from it: nothing is uploaded.
  await expect.poll(() => value("aceswarm_stream_engine_status", `${ofStream},status="dl"`)).toBe(1);
  await expect.poll(async () => (await streamById(request, stream!.id))?.engineStatus).toBe("dl");
  const down = `${ofStream},direction="down"`;
  await expect.poll(() => value("aceswarm_stream_session_bytes_total", down)).toBeGreaterThan(1024 * 1024);
  const before = await value("aceswarm_stream_session_bytes_total", down);
  await expect
    .poll(() => value("aceswarm_stream_session_bytes_total", down), { timeout: 60_000 })
    .toBeGreaterThan(before!);
  expect(await value("aceswarm_stream_session_bytes_total", `${ofStream},direction="up"`)).toBe(uploaded.before);

  // The engine it plays from said its version when it became ready.
  const info = new RegExp(
    String.raw`^aceswarm_engine_info\{${ofStream},engine="[^"]+",role="playing",path="[^"]+",version="\d+\.\d+\.\d+",platform="[^"]*"[^}]*\} 1$`,
    "m",
  );
  await expect.poll(async () => info.test(await metrics()), { timeout: 60_000 }).toBe(true);

  // The player says how far behind live, in its stats window.
  await openApp(page);
  await page.locator(".tile", { hasText: stream!.name }).click();
  const player = page.getByRole("dialog", { name: "Player" });
  await expect(player.locator('.player-stat[data-stat="behind"] dd')).toHaveText(/^(?:\d+s|\d+m \d+s)$/);
  await player.getByRole("button", { name: "Back" }).click();
  await expect(player).toBeHidden();
});

/** The gateway's tracked connections of the stream's engines, as `conntrack -L` prints them. */
function engineFlows(streamId: string): string {
  const ips = engineContainers(streamId).map((name) =>
    docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", name).trim(),
  );
  const flows = compose("exec", "-T", "netgw", "conntrack", "-L");
  const lines = flows.split("\n").filter((line) => ips.some((ip) => ip !== "" && line.includes(`src=${ip} `)));
  return `engines: ${ips.join(", ")}\n${lines.join("\n")}\n`;
}

test("finds the infohash of a bare value, and takes a magnet link's as it is", async ({ page, request }) => {
  // A bare value doesn't say whether it is a content ID: an engine is asked first. This one was the
  // infohash all along, so the stream keeps its ID.
  const bare = await pasteStream(request, bc[1]!.infohash);
  expect(bare).toMatchObject({ id: bc[1]!.infohash.slice(0, 10), infohash: null });
  await waitForInfohash(request, bc[1]!.infohash);
  await waitForPlaying(request, bare.id);

  // A magnet link says what it is up front.
  const magnet = await pasteStream(request, `magnet:?xt=urn:btih:${bc[2]!.infohash}&dn=test`);
  expect(magnet).toMatchObject({ id: bc[2]!.infohash.slice(0, 10), infohash: bc[2]!.infohash });
  await waitForPlaying(request, magnet.id);

  // Added without a name, each takes its broadcast's own title.
  for (const [stream, broadcast] of [
    [bare, bc[1]!],
    [magnet, bc[2]!],
  ] as const) {
    expect(stream.name).toBe(`Stream ${stream.id.slice(0, 6)}`);
    await expect
      .poll(async () => (await streamById(request, stream.id))?.name, { timeout: 60_000 })
      .toBe(broadcast.title);
  }

  await openApp(page);
  await page.getByRole("button", { name: "Streams", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Streams" });
  for (const { infohash } of bc) {
    await expect(dialog.locator(".row", { hasText: infohash })).toBeVisible();
  }
});

test("a stream that is in the list already, added by its other ID, says so and goes again", async ({
  page,
  request,
}) => {
  await openApp(page);
  await expect(page.locator(".tile")).toHaveCount(3);
  const again = await pasteStream(request, `acestream://${bc[0]!.contentId}`, "Test pattern again");
  expect(again).toMatchObject({ id: bc[0]!.contentId.slice(0, 10), infohash: null });
  const tile = page.locator(`.tile[data-stream="${again.id}"]`);
  await expect(tile).toContainText('already in the list as "Test pattern"', { timeout: 60_000 });
  // It has no player yet, and no metrics.
  await tile.click();
  await expect(page.getByText("Test pattern again can't play yet")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Player" })).toBeHidden();
  await expect(tile).toBeFocused();
  const metrics = await (await request.get("/metrics")).text();
  expect(metrics).not.toContain(again.id);
  expect(metricValue(metrics, "aceswarm_streams_without_infohash", "")).toBe(1);

  await expect(tile).toBeHidden({ timeout: 60_000 });
  await expect(page.locator(".tile")).toHaveCount(3);
  // The remote goes on from a tile that is still there: the last one, as it was the last.
  await expect(page.locator(".tile").last()).toBeFocused();
  expect((await snapshot(request)).streams.map((stream) => stream.infohash)).toEqual(
    bc.map(({ infohash }) => infohash),
  );
});

test("rejects text that is not a stream ID", async ({ page }) => {
  await openApp(page);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add stream" });
  await dialog.getByLabel("Acestream ID or infohash").fill("not an id");
  await dialog.getByRole("button", { name: "Add stream" }).click();
  await expect(dialog.getByRole("alert")).toContainText("does not look like");
  // Two streams are a list: the dialog says where a list goes, and sends nothing.
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") {
      sent.push(request.url());
    }
  });
  await dialog.getByLabel("Acestream ID or infohash").fill(`${"1".repeat(40)}, ${"2".repeat(40)}`);
  await dialog.getByRole("button", { name: "Add stream" }).click();
  await expect(dialog.getByRole("alert")).toContainText('Turn on "Add several at once"');
  expect(sent).toEqual([]);
});

test("adds a pasted list with the remote: wrong lines stay to correct, known streams are skipped", async ({
  page,
  request,
}) => {
  // Two streams nobody broadcasts. They are added disabled, so none gets an engine: the path's shared
  // engine looks for the infohash of the first one, in vain.
  const fresh = ["1".repeat(40), "2".repeat(40)];
  await openApp(page);
  // Once the page has its streams it has also moved the focus to the first tile, as it does when
  // it opens: from here on the focus is the test's.
  await expect(page.locator(".tile")).toHaveCount(3);
  const add = page.getByRole("button", { name: "Add", exact: true });
  await add.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Add stream" });
  const single = dialog.getByLabel("Acestream ID or infohash");
  await expect(single).toBeFocused();

  // Up from the field is the switch. It swaps the fields for one stream for a box for a list.
  await page.keyboard.press("ArrowUp");
  const several = dialog.getByRole("switch", { name: "Add several at once" });
  await expect(several).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(several).toHaveAttribute("aria-checked", "true");
  await expect(single).toBeHidden();
  await expect(dialog.getByLabel("Name")).toBeHidden();
  await page.keyboard.press("ArrowDown");
  const list = dialog.getByLabel("Acestream IDs or infohashes");
  await expect(list).toBeFocused();
  await page.keyboard.insertText(
    [
      `"acestream://${fresh[0]!}",`,
      // In the list since the first test, as "Test pattern".
      `Known - ${bc[0]!.infohash.toUpperCase()}`,
      "not a stream",
      `magnet:?xt=urn:btih:${fresh[1]!}&dn=x`,
      fresh[0]!,
    ].join("\n"),
  );
  // The dialog says what the list holds before anything is sent.
  await expect(dialog.locator("#add-list-summary")).toHaveText(
    "3 streams found. No Acestream ID or infohash on line 3. 1 line repeats a stream above.",
  );

  // The caret is at the end of the box, so Down leaves it: to the start switch, then to Add.
  await page.keyboard.press("ArrowDown");
  const start = dialog.getByRole("switch", { name: "Start them right away" });
  await expect(start).toBeFocused();
  await expect(start).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Enter");
  await expect(start).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("ArrowDown");
  const sendButton = dialog.getByRole("button", { name: "Add 3 streams" });
  await expect(sendButton).toBeFocused();

  // The request is held back, to look at the dialog while it is out. Nothing can be changed then:
  // the answer rewrites the box. But the focus stays, and a remote still moves through the
  // dialog, also out of the box, which keeps no key now that it can't be edited.
  const held = Promise.withResolvers<undefined>();
  await page.route("**/api/streams/bulk", async (route) => {
    await held.promise;
    await route.continue();
  });
  await page.keyboard.press("Enter");
  await expect(sendButton).toHaveAttribute("aria-busy", "true");
  await expect(sendButton).toBeFocused();
  await expect(list).toHaveJSProperty("readOnly", true);
  // Both switches wait: OK on them changes nothing.
  await page.keyboard.press("ArrowUp");
  await expect(start).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(start).toHaveAttribute("aria-checked", "false");
  // The caret is at the end of the box, where Up would move it if the box could be edited.
  await page.keyboard.press("ArrowUp");
  await expect(list).toBeFocused();
  const sentList = await list.inputValue();
  await page.keyboard.type("x");
  await expect(list).toHaveValue(sentList);
  await page.keyboard.press("ArrowUp");
  await expect(several).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(several).toHaveAttribute("aria-checked", "true");
  // From here on the route lets every request through at once.
  held.resolve(undefined);

  // One line is no stream, so the dialog stays, says what became of each kind of line, and keeps
  // only that line in the box. What it says has the focus: a remote scrolls by moving it.
  const result = dialog.locator(".form-result");
  await expect(result).toBeFocused();
  await expect(result.locator("p")).toHaveText([
    "Added 2 streams, disabled.",
    "1 was already in the list: Test pattern.",
    "1 line repeats a stream above.",
    "1 line has no Acestream ID or infohash. It is still in the box, to correct or remove.",
  ]);
  await expect(list).toHaveValue("not a stream");
  await expect(dialog.locator("#add-list-summary")).toHaveText(
    "0 streams found. No Acestream ID or infohash on line 1.",
  );

  // The two new streams are there, disabled and without an engine; the known one is as it was.
  const { streams } = await snapshot(request);
  expect(streams).toHaveLength(5);
  const added = streams.filter((stream) => fresh.some((id) => id.startsWith(stream.id)));
  // The first may be a content ID, whose infohash no engine finds; the magnet link's is one.
  expect(added.map(({ infohash, enabled, state }) => ({ infohash, enabled, state }))).toEqual([
    { infohash: null, enabled: false, state: "stopped" },
    { infohash: fresh[1], enabled: false, state: "stopped" },
  ]);
  for (const stream of added) {
    expect(engineContainers(stream.id)).toEqual([]);
  }
  expect(streams.find((stream) => stream.infohash === bc[0]!.infohash)).toMatchObject({ name: "Test pattern" });

  // Sent again, the line that is left adds nothing: the dialog says so and stays. On the way to
  // Add is the button that closes the dialog, which says Done now that streams were added.
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("button", { name: "Done" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("button", { name: "Add streams" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText("No line of the list has an Acestream ID or infohash.");
  await expect(dialog.getByRole("button", { name: "Done" })).toBeVisible();

  // Back closes the dialog, and the new tiles are in the grid.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
  await expect(page.locator(".tile")).toHaveCount(5);
  for (const stream of added) {
    await expect(page.locator(`.tile[data-stream="${stream.id}"] .badge`).first()).toHaveText("Disabled");
  }

  // A list pasted into the field for one stream is a list too: the dialog turns into the one for
  // a list. The page pastes it, as the clipboard of a browser under test can't be relied on.
  await add.click();
  await expect(several).toHaveAttribute("aria-checked", "false");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeVisible();
  const pasted = `${fresh[0]!}\n${fresh[1]!}\n`;
  await page.evaluate(`(() => {
    const data = new DataTransfer();
    data.setData("text", ${JSON.stringify(pasted)});
    const paste = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
    document.querySelector("dialog[open] input[name=aceId]").dispatchEvent(paste);
  })()`);
  await expect(several).toHaveAttribute("aria-checked", "true");
  await expect(list).toBeFocused();
  await expect(list).toHaveValue(pasted);
  // Both are in the list by now: nothing is added, and nothing is left in the box to correct.
  await dialog.getByRole("button", { name: "Add 2 streams" }).click();
  await expect(result.locator("p")).toHaveText([
    "No stream was added.",
    `2 were already in the list: Stream ${fresh[0]!.slice(0, 6)} and Stream ${fresh[1]!.slice(0, 6)}.`,
  ]);
  await expect(list).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // The tests after this one find the three streams of the tests before it.
  for (const stream of added) {
    expect((await request.delete(`/api/streams/${stream.id}`)).status()).toBe(204);
  }
});

test("keeps streams and their IDs across a controller restart", async ({ request }) => {
  const before = (await snapshot(request)).streams.map(({ id, infohash, name }) => ({ id, infohash, name }));
  expect(before).toHaveLength(3);

  compose("restart", "controller");
  await expect
    .poll(async () => (await request.get("/healthz").catch(() => undefined))?.ok(), { timeout: 60_000 })
    .toBe(true);

  const after = (await snapshot(request)).streams.map(({ id, infohash, name }) => ({ id, infohash, name }));
  expect(after).toEqual(before);
  for (const stream of after) {
    await waitForPlaying(request, stream.id);
  }
});

test("disables a stream, says how long ago it had video, and plays it again once enabled", async ({
  page,
  request,
}) => {
  const listed = (await snapshot(request)).streams;
  const target = listed.find((stream) => stream.infohash === bc[1]!.infohash);
  expect(target).toBeDefined();
  const id = target!.id;
  // Not the last stream of the list, or the order would be the same with it at the end.
  const reordered = [...listed.filter((stream) => stream.id !== id), target!];
  expect(reordered.map((stream) => stream.id)).not.toEqual(listed.map((stream) => stream.id));
  const playing = await waitForPlaying(request, id);
  expect(playing.lastFrameAt).not.toBeNull();
  expect(playing.path).toBe("direct");

  await openApp(page);
  const expectTiles = async (order: typeof listed) => {
    for (const [index, stream] of order.entries()) {
      await expect(page.locator(".tile").nth(index)).toHaveAttribute("data-stream", stream.id);
    }
  };
  const heading = page.locator("#grid").getByRole("heading", { name: "Disabled" });
  await expectTiles(listed);
  await expect(heading).toBeHidden();
  const streams = page.getByRole("button", { name: "Streams", exact: true });
  await streams.click();
  const list = page.getByRole("dialog", { name: "Streams" });
  const rowIds = list.locator(".row .row-sub");
  const row = list.locator(".row", { hasText: target!.infohash! });
  const restart = row.getByRole("button", { name: "Restart" });
  const disable = row.getByRole("button", { name: "Disable" });
  const enable = row.getByRole("button", { name: "Enable" });
  await expect(restart).toBeVisible();
  await expect(enable).toBeHidden();
  // Every change of the stream the page asks for, to tell that the double press below sent one.
  const patches: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === `/api/streams/${id}`) {
      patches.push(request.postData() ?? "");
    }
  });
  // A double press: its second half lands on Enable, which takes Disable's place under the pointer
  // once the controller answers, and must not undo the first. The page presses Enable the moment
  // it is there, which a pointer driven from here could not time.
  await page.evaluate(`(() => {
    const row = [...document.querySelectorAll("dialog[open] .row")].find((item) => item.textContent.includes("${target!.infohash!}"));
    const second = [...row.querySelectorAll("button")].find((button) => button.textContent === "Enable");
    new MutationObserver((records, observer) => {
      if (!second.hidden) {
        observer.disconnect();
        second.click();
        row.dataset.secondPress = "sent";
      }
    }).observe(row, { attributes: true, attributeFilter: ["hidden"], subtree: true });
  })()`);
  await disable.click();
  await expect(row).toHaveAttribute("data-second-press", "sent");
  // Only the first half asked for anything: the row ignores a press that lands as its buttons swap.
  expect(patches, "the second half of the double press changed the stream too").toEqual(['{"enabled":false}']);

  // One Enable button takes the place of Restart and Disable (a disabled stream has nothing to
  // restart), exactly as wide as the two, and the focus of the press goes to it.
  await expect(row.locator(".badge")).toHaveText("Disabled");
  await expect(enable).toBeFocused();
  // Nothing followed late either.
  expect(patches).toEqual(['{"enabled":false}']);
  await expect(restart).toBeHidden();
  await expect(disable).toBeHidden();
  const width = async (selector: string) => (await row.locator(selector).boundingBox())?.width;
  expect(await width(".row-pair > button")).toBe(await width(".row-pair-buttons"));

  // It stopped: on no path, nothing to restart, its engine gone. It still knows its last video.
  const stopped = await streamById(request, id);
  expect(stopped).toMatchObject({ enabled: false, state: "stopped", path: null });
  expect(Date.parse(stopped!.lastFrameAt!)).toBeGreaterThanOrEqual(Date.parse(playing.lastFrameAt!));
  const refused = await request.post(`/api/streams/${id}/restart`);
  expect(refused.status()).toBe(404);
  expect(await refused.json()).toEqual({ error: "stream is disabled" });
  await expect.poll(() => engineContainers(id), { timeout: 30_000 }).toEqual([]);
  // It is no outage in the metrics: the stream is listed and says why, but has no up value, so the
  // alert, the dashboard's outages and its availability leave the time it is off out.
  const off = await (await request.get("/metrics")).text();
  expect(metricValue(off, "aceswarm_stream_state", `stream="${id}",state="stopped"`)).toBe(1);
  expect(metricValue(off, "aceswarm_stream_up", `stream="${id}"`)).toBeUndefined();

  // The row stayed where it was while the list was open, though the page knows by now.
  await expect(page.locator("#summary")).toContainText("1 disabled");
  await expect(rowIds).toContainText(listed.map((stream) => stream.infohash!));
  await expect(list.getByRole("heading", { name: "Disabled" })).toBeHidden();

  // Its tile is the last one, under a heading, and says so: "Disabled", no path, the age of its
  // last video (not "Never"), no peers.
  await page.goBack();
  await expect(heading).toBeVisible();
  await expectTiles(reordered);
  const tile = page.locator(`.tile[data-stream="${id}"]`);
  await expect(tile).toHaveAttribute("data-state", "stopped");
  await expect(tile.locator(".badge").first()).toHaveText("Disabled");
  await expect(tile.locator(".badge.path")).toBeHidden();
  await tile.hover();
  const stat = (label: string) => tile.locator(".tile-stats .stat", { hasText: label }).locator(".stat-value");
  await expect(stat("Freshness")).toHaveText(/^\d+[sm] ago$/);
  await expect(stat("Peers")).toHaveText("–");
  await expect(page.locator("#summary")).toContainText("1 disabled");

  // The player says why there is no picture, offers to enable it, and counts nobody as watching.
  await tile.click();
  const player = page.getByRole("dialog", { name: "Player" });
  await expect(player.locator(".player-waiting")).toContainText("This stream is disabled");
  // A disabled stream has no engine: its ID, its state and the age of its last video are all there is to say.
  const playerStat = (key: string) => player.locator(`.player-stat[data-stat="${key}"] dd`);
  await expect(playerStat("state")).toHaveText("Disabled");
  await expect(playerStat("last-frame")).toHaveText(/^\d+[sm] ago$/);
  await expect(playerStat("id")).toHaveText(id);
  await expect(player.locator(".player-stat:visible")).toHaveCount(3);
  await expect(player.getByRole("button", { name: "Enable stream" })).toBeVisible();
  // It has no output to hand to an external player, and no address to copy.
  await expect(player.getByRole("button", { name: "Open in external player" })).toBeHidden();
  await expect(player.getByRole("button", { name: "Copy link" })).toBeHidden();
  expect((await streamById(request, id))?.viewers).toBe(0);
  await page.keyboard.press("Escape");
  await expect(player).toBeHidden();

  // The list, opened again, has it at the end too. Enabled from there, Restart and Disable are back,
  // and it plays again, with new video.
  await streams.click();
  await expect(list.getByRole("heading", { name: "Disabled" })).toBeVisible();
  await expect(rowIds).toContainText(reordered.map((stream) => stream.infohash!));
  await enable.click();
  await expect(disable).toBeFocused();
  await expect(restart).toBeVisible();
  await expect(enable).toBeHidden();
  await waitForPlaying(request, id);
  await expect
    .poll(async () => Date.parse((await streamById(request, id))?.lastFrameAt ?? ""), { timeout: 30_000 })
    .toBeGreaterThan(Date.parse(stopped!.lastFrameAt!));
  await expect(tile).toHaveAttribute("data-state", "playing");
  // Its tile is back where it was.
  await expect(heading).toBeHidden();
  await expectTiles(listed);
  await expect(page.locator("#summary")).not.toContainText("disabled");
  await expect
    .poll(async () => metricValue(await (await request.get("/metrics")).text(), "aceswarm_stream_up", `stream="${id}"`))
    .toBe(1);
  expect(engineContainers(id)).toHaveLength(1);
});

test("enabling a stream right after disabling it starts it clean, once its old run is gone", async ({ request }) => {
  const target = (await snapshot(request)).streams.find((stream) => stream.infohash === bc[1]!.infohash);
  expect(target).toBeDefined();
  const id = target!.id;
  await waitForPlaying(request, id);
  // Container ids: a new engine can get the name of the one that was removed.
  const engineIds = () =>
    docker("ps", "--filter", `label=aceswarm.stream=${id}`, "--format", "{{.ID}}")
      .split("\n")
      .filter((containerId) => containerId.length > 0);
  const old = engineIds();
  expect(old).toHaveLength(1);

  // Back to back, as a user bouncing a stream does: the old run's teardown (its pipeline, session
  // and engine) is still going when the stream is enabled again, and the new run waits for it
  // rather than taking over the engine that teardown is about to remove.
  const enabled = async (value: boolean) => {
    const response = await request.patch(`/api/streams/${id}`, { data: { enabled: value } });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await enabled(false);
  await enabled(true);

  // It plays from an engine of its own, and needed no recovery on the way there.
  await waitForPlaying(request, id);
  const now = engineIds();
  expect(now).toHaveLength(1);
  expect(now).not.toContain(old[0]);
  expect((await streamById(request, id))?.recoveries).toBe(0);
});

test("removes a stream from the manage dialog, and its engine", async ({ page, request }) => {
  const target = (await snapshot(request)).streams.find((stream) => stream.infohash === bc[2]!.infohash);
  expect(target).toBeDefined();
  expect(engineContainers(target!.id).length).toBeGreaterThan(0);
  // It plays from an engine the controller has a place for, so the log can say what the engine was.
  const playing = await waitForPlaying(request, target!.id);
  const engine = playing.engine!.name;
  await expect.poll(async () => enginePlace(request, engine), { timeout: 60_000 }).toBe("playing direct");
  const stopped = await engineRunsCounted(request, "own", "stopped");
  /** The engines that stopped with the stream so far: the log also has those of the files before, by the same ID. */
  const stoppedRuns = (): EngineRunEnded[] => engineRunsEnded(target!.id).filter((run) => run.reason === "stopped");
  const stoppedBefore = stoppedRuns().length;
  /** The streams the playlist for IPTV apps lists, by the paths of their addresses. */
  const listedBefore = (await iptvPlaylist(request)).map(({ address }) => new URL(address).pathname);

  await openApp(page);
  await page.getByRole("button", { name: "Streams", exact: true }).click();
  const row = page.getByRole("dialog", { name: "Streams" }).locator(".row", { hasText: target!.infohash! });
  const remove = row.getByRole("button", { name: "Remove" });
  await remove.click();
  await expect(row.getByRole("button", { name: "Press again to remove" })).toBeVisible();
  await row.getByRole("button", { name: "Press again to remove" }).click();
  await expect(row).toBeHidden();
  await expect.poll(async () => streamById(request, target!.id)).toBeUndefined();
  // It left the playlist for IPTV apps with the list: an app that loads it now no longer has it.
  const iptv = await iptvPlaylist(request);
  expect(listedBefore).toContain(target!.hls.external);
  expect(iptv.map(({ address }) => new URL(address).pathname)).toEqual(
    listedBefore.filter((path) => path !== target!.hls.external),
  );
  await expect.poll(() => engineContainers(target!.id), { timeout: 30_000 }).toEqual([]);

  // The engine's run ended because its stream stopped: the controller logged it with what the
  // engine was for and how long it ran (the dashboards' "Engines restarted or removed"), from the
  // start time the container runtime reports, and counted it. It does so once the runtime answered
  // that the container is removed, which can be a moment after the container left the list.
  await expect.poll(() => stoppedRuns().slice(stoppedBefore), { timeout: 30_000 }).toHaveLength(1);
  const ended = stoppedRuns()[stoppedBefore];
  expect(ended).toMatchObject({ msg: "engine removed", engine, role: "playing", path: "direct" });
  expect(ended!.lifetimeSeconds).toBeGreaterThan(5);
  expect(ended!.lifetimeSeconds).toBeLessThan(3600);
  const counted = await engineRunsCounted(request, "own", "stopped");
  expect(counted.count).toBeGreaterThan(stopped.count);
  expect(counted.seconds - stopped.seconds).toBeGreaterThanOrEqual(ended!.lifetimeSeconds);
});
