import type { PeerStats, PipelineStatus, StreamView } from "@aceswarm/shared/api-types";
import { describe, expect, it } from "vitest";
import type { EngineStats } from "../src/acestream.ts";
import type { PendingStream, StreamConfig } from "../src/stream-store.ts";
import { newestFrame, pendingStreamView, streamView, type LiveStream } from "../src/stream-view.ts";

const stream: StreamConfig = {
  id: "s1",
  infohash: "0".repeat(40),
  name: "Test",
  enabled: true,
  createdAt: "2026-11-07T15:00:00.000Z",
  path: "direct",
  ownEngine: null,
  session: null,
  lastFrameAt: null,
  transportFile: null,
};

const peers: PeerStats = {
  ip: "172.31.250.130",
  connected: 2,
  active: 2,
  uploading: 1,
  countries: [],
  updatedAt: "2026-11-07T15:00:00.000Z",
};

function pipelineAt(lastFrameAt: string | null): PipelineStatus {
  return {
    id: "s1",
    state: "running",
    source: "http://172.31.250.130:6878/play",
    startedAt: "2026-11-07T15:00:00.000Z",
    lastFrameAt,
    frames: 0,
    fps: null,
    videoCodec: null,
    mode: "copy",
    layout: null,
    layoutChangedAt: null,
    exitCode: null,
    error: null,
    pendingSource: null,
    liveEdge: null,
    restartedAt: null,
    original: false,
    inFull: true,
  };
}

function live(speedUp: number | undefined, uploading: number | null, pipeline?: PipelineStatus): LiveStream {
  const stats: EngineStats | undefined =
    speedUp === undefined ? undefined : { status: "dl", peers: 2, speedDown: 300, speedUp, downloaded: 0, uploaded: 0 };
  return {
    state: "playing",
    stateSince: 0,
    message: null,
    pipeline,
    stats,
    peers: { ...peers, uploading },
    recoveries: 0,
    engine: undefined,
    standbys: [],
  };
}

/** A stream whose engine reads no upload speed, with whether its session's upload total grew. */
function grew(uploadGrew: boolean): LiveStream {
  const base = live(0, 1);
  return { ...base, stats: { ...base.stats!, uploadGrew } };
}

