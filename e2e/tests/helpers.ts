import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import type {
  ActivityMode,
  BulkAddResponse,
  PathAssignment,
  PipelineStatus,
  RequestableMode,
  Snapshot,
  StreamView,
} from "../../packages/shared/src/api-types.ts";

const PROJECT = process.env["COMPOSE_PROJECT_NAME"] ?? "aceswarm-e2e";

export async function snapshot(request: APIRequestContext): Promise<Snapshot> {
  const response = await request.get("/api/snapshot");
  expect(response.ok()).toBe(true);
  return (await response.json()) as Snapshot;
}

export async function streamById(request: APIRequestContext, id: string): Promise<StreamView | undefined> {
  return (await snapshot(request)).streams.find((stream) => stream.id === id);
}

export interface IptvEntry {
  name: string;
  address: string;
}

/** What a playlist for IPTV apps lists: each stream's name, and the address on the line under it. */
export function iptvEntries(playlist: string): IptvEntry[] {
  const lines = playlist.split("\n");
  expect(lines[0]).toBe("#EXTM3U");
  const entries: IptvEntry[] = [];
  for (const [index, line] of lines.entries()) {
    const name = /^#EXTINF:-1 group-title="Ace Swarm",(.+)$/.exec(line)?.[1];
    if (name !== undefined) {
      entries.push({ name, address: lines[index + 1] ?? "" });
    }
  }
  // Nothing but its first line, the entries' two lines each, and the end of the last line.
  expect(lines).toHaveLength(entries.length * 2 + 2);
  return entries;
}

/** The playlist for IPTV apps as the controller has it now (see `iptvEntries`). */
export async function iptvPlaylist(request: APIRequestContext): Promise<IptvEntry[]> {
  const response = await request.get("/iptv.m3u8");
  expect(response.ok(), await response.text()).toBe(true);
  return iptvEntries(await response.text());
}

