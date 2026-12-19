import type { StreamView } from "@aceswarm/shared/api-types";

/**
 * Where the controller serves a stream's HLS playlists and thumbnail (proxied to the transcoder).
 * `original`: whether the stream's ffmpeg keeps the broadcast's own video next to the one it
 * re-encodes for browsers (see `PipelineStatus.original`).
 */
export function hlsUrls(streamId: string, original = false): StreamView["hls"] {
  return {
    preview: `/hls/${streamId}/preview/index.m3u8`,
    full: `/hls/${streamId}/full/index.m3u8`,
    external: `/hls/${streamId}/external/index.m3u8`,
    original: original ? `/hls/${streamId}/original/index.m3u8` : null,
    thumbnail: `/hls/${streamId}/thumbnail.jpg`,
  };
}

/** The transcoder's playlists for players outside the page, by the name each has in its address. */
const EXTERNAL_PLAYLISTS = new Set(["external", "original"]);

/**
 * The stream whose playlist for players outside the page (`external` or `original` above) the
 * transcoder serves at this path, if it serves one there. The path is the one the proxy's request
 * has, in which `.` and `..` are already resolved; the transcoder's router then decodes each part
 * of it once. Read the same way here, `/hls/abcdef/%65xternal/index.m3u8` is such a playlist too.
 */
export function externalPlaylistStream(pathname: string): string | undefined {
  return playlistStream(pathname, EXTERNAL_PLAYLISTS);
}

/** The stream whose full playlist for the page's player the transcoder serves at this path (read as above). */
export function pagePlaylistStream(pathname: string): string | undefined {
  return playlistStream(pathname, PAGE_PLAYLISTS);
}

const PAGE_PLAYLISTS: ReadonlySet<string> = new Set(["full"]);

function playlistStream(pathname: string, variants: ReadonlySet<string>): string | undefined {
  let parts: string[];
  try {
    parts = pathname.split("/").map((part) => decodeURIComponent(part));
  } catch {
    // Not an address the transcoder can read either.
    return undefined;
  }
  const [root, hls, id = "", variant = "", file] = parts;
  const external = parts.length === 5 && root === "" && hls === "hls" && variants.has(variant) && file === "index.m3u8";
  return external && /^[a-z0-9]{6,32}$/.test(id) ? id : undefined;
}
