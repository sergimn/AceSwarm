import { readFileSync } from "node:fs";
import { ACTIVITY_MODES } from "@aceswarm/shared/api-types";
import { createLogger, type Logger } from "@aceswarm/shared/logger";
import { createService } from "@aceswarm/shared/service";
import { Registry } from "@prometheus-io/client";
import { expect, test } from "vitest";
import { EngineRuns } from "../src/engine-runs.ts";
import { ControllerMetrics } from "../src/metrics.ts";
import { VersionCheck } from "../src/versions.ts";

interface Panel {
  id: number;
  title: string;
  description?: string;
  /** The panel's least interval ("Min interval"). */
  interval?: string;
  /** A query's own least step also stands in for the scrape interval in `$__rate_interval`. */
  targets?: { expr: string; interval?: string; datasource?: { type: string } }[];
  transformations?: { id: string; options: { includeByName?: Record<string, boolean> } }[];
  fieldConfig?: {
    defaults: {
      custom?: { barAlignment?: number; barWidthFactor?: number };
      mappings?: { type: string; options: Record<string, { text: string; color: string }> }[];
    };
  };
  panels?: Panel[];
}

interface Dashboard {
  panels: Panel[];
  templating: { list: { name: string; definition?: string; regex?: string }[] };
}

const DASHBOARDS = new URL("../../../monitoring/grafana/dashboards/", import.meta.url);

function dashboard(file: string): Dashboard {
  return JSON.parse(readFileSync(new URL(file, DASHBOARDS), "utf8")) as Dashboard;
}

/** The queries of a dashboard's panels and variables. */
function queries(file: string): string[] {
  const { panels, templating } = dashboard(file);
  const ofPanels = panels.flatMap((panel) => [panel, ...(panel.panels ?? [])]).flatMap((panel) => panel.targets ?? []);
  return [...ofPanels.map(({ expr }) => expr), ...templating.list.map(({ definition = "" }) => definition)];
}

function controllerMetrics(): Set<string> {
  const registry = new Registry();
  new ControllerMetrics(registry, () => ({ streams: [], paths: [] }), { engineMemory: () => [] });
  return new Set(registry.getMetricsAsArray().map(({ name }) => name));
}

/** The metric a query asks for: a histogram is exported under its own name, and asked for by its buckets. */
function metric(name: string): string {
  return name.replace(/_bucket$/, "");
}

test("every panel of a dashboard has an id of its own", () => {
  for (const file of ["aceswarm.json", "aceswarm-streams.json"]) {
    // Grafana tells panels apart by their id: two with one id share links, edits and "View".
    const ids = dashboard(file)
      .panels.flatMap((panel) => [panel, ...(panel.panels ?? [])])
      .map(({ id }) => id);
    expect(ids.length).toBeGreaterThan(5);
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
  }
});

test("the overview's row on starting streams only asks for metrics the controller exports", () => {
  const exported = controllerMetrics();
  const { panels } = dashboard("aceswarm.json");
  const row = panels.findIndex(({ title }) => title === "Can each path start streams?");
  const next = panels.findIndex((panel, index) => index > row && panel.panels !== undefined);
  // The panels of a row that is not collapsed follow it, up to the next row.
  const ofRow = panels.slice(row + 1, next).flatMap((panel) => panel.targets ?? []);
  expect(ofRow).toHaveLength(9);
  const asked = new Set(
    ofRow.flatMap(({ expr }) => (expr.match(/aceswarm_[a-z_]+/g) ?? []).map((name) => metric(name))),
  );
  expect([...asked].toSorted((one, other) => one.localeCompare(other))).toEqual([
    "aceswarm_path_canary_runs_total",
    "aceswarm_path_last_session_open_timestamp_seconds",
    "aceswarm_path_session_open_seconds",
    "aceswarm_path_session_opens_total",
    "aceswarm_path_start_health",
    "aceswarm_stream_info",
    "aceswarm_stream_transport_file_kept_timestamp_seconds",
  ]);
  expect([...asked].filter((metric) => !exported.has(metric))).toEqual([]);
});

