import { describe, expect, it } from "vitest";
import { buildFfmpegArgs, decodesKeyFramesOnly, fullFilesKept, type FfmpegPlan } from "../src/ffmpeg-args.ts";

const PLAN: FfmpegPlan = {
  directory: "/hls/s1/3",
  fullMode: "copy",
  previewMode: "video",
  previewHeight: 270,
  previewFps: 15,
  previewBitrateKbps: 400,
  audioBitrateKbps: 128,
  segmentSeconds: 2,
  playlistSize: 6,
  thumbnailIntervalSeconds: 10,
  inputTimeoutSeconds: 60,
};

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

/** The `-hls_list_size` and `-hls_delete_threshold` of the HLS output that writes `directory`. */
function hlsOptions(args: string[], directory: string): [string | undefined, string | undefined] {
  const output = args.slice(0, args.indexOf(`${directory}/index.m3u8`) + 1);
  const options = output.slice(output.lastIndexOf("-f"));
  return [valueAfter(options, "-hls_list_size"), valueAfter(options, "-hls_delete_threshold")];
}

/** The options of the preview output: from its `-map` up to the thumbnail's, empty without a preview. */
function previewOutput(args: string[]): string[] {
  const maps = args.map((arg, index) => (arg === "-map" ? index : -1)).filter((index) => index >= 0);
  // The full output has two maps (video, audio), the preview one and the thumbnail one.
  return maps.length === 4 ? args.slice(maps[2], maps[3]) : [];
}

/** What each `-map` takes from the input, in order. */
function mapped(args: string[]): string[] {
  return args.filter((_, index) => args[index - 1] === "-map");
}

/** The format of each output, in order. */
function formats(args: string[]): string[] {
  return args.filter((_, index) => args[index - 1] === "-f");
}

