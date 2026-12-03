import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import {
  addStream,
  docker,
  engineContainers,
  engineExec,
  resetStack,
  stackUp,
  streamById,
  waitForPlaying,
} from "./helpers.ts";
import { broadcasts } from "./mesh.ts";

/**
 * MEASUREMENT, never merged (branch without a pull request). How much an engine logs, and what it
 * costs in CPU, at the default log level and at debug levels, on each runner of the E2E workflow
 * (Docker x86_64, rootless Podman x86_64, Docker arm64).
 *
 * For each set of engine flags, one after the other on the same runner and the same broadcast: the
 * stack starts again with ENGINE_EXTRA_FLAGS set to them, a stream plays, and its engine is
 * measured over MEASURE_MS once it plays: bytes and lines it logged, CPU time of its processes,
 * and the stream's download speed. Its whole log is saved in engine-log-volume/ for the workflow
 * to upload.
 *
 * It only fails when its own setup fails. Every line it prints starts with "[logvol", and the
 * results are printed again together at the end.
 */

const VARIANTS = [
  { name: "default", flags: "" },
  { name: "debug-root", flags: "--log-debug 1 --log-modules root:D" },
  { name: "verbose-355", flags: "--log-debug 355 --log-stdout-level debug" },
] as const;

const MEASURE_MS = 8 * 60_000;
const SAMPLE_MS = 30_000;
/** USER_HZ: the unit of utime and stime in /proc/<pid>/stat on Linux. */
const TICKS_PER_SECOND = 100;
const OUT_DIR = path.resolve("engine-log-volume");

const startedAt = Date.now();
const results: string[] = [];

function say(text: string): void {
  const at = String(Math.round((Date.now() - startedAt) / 1000)).padStart(5, " ");
  process.stdout.write(`[logvol +${at}s] ${text}\n`);
}

