/**
 * Types shared between the services and the browser UI. They describe JSON payloads, so every
 * field is plain data (timestamps are ISO strings).
 */

import type { AceIdKind } from "./ace-id.ts";

export type { AceIdKind } from "./ace-id.ts";
export type { NetworkPolicy } from "./network-policy.ts";

/** Lifecycle of a stream as seen by the controller. */
export type StreamState =
  "starting" | "buffering" | "playing" | "stalled" | "stale-source" | "recovering" | "switching" | "stopped" | "error";

export const STREAM_STATES: readonly StreamState[] = [
  "starting",
  "buffering",
  "playing",
  "stalled",
  "stale-source",
  "recovering",
  "switching",
  "stopped",
  "error",
];

export interface CountryCount {
  /** ISO 3166-1 alpha-2 code, upper case. */
  code: string;
  count: number;
}

export interface PeerSummary {
  /** Peers the engine reports as connected for the stream's session; null while it hasn't answered. */
  connected: number | null;
  /**
   * Peers that sent stream data during the last measurement window (from connection tracking). They
   * are the engine's, so every stream on a shared engine has the same ones.
   */
  active: number | null;
  /**
   * Peers we sent stream data to during the last measurement window (from connection tracking); 0
   * while the engine reports no upload.
   */
  uploading: number | null;
  /** Top countries of the `active` peers, most common first (up to five): the engine's, like them. */
  countries: CountryCount[];
}

export interface StreamView {
  id: string;
  /** Acestream content ID or infohash (40 hex characters). */
  aceId: string;
  /** Which of the two `aceId` turned out to be; null until the engine accepted it. */
  aceIdKind: AceIdKind | null;
  name: string;
  enabled: boolean;
  createdAt: string;
  state: StreamState;
  stateSince: string;
  message: string | null;
  /**
   * Last time players could get a new video frame of the stream, from any of its sessions: it
   * stays while the stream recovers, starts over or is disabled. Null if it never played.
   */
  lastFrameAt: string | null;
  /**
   * When the controller last kept the stream's transport file, from an engine that got it from
   * Acestream's lookup; null while it has none. The file holds what an engine needs to find the
   * stream's peers, which otherwise comes from the lookup.
   */
  transportFileKeptAt: string | null;
  /**
   * The live edge of the session the stream plays from (see `LiveEdgeView`): whether its broadcast
   * sends new data. Null while there is no session, or without its stats.
   */
  liveEdge: LiveEdgeView | null;
  peers: PeerSummary;
  downloadKBps: number | null;
  uploadKBps: number | null;
  /**
   * What the engine says its session of the stream is doing, as it says it: "prebuf" while it
   * buffers and "dl" while it downloads, in the engines tested. Null while the stream has no session,
   * or without its stats.
   */
  engineStatus: string | null;
  /**
   * Network path of the stream's engine ("direct" or "wg:<profile>"), or the one it used last
   * while the stream has no engine; null before it has one, and while the stream is disabled.
   */
  path: string | null;
  /** Recovery steps it took since it was started, whether or not they brought video back. */
  recoveries: number;
  /** The engine the stream plays from; shared engines serve every stream on their path. */
  engine: { name: string; shared: boolean } | null;
  /** Engines on other paths that already pull the stream, ready to take over (hot standby). */
  standbys: StandbyView[];
  /** Players showing the stream right now: pages that show it full screen, and players outside the page. */
  viewers: number;
  hls: {
    preview: string;
    full: string;
    /**
     * For players outside the page, such as VLC: whoever asks for it counts as a viewer. Its video
     * is H.264 whatever the broadcast has, as the page's is.
     */
    external: string;
    /**
     * For players outside the page that can play the broadcast's own video, counted as viewers
     * like `external`'s: the stream as the broadcast has it, while its video is not H.264 and the
     * transcoder keeps it next to the one it re-encodes. Null while there is no such video:
     * `external` then has the broadcast's video as it is.
     */
    original: string | null;
    thumbnail: string;
  };
}

