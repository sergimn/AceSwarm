import type { ServiceVersion } from "@aceswarm/shared/api-types";
import { HttpError } from "@aceswarm/shared/http";
import { createLogger } from "@aceswarm/shared/logger";
import { Registry } from "@prometheus-io/client";
import { describe, expect, it } from "vitest";
import type { ContainerDetails, ContainerSummary } from "../src/docker.ts";
import { VersionCheck } from "../src/versions.ts";

interface FakeEngine {
  id: string;
  state?: string;
  env?: string[] | null;
}

function setUp(engines: FakeEngine[], answers: Record<string, string | Error>, registry?: Registry) {
  const inspected: string[] = [];
  const docker = {
    listContainers: (labels: Record<string, string>): Promise<ContainerSummary[]> => {
      expect(labels).toEqual({ "aceswarm.stack": "aceswarm", "aceswarm.role": "engine" });
      return Promise.resolve(
        engines.map((engine) => ({ Id: engine.id, Names: [], State: engine.state ?? "running", Labels: {} })),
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
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve({ service: url, version: answer, commit: "" });
  };
  const check = new VersionCheck({
    own: { version: "1.2.0", commit: "abc123" },
    services: [
      { service: "transcoder", url: "http://transcoder" },
      { service: "netgw", url: "http://netgw" },
    ],
    docker,
    stack: "aceswarm",
    logger: createLogger("test", "silent"),
    fetchVersion,
    ...(registry !== undefined && { registry }),
  });
  return { check, inspected, engines, answers };
}

describe("VersionCheck", () => {
  it("knows no other part's version before it asked", () => {
    const { check } = setUp([], {});
    expect(check.view()).toEqual({
      version: "1.2.0",
      commit: "abc123",
      services: [
        { service: "controller", version: "1.2.0" },
        { service: "transcoder", version: null },
        { service: "netgw", version: null },
      ],
      engines: [],
    });
  });

  it("collects each service's version and the running engines by version", async () => {
    const { check } = setUp(
      [
        { id: "a", env: ["PATH=/bin", "ACESWARM_VERSION=1.2.0"] },
        { id: "b", env: ["ACESWARM_VERSION=1.1.0"] },
        { id: "c", env: ["ACESWARM_VERSION=1.1.0"] },
        { id: "d", env: null },
        { id: "e", state: "exited", env: ["ACESWARM_VERSION=1.0.0"] },
      ],
      { "http://transcoder": "1.2.0", "http://netgw": "1.1.0" },
    );
    await check.check();
    expect(check.view().services).toEqual([
      { service: "controller", version: "1.2.0" },
      { service: "transcoder", version: "1.2.0" },
      { service: "netgw", version: "1.1.0" },
    ]);
    expect(check.view().engines).toEqual([
      { version: "1.1.0", count: 2 },
      { version: "1.2.0", count: 1 },
      { version: "unknown", count: 1 },
    ]);
  });

  it("exports the running engines by the version of their image", async () => {
    const registry = new Registry();
    const { check } = setUp(
      [
        { id: "a", env: ["ACESWARM_VERSION=1.2.0"] },
        { id: "b", env: ["ACESWARM_VERSION=1.1.0"] },
        { id: "c", env: ["ACESWARM_VERSION=1.1.0"] },
      ],
      {},
      registry,
    );
    await check.check();
    const lines = (await registry.metrics()).split("\n").filter((line) => line.startsWith("aceswarm_engine_images{"));
    expect(lines).toEqual(['aceswarm_engine_images{version="1.1.0"} 2', 'aceswarm_engine_images{version="1.2.0"} 1']);
  });

  it("keeps a service's last answer while it doesn't answer, and says unknown for one without /version", async () => {
    const { check, answers } = setUp([], { "http://transcoder": "1.2.0", "http://netgw": "1.2.0" });
    await check.check();
    answers["http://transcoder"] = new Error("connection refused");
    answers["http://netgw"] = new HttpError("not found", "http://netgw/version", 404);
    await check.check();
    expect(check.view().services.slice(1)).toEqual([
      { service: "transcoder", version: "1.2.0" },
      { service: "netgw", version: "unknown" },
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
    expect(check.view().engines).toEqual([{ version: "1.2.0", count: 1 }]);
  });
});
