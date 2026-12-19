import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RETRY_MS, natively } from "../src/playback.ts";

/** What `natively` uses of a video element: its source, `play`, and its error events. */
class FakeVideo extends EventTarget {
  src = "";
  loads: string[] = [];
  play(): Promise<void> {
    this.loads.push(this.src);
    return Promise.resolve();
  }
}

const URL = "/hls/s1/full/index.m3u8";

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
