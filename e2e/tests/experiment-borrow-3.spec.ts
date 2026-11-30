import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { expect, test, type APIRequestContext } from "@playwright/test";
import type { PathAssignment } from "../../packages/shared/src/api-types.ts";
import {
  addStream,
  compose,
  docker,
  engineContainers,
  resetStack,
  snapshot,
  waitForPlaying,
  waitForSteadyPlaying,
} from "./helpers.ts";
import { MESH, broadcasts, lastAnnounce, remoteWireguardProfile, setLookupBlocked, type Broadcast } from "./mesh.ts";

/**
 * EXPERIMENT, never merged (run 3). Runs 1 and 2 showed that an engine hands out the transport
 * file of what it plays and opens a session from it (`getstream?url=`) on a path that cannot reach
 * Acestream's lookup servers, and that moving an engine that already plays costs it its peer for
 * minutes. This run asks:
 *
 * - Can a kept transport file reach an engine without a server the engine must reach: as a
 *   `data:` URL, or as a file inside the engine's container (`file://` URL, plain path)?
 * - Does a session opened from it play for 10 minutes on blocked direct?
 * - Does an engine that never had the content, or that just restarted, open from it there?
 * - A clean borrow by content ID (open on the tunnel, move back at once), with a broadcast that no
 *   other engine of the runner plays, also on arm64.
 * - Do the opens still take about 33 s on x86 when the blocked servers refuse the connection (TCP
 *   reset) instead of dropping it?
 *
 * Two engines, started by the controller on the tunnel for two streams of A, then emptied (an open
 * and a stop of A end the content there) and moved to direct, where the lookup is blocked. The
 * controller is paused while the spec measures. G tries the kept file of B, then reads B for 10
 * minutes; at the same time H borrows C, opens B from its kept file, restarts, and opens A from its
 * kept file. Last, the fault refuses instead of dropping, and both open again.
 *
 * It measures and prints: it only fails when its own setup fails. Every line it prints starts with
 * "[exp", and the lines that answer a question are printed again together at the end.
 */

const PROFILE = "ci-exp";
const VPN_PATH = `wg:${PROFILE}`;
const BUSYBOX = "/usr/local/lib/aceswarm/busybox";
/** How long a by-hand open waits for the engine's answer. The controller gives up after 90 s. */
const OPEN_WAIT_SECONDS = 150;
/** The longest a reader runs; each one is stopped well before. */
const READER_MAX_SECONDS = 2400;
/** Gaps without data shorter than this are not counted as gaps. */
const GAP_MS = 5000;

const execFileAsync = promisify(execFile);
const startedAt = Date.now();
const results: string[] = [];
const failedSteps: string[] = [];
/** What the cleanup has to undo; filled in as the test goes. */
const undo = { gatewayEgressIp: "", controllerPaused: false };
/** Each engine's API probe, by the engine's label. */
const probes = new Map<string, { take: () => string }>();
/** Readers and probes still running, which the cleanup stops if the test ends early. */
const running = new Set<{ stop: () => Promise<void> }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function seconds(since: number): string {
  return ((Date.now() - since) / 1000).toFixed(1);
}

function say(text: string): void {
  const at = String(Math.round((Date.now() - startedAt) / 1000)).padStart(5, " ");
  process.stdout.write(`[exp +${at}s] ${text}\n`);
}

/** A line that answers one of the experiment's questions. */
function result(question: string, text: string): void {
  results.push(`${question}: ${text}`);
  say(`RESULT ${question}: ${text}`);
}

/** Runs one part of the experiment. A part that throws is noted, and the next ones still run. */
async function step(name: string, body: () => Promise<void>): Promise<void> {
  say(`--- ${name}`);
  try {
    await body();
  } catch (error) {
    failedSteps.push(name);
    say(`STEP FAILED (${name}): ${(error instanceof Error ? error.message : String(error)).slice(0, 800)}`);
  }
}

async function dockerAsync(args: string[], timeoutMs = 60_000): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** Containers by compose service, looked up once: `compose` blocks the worker while it runs. */
const containers = new Map<string, string>();

