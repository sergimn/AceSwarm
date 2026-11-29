/**
 * The playlist of every enabled stream for IPTV apps (see "IPTV playlist" in `docs/architecture.md`):
 * what the page says of it.
 */
import { IPTV_PLAYLIST_PATH } from "@aceswarm/shared/iptv";

/** The playlist's whole address, at the address the page itself was opened at: an app needs all of it. */
export function iptvAddress(page: string): string {
  return new URL(IPTV_PLAYLIST_PATH, page).href;
}

/**
 * The host of the page's address when it only means this server on the server itself ("localhost",
 * or a loopback address): an app on another device, a TV say, reaches nothing there. Undefined for
 * an address that other devices can use.
 */
export function ownDeviceOnly(page: string): string | undefined {
  const { hostname } = new URL(page);
  const loopback =
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "[::1]" ||
    /^127(?:\.\d+){3}$/.test(hostname);
  return loopback ? hostname : undefined;
}
