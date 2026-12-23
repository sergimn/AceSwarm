import { Registry } from "@prometheus-io/client";
import type { ActivityMode, PeerTraffic, StreamView, ViewerView } from "@aceswarm/shared/api-types";
import { expect, test } from "vitest";
import type { EngineVersion } from "../src/acestream.ts";
import type { EngineCount, EngineMemory } from "../src/engine-resources.ts";
import { EnginePlaces } from "../src/engine-places.ts";
import { ControllerMetrics } from "../src/metrics.ts";
import type { SharedEngineView } from "../src/shared-engines.ts";
import { pendingStreamView } from "../src/stream-view.ts";

test("every scrape shows the current values, not the previous scrape's", async () => {
  const registry = new Registry();
  let viewers: ViewerView[] = [];
  let shared: SharedEngineView[] = [];
  let engines: EngineCount | undefined;
  new ControllerMetrics(registry, () => ({ streams: [], paths: [] }), {
    engineMemory: () => [],
    viewers: () => viewers,
    sharedEngines: () => shared,
    engines: () => engines,
  });
  expect(await registry.metrics()).not.toContain("aceswarm_viewer_watching{");
  // Before the first sample of the engines, there is no count rather than a wrong one.
  expect(await registry.metrics()).not.toContain("aceswarm_engines{");

  viewers = [{ viewer: "0123456789abcdef", stream: "s1", device: "Chrome on TV", since: "2026-11-05T19:00:00.000Z" }];
  shared = [{ path: "direct", engine: "aceswarm-engine-shared-direct-1", streams: 2, standbys: 0, retiring: false }];
  engines = { own: 3, shared: 0, canary: 0 };
  const scrape = await registry.metrics();
  expect(scrape).toContain('aceswarm_viewer_watching{viewer="0123456789abcdef",device="Chrome on TV",stream="s1"} 1');
  expect(scrape).toContain(
    'aceswarm_shared_engine_streams{path="direct",engine="aceswarm-engine-shared-direct-1",retiring="false"} 2',
  );
  expect(scrape).toContain('aceswarm_engines{kind="own"} 3');
  expect(scrape).toContain('aceswarm_engines{kind="shared"} 0');
  expect(scrape).toContain('aceswarm_engines{kind="canary"} 0');

  viewers = [];
  engines = { own: 1, shared: 1, canary: 1 };
  const last = await registry.metrics();
  expect(last).not.toContain("aceswarm_viewer_watching{");
  expect(last).toContain('aceswarm_engines{kind="own"} 1');
  expect(last).toContain('aceswarm_engines{kind="shared"} 1');
  expect(last).toContain('aceswarm_engines{kind="canary"} 1');
});

test("exports each engine's estimated cache, its cap when it has one, and peers we upload to", async () => {
  const registry = new Registry();
  const stream: StreamView = {
    id: "s1",
    infohash: "a".repeat(40),
    name: "One",
    enabled: true,
    createdAt: "2026-11-06T10:00:00.000Z",
    state: "playing",
    stateSince: "2026-11-06T10:00:00.000Z",
    message: null,
    lastFrameAt: null,
    transportFileKeptAt: null,
    liveEdge: null,
    peers: { connected: 5, active: 2, uploading: 1, countries: [] },
    downloadKBps: 500,
    uploadKBps: 20,
    engineStatus: null,
    path: "direct",
    recoveries: 0,
    viewers: 0,
    hls: { preview: "", full: "", external: "", original: null, thumbnail: "" },
    engine: { name: "e1", shared: false },
    standbys: [],
  };
  const places = new EnginePlaces(() => []);
  new ControllerMetrics(registry, () => ({ streams: [stream], paths: [] }), {
    engineMemory: () => [
      {
        stream: "s1",
        engine: "e1",
        sharedPath: null,
        ip: "172.31.250.130",
        usedBytes: 300,
        limitBytes: 512,
        cacheLimitBytes: 128,
        cacheBytes: 128,
      },
      {
        stream: "",
        engine: "e2",
        sharedPath: "wg:a",
        ip: "172.31.250.131",
        usedBytes: 900,
        limitBytes: 0,
        cacheLimitBytes: null,
        cacheBytes: 700,
      },
    ],
    enginePlaces: (engines, streams) => places.resolve(engines, streams),
  });
  const scrape = await registry.metrics();
  expect(scrape).toContain('aceswarm_stream_peers{stream="s1",kind="uploading"} 1');
  // Each engine says what it is for and which path it is on, next to its container's name.
  const own = 'stream="s1",engine="e1",role="playing",path="direct"';
  const shared = 'stream="",engine="e2",role="shared",path="wg:a"';
  expect(scrape).toContain(`aceswarm_engine_memory_bytes{${own}} 300`);
  expect(scrape).toContain(`aceswarm_engine_memory_limit_bytes{${own}} 512`);
  expect(scrape).toContain(`aceswarm_engine_memory_cache_bytes{${own}} 128`);
  expect(scrape).toContain(`aceswarm_engine_memory_cache_limit_bytes{${own}} 128`);
  expect(scrape).toContain(`aceswarm_engine_memory_cache_bytes{${shared}} 700`);
  expect(scrape).not.toContain('aceswarm_engine_memory_cache_limit_bytes{stream="",engine="e2"');
});

