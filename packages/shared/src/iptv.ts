/**
 * The playlist of every enabled stream for IPTV apps: the controller serves it, and the page gives
 * out its address and its file (see "IPTV playlist" in `docs/architecture/external-players.md`).
 */

/** Where the controller serves it. Short: it may have to be typed with a TV's remote. */
export const IPTV_PLAYLIST_PATH = "/iptv.m3u8";

/** The name a browser saves it under. */
export const IPTV_PLAYLIST_FILE = "aceswarm.m3u8";