/** Adds the stream as whoever pastes `aceId` does (an `acestream://` link, a bare value). */
export async function pasteStream(request: APIRequestContext, aceId: string, name?: string): Promise<StreamView> {
  const response = await request.post("/api/streams", { data: { aceId, name } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as StreamView;
}

/** Adds the stream by its infohash, and says that it is one: it needs no lookup, and starts at once. */
export async function addStream(request: APIRequestContext, infohash: string, name?: string): Promise<StreamView> {
  const stream = await pasteStream(request, `infohash=${infohash}`, name);
  expect(stream).toMatchObject({ id: infohash.slice(0, 10), infohash });
  return stream;
}

/**
 * Waits until the stream that was added by another ID has its infohash, and returns it. It may take
 * the engine of a path that has none yet to start, and a second path when the first can't look it up.
 */
export async function waitForInfohash(
  request: APIRequestContext,
  infohash: string,
  timeout = 120_000,
): Promise<StreamView> {
  const found: { stream?: StreamView | undefined } = {};
  await expect
    .poll(
      async () => {
        const { streams } = await snapshot(request);
        found.stream = streams.find((stream) => stream.infohash === infohash);
        return found.stream === undefined
          ? streams.map(({ id, state, message }) => `${id} ${state}: ${message ?? "-"}`)
          : infohash;
      },
      { timeout, intervals: [500] },
    )
    .toBe(infohash);
  expect(found.stream!.id).toBe(infohash.slice(0, 10));
  return found.stream!;
}

/** Adds a list of streams in one request, one per line, started right away: every line must be a new stream. */
export async function addStreamList(request: APIRequestContext, lines: readonly string[]): Promise<StreamView[]> {
  const response = await request.post("/api/streams/bulk", { data: { text: lines.join("\n") } });
  expect(response.status(), await response.text()).toBe(200);
  const { results } = (await response.json()) as BulkAddResponse;
  expect(results.map((result) => result.status)).toEqual(lines.map(() => "added"));
  return results.map((result) => result.stream!);
}

/** Waits until the stream is playing and returns its latest view. Real engines need a while. */
export async function waitForPlaying(request: APIRequestContext, id: string, timeout = 180_000): Promise<StreamView> {
  await expect.poll(async () => (await streamById(request, id))?.state, { timeout, intervals: [1000] }).toBe("playing");
  const stream = await streamById(request, id);
  if (stream === undefined) {
    throw new Error(`stream ${id} disappeared`);
  }
  return stream;
}

/**
 * Waits until the stream has kept playing, with no new recovery, for `steadyMs`. That is longer
 * than the stall window (12 s in the E2E stack), so a stall that began just before, after a
 * network cut for example, shows up and recovers first.
 */
export async function waitForSteadyPlaying(
  request: APIRequestContext,
  id: string,
  steadyMs = 20_000,
  timeout = 240_000,
): Promise<StreamView> {
  const deadline = Date.now() + timeout;
  let since = await waitForPlaying(request, id, timeout);
  let steadySince = Date.now();
  while (Date.now() - steadySince < steadyMs) {
    expect(Date.now(), `stream ${id} never played steadily`).toBeLessThan(deadline);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const current = await streamById(request, id);
    if (current?.state !== "playing" || current.recoveries !== since.recoveries) {
      since = await waitForPlaying(request, id, Math.max(deadline - Date.now(), 1000));
      steadySince = Date.now();
    }
  }
  return since;
}

/**
 * Removes every stream and WireGuard profile, turns Hyperactive mode on and leaves no favourite
 * path, so each spec starts from an empty stack with one engine per stream: with the direct path
 * alone, there is nowhere for a hot standby. compose.e2e.yaml keeps Hyperactive on until a spec
 * turns it off (HIPERACTIVE_TIMEOUT 0). It returns once the controller has removed every engine,
 * so the spec's first request doesn't run into a removal.
 */
export async function resetStack(request: APIRequestContext): Promise<void> {
  // WireGuard only keeps the last profile, so it goes first.
  const policy = await request.patch("/api/network", { data: { wireguardOnly: false } });
  expect(policy.ok(), await policy.text()).toBe(true);
  const { streams } = await snapshot(request);
  for (const stream of streams) {
    await request.delete(`/api/streams/${stream.id}`);
  }
  const profiles = (await (await request.get("/api/wireguard")).json()) as { name: string }[];
  for (const profile of profiles) {
    await request.delete(`/api/wireguard/${profile.name}`);
  }
  // With no stream left, so that nothing starts an engine for it.
  await setMode(request, "hyperactive");
  const settings = await request.patch("/api/settings", { data: { favouritePath: null } });
  expect(settings.ok(), await settings.text()).toBe(true);
  await waitForEnginesRemoved();
}

/**
 * Sets the controller's mode through the API, as nothing in the UI does for Normal: in Normal, a
 * stream that nobody watches plays from its path's shared engine, without standbys, and a stream
 * someone watches has an engine of its own and its standbys; in Hyperactive, every stream does.
 */
export async function setMode(request: APIRequestContext, mode: RequestableMode): Promise<void> {
  const response = await request.patch("/api/settings", { data: { mode } });
  expect(response.ok(), await response.text()).toBe(true);
  expect((await response.json()) as { mode: ActivityMode }).toMatchObject({ mode });
}

/**
 * Watches a stream as a player in the page does: it reports the stream as the one it shows full
 * screen, at once and then every 20 seconds (VIEWER_PING_SECONDS is 60, and a viewer counts until
 * two and a half of those passed), until `stop`, which reports that it shows none. In Normal mode
 * the stream then runs in full: on an engine of its own, with its standbys.
 */
export async function watchStream(
  request: APIRequestContext,
  streamId: string,
): Promise<{ stop: () => Promise<void> }> {
  const viewer = randomBytes(8).toString("hex");
  const report = async (stream: string | null): Promise<void> => {
    const response = await request.post(`/api/viewers/${viewer}`, { data: { stream } });
    expect(response.status(), await response.text()).toBe(204);
  };
  await report(streamId);
  const timer = setInterval(() => {
    // A report that fails is made again at the next one; the viewer counts for 150 s.
    report(streamId).catch(() => undefined);
  }, 20_000);
  return {
    stop: async () => {
      clearInterval(timer);
      // The viewer goes by itself anyway, and an afterAll may call this once the request context is gone.
      await report(null).catch(() => undefined);
    },
  };
}

/**
 * Waits until the stack has no engine container left, stopped ones too. Deleting a stream answers
 * at once, and the controller removes its engines (own and standby) in the background, and the
 * ones of a path that streams shared on its next sweep. On Docker, removing a running container
 * deletes its network interface on the host, and the browser aborts the requests it has in flight
 * when the host's interfaces change (`net::ERR_NETWORK_CHANGED`): a spec whose first request, or
 * `page.goto` before `openApp` loaded the page again, lands in the middle of that fails for a
 * reason that has nothing to do with it.
 * With no stream left, the controller removes every engine that is still there, so one that stays
 * fails the reset, by name, instead of some later spec's first request. Only that first request
 * is covered: a spec that has the page open while its own engines come and go isn't.
 *
 * The stack must have no engine in two reads a second apart. The browser hears of an interface
 * change a moment after it happens, and a step the controller was in the middle of, for a stream
 * that was deleted, can create its engine just after the first empty read. Two reads make that
 * unlikely, not impossible.
 *
 * Most teardowns take seconds. The limit is for the slowest: the controller finishes the step it
 * is in before it removes a deleted stream's engines, and a stream that was moving to another
 * engine (sharing turned off by the spec before) can be in one that waits for an engine to get
 * ready (90 s), opens a session on it (90 s) and hands over to it (120 s). It stays inside the
 * 480 s that a test or a hook gets.
 */
async function waitForEnginesRemoved(timeout = 300_000): Promise<void> {
  const deadline = Date.now() + timeout;
  let emptyReads = 0;
  for (;;) {
    let engines: string[];
    let problem = "";
    try {
      engines = stackEngines();
    } catch (error) {
      // The controller is removing containers while this runs, so a failed listing is tried again,
      // and said so if it is the last word.
      problem = `could not list the engines: ${error instanceof Error ? error.message : String(error)}`;
      engines = [problem];
    }
    emptyReads = engines.length === 0 ? emptyReads + 1 : 0;
    if (emptyReads >= 2) {
      return;
    }
    expect(
      Date.now(),
      problem || `engines left after the streams were removed: ${engines.join(", ") || "none"}`,
    ).toBeLessThan(deadline);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export interface NetworkDialog {
  dialog: Locator;
  /** A section of the dialog, by its heading. */
  section: (title: string) => Locator;
  /** The "WireGuard only" switch. */
  toggle: Locator;
}

/** The Network dialog's parts, whether it is open or not. */
export function networkDialog(page: Page): NetworkDialog {
  const dialog = page.getByRole("dialog", { name: "Network" });
  const section = (title: string) => dialog.locator(".section", { has: page.getByRole("heading", { name: title }) });
  return { dialog, section, toggle: dialog.getByRole("switch", { name: "WireGuard only" }) };
}

const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";

/**
 * The stylesheets of the page that have no rules, which is what one that failed to load looks like:
 * its link keeps an empty sheet, and the browser doesn't let a page read the rules of a sheet that
 * failed, as it doesn't of one from another origin. The app's own stylesheet is from its origin.
 */
const STYLESHEETS_WITHOUT_RULES = `[...document.querySelectorAll('link[rel="stylesheet"]')].filter((link) => {
  try {
    return link.sheet === null || link.sheet.cssRules.length === 0;
  } catch {
    return true;
  }
}).map((link) => link.href)`;

/** How many times `openApp` loads the page before it gives up. */
const APP_LOAD_ATTEMPTS = 3;

/**
 * Opens the app, and loads it again if the load was cut. Use it instead of `page.goto("/")`.
 *
 * On Docker, a container that starts, restarts or is removed changes the host's network
 * interfaces. A moment later Chromium hears of it and fails the requests that are still waiting for
 * a connection (`net::ERR_NETWORK_CHANGED`); the ones that were being answered go on. A page that
 * loads in that moment can lose a request that nothing asks for again. When it is the stylesheet,
 * `page.goto` returns as if all were well and the page runs with no styles: what only the
 * stylesheet hides, such as the Restart button in the row of a disabled stream, stays on the
 * screen. Rootless Podman's containers have a network namespace of their own, which the host
 * doesn't see change.
 *
 * A load is whole when no request of it failed with that error and every stylesheet has its rules.
 * If not, the page is loaded again, up to `APP_LOAD_ATTEMPTS` times in all, and the test's report
 * and the log say so ("the page was loaded again", with what was lost). A fault that doesn't go
 * away, a stylesheet that really is missing for one, fails on every try and fails the test with
 * what was wrong on the last. A stylesheet with no rules is loaded again whatever the reason, so
 * the note says what was seen of it.
 */
export async function openApp(page: Page): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const lost: string[] = [];
    // What became of each request of this load that didn't go well, to say it when the load is cut.
    const outcome = new Map<string, string>();
    const onFailed = (request: Request): void => {
      const errorText = request.failure()?.errorText ?? "failed";
      // A status that came first stays: a missing file is then aborted by the browser, which on its
      // own reads like a fault of the test.
      const status = outcome.get(request.url());
      outcome.set(request.url(), status === undefined ? errorText : `${status}, then ${errorText}`);
      if (errorText === NETWORK_CHANGED) {
        lost.push(`${request.method()} ${request.url()}`);
      }
    };
    const onResponse = (response: Response): void => {
      if (response.status() >= 400) {
        outcome.set(response.url(), `HTTP ${String(response.status())}`);
      }
    };
    page.on("requestfailed", onFailed);
    page.on("response", onResponse);
    try {
      await page.goto("/");
    } catch (error) {
      // The document itself can be the request that was lost.
      if (!(error instanceof Error && error.message.includes(NETWORK_CHANGED))) {
        throw error;
      }
      if (lost.length === 0) {
        lost.push("the page itself");
      }
    } finally {
      page.off("requestfailed", onFailed);
      page.off("response", onResponse);
    }
    // The specs run in Node without DOM types, so browser-side code is passed as a string. `goto`
    // returns once the stylesheets are in or have failed.
    const unstyled = lost.length > 0 ? [] : await page.evaluate<string[]>(STYLESHEETS_WITHOUT_RULES);
    if (lost.length === 0 && unstyled.length === 0) {
      return;
    }
    const problem = [
      ...lost.map((what) => `${what} failed with ${NETWORK_CHANGED}`),
      ...unstyled.map((href) => `${href} has no rules (${outcome.get(href) ?? "no error seen"})`),
    ].join("; ");
    if (attempt >= APP_LOAD_ATTEMPTS) {
      throw new Error(`the page did not load whole in ${String(APP_LOAD_ATTEMPTS)} tries: ${problem}`);
    }
    const note = `the page was loaded again: ${problem}`;
    test.info().annotations.push({ type: "page loaded again", description: note });
    process.stdout.write(`${note}\n`);
    // Wait a little, in case another change follows the one that was heard.
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/** Opens the Network dialog from the home screen. */
export async function openNetwork(page: Page): Promise<NetworkDialog> {
  await openApp(page);
  await page.getByRole("button", { name: "Network", exact: true }).click();
  return networkDialog(page);
}

/** Uploads a WireGuard profile through the Network dialog, as a user would, and waits for its path. */
export async function addProfileFromUi(page: Page, name: string, config: string): Promise<void> {
  const { dialog, section } = await openNetwork(page);
  await dialog.getByLabel("Profile name").fill(name);
  await dialog.getByLabel("…or paste its contents").fill(config);
  await dialog.getByRole("button", { name: "Save profile" }).click();
  await expect(section("WireGuard profiles").locator(".row", { hasText: name })).toBeVisible();
  await expect(section("Paths").locator(".row", { hasText: name })).toContainText("Up", { timeout: 90_000 });
}

/** Runs `docker` against the test stack (the specs run on the machine that hosts it). */
export function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function compose(...args: string[]): string {
  return docker("compose", "-p", PROJECT, ...args);
}

const execFileAsync = promisify(execFile);

/**
 * Starts the stack again with other settings, as editing `.env` and running `docker compose up -d`
 * does: compose recreates the services whose settings changed and leaves the rest alone. `settings`
 * are the variables that differ from the ones the stack was started with; call it without any to
 * go back to those.
 */
export async function stackUp(settings: Record<string, string> = {}): Promise<void> {
  await execFileAsync(fileURLToPath(new URL("../stack.sh", import.meta.url)), ["up"], {
    env: { ...process.env, ...settings },
    encoding: "utf8",
    timeout: 240_000,
    killSignal: "SIGKILL",
  });
}

/** Runs a BusyBox command in an engine container, as root there (the engine itself is not root). */
export function engineExec(engine: string, ...command: string[]): string {
  return docker("exec", engine, "/usr/local/lib/aceswarm/busybox", ...command);
}

/**
 * Asks an engine whether it is connected to the Internet (`get_network_connection_status`), from
 * inside its container. The engine finds out at each call: it tries a connection to a few large
 * websites through its network path, 2 s each, so one that reaches none answers after about 8 s.
 */
export function engineSaysConnected(engine: string): boolean {
  const url = "http://127.0.0.1:6878/server/api?api_version=3&method=get_network_connection_status";
  const answer = engineExec(engine, "wget", "-T", "30", "-qO-", url);
  const connected = (JSON.parse(answer) as { result?: { connected?: unknown } }).result?.connected;
  expect(typeof connected, answer).toBe("boolean");
  return connected === true;
}

/**
 * `compose`, without blocking: the spec's own polling (of a playlist, say) goes on while it runs.
 * `compose` blocks the whole worker until the command exits.
 */
export async function composeAsyncWithin(timeoutMs: number, ...args: string[]): Promise<string> {
  // A command that hangs is killed after `timeoutMs`, and it fails.
  const { stdout } = await execFileAsync("docker", ["compose", "-p", PROJECT, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  return stdout;
}

/** `composeAsyncWithin` with a two-minute limit, for a start or a stop that takes seconds. */
export function composeAsync(...args: string[]): Promise<string> {
  return composeAsyncWithin(120_000, ...args);
}

/**
 * A `docker` command for diagnostics. It is synchronous, so it's bounded: a wedged daemon must not
 * hang the worker, and a wedged daemon is the very case the diagnostics are for. A killed command
 * throws, and the caller records that as the section's failure.
 */
function bounded(...args: string[]): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
}

/**
 * Attaches what the stack says about one service to the running test's report: its container state
 * (status, exit code, OOM kill, restarts, timestamps) and its last log lines. For a failure that a
 * spec's own assertion can't explain, such as a service that never came back up.
 */
export async function attachServiceState(service: string): Promise<void> {
  const sections: string[] = [];
  const section = (label: string, run: () => string): void => {
    try {
      sections.push(`## ${label}\n${run().trimEnd() || "(no output)"}`);
    } catch (error) {
      sections.push(`## ${label}\n(failed: ${error instanceof Error ? error.message : String(error)})`);
    }
  };
  section("compose ps -a", () => bounded("compose", "-p", PROJECT, "ps", "-a", service));
  section("container state", () => {
    const id = bounded("compose", "-p", PROJECT, "ps", "-a", "-q", service).trim();
    if (id === "") {
      return "no container";
    }
    return bounded(
      "inspect",
      "--format",
      "status={{.State.Status}} exitCode={{.State.ExitCode}} oomKilled={{.State.OOMKilled}} restarts={{.RestartCount}} startedAt={{.State.StartedAt}} finishedAt={{.State.FinishedAt}} error={{.State.Error}}",
      id,
    );
  });
  section("compose logs (last 200 lines)", () =>
    bounded("compose", "-p", PROJECT, "logs", "--no-color", "--tail", "200", service),
  );
  try {
    await test.info().attach(`${service}-state.txt`, { body: sections.join("\n\n"), contentType: "text/plain" });
  } catch {
    // The attachment is a diagnostic: a failure to write it must not replace the test's own error.
  }
}

/** Names of the engine containers the controller created for a stream. */
export function engineContainers(streamId: string): string[] {
  return docker("ps", "--filter", `label=aceswarm.stream=${streamId}`, "--format", "{{.Names}}")
    .split("\n")
    .filter((name) => name.length > 0);
}

/**
 * Every engine container of the test stack, stopped ones too (own, shared and standby), as
 * "<name> <id>". A new engine can get the name of one that was removed, so the id tells them apart.
 */
export function stackEngines(): string[] {
  const stack = process.env["ACESWARM_STACK_NAME"] ?? "aceswarm-e2e";
  return docker("ps", "-a", "--filter", `label=aceswarm.stack=${stack}`, "--format", "{{.Names}} {{.ID}}")
    .split("\n")
    .filter((name) => name.length > 0)
    .toSorted((a, b) => a.localeCompare(b, "en"));
}

/** Names of the shared engine containers (one per network path that streams share, in Normal mode). */
export function sharedEngineContainers(): string[] {
  return docker("ps", "--filter", "label=aceswarm.shared-path", "--format", "{{.Names}}")
    .split("\n")
    .filter((name) => name.length > 0)
    .toSorted((a, b) => a.localeCompare(b, "en"));
}

/** The gateway's current engine-to-path assignments. */
export function gatewayAssignments(): PathAssignment[] {
  const output = compose("exec", "-T", "netgw", "wget", "-qO-", "http://127.0.0.1:8082/assignments");
  return JSON.parse(output) as PathAssignment[];
}

/**
 * Calls the gateway's own API from inside its container (busybox wget there can only GET). The
 * gateway refuses requests from the engines network, and its API is not published.
 */
export function gatewayRequest(method: string, path: string, body?: unknown): { status: number; body: string } {
  const script = `
    const [method, url, body] = process.argv.slice(1);
    const init = { method, headers: { "content-type": "application/json" } };
    if (body !== "") init.body = body;
    const response = await fetch(url, init);
    console.log(JSON.stringify({ status: response.status, body: await response.text() }));
  `;
  const args = [method, `http://127.0.0.1:8082${path}`, body === undefined ? "" : JSON.stringify(body)];
  const output = compose("exec", "-T", "netgw", "node", "--input-type=module", "-e", script, ...args);
  return JSON.parse(output) as { status: number; body: string };
}

/** Fetches a path of the transcoder's own API from inside its container: it is not published. */
function transcoderGet(path: string): string {
  const script = "process.stdout.write(await (await fetch(process.argv[1])).text());";
  const url = `http://127.0.0.1:8081${path}`;
  return compose("exec", "-T", "transcoder", "node", "--input-type=module", "-e", script, url);
}

/** What the transcoder says of a stream's pipeline: its ffmpeg run, and what its source carries. */
export function pipelineStatus(streamId: string): PipelineStatus | undefined {
  const status = JSON.parse(transcoderGet(`/pipelines/${streamId}`)) as Partial<PipelineStatus>;
  return status.id === streamId ? (status as PipelineStatus) : undefined;
}

/** How many ffmpeg runs the transcoder started for a stream, by reason (aceswarm_pipeline_starts_total). */
export function pipelineStarts(streamId: string): Record<string, number> {
  const starts: Record<string, number> = {};
  const series = /^aceswarm_pipeline_starts_total\{([^}]*)\} (\S+)$/gm;
  for (const [, labels = "", value] of transcoderGet("/metrics").matchAll(series)) {
    const reason = /reason="([^"]*)"/.exec(labels)?.[1];
    if (reason !== undefined && labels.includes(`stream="${streamId}"`)) {
      starts[reason] = Number(value);
    }
  }
  return starts;
}

/**
 * How many times players outside the page got the slate where a stream's video was
 * (aceswarm_pipeline_slates_total); undefined before the stream has a series.
 */
export function slatesCounted(streamId: string): number | undefined {
  return metricValue(transcoderGet("/metrics"), "aceswarm_pipeline_slates_total", `stream="${streamId}"`);
}

/** Like `gatewayAssignments`, but undefined while the gateway is not answering. */
export function tryGatewayAssignments(): PathAssignment[] | undefined {
  try {
    return gatewayAssignments();
  } catch {
    return undefined;
  }
}

/**
 * A compose service's address on one of the stack's networks, by the network's key in compose.yaml.
 * The network is looked up as `<project>_<key>`, which is what compose names a network that has no
 * name of its own; the engines network has one, which stack.sh sets to that.
 */
export function serviceNetworkIp(service: string, network: string): string {
  const [container = ""] = compose("ps", "-q", service).split("\n", 1);
  if (container === "") {
    throw new Error(`the compose service ${service} has no container`);
  }
  return docker(
    "inspect",
    "-f",
    `{{(index .NetworkSettings.Networks "${PROJECT}_${network}").IPAddress}}`,
    container,
  ).trim();
}

/** A compose service's address on the engines network. */
export function engineNetworkIp(service: string): string {
  return serviceNetworkIp(service, "engines");
}

/** Fetches a URL from inside an engine container, as the engine's own user. */
export function fetchFromEngine(engine: string, url: string): { ok: boolean; output: string } {
  try {
    const output = docker(
      "exec",
      "--user",
      "1000:1000",
      engine,
      "/usr/local/lib/aceswarm/busybox",
      "wget",
      "-T",
      "3",
      "-qO-",
      url,
    );
    return { ok: true, output };
  } catch (error) {
    return { ok: false, output: String((error as { stderr?: unknown }).stderr ?? error) };
  }
}

/**
 * One series' value in the controller's metrics text, by its name and its first labels (such as
 * `stream="…"`); undefined when it has none. The registry adds a service label of its own.
 */
export function metricValue(text: string, name: string, labels: string): number | undefined {
  const match = new RegExp(String.raw`^${name}\{${labels}[^}]*\} (\S+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
}

/**
 * The stream's recoveries that brought video back, by the step that counted
 * (aceswarm_stream_recoveries_succeeded_total, which the dashboard's "Recoveries per hour" and
 * "Recoveries in range" add up). Every step has a count from the stream's start, 0 at first.
 */
export async function recoveriesSucceeded(
  request: APIRequestContext,
  streamId: string,
): Promise<Record<string, number>> {
  const response = await request.get("/metrics");
  expect(response.ok()).toBe(true);
  const text = await response.text();
  const counts: Record<string, number> = {};
  for (const action of ["restart-pipeline", "restart-engine", "switch-path", "failover"]) {
    // The registry adds a default service label.
    const labels = `stream="${streamId}",action="${action}"[^}]*`;
    const line = new RegExp(String.raw`^aceswarm_stream_recoveries_succeeded_total\{${labels}\} (\S+)$`, "m").exec(
      text,
    );
    expect(line, `no count of the stream's ${action} recoveries`).not.toBeNull();
    counts[action] = Number(line?.[1]);
  }
  return counts;
}

/**
 * What the controller's engine gauges say an engine container is for and which network path it is
 * on, as "role path" (the labels of aceswarm_engine_memory_bytes, which the dashboards draw engines
 * by); undefined while the engine has no memory sample.
 */
export async function enginePlace(request: APIRequestContext, engine: string): Promise<string | undefined> {
  const response = await request.get("/metrics");
  expect(response.ok()).toBe(true);
  const labels = `[^}]*engine="${engine}",role="([^"]*)",path="([^"]*)"[^}]*`;
  const match = new RegExp(String.raw`^aceswarm_engine_memory_bytes\{${labels}\} \S+$`, "m").exec(
    await response.text(),
  );
  return match === null ? undefined : `${match[1]!} ${match[2]!}`;
}

/** A line the controller logs when a run of an engine ends (see `EngineRuns` in the controller). */
export interface EngineRunEnded {
  /** "engine removed", "engine restarted" or "engine exited". */
  msg: string;
  engine: string;
  stream: string;
  role: string;
  path: string;
  reason: string;
  detail?: string;
  lifetimeSeconds: number;
}

/**
 * The JSON lines a service logged with one of the `messages`, oldest first. The services log one
 * JSON object a line, which compose prints after a prefix of its own.
 */
function loggedLines<T>(service: string, ...messages: string[]): T[] {
  // The whole log of a long run is more than the megabyte a command's output may have by default.
  const log = execFileSync("docker", ["compose", "-p", PROJECT, "logs", "--no-color", service], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
  const markers = messages.map((msg) => `"msg":${JSON.stringify(msg)}`);
  const lines: T[] = [];
  for (const line of log.split("\n")) {
    if (markers.some((marker) => line.includes(marker))) {
      // After the prefix compose puts before each line.
      const json = line.slice(Math.max(0, line.indexOf("{")));
      lines.push(JSON.parse(json) as T);
    }
  }
  return lines;
}

/**
 * The runs of the stream's engines that ended, oldest first, from the controller's log: the lines
 * both dashboards list as "Engines restarted or removed". A stream has its ID from its broadcast,
 * so the ones of an earlier test that played the broadcast are among them.
 */
export function engineRunsEnded(streamId: string): EngineRunEnded[] {
  return loggedLines<EngineRunEnded>("controller", "engine removed", "engine restarted", "engine exited").filter(
    (entry) => entry.stream === streamId,
  );
}

/**
 * What the transcoder logs when a stream's pipeline took a standby's session over from the
 * standby's reader (see `Takeover` in the transcoder): what that change of reader cost.
 */
export interface StandbyTakeover {
  stream: string;
  /**
   * How the session changed readers: the standby's reader read on until the stream's reader had the
   * stream (`overlap`), or it let go first because the engine turned the stream's reader away (`released`).
   */
  how: "overlap" | "released";
  /** How long no reader got anything of the session, in ms. */
  gapMs: number | null;
  /** How much of the broadcast reached no reader, in ms of its own clock; below zero, how much came twice. */
  streamJumpMs: number | null;
  /** How many times the engine answered the pipeline's reader with text in place of video. */
  textAnswers: number;
  /** How many of the pipeline's readers ended without a byte of the stream, each with its ffmpeg run. */
  failedOpens: number;
}

/** The takeovers of the stream's standby sessions so far, oldest first, from the transcoder's log. */
export function standbyTakeovers(streamId: string): StandbyTakeover[] {
  return loggedLines<StandbyTakeover>("transcoder", "took over a standby's session").filter(
    (entry) => entry.stream === streamId,
  );
}

/**
 * How many takeovers of the stream's standby sessions the transcoder's metrics count
 * (aceswarm_pipeline_standby_takeover_gap_seconds_count: one for each whose standby reader had got
 * data); undefined before the stream has a series.
 */
export function standbyTakeoversCounted(streamId: string): number | undefined {
  // Not `metricValue`: a histogram's series have the registry's own label before the stream's.
  const series = new RegExp(
    String.raw`^aceswarm_pipeline_standby_takeover_gap_seconds_count\{[^}]*stream="${streamId}"[^}]*\} (\S+)$`,
    "m",
  );
  const match = series.exec(transcoderGet("/metrics"));
  return match === null ? undefined : Number(match[1]);
}

/**
 * How long each handover of the stream took that the transcoder completed, in ms, oldest first:
 * from the start of the new source's first ffmpeg run to its first segment.
 */
export function handoversCompleted(streamId: string): number[] {
  return loggedLines<{ stream: string; tookMs: number }>("transcoder", "handover complete")
    .filter((entry) => entry.stream === streamId)
    .map((entry) => entry.tookMs);
}

/** What a reader got from a URL it read inside the transcoder's container (see `readFromTranscoder`). */
export interface ReadFromTranscoder {
  /** The first line of each answer, in order: one for each redirect it followed, then the last answer's. */
  answers: string[];
  /** The first bytes of the last answer as they came, head and body, as text (at most 600). */
  head: string;
  /** How many bytes the last answer brought, its head included. */
  bytes: number;
  /** The engine ended the last answer by itself, before the time was up. */
  ended: boolean;
  /** What went wrong with the connection, if anything did. */
  error: string | null;
}

/**
 * Reads a URL from inside the transcoder's container for up to `ms`, following redirects, as one
 * more reader of an engine's session would: the engines only answer on their own network, which
 * the transcoder is on. It speaks HTTP over a plain socket and keeps the bytes as they come, so an
 * answer that is not HTTP shows too, where a client would only say that the request failed. It
 * blocks the spec meanwhile.
 */
export function readFromTranscoder(url: string, ms: number): ReadFromTranscoder {
  // No `${}` in the script: it is raw, so that its own escapes reach node as they are.
  const script = String.raw`
    import net from "node:net";
    const [first, ms] = process.argv.slice(1);
    const deadline = Date.now() + Number(ms);
    const read = (url) =>
      new Promise((resolve) => {
        const { hostname, port, pathname, search, host } = new URL(url);
        const chunks = [];
        const answer = { head: "", bytes: 0, ended: false, error: null };
        const socket = net.connect({ host: hostname, port: Number(port || 80) });
        const done = () => {
          clearTimeout(timer);
          socket.destroy();
          answer.head = Buffer.concat(chunks).subarray(0, 600).toString("latin1");
          resolve(answer);
        };
        const timer = setTimeout(done, Math.max(0, deadline - Date.now()));
        socket.on("connect", () => {
          const head = ["GET " + pathname + search + " HTTP/1.1", "Host: " + host, "Accept: */*", "Connection: close"];
          socket.write(head.join("\r\n") + "\r\n\r\n");
        });
        socket.on("data", (chunk) => {
          if (answer.bytes < 600) chunks.push(chunk);
          answer.bytes += chunk.length;
          // A redirect is over once its head came.
          const soFar = Buffer.concat(chunks).toString("latin1");
          if (/^HTTP\/1\.[01] 30\d/.test(soFar) && soFar.includes("\r\n\r\n")) done();
        });
        socket.on("end", () => {
          answer.ended = true;
          done();
        });
        socket.on("error", (error) => {
          answer.error = String(error);
          done();
        });
      });
    const out = { answers: [] };
    let url = first;
    for (let hop = 0; hop < 5; hop += 1) {
      const answer = await read(url);
      Object.assign(out, answer);
      out.answers.push(answer.head.split(/\r?\n/)[0]);
      const location = /^HTTP\/1\.[01] 30\d[^]*?\r\nlocation: *([^\r\n]+)/i.exec(answer.head)?.[1];
      if (location === undefined) break;
      url = new URL(location, url).href;
    }
    console.log(JSON.stringify(out));
  `;
  const args = ["compose", "-p", PROJECT, "exec", "-T", "transcoder", "node", "--input-type=module", "-e", script];
  const output = execFileSync("docker", [...args, url, String(ms)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: ms + 30_000,
    killSignal: "SIGKILL",
  });
  return JSON.parse(output) as ReadFromTranscoder;
}

/**
 * How many runs of engines of this kind ("own" or "shared") the controller counted as ended for
 * this reason (aceswarm_engine_lifetime_seconds_count, which the overview's engine panels add up),
 * and how long they lasted together, in seconds. Every reason has a count from the start, 0 at first.
 */
export async function engineRunsCounted(
  request: APIRequestContext,
  kind: string,
  reason: string,
): Promise<{ count: number; seconds: number }> {
  const response = await request.get("/metrics");
  expect(response.ok()).toBe(true);
  const text = await response.text();
  // A histogram's series have the registry's service label before their own.
  const labels = `[^}]*kind="${kind}",reason="${reason}"`;
  const count = metricValue(text, "aceswarm_engine_lifetime_seconds_count", labels);
  const seconds = metricValue(text, "aceswarm_engine_lifetime_seconds_sum", labels);
  expect(count, `no count of ${kind} engines that ended for ${reason}`).toBeDefined();
  expect(seconds).toBeDefined();
  return { count: count!, seconds: seconds! };
}

/**
 * The running engines the controller reports by kind (aceswarm_engines, which the dashboard's
 * "Engines running" adds up); undefined before its first sample, or when it could not list them.
 */
export async function reportedEngines(
  request: APIRequestContext,
): Promise<{ own: number; shared: number } | undefined> {
  const response = await request.get("/metrics");
  expect(response.ok()).toBe(true);
  const text = await response.text();
  // The registry adds a default service label.
  const value = (kind: string): number | undefined => {
    const match = new RegExp(String.raw`^aceswarm_engines\{kind="${kind}"[^}]*\} (\S+)$`, "m").exec(text);
    return match === null ? undefined : Number(match[1]);
  };
  const own = value("own");
  const shared = value("shared");
  return own === undefined || shared === undefined ? undefined : { own, shared };
}