const MB = 1024 * 1024;

/** A reading of an engine of stream s1. */
const sample = (engine: string, ip = "172.31.250.130"): EngineMemory => ({
  stream: "s1",
  engine,
  sharedPath: null,
  ip,
  usedBytes: 300,
  limitBytes: 512,
  cacheLimitBytes: null,
  cacheBytes: 100,
});

test("an engine that replaces another keeps its place's labels, and the one that went is gone at the next scrape", async () => {
  const registry = new Registry();
  const stream = { ...streamOnSharedEngine("s1"), engine: { name: "aceswarm-engine-s1-1", shared: false } };
  let memory = [sample("aceswarm-engine-s1-1")];
  const places = new EnginePlaces(() => []);
  new ControllerMetrics(registry, () => ({ streams: [stream], paths: [] }), {
    engineMemory: () => memory,
    enginePlaces: (engines, streams) => places.resolve(engines, streams),
  });
  const place = 'role="playing",path="direct"';
  expect(await registry.metrics()).toContain(
    `aceswarm_engine_memory_bytes{stream="s1",engine="aceswarm-engine-s1-1",${place}} 300`,
  );

  // The stream moved to a new engine on the same path: another container name, the same place.
  stream.engine = { name: "aceswarm-engine-s1-2", shared: false };
  memory = [sample("aceswarm-engine-s1-2")];
  const scrape = await registry.metrics();
  expect(scrape).toContain(`aceswarm_engine_memory_bytes{stream="s1",engine="aceswarm-engine-s1-2",${place}} 300`);
  expect(scrape).not.toContain("aceswarm-engine-s1-1");
});

test("exports whether each engine says it is connected under its place, and nothing for one that gave no answer", async () => {
  const registry = new Registry();
  const stream = {
    ...streamOnSharedEngine("s1"),
    engine: { name: "e1", shared: false },
    standbys: [{ path: "wg:a", state: "hot" as const, engine: { name: "e2", shared: false }, reason: null }],
  };
  const said = new Map<string, boolean>([
    ["e1", true],
    ["e2", false],
  ]);
  const places = new EnginePlaces(() => []);
  new ControllerMetrics(registry, () => ({ streams: [stream], paths: [] }), {
    engineMemory: () => [sample("e1"), sample("e2", "172.31.250.131"), sample("e3", "172.31.250.132")],
    enginePlaces: (engines, streams) => places.resolve(engines, streams),
    engineConnected: (engine) => said.get(engine),
  });
  const scrape = await registry.metrics();
  expect(scrape).toContain('aceswarm_engine_connected{stream="s1",engine="e1",role="playing",path="direct"} 1');
  expect(scrape).toContain('aceswarm_engine_connected{stream="s1",engine="e2",role="standby",path="wg:a"} 0');
  expect(scrape).not.toContain('aceswarm_engine_connected{stream="s1",engine="e3"');

  // An engine that stops answering loses its value at the next scrape, rather than keeping an old one.
  said.delete("e2");
  expect(await registry.metrics()).not.toContain('aceswarm_engine_connected{stream="s1",engine="e2"');
});

