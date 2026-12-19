import Hls from "hls.js/light";
import { OUTAGE_TOLERANT_LOADING } from "./hls-config.ts";

/** How long a player waits before it loads a playlist again after a fatal error. */
export const RETRY_MS = 2000;

/**
 * Starts `video`, muted if the browser won't play its sound before the person did anything on
 * the page (it rejects with `NotAllowedError` then). A playlist that fails to load rejects with
 * another error: the video stays as it was, and plays with its sound once it loads again.
 */
export function play(video: HTMLVideoElement): void {
  video.play().catch((error: unknown) => {
    if (!(error instanceof DOMException) || error.name !== "NotAllowedError") {
      return;
    }
    video.muted = true;
    void video.play().catch(() => undefined);
  });
}

/**
 * Plays the playlist at `url` in `video`: with hls.js where the browser has MSE, and with the
 * browser's own HLS elsewhere (Safari without MSE). Either loads it again `RETRY_MS` after each
 * fatal error: a stream's playlist may not be there yet, as a broadcast in another codec than
 * H.264 has none until its re-encoding starts, which only opening it does. Returns a function
 * that stops it.
 */
export function playPlaylist(video: HTMLVideoElement, url: string): () => void {
  return Hls.isSupported() ? withHlsJs(video, url) : natively(video, url);
}

function withHlsJs(video: HTMLVideoElement, url: string): () => void {
  let stopped = false;
  const hls = new Hls({ ...OUTAGE_TOLERANT_LOADING, liveSyncDurationCount: 3, backBufferLength: 30 });
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal) {
      return;
    }
    // Live streams recover by reloading; the controller keeps the playlist continuous.
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      hls.recoverMediaError();
    } else {
      setTimeout(() => {
        if (!stopped) {
          hls.loadSource(url);
        }
      }, RETRY_MS);
    }
  });
  hls.loadSource(url);
  hls.attachMedia(video);
  return () => {
    stopped = true;
    hls.destroy();
  };
}

/** The browser's own HLS gives up on a playlist it can't load: it is given it again. */
export function natively(video: HTMLVideoElement, url: string): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  const onError = (): void => {
    clearTimeout(retry);
    retry = setTimeout(() => {
      video.src = url;
      play(video);
    }, RETRY_MS);
  };
  video.addEventListener("error", onError);
  video.src = url;
  return () => {
    clearTimeout(retry);
    video.removeEventListener("error", onError);
  };
}
