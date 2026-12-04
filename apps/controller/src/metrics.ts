import {
  STREAM_STATES,
  type PathView,
  type PeerTraffic,
  type StreamView,
  type ViewerView,
} from "@aceswarm/shared/api-types";
import { Counter, Gauge, Histogram, type Registry } from "@prometheus-io/client";
import type { EngineVersion } from "./acestream.ts";
import type { EngineCount, EngineMemory } from "./engine-resources.ts";
import type { EnginePlace } from "./engine-places.ts";
import { ENGINE_END_REASONS } from "./engine-runs.ts";
import { PathStartMetrics } from "./path-start-metrics.ts";
import { PeerBytesByPlace, type EnginePeers } from "./peer-traffic.ts";
import type { SharedEngineView } from "./shared-engines.ts";
import { setCountries, setFrameAge, setKeptAt, setLiveEdgeGauges, setSessionGauges } from "./stream-gauges.ts";

/** More sources for the gauges, read at scrape time. */
export interface MetricSources {
  viewers?: () => ViewerView[];
  /** The network paths with whether sessions start on each (see `Orchestrator.pathViews`); none without it. */
  paths?: () => PathView[];
  sharedEngines?: () => SharedEngineView[];
  /** Engines running at the last sample; undefined before the first, or when it could not list them. */
  engines?: () => EngineCount | undefined;
  /** When a stream was last started (see `Orchestrator.runningSince`); undefined while it is disabled. */
  runningSince?: (stream: string) => number | undefined;
  /**
   * The place of each of these engines, in their order (see `EnginePlaces.resolve`): what each is
   * for, and its network path. Without it, the engines' role and path labels are empty.
   */
  enginePlaces?: (engines: readonly EngineMemory[], streams: readonly StreamView[]) => EnginePlace[];
  /**
   * What the engine with this address exchanged with each of its peers, as the gateway last
   * counted it; undefined while the gateway has no answer (see `PeerTrafficMonitor.of`). Without
   * it, there are no peer series.
   */
  peerTraffic?: (engineIp: string) => readonly PeerTraffic[] | undefined;
  /** What the engine with this container name said about itself; undefined while unknown. No info series without it. */
  engineVersion?: (engine: string) => EngineVersion | undefined;
  /**
   * Whether the engine of this container said it is connected to the Internet when it was last
   * asked (see `EngineConnections.of`); undefined when it gave no answer. Without it, engines have no
   * such series.
   */
  engineConnected?: (engine: string) => boolean | undefined;
}

/** Every kind of engine, even when there are none of one, so their sum is there as soon as it is known. */
function setEngineCount(gauge: Gauge<"kind">, source: (() => EngineCount | undefined) | undefined): void {
  gauge.reset();
  const count = source?.();
  if (count === undefined) {
    return;
  }
  gauge.set({ kind: "own" }, count.own);
  gauge.set({ kind: "shared" }, count.shared);
  gauge.set({ kind: "canary" }, count.canary);
}

function setStandbyGauge(gauge: Gauge<"stream" | "path" | "state">, streams: StreamView[]): void {
  for (const stream of streams) {
    for (const standby of stream.standbys) {
      gauge.set({ stream: stream.id, path: standby.path, state: standby.state }, 1);
    }
  }
}

/**
 * The labels of the engine gauges. `engine` is the container's name, which every new engine
 * changes; `role` and `path` say what the engine is for (see `EngineRole`) and stay the same from
 * one engine to the next, so a dashboard that leaves `engine` out draws one line for each place.
 */
const ENGINE_LABELS = ["stream", "engine", "role", "path"] as const;

type EngineGauges = Record<
  "memory" | "memoryLimit" | "cache" | "cacheLimit" | "connected",
  Gauge<(typeof ENGINE_LABELS)[number]>
> & {
  info: Gauge<(typeof ENGINE_LABELS)[number] | "version" | "platform">;
};

/**
 * The labels of an engine's traffic with one peer: the engine's, so the peers of a stream's engines
 * tell which engine each is a peer of, then the peer's address and country ("" when unknown) and
 * the direction (down: from the peer to the engine, up: from the engine to the peer).
 */
const PEER_LABELS = [...ENGINE_LABELS, "peer", "country", "direction"] as const;