test("exports what engines with their cache on disk say of it under their place, and nothing for others", async () => {
  const registry = new Registry();
  const stream = {
    ...streamOnSharedEngine("s1"),
    engine: { name: "e1", shared: false },
    standbys: [{ path: "wg:a", state: "hot" as const, engine: { name: "e2", shared: false }, reason: null }],
  };
  const onDisk = (engine: string, ip?: string): EngineMemory => ({
    ...sample(engine, ip),
    cacheBytes: 0,
    cacheOnDisk: true,
  });
  let engines = [onDisk("e1"), onDisk("e2", "172.31.250.131"), sample("e3", "172.31.250.132")];
  const places = new EnginePlaces(() => []);
  const metrics = new ControllerMetrics(registry, () => ({ streams: [stream], paths: [] }), {
    engineMemory: () => engines,
    enginePlaces: (all, streams) => places.resolve(all, streams),
  });
  const disk = { activeBytes: 40 * MB, inactiveBytes: 2 * MB, limitBytes: 64 * MB, freeBytes: 9000 * MB };
  metrics.engineDiskCaches.saw("e1", disk);
  // An engine with its cache in memory answers with figures of a disk cache it doesn't use.
  metrics.engineDiskCaches.saw("e3", { ...disk, limitBytes: 10_240 * MB });
  const place = 'role="playing",path="direct"';
  const scrape = await registry.metrics();
  expect(scrape).toContain(
    `aceswarm_engine_disk_cache_bytes{stream="s1",engine="e1",${place},state="active"} ${String(40 * MB)}`,
  );
  expect(scrape).toContain(
    `aceswarm_engine_disk_cache_bytes{stream="s1",engine="e1",${place},state="inactive"} ${String(2 * MB)}`,
  );
  expect(scrape).toContain(
    `aceswarm_engine_disk_cache_limit_bytes{stream="s1",engine="e1",${place}} ${String(64 * MB)}`,
  );
  expect(scrape).toContain(
    `aceswarm_engine_disk_cache_free_bytes{stream="s1",engine="e1",${place}} ${String(9000 * MB)}`,
  );
  // The standby's engine said nothing: no stream plays from it.
  expect(scrape).not.toMatch(/^aceswarm_engine_disk_cache\w*\{[^}]*engine="e2"/m);
  expect(scrape).not.toMatch(/^aceswarm_engine_disk_cache\w*\{[^}]*engine="e3"/m);

  // An engine that went takes its series with it.
  engines = [onDisk("e2", "172.31.250.131")];
  expect(await registry.metrics()).not.toMatch(/^aceswarm_engine_disk_cache\w*\{/m);
});

/** The series of the engines' traffic with their peers in a scrape. */
const peerSeries = (scrape: string): string[] =>
  scrape.split("\n").filter((line) => line.startsWith("aceswarm_engine_peer_"));

/** A peer's totals and speeds as the gateway answers them, each as [down, up]. */
const trafficOf = (
  ip: string,
  country: string | null,
  bytes: [number, number],
  speed: [number, number] = [0, 0],
): PeerTraffic => ({
  ip,
  country,
  downBytes: bytes[0],
  upBytes: bytes[1],
  downBytesPerSecond: speed[0],
  upBytesPerSecond: speed[1],
});

test("exports each engine's traffic with its peers under the engine's place: bytes counted from zero, speeds above zero", async () => {
  const registry = new Registry();
  const stream: StreamView = {
    ...streamOnSharedEngine("s1"),
    engine: { name: "e1", shared: false },
    standbys: [{ path: "wg:a", state: "hot", engine: { name: "e2", shared: false }, reason: null }],
  };
  let traffic: Record<string, PeerTraffic[]> | undefined = {
    "172.31.250.130": [trafficOf("1.1.1.1", "AU", [165_000, 3250], [20_000, 0])],
    "172.31.250.131": [trafficOf("1.1.1.1", "AU", [20_000, 0])],
    "172.31.250.132": [trafficOf("5.5.5.5", null, [30_000, 100], [0, 60])],
    // An engine the sampler has not seen yet has no place to show its peers under.
    "172.31.250.133": [trafficOf("9.9.9.9", "CH", [50_000, 1], [1, 1])],
  };
  const places = new EnginePlaces(() => []);
  new ControllerMetrics(registry, () => ({ streams: [stream], paths: [] }), {
    engineMemory: () => [
      sample("e1"),
      sample("e2", "172.31.250.131"),
      { ...sample("e3", "172.31.250.132"), stream: "", sharedPath: "wg:b" },
      // No address on the engines network: the gateway knows no peers of it.
      sample("e4", ""),
    ],
    enginePlaces: (engines, streams) => places.resolve(engines, streams),
    peerTraffic: (ip) => (traffic === undefined ? undefined : (traffic[ip] ?? [])),
  });
  const playing = 'stream="s1",engine="e1",role="playing",path="direct",peer="1.1.1.1",country="AU"';
  const standby = 'stream="s1",engine="e2",role="standby",path="wg:a",peer="1.1.1.1",country="AU"';
  const shared = 'stream="",engine="e3",role="shared",path="wg:b",peer="5.5.5.5",country=""';
  const bytes = (down: [number, number, number], up: [number, number, number]): string[] => [
    `aceswarm_engine_peer_bytes_total{${playing},direction="down"} ${String(down[0])}`,
    `aceswarm_engine_peer_bytes_total{${playing},direction="up"} ${String(up[0])}`,
    // The same peer of the stream's standby is another series: its place tells them apart.
    `aceswarm_engine_peer_bytes_total{${standby},direction="down"} ${String(down[1])}`,
    `aceswarm_engine_peer_bytes_total{${standby},direction="up"} ${String(up[1])}`,
    `aceswarm_engine_peer_bytes_total{${shared},direction="down"} ${String(down[2])}`,
    `aceswarm_engine_peer_bytes_total{${shared},direction="up"} ${String(up[2])}`,
  ];
  const speeds = [
    `aceswarm_engine_peer_speed_bytes{${playing},direction="down"} 20000`,
    `aceswarm_engine_peer_speed_bytes{${shared},direction="up"} 60`,
  ];
  // The first scrape that sees a peer starts its bytes at zero, both ways, whatever the gateway
  // counted until then: Prometheus counts a series from its first value on. The speeds are the
  // gateway's, and only those above zero have a series.
  const first = await registry.metrics();
  expect(peerSeries(first)).toEqual([...bytes([0, 0, 0], [0, 0, 0]), ...speeds]);
  expect(first).toContain("# TYPE aceswarm_engine_peer_bytes_total counter");
  expect(first).toContain("# TYPE aceswarm_engine_peer_speed_bytes gauge");
  // A scrape with the same totals of the gateway adds nothing.
  expect(peerSeries(await registry.metrics())).toEqual([...bytes([0, 0, 0], [0, 0, 0]), ...speeds]);

  // What the gateway's totals grew by since the scrape before.
  traffic["172.31.250.130"] = [trafficOf("1.1.1.1", "AU", [205_000, 3750], [20_000, 0])];
  traffic["172.31.250.132"] = [trafficOf("5.5.5.5", null, [30_000, 400], [0, 60])];
  expect(peerSeries(await registry.metrics())).toEqual([...bytes([40_000, 0, 0], [500, 0, 300]), ...speeds]);

  // The gateway stopped answering: no series while it lasts, and they go on with its next answer.
  const answered = traffic;
  traffic = undefined;
  expect(peerSeries(await registry.metrics())).toEqual([]);
  traffic = answered;
  traffic["172.31.250.130"] = [trafficOf("1.1.1.1", "AU", [215_000, 3750], [20_000, 0])];
  expect(peerSeries(await registry.metrics())).toEqual([...bytes([50_000, 0, 0], [500, 0, 300]), ...speeds]);

  // The peers went: their series go at the next scrape.
  traffic = {};
  expect(peerSeries(await registry.metrics())).toEqual([]);
});

test("two failovers that give an engine its place back count its peers' bytes once", async () => {
  const registry = new Registry();
  const onDirect = { name: "e1", shared: false };
  const onVpn = { name: "e2", shared: false };
  const stream: StreamView = {
    ...streamOnSharedEngine("s1"),
    engine: onDirect,
    standbys: [{ path: "wg:a", state: "hot", engine: onVpn, reason: null }],
  };
  /** A failover: the standby becomes the engine the stream plays from, and the engine it left the standby. */
  const failover = (): void => {
    const playing = stream.engine === onDirect ? onVpn : onDirect;
    const standby = playing === onDirect ? onVpn : onDirect;
    stream.engine = playing;
    stream.path = playing === onDirect ? "direct" : "wg:a";
    stream.standbys = [{ path: standby === onDirect ? "direct" : "wg:a", state: "hot", engine: standby, reason: null }];
  };
  // The gateway's totals of the one peer of each engine, which go on whatever the engines are for.
  const totals = { e1: 1_000_000, e2: 500_000 };
  const places = new EnginePlaces(() => []);
  new ControllerMetrics(registry, () => ({ streams: [stream], paths: [] }), {
    engineMemory: () => [sample("e1"), sample("e2", "172.31.250.131")],
    enginePlaces: (engines, streams) => places.resolve(engines, streams),
    peerTraffic: (ip) => [trafficOf("1.1.1.1", "AU", [ip === "172.31.250.130" ? totals.e1 : totals.e2, 0])],
  });
  /** The peer's bytes down after a scrape, by the engine and its place. */
  const down = async (): Promise<Record<string, number>> => {
    const series = peerSeries(await registry.metrics())
      .map((line) => /engine="(\w+)",role="(\w+)",path="([^"]+)",.*direction="down"\} (\d+)$/.exec(line))
      .filter((match) => match !== null);
    return Object.fromEntries(
      series.map((match) => [`${match[1] ?? ""} ${match[2] ?? ""} ${match[3] ?? ""}`, Number(match[4])]),
    );
  };
  /** A scrape after the engine on the direct path got 40 000 bytes more from its peer, and the other 10 000. */
  const next = async (): Promise<Record<string, number>> => {
    totals.e1 += 40_000;
    totals.e2 += 10_000;
    return down();
  };
  expect(await down()).toEqual({ "e1 playing direct": 0, "e2 standby wg:a": 0 });
  expect(await next()).toEqual({ "e1 playing direct": 40_000, "e2 standby wg:a": 10_000 });

  // The engines swap their roles and keep their paths. What moved since the scrape before counts
  // for the places they had then, and each engine's series in its new place starts at zero.
  failover();
  expect(await next()).toEqual({
    "e1 playing direct": 80_000,
    "e1 standby direct": 0,
    "e2 standby wg:a": 20_000,
    "e2 playing wg:a": 0,
  });
  expect(await next()).toEqual({
    "e1 playing direct": 80_000,
    "e1 standby direct": 40_000,
    "e2 standby wg:a": 20_000,
    "e2 playing wg:a": 10_000,
  });

  // And back. The series of the places they come back to go on from where they were: they do not
  // jump by what the engines exchanged in the other place, which Prometheus would count twice.
  failover();
  expect(await next()).toEqual({
    "e1 playing direct": 80_000,
    "e1 standby direct": 80_000,
    "e2 standby wg:a": 20_000,
    "e2 playing wg:a": 20_000,
  });
  // Every byte the gateway counted since the first scrape is in one series: five scrapes later, the
  // first engine's peer sent 200 000 bytes more and the other's 50 000, which each engine's two add up to.
  expect(await next()).toEqual({
    "e1 playing direct": 120_000,
    "e1 standby direct": 80_000,
    "e2 standby wg:a": 30_000,
    "e2 playing wg:a": 20_000,
  });
});

