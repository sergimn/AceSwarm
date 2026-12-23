import type { PipelineStatus } from "@aceswarm/shared/api-types";
import { Registry } from "@prometheus-io/client";
import { expect, test } from "vitest";
import { ControllerMetrics } from "../src/metrics.ts";
import { StartClock } from "../src/start-clock.ts";

/** A pipeline whose ffmpeg started at `startedAt`, with its last frame at `frameAt` (ms). */
function pipeline(startedAt: number, frameAt: number | null): PipelineStatus {
  return {
    id: "s1",
    state: "running",
    source: "http://172.31.250.10:6878/play",
    startedAt: new Date(startedAt).toISOString(),
    lastFrameAt: frameAt === null ? null : new Date(frameAt).toISOString(),
    frames: 0,
    fps: null,
    videoCodec: null,
    mode: "copy",
    layout: null,
    layoutChangedAt: null,
    exitCode: null,
    error: null,
    pendingSource: null,
    liveEdge: null,
    restartedAt: null,
    original: false,
    inFull: true,
  };
}

/** A clock and the starts it timed: how many and their seconds in all, by where the video came from. */
function clock() {
  const metrics = new ControllerMetrics(new Registry(), () => ({ streams: [] }));
  const timed = async (): Promise<Record<string, [number, number]>> => {
    const { values } = await metrics.streamStarts.get();
    const of = (suffix: string, from: string): number =>
      values.find(({ metricName, labels }) => metricName?.endsWith(suffix) === true && labels.from === from)?.value ??
      0;
    return Object.fromEntries(
      ["own", "standby"]
        .filter((from) => of("_count", from) > 0)
        .map((from) => [from, [of("_count", from), of("_sum", from)]]),
    );
  };
  return { instance: new StartClock(metrics), timed };
}

test("times a start from the supervisor's first check to the first frame, once", async () => {
  const { instance, timed } = clock();
  instance.saw(undefined, 10_000);
  instance.saw(pipeline(12_000, null), 10_000);
  expect(await timed()).toEqual({});
  instance.saw(pipeline(12_000, 55_000), 10_000);
  expect(await timed()).toEqual({ own: [1, 45] });
  instance.saw(pipeline(60_000, 70_000), 10_000);
  expect(await timed()).toEqual({ own: [1, 45] });
});

test("says when the first video came from a standby the stream moved to", async () => {
  const { instance, timed } = clock();
  instance.movedToStandby();
  instance.saw(pipeline(12_000, 20_000), 10_000);
  expect(await timed()).toEqual({ standby: [1, 10] });
});

test("times nothing for a playback that a previous run left, whose ffmpeg began before", async () => {
  const { instance, timed } = clock();
  instance.saw(pipeline(5000, 11_000), 10_000);
  // Nor later: its first video was the taken over one.
  instance.saw(pipeline(30_000, 40_000), 10_000);
  expect(await timed()).toEqual({});
});

test("counts a wait for the broadcast: a stream added while it was off starts with its first video", async () => {
  const { instance, timed } = clock();
  instance.saw(pipeline(12_000, null), 10_000);
  // Its pipeline started again on the way, as the stream waited for its source.
  instance.saw(pipeline(300_000, null), 10_000);
  instance.saw(pipeline(900_000, 1_210_000), 10_000);
  expect(await timed()).toEqual({ own: [1, 1200] });
});
