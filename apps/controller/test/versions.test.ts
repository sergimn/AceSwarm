import type { ServiceVersion } from "@aceswarm/shared/api-types";
import { HttpError } from "@aceswarm/shared/http";
import { createLogger, type Logger } from "@aceswarm/shared/logger";
import { Registry } from "@prometheus-io/client";
import { describe, expect, it } from "vitest";
import type { ContainerDetails, ContainerSummary, ImageDetails } from "../src/docker.ts";
import { VersionCheck } from "../src/versions.ts";

interface FakeEngine {
  id: string;
  state?: string;
  env?: string[] | null;
  /** The id of its image. */
  image?: string;
}

/** The engine image, as `GET /images/{name}/json` describes it; none while it isn't there. */
interface FakeImage {
  id: string;
  env: string[];
}

type Answer = string | Error | { version: string; commit: string };

interface Line {
  level: "info" | "warn";
  fields: Record<string, unknown>;
  msg: string;
}

/** A logger that keeps the lines at info and warn. */
function recordingLogger(lines: Line[]): Logger {
  const logger = {
    child: () => logger,
    debug: () => undefined,
    info: (fields: Record<string, unknown>, msg: string) => {
      lines.push({ level: "info", fields, msg });
    },
    warn: (fields: Record<string, unknown>, msg: string) => {
      lines.push({ level: "warn", fields, msg });
    },
  };
  return logger as unknown as Logger;
}

function setUp(
  engines: FakeEngine[],
  answers: Record<string, Answer>,
  options: {
    registry?: Registry;
    logger?: Logger;
    own?: { version: string; commit: string };
    image?: FakeImage;
  } = {},
) {
  const inspected: string[] = [];
  const state: { image: FakeImage | undefined } = { image: options.image };
  const docker = {
    inspectImage: (reference: string): Promise<ImageDetails | undefined> => {
      expect(reference).toBe("example/engine:1");
      return Promise.resolve(
        state.image === undefined ? undefined : { Id: state.image.id, Config: { Env: state.image.env } },
      );
    },
    listContainers: (labels: Record<string, string>): Promise<ContainerSummary[]> => {
      expect(labels).toEqual({ "aceswarm.stack": "aceswarm", "aceswarm.role": "engine" });
      return Promise.resolve(
        engines.map((engine) => ({
          Id: engine.id,
          Names: [],
          State: engine.state ?? "running",
          Labels: {},
          ...(engine.image !== undefined && { ImageID: engine.image }),
        })),
      );
    },
    inspectContainer: (id: string): Promise<ContainerDetails | undefined> => {
      inspected.push(id);
      const engine = engines.find((candidate) => candidate.id === id);
      return Promise.resolve(
        engine === undefined ? undefined : ({ Id: id, Config: { Labels: {}, Env: engine.env } } as ContainerDetails),
      );
    },
  };
  const fetchVersion = (url: string): Promise<ServiceVersion> => {
    const answer = answers[url] ?? new Error("no answer");
    if (answer instanceof Error) {
      return Promise.reject(answer);
    }
    return Promise.resolve(
      typeof answer === "string"
        ? { service: url, version: answer, commit: "" }
        : { service: url, version: answer.version, commit: answer.commit },
    );
  };
  const check = new VersionCheck({
    own: options.own ?? { version: "1.2.0", commit: "abc123" },
    services: [
      { service: "transcoder", url: "http://transcoder" },
      { service: "netgw", url: "http://netgw" },
    ],
    engineImage: "example/engine:1",
    docker,
    stack: "aceswarm",
    logger: options.logger ?? createLogger("test", "silent"),
    fetchVersion,
    ...(options.registry !== undefined && { registry: options.registry }),
  });
  return { check, inspected, engines, answers, state };
}