test("without a source for the engines' places, their role and path are empty", async () => {
  const registry = new Registry();
  new ControllerMetrics(registry, () => ({ streams: [], paths: [] }), {
    engineMemory: () => [
      {
        stream: "s1",
        engine: "e1",
        sharedPath: null,
        ip: "",
        usedBytes: 300,
        limitBytes: 512,
        cacheLimitBytes: null,
        cacheBytes: 0,
      },
    ],
  });
  expect(await registry.metrics()).toContain(
    'aceswarm_engine_memory_bytes{stream="s1",engine="e1",role="",path=""} 300',
  );
});

function streamOnSharedEngine(id: string): StreamView {
  return {
    id,
    infohash: "a".repeat(40),
    name: id,
    enabled: true,
    createdAt: "2026-11-06T10:00:00.000Z",
    state: "playing",
    stateSince: "2026-11-06T10:00:00.000Z",
    message: null,
    lastFrameAt: null,
    transportFileKeptAt: null,
    liveEdge: null,
    peers: {
      connected: 5,
      active: 3,
      uploading: 0,
      countries: [
        { code: "ES", count: 2 },
        { code: "FR", count: 1 },
      ],
    },
    downloadKBps: 500,
    uploadKBps: 0,
    engineStatus: null,
    path: "direct",
    recoveries: 0,
    viewers: 0,
    hls: { preview: "", full: "", external: "", original: null, thumbnail: "" },
    engine: { name: "shared-direct", shared: true },
    standbys: [],
  };
}

