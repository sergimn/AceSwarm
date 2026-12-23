import type { PeerStats, PipelineStatus, StandbyView, StreamState, StreamView } from "@aceswarm/shared/api-types";
import type { EngineStats } from "./acestream.ts";
import type { EngineHandle } from "./engines.ts";
import { hlsUrls } from "./hls-urls.ts";
import type { LookupView } from "./infohash-lookup.ts";
import { defaultStreamName, type PendingStream, type StreamConfig } from "./stream-store.ts";

/** What a supervisor knows about a running stream. */
export interface LiveStream {
  state: StreamState;
  stateSince: number;
  message: string | null;
  pipeline: PipelineStatus | undefined;
  stats: EngineStats | undefined;
  peers: PeerStats | undefined;
  recoveries: number;
  engine: EngineHandle | undefined;
  standbys: StandbyView[];
}

/** The later of two frame times, either of which there may be none of. */
export function newestFrame(a: string | null, b: string | null): string | null {
  if (a === null || b === null) {
    return a ?? b;
  }
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/** The API's view of a stream: a running one's live state, or a stopped one's configuration. */
export function streamView(stream: StreamConfig, viewers: number, live?: LiveStream): StreamView {
  return {
    id: stream.id,
    infohash: stream.infohash,
    name: stream.name,
    enabled: stream.enabled,
    createdAt: stream.createdAt,
    // A stopped stream has no engine, so it is on no path. Its config keeps the one it was on, to
    // start there again.
    path: live === undefined ? null : stream.path,
    // The last video of any of its sessions: a pipeline only knows its own, and a stopped stream
    // has none.
    lastFrameAt: newestFrame(stream.lastFrameAt, live?.pipeline?.lastFrameAt ?? null),
    transportFileKeptAt: stream.transportFile?.keptAt ?? null,
    viewers,
    hls: hlsUrls(stream.id, live?.pipeline?.original === true),
    ...(live === undefined ? stopped(stream) : running(live)),
  };
}

/**
 * The API's view of a stream that waits for its infohash (see `InfohashLookup`): nothing runs for it
 * yet. While it is off, or AceSwarm is `asleep`, it is stopped, like any other.
 */
export function pendingStreamView(stream: PendingStream, lookup: LookupView, asleep: boolean): StreamView {
  const { id, infohash, enabled, createdAt } = stream;
  const live = enabled && !asleep;
  return {
    ...stopped(stream),
    id,
    infohash,
    // It gets its broadcast's title, with its infohash, when it was given no name.
    name: stream.name ?? defaultStreamName(id),
    enabled,
    createdAt,
    state: live ? (lookup.failed ? "error" : "starting") : "stopped",
    stateSince: live ? new Date(lookup.since).toISOString() : createdAt,
    message: asleep ? null : lookup.message,
    path: null,
    lastFrameAt: null,
    transportFileKeptAt: null,
    viewers: 0,
    hls: hlsUrls(id, false),
  };
}

type LiveFields = Omit<StreamView, keyof StreamConfig | "viewers" | "hls" | "transportFileKeptAt">;

function stopped(stream: Pick<StreamConfig, "createdAt">): LiveFields {
  return {
    state: "stopped",
    stateSince: stream.createdAt,
    message: null,
    liveEdge: null,
    peers: { connected: null, active: null, uploading: null, countries: [] },
    downloadKBps: null,
    uploadKBps: null,
    engineStatus: null,
    recoveries: 0,
    engine: null,
    standbys: [],
  };
}

/**
 * Peers the gateway saw the engine send stream data to. The engine's own upload figures count only
 * stream data, so while its upload speed is 0 and its session's upload total did not grow since the
 * poll before, whatever the gateway saw is the engine's other traffic to its peers, and none of
 * them counts. The total catches an upload too short for the speed of the moment to show.
 */
function uploadingPeers(stats: EngineStats | undefined, peers: PeerStats | undefined): number | null {
  const uploading = peers?.uploading ?? null;
  const engineIdle = stats?.speedUp === 0 && stats.uploadGrew !== true;
  return uploading !== null && engineIdle ? 0 : uploading;
}

function running(live: LiveStream): LiveFields {
  const { stats, peers, engine } = live;
  return {
    state: live.state,
    stateSince: new Date(live.stateSince).toISOString(),
    message: live.message,
    liveEdge: live.pipeline?.liveEdge ?? null,
    peers: {
      // The engine's count for the session, or none. The gateway's count of connections is another
      // measure (hosts that answered up to two minutes ago, every session of the engine), so it is
      // no stand-in while a stats request fails or the session is new.
      connected: stats?.peers ?? null,
      active: peers?.active ?? null,
      uploading: uploadingPeers(stats, peers),
      countries: peers?.countries ?? [],
    },
    downloadKBps: stats?.speedDown ?? null,
    uploadKBps: stats?.speedUp ?? null,
    engineStatus: stats?.status ?? null,
    recoveries: live.recoveries,
    engine: engine === undefined ? null : { name: engine.name, shared: engine.sharedPath !== null },
    standbys: live.standbys,
  };
}