describe("VersionCheck", () => {
  it("knows no other part's version before it asked", () => {
    const { check } = setUp([], {});
    expect(check.view()).toEqual({
      version: "1.2.0",
      commit: "abc123",
      services: [
        { service: "controller", version: "1.2.0", commit: "abc123" },
        { service: "transcoder", version: null, commit: "" },
        { service: "netgw", version: null, commit: "" },
      ],
      engineImage: null,
      engines: [],
    });
  });

  it("collects each service's version and the running engines by version and commit", async () => {
    const { check } = setUp(
      [
        { id: "a", env: ["PATH=/bin", "ACESWARM_VERSION=1.2.0", "ACESWARM_COMMIT=abc123"] },
        { id: "b", env: ["ACESWARM_VERSION=1.1.0", "ACESWARM_COMMIT=def456"] },
        { id: "c", env: ["ACESWARM_VERSION=1.1.0", "ACESWARM_COMMIT=def456"] },
        { id: "d", env: null },
        { id: "e", state: "exited", env: ["ACESWARM_VERSION=1.0.0"] },
      ],
      { "http://transcoder": { version: "1.2.0", commit: "abc123" }, "http://netgw": "1.1.0" },
    );
    await check.check();
    expect(check.view().services).toEqual([
      { service: "controller", version: "1.2.0", commit: "abc123" },
      { service: "transcoder", version: "1.2.0", commit: "abc123" },
      { service: "netgw", version: "1.1.0", commit: "" },
    ]);
    // Without the engine image, an engine of the controller's build is current.
    expect(check.view().engines).toEqual([
      { version: "1.1.0", commit: "def456", current: false, count: 2 },
      { version: "1.2.0", commit: "abc123", current: true, count: 1 },
      { version: "unknown", commit: "", current: false, count: 1 },
    ]);
  });

  it("exports the running engines by the version and commit of their image", async () => {
    const registry = new Registry();
    const { check } = setUp(
      [
        { id: "a", env: ["ACESWARM_VERSION=1.2.0", "ACESWARM_COMMIT=abc123"] },
        { id: "b", env: ["ACESWARM_VERSION=1.1.0"] },
        { id: "c", env: ["ACESWARM_VERSION=1.1.0"] },
      ],
      {},
      { registry },
    );
    await check.check();
    const lines = (await registry.metrics()).split("\n").filter((line) => line.startsWith("aceswarm_engine_images{"));
    expect(lines).toEqual([
      'aceswarm_engine_images{version="1.1.0",commit=""} 2',
      'aceswarm_engine_images{version="1.2.0",commit="abc123"} 1',
    ]);
  });

  it("keeps a service's last answer while it doesn't answer, and says unknown for one without /version", async () => {
    const { check, answers } = setUp([], { "http://transcoder": "1.2.0", "http://netgw": "1.2.0" });
    await check.check();
    answers["http://transcoder"] = new Error("connection refused");
    answers["http://netgw"] = new HttpError("not found", "http://netgw/version", { status: 404 });
    await check.check();
    expect(check.view().services.slice(1)).toEqual([
      { service: "transcoder", version: "1.2.0", commit: "" },
      { service: "netgw", version: "unknown", commit: "" },
    ]);
  });

  it("inspects each engine once, and forgets engines that are gone", async () => {
    const { check, inspected, engines } = setUp([{ id: "a", env: ["ACESWARM_VERSION=1.1.0"] }], {});
    await check.check();
    engines.push({ id: "b", env: ["ACESWARM_VERSION=1.2.0"] });
    await check.check();
    expect(inspected).toEqual(["a", "b"]);
    engines.shift();
    await check.check();
    expect(check.view().engines).toEqual([{ version: "1.2.0", commit: "", current: true, count: 1 }]);
  });

  it("starts no check while the last one still runs", async () => {
    let listed = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<undefined>();
    const { check } = setUp([], {});
    // A Docker API that answers only once the gate opens.
    Object.assign(check, {
      findEngines: async () => {
        listed += 1;
        await gate;
      },
    });
    const first = check.check();
    await check.check();
    release(undefined);
    await first;
    await check.check();
    expect(listed).toBe(2);
  });

  it("warns once when the services differ, and only logs the engines of another version as info", async () => {
    const lines: Line[] = [];
    const { check, answers, engines } = setUp(
      [
        { id: "a", env: ["ACESWARM_VERSION=1.1.0"] },
        { id: "b", env: ["ACESWARM_VERSION=1.1.0"] },
      ],
      { "http://transcoder": "1.2.0", "http://netgw": "1.1.0" },
      { logger: recordingLogger(lines) },
    );
    await check.check();
    // One old engine goes: the same versions still differ, so nothing new is logged.
    engines.shift();
    await check.check();
    expect(lines).toEqual([
      expect.objectContaining({ level: "warn", fields: { version: "1.2.0", others: "netgw 1.1.0" } }),
      expect.objectContaining({ level: "info", fields: { version: "1.2.0", others: "1.1.0" } }),
    ]);
    lines.length = 0;
    answers["http://netgw"] = "1.2.0";
    engines.shift();
    await check.check();
    expect(lines.map(({ level, msg }) => [level, msg])).toEqual([
      ["info", "every service runs this version"],
      ["info", "every engine runs the engine image"],
    ]);
  });

  it("tells two builds of main apart by their commit", async () => {
    const lines: Line[] = [];
    const { check } = setUp(
      [],
      {
        "http://transcoder": { version: "edge", commit: "0123456789" },
        "http://netgw": { version: "edge", commit: "fedcba9876" },
      },
      { logger: recordingLogger(lines), own: { version: "edge", commit: "0123456789" } },
    );
    await check.check();
    expect(lines).toEqual([
      expect.objectContaining({
        level: "warn",
        fields: { version: "edge (0123456)", others: "netgw edge (fedcba9)" },
      }),
    ]);
  });

  it("tells the engines of the engine image from those of an older image by the image they run", async () => {
    const registry = new Registry();
    const { check } = setUp(
      [
        { id: "a", image: "sha256:new", env: ["ACESWARM_VERSION=1.2.0", "ACESWARM_COMMIT=abc123"] },
        { id: "b", image: "sha256:old", env: ["ACESWARM_VERSION=1.1.0", "ACESWARM_COMMIT=def456"] },
      ],
      {},
      // Written without its prefix, as a runtime may.
      { registry, image: { id: "new", env: ["ACESWARM_VERSION=1.2.0", "ACESWARM_COMMIT=abc123"] } },
    );
    await check.check();
    expect(check.view().engineImage).toEqual({ version: "1.2.0", commit: "abc123" });
    expect(check.view().engines).toEqual([
      { version: "1.1.0", commit: "def456", current: false, count: 1 },
      { version: "1.2.0", commit: "abc123", current: true, count: 1 },
    ]);
    const lines = (await registry.metrics())
      .split("\n")
      .filter((line) => line.startsWith("aceswarm_engine_image_info{"));
    expect(lines).toEqual(['aceswarm_engine_image_info{version="1.2.0",commit="abc123"} 1']);
  });

  it("warns when the engine image is another version than the controller, such as a leftover pin", async () => {
    const lines: Line[] = [];
    const { check } = setUp(
      [{ id: "a", image: "sha256:pinned", env: ["ACESWARM_VERSION=1.1.0"] }],
      { "http://transcoder": "1.2.0", "http://netgw": "1.2.0" },
      { logger: recordingLogger(lines), image: { id: "sha256:pinned", env: ["ACESWARM_VERSION=1.1.0"] } },
    );
    await check.check();
    // The engine runs the engine image: it won't move, so only the image is named.
    expect(check.view().engines).toEqual([{ version: "1.1.0", commit: "", current: true, count: 1 }]);
    expect(lines).toEqual([
      expect.objectContaining({ level: "warn", fields: { version: "1.2.0", others: "engine image 1.1.0" } }),
    ]);
  });

  it("claims nothing about an engine image of the admin's own, which doesn't say its version", async () => {
    const lines: Line[] = [];
    const { check } = setUp(
      [{ id: "a", image: "sha256:own", env: ["PATH=/bin"] }],
      { "http://transcoder": "1.2.0", "http://netgw": "1.2.0" },
      { logger: recordingLogger(lines), image: { id: "sha256:own", env: ["PATH=/bin"] } },
    );
    await check.check();
    expect(check.view().engineImage).toEqual({ version: "unknown", commit: "" });
    expect(check.view().engines).toEqual([{ version: "unknown", commit: "", current: true, count: 1 }]);
    expect(lines).toEqual([]);
  });
});