test("exports the countries of the engine's sending peers with the engine they belong to", async () => {
  const registry = new Registry();
  new ControllerMetrics(registry, () => ({
    streams: [streamOnSharedEngine("s1"), streamOnSharedEngine("s2")],
    paths: [],
  }));
  const scrape = await registry.metrics();
  // Both streams report the engine's countries, so a dashboard counts each engine once.
  for (const id of ["s1", "s2"]) {
    expect(scrape).toContain(`aceswarm_stream_peer_countries{stream="${id}",engine="shared-direct",country="ES"} 2`);
    expect(scrape).toContain(`aceswarm_stream_peer_countries{stream="${id}",engine="shared-direct",country="FR"} 1`);
  }
});

test("exports the age of a stream's last frame while it runs, not once it is stopped", async () => {
  const registry = new Registry();
  const stream: StreamView = {
    id: "s1",
    infohash: "a".repeat(40),
    name: "One",
    enabled: true,
    createdAt: "2026-11-06T10:00:00.000Z",
    state: "recovering",
    stateSince: "2026-11-06T10:00:00.000Z",
    message: null,
    lastFrameAt: new Date(Date.now() - 90_000).toISOString(),
    transportFileKeptAt: null,
    liveEdge: null,
    peers: { connected: null, active: null, uploading: null, countries: [] },
    downloadKBps: null,
    uploadKBps: null,
    engineStatus: null,
    path: "direct",
    recoveries: 1,
    viewers: 0,
    hls: { preview: "", full: "", external: "", original: null, thumbnail: "" },
    engine: null,
    standbys: [],
  };
  let streams = [stream];
  let since = 0;
  new ControllerMetrics(registry, () => ({ streams, paths: [] }), {
    engineMemory: () => [],
    runningSince: () => since,
  });
  const age = async (): Promise<number | undefined> => {
    const match = /^aceswarm_stream_last_frame_age_seconds\{stream="s1"\} (\S+)$/m.exec(await registry.metrics());
    return match === null ? undefined : Number(match[1]);
  };
  // A stream that recovers has no frame from its new pipeline yet: its age is that of its last video.
  expect(await age()).toBeGreaterThanOrEqual(90);
  expect(await age()).toBeLessThan(100);

  // A disabled stream keeps the time for the UI, but it isn't expected to have video, and it is on no path.
  streams = [{ ...stream, enabled: false, state: "stopped", path: null }];
  expect(await age()).toBeUndefined();
  expect(await registry.metrics()).not.toContain('aceswarm_stream_path{stream="s1"');

  // Enabled again a minute ago: the time since its last frame, from before it was disabled, is no
  // outage. Its age is back with the first video of the new run, and stays when that run recovers.
  since = Date.now() - 60_000;
  streams = [{ ...stream, state: "starting" }];
  expect(await age()).toBeUndefined();
  streams = [{ ...stream, state: "recovering", lastFrameAt: new Date(Date.now() - 30_000).toISOString() }];
  expect(await age()).toBeGreaterThanOrEqual(30);
  expect(await age()).toBeLessThan(40);
});

