import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ContainerRuntime } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import { Registry } from "@prometheus-io/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { DockerClient, runtimeOf } from "../src/docker.ts";
import {
  EnginesNetworkCheck,
  enginesNetworkProblem,
  parseInternal,
  RUNTIME_FAILURES_TO_WARN,
} from "../src/engines-network.ts";

/** What `GET /version` answered, cut down, from Podman 4.9.3's Docker-compatible API. */
const PODMAN_VERSION = {
  Platform: { Name: "linux/amd64/ubuntu-24.04" },
  Components: [
    { Name: "Podman Engine", Version: "4.9.3", Details: { APIVersion: "4.9.3", MinAPIVersion: "4.0.0" } },
    { Name: "Conmon", Version: "conmon version 2.1.10, commit: unknown" },
    { Name: "OCI Runtime (runc)", Version: "runc version 1.5.3" },
  ],
  Version: "4.9.3",
  ApiVersion: "1.41",
};

/** The same from Docker 29.9.3. */
const DOCKER_VERSION = {
  Platform: { Name: "Docker Engine - Community" },
  Version: "29.9.3",
  ApiVersion: "1.56",
  Components: [
    { Name: "Engine", Version: "29.9.3", Details: { ApiVersion: "1.56", MinAPIVersion: "1.40" } },
    { Name: "containerd", Version: "v2.4.2" },
    { Name: "runc", Version: "1.5.3" },
    { Name: "docker-init", Version: "0.19.0" },
  ],
};

interface Logged {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  fields: Record<string, unknown>;
}

function recordingLogger(): { logger: Logger; lines: Logged[] } {
  const lines: Logged[] = [];
  const at =
    (level: Logged["level"]) =>
    (first: Record<string, unknown> | string, message?: string): void => {
      // pino takes the message alone, or fields and then the message.
      lines.push(
        typeof first === "string" ? { level, message: first, fields: {} } : { level, message: message!, fields: first },
      );
    };
  const logger = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") } as unknown as Logger;
  return { logger, lines };
}

/** The gauge's series in the registry's text format. */
async function gaugeLines(registry: Registry): Promise<string[]> {
  const text = await registry.metrics();
  return text.split("\n").filter((line) => line.startsWith("aceswarm_engines_network_setting_wrong{"));
}

describe("which runtime the Docker API is", () => {
  test("Podman names its engine component, Docker calls its own Engine", () => {
    expect(runtimeOf(PODMAN_VERSION)).toBe("podman");
    expect(runtimeOf(DOCKER_VERSION)).toBe("docker");
    // Rootless Docker lists rootlesskit next to its Engine.
    expect(runtimeOf({ Components: [...DOCKER_VERSION.Components, { Name: "rootlesskit" }] })).toBe("docker");
  });

  test("an answer that names neither, or isn't one, gives none", () => {
    for (const answer of [
      {},
      null,
      "OK",
      { Components: null },
      { Components: [{ Name: "containerd" }] },
      { Components: [{ Name: 3 }, {}] },
      { Components: [null] },
      // A Docker without components (API versions before 1.35) can't be told apart from others.
      { Version: "17.06.0-ce", ApiVersion: "1.30" },
    ]) {
      expect(runtimeOf(answer), JSON.stringify(answer)).toBeUndefined();
    }
  });

  describe("asked through the API", () => {
    let server: Server | undefined;
    afterEach(async () => {
      await new Promise((resolve) => server?.close(resolve));
    });

    async function api(answer: (path: string) => { status: number; body: unknown }): Promise<DockerClient> {
      server = createServer((request, response) => {
        const { status, body } = answer(request.url ?? "");
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      });
      await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      return new DockerClient(`http://127.0.0.1:${String(port)}`);
    }

    test("reads GET /version", async () => {
      const asked: string[] = [];
      const docker = await api((path) => {
        asked.push(path);
        return { status: 200, body: PODMAN_VERSION };
      });
      expect(await docker.runtime()).toBe("podman");
      expect(asked).toEqual(["/version"]);
    });

    test("throws when the proxy refuses it", async () => {
      const docker = await api(() => ({ status: 403, body: { message: "Forbidden" } }));
      await expect(docker.runtime()).rejects.toThrow(/GET \/version returned 403/);
    });
  });
});