describe("buildFfmpegArgs", () => {
  it("reads the source once, from its standard input, and writes full, preview and thumbnail outputs", () => {
    const args = buildFfmpegArgs(PLAN);
    expect(args.filter((arg) => arg === "-i")).toHaveLength(1);
    expect(valueAfter(args, "-i")).toBe("pipe:0");
    expect(args).toContain("/hls/s1/3/full/index.m3u8");
    expect(args).toContain("/hls/s1/3/preview/index.m3u8");
    expect(args.at(-1)).toBe("/hls/s1/3/thumbnail.jpg");
    // Live previews decode every frame, whether the full stream is copied or re-encoded.
    expect(args).not.toContain("-skip_frame");
    expect(buildFfmpegArgs({ ...PLAN, fullMode: "transcode" })).not.toContain("-skip_frame");
  });

  it("makes no preview in thumbnails mode, and decodes key frames only while the full stream is copied", () => {
    const args = buildFfmpegArgs({ ...PLAN, previewMode: "thumbnails" });
    expect(args.join(" ")).not.toContain("/preview/");
    expect(args).toContain("/hls/s1/3/full/index.m3u8");
    expect(args.at(-1)).toBe("/hls/s1/3/thumbnail.jpg");
    expect(formats(args)).toEqual(["hls", "image2"]);
    expect(formats(buildFfmpegArgs(PLAN))).toEqual(["hls", "hls", "image2"]);
    // The full stream is copied, so no H.264 encode is left, and only the thumbnail decodes.
    expect(args).not.toContain("libx264");
    expect(valueAfter(args, "-skip_frame")).toBe("nokey");
    expect(args.indexOf("-skip_frame")).toBeLessThan(args.indexOf("-i"));
  });

  it("decodes every frame in thumbnails mode for a full stream that is re-encoded", () => {
    const args = buildFfmpegArgs({ ...PLAN, fullMode: "transcode", previewMode: "thumbnails" });
    expect(formats(args)).toEqual(["hls", "image2"]);
    expect(args.filter((arg) => arg === "libx264")).toHaveLength(1);
    expect(args).not.toContain("-skip_frame");
  });

  it("keeps 40 seconds of a run's newest full segment files, and the preview's newest ten", () => {
    // ffmpeg keeps no more files beyond its playlist than the playlist lasts, so the full output
    // lists sixteen of two seconds in its own playlist to keep twenty; the playlists served list six.
    const args = buildFfmpegArgs(PLAN);
    expect(hlsOptions(args, "/hls/s1/3/full")).toEqual(["16", "4"]);
    expect(hlsOptions(args, "/hls/s1/3/preview")).toEqual(["6", "4"]);
    expect(fullFilesKept(6, 2)).toBe(20);
    // Segments of one second: forty of them.
    expect(hlsOptions(buildFfmpegArgs({ ...PLAN, segmentSeconds: 1 }), "/hls/s1/3/full")).toEqual(["36", "4"]);
    expect(fullFilesKept(6, 1)).toBe(40);
    // A longer playlist than that keeps four more than it lists, as the preview's does.
    expect(hlsOptions(buildFfmpegArgs({ ...PLAN, playlistSize: 18 }), "/hls/s1/3/full")).toEqual(["18", "4"]);
    expect(fullFilesKept(18, 2)).toBe(22);
    expect(fullFilesKept(6, 6)).toBe(10);
  });

  it("puts the broadcast's audio tracks as they are behind the AAC stereo track, when asked to", () => {
    const args = buildFfmpegArgs({ ...PLAN, originalAudio: true });
    const full = args.slice(0, args.indexOf("/hls/s1/3/full/index.m3u8"));
    // The first track twice: as AAC for browsers, which play the first one they find, and as it is
    // with the others. Only tracks ffmpeg found the settings of: one it didn't would end the run.
    expect(mapped(full)).toEqual(["0:v:0", "0:a:0?", "0:a:u:?"]);
    // Every audio track is copied but the first: ffmpeg goes by the last option that matches a track.
    // A track that sends nothing holds the others back for 2 seconds of the stream, not ffmpeg's 10.
    expect(full.join(" ")).toContain(
      "-c:v copy -c:a copy -c:a:0 aac -b:a:0 128k -ac:a:0 2 -max_interleave_delta 2000000 -f hls",
    );
    // For 4 where the video is re-encoded: x264 gives its frames that much later than the copies come.
    const encoded = buildFfmpegArgs({ ...PLAN, fullMode: "transcode", originalAudio: true });
    expect(encoded.slice(0, encoded.indexOf("/hls/s1/3/full/index.m3u8")).join(" ")).toContain(
      "-c:a copy -c:a:0 aac -b:a:0 128k -ac:a:0 2 -max_interleave_delta 4000000 -f hls",
    );
    // The previews and the thumbnail get no sound, as before.
    expect(mapped(args.slice(full.length))).toEqual(["0:v:0", "0:v:0"]);

    // Without it, the one AAC track there always was.
    const plain = buildFfmpegArgs({ ...PLAN, originalAudio: false });
    expect(plain).toEqual(buildFfmpegArgs(PLAN));
    expect(mapped(plain)).toEqual(["0:v:0", "0:a:0?", "0:v:0", "0:v:0"]);
    expect(plain.join(" ")).toContain("-c:v copy -c:a aac -b:a 128k -ac 2 -f hls");
    expect(plain).not.toContain("-max_interleave_delta");
  });

  it("writes the broadcast's own video and audio tracks to an output of their own, when asked to", () => {
    const args = buildFfmpegArgs({ ...PLAN, fullMode: "transcode", original: true });
    // Behind the full output, which is re-encoded as without it, and before the preview.
    const directories = args.filter((arg) => arg.endsWith("/index.m3u8"));
    expect(directories).toEqual([
      "/hls/s1/3/full/index.m3u8",
      "/hls/s1/3/original/index.m3u8",
      "/hls/s1/3/preview/index.m3u8",
    ]);
    const from = args.indexOf("/hls/s1/3/full/index.m3u8") + 1;
    const to = args.indexOf("/hls/s1/3/original/index.m3u8") + 1;
    const original = args.slice(from, to);
    expect(original.slice(0, 6)).toEqual(["-map", "0:v:0", "-map", "0:a:u:?", "-c", "copy"]);
    // It copies the audio tracks too, so it waits no longer for one that sends nothing: 2 seconds,
    // as all of it is copied, beside a full output that waits for 4.
    expect(original.slice(6, 9)).toEqual(["-max_interleave_delta", "2000000", "-f"]);
    const both = buildFfmpegArgs({ ...PLAN, fullMode: "transcode", original: true, originalAudio: true });
    expect(both.filter((_arg, index) => both[index - 1] === "-max_interleave_delta")).toEqual(["4000000", "2000000"]);
    expect(valueAfter(original, "-hls_segment_filename")).toBe("/hls/s1/3/original/seg_%06d.ts");
    // Its players are the full output's: it keeps as many files.
    expect(hlsOptions(args, "/hls/s1/3/original")).toEqual(hlsOptions(args, "/hls/s1/3/full"));
    expect(hlsOptions(args, "/hls/s1/3/original")).toEqual(["16", "4"]);
    // The other outputs are what they are without it.
    expect([...args.slice(0, from), ...args.slice(to)]).toEqual(buildFfmpegArgs({ ...PLAN, fullMode: "transcode" }));
    expect(buildFfmpegArgs({ ...PLAN, original: false }).join(" ")).not.toContain("/original/");
  });

  it("leaves the input timeout to the source's reader: ffmpeg's own does not apply to a pipe", () => {
    expect(buildFfmpegArgs(PLAN)).not.toContain("-rw_timeout");
  });

  it("looks at one second of a stream it takes over in the middle, and five of one it opens", () => {
    expect(valueAfter(buildFfmpegArgs(PLAN), "-analyzeduration")).toBe("5000000");
    expect(valueAfter(buildFfmpegArgs({ ...PLAN, midStream: true }), "-analyzeduration")).toBe("1000000");
  });

  it("copies H.264 and transcodes everything else", () => {
    expect(valueAfter(buildFfmpegArgs(PLAN), "-c:v")).toBe("copy");
    const transcode = buildFfmpegArgs({ ...PLAN, fullMode: "transcode" });
    expect(valueAfter(transcode, "-c:v")).toBe("libx264");
    // At the broadcast's own size: nothing filters the full output's video.
    const full = transcode.slice(transcode.indexOf("-i"), transcode.indexOf(`${PLAN.directory}/full/index.m3u8`));
    expect(full).not.toContain("-vf");
  });

  it("decodes only key frames in keyframes mode", () => {
    const args = buildFfmpegArgs({ ...PLAN, previewMode: "keyframes" });
    expect(valueAfter(args, "-skip_frame")).toBe("nokey");
    expect(args.indexOf("-skip_frame")).toBeLessThan(args.indexOf("-i"));
    expect(valueAfter(previewOutput(args), "-vf")).toBe("scale=-2:270");
    // Key frames are sparse already: no frame rate to enforce.
    expect(previewOutput(args)).not.toContain("-r");
    expect(previewOutput(args)).not.toContain("-fps_mode");
  });

  it("thins the preview out in the filter and sets its frame rate on the output", () => {
    const preview = previewOutput(buildFfmpegArgs(PLAN));
    // One frame for each 1/15 s slot of the stream's time, scaled after thinning.
    expect(valueAfter(preview, "-vf")).toBe(
      "select='isnan(prev_selected_t)+gt(floor(t*15),floor(prev_selected_t*15))',scale=-2:270",
    );
    expect(valueAfter(preview, "-r")).toBe("15");
    expect(valueAfter(preview, "-fps_mode")).toBe("cfr");
    // The frame rate stays on the output, after -vf and before the encoder's options.
    expect(preview.indexOf("-r")).toBeGreaterThan(preview.indexOf("-vf"));
    expect(preview.indexOf("-r")).toBeLessThan(preview.indexOf("-c:v"));

    const ten = previewOutput(buildFfmpegArgs({ ...PLAN, previewFps: 10 }));
    expect(valueAfter(ten, "-vf")).toContain("floor(t*10),floor(prev_selected_t*10)");
    expect(valueAfter(ten, "-r")).toBe("10");
  });

  it("never lets a filter graph repeat frames of the video, apart from the thumbnail's", () => {
    // ffmpeg 9's scheduler can deadlock when a graph with a repeating fps filter shares the decoder
    // with another graph while the full stream is copied or re-encoded first: see "ffmpeg and gaps in
    // the video's timestamps" in docs/architecture/transcoder.md. The preview leaves the repeating to the output's
    // frame rate, which acts after the graph.
    for (const fullMode of ["copy", "transcode"] as const) {
      for (const previewMode of ["video", "keyframes", "thumbnails"] as const) {
        for (const allFrames of [false, true]) {
          const args = buildFfmpegArgs({ ...PLAN, fullMode, previewMode, allFrames });
          const filters = args.filter((_, index) => args[index - 1] === "-vf");
          const repeating = filters.filter((filter) => /(^|,)fps=/.test(filter));
          expect(repeating, `${fullMode} ${previewMode} ${String(allFrames)}`).toEqual([
            "fps=1/10:round=up:start_time=0,scale=-2:180",
          ]);
        }
      }
    }
  });

  it("decodes every frame in keyframes mode once the broadcast has no key frames to decode alone", () => {
    const args = buildFfmpegArgs({ ...PLAN, previewMode: "keyframes", allFrames: true });
    expect(args).not.toContain("-skip_frame");
    // Every frame is decoded, so the preview thins them out as in video mode.
    expect(valueAfter(previewOutput(args), "-vf")).toContain("select=");
    expect(valueAfter(previewOutput(args), "-r")).toBe("15");
    expect(args).toEqual(buildFfmpegArgs({ ...PLAN, previewMode: "video" }));
    expect(decodesKeyFramesOnly({ ...PLAN, previewMode: "keyframes" })).toBe(true);
    expect(decodesKeyFramesOnly({ ...PLAN, previewMode: "keyframes", allFrames: true })).toBe(false);
    expect(decodesKeyFramesOnly(PLAN)).toBe(false);
  });

  it("decodes every frame in keyframes mode for a full stream that is re-encoded, which key frames alone make a slideshow of", () => {
    const args = buildFfmpegArgs({ ...PLAN, fullMode: "transcode", previewMode: "keyframes" });
    expect(args).not.toContain("-skip_frame");
    expect(args).toContain("libx264");
    // Every frame is decoded, so the preview thins them out as in video mode.
    expect(args).toEqual(buildFfmpegArgs({ ...PLAN, fullMode: "transcode", previewMode: "video" }));
    expect(decodesKeyFramesOnly({ ...PLAN, fullMode: "transcode", previewMode: "keyframes" })).toBe(false);
    expect(decodesKeyFramesOnly({ ...PLAN, fullMode: "transcode", previewMode: "thumbnails" })).toBe(false);
    expect(decodesKeyFramesOnly({ ...PLAN, fullMode: "copy", previewMode: "thumbnails" })).toBe(true);
  });

  it("writes the first thumbnail with the first frame and one every interval, from one encoder thread", () => {
    for (const previewMode of ["video", "keyframes", "thumbnails"] as const) {
      const args = buildFfmpegArgs({ ...PLAN, previewMode });
      const thumbnail = args.slice(args.lastIndexOf("-map"));
      // `round=up` takes a frame as soon as its slot begins, and `start_time=0` keeps a first frame
      // that starts a little after the audio in the first slot, so neither waits for half an interval.
      expect(valueAfter(thumbnail, "-vf"), previewMode).toBe("fps=1/10:round=up:start_time=0,scale=-2:180");
      expect(thumbnail.at(-1), previewMode).toBe("/hls/s1/3/thumbnail.jpg");
      // Only the thumbnail's encoder: the mjpeg encoder holds each picture until the next without it.
      expect(thumbnail.indexOf("-threads"), previewMode).toBeGreaterThan(-1);
      expect(valueAfter(thumbnail, "-threads"), previewMode).toBe("1");
      expect(
        args.filter((arg) => arg === "-threads"),
        previewMode,
      ).toHaveLength(1);
    }
    const slow = buildFfmpegArgs({ ...PLAN, thumbnailIntervalSeconds: 30 });
    expect(slow).toContain("fps=1/30:round=up:start_time=0,scale=-2:180");
  });

  it("caps the preview bitrate", () => {
    const args = buildFfmpegArgs(PLAN);
    expect(valueAfter(args, "-maxrate")).toBe("480k");
    expect(valueAfter(args, "-bufsize")).toBe("800k");
  });
});