/** What became of one entry of a list sent to `POST /api/streams/bulk`. */
export type BulkAddStatus = "added" | "duplicate" | "invalid";

export interface BulkAddResult {
  /** The line of the list the entry is on, counted from 1. A line with several identifiers has an entry for each. */
  line: number;
  /** That line without the space around it, cut at 200 characters. */
  text: string;
  /**
   * - added: the stream is new and is in the list now.
   * - duplicate: a stream with the identifier was in the list already, or an earlier line of this
   *   list has it (see `repeatsLine`).
   * - invalid: the line has no identifier.
   */
  status: BulkAddStatus;
  /** The identifier found on the line (40 hex characters); null when it has none. */
  aceId: string | null;
  /** The stream that was added, or the one that has the identifier; null when the line has none. */
  stream: StreamView | null;
  /** The earlier line of this list with the same identifier, when the entry repeats one; else null. */
  repeatsLine: number | null;
}

/** The answer to `POST /api/streams/bulk`: a result for every entry of the list, in its order. */
export interface BulkAddResponse {
  results: BulkAddResult[];
  added: number;
  duplicates: number;
  invalid: number;
}

/**
 * How far a standby is: its engine or session is starting, it is opening its session and waiting
 * for data, data arrives (it can take over at once), or it failed and tries again later.
 */
export type StandbyState = "starting" | "warming" | "hot" | "failed";

export interface StandbyView {
  /** The network path it pulls the stream through. */
  path: string;
  state: StandbyState;
  /** Its engine, once it answers; a shared engine also plays other streams. */
  engine: { name: string; shared: boolean } | null;
  /**
   * Why it is not hot, as far as the controller knows: what the transcoder's reader of its session
   * reports (such as that ffmpeg decodes no video from it), why its last try failed, or that the
   * path was given up. A path that lost its standbys stays listed as failed, without an engine,
   * for as long as it gets no new one. Null while it is hot, starting, or nothing is known.
   */
  reason: string | null;
}

export type PathKind = "direct" | "wireguard";

export interface PathStatus {
  id: string;
  kind: PathKind;
  label: string;
  up: boolean;
  rttMs: number | null;
  /** Packet loss ratio between 0 and 1 from the last probe. */
  loss: number | null;
  handshakeAgeSeconds: number | null;
  /** Health score between 0 (unusable) and 1 (perfect). */
  score: number;
  lastProbeAt: string | null;
  error: string | null;
}

/**
 * Whether sessions start on a path, as the tries to open one there tell: `ok` (they do, or nothing
 * says otherwise), `suspect` (one stream could not load its content there while it loads on another
 * path), `failing` (several streams could not) or `known-only` (they could not, but a stream played
 * there from its kept transport file, which needs no lookup: streams that have one start there).
 * It says nothing about the path's probes: a path can be up and carry peers while the engines'
 * content lookup is blocked on it.
 */
export type StartHealthState = "ok" | "suspect" | "failing" | "known-only";

/** A network path as the controller shows it: the gateway's status of it, and whether sessions start on it. */
export interface PathView extends PathStatus {
  startHealth: StartHealthState;
  /** When it got into that state; null while nothing was ever held against the path. */
  startHealthSince: string | null;
  /** Why it is not `ok`, in words; null while it is. */
  startHealthReason: string | null;
}

export interface WireguardProfileView {
  name: string;
  endpoint: string | null;
  addresses: string[];
  createdAt: string;
}

