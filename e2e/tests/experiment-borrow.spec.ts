import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { expect, test, type APIRequestContext } from "@playwright/test";
import type { PathAssignment } from "../../packages/shared/src/api-types.ts";
import {
  addStream,
  compose,
  composeAsync,
  docker,
  engineContainers,
  resetStack,
  snapshot,
  stackEngines,
  waitForPlaying,
  waitForSteadyPlaying,
} from "./helpers.ts";
import { MESH, broadcasts, lastAnnounce, remoteWireguardProfile, setLookupBlocked, type Broadcast } from "./mesh.ts";

/**
 * EXPERIMENT, never merged: does a session that an engine opened while it was on a tunnel keep
 * playing after the engine moves to the direct path, when the direct path cannot reach Acestream's
 * lookup servers? And does a session open from a transport file (`getstream?url=`) without them?
 *
 * It measures and prints: it only fails when its own setup fails. Every line it prints starts with
 * "[exp", and the lines that answer a question are printed again together at the end.
 */

const PROFILE = "ci-exp";
const VPN_PATH = `wg:${PROFILE}`;
const BUSYBOX = "/usr/local/lib/aceswarm/busybox";
/** A host outside the mesh, by address: reaching it needs no name lookup. */
const OUTSIDE = "http://1.1.1.1/";
/** How long a by-hand open waits for the engine's answer. The controller gives up after 90 s. */
const OPEN_WAIT_SECONDS = 150;

const execFileAsync = promisify(execFile);
const startedAt = Date.now();
const results: string[] = [];
const failedSteps: string[] = [];
/** The gateway's address on its way out, which the fault's rule names; set once the test knows it. */
const fault = { gatewayEgressIp: "" };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function seconds(since: number): string {
  return ((Date.now() - since) / 1000).toFixed(1);
}

function say(text: string): void {
  const at = String(Math.round((Date.now() - startedAt) / 1000)).padStart(4, " ");
  process.stdout.write(`[exp +${at}s] ${text}\n`);
}

/** A line that answers one of the experiment's questions. */
function result(question: string, text: string): void {
  results.push(`${question}: ${text}`);
  say(`RESULT ${question}: ${text}`);
}

/** Runs one part of the experiment. A part that throws is noted, and the next ones still run. */
async function step(name: string, body: () => Promise<void>): Promise<boolean> {
  say(`--- ${name}`);
  try {
    await body();
    return true;
  } catch (error) {
    failedSteps.push(name);
    say(`STEP FAILED (${name}): ${(error instanceof Error ? error.message : String(error)).slice(0, 800)}`);
    return false;
  }
}

interface Engine {
  name: string;
  ip: string;
  /** The engine's HTTP API, as the controller reaches it. */
  base: string;
}

/** A container's address on the network whose name ends with `suffix`. */
function addressOn(container: string, suffix: string): string {
  const [inspected] = JSON.parse(docker("inspect", container)) as {
    NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
  }[];
  const networks = Object.entries(inspected?.NetworkSettings?.Networks ?? {});
  for (const [network, { IPAddress: address = "" }] of networks) {
    if (network.endsWith(suffix) && address.length > 0) {
      return address;
    }
  }
  throw new Error(`${container} has no address on a network named *${suffix}`);
}

function gatewayContainer(): string {
  const [container] = compose("ps", "-q", "netgw").trim().split("\n", 1);
  if (container === undefined || container.length === 0) {
    throw new Error("the gateway has no container");
  }
  return container;
}

function engineOf(streamId: string): Engine {
  const [name] = engineContainers(streamId);
  if (name === undefined) {
    throw new Error(`stream ${streamId} has no engine container`);
  }
  const ip = addressOn(name, "engines");
  return { name, ip, base: `http://${ip}:6878` };
}

interface Fetched {
  ok: boolean;
  seconds: string;
  body: string;
}

/** GET from inside the engine's container, as the engine's own user: its traffic takes the engine's path. */
async function engineGet(engine: Engine, url: string, waitSeconds: number): Promise<Fetched> {
  const since = Date.now();
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["exec", "--user", "1000:1000", engine.name, BUSYBOX, "wget", "-T", String(waitSeconds), "-qO-", url],
      { encoding: "utf8", timeout: (waitSeconds + 20) * 1000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 },
    );
    return { ok: true, seconds: seconds(since), body: stdout };
  } catch (error) {
    const {
      stdout = "",
      stderr = "",
      message = "failed",
    } = error as {
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const said = `${stdout} ${stderr}`.trim();
    return { ok: false, seconds: seconds(since), body: said.length > 0 ? said : message };
  }
}

