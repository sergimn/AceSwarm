import { HttpError, requestJson } from "@aceswarm/shared/http";

/** What an engine answers when it can't get a content's transport file, as when its lookup is blocked. */
export const LOAD_FAILED = "failed to load content";

/** Error reported by the engine itself (for example "failed to load content"). */
export class EngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineError";
  }
}

export interface EngineSession {
  playbackUrl: string;
  statUrl: string;
  commandUrl: string;
}

/** What an engine's stat answer says about a session. A figure the engine left out is `null`, not 0. */
export interface EngineStats {
  status: string;
  peers: number | null;
  speedDown: number | null;
  speedUp: number | null;
  downloaded: number | null;
  uploaded: number | null;
  /**
   * Whether the session uploaded stream data since the poll before: its `uploaded` grew. Not in
   * the engine's answer: the controller works it out from two answers about the same session (see
   * `SessionBytes`), and leaves it out until it has them.
   */
  uploadGrew?: boolean;
  /** What the engine says of its cache on disk; absent when the answer has none of it. */
  diskCache?: EngineDiskCache;
}

/**
 * The engine's cache figures in a session's stat answer (`disk_cache_stats`), in bytes. They are
 * about the engine's one cache, which all its sessions share, so they are kept by engine (two
 * sessions on one engine with its cache on disk were not measured). They mean something only for
 * an engine with its cache on disk (ENGINE_CACHE_DIR): one with its cache in memory answers with
 * figures of a cache it doesn't use.
 */
export interface EngineDiskCache {
  /** Stream data in the cache that the engine counts as active (`active_inuse`). */
  activeBytes: number;
  /** Stream data in the cache that the engine counts as inactive (`inactive_inuse`). */
  inactiveBytes: number;
  /** Its limit (`disk_cache_limit`): ENGINE_DISK_CACHE_MB. */
  limitBytes: number;
  /** Free space on the disk the cache is on (`avail`). */
  freeBytes: number;
}

/** What an engine says about itself (`get_version`). */
export interface EngineVersion {
  /** Such as "3.2.11". */
  version: string;
  /** What the engine was built for, as it names it; null when it doesn't say. */
  platform: string | null;
}

interface Envelope<T> {
  response: T | null;
  error: string | null;
}

interface RawSession {
  playback_url: string;
  stat_url: string;
  command_url: string;
}

interface RawStats {
  status?: string;
  peers?: number;
  speed_down?: number;
  speed_up?: number;
  downloaded?: number;
  uploaded?: number;
  disk_cache_stats?: unknown;
}

/**
 * What the engine's `/server/api` answers: `result` when it worked, `error` alone when it did not.
 * The calls used here are `get_media_files` and `get_network_connection_status`.
 */
interface ServerApi<T> {
  result?: T | null;
  error?: string | { message?: string } | null;
}

/** The engine's words of a `/server/api` answer that has none of what was asked for. */
function serverApiError(body: ServerApi<unknown>): string | undefined {
  return typeof body.error === "string" ? body.error : body.error?.message;
}

/** What `get_media_files` answers. */
type MediaFiles = ServerApi<{ infohash?: unknown; name?: unknown; transport_file_data?: unknown }>;

const INFOHASH = /^[0-9a-f]{40}$/;

/** The two values a content can be asked for by, as `get_media_files` names them. */
export type AskedBy = "content_id" | "infohash";

/** What an engine says about a content it looked up. The caller makes a name of the title. */
export interface LookedUp {
  /** Lower case. */
  infohash: string;
  title: unknown;
  /** Its transport file (base64), when the engine gave one. */
  transportFile: string | null;
}

/** A size the engine gave in bytes, when it is one. */
function bytesOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The stat answer's cache figures, when it has all of them (it sometimes answers `{}`). */
function diskCacheOf(value: unknown): { diskCache?: EngineDiskCache } {
  if (typeof value !== "object" || value === null) {
    return {};
  }
  const raw = value as Record<string, unknown>;
  const activeBytes = bytesOf(raw["active_inuse"]);
  const inactiveBytes = bytesOf(raw["inactive_inuse"]);
  const limitBytes = bytesOf(raw["disk_cache_limit"]);
  const freeBytes = bytesOf(raw["avail"]);
  return activeBytes === undefined || inactiveBytes === undefined || limitBytes === undefined || freeBytes === undefined
    ? {}
    : { diskCache: { activeBytes, inactiveBytes, limitBytes, freeBytes } };
}

