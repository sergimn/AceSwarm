import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

describe("preview mode", () => {
  it("is live video by default, key frames only or thumbnails only when the admin asks for it", () => {
    expect(loadConfig({}).PREVIEW_MODE).toBe("video");
    for (const mode of ["video", "keyframes", "thumbnails"]) {
      expect(loadConfig({ PREVIEW_MODE: mode }).PREVIEW_MODE).toBe(mode);
    }
    expect(() => loadConfig({ PREVIEW_MODE: "none" })).toThrow(/PREVIEW_MODE/);
  });
});

describe("stuck ffmpeg runs", () => {
  it("restarts a run whose full output stalled for 30 s, or whose memory grew by over 512 MB, by default", () => {
    expect(loadConfig({}).FULL_OUTPUT_STALL_SECONDS).toBe(30);
    expect(loadConfig({}).FFMPEG_MAX_MEMORY_GROWTH_MB).toBe(512);
  });

  it("takes other values, a memory growth limit of 0 (none), and refuses a stall time under 10 s", () => {
    const config = loadConfig({ FULL_OUTPUT_STALL_SECONDS: "60", FFMPEG_MAX_MEMORY_GROWTH_MB: "0" });
    expect(config.FULL_OUTPUT_STALL_SECONDS).toBe(60);
    expect(config.FFMPEG_MAX_MEMORY_GROWTH_MB).toBe(0);
    expect(() => loadConfig({ FULL_OUTPUT_STALL_SECONDS: "5" })).toThrow(/FULL_OUTPUT_STALL_SECONDS/);
    expect(() => loadConfig({ FFMPEG_MAX_MEMORY_GROWTH_MB: "-1" })).toThrow(/FFMPEG_MAX_MEMORY_GROWTH_MB/);
  });
});

describe("the broadcast's own audio tracks and video", () => {
  it("keeps both unless the admin turned one off", () => {
    expect(loadConfig({})).toMatchObject({ ORIGINAL_AUDIO_TRACKS: true, ORIGINAL_VIDEO: true });
    // compose.yaml passes "true" while the lines in .env stay commented out.
    expect(loadConfig({ ORIGINAL_AUDIO_TRACKS: "true", ORIGINAL_VIDEO: "true" })).toMatchObject({
      ORIGINAL_AUDIO_TRACKS: true,
      ORIGINAL_VIDEO: true,
    });
    expect(loadConfig({ ORIGINAL_AUDIO_TRACKS: "false" })).toMatchObject({
      ORIGINAL_AUDIO_TRACKS: false,
      ORIGINAL_VIDEO: true,
    });
    expect(loadConfig({ ORIGINAL_VIDEO: "false" })).toMatchObject({
      ORIGINAL_AUDIO_TRACKS: true,
      ORIGINAL_VIDEO: false,
    });
    expect(loadConfig({ ORIGINAL_AUDIO_TRACKS: "0", ORIGINAL_VIDEO: "no" })).toMatchObject({
      ORIGINAL_AUDIO_TRACKS: false,
      ORIGINAL_VIDEO: false,
    });
  });
});
