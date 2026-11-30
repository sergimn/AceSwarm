import { describe, expect, it } from "vitest";
import type { PathView, StandbyView, StreamView } from "@aceswarm/shared/api-types";
import {
  favouriteOptions,
  formatPathLoad,
  formatPathsUp,
  formatStartHealth,
  formatSummary,
  isPathOff,
  pathLoads,
  usablePaths,
} from "../src/paths.ts";

function path(id: string, up: boolean): PathView {
  return {
    id,
    kind: id === "direct" ? "direct" : "wireguard",
    label: id,
    up,
    rttMs: null,
    loss: null,
    handshakeAgeSeconds: null,
    score: up ? 1 : 0,
    lastProbeAt: null,
    error: null,
    startHealth: "ok",
    startHealthSince: null,
    startHealthReason: null,
  };
}

function stream(overrides: Partial<StreamView>): StreamView {
  return {
    enabled: true,
    path: "direct",
    engine: { name: "engine", shared: false },
    standbys: [],
    ...overrides,
  } as StreamView;
}

const standby = (pathId: string, state: StandbyView["state"]): StandbyView => ({
  path: pathId,
  state,
  engine: null,
  reason: null,
});

describe("the top bar", () => {
  const paths = [path("direct", true)];
  const playing = stream({ state: "playing" });
  const stalled = stream({ state: "stalled" });
  const summary = (streams: StreamView[]): string =>
    formatSummary({ streams, paths, wireguardOnly: false, gatewayReachable: true });

  it("counts streams and says so in the singular for one", () => {
    expect(summary([])).toBe("0 streams · 0 live · 1/1 network paths up");
    expect(summary([playing])).toBe("1 stream · 1 live · 1/1 network paths up");
    expect(summary([playing, stalled])).toBe("2 streams · 1 live · 1/1 network paths up");
    // A stream that was turned off does not count as live, and is counted as disabled.
    expect(summary([playing, stream({ enabled: false, state: "stopped" })])).toBe(
      "2 streams · 1 live · 1 disabled · 1/1 network paths up",
    );
  });
});

describe("the top bar's paths up", () => {
  const paths = [path("direct", true), path("wg:a", false)];

  it("counts every path while streams may use them all", () => {
    expect(formatPathsUp({ paths, wireguardOnly: false, gatewayReachable: true })).toBe("1/2 network paths up");
    expect(
      formatPathsUp({
        paths: [path("direct", true), path("wg:a", true)],
        wireguardOnly: false,
        gatewayReachable: true,
      }),
    ).toBe("2/2 network paths up");
  });

  it("leaves the direct path out while WireGuard only is on: no stream may use it", () => {
    // The tunnel is down, so no usable path is up although the gateway reports Direct as up.
    expect(formatPathsUp({ paths, wireguardOnly: true, gatewayReachable: true })).toBe("0/1 network paths up");
    expect(
      formatPathsUp({ paths: [path("direct", true), path("wg:a", true)], wireguardOnly: true, gatewayReachable: true }),
    ).toBe("1/1 network paths up");
    expect(usablePaths({ paths, wireguardOnly: true }).map((candidate) => candidate.id)).toEqual(["wg:a"]);
  });

  it("says the gateway is unreachable instead of counting paths whose health nobody knows", () => {
    // The paths are there (they keep their last answer), but "0/2" would say they are down.
    expect(formatPathsUp({ paths, wireguardOnly: false, gatewayReachable: false })).toBe("network gateway unreachable");
    expect(formatPathsUp({ paths: [], wireguardOnly: false, gatewayReachable: false })).toBe(
      "network gateway unreachable",
    );
  });

  it("calls only the direct path Off, and only under WireGuard only", () => {
    expect(isPathOff(path("direct", true), true)).toBe(true);
    expect(isPathOff(path("direct", true), false)).toBe(false);
    expect(isPathOff(path("wg:a", true), true)).toBe(false);
  });
});

