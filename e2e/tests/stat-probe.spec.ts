import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import {
  addStream,
  docker,
  engineContainers,
  engineExec,
  fetchFromEngine,
  pipelineStatus,
  resetStack,
  stackUp,
  waitForPlaying,
} from "./helpers.ts";
import { broadcasts, setBroadcastBlocked, type Broadcast } from "./mesh.ts";

/**
 * Measurement only (throwaway, never merged): what an engine's stat answer and version answer
 * carry, on a memory cache, through a broadcast stall, and with the cache on disk.
 */
test.describe.configure({ mode: "serial" });

const ENGINE_IMAGE = "aceswarm-engine:e2e";
const DISK_CACHE_MB = 64;
const bc: Broadcast[] = [];
const run = { dir: "", onDisk: false };
const t0 = Date.now();

function log(tag: string, value: unknown): void {
  const line = `PROBE ${process.arch} t=${String(Math.round((Date.now() - t0) / 1000))}s ${tag} ${typeof value === "string" ? value : JSON.stringify(value)}`;
  process.stdout.write(`${line}\n`);
}

async function controllerIsUp(request: APIRequestContext): Promise<void> {
  await expect
    .poll(async () => (await request.get("/healthz").catch(() => undefined))?.ok(), { timeout: 60_000 })
    .toBe(true);
}

/** The stat URL of the session the transcoder reads, from its playback URL. */
function statUrl(streamId: string): string | undefined {
  const source = pipelineStatus(streamId)?.source;
  return source?.replace("/ace/r/", "/ace/stat/");
}

function probeStat(streamId: string, engine: string, tag: string): void {
  try {
    const url = statUrl(streamId);
    if (url === undefined) {
      log(tag, "no pipeline");
      return;
    }
    const answer = fetchFromEngine(engine, url);
    log(tag, answer.ok ? answer.output.trim() : `FAILED ${url} ${answer.output}`);
  } catch (error) {
    log(tag, `ERROR ${String(error)}`);
  }
}

function probeVersion(streamId: string, engine: string): void {
  const source = pipelineStatus(streamId)?.source;
  log("source", source ?? "none");
  if (source === undefined) {
    return;
  }
  const origin = new URL(source).origin;
  for (const pathname of [
    "/webui/api/service?method=get_version&format=json",
    "/server/api?api_version=3&method=get_version",
  ]) {
    const answer = fetchFromEngine(engine, `${origin}${pathname}`);
    log(`version ${pathname}`, answer.ok ? answer.output.trim() : `FAILED ${answer.output}`);
  }
}

function cacheFiles(engine: string): string {
  return engineExec(engine, "sh", "-c", "find /cache -type f -name 'live.*' -exec stat -c '%n %s' {} +").replaceAll(
    "\n",
    " | ",
  );
}

async function sample(
  streamId: string,
  tag: string,
  seconds: number,
  everyMs: number,
  extra?: (engine: string) => string,
): Promise<void> {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const [engine] = engineContainers(streamId);
    if (engine === undefined) {
      log(tag, "no engine");
    } else {
      probeStat(streamId, engine, tag);
      if (extra !== undefined) {
        try {
          log(`${tag} extra`, extra(engine));
        } catch (error) {
          log(`${tag} extra`, `ERROR ${String(error)}`);
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

test.beforeAll(async ({ request }) => {
  await resetStack(request);
  bc.push(...(await broadcasts(2)));
  run.dir = mkdtempSync(path.join(process.env["RUNNER_TEMP"] ?? tmpdir(), "aceswarm-e2e-probe-"));
  chmodSync(run.dir, 0o755);
});

test.afterAll(async ({ request }) => {
  for (const broadcast of bc) {
    setBroadcastBlocked(broadcast, false);
  }
  if (run.onDisk) {
    await stackUp();
    await controllerIsUp(request);
  }
  await resetStack(request);
  try {
    docker(
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "/usr/local/lib/aceswarm/busybox",
      "-v",
      `${run.dir}:/cache`,
      ENGINE_IMAGE,
      "sh",
      "-c",
      "rm -rf /cache/engine-* /cache/.aceswarm-*",
    );
    rmSync(run.dir, { recursive: true, force: true });
  } catch {
    // Throwaway runner.
  }
});

test("stat answers on a memory cache, through a stall", async ({ request }) => {
  test.setTimeout(900_000);
  const stream = await addStream(request, bc[0]!.infohash, "Probe memory");
  await waitForPlaying(request, stream.id);
  const [engine] = engineContainers(stream.id);
  expect(engine).toBeDefined();
  probeVersion(stream.id, engine!);
  await sample(stream.id, "memory", 90, 5000);
  setBroadcastBlocked(bc[0]!, true);
  await sample(stream.id, "blocked", 150, 3000);
  setBroadcastBlocked(bc[0]!, false);
  await sample(stream.id, "unblocked", 150, 3000);
  const removed = await request.delete(`/api/streams/${stream.id}`);
  expect(removed.ok()).toBe(true);
});

test("stat answers with the cache on disk", async ({ request }) => {
  test.setTimeout(900_000);
  run.onDisk = true;
  await stackUp({ ENGINE_CACHE_DIR: run.dir, ENGINE_DISK_CACHE_MB: String(DISK_CACHE_MB) });
  await controllerIsUp(request);
  const stream = await addStream(request, bc[1]!.infohash, "Probe disk");
  await waitForPlaying(request, stream.id);
  const [engine] = engineContainers(stream.id);
  expect(engine).toBeDefined();
  probeVersion(stream.id, engine!);
  await sample(stream.id, "disk", 240, 10_000, cacheFiles);
});