export interface Snapshot {
  generatedAt: string;
  streams: StreamView[];
  /**
   * The network gateway's paths and their health. While it doesn't answer (it restarts, or a poll
   * timed out) these are the paths of its last answer, none before it first answered: see
   * `gatewayReachable`. A profile removed meanwhile stays among them until it answers.
   */
  paths: PathView[];
  /**
   * Whether the gateway answered the controller's last poll (every 5 seconds). When it didn't, the
   * health in `paths` is unknown, not zero: the controller doesn't move or restart a stream because of it.
   */
  gatewayReachable: boolean;
  pathStrategy: PathStrategyName;
  /** Streams only use WireGuard paths; the direct path is off. */
  wireguardOnly: boolean;
  /** How much AceSwarm runs now: see `ActivityMode`. */
  mode: ModeView;
  hotStandby: HotStandbyView;
  favouritePath: FavouritePathView;
  tilePreviews: TilePreviewsView;
  /** How often players report the stream they show full screen. */
  viewerPingSeconds: number;
  enginesNetwork: EnginesNetworkView;
}

/** The container runtime behind the Docker API that engines are created through. */
export type ContainerRuntime = "docker" | "podman";

/**
 * Whether the engines network suits the container runtime: Docker needs a normal one, Podman an
 * internal one (ACESWARM_ENGINES_INTERNAL in `.env`). The wrong one can keep the gateway from
 * getting engine traffic it can forward, and streams from starting.
 */
export interface EnginesNetworkView {
  /** The runtime; null until its API answered, or when the answer names neither. */
  runtime: ContainerRuntime | null;
  /**
   * The engines network is internal, as ACESWARM_ENGINES_INTERNAL says; null when compose.yaml
   * doesn't pass the controller the setting (an older one doesn't), which then isn't checked.
   */
  internal: boolean | null;
  /** What is wrong and how to fix it, in words; null while nothing is known to be wrong. */
  problem: string | null;
}

/** How the grid's tiles may show their streams, as the admin set it in `.env`. */
export interface TilePreviewsView {
  /**
   * Tiles only show thumbnails (LOW_CPU_PREVIEWS), whatever a browser chose under Settings,
   * and the transcoder makes no live previews: the streams' `hls.preview` playlists stay empty.
   */
  thumbnailsOnly: boolean;
}

/**
 * How much AceSwarm runs, which decides the engines every stream gets:
 * - `hyperactive`: every stream has an engine of its own, and a hot standby on each other network
 *   path that pulls the broadcast too, ready to take over within seconds. It goes back to `normal`
 *   once nobody asked for it for a while (HIPERACTIVE_TIMEOUT).
 * - `normal`: a stream someone watches runs as in `hyperactive`; the streams nobody watches share
 *   one engine per network path and have no standby, which needs much less memory and download. It
 *   goes to `asleep` once nobody watched any stream for a while (NORMAL_TIMEOUT).
 * - `asleep`: no engine runs, and no stream can be watched. Asking for `normal` wakes it up, and so
 *   does a player outside the page that asks for a stream's playlist.
 */
export type ActivityMode = "hyperactive" | "normal" | "asleep";

export const ACTIVITY_MODES: readonly ActivityMode[] = ["hyperactive", "normal", "asleep"];

/** The modes `PATCH /api/settings` can ask for: AceSwarm only falls asleep by itself. */
export type RequestableMode = Exclude<ActivityMode, "asleep">;

export const REQUESTABLE_MODES: readonly RequestableMode[] = ["hyperactive", "normal"];

/** The mode AceSwarm is in (see `ActivityMode`), and whether the UI may ask for Hyperactive. */
export interface ModeView {
  mode: ActivityMode;
  /** The admin lets the UI turn Hyperactive on (ALLOW_HYPERACTIVE_MODE); the controller refuses it otherwise. */
  hyperactiveAllowed: boolean;
}

/** Settings the UI changes (`PATCH /api/settings`), kept in the controller's data volume. */
export interface Settings {
  /**
   * How much AceSwarm runs (see `ActivityMode`). Asking for `hyperactive` again while it is on
   * starts its time over.
   */
  mode: ActivityMode;
  /**
   * The network path every stream moves to once it is stable there ("direct" or "wg:<profile>");
   * null for none. See `FavouritePathView`.
   */
  favouritePath: string | null;
}