/** Whether the engine reaches a URL on its path: "yes", or what wget said. */
async function reach(engine: Engine, url: string): Promise<string> {
  const got = await engineGet(engine, url, 6);
  if (got.ok) {
    return `yes (${got.seconds}s)`;
  }
  const said = got.body.replaceAll(/\s+/g, " ").slice(0, 90);
  // Anything else than a failed connection is an answer from the other side (a redirect to HTTPS, say).
  return /timed out|can't connect|unreachable|bad address/i.test(said)
    ? `NO after ${got.seconds}s (${said})`
    : `yes, it answered (${said})`;
}

async function reachability(engine: Engine, label: string): Promise<void> {
  const outside = await reach(engine, OUTSIDE);
  // eslint-disable-next-line unicorn/prefer-https -- plain TCP to port 80 is what the fault drops
  const named = await reach(engine, "http://example.com/");
  const mesh = await reach(engine, `http://${MESH.source}:18999/broadcasts.json`);
  result(`reach ${label}`, `outside by address ${outside}; outside by name ${named}; broadcast runner ${mesh}`);
}

interface Answer<T> {
  seconds: string;
  response: T | null;
  error: string | null;
}

async function engineApi<T>(engine: Engine, url: string, waitSeconds = 15): Promise<Answer<T>> {
  const got = await engineGet(engine, url, waitSeconds);
  if (!got.ok) {
    return { seconds: got.seconds, response: null, error: `no answer: ${got.body.slice(0, 200)}` };
  }
  try {
    const envelope = JSON.parse(got.body) as { response?: T | null; error?: string | null };
    return { seconds: got.seconds, response: envelope.response ?? null, error: envelope.error ?? null };
  } catch {
    return { seconds: got.seconds, response: null, error: `not JSON: ${got.body.slice(0, 200)}` };
  }
}

interface Session {
  playback_url: string;
  stat_url: string;
  command_url: string;
}

type Opened = Answer<Session>;

/** Opens a session by hand, as the controller does, with a player id of its own. */
async function openSession(
  engine: Engine,
  parameter: "id" | "infohash" | "url",
  value: string,
  pid: string,
): Promise<Opened> {
  const query = new URLSearchParams({ [parameter]: value, format: "json", pid });
  return await engineApi<Session>(engine, `${engine.base}/ace/getstream?${query.toString()}`, OPEN_WAIT_SECONDS);
}

function outcome(opened: Opened): string {
  return opened.response === null
    ? `FAILED after ${opened.seconds}s: ${opened.error ?? "empty answer"}`
    : `opened in ${opened.seconds}s`;
}

async function stopSession(engine: Engine, opened: Opened): Promise<void> {
  if (opened.response === null) {
    return;
  }
  const url = opened.response.command_url;
  await engineGet(engine, `${url}${url.includes("?") ? "&" : "?"}method=stop`, 10);
}

async function sessionStat(engine: Engine, opened: Opened): Promise<string> {
  if (opened.response === null) {
    return "no session";
  }
  const answer = await engineApi<{ status?: string; peers?: number; speed_down?: number; downloaded?: number }>(
    engine,
    opened.response.stat_url,
  );
  if (answer.response === null) {
    return `stat failed (${answer.error ?? "empty"})`;
  }
  const { status = "?", peers, speed_down: down, downloaded } = answer.response;
  return `${status} peers=${String(peers)} down=${String(down)}kB/s got=${String(downloaded)}`;
}

/**
 * Reads a session's stream from inside the engine's container for `forSeconds`, and tells when
 * bytes came: the first one, and how many in each 5 s. It also asks the engine for the session's
 * stats every 10 s.
 */
