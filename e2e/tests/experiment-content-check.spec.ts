import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { addStream, compose, resetStack, streamById, waitForPlaying, engineContainers } from "./helpers.ts";
import { broadcasts, setDirectLookupBlocked, setDirectLookupRefused, type Broadcast } from "./mesh.ts";

/**
 * EXPERIMENT, never merged. What the engine's content calls answer without a playback session
 * (get_media_files, analyze_content, analyze_content_multi, get_content_id), how long they take,
 * and whether they need Acestream's lookup servers:
 *
 * 1. On the engine that plays stream A for the controller (it has A): every call, lookup open,
 *    then lookup blocked (dropped). Does the stream keep playing meanwhile?
 * 2. On fresh engines that never had A or B (made here, on the direct path), with the lookup open,
 *    blocked by dropping, and refused (TCP reset): each call's first use for a content.
 * 3. Unknown ids and the wrong kind of id, with the lookup open.
 * 4. On a fresh engine that opened B from its transport file (url=data:) on a blocked path: do the
 *    calls still give B's name and ids?
 *
 * The controller is paused while the fresh engines run, so it does not take their gateway
 * assignments away. It only fails when its own setup fails. Every line it prints starts with
 * "[c4", and the RESULT lines are printed again together at the end.
 */

const BUSYBOX = "/usr/local/lib/aceswarm/busybox";
/** How long one call may take before it counts as no answer. */
const CALL_WAIT_SECONDS = 120;
const RANDOM_A = "0123456789abcdef0123456789abcdef01234567";
const RANDOM_B = "fedcba9876543210fedcba9876543210fedcba98";

const execFileAsync = promisify(execFile);
const startedAt = Date.now();
const results: string[] = [];
const failedSteps: string[] = [];
const undo = { controllerPaused: false, fresh: new Set<string>() };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function seconds(since: number): string {
  return ((Date.now() - since) / 1000).toFixed(1);
}

function say(text: string): void {
  const at = String(Math.round((Date.now() - startedAt) / 1000)).padStart(5, " ");
  process.stdout.write(`[c4 +${at}s] ${text}\n`);
}

function result(question: string, text: string): void {
  results.push(`${question}: ${text}`);
  say(`RESULT ${question}: ${text}`);
}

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

function serviceContainer(service: string): string {
  const [container] = compose("ps", "-q", service).trim().split("\n", 1);
  if (container === undefined || container.length === 0) {
    throw new Error(`${service} has no container`);
  }
  return container;
}

interface Inspected {
  Config?: { Env?: string[] | null; Image?: string };
  HostConfig?: { NetworkMode?: string };
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
}

async function inspect(container: string): Promise<Inspected> {
  const [inspected] = JSON.parse(await dockerAsync(["inspect", container])) as Inspected[];
  if (inspected === undefined) {
    throw new Error(`${container}: nothing to inspect`);
  }
  return inspected;
}

interface Engine {
  label: string;
  name: string;
  base: string;
  ip: string;
}

interface Fetched {
  ok: boolean;
  seconds: string;
  body: string;
}

