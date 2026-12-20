import type {
  EnginePeerTraffic,
  PathAssignment,
  PathStatus,
  PeerStats,
  PipelineRequest,
  PipelineStatus,
  StandbyReaderStatus,
  StandbySource,
} from "@aceswarm/shared/api-types";
import { HttpError, requestJson, requestOk } from "@aceswarm/shared/http";

/** Client for the transcoder service, which runs one ffmpeg pipeline per stream. */
export class TranscoderClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  /**
   * Starts (or replaces) the pipeline of a stream. With `handover`, the current output keeps
   * playing until the new source produces video, which avoids a visible gap on path switches.
   * With the session's `stat` URL, the new source's video is only published once its live edge
   * moves, and stops when it no longer does (see `LiveEdgeView`).
   */
  async start(id: string, request: PipelineRequest, handover = false): Promise<PipelineStatus> {
    return requestJson<PipelineStatus>(
      `${this.baseUrl}/pipelines/${encodeURIComponent(id)}?handover=${String(handover)}`,
      { method: "PUT", body: request },
    );
  }

  async status(id: string): Promise<PipelineStatus | undefined> {
    try {
      return await requestJson<PipelineStatus>(`${this.baseUrl}/pipelines/${encodeURIComponent(id)}`, {
        timeoutMs: 3000,
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async stop(id: string): Promise<void> {
    await requestOk(`${this.baseUrl}/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  /**
   * Has the transcoder read exactly these standby sources of the stream, which keeps them pulling
   * the stream (see `StreamStandbys`), also before the stream has a pipeline. Returns their status,
   * or undefined from a transcoder that reads standbys only while the stream has a pipeline, and
   * has none.
   */
  async setStandbys(id: string, sources: StandbySource[]): Promise<StandbyReaderStatus[] | undefined> {
    try {
      return await requestJson<StandbyReaderStatus[]>(`${this.baseUrl}/standbys/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: { sources },
        timeoutMs: 3000,
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * What each standby source of the stream brought so far, without changing which ones the
   * transcoder reads (unlike `setStandbys`). Returns undefined while the stream has neither a
   * pipeline nor a standby reader.
   */
  async standbyStatus(id: string): Promise<StandbyReaderStatus[] | undefined> {
    try {
      return await requestJson<StandbyReaderStatus[]>(`${this.baseUrl}/standbys/${encodeURIComponent(id)}`, {
        timeoutMs: 3000,
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async list(): Promise<PipelineStatus[]> {
    return requestJson<PipelineStatus[]>(`${this.baseUrl}/pipelines`, { timeoutMs: 3000 });
  }

  /**
   * Tells the transcoder whether the stream runs in full (see `PipelineRequest.inFull`). Returns
   * false when the stream has no pipeline there.
   */
  async setInFull(id: string, inFull: boolean): Promise<boolean> {
    try {
      await requestOk(`${this.baseUrl}/pipelines/${encodeURIComponent(id)}/in-full`, {
        method: "PUT",
        body: { inFull },
        timeoutMs: 3000,
      });
      return true;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return false;
      }
      throw error;
    }
  }
}

/**
 * The transcoder's client for one stream's supervisor: every pipeline it starts is told whether
 * the stream runs in full (see `PipelineRequest.inFull`), as `inFull` says at that moment.
 */
export function startingInFull(client: TranscoderClient, inFull: () => boolean): TranscoderClient {
  const start: TranscoderClient["start"] = async (id, request, handover) =>
    client.start(id, { ...request, inFull: request.inFull ?? inFull() }, handover);
  return Object.assign(Object.create(client) as TranscoderClient, { start });
}

/** Client for the network gateway, which owns the WireGuard tunnels and per-engine routing. */
export class NetgwClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async paths(): Promise<PathStatus[]> {
    return requestJson<PathStatus[]>(`${this.baseUrl}/paths`, { timeoutMs: 3000 });
  }

  async assign(assignment: PathAssignment): Promise<void> {
    await requestOk(`${this.baseUrl}/assignments/${encodeURIComponent(assignment.ip)}`, {
      method: "PUT",
      body: { path: assignment.path },
    });
  }

  /** Sends the complete list of engine paths; returns the ones the gateway refused. */
  async sync(assignments: PathAssignment[]): Promise<(PathAssignment & { error: string })[]> {
    const result = await requestJson<{ rejected: (PathAssignment & { error: string })[] }>(
      `${this.baseUrl}/assignments`,
      { method: "PUT", body: { assignments }, timeoutMs: 10_000 },
    );
    return result.rejected;
  }

  async unassign(ip: string): Promise<void> {
    await requestOk(`${this.baseUrl}/assignments/${encodeURIComponent(ip)}`, { method: "DELETE" });
  }

  async peers(ip: string): Promise<PeerStats> {
    return requestJson<PeerStats>(`${this.baseUrl}/peers/${encodeURIComponent(ip)}`, { timeoutMs: 3000 });
  }

  /** What every engine exchanged with each of its peers, as the gateway counts it. */
  async peerTraffic(): Promise<EnginePeerTraffic[]> {
    return requestJson<EnginePeerTraffic[]>(`${this.baseUrl}/peer-traffic`, { timeoutMs: 3000 });
  }

  async reload(): Promise<void> {
    await requestOk(`${this.baseUrl}/reload`, { method: "POST", timeoutMs: 30_000 });
  }
}