interface PeerMetrics {
  bytes: Counter<(typeof PEER_LABELS)[number]>;
  speed: Gauge<(typeof PEER_LABELS)[number]>;
  /** What the byte counter says: the gateway's totals, counted by the engines' places and the peers' countries. */
  counted: PeerBytesByPlace;
}

/**
 * The engines' traffic with their peers. The bytes are counted from one scrape to the next (see
 * `PeerBytesByPlace`), so a peer has a value from the first scrape that sees it, zero at first. The
 * speeds are the gateway's, under the place the engine has now, and only those above zero have a
 * series: most peers are idle most of the time.
 */
function setPeerTraffic(metrics: PeerMetrics, engines: readonly EnginePeers[]): void {
  const counted = metrics.counted.collect(engines);
  for (const { labels, bytes } of counted) {
    metrics.bytes.inc(labels, bytes);
  }
  for (const { labels: engine, peers = [] } of engines) {
    for (const peer of peers) {
      const labels = { ...engine, peer: peer.ip, country: peer.country ?? "" };
      if (peer.downBytesPerSecond > 0) {
        metrics.speed.set({ ...labels, direction: "down" }, peer.downBytesPerSecond);
      }
      if (peer.upBytesPerSecond > 0) {
        metrics.speed.set({ ...labels, direction: "up" }, peer.upBytesPerSecond);
      }
    }
  }
}

function setEngineGauges(
  gauges: EngineGauges,
  peers: PeerMetrics,
  engines: readonly EngineMemory[],
  streams: readonly StreamView[],
  sources: MetricSources,
): void {
  const places = sources.enginePlaces?.(engines, streams) ?? [];
  const traffic: EnginePeers[] = [];
  for (const [index, engine] of engines.entries()) {
    const place = places[index];
    const labels = { stream: engine.stream, engine: engine.engine, role: place?.role ?? "", path: place?.path ?? "" };
    gauges.memory.set(labels, engine.usedBytes);
    gauges.memoryLimit.set(labels, engine.limitBytes);
    gauges.cache.set(labels, engine.cacheBytes);
    if (engine.cacheLimitBytes !== null) {
      gauges.cacheLimit.set(labels, engine.cacheLimitBytes);
    }
    const version = sources.engineVersion?.(engine.engine);
    if (version !== undefined) {
      gauges.info.set({ ...labels, version: version.version, platform: version.platform ?? "" }, 1);
    }
    const connected = sources.engineConnected?.(engine.engine);
    if (connected !== undefined) {
      gauges.connected.set(labels, connected ? 1 : 0);
    }
    // An engine without an address on the engines network is none the gateway knows peers of.
    if (engine.ip !== "" && sources.peerTraffic !== undefined) {
      traffic.push({ ip: engine.ip, labels, peers: sources.peerTraffic(engine.ip) });
    }
  }
  setPeerTraffic(peers, traffic);
}

/**
 * Prometheus metrics of the controller. Gauges are filled at scrape time from the current
 * snapshot, so they always match what the UI shows.
 */
export class ControllerMetrics {
  readonly recoveries: Counter<"stream" | "action">;
  readonly recoveriesSucceeded: Counter<"stream" | "action">;
  readonly pathSwitches: Counter<"stream" | "from" | "to">;
  /** Starts that a hot standby made (see `StreamFailover.startFrom`), by the path and why it could. */
  readonly startsFromStandby: Counter<"stream" | "path" | "choice">;
  readonly engineStarts: Counter<"stream">;
  readonly engineOomKills: Counter<"stream">;
  readonly sharedEngineRestarts: Counter<"path" | "reason">;
  /** How long each run of an engine lasted, by kind of engine and why it ended (see `EngineRuns`). */
  readonly engineLifetime: Histogram<"kind" | "reason">;
  /** How long streams took from their start to their first video, by where it came from (see `StartClock`). */
  readonly streamStarts: Histogram<"from">;
  /** Whether sessions start on each network path, and every try to open one. */
  readonly pathStarts: PathStartMetrics;
  /** The stream data of the session each stream plays from, as its engine counts it (see `SessionBytes`). */
  readonly sessionBytes: Counter<"stream" | "direction">;