describe("what runs on each path", () => {
  it("counts a stream on the path of its engine, and its standbys on theirs", () => {
    const loads = pathLoads([
      stream({ path: "direct", standbys: [standby("wg:a", "hot")] }),
      stream({ path: "direct", standbys: [standby("wg:a", "warming"), standby("wg:b", "starting")] }),
      stream({ path: "wg:a" }),
    ]);
    expect(loads.get("direct")).toEqual({ streams: 2, standbys: 0 });
    expect(loads.get("wg:a")).toEqual({ streams: 1, standbys: 2 });
    expect(loads.get("wg:b")).toEqual({ streams: 0, standbys: 1 });
  });

  it("does not count a disabled stream", () => {
    const loads = pathLoads([
      stream({ enabled: false, path: "direct", engine: null }),
      // Even one that still reports what it had.
      stream({ enabled: false, path: "direct", standbys: [standby("wg:a", "hot")] }),
    ]);
    expect(loads.size).toBe(0);
  });

  it("does not count a stream that has no engine, or a standby waiting for its next try", () => {
    const loads = pathLoads([
      // Waiting for a path, or its start failed: it remembers a path but runs on none.
      stream({ path: "direct", engine: null }),
      stream({ path: "wg:a", standbys: [standby("direct", "failed"), standby("wg:b", "hot")] }),
    ]);
    expect(loads.get("direct")).toBeUndefined();
    expect(loads.get("wg:a")).toEqual({ streams: 1, standbys: 0 });
    expect(loads.get("wg:b")).toEqual({ streams: 0, standbys: 1 });
  });

  it("words the figures, naming standbys only when there are some", () => {
    expect(formatPathLoad(undefined)).toEqual(["0 streams"]);
    expect(formatPathLoad({ streams: 1, standbys: 0 })).toEqual(["1 stream"]);
    expect(formatPathLoad({ streams: 3, standbys: 1 })).toEqual(["3 streams", "1 standby"]);
    expect(formatPathLoad({ streams: 0, standbys: 2 })).toEqual(["0 streams", "2 standbys"]);
  });
});

describe("the choices for the favourite path", () => {
  const paths = [path("direct", true), { ...path("wg:a", true), label: "a" }, { ...path("wg:b", false), label: "b" }];
  const options = (favourite: string | null, overrides: { wireguardOnly?: boolean; reachable?: boolean } = {}) =>
    favouriteOptions({
      paths,
      wireguardOnly: overrides.wireguardOnly ?? false,
      gatewayReachable: overrides.reachable ?? true,
      favouritePath: { path: favourite, stableSeconds: 20 },
    });

  it("are none and every path, with the ones no stream can move to marked", () => {
    expect(options(null)).toEqual([
      { id: null, label: "None", selected: true, unavailable: null },
      { id: "direct", label: "direct", selected: false, unavailable: null },
      { id: "wg:a", label: "a", selected: false, unavailable: null },
      { id: "wg:b", label: "b", selected: false, unavailable: "down" },
    ]);
  });

  it("show the favourite as chosen, also while it is down", () => {
    expect(options("wg:b").filter((option) => option.selected)).toEqual([
      { id: "wg:b", label: "b", selected: true, unavailable: "down" },
    ]);
  });

  it("mark the direct path as off with WireGuard only, whatever its probes say", () => {
    const direct = options("direct", { wireguardOnly: true }).find((option) => option.id === "direct");
    expect(direct).toEqual({ id: "direct", label: "direct", selected: true, unavailable: "off" });
  });

  it("mark every path as unknown while the gateway doesn't answer", () => {
    expect(options(null, { reachable: false }).map((option) => option.unavailable)).toEqual([
      null,
      "unknown",
      "unknown",
      "unknown",
    ]);
  });

  it("keep a favourite the gateway doesn't list, under the name it would have", () => {
    expect(options("wg:new")[4]).toEqual({ id: "wg:new", label: "new", selected: true, unavailable: "unknown" });
    const unanswered = favouriteOptions({
      paths: [],
      wireguardOnly: false,
      gatewayReachable: false,
      favouritePath: { path: "direct", stableSeconds: 20 },
    });
    expect(unanswered).toEqual([
      { id: null, label: "None", selected: false, unavailable: null },
      { id: "direct", label: "Direct", selected: true, unavailable: "unknown" },
    ]);
  });
});

describe("formatStartHealth", () => {
  const now = Date.parse("2026-11-29T20:30:00.000Z");
  const since = "2026-11-29T20:16:00.000Z";

  it("says nothing while sessions start on the path, or while it is down", () => {
    expect(formatStartHealth(path("direct", true), now)).toBeUndefined();
    expect(formatStartHealth({ ...path("direct", false), startHealth: "failing", startHealthSince: since }, now)).toBe(
      undefined,
    );
  });

  it("says since when new streams can't start on a path that is up", () => {
    expect(formatStartHealth({ ...path("direct", true), startHealth: "failing", startHealthSince: since }, now)).toBe(
      "can't start new streams, for 14m",
    );
    expect(formatStartHealth({ ...path("direct", true), startHealth: "suspect", startHealthSince: since }, now)).toBe(
      "may not start new streams, for 14m",
    );
    expect(
      formatStartHealth({ ...path("direct", true), startHealth: "known-only", startHealthSince: since }, now),
    ).toBe("starts only streams that played before, for 14m");
  });

  it("leaves the time out when it is unknown", () => {
    expect(formatStartHealth({ ...path("direct", true), startHealth: "failing" }, now)).toBe("can't start new streams");
    expect(formatStartHealth({ ...path("direct", true), startHealth: "suspect" }, now)).toBe(
      "may not start new streams",
    );
    expect(formatStartHealth({ ...path("direct", true), startHealth: "known-only" }, now)).toBe(
      "starts only streams that played before",
    );
  });
});