/** GET from inside the engine's container, as the engine's own user. */
async function engineGet(engine: Engine, url: string, waitSeconds = CALL_WAIT_SECONDS): Promise<Fetched> {
  const since = Date.now();
  try {
    const stdout = await dockerAsync(
      ["exec", "--user", "1000:1000", engine.name, BUSYBOX, "wget", "-T", String(waitSeconds), "-qO-", url],
      (waitSeconds + 30) * 1000,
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

/** One call of the engine's server API, recorded with its time and its whole answer (cut at 1200 characters). */
async function call(engine: Engine, question: string, method: string, params: [string, string][]): Promise<Fetched> {
  const query = new URLSearchParams([["api_version", "3"], ["method", method], ...params]);
  const got = await engineGet(engine, `${engine.base}/server/api?${query.toString()}`);
  const shown = params.map(([key, value]) => `${key}=${value.length > 70 ? `${value.slice(0, 40)}...` : value}`);
  const body = got.body.replaceAll(/\s+/g, " ").slice(0, 1200);
  result(
    `${question} [${engine.label}] ${method} ${shown.join("&")}`,
    `${got.ok ? "answered" : "NO ANSWER"} in ${got.seconds}s: ${body}`,
  );
  return got;
}

interface Ids {
  label: string;
  contentId: string;
  infohash: string;
}

function ids(broadcast: Broadcast, label: string): Ids {
  return { label, contentId: broadcast.contentId, infohash: broadcast.infohash };
}

const calls = {
  mediaByContentId: (engine: Engine, q: string, c: Ids) =>
    call(engine, `${q} ${c.label}`, "get_media_files", [["content_id", c.contentId]]),
  mediaByInfohash: (engine: Engine, q: string, c: Ids) =>
    call(engine, `${q} ${c.label}`, "get_media_files", [["infohash", c.infohash]]),
  analyzeContentId: (engine: Engine, q: string, c: Ids) =>
    call(engine, `${q} ${c.label}`, "analyze_content", [["query", `acestream://${c.contentId}`]]),
  analyzeContentIdParam: (engine: Engine, q: string, c: Ids) =>
    call(engine, `${q} ${c.label}`, "analyze_content", [["query", `acestream:?content_id=${c.contentId}`]]),
  analyzeInfohash: (engine: Engine, q: string, c: Ids) =>
    call(engine, `${q} ${c.label}`, "analyze_content", [["query", `acestream:?infohash=${c.infohash}`]]),
  contentIdOf: (engine: Engine, q: string, c: Ids) =>
    call(engine, `${q} ${c.label}`, "get_content_id", [["infohash", c.infohash]]),
  multi: (engine: Engine, q: string, a: Ids, b: Ids) =>
    call(engine, `${q} ${a.label}+${b.label}+unknown+wrong kind+garbage`, "analyze_content_multi", [
      ["query", `acestream://${a.contentId}`],
      ["query", `acestream:?infohash=${b.infohash}`],
      ["query", `acestream://${RANDOM_A}`],
      ["query", `acestream:?infohash=${RANDOM_B}`],
      ["query", `acestream://${a.infohash}`],
      ["query", "test"],
    ]),
};

/** Sets an engine's path at the gateway, as the controller does. */
async function assign(engine: Engine, path: string): Promise<void> {
  const script = `
    const [url, body] = process.argv.slice(1);
    const response = await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body });
    console.log(JSON.stringify({ status: response.status, body: await response.text() }));
  `;
  const output = await dockerAsync([
    "exec",
    serviceContainer("netgw"),
    "node",
    "--input-type=module",
    "-e",
    script,
    `http://127.0.0.1:8082/assignments/${engine.ip}`,
    JSON.stringify({ path }),
  ]);
  const answer = JSON.parse(output) as { status: number; body: string };
  expect(answer.status, answer.body).toBeLessThan(300);
}

/** What a fresh engine is made from: the controller's own engine, as it made it. */
interface Recipe {
  image: string;
  network: string;
  env: string[];
}

async function recipeOf(container: string): Promise<Recipe> {
  const inspected = await inspect(container);
  const image = inspected.Config?.Image ?? "";
  // The network the engine has an address on: Podman's inspect may not name it in NetworkMode.
  const network =
    Object.entries(inspected.NetworkSettings?.Networks ?? {}).find(
      ([, settings]) => (settings.IPAddress ?? "").length > 0,
    )?.[0] ??
    inspected.HostConfig?.NetworkMode ??
    "";
  const env = (inspected.Config?.Env ?? []).filter((line) => line.startsWith("ACESWARM_"));
  expect(image.length).toBeGreaterThan(0);
  expect(network.length).toBeGreaterThan(0);
  say(`fresh engines: image ${image}, network ${network}, env ${env.join(" ")}`);
  return { image, network, env };
}

/** Starts an engine of our own on the direct path, and waits until its API answers. */
async function freshEngine(recipe: Recipe, label: string): Promise<Engine> {
  const name = `c4-exp-${label}`;
  const since = Date.now();
  await dockerAsync(["rm", "-f", name]).catch(() => "");
  undo.fresh.add(name);
  await dockerAsync([
    "run",
    "-d",
    "--name",
    name,
    "--network",
    recipe.network,
    "--cap-add",
    "NET_ADMIN",
    "--init",
    ...recipe.env.flatMap((line) => ["-e", line]),
    recipe.image,
  ]);
  let ip = "";
  while (ip === "" && Date.now() - since < 60_000) {
    const networks = Object.values((await inspect(name)).NetworkSettings?.Networks ?? {});
    ip = networks.map((network) => network.IPAddress ?? "").find((address) => address.length > 0) ?? "";
    if (ip === "") {
      await sleep(500);
    }
  }
  expect(ip, `${name} got no address`).not.toBe("");
  const engine: Engine = { label, name, ip, base: `http://${ip}:6878` };
  await assign(engine, "direct");
  for (;;) {
    const got = await engineGet(engine, `${engine.base}/webui/api/service?method=get_version&format=json`, 5);
    if (got.ok && got.body.includes("version")) {
      say(`${label}: ${name} at ${ip} answers after ${seconds(since)}s: ${got.body.trim().slice(0, 200)}`);
      return engine;
    }
    if (Date.now() - since > 180_000) {
      throw new Error(`${name} did not answer in 180 s: ${got.body.slice(0, 300)}`);
    }
    await sleep(2000);
  }
}

async function removeFresh(engine: Engine): Promise<void> {
  await dockerAsync(["rm", "-f", engine.name], 60_000).catch(() => "");
  undo.fresh.delete(engine.name);
}

async function setControllerPaused(paused: boolean): Promise<void> {
  await dockerAsync([paused ? "pause" : "unpause", serviceContainer("controller")]);
  undo.controllerPaused = paused;
  say(paused ? "the controller is paused" : "the controller runs again");
}

/** Every call, each on a content it is the first to ask about, spread over four fresh engines. */
async function coldCalls(recipe: Recipe, condition: string, a: Ids, b: Ids): Promise<Engine[]> {
  const labels = ["f1", "f2", "f3", "f4"].map((label) => `${condition.replaceAll(/[^a-z]/g, "")}-${label}`);
  const engines = await Promise.all(labels.map(async (label) => freshEngine(recipe, label)));
  const [f1, f2, f3, f4] = engines as [Engine, Engine, Engine, Engine];
  const q = `${condition}, first ask`;
  await Promise.all([
    (async () => {
      await calls.mediaByContentId(f1, q, a);
      await calls.mediaByInfohash(f1, q, b);
    })(),
    (async () => {
      await calls.analyzeContentId(f2, q, a);
      await calls.analyzeInfohash(f2, q, b);
    })(),
    (async () => {
      await calls.contentIdOf(f3, q, a);
      await calls.analyzeContentIdParam(f3, q, b);
    })(),
    (async () => {
      await calls.multi(f4, q, a, b);
    })(),
  ]);
  return engines;
}

test.afterAll(async ({ request }) => {
  for (const name of undo.fresh) {
    await dockerAsync(["rm", "-f", name], 60_000).catch(() => "");
  }
  if (undo.controllerPaused) {
    await setControllerPaused(false);
  }
  setDirectLookupBlocked(false);
  setDirectLookupRefused(false);
  await resetStack(request);
  process.stdout.write(`\n[c4] ===== ALL RESULTS (${process.env["MESH_ROLE"] ?? "?"}, ${process.arch}) =====\n`);
  for (const line of results) {
    process.stdout.write(`[c4] ${line}\n`);
  }
  process.stdout.write(`[c4] failed steps: ${failedSteps.join(", ") || "none"}\n`);
});

test("experiment: content calls without a session", async ({ request }) => {
  test.setTimeout(44 * 60_000);
  setDirectLookupBlocked(false);
  setDirectLookupRefused(false);
  await resetStack(request);
  const [bcA, bcB] = await broadcasts(2);
  if (bcA === undefined || bcB === undefined) {
    throw new Error("two broadcasts are needed");
  }
  const a = ids(bcA, "A");
  const b = ids(bcB, "B");
  say(
    `runner ${process.env["MESH_ROLE"] ?? "?"} (${process.arch}, ${process.env["E2E_RUNTIME"] ?? "docker"}): ` +
      `A=${bcA.name} cid ${a.contentId} ih ${a.infohash}; B=${bcB.name} cid ${b.contentId} ih ${b.infohash}`,
  );

  // The controller's engine, which plays A on the direct path.
  const stream = await addStream(request, a.infohash, "C4 A");
  const playing = await waitForPlaying(request, stream.id);
  const [ownName] = engineContainers(stream.id);
  if (ownName === undefined) {
    throw new Error("the stream has no engine");
  }
  const ownIp =
    Object.values((await inspect(ownName)).NetworkSettings?.Networks ?? {})
      .map((network) => network.IPAddress ?? "")
      .find((address) => address.length > 0) ?? "";
  const own: Engine = { label: "own engine of A", name: ownName, ip: ownIp, base: `http://${ownIp}:6878` };
  say(
    `stream A plays on ${playing.path ?? "?"}, engine ${ownName} at ${ownIp}, ${String(playing.recoveries)} recoveries`,
  );
  const version = await engineGet(own, `${own.base}/webui/api/service?method=get_version&format=json`, 10);
  result("engine version", version.body.trim());
  const status = await engineGet(own, `${own.base}/server/api?api_version=3&method=get_status`, 10);
  result("engine get_status", status.body.trim().slice(0, 600));

  await step("1. the engine that plays A, lookup open", async () => {
    const q = "1 own engine, lookup open";
    await calls.mediaByInfohash(own, q, a);
    await calls.mediaByContentId(own, q, a);
    await calls.analyzeContentId(own, q, a);
    await calls.analyzeContentIdParam(own, q, a);
    await calls.analyzeInfohash(own, q, a);
    await calls.contentIdOf(own, q, a);
    // A bare 40 hex value: does the engine tell which kind it is?
    await call(own, `${q} A bare content ID`, "analyze_content", [["query", a.contentId]]);
    await call(own, `${q} A bare infohash`, "analyze_content", [["query", a.infohash]]);
    await call(own, `${q} A`, "get_media_files", [
      ["infohash", a.infohash],
      ["mode", "full"],
    ]);
  });

  await step("1b. the engine that plays A, lookup dropped", async () => {
    setDirectLookupBlocked(true);
    try {
      const q = "1b own engine, lookup dropped";
      await calls.mediaByInfohash(own, q, a);
      await calls.analyzeContentId(own, q, a);
      await calls.analyzeInfohash(own, q, a);
      await calls.contentIdOf(own, q, a);
      // B, which this engine never had.
      await calls.analyzeContentId(own, q, b);
    } finally {
      setDirectLookupBlocked(false);
    }
  });

  await step("1c. stream A after the calls", async () => {
    await sleep(30_000);
    const now = await streamById(request, stream.id);
    result(
      "1c stream A after the calls on its engine",
      `state ${now?.state ?? "?"}, engine ${now?.engine?.name ?? "none"}, recoveries ${String(now?.recoveries ?? "?")} (were ${String(playing.recoveries)})`,
    );
  });

  const recipe = await recipeOf(ownName);
  await setControllerPaused(true);

  let keptB = "";
  await step("2. fresh engines, lookup open", async () => {
    const engines = await coldCalls(recipe, "2 open", a, b);
    const [f1, f2, f3] = engines as [Engine, Engine, Engine, Engine];
    // Asked again, now that each engine had the content once.
    const q = "2 open, asked again";
    await calls.mediaByContentId(f1, q, a);
    await calls.mediaByInfohash(f1, q, a);
    await calls.analyzeInfohash(f1, q, a);
    await calls.contentIdOf(f1, q, b);
    await calls.analyzeContentId(f2, q, b);
    await calls.mediaByContentId(f3, q, a);
    // B's transport file, for step 4.
    const query = new URLSearchParams({
      api_version: "3",
      method: "get_media_files",
      infohash: b.infohash,
      dump_transport_file: "1",
    });
    const dumped = await engineGet(f1, `${f1.base}/server/api?${query.toString()}`);
    keptB =
      (JSON.parse(dumped.body) as { result?: { transport_file_data?: string } }).result?.transport_file_data ?? "";
    say(`B's transport file from f1: ${String(keptB.length)} base64 characters in ${dumped.seconds}s`);
    // Unknown ids, and the wrong kind of id.
    const u = "3 unknown or wrong kind, lookup open";
    await call(f1, `${u} unknown`, "get_media_files", [["content_id", RANDOM_A]]);
    await call(f1, `${u} unknown`, "get_media_files", [["infohash", RANDOM_B]]);
    await call(f2, `${u} unknown`, "analyze_content", [["query", `acestream://${RANDOM_A}`]]);
    await call(f2, `${u} unknown`, "analyze_content", [["query", `acestream:?infohash=${RANDOM_B}`]]);
    await call(f3, `${u} unknown`, "get_content_id", [["infohash", RANDOM_B]]);
    await call(f3, `${u} B infohash as content ID`, "get_media_files", [["content_id", b.infohash]]);
    await call(f3, `${u} B content ID as infohash`, "analyze_content", [
      ["query", `acestream:?infohash=${b.contentId}`],
    ]);
    for (const engine of engines) {
      await removeFresh(engine);
    }
  });

  await step("2b. fresh engines, lookup dropped", async () => {
    setDirectLookupBlocked(true);
    try {
      const engines = await coldCalls(recipe, "2b dropped", a, b);
      for (const engine of engines) {
        await removeFresh(engine);
      }
    } finally {
      setDirectLookupBlocked(false);
    }
  });

  await step("2c. fresh engines, lookup refused", async () => {
    setDirectLookupRefused(true);
    try {
      const engines = await coldCalls(recipe, "2c refused", a, b);
      for (const engine of engines) {
        await removeFresh(engine);
      }
    } finally {
      setDirectLookupRefused(false);
    }
  });

  await step("4. a fresh engine that opened B from its transport file, lookup dropped", async () => {
    expect(keptB.length).toBeGreaterThan(0);
    setDirectLookupBlocked(true);
    let engine: Engine | undefined;
    try {
      engine = await freshEngine(recipe, "kept-file");
      const open = new URLSearchParams({
        url: `data:application/octet-stream;base64,${keptB}`,
        format: "json",
        pid: "c4-kept-file",
      });
      const opened = await engineGet(engine, `${engine.base}/ace/getstream?${open.toString()}`);
      result("4 open B from its kept file, lookup dropped", `${opened.seconds}s: ${opened.body.trim().slice(0, 300)}`);
      const q = "4 engine that opened B from its file, lookup dropped";
      await calls.mediaByInfohash(engine, q, b);
      await calls.analyzeInfohash(engine, q, b);
      await calls.contentIdOf(engine, q, b);
      await calls.analyzeContentId(engine, q, b);
    } finally {
      setDirectLookupBlocked(false);
      if (engine !== undefined) {
        await removeFresh(engine);
      }
    }
  });

  await setControllerPaused(false);
  say(`done; failed steps: ${failedSteps.join(", ") || "none"}`);
});