test("the setting is read the way Compose reads the network's internal flag", () => {
  for (const value of ["true", "True", "TRUE", "yes", "y", "on", " true "]) {
    expect(parseInternal(value), value).toBe(true);
  }
  for (const value of ["", "false", "False", "no", "n", "off", "0"]) {
    expect(parseInternal(value), value).toBe(false);
  }
  // An older compose.yaml doesn't pass it: then it isn't known.
  expect(loadConfig({}).ENGINES_NETWORK_INTERNAL).toBeUndefined();
  expect(loadConfig({ ENGINES_NETWORK_INTERNAL: "true" }).ENGINES_NETWORK_INTERNAL).toBe(true);
  expect(loadConfig({ ENGINES_NETWORK_INTERNAL: "false" }).ENGINES_NETWORK_INTERNAL).toBe(false);
});

test("Docker wants a normal engines network and Podman an internal one", () => {
  expect(enginesNetworkProblem("docker", false)).toBeNull();
  expect(enginesNetworkProblem("podman", true)).toBeNull();
  const onPodman = enginesNetworkProblem("podman", false);
  expect(onPodman).toMatch(/runs on Podman/);
  // Only where Podman masquerades the engines' traffic.
  expect(onPodman).toMatch(/where it does, the network gateway drops the engines' traffic and streams don't start/);
  expect(onPodman).toMatch(/Set ACESWARM_ENGINES_INTERNAL=true in \.env/);
  expect(onPodman).toMatch(/docker compose down, then docker compose up -d\.$/);
  const onDocker = enginesNetworkProblem("docker", true);
  expect(onDocker).toMatch(/runs on Docker/);
  expect(onDocker).toMatch(/so streams don't start/);
  expect(onDocker).toMatch(/Set ACESWARM_ENGINES_INTERNAL=false in \.env/);
  expect(onDocker).toMatch(/docker compose down, then docker compose up -d\.$/);
});

describe("the check", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("asks until the API answers, then says the setting suits it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answers: (ContainerRuntime | Error)[] = [new Error("proxy starting"), new Error("proxy starting"), "docker"];
    const runtime = vi.fn((): Promise<ContainerRuntime> => {
      const answer = answers.shift()!;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    });
    const { logger, lines } = recordingLogger();
    const registry = new Registry();
    const check = new EnginesNetworkCheck({ runtime, internal: false, logger, registry, retryMs: 1000 });
    check.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime).toHaveBeenCalledTimes(1);
    // Nothing is known yet: no metric, no problem.
    expect(check.view()).toEqual({ runtime: null, internal: false, problem: null });
    expect(await gaugeLines(registry)).toEqual([]);
    await vi.advanceTimersByTimeAsync(999);
    expect(runtime).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2001);
    expect(runtime).toHaveBeenCalledTimes(3);
    expect(check.view()).toEqual({ runtime: "docker", internal: false, problem: null });
    expect(await gaugeLines(registry)).toEqual([
      'aceswarm_engines_network_setting_wrong{runtime="docker",internal="false"} 0',
    ]);
    expect(lines.filter(({ level }) => level !== "debug")).toEqual([
      {
        level: "info",
        message: "the engines network suits the container runtime",
        fields: { runtime: "docker", enginesNetworkInternal: false },
      },
    ]);
    // Once known, it is not asked again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtime).toHaveBeenCalledTimes(3);
    check.stop();
  });

  test("a wrong setting goes to the log as an error, again and again, to the view and to the metric", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { logger, lines } = recordingLogger();
    const registry = new Registry();
    const check = new EnginesNetworkCheck({
      runtime: () => Promise.resolve("podman"),
      internal: false,
      logger,
      registry,
      logEveryMs: 10_000,
    });
    check.start();
    await vi.advanceTimersByTimeAsync(0);
    const problem = enginesNetworkProblem("podman", false);
    expect(check.view()).toEqual({ runtime: "podman", internal: false, problem });
    expect(await gaugeLines(registry)).toEqual([
      'aceswarm_engines_network_setting_wrong{runtime="podman",internal="false"} 1',
    ]);
    const errors = (): Logged[] => lines.filter(({ level }) => level === "error");
    expect(errors()).toEqual([
      { level: "error", message: problem, fields: { runtime: "podman", enginesNetworkInternal: false } },
    ]);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(errors()).toHaveLength(3);
    check.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors()).toHaveLength(3);
  });

  test("an API that is neither Docker's nor Podman's is not checked", async () => {
    const { logger, lines } = recordingLogger();
    const registry = new Registry();
    const runtime = vi.fn((): Promise<ContainerRuntime | undefined> => Promise.resolve(undefined));
    const check = new EnginesNetworkCheck({ runtime, internal: true, logger, registry, retryMs: 1 });
    check.start();
    await vi.waitFor(() => {
      expect(lines.map(({ level }) => level)).toEqual(["warn"]);
    });
    expect(lines[0]!.message).toMatch(/ACESWARM_ENGINES_INTERNAL is not checked/);
    expect(check.view()).toEqual({ runtime: null, internal: true, problem: null });
    expect(await gaugeLines(registry)).toEqual([]);
    expect(runtime).toHaveBeenCalledTimes(1);
  });

  test("says once when the API has not answered for a minute, and goes on asking", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answers = 0;
    const runtime = vi.fn((): Promise<ContainerRuntime> => {
      answers += 1;
      return answers > 10 ? Promise.resolve("podman") : Promise.reject(new Error("403 Forbidden"));
    });
    const { logger, lines } = recordingLogger();
    const check = new EnginesNetworkCheck({ runtime, internal: true, logger, retryMs: 10_000 });
    check.start();
    const warnings = (): Logged[] => lines.filter(({ level }) => level === "warn");
    // The first ask is at once, then one every 10 s.
    await vi.advanceTimersByTimeAsync((RUNTIME_FAILURES_TO_WARN - 1) * 10_000 - 1);
    expect(runtime).toHaveBeenCalledTimes(RUNTIME_FAILURES_TO_WARN - 1);
    expect(warnings()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime).toHaveBeenCalledTimes(RUNTIME_FAILURES_TO_WARN);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]!.message).toMatch(/has not said which runtime it is for a minute/);
    expect(warnings()[0]!.fields["err"]).toEqual(new Error("403 Forbidden"));
    await vi.advanceTimersByTimeAsync(5 * 10_000);
    expect(runtime).toHaveBeenCalledTimes(11);
    expect(warnings()).toHaveLength(1);
    expect(check.view()).toEqual({ runtime: "podman", internal: true, problem: null });
    check.stop();
  });

  test("doesn't run when compose.yaml doesn't pass the setting, and says so", async () => {
    const { logger, lines } = recordingLogger();
    const registry = new Registry();
    const runtime = vi.fn((): Promise<ContainerRuntime> => Promise.resolve("podman"));
    const check = new EnginesNetworkCheck({ runtime, internal: undefined, logger, registry });
    check.start();
    await Promise.resolve();
    expect(runtime).not.toHaveBeenCalled();
    expect(lines.map(({ level, message }) => [level, message])).toEqual([
      ["info", expect.stringMatching(/doesn't pass the controller ACESWARM_ENGINES_INTERNAL/)],
    ]);
    expect(check.view()).toEqual({ runtime: null, internal: null, problem: null });
    expect(await gaugeLines(registry)).toEqual([]);
    check.stop();
  });

  test("stops asking once stopped", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const runtime = vi.fn((): Promise<ContainerRuntime> => Promise.reject(new Error("no answer")));
    const check = new EnginesNetworkCheck({
      runtime,
      internal: false,
      logger: recordingLogger().logger,
      retryMs: 1000,
    });
    check.start();
    await vi.advanceTimersByTimeAsync(1500);
    expect(runtime).toHaveBeenCalledTimes(2);
    check.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runtime).toHaveBeenCalledTimes(2);
  });

  test("an answer that comes after the stop changes nothing", async () => {
    const { promise, resolve } = Promise.withResolvers<ContainerRuntime>();
    const { logger, lines } = recordingLogger();
    const check = new EnginesNetworkCheck({ runtime: () => promise, internal: false, logger });
    check.start();
    check.stop();
    resolve("podman");
    await promise;
    await Promise.resolve();
    expect(check.view()).toEqual({ runtime: null, internal: false, problem: null });
    expect(lines).toEqual([]);
  });
});
