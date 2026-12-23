import type { PathAssignment, PathStatus } from "@aceswarm/shared/api-types";
import { createLogger } from "@aceswarm/shared/logger";
import { createService, type Service } from "@aceswarm/shared/service";
import { beforeEach, describe, expect, test } from "vitest";
import type { Gateway } from "../src/gateway.ts";
import { registerMetrics } from "../src/server.ts";

const logger = createLogger("test", "silent");

function path(id: string, overrides: Partial<PathStatus> = {}): PathStatus {
  return {
    id,
    kind: id === "direct" ? "direct" : "wireguard",
    label: id,
    up: true,
    rttMs: 20,
    loss: 0,
    handshakeAgeSeconds: null,
    score: 1,
    lastProbeAt: null,
    error: null,
    ...overrides,
  };
}

describe("the network gateway's metrics", () => {
  let service: Service;
  /** What the fake gateway answers, which a test changes between scrapes. */
  let paths: PathStatus[];
  let assignments: PathAssignment[];

  beforeEach(() => {
    paths = [path("direct")];
    assignments = [];
    const gateway = {
      paths: () => paths,
      router: { list: () => assignments },
    } as unknown as Gateway;
    service = createService({ name: "test", logger });
    registerMetrics(service, gateway);
  });

  /** One scrape: what Prometheus gets when it asks once. Each series by its name and labels, without the service label. */
  async function scrape(): Promise<Record<string, number>> {
    const text = await service.registry.metrics();
    const found: Record<string, number> = {};
    for (const [, name = "", labels = "", value = ""] of text.matchAll(/^(aceswarm_\w+)(?:\{([^}]*)\})? (\S+)$/gm)) {
      const own = labels
        .split(",")
        .filter((label) => label !== "" && !label.startsWith("service="))
        .toSorted((a, b) => a.localeCompare(b))
        .join(",");
      found[own === "" ? name : `${name}{${own}}`] = Number(value);
    }
    return found;
  }

  test("shows the paths and their engines as they are at the one scrape, the very first one included", async () => {
    paths = [
      path("direct", { rttMs: 12, loss: 0.01, score: 0.98 }),
      path("wg:vpn", { rttMs: 40, loss: 0.1, handshakeAgeSeconds: 30, score: 0.6 }),
    ];
    assignments = [
      { ip: "172.31.250.130", path: "wg:vpn" },
      { ip: "172.31.250.131", path: "wg:vpn" },
      { ip: "172.31.250.132", path: "direct" },
    ];
    // A gauge that showed what the scrape before it collected would have nothing here.
    expect(await scrape()).toMatchObject({
      'aceswarm_path_up{path="direct"}': 1,
      'aceswarm_path_up{path="wg:vpn"}': 1,
      'aceswarm_path_rtt_seconds{path="direct"}': 0.012,
      'aceswarm_path_rtt_seconds{path="wg:vpn"}': 0.04,
      'aceswarm_path_loss_ratio{path="direct"}': 0.01,
      'aceswarm_path_loss_ratio{path="wg:vpn"}': 0.1,
      'aceswarm_path_score{path="direct"}': 0.98,
      'aceswarm_path_score{path="wg:vpn"}': 0.6,
      'aceswarm_path_engines{path="direct"}': 1,
      'aceswarm_path_engines{path="wg:vpn"}': 2,
    });
  });

  test("each change shows on the one scrape that follows it, and what went away is gone at once", async () => {
    paths = [path("direct"), path("wg:vpn", { handshakeAgeSeconds: 30 })];
    assignments = [{ ip: "172.31.250.130", path: "wg:vpn" }];
    await scrape();

    // The tunnel goes down and loses its probe results, its engine moves, a second engine appears
    // with peers, and the first one's peers change.
    paths = [
      path("direct"),
      path("wg:vpn", { up: false, rttMs: null, loss: null, handshakeAgeSeconds: null, score: 0 }),
    ];
    assignments = [
      { ip: "172.31.250.130", path: "direct" },
      { ip: "172.31.250.131", path: "direct" },
    ];
    const changed = await scrape();
    expect(changed).toMatchObject({
      'aceswarm_path_up{path="direct"}': 1,
      'aceswarm_path_up{path="wg:vpn"}': 0,
      'aceswarm_path_score{path="wg:vpn"}': 0,
      'aceswarm_path_engines{path="direct"}': 2,
      'aceswarm_path_engines{path="wg:vpn"}': 0,
    });
    // Values the path no longer has are not left over from before.
    expect(changed).not.toHaveProperty('aceswarm_path_rtt_seconds{path="wg:vpn"}');
    expect(changed).not.toHaveProperty('aceswarm_path_loss_ratio{path="wg:vpn"}');

    // The tunnel and the first engine go away.
    paths = [path("direct")];
    assignments = [{ ip: "172.31.250.131", path: "direct" }];
    const gone = await scrape();
    expect(gone).toMatchObject({ 'aceswarm_path_engines{path="direct"}': 1 });
    expect(
      Object.keys(gone).filter((series) => series.includes("wg:vpn") || series.includes("172.31.250.130")),
    ).toEqual([]);
  });
});