/** What `PATCH /api/settings` changes: `normal` or `hyperactive` also wake AceSwarm up. */
export interface SettingsPatch {
  mode?: RequestableMode;
  favouritePath?: string | null;
}

/**
 * The favourite path. A stream with hot standbys (every stream in Hyperactive, the ones someone
 * watches in Normal) on another path moves to it once its standby there was hot for
 * `stableSeconds` without a break; a stream that has no path to start on starts there. Nothing
 * moves while the path is down, or off (the direct path with WireGuard only).
 */
export interface FavouritePathView {
  /** The path's id; null for none. It can be a path that is down, or one the gateway doesn't list. */
  path: string | null;
  stableSeconds: number;
}

/** The hot standbys of the streams that have them: every stream in Hyperactive, the watched ones in Normal. */
export interface HotStandbyView {
  /** How many other paths each stream keeps a standby on, best first; 0 means all of them. */
  maxPaths: number;
  /** With a hot standby, a stream fails over after this long without new video. */
  failoverSeconds: number;
}

/** A player showing a stream: a page that shows it full screen, or a player outside the page. */
export interface ViewerView {
  /**
   * A random id. A page makes its own up when it loads and keeps it only in memory; the controller
   * makes one up for a player outside the page.
   */
  viewer: string;
  stream: string;
  /** Rough browser and system, such as "Chrome on TV", or the player outside the page, such as "VLC". */
  device: string;
  since: string;
}

export type PathStrategyName = "sticky-best" | "round-robin";

// ---- Transcoder API -------------------------------------------------------------------------

export type PipelineState = "starting" | "running" | "exited";

export interface PipelineRequest {
  /** HTTP URL of the MPEG-TS stream to read (the engine's playback URL). */
  source: string;
  /**
   * The session's stat URL. With it, the transcoder follows the engine's live edge and only
   * publishes video while the broadcast's newest data keeps moving (see `LiveEdgeView`).
   */
  stat?: string | undefined;
  /**
   * Whether the stream runs in full: someone watches it, or every stream does in Hyperactive (see
   * `ActivityMode`). Only then is a broadcast in another codec than H.264 re-encoded for browsers;
   * otherwise its full output copies it as it is, and the page's playlist waits for video. Missing
   * means true. `PUT /pipelines/:id/in-full` changes it for a stream that has a pipeline.
   */
  inFull?: boolean;
}

/**
 * Whether an engine session serves new data, from its live edge (`livepos.last` in its stats):
 * - waiting: no new data seen yet; a new session counts once its edge moved and it downloaded.
 * - live: the edge moves, and the engine serves close to it.
 * - stale: the edge did not move for the stale threshold, or the engine serves that far behind it.
 *   The engine still serves the old window it has, and so do peers that have it.
 * - none: the session has no live position (not a live broadcast, or no stats); its output is
 *   published as it comes.
 */
export type LiveEdgeState = "waiting" | "live" | "stale" | "none";

export interface LiveEdgeView {
  state: LiveEdgeState;
  /**
   * Why the session is stale, null while it is not:
   * - quiet: the broadcast is not known to send new data. The session's edge did not move for the
   *   stale threshold, or it serves far behind an edge while no session of the stream was seen to
   *   get new data within the threshold (a new engine on the old window of a broadcast that
   *   stopped). Nothing local can change that: the stream waits for its broadcast.
   * - behind: the broadcast sends new data (a live session of the stream saw some within the
   *   threshold; the time an edge was first seen, which `quietSince` can be, doesn't count), but
   *   the engine serves it more than the threshold behind its live edge. That is this session's
   *   start, not the broadcast: a new one usually starts close to the edge.
   *
   * Absent from a transcoder that doesn't tell: the controller then waits for the broadcast, as for
   * "quiet".
   */
  staleBecause?: "quiet" | "behind" | null;
  /** The broadcast's newest data the engine knows of, by the broadcaster's clock (can be off). */
  edgeAt: string | null;
  /** When that edge last moved (or was first seen), by the transcoder's clock. */
  advancedAt: string | null;
  /**
   * Since when the broadcast is known to send nothing new, by the transcoder's clock: the last time
   * the edge of a live session of the stream moved, or while none was live, when the stream's first
   * session saw an edge. Unlike `advancedAt`, it goes on when a new session opens: one whose peers
   * know of a slightly later end of the old window starts its own edge from now, not the broadcast.
   * A new session has it from the stream's earlier ones before it has an edge of its own.
   * Null for a session without a live position (`none`): it says nothing about the broadcast.
   */
  quietSince: string | null;
  /** How far behind its live edge the engine serves the stream, in seconds. */
  behindSeconds: number | null;
}