describe("streamView", () => {
  it("has a second address for external players only while the transcoder keeps the broadcast's own video apart", () => {
    /** The addresses of a stream whose pipeline says this of itself, if it has one. */
    const addresses = (pipeline?: PipelineStatus): StreamView["hls"] => streamView(stream, 0, live(0, 1, pipeline)).hls;
    expect(addresses({ ...pipelineAt(null), original: true })).toEqual({
      preview: "/hls/s1/preview/index.m3u8",
      full: "/hls/s1/full/index.m3u8",
      external: "/hls/s1/external/index.m3u8",
      original: "/hls/s1/original/index.m3u8",
      thumbnail: "/hls/s1/thumbnail.jpg",
    });
    // A run that copies H.264, a transcoder that doesn't say, no pipeline yet, a stream that is off.
    expect(addresses({ ...pipelineAt(null), original: false }).original).toBeNull();
    expect(addresses(pipelineAt(null)).original).toBeNull();
    expect(addresses().original).toBeNull();
    expect(streamView(stream, 0).hls.original).toBeNull();
    expect(streamView(stream, 0).hls.external).toBe("/hls/s1/external/index.m3u8");
  });

  it("counts no uploading peers while the engine reports no upload", () => {
    expect(streamView(stream, 0, live(0, 1)).peers.uploading).toBe(0);
    expect(streamView(stream, 0, live(12, 1)).peers.uploading).toBe(1);
    // Without engine stats, the gateway's count stands; without accounting, it stays unknown.
    expect(streamView(stream, 0, live(undefined, 1)).peers.uploading).toBe(1);
    expect(streamView(stream, 0, live(0, null)).peers.uploading).toBeNull();
  });

  it("counts the gateway's uploading peers when the session's upload total grew, though its speed reads 0", () => {
    // A short upload between two polls: the speed of the moment misses it, the total doesn't.
    expect(streamView(stream, 0, grew(true)).peers.uploading).toBe(1);
    expect(streamView(stream, 0, grew(false)).peers.uploading).toBe(0);
  });

  it("says what the engine says its session is doing, and nothing without a session or its stats", () => {
    expect(streamView(stream, 0, live(0, 1)).engineStatus).toBe("dl");
    expect(streamView(stream, 0, live(undefined, 1)).engineStatus).toBeNull();
    expect(streamView({ ...stream, enabled: false }, 0).engineStatus).toBeNull();
  });

  it("counts connected peers as the engine does, and none while the engine hasn't answered", () => {
    // The gateway's own count of connections (85) is another measure, however large.
    const gateway = { ...peers, connected: 85 };
    const view = (stats: boolean): StreamView["peers"] =>
      streamView(stream, 0, { ...live(stats ? 12 : undefined, 1), peers: gateway }).peers;
    expect(view(true)).toMatchObject({ connected: 2, active: 2, uploading: 1 });
    expect(view(false)).toMatchObject({ connected: null, active: 2, uploading: 1 });
  });

  it("leaves figures the engine's answer left out unknown", () => {
    const silent: EngineStats = {
      status: "prebuf",
      peers: null,
      speedDown: null,
      speedUp: null,
      downloaded: null,
      uploaded: null,
    };
    const view = streamView(stream, 0, { ...live(12, 1), stats: silent });
    expect(view).toMatchObject({ downloadKBps: null, uploadKBps: null, peers: { connected: null, uploading: 1 } });
  });

  it("gives the countries of the engine's sending peers as the gateway counted them", () => {
    const countries = ["ES", "FR", "DE", "NL", "IT"].map((code, index) => ({ code, count: 5 - index }));
    const view = streamView(stream, 0, { ...live(12, 1), peers: { ...peers, countries } });
    expect(view.peers.countries).toEqual(countries);
    expect(streamView(stream, 0, { ...live(12, 1), peers: undefined }).peers.countries).toEqual([]);
  });

  it("says when a stopped stream last had video, and that it is on no path", () => {
    const played = "2026-11-07T15:10:00.000Z";
    // A disabled stream has no supervisor: all there is to show is its stored config.
    const disabled = streamView({ ...stream, enabled: false, lastFrameAt: played }, 0);
    expect(disabled).toMatchObject({ state: "stopped", enabled: false, lastFrameAt: played, path: null });
    expect(streamView({ ...stream, enabled: false }, 0).lastFrameAt).toBeNull();
  });

  it("says when the stream's transport file was kept, and none while it has none", () => {
    expect(streamView(stream, 0).transportFileKeptAt).toBeNull();
    const keptAt = "2026-11-30T12:00:00.000Z";
    const kept = { ...stream, transportFile: { infohash: "c".repeat(40), data: "QUJD", keptAt } };
    expect(streamView(kept, 0).transportFileKeptAt).toBe(keptAt);
  });

  it("says when a running stream last had video in any of its sessions", () => {
    const earlier = "2026-11-07T15:10:00.000Z";
    const later = "2026-11-07T15:12:00.000Z";
    const lastFrameAt = (stored: string | null, pipeline?: PipelineStatus): string | null =>
      streamView({ ...stream, lastFrameAt: stored }, 0, live(0, 1, pipeline)).lastFrameAt;
    // A pipeline that just started over has no frame of its own yet, and there may be no pipeline.
    expect(lastFrameAt(earlier, pipelineAt(null))).toBe(earlier);
    expect(lastFrameAt(earlier)).toBe(earlier);
    expect(lastFrameAt(earlier, pipelineAt(later))).toBe(later);
    expect(lastFrameAt(null, pipelineAt(later))).toBe(later);
    // The stored time is the newer one when the pipeline's last frame is from before it was saved.
    expect(lastFrameAt(later, pipelineAt(earlier))).toBe(later);
    // A running stream is on its path.
    expect(streamView(stream, 0, live(0, 1)).path).toBe("direct");
  });
});

describe("newestFrame", () => {
  it("picks the later time, whichever side it is on, and the one there is when one is missing", () => {
    const earlier = "2026-11-07T15:10:00.000Z";
    const later = "2026-11-07T15:12:00.000Z";
    expect(newestFrame(earlier, later)).toBe(later);
    expect(newestFrame(later, earlier)).toBe(later);
    expect(newestFrame(null, earlier)).toBe(earlier);
    expect(newestFrame(earlier, null)).toBe(earlier);
    expect(newestFrame(null, null)).toBeNull();
  });
});

describe("pendingStreamView", () => {
  const pending: PendingStream = {
    id: "0f1e2d3c4b",
    infohash: null,
    given: "0f1e2d3c4b5a69788796a5b4c3d2e1f001234567",
    name: null,
    enabled: true,
    createdAt: "2026-11-07T15:00:00.000Z",
  };
  const looking = { failed: false, since: Date.parse("2026-11-07T15:01:00.000Z"), message: "looking up its infohash" };

  it("shows the stream as starting while its infohash is looked up, and as failed once it wasn't found", () => {
    expect(pendingStreamView(pending, looking, false)).toMatchObject({
      id: "0f1e2d3c4b",
      infohash: null,
      name: "Stream 0f1e2d",
      state: "starting",
      stateSince: "2026-11-07T15:01:00.000Z",
      message: "looking up its infohash",
      path: null,
      engine: null,
    });
    expect(pendingStreamView({ ...pending, name: "Mine" }, { ...looking, failed: true }, false)).toMatchObject({
      name: "Mine",
      state: "error",
    });
  });

  it("shows a disabled stream as stopped, and one while AceSwarm is asleep like any other", () => {
    expect(pendingStreamView({ ...pending, enabled: false }, looking, false)).toMatchObject({
      enabled: false,
      state: "stopped",
      stateSince: pending.createdAt,
      message: "looking up its infohash",
    });
    expect(pendingStreamView(pending, looking, true)).toMatchObject({ state: "stopped", message: null });
  });
});