test("a stream without its infohash is only counted, and has no series of its own", async () => {
  const registry = new Registry();
  const waiting = pendingStreamView(
    {
      id: "c".repeat(10),
      infohash: null,
      given: "c".repeat(40),
      name: "One",
      enabled: true,
      createdAt: "2026-12-23T10:00:00.000Z",
    },
    { failed: false, since: Date.parse("2026-12-23T10:00:00.000Z"), message: "looking up its infohash" },
    false,
  );
  new ControllerMetrics(registry, () => ({ streams: [waiting], paths: [] }), { engineMemory: () => [] });
  const scrape = await registry.metrics();
  expect(scrape).toMatch(/^aceswarm_streams_without_infohash 1$/m);
  expect(scrape).toMatch(/^aceswarm_streams 0$/m);
  expect(scrape).not.toContain(waiting.id);
});

test("a disabled stream has no up value, so it is neither an outage nor in the availability", async () => {
  const registry = new Registry();
  const stream: StreamView = {
    id: "s1",
    infohash: "a".repeat(40),
    name: "One",
    enabled: true,
    createdAt: "2026-11-06T10:00:00.000Z",
    state: "playing",
    stateSince: "2026-11-06T10:00:00.000Z",
    message: null,
    lastFrameAt: null,
    transportFileKeptAt: null,
    liveEdge: null,
    peers: { connected: null, active: null, uploading: null, countries: [] },
    downloadKBps: null,
    uploadKBps: null,
    engineStatus: null,
    path: "direct",
    recoveries: 0,
    viewers: 0,
    hls: { preview: "", full: "", external: "", original: null, thumbnail: "" },
    engine: null,
    standbys: [],
  };
  let current = stream;
  let mode: ActivityMode = "normal";
  new ControllerMetrics(registry, () => ({ streams: [current], paths: [] }), {
    engineMemory: () => [],
    mode: () => mode,
  });
  const up = async (): Promise<string | undefined> =>
    /^aceswarm_stream_up\{stream="s1"\} (\S+)$/m.exec(await registry.metrics())?.[1];

  expect(await up()).toBe("1");
  // Enabled and not playing is an outage: 0.
  current = { ...stream, state: "recovering" };
  expect(await up()).toBe("0");
  // Turned off on purpose: no value, but the stream is still listed, and its state says why.
  current = { ...stream, enabled: false, state: "stopped", path: null };
  expect(await up()).toBeUndefined();
  const scrape = await registry.metrics();
  expect(scrape).toContain('aceswarm_stream_info{stream="s1",name="One"');
  expect(scrape).toContain('aceswarm_stream_state{stream="s1",state="stopped"} 1');
  // Enabled again: it counts as soon as it has a state of its own.
  current = { ...stream, state: "starting" };
  expect(await up()).toBe("0");
  // Enabled but with no run yet (the controller listens while it starts up): an outage, not "disabled".
  current = { ...stream, state: "stopped", path: null };
  expect(await up()).toBe("0");
  // Asleep, no stream is expected to deliver either. Once awake, it counts again from its start.
  mode = "asleep";
  expect(await up()).toBeUndefined();
  mode = "normal";
  expect(await up()).toBe("0");
  // Just disabled, in a snapshot whose state is a moment old: already off.
  current = { ...stream, enabled: false };
  expect(await up()).toBeUndefined();
});