export interface PipelineStatus {
  id: string;
  state: PipelineState;
  source: string;
  startedAt: string;
  lastFrameAt: string | null;
  frames: number;
  /** The frame rate ffmpeg last reported (its average since it started); null while no ffmpeg runs. */
  fps: number | null;
  /** The codec of the source's video: what ffmpeg found, or until then what the source's tables say. */
  videoCodec: string | null;
  /** What the full output does with the video: H.264 is copied, anything else is re-encoded. */
  mode: "copy" | "transcode";
  /**
   * What the source's program tables say it carries now, as `program 1 [256:h264 257:0x0f]` (per
   * stream its PID and codec or stream type); null until they came, and for a source that has none.
   */
  layout: string | null;
  /**
   * When the source players get last changed its layout mid-stream (its video moved to another
   * PID or codec, or the like); null if it never did, and for a source that was started in
   * another one's place. A new ffmpeg run takes over right at the change, so `state` is `starting`
   * and `lastFrameAt` stands still for a few seconds after it; a run that reads on over a move to
   * other PIDs waits for a picture to go on from, for less. A change that leaves the streams
   * ffmpeg reads where they are doesn't count.
   * Only a change after a run that showed video counts here (for a run that reads on over moves:
   * video since its last one): changes over a stream that has no video move nothing, so they
   * can't keep it from being taken for stalled. A transcoder older than this field doesn't send it.
   */
  layoutChangedAt?: string | null;
  exitCode: number | null;
  error: string | null;
  /** Source waiting to take over (make-before-break handover), if any. */
  pendingSource: string | null;
  /**
   * The live edge of the session `source` reads; null without a stat URL. `lastFrameAt` only
   * counts video the pipeline published: none before a segment of the source is in the playlist,
   * none while this waits, and none once it is stale.
   */
  liveEdge: LiveEdgeView | null;
  /**
   * When the transcoder last started the stream's ffmpeg again by itself, because its run went on
   * but was stuck: its full output wrote nothing while it still made video, or its memory kept
   * growing. Null if it never did (and missing from a transcoder older than this field). Until the
   * new run has video of its own, `lastFrameAt` is the old run's last frame, and the controller
   * gives the new run its startup grace from this moment (see its `evaluateHealth`): a re-encode
   * of the full stream can take it a minute.
   */
  restartedAt?: string | null;
  /**
   * Whether the stream's ffmpeg also writes the broadcast's own video and audio tracks as they
   * are, next to the full output that re-encodes the video for browsers: players outside the page
   * get them from the stream's `original` playlist (see `StreamView.hls`). True too where the active
   * run's full output copies video browsers can't play (while the stream doesn't run in full, or
   * until a run in the other mode takes over), unless the original video is turned off
   * (`ORIGINAL_VIDEO=false`): that copy is the original, and fills
   * that playlist alone. False where the full output copies video
   * browsers play (it is the original then), and missing from a transcoder older than this field.
   */
  original?: boolean;
  /**
   * Whether the stream runs in full as far as the transcoder was told (see `PipelineRequest.inFull`):
   * only then is a broadcast in another codec than H.264 re-encoded for browsers. Missing from a
   * transcoder older than this field, which always re-encodes it.
   */
  inFull?: boolean;
}

