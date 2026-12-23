import type { IncomingHttpHeaders } from "node:http";
import type { StreamView } from "@aceswarm/shared/api-types";

/** What the playlist says of a stream. */
export type IptvStream = Pick<StreamView, "id" | "infohash" | "name" | "enabled"> & {
  hls: Pick<StreamView["hls"], "external">;
};

/** The group an IPTV app lists the streams under, which tells them from another playlist's. */
const GROUP = "Ace Swarm";

/**
 * A stream's name as it goes on the line that describes it. Control characters become spaces, and
 * so do the two separators that are line breaks to whoever reads a file by Unicode's rules
 * (U+2028 and U+2029): a line break in a name would start a line of the playlist. A double quote
 * becomes a single one: the group before the name is in double quotes, and some apps take the name
 * from behind the last double quote of the line (Kodi's IPTV Simple Client does), so a name with
 * one in it would lose all before it.
 */
function listedName(name: string): string {
  return name
    .replaceAll(/[\p{Cc}\u{2028}\u{2029}]+/gu, " ")
    .replaceAll('"', "'")
    .trim();
}

/**
 * The playlist of every enabled stream for IPTV apps: an M3U list, one entry for each stream, in
 * the streams' order, with the stream's name and the whole address of its playlist for players
 * outside the page (`hls.external`), at `origin`. An app keeps the list and asks for a stream
 * later, and a downloaded file has no address of its own, so a path alone would not do.
 *
 * A disabled stream is left out: it has no such playlist (the proxy answers 404 for it), so an
 * app would list a channel that doesn't play. One that is enabled is listed whatever its state:
 * while it has no video its playlist shows the slate. One whose infohash is still being looked up
 * is left out too: it has no playlist yet, and can get another address with its infohash.
 *
 * The group is there for more than its own sake: it puts a double quote before the name, and the
 * apps that look for one there then find a name with a comma in it whole.
 */
export function iptvPlaylist(streams: readonly IptvStream[], origin: string): string {
  const lines = ["#EXTM3U"];
  for (const stream of streams) {
    if (!stream.enabled || stream.infohash === null) {
      continue;
    }
    const name = listedName(stream.name);
    lines.push(
      `#EXTINF:-1 group-title="${GROUP}",${name === "" ? stream.id : name}`,
      new URL(stream.hls.external, origin).href,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The first of the values a header has: each proxy on the way adds its own behind the ones before. */
function firstValue(header: string | string[] | undefined): string | undefined {
  const value = (Array.isArray(header) ? header[0] : header)?.split(",", 1)[0]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/**
 * Where the client reached this server, as it wrote the address: `http://192.168.1.20:8080`. The
 * `Host` header says which host and port it asked. Behind a reverse proxy, the proxy says what the
 * client asked the proxy: `X-Forwarded-Proto` whether it was HTTPS, and `X-Forwarded-Host` the
 * host, where the proxy puts another in `Host`. A client can send those two itself, and only gets
 * its own answer wrong by it: the playlist is made for each request and no cache keeps it.
 *
 * Undefined when the request names no host, or one that is more than a host and a port.
 */
export function requestOrigin(protocol: string, headers: IncomingHttpHeaders): string | undefined {
  const forwarded = firstValue(headers["x-forwarded-proto"])?.toLowerCase();
  const scheme = forwarded === "http" || forwarded === "https" ? forwarded : protocol;
  const host = firstValue(headers["x-forwarded-host"]) ?? firstValue(headers.host);
  if (host === undefined) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(`${scheme}://${host}`);
  } catch {
    return undefined;
  }
  const hostOnly =
    url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === "";
  return hostOnly && url.host !== "" ? url.origin : undefined;
}