test("exports how long the broadcast is quiet from the stream's quiet time, not from the session's own edge", async () => {
  const registry = new Registry();
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
  const waiting: StreamView = {
    id: "s1",
    infohash: "a".repeat(40),
    name: "One",
    enabled: true,
    createdAt: "2026-11-06T10:00:00.000Z",
    state: "stale-source",
    stateSince: "2026-11-06T10:00:00.000Z",
    message: null,
    lastFrameAt: ago(150_000),
    transportFileKeptAt: null,
    // A retry opened a session 13 s ago, whose edge was first seen then. The broadcast sent its
    // last new data more than two minutes ago.
    liveEdge: {
      state: "waiting",
      staleBecause: null,
      edgeAt: ago(147_000),
      advancedAt: ago(13_000),
      quietSince: ago(127_000),
      behindSeconds: 0,
    },
    peers: { connected: null, active: null, uploading: null, countries: [] },
    downloadKBps: null,
    uploadKBps: null,
    engineStatus: null,
    path: "direct",
    recoveries: 3,
    viewers: 0,
    hls: { preview: "", full: "", external: "", original: null, thumbnail: "" },
    engine: null,
    standbys: [],
  };
  let current = waiting;
  new ControllerMetrics(registry, () => ({ streams: [current], paths: [] }));
  const seconds = async (metric: string): Promise<number | undefined> => {
    const match = new RegExp(String.raw`^${metric}\{stream="s1"\} (\S+)$`, "m").exec(await registry.metrics());
    return match === null ? undefined : Number(match[1]);
  };
  const quiet = async (): Promise<number | undefined> => seconds("aceswarm_stream_source_quiet_seconds");

  // The retry's own edge started over; how long the broadcast is quiet did not.
  expect(await quiet()).toBeGreaterThanOrEqual(127);
  expect(await quiet()).toBeLessThan(137);
  expect(await seconds("aceswarm_stream_live_edge_unchanged_seconds")).toBeGreaterThanOrEqual(13);
  expect(await seconds("aceswarm_stream_live_edge_unchanged_seconds")).toBeLessThan(23);

  // The next retry's session has no live position yet, and still says since when.
  current = {
    ...waiting,
    liveEdge: {
      state: "waiting",
      staleBecause: null,
      edgeAt: null,
      advancedAt: null,
      quietSince: ago(187_000),
      behindSeconds: null,
    },
  };
  expect(await quiet()).toBeGreaterThanOrEqual(187);
  expect(await seconds("aceswarm_stream_live_edge_unchanged_seconds")).toBeUndefined();

  // While the stream plays, the edge of its live session keeps moving: about 0.
  const live = ago(1000);
  current = {
    ...waiting,
    state: "playing",
    liveEdge: { state: "live", staleBecause: null, edgeAt: live, advancedAt: live, quietSince: live, behindSeconds: 4 },
  };
  expect(await quiet()).toBeGreaterThanOrEqual(1);
  expect(await quiet()).toBeLessThan(11);
  // The transcoder's clock a little ahead of ours is no negative time.
  const ahead = new Date(Date.now() + 5000).toISOString();
  current = {
    ...current,
    liveEdge: {
      state: "live",
      staleBecause: null,
      edgeAt: ahead,
      advancedAt: ahead,
      quietSince: ahead,
      behindSeconds: 4,
    },
  };
  expect(await quiet()).toBe(0);

  // Nothing known: the stream's first session before its first live position, a source without
  // one, and a stream without a session.
  current = {
    ...waiting,
    liveEdge: {
      state: "none",
      staleBecause: null,
      edgeAt: null,
      advancedAt: null,
      quietSince: null,
      behindSeconds: null,
    },
  };
  expect(await quiet()).toBeUndefined();
  current = { ...waiting, enabled: false, state: "stopped", path: null, liveEdge: null };
  expect(await quiet()).toBeUndefined();
});

test("counts how long engines ran by kind and reason, with every reason there from the start", async () => {
  const registry = new Registry();
  const metrics = new ControllerMetrics(registry, () => ({ streams: [], paths: [] }));

  const before = await registry.metrics();
  // At zero before the first engine goes, so that one shows as an increase.
  for (const series of [
    'aceswarm_engine_lifetime_seconds_count{kind="own",reason="moved"} 0',
    'aceswarm_engine_lifetime_seconds_count{kind="own",reason="restart"} 0',
    'aceswarm_engine_lifetime_seconds_count{kind="own",reason="oom-killed"} 0',
    'aceswarm_engine_lifetime_seconds_count{kind="shared",reason="replaced"} 0',
    'aceswarm_engine_lifetime_seconds_count{kind="shared",reason="exited"} 0',
    'aceswarm_engine_lifetime_seconds_count{kind="canary",reason="checked"} 0',
    'aceswarm_engine_lifetime_seconds_bucket{le="30",kind="own",reason="move-failed"} 0',
  ]) {
    expect(before).toContain(series);
  }
  // Only a stream's own engine restarts in its container.
  expect(before).not.toContain('kind="shared",reason="restart"');
  expect(before.match(/^aceswarm_engine_lifetime_seconds_count/gm)).toHaveLength(19);

  metrics.engineLifetime.observe({ kind: "own", reason: "moved" }, 45);
  metrics.engineLifetime.observe({ kind: "own", reason: "moved" }, 7200);
  metrics.engineLifetime.observe({ kind: "own", reason: "moved" }, 2 * 7 * 86_400);
  metrics.engineLifetime.observe({ kind: "own", reason: "moved" }, 60 * 86_400);

  const after = await registry.metrics();
  expect(after).toContain('aceswarm_engine_lifetime_seconds_bucket{le="30",kind="own",reason="moved"} 0');
  expect(after).toContain('aceswarm_engine_lifetime_seconds_bucket{le="60",kind="own",reason="moved"} 1');
  expect(after).toContain('aceswarm_engine_lifetime_seconds_bucket{le="21600",kind="own",reason="moved"} 2');
  expect(after).toContain('aceswarm_engine_lifetime_seconds_bucket{le="604800",kind="own",reason="moved"} 2');
  // Two weeks is within the last step, a month.
  expect(after).toContain('aceswarm_engine_lifetime_seconds_bucket{le="2592000",kind="own",reason="moved"} 3');
  expect(after).toContain('aceswarm_engine_lifetime_seconds_bucket{le="+Inf",kind="own",reason="moved"} 4');
  expect(after).toContain('aceswarm_engine_lifetime_seconds_count{kind="own",reason="moved"} 4');
});