function unwrap<T>(envelope: Envelope<T>, what: string): T {
  if (envelope.error !== null || envelope.response === null) {
    throw new EngineError(`${what}: ${envelope.error ?? "empty response"}`);
  }
  return envelope.response;
}

/**
 * Client for the Acestream engine HTTP API (see docs.acestream.net/developers). The controller is
 * the engines' only client: it opens and stops the sessions, and the transcoder reads their video.
 */
export class AcestreamClient {
  /** What the engine says about itself; also how to tell that it answers. */
  async version(baseUrl: string): Promise<EngineVersion> {
    const body = await requestJson<{
      result?: { version?: string; platform?: unknown } | null;
      error?: string | null;
    }>(`${baseUrl}/webui/api/service?method=get_version&format=json`, { timeoutMs: 3000 });
    const version = body.result?.version;
    if (version === undefined) {
      throw new EngineError(`version check failed: ${body.error ?? "no version in response"}`);
    }
    const platform = body.result?.platform;
    return { version, platform: typeof platform === "string" && platform !== "" ? platform : null };
  }

  /**
   * Looks a content up by its content ID or its infohash (`get_media_files`), without a session: its
   * infohash, its title and its transport file. An engine asks Acestream's lookup for a content it
   * doesn't have, which takes it up to a second. An `EngineError` when it finds none: after 2 to 3
   * seconds for a content ID and 15 for an infohash. Where the lookup is blocked it can take 45
   * seconds to say so, so any other error after `timeoutMs` says nothing about the content.
   */
  async lookUp(baseUrl: string, by: AskedBy, value: string, timeoutMs: number): Promise<LookedUp> {
    const body = await this.mediaFiles(baseUrl, { [by]: value, dump_transport_file: "1" }, timeoutMs);
    const { infohash, name, transport_file_data: file } = body.result ?? {};
    const found = typeof infohash === "string" ? infohash.toLowerCase() : "";
    if (!INFOHASH.test(found)) {
      throw new EngineError(`lookup: ${serverApiError(body) ?? "no infohash in the answer"}`);
    }
    return { infohash: found, title: name, transportFile: typeof file === "string" && file !== "" ? file : null };
  }

  /** Starts a playback session. Loading content can take a while, hence the long timeout. */
  async startSession(baseUrl: string, infohash: string, playerId: string): Promise<EngineSession> {
    return this.getstream(baseUrl, "infohash", infohash, playerId);
  }

  /**
   * Starts a playback session from a content's transport file (base64, see `transportFile`), handed
   * to the engine in the request as a `data:` URL. The engine then needs no lookup to find the
   * content's peers. Any failure is an `EngineError` whose message leaves the request out: it holds
   * the whole file.
   */
  async startSessionFromFile(baseUrl: string, transportFile: string, playerId: string): Promise<EngineSession> {
    try {
      return await this.getstream(baseUrl, "url", `data:application/octet-stream;base64,${transportFile}`, playerId);
    } catch (error) {
      if (error instanceof EngineError) {
        throw error;
      }
      const status = error instanceof HttpError ? error.status : undefined;
      const reason =
        status === undefined ? "no usable answer from the engine" : `the engine answered HTTP ${String(status)}`;
      // Not the error itself as the cause: the log would show its request, and the file with it.
      throw new EngineError(`start session from a transport file: ${reason}`);
    }
  }