function result(text: string): void {
  results.push(text);
  say(`RESULT ${text}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Bytes and lines the engine logged so far, stdout and stderr both, without buffering them here. */
function logSize(engine: string): { bytes: number; lines: number } {
  const out = execFileSync("sh", ["-c", 'docker logs "$1" 2>&1 | wc -c -l', "sh", engine], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  const [lines, bytes] = out.trim().split(/\s+/).map(Number);
  return { bytes: bytes ?? NaN, lines: lines ?? NaN };
}

function saveLog(engine: string, file: string): void {
  execFileSync("sh", ["-c", 'docker logs "$1" > "$2" 2>&1', "sh", engine, file]);
}

/** CPU seconds used so far by the container's processes that still run (utime + stime). */
function cpuSeconds(engine: string): number {
  const stats = engineExec(engine, "sh", "-c", "cat /proc/[0-9]*/stat 2>/dev/null");
  let ticks = 0;
  for (const line of stats.split("\n")) {
    const close = line.lastIndexOf(")");
    if (close === -1) {
      continue;
    }
    // After the command's closing parenthesis: state is field 3, utime 14 and stime 15.
    const fields = line.slice(close + 2).split(" ");
    ticks += Number(fields[11]) + Number(fields[12]);
  }
  return ticks / TICKS_PER_SECOND;
}

/** The cgroup's own CPU count in seconds, where the container sees one (cgroup v2), else NaN. */
function cgroupCpuSeconds(engine: string): number {
  try {
    const stat = engineExec(engine, "cat", "/sys/fs/cgroup/cpu.stat");
    const usage = /^usage_usec (\d+)$/m.exec(stat)?.[1];
    return usage === undefined ? NaN : Number(usage) / 1e6;
  } catch {
    return NaN;
  }
}

function memoryMb(engine: string): number {
  try {
    const current = engineExec(engine, "cat", "/sys/fs/cgroup/memory.current").trim();
    return Math.round(Number(current) / 1024 / 1024);
  } catch {
    return NaN;
  }
}

function engineStartedAt(engine: string): number {
  return Date.parse(docker("inspect", "-f", "{{.State.StartedAt}}", engine).trim());
}

async function controllerIsUp(request: APIRequestContext): Promise<void> {
  await expect
    .poll(async () => (await request.get("/healthz").catch(() => undefined))?.ok(), { timeout: 90_000 })
    .toBe(true);
}

function perHour(amount: number, ms: number): number {
  return (amount / ms) * 3_600_000;
}

function mb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(2);
}

test.describe.configure({ mode: "serial" });

test("engine log volume and CPU, default against debug log levels", async ({ request }) => {
  test.setTimeout(44 * 60_000);
  mkdirSync(OUT_DIR, { recursive: true });
  const arch = `${process.arch}${process.env["MESH_ROLE"] === "stack-podman" ? "-podman" : ""}`;
  await resetStack(request);
  const [broadcast] = await broadcasts(1);
  expect(broadcast).toBeDefined();
  say(`runner ${arch}, broadcast ${broadcast!.infohash}`);

  for (const variant of VARIANTS) {
    say(`--- ${variant.name}: ENGINE_EXTRA_FLAGS="${variant.flags}"`);
    try {
      await stackUp({ ENGINE_EXTRA_FLAGS: variant.flags });
      await controllerIsUp(request);
      const stream = await addStream(request, broadcast!.infohash, `Log volume ${variant.name}`);
      const addedAt = Date.now();
      await waitForPlaying(request, stream.id, 240_000);
      const [engine] = engineContainers(stream.id);
      expect(engine).toBeDefined();
      const cmdline = engineExec(engine!, "sh", "-c", String.raw`cat /proc/[0-9]*/cmdline | tr '\0' ' '`);
      const toPlaying = Math.round((Date.now() - addedAt) / 1000);
      say(`engine ${engine!}, playing ${String(toPlaying)} s after the add`);
      say(`command lines: ${cmdline.slice(0, 600)}`);

      const start = {
        at: Date.now(),
        log: logSize(engine!),
        cpu: cpuSeconds(engine!),
        cgroup: cgroupCpuSeconds(engine!),
      };
      const sinceStart = start.at - engineStartedAt(engine!);
      result(
        `${arch} ${variant.name} startup: ${String(start.log.bytes)} B, ${String(start.log.lines)} lines, ` +
          `${start.cpu.toFixed(1)} s CPU (cgroup ${start.cgroup.toFixed(1)} s) in the ${String(Math.round(sinceStart / 1000))} s from container start to playing`,
      );

      const speeds: number[] = [];
      const states: string[] = [];
      while (Date.now() - start.at < MEASURE_MS) {
        await sleep(SAMPLE_MS);
        const view = await streamById(request, stream.id);
        speeds.push(view?.downloadKBps ?? NaN);
        states.push(view?.state ?? "gone");
      }
      const end = {
        at: Date.now(),
        log: logSize(engine!),
        cpu: cpuSeconds(engine!),
        cgroup: cgroupCpuSeconds(engine!),
      };
      const ms = end.at - start.at;
      const bytes = end.log.bytes - start.log.bytes;
      const lines = end.log.lines - start.log.lines;
      const cpu = end.cpu - start.cpu;
      const cgroup = end.cgroup - start.cgroup;
      const speed = speeds.filter((value) => Number.isFinite(value));
      const meanSpeed = speed.reduce((sum, value) => sum + value, 0) / Math.max(1, speed.length);
      const linesPerHour = Math.round(perHour(lines, ms));
      result(
        `${arch} ${variant.name} playing: ${mb(perHour(bytes, ms))} MiB/h of log, ${String(linesPerHour)} lines/h, ` +
          `CPU ${((cpu / (ms / 1000)) * 100).toFixed(2)} % of a core (cgroup ${((cgroup / (ms / 1000)) * 100).toFixed(2)} %), ` +
          `download ${meanSpeed.toFixed(0)} KiB/s, memory ${String(memoryMb(engine!))} MiB, over ${String(Math.round(ms / 1000))} s; ` +
          `states ${[...new Set(states)].join(",")}`,
      );
      saveLog(engine!, path.join(OUT_DIR, `${arch}-${variant.name}.log`));
    } catch (error) {
      result(
        `${arch} ${variant.name} FAILED: ${(error instanceof Error ? error.message : String(error)).slice(0, 600)}`,
      );
      const names = docker("ps", "-a", "--filter", "label=aceswarm.stack=aceswarm-e2e", "--format", "{{.Names}}");
      for (const engine of names.split("\n")) {
        if (engine.length === 0) {
          continue;
        }
        try {
          saveLog(engine, path.join(OUT_DIR, `${arch}-${variant.name}-FAILED-${engine}.log`));
        } catch {
          // Only for reading afterwards.
        }
      }
    } finally {
      await resetStack(request).catch((error: unknown) => {
        say(`reset failed: ${String(error)}`);
      });
    }
  }

  await stackUp();
  writeFileSync(path.join(OUT_DIR, `${arch}-results.txt`), `${results.join("\n")}\n`);
  say("=== results");
  for (const line of results) {
    say(line);
  }
});