  constructor(
    registry: Registry,
    snapshot: () => { streams: StreamView[] },
    engineMemory: () => EngineMemory[] = () => [],
    sources: MetricSources = {},
  ) {
    const registers = [registry];
    this.recoveries = new Counter({
      name: "aceswarm_stream_recoveries_total",
      help: "Recovery steps taken per stream, whether or not they brought video back",
      labelNames: ["stream", "action"],
      registers,
    });
    this.recoveriesSucceeded = new Counter({
      name: "aceswarm_stream_recoveries_succeeded_total",
      help:
        "Recoveries that brought video back: one each time a stream plays again after recovery steps, " +
        "under the last step that changed where it plays from",
      labelNames: ["stream", "action"],
      registers,
    });
    this.pathSwitches = new Counter({
      name: "aceswarm_stream_path_switches_total",
      help: "Network path switches per stream",
      labelNames: ["stream", "from", "to"],
      registers,
    });
    this.startsFromStandby = new Counter({
      name: "aceswarm_stream_starts_from_standby_total",
      help:
        "Stream starts that a hot standby made instead of the stream's own session, per path it started on and " +
        "choice: best (the best-ranked path that had a standby) or stable (a lower path, once it had delivered " +
        "steadily for FAVOURITE_PATH_STABLE_SECONDS)",
      labelNames: ["stream", "path", "choice"],
      registers,
    });
    this.engineStarts = new Counter({
      name: "aceswarm_engine_starts_total",
      help: "Engine containers created per stream",
      labelNames: ["stream"],
      registers,
    });
    this.sessionBytes = new Counter({
      name: "aceswarm_stream_session_bytes_total",
      help:
        "Stream data the engine session each stream plays from downloaded from its peers (direction down) and " +
        "uploaded to them (up), as the engine counts it (downloaded and uploaded in its stats), headers left out. " +
        "Counted at every check: a session the stream opened and then played from counts from its start, any " +
        "other (a previous run's, a standby's, a kept one) from the first check once the stream plays from it. " +
        "Standbys are not counted",
      labelNames: ["stream", "direction"],
      registers,
    });
    this.engineOomKills = new Counter({
      name: "aceswarm_engine_oom_kills_total",
      help: "Engines killed for exceeding their memory limit (ENGINE_MEMORY_MB)",
      labelNames: ["stream"],
      registers,
    });

    this.sharedEngineRestarts = new Counter({
      name: "aceswarm_shared_engine_restarts_total",
      help: "Shared engines replaced, per path and reason (watched, failures, all-failed, unresponsive, manual)",
      labelNames: ["path", "reason"],
      registers,
    });
    this.engineLifetime = new Histogram({
      name: "aceswarm_engine_lifetime_seconds",
      help:
        "How long engines ran until they were restarted or removed, per kind of engine (own, shared, canary) " +
        "and reason; an engine that is restarted in its container counts once per run",
      labelNames: ["kind", "reason"],
      // Half a minute to a month: an engine that fails lasts minutes, a healthy one days or weeks.
      buckets: [30, 60, 120, 300, 900, 3600, 21_600, 86_400, 604_800, 2_592_000],
      registers,
    });
    this.streamStarts = new Histogram({
      name: "aceswarm_stream_start_seconds",
      help:
        "Time from a stream's start (added, enabled, or the controller started) to its first video, by where " +
        "that came from: its own session (own) or a hot standby on another path (standby)",
      labelNames: ["from"],
      // A stream on a path that delivers starts within seconds; one that fails on a path tries again
      // after 45 to 90 seconds, and one whose broadcast is off waits for it.
      buckets: [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300, 600, 1800],
      registers,
    });
    // From zero, so that a dashboard sees the first start of each kind as an increase.
    for (const from of ["own", "standby"]) {
      this.streamStarts.zero({ from });
    }
    // From zero, so that the first run that ends for a reason shows as an increase.
    for (const [kind, reasons] of Object.entries(ENGINE_END_REASONS)) {
      for (const reason of reasons) {
        this.engineLifetime.zero({ kind, reason });
      }
    }

    this.pathStarts = new PathStartMetrics(registry, () => sources.paths?.() ?? []);

    // prom-client calls collect() on every scrape; one gauge refreshes all of them. It is
    // registered before the gauges it fills, because a scrape reads each metric in turn: the ones
    // before it would show the previous scrape's values.
    const total: Gauge = new Gauge({
      name: "aceswarm_streams",
      help: "Number of configured streams",
      registers,
      collect: () => {
        const current = snapshot();
        const liveEdge = [liveEdgeAge, liveEdgeStill, liveEdgeBehind, sourceQuiet];
        const gauges = [info, state, up, frameAge, ...liveEdge, peers, countries, speed, engineStatus, path];
        const ofEngines = [memory, memoryLimit, cache, cacheLimit, connected, engineInfo];
        const others = [...ofEngines, viewers, watching, sharedStreams, sharedStandbys, kept];
        for (const gauge of [...gauges, ...others, standbys, peerBytes, peerSpeed]) {
          gauge.reset();
        }
        const now = Date.now();
        for (const stream of current.streams) {
          const labels = { stream: stream.id };
          info.set({ ...labels, name: stream.name, ace_id: stream.aceId, enabled: String(stream.enabled) }, 1);
          for (const candidate of STREAM_STATES) {
            state.set({ ...labels, state: candidate }, candidate === stream.state ? 1 : 0);
          }
          // A disabled stream is not expected to deliver: it has no value, so neither the alert,
          // the dashboard's outages nor its availability count the time it was off. One that is
          // enabled counts from the start, even before its run exists (the controller listens
          // while it is still starting up), as an outage.
          if (stream.enabled) {
            up.set(labels, stream.state === "playing" ? 1 : 0);
          }
          setFrameAge(frameAge, stream, now, sources.runningSince?.(stream.id));
          const edgeGauges = { age: liveEdgeAge, unchanged: liveEdgeStill, behind: liveEdgeBehind, quiet: sourceQuiet };
          setLiveEdgeGauges(edgeGauges, stream, now);
          if (stream.peers.connected !== null) {
            peers.set({ ...labels, kind: "connected" }, stream.peers.connected);
          }
          if (stream.peers.active !== null) {
            peers.set({ ...labels, kind: "active" }, stream.peers.active);
          }
          if (stream.peers.uploading !== null) {
            peers.set({ ...labels, kind: "uploading" }, stream.peers.uploading);
          }
          setCountries(countries, stream);
          setSessionGauges({ speed, status: engineStatus }, stream);
          if (stream.path !== null) {
            path.set({ ...labels, path: stream.path }, 1);
          }
          viewers.set(labels, stream.viewers);
          setKeptAt(kept, stream);
        }
        setStandbyGauge(standbys, current.streams);
        setEngineCount(engines, sources.engines);
        const watchers = sources.viewers?.() ?? [];
        for (const viewer of watchers) {
          watching.set({ viewer: viewer.viewer, device: viewer.device, stream: viewer.stream }, 1);
        }
        const sharedEngines = sources.sharedEngines?.() ?? [];
        for (const engine of sharedEngines) {
          sharedStreams.set(
            { path: engine.path, engine: engine.engine, retiring: String(engine.retiring) },
            engine.streams,
          );
          sharedStandbys.set({ path: engine.path, engine: engine.engine }, engine.standbys);
        }
        setEngineGauges(
          { memory, memoryLimit, cache, cacheLimit, connected, info: engineInfo },
          { bytes: peerBytes, speed: peerSpeed, counted: peerBytesByPlace },
          engineMemory(),
          current.streams,
          sources,
        );
        total.set(current.streams.length);
      },
    });

    const kept = new Gauge({
      name: "aceswarm_stream_transport_file_kept_timestamp_seconds",
      help:
        "When the controller kept the transport file of each stream that has one, from an engine that looked " +
        "the stream up: its later sessions open from it where the lookup fails; no value for a stream without one",
      labelNames: ["stream"],
      registers,
    });
    const info = new Gauge({
      name: "aceswarm_stream_info",
      help: "Configured streams (value is always 1)",
      labelNames: ["stream", "name", "ace_id", "enabled"],
      registers,
    });
    const state = new Gauge({
      name: "aceswarm_stream_state",
      help: "Current state of each stream (1 for the active state)",
      labelNames: ["stream", "state"],
      registers,
    });
    const up = new Gauge({
      name: "aceswarm_stream_up",
      help: "1 while the stream is playing, 0 while it is enabled and not playing; no value while it is disabled",
      labelNames: ["stream"],
      registers,
    });
    const frameAge = new Gauge({
      name: "aceswarm_stream_last_frame_age_seconds",
      help:
        "Seconds since players could last get a new video frame of the stream; " +
        "none while it is disabled, nor before its first video after it was started",
      labelNames: ["stream"],
      registers,
    });
    const liveEdgeAge = new Gauge({
      name: "aceswarm_stream_live_edge_age_seconds",
      help: "Age of the newest data of the broadcast the stream's engine knows of (livepos.last), by the broadcaster's clock, which can be off",
      labelNames: ["stream"],
      registers,
    });
    const liveEdgeStill = new Gauge({
      name: "aceswarm_stream_live_edge_unchanged_seconds",
      help:
        "Seconds since the live edge of the stream's current engine session last moved or was first seen, by our clock. " +
        "It is the session's: it starts over when a retry opens a session on another window, though the broadcast " +
        "sends nothing new. Past STALE_SOURCE_SECONDS that session is stale. " +
        "For how long the broadcast is quiet, see aceswarm_stream_source_quiet_seconds",
      labelNames: ["stream"],
      registers,
    });
    const liveEdgeBehind = new Gauge({
      name: "aceswarm_stream_live_edge_behind_seconds",
      help:
        "How far behind the live edge of its broadcast the engine serves each stream (livepos.last minus livepos.pos " +
        "in its session's stats), in seconds. Past STALE_SOURCE_SECONDS that session is stale, and the engine is " +
        "replaced while the broadcast goes on. No value while the stream's session shows no live position",
      labelNames: ["stream"],
      registers,
    });
    const sourceQuiet = new Gauge({
      name: "aceswarm_stream_source_quiet_seconds",
      help:
        "Seconds since the stream's broadcast last sent new data, by our clock: since the live edge of a live session " +
        "of the stream last moved (while none was live yet, since its first session saw a live edge). " +
        "It goes on through retries, whose new sessions start their own edge over, and is near 0 while the stream plays. " +
        "No value while the stream's session shows no live position",
      labelNames: ["stream"],
      registers,
    });
    const peers = new Gauge({
      name: "aceswarm_stream_peers",
      help:
        "Peers of the stream (connected: reported by the engine for its session, active: sending the engine stream data, " +
        "uploading: getting stream data from it). Active and uploading are the engine's, which a shared engine's streams share",
      labelNames: ["stream", "kind"],
      registers,
    });
    const countries = new Gauge({
      name: "aceswarm_stream_peer_countries",
      help:
        "Per country, the peers that sent the stream's engine data (its top five countries). Every stream on a shared " +
        "engine reports the engine's: count each engine once",
      labelNames: ["stream", "engine", "country"],
      registers,
    });
    const speed = new Gauge({
      name: "aceswarm_stream_speed_kbytes",
      help: "P2P transfer rate of the stream in KiB/s (1024 bytes per second, as the engine reports it)",
      labelNames: ["stream", "direction"],
      registers,
    });
    const engineStatus = new Gauge({
      name: "aceswarm_stream_engine_status",
      help:
        "What the engine says the session each stream plays from is doing (value is always 1), by its status " +
        "as the engine says it: prebuf while it buffers and dl while it downloads in the engines tested, other " +
        "for an answer that is no short word. No value while the stream has no session, or without its stats",
      labelNames: ["stream", "status"],
      registers,
    });
    const path = new Gauge({
      name: "aceswarm_stream_path",
      help: "Network path used by the stream (value is always 1)",
      labelNames: ["stream", "path"],
      registers,
    });

    const memory = new Gauge({
      name: "aceswarm_engine_memory_bytes",
      help: "Memory used by each engine container, without reclaimable page cache. role and path: what the engine is for",
      labelNames: ENGINE_LABELS,
      registers,
    });
    const memoryLimit = new Gauge({
      name: "aceswarm_engine_memory_limit_bytes",
      help: "Memory limit of each engine container",
      labelNames: ENGINE_LABELS,
      registers,
    });
    const cache = new Gauge({
      name: "aceswarm_engine_memory_cache_bytes",
      help: "Estimated stream data in each engine's memory cache: its memory above an idle engine's, at most the cap; 0 with the cache on disk",
      labelNames: ENGINE_LABELS,
      registers,
    });
    const cacheLimit = new Gauge({
      name: "aceswarm_engine_memory_cache_limit_bytes",
      help: "Memory cache cap of each engine (ENGINE_MEMORY_CACHE_MB when it started); missing when it has none, or keeps its cache on disk",
      labelNames: ENGINE_LABELS,
      registers,
    });
    const engineInfo = new Gauge({
      name: "aceswarm_engine_info",
      help:
        "What each engine said about itself when it last became ready (value is always 1): its version and the " +
        "platform it was built for (empty when it doesn't say). role and path: what the engine is for",
      labelNames: [...ENGINE_LABELS, "version", "platform"],
      registers,
    });
    const connected = new Gauge({
      name: "aceswarm_engine_connected",
      help:
        "Whether each engine says it is connected to the Internet (get_network_connection_status): 1 when it is, " +
        "0 when it is not, as it last answered (asked every minute); no value before its first answer, nor after " +
        "an ask it did not answer. The engine is connected when it can open a TCP connection to port 443 of " +
        "www.google.com, www.wikipedia.org, www.amazon.com or www.microsoft.com, so this says nothing of " +
        "Acestream's lookup servers",
      labelNames: ENGINE_LABELS,
      registers,
    });
    // A counter that is filled anew at every scrape, like the gauges, so a peer that left takes its
    // series with it. What it says is counted in `PeerBytesByPlace`, from the gateway's totals.
    const peerBytesByPlace = new PeerBytesByPlace();
    const peerBytes = new Counter({
      name: "aceswarm_engine_peer_bytes_total",
      help:
        "Bytes each engine exchanged with each of its peers while the engine had this role and path and the peer " +
        "this country, since the scrape that first saw them so, headers included (direction down: from the peer, " +
        "up: to the peer). Counted at every scrape from the totals of the gateway's connection table. It starts at " +
        "zero, and again when a peer comes back after its connections ended and when the controller restarts. A " +
        "peer has a series once it exchanged 16 KiB with the engine. A shared engine's peers are those of all its " +
        "streams",
      labelNames: PEER_LABELS,
      registers,
    });
    const peerSpeed = new Gauge({
      name: "aceswarm_engine_peer_speed_bytes",
      help:
        "Bytes per second each engine exchanged with each of its peers between the gateway's last two samples of " +
        "its connection table (PEERS_INTERVAL_SECONDS), headers included; no value while nothing moved",
      labelNames: PEER_LABELS,
      registers,
    });

    const viewers = new Gauge({
      name: "aceswarm_stream_viewers",
      help: "Players showing the stream: pages that show it full screen, and players outside the page (VLC and the like)",
      labelNames: ["stream"],
      registers,
    });
    const watching = new Gauge({
      name: "aceswarm_viewer_watching",
      help:
        "What each player shows (value is always 1): a page that shows the stream full screen, or a player outside " +
        "the page that asks for the stream's playlist. Viewer ids are random and last one visit",
      labelNames: ["viewer", "device", "stream"],
      registers,
    });
    const sharedStreams = new Gauge({
      name: "aceswarm_shared_engine_streams",
      help: "Streams playing from each shared engine",
      labelNames: ["path", "engine", "retiring"],
      registers,
    });
    const sharedStandbys = new Gauge({
      name: "aceswarm_shared_engine_standbys",
      help: "Streams of other paths with a standby session on each shared engine",
      labelNames: ["path", "engine"],
      registers,
    });
    const standbys = new Gauge({
      name: "aceswarm_stream_standby",
      help: "Each stream's standbys on other paths (value is always 1), by state: starting, warming, hot, failed (also a path that lost its standbys and waits for a new one)",
      labelNames: ["stream", "path", "state"],
      registers,
    });
    const engines = new Gauge({
      name: "aceswarm_engines",
      help: "Engine containers running at the last sample (every ENGINE_STATS_SECONDS), by kind: own (a stream's: the one it plays from, a standby, or one kept to retry a move), shared (a network path's) and canary (one that checks whether sessions start on a network path)",
      labelNames: ["kind"],
      registers,
    });
  }
}