function serviceContainer(service: string): string {
  const known = containers.get(service);
  if (known !== undefined) {
    return known;
  }
  const [container] = compose("ps", "-q", service).trim().split("\n", 1);
  if (container === undefined || container.length === 0) {
    throw new Error(`${service} has no container`);
  }
  containers.set(service, container);
  return container;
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

interface Engine {
  label: string;
  name: string;
  ip: string;
  /** The engine's HTTP API, as the controller reaches it. */
  base: string;
}

function engineOf(label: string, streamId: string): Engine {
  const [name] = engineContainers(streamId);
  if (name === undefined) {
    throw new Error(`stream ${streamId} has no engine container`);
  }
  const ip = addressOn(name, "engines");
  return { label, name, ip, base: `http://${ip}:6878` };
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
    const stdout = await dockerAsync(
      ["exec", "--user", "1000:1000", engine.name, BUSYBOX, "wget", "-T", String(waitSeconds), "-qO-", url],
      (waitSeconds + 20) * 1000,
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

/** Sets an engine's path at the gateway, as the controller does, and tells how long it took. */
async function assign(engine: Engine, path: string): Promise<void> {
  const script = `
    const [url, body] = process.argv.slice(1);
    const since = performance.now();
    const response = await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body });
    const text = await response.text();
    console.log(JSON.stringify({ status: response.status, body: text, ms: Math.round(performance.now() - since) }));
  `;
  const url = `http://127.0.0.1:8082/assignments/${engine.ip}`;
  const body = JSON.stringify({ path });
  const output = await dockerAsync(
    ["exec", serviceContainer("netgw"), "node", "--input-type=module", "-e", script, url, body],
    30_000,
  );
  const answer = JSON.parse(output) as { status: number; body: string; ms: number };
  say(`moved ${engine.label} (${engine.ip}) to ${path}: HTTP ${String(answer.status)} in ${String(answer.ms)} ms`);
  expect(answer.status, answer.body).toBeLessThan(300);
}

async function gatewayPaths(): Promise<Map<string, string>> {
  try {
    const output = await dockerAsync(
      ["exec", serviceContainer("netgw"), "wget", "-qO-", "http://127.0.0.1:8082/assignments"],
      30_000,
    );
    return new Map((JSON.parse(output) as PathAssignment[]).map(({ ip, path }) => [ip, path]));
  } catch {
    return new Map();
  }
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? NaN;
}

/**
 * Asks an engine for its version every few seconds, to see whether its API stops answering, and
 * how slow it gets.
 */
class Prober {
  private readonly engine: Engine;
  private readonly latencies: number[] = [];
  private failures = 0;
  private readonly active = { on: true };
  private readonly loop: Promise<void>;

  constructor(engine: Engine) {
    this.engine = engine;
    this.loop = this.run();
    running.add(this);
  }

  private async run(): Promise<void> {
    while (this.active.on) {
      const got = await engineGet(
        this.engine,
        `${this.engine.base}/webui/api/service?method=get_version&format=json`,
        5,
      );
      if (got.ok) {
        this.latencies.push(Number(got.seconds));
      } else {
        this.failures += 1;
      }
      await sleep(4000);
    }
  }

  /** What the API did since the last call. */
  take(): string {
    const latencies = this.latencies.splice(0);
    const failures = this.failures;
    this.failures = 0;
    if (latencies.length === 0) {
      return `API: ${String(failures)} probes, all without an answer in 5 s`;
    }
    const slow = latencies.filter((latency) => latency > 2).length;
    return (
      `API: ${String(latencies.length + failures)} probes, ${String(failures)} without an answer in 5 s, ` +
      `${String(slow)} slower than 2 s, median ${median(latencies).toFixed(2)}s, slowest ${Math.max(...latencies).toFixed(1)}s`
    );
  }

  async stop(): Promise<void> {
    running.delete(this);
    this.active.on = false;
    await this.loop;
  }
}

interface Stat {
  status?: string;
  peers?: number;
  speed_down?: number;
  downloaded?: number;
}

/**
 * Reads a session's stream from inside its engine's container, as a player that reconnects
 * whenever the stream ends or pauses for 20 s, and asks the engine for the session's stats every
 * 10 s. `take` tells what happened since its last call.
 */
class Watch {
  private readonly since = Date.now();
  private windowStart = Date.now();
  private lastDataAt = Date.now();
  private firstByteAt: number | null = null;
  private bytes = 0;
  private longestGapMs = 0;
  private gaps = 0;
  private reconnects = 0;
  /** Bytes per 30 s since the last take, oldest first. */
  private buckets: number[] = [0];
  private stats: Stat[] = [];
  private statFailures = 0;
  private readonly active = { on: true };
  private readonly engine: Engine;
  private readonly session: Session;
  private readonly polling: Promise<void>;
  private readonly closed: Promise<void>;
  private readonly tag: string;

  constructor(engine: Engine, label: string, session: Session, maxSeconds: number) {
    this.engine = engine;
    this.session = session;
    this.tag = `exp-reader-${label.replaceAll(/[^a-z0-9]/gi, "")}-${String(Date.now())}`;
    // The reader's user agent carries the tag, so that `stop` finds its wget and its loop.
    const script = `while :; do "$0" wget -T 20 -U ${this.tag} -qO- "$1" 2>/dev/null; echo r >&2; "$0" sleep 1; done`;
    const child = spawn(
      "docker",
      [
        "exec",
        "--user",
        "1000:1000",
        engine.name,
        BUSYBOX,
        "timeout",
        String(maxSeconds),
        BUSYBOX,
        "sh",
        "-c",
        script,
        BUSYBOX,
        session.playback_url,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (chunk: Buffer) => {
      const now = Date.now();
      this.firstByteAt ??= now;
      this.noteGap(now - this.lastDataAt);
      this.lastDataAt = now;
      this.bytes += chunk.length;
      const index = Math.floor((now - this.windowStart) / 30_000);
      while (this.buckets.length <= index) {
        this.buckets.push(0);
      }
      this.buckets[index] = (this.buckets[index] ?? 0) + chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.reconnects += chunk
        .toString("utf8")
        .split("\n")
        .filter((line) => line === "r").length;
    });
    this.closed = new Promise<void>((resolve) => {
      child.on("close", () => {
        resolve();
      });
      child.on("error", () => {
        resolve();
      });
    });
    this.polling = this.poll();
    running.add(this);
  }

  private noteGap(gapMs: number): void {
    if (gapMs >= GAP_MS) {
      this.gaps += 1;
    }
    this.longestGapMs = Math.max(this.longestGapMs, gapMs);
  }

  private async poll(): Promise<void> {
    while (this.active.on) {
      const answer = await engineApi<Stat>(this.engine, this.session.stat_url);
      if (answer.response === null) {
        this.statFailures += 1;
      } else {
        this.stats.push(answer.response);
      }
      await sleep(10_000);
    }
  }

  /** What the reader and the stats showed since the last call, as one line. */
  take(): string {
    const now = Date.now();
    const ongoing = now - this.lastDataAt;
    const longest = Math.max(this.longestGapMs, ongoing);
    const tookMs = now - this.windowStart;
    const kBps = this.bytes / 1024 / (tookMs / 1000);
    const statuses = new Map<string, number>();
    for (const { status = "?" } of this.stats) {
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
    }
    const peers = this.stats.map(({ peers = -1 }) => peers);
    const speeds = this.stats.map(({ speed_down: speed = 0 }) => speed);
    const line = [
      `${(tookMs / 1000).toFixed(0)}s: read ${String(Math.round(this.bytes / 1024))} kB (${kBps.toFixed(0)} kB/s)`,
      this.firstByteAt === null
        ? "no byte yet"
        : `first byte ${((this.firstByteAt - this.since) / 1000).toFixed(1)}s after the reader started`,
      `longest gap ${(longest / 1000).toFixed(1)}s${ongoing >= GAP_MS ? " (still going)" : ""}`,
      `gaps over 5 s: ${String(this.gaps + (ongoing >= GAP_MS ? 1 : 0))}`,
      `reconnects ${String(this.reconnects)}`,
      `kB per 30 s: ${this.buckets.map((count) => String(Math.round(count / 1024))).join(" ")}`,
      `engine says ${[...statuses].map(([status, count]) => `${status} x${String(count)}`).join(", ") || "nothing"}`,
      `peers ${peers.length === 0 ? "?" : `${String(Math.min(...peers))} to ${String(Math.max(...peers))}`}`,
      `speed ${speeds.length === 0 ? "?" : `${median(speeds).toFixed(0)} kB/s median`}`,
      `stat calls without an answer ${String(this.statFailures)}`,
    ].join("; ");
    this.windowStart = now;
    this.bytes = 0;
    this.longestGapMs = 0;
    this.gaps = 0;
    this.reconnects = 0;
    this.buckets = [0];
    this.stats = [];
    this.statFailures = 0;
    return line;
  }

  async stop(): Promise<void> {
    running.delete(this);
    this.active.on = false;
    try {
      await dockerAsync(["exec", "--user", "1000:1000", this.engine.name, BUSYBOX, "pkill", "-f", this.tag], 20_000);
    } catch {
      // Already gone.
    }
    await Promise.race([this.closed, sleep(10_000)]);
    await this.polling;
  }
}

function transportFileUrl(broadcast: Broadcast): string {
  return `http://${MESH.source}:18999/${broadcast.name}.acelive`;
}

/** The tracker's latest announce of a broadcast from this runner's own address and from the VPN server's. */
async function announced(broadcast: Broadcast): Promise<string> {
  const direct = await lastAnnounce(broadcast.infohash, MESH.self);
  const tunnel = await lastAnnounce(broadcast.infohash, MESH.wg);
  return `${broadcast.name} last announced from this runner (direct) ${direct || "never"}, from the VPN server (tunnel) ${tunnel || "never"}`;
}

async function setFavourite(request: APIRequestContext, favouritePath: string | null): Promise<void> {
  const response = await request.patch("/api/settings", { data: { favouritePath } });
  expect(response.ok(), await response.text()).toBe(true);
}

async function setControllerPaused(paused: boolean): Promise<void> {
  await dockerAsync([paused ? "pause" : "unpause", serviceContainer("controller")]);
  undo.controllerPaused = paused;
  say(paused ? "the controller is paused" : "the controller runs again");
}

type Parameter = "id" | "infohash" | "url";

function pidOf(label: string): string {
  return `exp-${label.replaceAll(/[^a-z0-9]/gi, "")}`;
}

/** What the engines' APIs and the given readers did since the last report, one line each. */
async function report(question: string, engines: Engine[], label: string, watch: Watch): Promise<void> {
  const paths = await gatewayPaths();
  for (const engine of engines) {
    result(
      `${question} [${engine.label} on ${paths.get(engine.ip) ?? "none"}]`,
      probes.get(engine.label)?.take() ?? "",
    );
  }
  result(`${question} [${label}]`, watch.take());
}

/** Reads an opened session for the given spells (seconds), reporting after each, then stops it. */
async function readThenStop(
  engine: Engine,
  label: string,
  opened: Opened,
  spells: number[],
  question: string,
): Promise<void> {
  if (opened.response === null) {
    return;
  }
  const watch = new Watch(engine, label, opened.response, READER_MAX_SECONDS);
  let total = 0;
  try {
    for (const spell of spells) {
      await sleep(spell * 1000);
      total += spell;
      await report(`${question}, after ${String(total)} s`, [engine], label, watch);
    }
  } finally {
    await watch.stop();
    await stopSession(engine, opened);
    await sleep(5000);
  }
}

/** Opens a session by hand, reads it for the given spells, then stops it. Tells whether it opened. */
async function openReadStop(
  engine: Engine,
  label: string,
  parameter: Parameter,
  value: string,
  spells: number[],
  question: string,
): Promise<boolean> {
  const opened = await openSession(engine, parameter, value, pidOf(label));
  result(`${question}: open ${label} on ${engine.label}`, outcome(opened));
  await readThenStop(engine, label, opened, spells, question);
  return opened.response !== null;
}

/** The borrow: the engine moves to the tunnel, opens, and moves back to direct at once, then reads there. */
async function borrow(
  engine: Engine,
  label: string,
  parameter: Parameter,
  value: string,
  spells: number[],
  question: string,
): Promise<void> {
  const since = Date.now();
  await assign(engine, VPN_PATH);
  const opened = await openSession(engine, parameter, value, pidOf(label));
  await assign(engine, "direct");
  result(`${question}: open ${label} on ${engine.label} on the tunnel`, outcome(opened));
  result(`${question}: from the move to the tunnel to ${engine.label} back on direct`, `${seconds(since)}s`);
  await readThenStop(engine, label, opened, spells, question);
}

async function fetchFile(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  expect(response.ok, url).toBe(true);
  return Buffer.from(await response.arrayBuffer());
}

/** Writes a file inside the engine's container, as the engine's own user, and tells its size there. */
function putFile(engine: Engine, path: string, file: Buffer): string {
  execFileSync(
    "docker",
    ["exec", "-i", "--user", "1000:1000", engine.name, BUSYBOX, "sh", "-c", '"$0" cat > "$1"', BUSYBOX, path],
    { input: file, stdio: ["pipe", "ignore", "pipe"], timeout: 30_000 },
  );
  return docker("exec", "--user", "1000:1000", engine.name, BUSYBOX, "wc", "-c", path).trim();
}

interface Kept {
  broadcast: Broadcast;
  file: Buffer;
  /** Where the file is inside the engines' containers, once `putFile` wrote it there. */
  path: string;
}

async function keptFile(broadcast: Broadcast): Promise<Kept> {
  return { broadcast, file: await fetchFile(transportFileUrl(broadcast)), path: `/tmp/exp-${broadcast.name}.acelive` };
}

/** The ways to hand a kept file to an engine that cannot reach the controller. */
function keptFileUrls(kept: Kept): { how: string; value: string }[] {
  return [
    { how: "a data: URL", value: `data:application/octet-stream;base64,${kept.file.toString("base64")}` },
    { how: "a file:// URL", value: `file://${kept.path}` },
    { how: "a plain path", value: kept.path },
    { how: "an http URL in the mesh", value: transportFileUrl(kept.broadcast) },
  ];
}

/** The `url=` value for a way that worked; the mesh's http URL when none did. */
function keptFileUrl(kept: Kept, how: string): string {
  return keptFileUrls(kept).find((way) => way.how === how)?.value ?? transportFileUrl(kept.broadcast);
}

/** Restarts the engine's container, as the controller's recovery does, and waits for its API. */
async function restartEngine(engine: Engine): Promise<void> {
  const since = Date.now();
  await dockerAsync(["restart", engine.name], 180_000);
  const answering = { up: false };
  while (!answering.up && Date.now() - since < 240_000) {
    // A restart can give the container another address.
    try {
      engine.ip = addressOn(engine.name, "engines");
      engine.base = `http://${engine.ip}:6878`;
    } catch {
      // Not on the network yet.
    }
    const got = await engineGet(engine, `${engine.base}/webui/api/service?method=get_version&format=json`, 5);
    answering.up = got.ok;
    if (!got.ok) {
      await sleep(2000);
    }
  }
  result(
    `n: restart of ${engine.label}`,
    `its API answers ${answering.up ? "again" : "NOT"} ${seconds(since)}s after the restart began, at ${engine.ip}`,
  );
  const path = (await gatewayPaths()).get(engine.ip);
  say(`${engine.label} is on ${path ?? "no path"} after the restart`);
  if (path !== "direct") {
    await assign(engine, "direct");
  }
}

test.afterAll(async ({ request }) => {
  for (const loop of running) {
    await loop.stop();
  }
  if (undo.controllerPaused) {
    await setControllerPaused(false);
  }
  if (undo.gatewayEgressIp !== "") {
    setLookupBlocked(undo.gatewayEgressIp, false);
    setLookupBlocked(undo.gatewayEgressIp, false, "reject");
  }
  await resetStack(request);
});

test("experiment 3: kept transport files on blocked direct, and a clean borrow", async ({ request }) => {
  test.setTimeout(44 * 60_000);
  await resetStack(request);
  const [a, b, c] = await broadcasts(3);
  if (a === undefined || b === undefined || c === undefined) {
    throw new Error("three broadcasts are needed");
  }
  const gatewayEgressIp = addressOn(serviceContainer("netgw"), "egress");
  undo.gatewayEgressIp = gatewayEgressIp;
  setLookupBlocked(gatewayEgressIp, false);
  setLookupBlocked(gatewayEgressIp, false, "reject");
  say(
    `runner ${process.env["MESH_ROLE"] ?? "?"} (${process.arch}, ${process.env["E2E_RUNTIME"] ?? "docker"}): ` +
      `gateway egress ${gatewayEgressIp}; broadcasts A=${a.name} B=${b.name} C=${c.name}`,
  );
  const keptA = await keptFile(a);
  const keptB = await keptFile(b);
  const keptC = await keptFile(c);
  say(
    `transport files: A ${String(keptA.file.length)} bytes, B ${String(keptB.file.length)}, C ${String(keptC.file.length)}`,
  );

  // Two engines, started by the controller for two streams of A on the tunnel, with the lookup open.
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
  await setFavourite(request, VPN_PATH);
  const u = await addStream(request, a.infohash, "Exp G (A)");
  const v = await addStream(request, a.contentId, "Exp H (A)");
  for (const stream of [u, v]) {
    const playing = await waitForPlaying(request, stream.id, 300_000);
    expect(playing.path).toBe(VPN_PATH);
  }
  await setFavourite(request, null);
  for (const stream of [u, v]) {
    await waitForSteadyPlaying(request, stream.id);
  }
  const g = engineOf("G", u.id);
  const h = engineOf("H", v.id);
  say(`engines: G ${g.name} ${g.ip}, H ${h.name} ${h.ip}`);

  // From here on nothing but the spec touches the engines.
  await setControllerPaused(true);
  for (const engine of [g, h]) {
    probes.set(engine.label, new Prober(engine));
    const opened = await openSession(engine, "infohash", a.infohash, `exp-stop-${engine.label}`);
    result(`open A on ${engine.label} to stop it`, outcome(opened));
    await stopSession(engine, opened);
  }
  setLookupBlocked(gatewayEgressIp, true);
  say("the lookup is now blocked on the direct path (dropped)");
  await assign(g, "direct");
  await assign(h, "direct");
  for (const [engine, kept] of [
    [g, keptB],
    [h, keptB],
    [h, keptA],
    [h, keptC],
  ] as const) {
    say(`${kept.broadcast.name}'s file in ${engine.label}: ${putFile(engine, kept.path, kept.file)}`);
  }
  await sleep(20_000);
  for (const engine of [g, h]) {
    result(`0 idle on blocked direct [${engine.label}]`, probes.get(engine.label)?.take() ?? "");
  }

  const found = { how: "" };
  await Promise.all([
    step("k: G opens B from its kept file, each way", async () => {
      for (const { how, value } of keptFileUrls(keptB)) {
        const opened = await openReadStop(
          g,
          `B from ${how}`,
          "url",
          value,
          [30],
          `k: B from its kept file as ${how} on G (G never had B), blocked direct`,
        );
        if (opened && found.how === "") {
          found.how = how;
        }
      }
      say(`the first way that worked: ${found.how || "none"}`);
    }),
    step("e: H borrows C by content ID (no engine of this runner has C)", async () => {
      await borrow(h, "C borrowed", "id", c.contentId, [60, 240], "e: C borrowed by content ID on H");
      say(await announced(c));
    }),
  ]);

  await Promise.all([
    step("l: G reads B from its kept file for 10 minutes", async () => {
      await openReadStop(
        g,
        "B long",
        "url",
        keptFileUrl(keptB, found.how),
        [60, 180, 180, 180],
        `l: B from its kept file as ${found.how || "an http URL"} on G, 10 minutes on blocked direct`,
      );
    }),
    step("m, n: H opens B from its kept file, restarts, opens A from its kept file", async () => {
      await openReadStop(
        h,
        "B on H",
        "url",
        keptFileUrl(keptB, found.how),
        [60, 60],
        `m: B from its kept file on H (H never had B; G reads B too), blocked direct`,
      );
      await restartEngine(h);
      say(`A's file in H after the restart: ${putFile(h, keptA.path, keptA.file)}`);
      say(`C's file in H after the restart: ${putFile(h, keptC.path, keptC.file)}`);
      await openReadStop(
        h,
        "A after restart",
        "url",
        keptFileUrl(keptA, found.how),
        [60, 60],
        "n: A from its kept file on H just after its restart, blocked direct",
      );
    }),
  ]);

  setLookupBlocked(gatewayEgressIp, false);
  setLookupBlocked(gatewayEgressIp, true, "reject");
  say("the lookup is now refused on the direct path (TCP reset)");
  await sleep(10_000);
  await Promise.all([
    step("o, p: H opens C under the refusal, by content ID and from its kept file", async () => {
      await openReadStop(h, "C by content ID", "id", c.contentId, [30], "o: C by content ID on H, lookup refused");
      await openReadStop(
        h,
        "C from file",
        "url",
        keptFileUrl(keptC, found.how),
        [60],
        "p: C from its kept file on H, lookup refused",
      );
    }),
    step("q: G opens A from its kept file under the refusal", async () => {
      putFile(g, keptA.path, keptA.file);
      await openReadStop(
        g,
        "A from file",
        "url",
        keptFileUrl(keptA, found.how),
        [60],
        "q: A from its kept file on G (G played A at the start), lookup refused",
      );
    }),
  ]);

  setLookupBlocked(gatewayEgressIp, false, "reject");
  for (const loop of running) {
    await loop.stop();
  }
  await setControllerPaused(false);

  say("=== RESULTS ===");
  for (const line of results) {
    say(line);
  }
  say(`=== steps that failed: ${failedSteps.length === 0 ? "none" : failedSteps.join(" | ")} ===`);
});