test("the overview's row on how fast streams start only asks for metrics the controller exports", () => {
  const exported = controllerMetrics();
  const { panels } = dashboard("aceswarm.json");
  const row = panels.findIndex(({ title }) => title === "How fast streams start");
  const next = panels.findIndex((panel, index) => index > row && panel.panels !== undefined);
  const ofRow = panels.slice(row + 1, next).flatMap((panel) => panel.targets ?? []);
  expect(ofRow).toHaveLength(5);
  const asked = new Set(
    ofRow.flatMap(({ expr }) =>
      (expr.match(/aceswarm_[a-z_]+/g) ?? []).map((name) => metric(name.replace(/_count$/, ""))),
    ),
  );
  expect([...asked].toSorted((one, other) => one.localeCompare(other))).toEqual([
    "aceswarm_path_session_opens_total",
    "aceswarm_stream_start_seconds",
  ]);
  expect([...asked].filter((metric) => !exported.has(metric))).toEqual([]);
});

test("the overview's Viewers row shows the mode and why it changed, from what the controller exports", () => {
  const exported = controllerMetrics();
  const { panels } = dashboard("aceswarm.json");
  const row = panels.findIndex(({ title }) => title === "Viewers");
  const next = panels.findIndex((panel, index) => index > row && panel.panels !== undefined);
  const ofRow = panels.slice(row + 1, next);
  const mode = ofRow.find(({ title }) => title === "Mode");
  const changes = ofRow.find(({ title }) => title === "Mode changes in range");
  expect(mode?.targets?.[0]?.expr).toMatch(/aceswarm_mode\{/);
  expect(changes?.targets?.[0]?.expr).toMatch(/sum by \(from, to, reason\) \(increase\(aceswarm_mode_changes_total\[/);
  // Every mode has a name of its own on the timeline.
  const named = Object.values(mode?.fieldConfig?.defaults.mappings?.[0]?.options ?? {}).map(({ text }) =>
    text.toLowerCase(),
  );
  expect(named.toSorted((one, other) => one.localeCompare(other))).toEqual(
    [...ACTIVITY_MODES].toSorted((one, other) => one.localeCompare(other)),
  );
  for (const name of ACTIVITY_MODES) {
    expect(mode?.targets?.[0]?.expr).toContain(`aceswarm_mode{mode="${name}"}`);
  }
  const asked = [mode, changes].flatMap((panel) => panel?.targets?.[0]?.expr.match(/aceswarm_[a-z_]+/g) ?? []);
  expect(asked.filter((name) => !exported.has(name))).toEqual([]);
});

test("the overview's starts won by a standby count the controller's starts by path and why the standby could", () => {
  const panel = dashboard("aceswarm.json").panels.find(({ title }) => title === "Starts won by a standby per hour");
  const asked = panel?.targets?.map(({ expr }) => expr) ?? [];
  expect(asked).toEqual([
    'sum by (path, choice) (increase(aceswarm_stream_starts_from_standby_total{stream=~"$stream"}[1h])) > 0',
  ]);
  expect(controllerMetrics()).toContain("aceswarm_stream_starts_from_standby_total");
});

test("the overview shows whether each path's engines are connected right under the paths' status", () => {
  const exported = controllerMetrics();
  const { panels } = dashboard("aceswarm.json");
  const status = panels.findIndex(({ title }) => title === "Path status");
  const connected = panels[status + 1];
  expect(connected?.title).toBe("Engines connected to the Internet");
  const asked = (connected?.targets ?? []).flatMap(({ expr }) => expr.match(/aceswarm_[a-z_]+/g) ?? []);
  expect(new Set(asked)).toEqual(new Set(["aceswarm_engine_connected"]));
  expect(exported.has("aceswarm_engine_connected")).toBe(true);
  // One lane per path, which an engine whose path isn't known yet would add with no name.
  expect(connected?.targets?.map(({ expr }) => expr)).toEqual([
    'min by (path) (aceswarm_engine_connected{path!=""}) + max by (path) (aceswarm_engine_connected{path!=""})',
  ]);
  // The sum of the least and the most an engine there says: 2 when all say yes, 0 when none does.
  expect(connected?.fieldConfig?.defaults.mappings).toEqual([
    {
      type: "value",
      options: {
        "0": { text: "Not connected", color: "red" },
        "1": { text: "Some engines not connected", color: "orange" },
        "2": { text: "Connected", color: "green" },
      },
    },
  ]);
});

test("the per-stream dashboard only asks for metrics the controller exports", () => {
  const exported = controllerMetrics();
  const asked = new Set(queries("aceswarm-streams.json").flatMap((query) => query.match(/aceswarm_[a-z_]+/g) ?? []));
  expect(asked.size).toBeGreaterThan(5);
  expect([...asked].filter((metric) => !exported.has(metric))).toEqual([]);
});

test("the dashboards draw engines by their place, never by their container", () => {
  for (const file of ["aceswarm.json", "aceswarm-streams.json"]) {
    const ofEngines = queries(file).filter((query) =>
      /aceswarm_engine_(?:memory(?:_cache)?(?:_limit)?_bytes|connected|disk_cache(?:_limit|_free)?_bytes)/.test(query),
    );
    expect(ofEngines.length).toBeGreaterThan(0);
    // Every one aggregates the engine gauges, which leaves the container's name out of the legend.
    expect(ofEngines.filter((query) => !/^(?:max|min|sum|avg|count)(?: by \([a-z, ]+\))? ?\(/.test(query))).toEqual([]);
    expect(ofEngines.filter((query) => /\b(?:by|group_left) ?\([^)]*\bengine\b/.test(query))).toEqual([]);
  }
});

test("bars that count increases look back one scrape more than their width, not four widths", () => {
  for (const file of ["aceswarm.json", "aceswarm-streams.json"]) {
    const targets = dashboard(file)
      .panels.flatMap((panel) => [panel, ...(panel.panels ?? [])])
      .flatMap((panel) => panel.targets ?? []);
    // With a least step of its own, such a query's window is four steps: every increase shows in four bars.
    const counted = targets.filter(({ expr, interval }) => expr.includes("$__rate_interval") && interval !== undefined);
    expect(counted.map(({ expr }) => expr)).toEqual([]);
    // And a window as long as the step misses what happens between two bars.
    expect(targets.filter(({ expr }) => /increase\([^)]*\[\$\{?__interval\}?\]/.test(expr))).toEqual([]);
  }
  const recoveries = dashboard("aceswarm-streams.json").panels.find(({ title }) => title === "Recovery steps");
  expect(recoveries?.interval).toBe("5m");
  // A bar counts the stretch that ends at its time: it is drawn before that time, as wide as the stretch.
  expect(recoveries?.fieldConfig?.defaults.custom).toMatchObject({ barAlignment: -1, barWidthFactor: 1 });
});

// `query_result` prints a series with its labels in order, and their values as they are.
const printed = (name: string, more = ""): string =>
  `aceswarm_stream_info{enabled="true",infohash="${"a".repeat(40)}",${more}name="${name}",service="controller",stream="s1abc"} 1 1763690000000`;

test("the stream pickers read a stream's name and id from what Prometheus prints, whatever the name", () => {
  for (const file of ["aceswarm.json", "aceswarm-streams.json"]) {
    const source = dashboard(file).templating.list.find(({ name }) => name === "stream")?.regex ?? "";
    const pattern = new RegExp(source.slice(1, -1));
    const read = (text: string): unknown => pattern.exec(text)?.groups;
    expect(read(printed("Example One"))).toEqual({ text: "Example One", value: "s1abc" });
    expect(read(printed(String.raw`Sports "HD" \ 1`))).toEqual({ text: String.raw`Sports "HD" \ 1`, value: "s1abc" });
    expect(read(printed("Two\nlines"))).toEqual({ text: "Two\nlines", value: "s1abc" });
    // A label of the scrape whose name ends in "name" is not the stream's name.
    expect(read(printed("Example One", 'hostname="box1",instance="controller:8080",job_name="x",'))).toEqual({
      text: "Example One",
      value: "s1abc",
    });
    // A label between the name and the id can have any name, such as one with dots or dashes.
    const between = 'name="Example One",pod.name="a-b",service-name="x",stream="s1abc"';
    expect(read(`aceswarm_stream_info{enabled="true",${between}} 1 1763690000000`)).toEqual({
      text: "Example One",
      value: "s1abc",
    });
    // The name can be the last label before the id.
    expect(read('aceswarm_stream_info{enabled="true",name="Last",stream="s1abc"} 1 1763690000000')).toEqual({
      text: "Last",
      value: "s1abc",
    });
  }
});

test("the overview lists each stream's name, ID and infohash, and the streams that have none yet", () => {
  const { panels } = dashboard("aceswarm.json");
  const ids = panels.find(({ title }) => title === "Stream IDs")?.targets?.map(({ expr }) => expr) ?? [];
  expect(ids).toEqual(['max by (name, stream, infohash, enabled) (aceswarm_stream_info{stream=~"$stream"})']);
  const configured = panels.find(({ title }) => title === "Streams configured")?.targets ?? [];
  expect(configured.map(({ expr }) => expr)).toContain("sum(aceswarm_streams_without_infohash) > 0");
  const exported = controllerMetrics();
  expect(["aceswarm_stream_info", "aceswarm_streams_without_infohash"].filter((name) => !exported.has(name))).toEqual(
    [],
  );
});

test("every panel of the per-stream dashboard says what it shows", () => {
  const { panels } = dashboard("aceswarm-streams.json");
  const silent = panels.filter((panel) => panel.targets !== undefined && (panel.description ?? "").length < 40);
  expect(silent.map(({ title }) => title)).toEqual([]);
});

test("both dashboards show each peer's traffic in the range and its speed, from what the controller exports", () => {
  const exported = controllerMetrics();
  for (const file of ["aceswarm.json", "aceswarm-streams.json"]) {
    const { panels } = dashboard(file);
    const exprs = (title: string): string[] =>
      panels.find((panel) => panel.title === title)?.targets?.map(({ expr }) => expr) ?? [];
    const traffic = exprs("Traffic with each peer in range");
    const speed = exprs("Speed with each peer");
    // One query with a bar for each direction, and a query for each direction: up is drawn below zero.
    expect(traffic).toHaveLength(1);
    expect(speed.map((expr) => /direction="(\w+)"/.exec(expr)?.[1])).toEqual(["down", "up"]);
    for (const expr of [...traffic, ...speed]) {
      const asked = expr.match(/aceswarm_[a-z_]+/g) ?? [];
      expect(asked.filter((metric) => !exported.has(metric))).toEqual([]);
      // The chosen streams' own engines, and the shared engine of the paths they use.
      expect(expr).toMatch(/\{stream=~?"\$stream"/);
      expect(expr).toContain('{role="shared"');
      // By peer, and never by the engine's container, whose name changes with every new engine.
      expect(expr).toMatch(/sum by \(peer, country[a-z, ]*\) \(/);
      expect(expr).not.toMatch(/\bby ?\([^)]*\bengine\b/);
    }
    // In range: what the totals grew by over the whole range, the bytes the gateway counted.
    expect(traffic[0]?.match(/\[[^\]]+\]/g)).toEqual(["[$__range]", "[$__range]", "[$__range]", "[$__range]"]);
    expect(traffic[0]).toContain("increase(aceswarm_engine_peer_bytes_total{");
    expect(speed.filter((expr) => !expr.includes("aceswarm_engine_peer_speed_bytes{"))).toEqual([]);
  }
  // A stream's row tells its engines apart: the one it plays from, a standby, a path's shared engine.
  const ofStream = dashboard("aceswarm-streams.json").panels.filter(({ title }) => title.includes("each peer"));
  expect(ofStream).toHaveLength(2);
  const ofEngines = ofStream.flatMap((panel) => panel.targets ?? []);
  expect(ofEngines).toHaveLength(3);
  for (const { expr } of ofEngines) {
    expect(expr).toMatch(/sum by \(peer, country, role, path(?:, direction)?\) \(/);
  }
});

/** The lines the controller logs when runs of engines end, as its JSON logger writes them. */
function engineRunLines(): string[] {
  const lines: string[] = [];
  const logger = {
    child: () => logger,
    info: (fields: Record<string, unknown>, msg: string) => {
      lines.push(
        JSON.stringify({ level: "info", time: "2026-11-07T11:00:00.000Z", service: "controller", ...fields, msg }),
      );
    },
  } as unknown as Logger;
  const runs = new EngineRuns({
    observe: () => undefined,
    placeOf: () => ({ role: "playing", path: "direct" }),
    logger,
  });
  const run = {
    engine: "aceswarm-engine-s1abc-1",
    stream: "s1abc",
    sharedPath: null,
    endedAt: Date.parse("2026-11-07T11:00:00Z"),
  };
  runs.end({ ...run, containerId: "c1", startedAt: "2026-11-07T10:00:00Z" }, "moved");
  runs.end({ ...run, containerId: "c2", startedAt: "2026-11-07T10:00:00Z" }, "restart", "manual restart");
  runs.end({ ...run, containerId: "c3", startedAt: "2026-11-07T10:00:00Z" }, "oom-killed");
  return lines;
}

test("the engine tables of both dashboards read the lines the controller logs when an engine's run ends", () => {
  const lines = engineRunLines();
  expect(lines).toHaveLength(3);
  for (const file of ["aceswarm.json", "aceswarm-streams.json"]) {
    const table = dashboard(file).panels.find(({ title }) => title === "Engines restarted or removed");
    const query = table?.targets?.[0];
    expect(query?.datasource?.type).toBe("loki");
    // The lines of the controller whose message says a run ended, then their fields, by stream.
    const filter = /^\{service="controller"\} \|~ `([^`]+)` \| json \| stream=~?"\$stream"$/.exec(query?.expr ?? "");
    expect(filter, query?.expr).not.toBeNull();
    const pattern = new RegExp(filter?.[1] ?? "");
    expect(lines.filter((line) => pattern.test(line))).toEqual(lines);
    // Other lines of the engine manager are not runs that ended.
    expect(pattern.test('{"level":"info","component":"engines","container":"x","msg":"removing engine"}')).toBe(false);
    // Every column is a field of the line, apart from the time, which is the line's own.
    const columns = table?.transformations?.find(({ id }) => id === "organize")?.options.includeByName ?? {};
    const fields = new Set(lines.flatMap((line) => Object.keys(JSON.parse(line) as Record<string, unknown>)));
    expect(Object.keys(columns).filter((column) => column !== "Time" && !fields.has(column))).toEqual([]);
    expect(Object.keys(columns)).toContain("lifetimeSeconds");
  }
});

test("the overview counts the runs of engines that ended from the controller's histogram", () => {
  const exported = controllerMetrics();
  expect(exported.has("aceswarm_engine_lifetime_seconds")).toBe(true);
  const asked = queries("aceswarm.json").filter((query) => query.includes("aceswarm_engine_lifetime_seconds"));
  // By reason, per hour and over the range: count, average and median.
  expect(asked).toHaveLength(4);
  expect(asked.filter((query) => !/by \((?:kind, )?reason(?:, le)?\)/.test(query))).toEqual([]);
});

test("the overview's AceSwarm versions only asks for metrics every service and the version check export", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  new VersionCheck({
    own: { version: "dev", commit: "" },
    services: [],
    engineImage: "example/engine:1",
    docker: {
      listContainers: () => Promise.resolve([]),
      inspectContainer: () => Promise.resolve(undefined),
      inspectImage: () => Promise.resolve(undefined),
    },
    stack: "aceswarm",
    logger: createLogger("test", "silent"),
    registry: service.registry,
  });
  const exported = new Set(service.registry.getMetricsAsArray().map(({ name }) => name));
  const panel = dashboard("aceswarm.json").panels.find(({ title }) => title === "AceSwarm versions");
  const asked = (panel?.targets ?? []).flatMap(({ expr }) => expr.match(/aceswarm_[a-z_]+/g) ?? []);
  expect(new Set(asked)).toEqual(
    new Set(["aceswarm_build_info", "aceswarm_engine_images", "aceswarm_engine_image_info"]),
  );
  expect(asked.filter((metric) => !exported.has(metric))).toEqual([]);
  await service.app.close();
});
