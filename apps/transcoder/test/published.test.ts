import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "@aceswarm/shared/logger";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FullMode } from "../src/ffmpeg-args.ts";
import { Generation, type Output } from "../src/generation.ts";
import { Published } from "../src/published.ts";

/** The run's ffmpeg wrote `count` segments of an output so far. */
async function wrote(of: Generation, output: Output, count: number): Promise<void> {
  await mkdir(join(of.directory, output), { recursive: true });
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:2"];
  for (let index = 0; index < count; index += 1) {
    lines.push("#EXTINF:2.000,", `seg_${String(index).padStart(6, "0")}.ts`);
  }
  await writeFile(join(of.directory, output, "index.m3u8"), `${lines.join("\n")}\n`);
}

describe("Published", () => {
  let root: string;
  /** The segments told of so far: the full output's, and the ones with the broadcast's own video. */
  let told: { full: string[]; original: string[] };
  /** The runs whose video players could get, in order. */
  let shown: number[];
  let published: Published;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "published-test-"));
    told = { full: [], original: [] };
    shown = [];
    const events = {
      fullSegment: (_run: number, segment: { uri: string }): void => {
        told.full.push(segment.uri);
      },
      originalSegment: (_run: number, segment: { uri: string }): void => {
        told.original.push(segment.uri);
      },
    };
    published = new Published(6, events, Date.now, createLogger("test", "silent"), (run) => {
      shown.push(run.number);
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A run of the stream; `original`: it also writes the broadcast's own video. */
  function run(number: number, mode: FullMode, original = false): Generation {
    const plan = { number, source: "http://e1/play", directory: join(root, `g${String(number)}`), mode, original };
    return new Generation({ ...plan, allFrames: false, startedAt: 0, inputTimeoutSeconds: 60 });
  }

  /** What the page's playlist of the full output lists. */
  const listed = (): string[] =>
    (published.playlists.full.render() ?? "").split("\n").filter((line) => line.endsWith(".ts"));

  it("tells of a run's output with the broadcast's own video apart from its full output", async () => {
    const hevc = run(1, "transcode", true);
    expect(await published.openGate(hevc)).toBe(true);
    await wrote(hevc, "original", 1);
    await published.publish(hevc, () => true);
    // That output alone gives the page's players nothing: the run's video doesn't count yet.
    expect(told).toEqual({ full: [], original: ["../g1/original/seg_000000.ts"] });
    expect(shown).toEqual([]);

    await wrote(hevc, "full", 2);
    await wrote(hevc, "preview", 2);
    await wrote(hevc, "original", 2);
    await published.publish(hevc, () => true);
    expect(told).toEqual({
      full: ["../g1/full/seg_000000.ts", "../g1/full/seg_000001.ts"],
      original: ["../g1/original/seg_000000.ts", "../g1/original/seg_000001.ts"],
    });
    expect(shown).toEqual([1]);
    // The page's playlists have the outputs made for it, as without that output.
    expect(listed()).toEqual(told.full);
    expect(published.playlists.preview.render()).toContain("../g1/preview/seg_000001.ts");
    expect(published.playlists.preview.render()).not.toContain("original");
  });

  it("takes the full output of a run that copies the video for the broadcast's own", async () => {
    const h264 = run(1, "copy");
    expect(await published.openGate(h264)).toBe(true);
    await wrote(h264, "full", 2);
    // Whatever is in a folder of that name: such a run writes nothing there.
    await wrote(h264, "original", 5);
    await published.publish(h264, () => true);
    expect(told.full).toEqual(["../g1/full/seg_000000.ts", "../g1/full/seg_000001.ts"]);
    expect(told.original).toEqual(told.full);
  });

  it("goes from one to the other as the stream's runs do: a broadcast that changes its codec", async () => {
    const hevc = run(1, "transcode", true);
    await published.openGate(hevc);
    await wrote(hevc, "full", 1);
    await wrote(hevc, "original", 1);
    await published.publish(hevc, () => true);
    const h264 = run(2, "copy");
    await published.openGate(h264);
    await wrote(h264, "full", 1);
    await published.publish(h264, () => true);
    // A run that re-encodes without that output (ORIGINAL_VIDEO off, or it wrote nothing before).
    const plain = run(3, "transcode");
    await published.openGate(plain);
    await wrote(plain, "full", 1);
    await published.publish(plain, () => true);
    expect(told).toEqual({
      full: ["../g1/full/seg_000000.ts", "../g2/full/seg_000000.ts", "../g3/full/seg_000000.ts"],
      original: ["../g1/original/seg_000000.ts", "../g2/full/seg_000000.ts", "../g3/full/seg_000000.ts"],
    });
  });

  it("lists nothing for the page of a run whose full output browsers can't play, and counts its video all the same", async () => {
    const copied = run(1, "copy");
    const unplayable = new Set([copied]);
    published = new Published(
      6,
      {
        fullSegment: (_run, segment) => {
          told.full.push(segment.uri);
        },
        originalSegment: (_run, segment) => {
          told.original.push(segment.uri);
        },
      },
      Date.now,
      createLogger("test", "silent"),
      (shownRun) => {
        shown.push(shownRun.number);
      },
      (of) => !unplayable.has(of),
    );
    await published.openGate(copied);
    await wrote(copied, "full", 2);
    await wrote(copied, "preview", 2);
    await published.publish(copied, () => true);
    expect(told).toEqual({ full: [], original: ["../g1/full/seg_000000.ts", "../g1/full/seg_000001.ts"] });
    expect(listed()).toEqual([]);
    expect(copied.published).toBe(true);
    expect(shown).toEqual([1]);
    // The previews are made for the page and play as they always do.
    expect(published.playlists.preview.render()).toContain("../g1/preview/seg_000001.ts");

    // The run that re-encodes it once the stream runs in full is listed as any other.
    const reencoded = run(2, "transcode", true);
    await published.openGate(reencoded);
    await wrote(reencoded, "full", 1);
    await wrote(reencoded, "original", 1);
    await published.publish(reencoded, () => true);
    expect(listed()).toEqual(["../g2/full/seg_000000.ts"]);
    expect(told.original.at(-1)).toBe("../g2/original/seg_000000.ts");

    // Copied again once it no longer does: a player that opens it now must not start on what the
    // re-encoding left, so the page's playlist lists nothing at all.
    const again = run(3, "copy");
    unplayable.add(again);
    await published.openGate(again);
    await wrote(again, "full", 1);
    await published.publish(again, () => true);
    expect(listed()).toEqual([]);
    expect(again.published).toBe(true);
    expect(shown).toEqual([1, 2, 3]);
  });

  it("holds back what each output wrote before the run's live edge was seen to move", async () => {
    const hevc = run(1, "transcode", true);
    let moves = false;
    hevc.watch = { edge: { publishable: () => moves, view: () => ({}) }, stop: () => undefined } as never;
    await wrote(hevc, "full", 2);
    await wrote(hevc, "original", 3);
    expect(await published.openGate(hevc)).toBe(false);
    await published.publish(hevc, () => true);
    expect(told).toEqual({ full: [], original: [] });

    moves = true;
    expect(await published.openGate(hevc)).toBe(true);
    expect(hevc.publishFrom).toEqual({ full: 1, preview: -1, original: 2 });
    await published.publish(hevc, () => true);
    expect(told).toEqual({ full: [], original: [] });
    await wrote(hevc, "full", 3);
    await wrote(hevc, "original", 5);
    await published.publish(hevc, () => true);
    expect(told).toEqual({
      full: ["../g1/full/seg_000002.ts"],
      original: ["../g1/original/seg_000003.ts", "../g1/original/seg_000004.ts"],
    });
  });

  it("adds nothing for a run that is no longer the one to publish", async () => {
    const hevc = run(1, "transcode", true);
    await published.openGate(hevc);
    await wrote(hevc, "full", 1);
    await wrote(hevc, "original", 1);
    await published.publish(hevc, () => false);
    expect(told).toEqual({ full: [], original: [] });
    expect(shown).toEqual([]);
  });
});
