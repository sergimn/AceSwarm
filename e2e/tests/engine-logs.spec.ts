import { execFileSync } from "node:child_process";
import { expect, test, type APIRequestContext } from "@playwright/test";
import {
  addStream,
  attachServiceState,
  docker,
  engineContainers,
  resetStack,
  stackUp,
  waitForPlaying,
} from "./helpers.ts";
import { broadcasts, type Broadcast } from "./mesh.ts";

/**
 * Engines log at ENGINE_LOG_LEVEL, debug by default, and every line of theirs says its level, which
 * engine/sitecustomize.py adds to the engine's own format. The second test restarts the controller
 * with ENGINE_LOG_LEVEL=info, as an edit of `.env` and `docker compose up -d` do, and puts the stack
 * back at the end. Both engines run it: the arm64 leg of the E2E workflow runs this spec too.
 */
test.describe.configure({ mode: "serial" });

test.afterEach(async () => {
  const testInfo = test.info();
  if (testInfo.status !== testInfo.expectedStatus) {
    await attachServiceState("controller");
  }
});

/**
 * A line in the engine's own format, which has the time to the millisecond: "time|level|thread|
 * logger|message". Lines of the engine's wrappers, which have no level, have no milliseconds.
 */
const ENGINE_LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3}\|/;
const LEVELLED_LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3}\|(?:debug|info|warning|error|critical)\|/i;

const bc: Broadcast[] = [];
const run = {
  /** Whether the controller runs with ENGINE_LOG_LEVEL=info right now. */
  lowered: false,
};

async function controllerIsUp(request: APIRequestContext): Promise<void> {
  await expect
    .poll(async () => (await request.get("/healthz").catch(() => undefined))?.ok(), { timeout: 60_000 })
    .toBe(true);
}

/** The engine's own lines, which it writes to stdout. A debug log soon outgrows `docker`'s 1 MB buffer. */
function engineLines(engine: string): string[] {
  return execFileSync("docker", ["logs", engine], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  })
    .split("\n")
    .filter((line) => ENGINE_LINE.test(line));
}

/** How many of the engine's lines there are at each level, lower case. */
function linesByLevel(lines: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of lines) {
    const level = line.split("|", 3)[1]?.toLowerCase() ?? "";
    counts[level] = (counts[level] ?? 0) + 1;
  }
  return counts;
}

async function playingEngine(request: APIRequestContext, name: string): Promise<string> {
  const stream = await addStream(request, bc[0]!.infohash, name);
  await waitForPlaying(request, stream.id);
  const [engine] = engineContainers(stream.id);
  expect(engine).toBeDefined();
  return engine!;
}

test.beforeAll(async ({ request }) => {
  await resetStack(request);
  bc.push(...(await broadcasts(1)));
});

test.afterAll(async ({ request }) => {
  if (run.lowered) {
    await stackUp();
    await controllerIsUp(request);
  }
  await resetStack(request);
});

test("an engine logs at debug level by default, and every line says its level", async ({ request }) => {
  const engine = await playingEngine(request, "Engine logs");
  expect(docker("inspect", "-f", "{{json .Config.Env}}", engine)).toContain('"ACESWARM_ENGINE_LOG_LEVEL=debug"');

  // A playing engine logs debug lines all the time, next to its info lines from the start.
  await expect
    .poll(() => linesByLevel(engineLines(engine)), { timeout: 60_000 })
    .toMatchObject({ debug: expect.any(Number), info: expect.any(Number) });
  const lines = engineLines(engine);
  expect(lines.filter((line) => !LEVELLED_LINE.test(line))).toEqual([]);
  expect(
    lines.some((line) => /\|acestream\|enable debug: [1-9]/.test(line)),
    "the engine says debug is on",
  ).toBe(true);
});

test("ENGINE_LOG_LEVEL=info: engines that start after the change log no debug lines", async ({ request }) => {
  await resetStack(request);
  run.lowered = true;
  await stackUp({ ENGINE_LOG_LEVEL: "info" });
  await controllerIsUp(request);

  const engine = await playingEngine(request, "Engine logs at info");
  expect(docker("inspect", "-f", "{{json .Config.Env}}", engine)).toContain('"ACESWARM_ENGINE_LOG_LEVEL=info"');
  await expect.poll(() => linesByLevel(engineLines(engine))["info"] ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
  // The stream plays on for a while, which logs debug lines at the debug level.
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  const lines = engineLines(engine);
  expect(lines.filter((line) => !LEVELLED_LINE.test(line))).toEqual([]);
  expect(linesByLevel(lines)["debug"] ?? 0, "debug lines at info").toBe(0);
});