test("exports when each stream's transport file was kept, and nothing for a stream without one", async () => {
  const registry = new Registry();
  const kept = { ...streamOnSharedEngine("s1"), transportFileKeptAt: "2026-11-30T12:00:00.000Z" };
  const disabled = { ...streamOnSharedEngine("s2"), enabled: false, transportFileKeptAt: "2026-11-29T12:00:00.000Z" };
  const streams = [kept, disabled, streamOnSharedEngine("s3")];
  new ControllerMetrics(registry, () => ({ streams }), { engineMemory: () => [] });
  const scrape = await registry.metrics();
  expect(scrape).toContain(
    `aceswarm_stream_transport_file_kept_timestamp_seconds{stream="s1"} ${String(Date.parse("2026-11-30T12:00:00.000Z") / 1000)}`,
  );
  expect(scrape).toContain('aceswarm_stream_transport_file_kept_timestamp_seconds{stream="s2"}');
  expect(scrape).not.toContain('aceswarm_stream_transport_file_kept_timestamp_seconds{stream="s3"}');
});

test("exports how far behind live the engine serves and its session's status, while the session shows them", async () => {
  const registry = new Registry();
  const now = new Date().toISOString();
  let current: StreamView = {
    ...streamOnSharedEngine("s1"),
    liveEdge: { state: "live", staleBecause: null, edgeAt: now, advancedAt: now, quietSince: now, behindSeconds: 7.5 },
    engineStatus: "dl",
  };
  new ControllerMetrics(registry, () => ({ streams: [current], paths: [] }));
  let scrape = await registry.metrics();
  expect(scrape).toContain('aceswarm_stream_live_edge_behind_seconds{stream="s1"} 7.5');
  expect(scrape).toContain('aceswarm_stream_engine_status{stream="s1",status="dl"} 1');

  // Only the status the session has now has a series, whatever the engine calls it.
  current = { ...current, engineStatus: "PreBuf" };
  scrape = await registry.metrics();
  expect(scrape).toContain('aceswarm_stream_engine_status{stream="s1",status="prebuf"} 1');
  expect(scrape).not.toContain('status="dl"');
  current = { ...current, engineStatus: "failed to load content: timeout" };
  expect(await registry.metrics()).toContain('aceswarm_stream_engine_status{stream="s1",status="other"} 1');

  // No live position, no session: no value.
  current = { ...current, liveEdge: { ...current.liveEdge!, behindSeconds: null }, engineStatus: null };
  scrape = await registry.metrics();
  expect(scrape).not.toContain("aceswarm_stream_live_edge_behind_seconds{");
  expect(scrape).not.toContain("aceswarm_stream_engine_status{");
});

test("exports each engine's version and platform under its place, once it said them", async () => {
  const registry = new Registry();
  const stream = { ...streamOnSharedEngine("s1"), engine: { name: "e1", shared: false } };
  const places = new EnginePlaces(() => []);
  const versions = new Map<string, EngineVersion>([["e1", { version: "3.2.11", platform: "linux" }]]);
  new ControllerMetrics(registry, () => ({ streams: [stream], paths: [] }), {
    engineMemory: () => [sample("e1"), sample("e2", "172.31.250.131")],
    enginePlaces: (engines, streams) => places.resolve(engines, streams),
    engineVersion: (engine) => versions.get(engine),
  });
  let scrape = await registry.metrics();
  expect(scrape).toContain(
    'aceswarm_engine_info{stream="s1",engine="e1",role="playing",path="direct",version="3.2.11",platform="linux"} 1',
  );
  // An engine that has not said yet has no series.
  expect(scrape).not.toContain('aceswarm_engine_info{stream="s1",engine="e2"');

  versions.set("e2", { version: "3.2.17", platform: null });
  scrape = await registry.metrics();
  expect(scrape).toMatch(/^aceswarm_engine_info\{stream="s1",engine="e2",[^}]*version="3\.2\.17",platform=""\} 1$/m);
});

test("counts the stream data of each stream's session by its direction", async () => {
  const registry = new Registry();
  const metrics = new ControllerMetrics(registry, () => ({ streams: [], paths: [] }));
  metrics.sessionBytes.inc({ stream: "s1", direction: "down" }, 0);
  metrics.sessionBytes.inc({ stream: "s1", direction: "down" }, 4096);
  expect(await registry.metrics()).toContain('aceswarm_stream_session_bytes_total{stream="s1",direction="down"} 4096');
});
