import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { natively, play, RETRY_MS } from "../src/playback.ts";

/** What `play` and `natively` use of a video element: its source, `muted`, `play`, and its error events. */
class FakeVideo extends EventTarget {
  src = "";
  muted = false;
  loads: string[] = [];
  /** How `play` fails: as when the playlist doesn't load, or the browser won't play sound yet. */
  refuse: string | undefined;
  play(): Promise<void> {
    this.loads.push(this.src);
    const refuse = this.refuse;
    return refuse === undefined ? Promise.resolve() : Promise.reject(new DOMException("refused", refuse));
  }
}

const URL = "/hls/s1/full/index.m3u8";

describe("play", () => {
  it("mutes the video where the browser won't play its sound yet, and plays it so", async () => {
    const video = new FakeVideo();
    video.refuse = "NotAllowedError";
    play(video as unknown as HTMLVideoElement);
    await vi.waitFor(() => {
      expect(video.loads).toHaveLength(2);
    });
    expect(video.muted).toBe(true);
  });

  it("keeps the sound where the playlist didn't load: it plays with its sound once it does", async () => {
    const video = new FakeVideo();
    video.refuse = "NotSupportedError";
    play(video as unknown as HTMLVideoElement);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(video.muted).toBe(false);
    expect(video.loads).toHaveLength(1);
  });
});

describe("natively", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads the playlist again a while after each error, as one that isn't there yet comes later", () => {
    const video = new FakeVideo();
    natively(video as unknown as HTMLVideoElement, URL);
    expect(video.src).toBe(URL);
    video.src = "";
    video.dispatchEvent(new Event("error"));
    vi.advanceTimersByTime(RETRY_MS - 1);
    expect(video.loads).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(video.src).toBe(URL);
    expect(video.loads).toEqual([URL]);

    // And again, as long as it fails.
    video.dispatchEvent(new Event("error"));
    vi.advanceTimersByTime(RETRY_MS);
    expect(video.loads).toEqual([URL, URL]);
  });

  it("tries no more once stopped, also where an error came just before", () => {
    const video = new FakeVideo();
    const stop = natively(video as unknown as HTMLVideoElement, URL);
    video.dispatchEvent(new Event("error"));
    stop();
    video.src = "";
    video.dispatchEvent(new Event("error"));
    vi.advanceTimersByTime(10 * RETRY_MS);
    expect(video.loads).toEqual([]);
    expect(video.src).toBe("");
  });
});