/** One standby session the transcoder reads to keep it pulling the stream (`PUT /standbys/:id`). */
export interface StandbyReaderStatus {
  source: string;
  /** Data arrives, it is connecting, or it waits to connect again after the connection ended. */
  state: "connecting" | "receiving" | "waiting";
  bytes: number;
  /**
   * The last MPEG-TS stream data that came while the session's live edge moved (whenever it came,
   * without a stat URL). None counts after a decode check found no video, until one passes.
   */
  lastDataAt: string | null;
  error: string | null;
  liveEdge: LiveEdgeView | null;
}

/** A standby session for the transcoder to read: its playback URL, and its stat URL. */
export interface StandbySource {
  source: string;
  stat?: string | undefined;
}

// ---- Network gateway API --------------------------------------------------------------------

export interface PeerStats {
  ip: string;
  connected: number;
  /**
   * Peers that sent the engine at least a block of stream data since the previous sample; null
   * without conntrack accounting.
   */
  active: number | null;
  /** Peers the engine sent stream data to since the previous sample; null without accounting. */
  uploading: number | null;
  /** Top countries of the `active` peers, or of the connected ones without conntrack accounting. */
  countries: CountryCount[];
  updatedAt: string;
}

/** What one engine exchanged with one of its peers, as the gateway's connection tracking counts it. */
export interface PeerTraffic {
  /** The peer's address. */
  ip: string;
  /** ISO 3166-1 alpha-2 code, upper case; null when the address is in no country the gateway knows. */
  country: string | null;
  /**
   * Bytes the peer sent the engine since the gateway first saw it with that engine, headers
   * included. It starts over when the peer comes back after its connections left the table, and
   * when the gateway restarts.
   */
  downBytes: number;
  /** Bytes the engine sent the peer since then, headers included. */
  upBytes: number;
  /** Bytes per second the peer sent the engine between the gateway's last two samples. */
  downBytesPerSecond: number;
  /** Bytes per second the engine sent the peer between them. */
  upBytesPerSecond: number;
}

/**
 * The peers of one engine with their traffic (`GET /peer-traffic`): the addresses that answered it
 * and exchanged at least 16 KiB with it in all. An engine is listed while the gateway's connection
 * table counts the bytes of a connection of it, so none is without conntrack accounting.
 */
export interface EnginePeerTraffic {
  /** The engine's address. */
  ip: string;
  /** Most traffic first. */
  peers: PeerTraffic[];
  /** When the gateway last read its connection table. */
  updatedAt: string;
}

export interface PathAssignment {
  ip: string;
  path: string;
}

/** What every service's `/version` answers (see `BuildInfo`). */
export interface ServiceVersion {
  service: string;
  version: string;
  commit: string;
}

/** The services whose version the controller compares with its own. */
export type VersionedService = "controller" | "transcoder" | "netgw";

/**
 * `GET /api/versions`: the version of every part of AceSwarm that runs. The parts are only promised
 * to work with parts of the same version.
 */
export interface VersionsView {
  /** The controller's version. A page loaded from an older controller still runs its own. */
  version: string;
  /** The commit the controller was built from; empty when unknown. */
  commit: string;
  /**
   * Each service's version and commit (empty when unknown): `unknown` for a service from before
   * versions, null while it hasn't answered since the controller started.
   */
  services: { service: VersionedService; version: string | null; commit: string }[];
  /**
   * The engine image the controller starts engines from (ENGINE_IMAGE), by its version and commit:
   * `unknown` for an image that doesn't say (one of the admin's own, or from before versions). Null
   * while there is no image of that name (the controller pulls it for the next engine).
   */
  engineImage: { version: string; commit: string } | null;
  /**
   * The engines that run, by the version and commit of their image (`unknown` as above), and
   * whether that is the engine image (`current`). An engine keeps its image until the controller
   * replaces it with a new engine, so after an update some run an older image for a while.
   */
  engines: { version: string; commit: string; current: boolean; count: number }[];
}