  /**
   * Every session is opened for several readers at once (`allow_multiple_threads_reading`): by
   * default an engine serves one reader of a broadcast at a time and turns the next away, which
   * leaves a gap each time the transcoder changes who reads a session (see "What a move costs" in
   * docs/architecture/standby.md). The engine keeps the rule of the last session opened for a
   * content, so every open of every kind carries it.
   */
  private async getstream(baseUrl: string, parameter: string, value: string, playerId: string): Promise<EngineSession> {
    const query = new URLSearchParams({
      [parameter]: value,
      format: "json",
      pid: playerId,
      allow_multiple_threads_reading: "1",
    });
    const body = await requestJson<Envelope<RawSession>>(`${baseUrl}/ace/getstream?${query.toString()}`, {
      timeoutMs: 90_000,
    });
    const session = unwrap(body, "start session");
    return {
      playbackUrl: session.playback_url,
      statUrl: session.stat_url,
      commandUrl: session.command_url,
    };
  }

  async stats(statUrl: string): Promise<EngineStats> {
    const body = await requestJson<Envelope<RawStats>>(statUrl, { timeoutMs: 5000 });
    const stats = unwrap(body, "stats");
    return {
      status: stats.status ?? "unknown",
      peers: stats.peers ?? null,
      speedDown: stats.speed_down ?? null,
      speedUp: stats.speed_up ?? null,
      downloaded: stats.downloaded ?? null,
      uploaded: stats.uploaded ?? null,
      ...diskCacheOf(stats.disk_cache_stats),
    };
  }

  /**
   * The transport file of a content the engine has, as the engine gives it (base64). It holds what
   * an engine needs to find the content's peers, which otherwise comes from Acestream's lookup
   * servers. An engine only gives back a file it got from the lookup: one that opened the content
   * from a file it was handed refuses ("cannot get transport file").
   */
  async transportFile(baseUrl: string, infohash: string): Promise<string> {
    const body = await this.mediaFiles(baseUrl, { infohash, dump_transport_file: "1" });
    const data = body.result?.transport_file_data;
    if (typeof data !== "string" || data.length === 0) {
      throw new EngineError(`transport file: ${serverApiError(body) ?? "none in the answer"}`);
    }
    return data;
  }

  /**
   * The title of a content the engine has, as its broadcast names it (`get_media_files`), as the
   * engine gives it: the caller makes a name of it. An engine that has the content answers at once,
   * also where the lookup is blocked. One that opened it from a file it was handed does not know it
   * where the lookup is blocked ("cannot get transport file", after about 15 seconds), as with its
   * file.
   */
  async contentName(baseUrl: string, infohash: string): Promise<unknown> {
    const body = await this.mediaFiles(baseUrl, { infohash });
    const reason = serverApiError(body);
    if (reason !== undefined || body.result === undefined || body.result === null) {
      throw new EngineError(`content name: ${reason ?? "no result in the answer"}`);
    }
    return body.result.name;
  }

  private async mediaFiles(baseUrl: string, options: Record<string, string>, timeoutMs = 20_000): Promise<MediaFiles> {
    const query = new URLSearchParams({ api_version: "3", method: "get_media_files", ...options });
    return requestJson<MediaFiles>(`${baseUrl}/server/api?${query.toString()}`, { timeoutMs });
  }

  /**
   * Whether the engine says it is connected to the Internet (`get_network_connection_status`, a
   * public call). The engine finds out at each call, from a connection it tries to a few large
   * websites, 2 s each (see `EngineConnections`): one that reaches none answers after about 8 s,
   * more when their names are slow to resolve.
   */
  async connected(baseUrl: string): Promise<boolean> {
    const query = new URLSearchParams({ api_version: "3", method: "get_network_connection_status" });
    const body = await requestJson<ServerApi<{ connected?: unknown }>>(`${baseUrl}/server/api?${query.toString()}`, {
      timeoutMs: 20_000,
    });
    const connected = body.result?.connected;
    if (typeof connected !== "boolean") {
      throw new EngineError(`connection status: ${serverApiError(body) ?? "none in the answer"}`);
    }
    return connected;
  }

  async stopSession(commandUrl: string): Promise<void> {
    const separator = commandUrl.includes("?") ? "&" : "?";
    await requestJson<Envelope<string>>(`${commandUrl}${separator}method=stop`, { timeoutMs: 5000 });
  }
}