async function play(engine: Engine, opened: Opened, forSeconds: number): Promise<string> {
  if (opened.response === null) {
    return "no session to read";
  }
  const since = Date.now();
  const windows: number[] = Array.from({ length: Math.ceil(forSeconds / 5) }, () => 0);
  let bytes = 0;
  let firstByte = "none";
  const child = spawn(
    "docker",
    [
      "exec",
      "--user",
      "1000:1000",
      engine.name,
      BUSYBOX,
      "timeout",
      String(forSeconds),
      BUSYBOX,
      "wget",
      "-T",
      "30",
      "-qO-",
      opened.response.playback_url,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  child.stdout.on("data", (chunk: Buffer) => {
    if (bytes === 0) {
      firstByte = `${seconds(since)}s`;
    }
    bytes += chunk.length;
    const index = Math.min(Math.floor((Date.now() - since) / 5000), windows.length - 1);
    windows[index] = (windows[index] ?? 0) + chunk.length;
  });
  const closed = new Promise<void>((resolve) => {
    child.on("close", () => {
      resolve();
    });
    child.on("error", () => {
      resolve();
    });
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), (forSeconds + 20) * 1000);
  const stats: string[] = [];
  const poll = { on: true };
  const polling = (async () => {
    while (poll.on) {
      stats.push(`[${seconds(since)}s ${await sessionStat(engine, opened)}]`);
      await sleep(10_000);
    }
  })();
  await closed;
  clearTimeout(killer);
  poll.on = false;
  await polling;
  const perWindow = windows.map((count) => String(Math.round(count / 1024))).join(" ");
  return `read ${seconds(since)}s: ${String(Math.round(bytes / 1024))} kB, first byte after ${firstByte}, kB per 5 s: ${perWindow}; stats ${stats.join(" ")}`;
}

/** Sets an engine's path at the gateway, as the controller does, and tells how long the gateway took. */
function assign(engine: Engine, path: string): void {
  const script = `
    const [url, body] = process.argv.slice(1);
    const since = performance.now();
    const response = await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body });
    const text = await response.text();
    console.log(JSON.stringify({ status: response.status, body: text, ms: Math.round(performance.now() - since) }));
  `;
  const url = `http://127.0.0.1:8082/assignments/${engine.ip}`;
  const since = Date.now();
  const body = JSON.stringify({ path });
  const output = compose("exec", "-T", "netgw", "node", "--input-type=module", "-e", script, url, body);
  const answer = JSON.parse(output) as { status: number; body: string; ms: number };
  result(
    `move ${engine.ip} to ${path}`,
    `HTTP ${String(answer.status)}, the gateway took ${String(answer.ms)} ms (${seconds(since)}s with the call itself) ${answer.body.slice(0, 100)}`,
  );
  expect(answer.status, answer.body).toBeLessThan(300);
}

async function gatewayPath(ip: string): Promise<string> {
  try {
    const output = await composeAsync("exec", "-T", "netgw", "wget", "-qO-", "http://127.0.0.1:8082/assignments");
    return (JSON.parse(output) as PathAssignment[]).find((assignment) => assignment.ip === ip)?.path ?? "none";
  } catch {
    return "unknown";
  }
}

interface Sample {
  at: number;
  state: string;
  recoveries: number;
  /** Seconds since players could last get a new frame, by the controller's clock. */
  frameAge: number | null;
  connected: number | null;
  active: number | null;
  down: number | null;
  controllerPath: string;
  gatewayPath: string;
  message: string | null;
}

async function sample(request: APIRequestContext, streamId: string, gateway: string): Promise<Sample> {
  const at = Date.now();
  const unknown = { at, recoveries: -1, frameAge: null, connected: null, active: null, down: null };
  try {
    const { generatedAt, streams } = await snapshot(request);
    const view = streams.find((stream) => stream.id === streamId);
    if (view === undefined) {
      return { ...unknown, state: "gone", controllerPath: "?", gatewayPath: gateway, message: null };
    }
    return {
      at,
      state: view.state,
      recoveries: view.recoveries,
      frameAge: view.lastFrameAt === null ? null : (Date.parse(generatedAt) - Date.parse(view.lastFrameAt)) / 1000,
      connected: view.peers.connected,
      active: view.peers.active,
      down: view.downloadKBps,
      controllerPath: view.path ?? "none",
      gatewayPath: gateway,
      message: view.message,
    };
  } catch {
    return { ...unknown, state: "no-answer", controllerPath: "?", gatewayPath: gateway, message: null };
  }
}

/** Consecutive equal values, as "playing 120s > stalled 8s > playing 50s". */
function timeline(samples: Sample[], pick: (sample: Sample) => string): string {
  const parts: { value: string; from: number; to: number }[] = [];
  for (const one of samples) {
    const last = parts.at(-1);
    if (last?.value === pick(one)) {
      last.to = one.at;
    } else {
      parts.push({ value: pick(one), from: one.at, to: one.at });
    }
  }
  return parts
    .map((part, index) => {
      const end = parts[index + 1]?.from ?? part.to;
      return `${part.value} ${String(Math.round((end - part.from) / 1000))}s`;
    })
    .join(" > ");
}

interface Watch {
  /** Prints what the stream did since the last mark. */
  mark: (question: string) => void;
  stop: () => Promise<void>;
}

/** Samples a stream every 2 s in the background. */
function watch(request: APIRequestContext, streamId: string, ip: string): Watch {
  const samples: Sample[] = [];
  let marked = 0;
  const sampling = { on: true };
  let gateway = "?";
  const loop = (async () => {
    for (let count = 0; sampling.on; count += 1) {
      // The gateway is asked every third time: each ask starts a process in its container.
      if (count % 3 === 0) {
        gateway = await gatewayPath(ip);
      }
      samples.push(await sample(request, streamId, gateway));
      await sleep(2000);
    }
  })();
  return {
    mark(question) {
      const window = samples.slice(marked);
      marked = samples.length;
      const first = window[0];
      const last = window.at(-1);
      if (first === undefined || last === undefined) {
        result(question, "no samples");
        return;
      }
      const ages = window.map((one) => one.frameAge).filter((age) => age !== null);
      const messages = [...new Set(window.map((one) => one.message).filter((message) => message !== null))];
      result(
        question,
        [
          `states: ${timeline(window, (one) => one.state)}`,
          `recoveries ${String(first.recoveries)} to ${String(last.recoveries)}`,
          `oldest newest-frame ${ages.length === 0 ? "?" : Math.max(...ages).toFixed(1)}s`,
          `peers connected ${String(last.connected)} active ${String(last.active)}`,
          `download ${String(last.down)} kB/s`,
          `gateway path: ${timeline(window, (one) => one.gatewayPath)}`,
          `controller says: ${timeline(window, (one) => one.controllerPath)}`,
          ...(messages.length > 0 ? [`messages: ${messages.join(" | ").slice(0, 300)}`] : []),
        ].join("; "),
      );
    },
    async stop() {
      sampling.on = false;
      await loop;
    },
  };
}

function transportFile(broadcast: Broadcast): string {
  return `http://${MESH.source}:18999/${broadcast.name}.acelive`;
}

/** The tracker's latest announce of a broadcast from this runner's own address and from the VPN server's. */
async function announced(broadcast: Broadcast): Promise<string> {
  const direct = await lastAnnounce(broadcast.infohash, MESH.self);
  const tunnel = await lastAnnounce(broadcast.infohash, MESH.wg);
  return `from this runner (direct) ${direct || "never"}, from the VPN server (tunnel) ${tunnel || "never"}`;
}

async function setFavourite(request: APIRequestContext, favouritePath: string | null): Promise<void> {
  const response = await request.patch("/api/settings", { data: { favouritePath } });
  expect(response.ok(), await response.text()).toBe(true);
}

test.afterAll(async ({ request }) => {
  if (fault.gatewayEgressIp !== "") {
    setLookupBlocked(fault.gatewayEgressIp, false);
  }
  await resetStack(request);
});

test("experiment: open on the tunnel, then play on direct with the lookup blocked there", async ({ request }) => {
  test.setTimeout(40 * 60_000);
  await resetStack(request);
  const [a, b, c] = await broadcasts(2);
  if (a === undefined || b === undefined) {
    throw new Error("two broadcasts are needed");
  }
  const gatewayEgressIp = addressOn(gatewayContainer(), "egress");
  fault.gatewayEgressIp = gatewayEgressIp;
  setLookupBlocked(gatewayEgressIp, false);
  say(
    `runner ${process.env["MESH_ROLE"] ?? "?"} (${process.arch}, ${process.env["E2E_RUNTIME"] ?? "docker"}): ` +
      `gateway egress ${gatewayEgressIp}; broadcasts A=${a.name} B=${b.name} C=${c?.name ?? "none"}`,
  );
  const files = new Map<string, string>();
  await step("the transport files the broadcast runner shares", async () => {
    for (const broadcast of [a, b]) {
      const response = await fetch(transportFile(broadcast), { signal: AbortSignal.timeout(10_000) });
      const body = Buffer.from(await response.arrayBuffer());
      say(`${transportFile(broadcast)}: HTTP ${String(response.status)}, ${String(body.length)} bytes`);
      if (response.ok) {
        files.set(broadcast.name, body.toString("base64"));
      }
    }
  });

  // 1. The lookup open: one stream on the direct path, the only path there is.
  let since = Date.now();
  const s1 = await addStream(request, a.infohash, "Experiment direct");
  const playing1 = await waitForPlaying(request, s1.id, 240_000);
  result("baseline", `S1 (A by infohash) played on ${playing1.path ?? "?"} ${seconds(since)}s after it was added`);
  const e1 = engineOf(s1.id);
  const profile = await request.post("/api/wireguard", {
    data: { name: PROFILE, config: await remoteWireguardProfile() },
  });
  expect(profile.ok(), await profile.text()).toBe(true);
  await expect
    .poll(async () => (await snapshot(request)).paths.find((path) => path.id === VPN_PATH)?.up, {
      timeout: 120_000,
      intervals: [2000],
    })
    .toBe(true);
  await waitForSteadyPlaying(request, s1.id);
  await step("E1 on direct, lookup open", async () => {
    await reachability(e1, "E1 direct, lookup open");
    const second = await openSession(e1, "infohash", a.infohash, "exp-a-open");
    result("second session of the content it plays, lookup open", outcome(second));
    await stopSession(e1, second);
  });

  // 2. The fault: the direct path cannot reach anything outside the mesh over TCP.
  setLookupBlocked(gatewayEgressIp, true);
  say("the lookup is now blocked on the direct path");
  const watch1 = watch(request, s1.id, e1.ip);
  await step("E1 on direct, lookup blocked: the stream that plays", async () => {
    await reachability(e1, "E1 direct, lookup blocked");
    await sleep(60_000);
    watch1.mark("c-short: S1 on direct, first minute with the lookup blocked");
    const second = await openSession(e1, "infohash", a.infohash, "exp-a-second");
    result("b-weak: second session of the content it plays, lookup blocked", outcome(second));
    await stopSession(e1, second);
  });
  await step("E1 on direct, lookup blocked: content it never loaded", async () => {
    const byInfohash = await openSession(e1, "infohash", b.infohash, "exp-b-infohash");
    result("g/e: open B by infohash on direct, lookup blocked", outcome(byInfohash));
    await stopSession(e1, byInfohash);
    const byContentId = await openSession(e1, "id", b.contentId, "exp-b-content-id");
    result("g/e: open B by content ID on direct, lookup blocked", outcome(byContentId));
    await stopSession(e1, byContentId);
  });
  await step("E1 on direct, lookup blocked: open B from its transport file", async () => {
    let byUrl = await openSession(e1, "url", transportFile(b), "exp-b-url");
    result("i: open B with url= on direct, lookup blocked", outcome(byUrl));
    if (byUrl.response === null) {
      // Is it the block, or does url= not work at all here?
      setLookupBlocked(gatewayEgressIp, false);
      byUrl = await openSession(e1, "url", transportFile(b), "exp-b-url");
      setLookupBlocked(gatewayEgressIp, true);
      result("i: the same with the lookup open (control)", outcome(byUrl));
    }
    result("i: playing the url= session on direct, lookup blocked", await play(e1, byUrl, 30));
    await stopSession(e1, byUrl);
    await sleep(5000);
    const again = await openSession(e1, "infohash", b.infohash, "exp-b-url");
    result("b: B by infohash again after its session stopped, lookup blocked", outcome(again));
    await stopSession(e1, again);
  });
  await step("E1: does the engine hand out the transport file of what it plays?", async () => {
    for (const [parameter, value] of [
      ["infohash", a.infohash],
      ["content_id", a.contentId],
    ] as const) {
      const query = new URLSearchParams({ api_version: "3", method: "get_media_files", [parameter]: value });
      const got = await engineGet(e1, `${e1.base}/server/api?${query.toString()}&dump_transport_file=1`, 20);
      const file = files.get(a.name);
      const carries = file === undefined ? "unknown" : String(got.body.includes(file.slice(0, 80)));
      result(
        `i: get_media_files by ${parameter} with dump_transport_file`,
        `ok ${String(got.ok)}, ${String(got.body.length)} characters, carries the shared file as base64: ${carries}; ` +
          `starts: ${got.body.replaceAll(/\s+/g, " ").slice(0, 400)}`,
      );
    }
  });
  watch1.mark("S1 on direct while the by-hand opens ran, lookup blocked");
  await watch1.stop();

  // 3. A stream that opens on the tunnel while the direct path is blocked.
  const removed = await request.delete(`/api/streams/${s1.id}`);
  expect(removed.ok(), await removed.text()).toBe(true);
  await expect.poll(() => stackEngines().length, { timeout: 180_000, intervals: [1000] }).toBe(0);
  await setFavourite(request, VPN_PATH);
  since = Date.now();
  const s2 = await addStream(request, a.contentId, "Experiment tunnel");
  const playing2 = await waitForPlaying(request, s2.id, 300_000);
  result(
    "open on the tunnel",
    `S2 (A by content ID) played on ${playing2.path ?? "?"} ${seconds(since)}s after it was added, lookup blocked on direct`,
  );
  expect(playing2.path).toBe(VPN_PATH);
  await setFavourite(request, null);
  await waitForSteadyPlaying(request, s2.id);
  const e2 = engineOf(s2.id);
  const watch2 = watch(request, s2.id, e2.ip);

  // 4. The question: move that engine to direct, where the lookup is blocked.
  await step("E2: from the tunnel to direct under a playing session", async () => {
    await reachability(e2, "E2 on the tunnel");
    await sleep(20_000);
    watch2.mark("S2 on the tunnel, before the move");
    say(`announces of A before the move: ${await announced(a)}`);
    assign(e2, "direct");
    await reachability(e2, "E2 moved to direct, lookup blocked");
    await sleep(180_000);
    watch2.mark("a/h: S2 for 3 minutes after its engine moved to direct, lookup blocked");
    say(`announces of A after the move: ${await announced(a)}`);
  });

  // 5. The borrow by hand: fail on direct, open on the tunnel, move back, read the stream.
  await step("E2: the borrow by hand, B by content ID", async () => {
    const blocked = await openSession(e2, "id", b.contentId, "exp-borrow");
    result("g: open B by content ID on E2 on direct, lookup blocked", outcome(blocked));
    await stopSession(e2, blocked);
    since = Date.now();
    assign(e2, VPN_PATH);
    const borrowed = await openSession(e2, "id", b.contentId, "exp-borrow");
    result("a: open B by content ID on E2 on the tunnel", outcome(borrowed));
    assign(e2, "direct");
    result("f: the borrow, from the first move to the engine back on direct", `${seconds(since)}s`);
    result("a/f: the borrowed session read on direct, lookup blocked", await play(e2, borrowed, 60));
    say(`announces of B: ${await announced(b)}`);
    watch2.mark("h: S2 while its engine went to the tunnel and back, and for the minute after");
    await stopSession(e2, borrowed);
    await sleep(5000);
    const again = await openSession(e2, "id", b.contentId, "exp-borrow");
    result("b: B by content ID again on direct after its session stopped, lookup blocked", outcome(again));
    result("b: that session read on direct", await play(e2, again, 20));
    await stopSession(e2, again);
  });
  if (c !== undefined) {
    await step("E2: the borrow by hand, C by infohash", async () => {
      since = Date.now();
      assign(e2, VPN_PATH);
      const borrowed = await openSession(e2, "infohash", c.infohash, "exp-borrow-c");
      result("e: open C by infohash on E2 on the tunnel", outcome(borrowed));
      assign(e2, "direct");
      result("f: the second borrow, from the first move to the engine back on direct", `${seconds(since)}s`);
      result("e/f: the borrowed session read on direct, lookup blocked", await play(e2, borrowed, 30));
      await stopSession(e2, borrowed);
    });
  }
  await sleep(20_000);
  watch2.mark("a: S2 on direct from the borrows to the end, lookup blocked");
  await watch2.stop();
  say(`announces of A at the end: ${await announced(a)}`);

  say("=== RESULTS ===");
  for (const line of results) {
    say(line);
  }
  say(`=== steps that failed: ${failedSteps.length === 0 ? "none" : failedSteps.join(" | ")} ===`);
});
