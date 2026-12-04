import type { Logger } from "@aceswarm/shared/logger";
import { Registry } from "@prometheus-io/client";
import { describe, expect, test, vi } from "vitest";
import type { StandbyTrail } from "../src/standby-readers.ts";
import { measureTakeover, StandbyTakeovers } from "../src/standby-takeover.ts";

/** A standby reader that last got bytes at `lastBytesAt`, and the PCRs given by PID. */
function trailOf(lastBytesAt: number | undefined, pcrs: Record<number, number> = {}): StandbyTrail {
  return { lastBytesAt, lastPcr: (pid) => pcrs[pid] };
}

/** Takeovers that log to `info`. */
function logged(): { takeovers: StandbyTakeovers; info: ReturnType<typeof vi.fn> } {
  const info = vi.fn();
  return { takeovers: new StandbyTakeovers({ info } as unknown as Logger), info };
}

/** Takeovers that export their metrics, and one scrape of what they say of the stream `s1`. */
function exported(): { takeovers: StandbyTakeovers; scrape: () => Promise<Record<string, number>> } {
  const registry = new Registry();
  const takeovers = new StandbyTakeovers({ info: () => undefined } as unknown as Logger, [registry]);
  const scrape = async (): Promise<Record<string, number>> => {
    const text = await registry.metrics();
    const series = text.matchAll(/^aceswarm_pipeline_standby_takeover_(\w+)\{stream="s1"\} (\S+)$/gm);
    return Object.fromEntries(series.map(([, name = "", value]) => [name, Number(value)]));
  };
  return { takeovers, scrape };
}

describe("what a takeover of a standby's session cost", () => {
  test("the time no reader got data, and how much of the broadcast reached no reader", () => {
    const start = { at: 10_500, refusals: 2, pcr: { pid: 256, ms: 73_000 } };
    expect(measureTakeover(trailOf(4000, { 256: 70_000 }), start)).toEqual({
      gapMs: 6500,
      streamJumpMs: 3000,
      refusals: 2,
    });
  });

  test("a pipeline that begins before where the standby's reader ended got that much again", () => {
    const start = { at: 4001, refusals: 0, pcr: { pid: 256, ms: 68_200 } };
    expect(measureTakeover(trailOf(4003, { 256: 70_000 }), start)).toEqual({
      // The standby's reader still read when the pipeline's first bytes came.
      gapMs: 0,
      streamJumpMs: -1800,
      refusals: 0,
    });
  });

  test("says nothing of what it can't tell", () => {
    // A standby reader that never got bytes, and a pipeline that saw no clock.
    expect(measureTakeover(trailOf(undefined), { at: 5000, refusals: 0 })).toEqual({
      gapMs: null,
      streamJumpMs: null,
      refusals: 0,
    });
    // The two saw the clock on different PIDs: other programs, other clocks.
    const start = { at: 5000, refusals: 0, pcr: { pid: 300, ms: 1000 } };
    expect(measureTakeover(trailOf(4000, { 256: 70_000 }), start).streamJumpMs).toBeNull();
  });
});

describe("takeovers of a stream's standby sessions", () => {
  test("logs what the takeover cost once the pipeline's stream comes, once", () => {
    const { takeovers, info } = logged();
    takeovers.opening("s1", "http://e2/play", trailOf(4000, { 256: 70_000 }));
    const start = { at: 5200, refusals: 1, pcr: { pid: 256, ms: 71_500 } };
    const cost = { gapMs: 1200, streamJumpMs: 1500, refusals: 1 };
    expect(takeovers.started("s1", "http://e2/play", start)).toEqual(cost);
    expect(info.mock.calls).toEqual([[{ stream: "s1", ...cost }, "took over a standby's session"]]);
    // The same source opened again later (a new ffmpeg run) is no takeover.
    expect(takeovers.started("s1", "http://e2/play", { at: 9000, refusals: 0 })).toBeUndefined();
    expect(info).toHaveBeenCalledTimes(1);
  });

  test("a source that had no standby reader is no takeover, nor is another stream's or another source", () => {
    const { takeovers, info } = logged();
    takeovers.opening("s1", "http://e2/play", undefined);
    expect(takeovers.started("s1", "http://e2/play", { at: 5000, refusals: 0 })).toBeUndefined();
    takeovers.opening("s1", "http://e2/play", trailOf(4000));
    expect(takeovers.started("s2", "http://e2/play", { at: 5000, refusals: 0 })).toBeUndefined();
    expect(takeovers.started("s1", "http://e1/play", { at: 5000, refusals: 0 })).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
    // The takeover still waits for its own source.
    expect(takeovers.started("s1", "http://e2/play", { at: 5000, refusals: 0 })?.gapMs).toBe(1000);
  });

  test("forgets a takeover when the pipeline opens another source, or the stream stops", () => {
    const { takeovers, info } = logged();
    takeovers.opening("s1", "http://e2/play", trailOf(4000));
    takeovers.opening("s1", "http://e3/play", undefined);
    expect(takeovers.started("s1", "http://e2/play", { at: 5000, refusals: 0 })).toBeUndefined();
    takeovers.opening("s1", "http://e2/play", trailOf(4000));
    takeovers.forget("s1");
    expect(takeovers.started("s1", "http://e2/play", { at: 5000, refusals: 0 })).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
  });

  test("exports what each takeover cost, from zero", async () => {
    const { takeovers, scrape } = exported();
    // Nothing of a stream before it has a pipeline.
    expect(await scrape()).toEqual({});
    takeovers.track("s1");
    const none = { gap_seconds_sum: 0, gap_seconds_count: 0, lost_seconds_sum: 0, lost_seconds_count: 0 };
    expect(await scrape()).toEqual({ ...none, refusals_total: 0 });

    takeovers.opening("s1", "http://e2/play", trailOf(4000, { 256: 70_000 }));
    takeovers.started("s1", "http://e2/play", { at: 5200, refusals: 2, pcr: { pid: 256, ms: 71_500 } });
    expect(await scrape()).toEqual({
      gap_seconds_sum: 1.2,
      gap_seconds_count: 1,
      lost_seconds_sum: 1.5,
      lost_seconds_count: 1,
      refusals_total: 2,
    });

    // One that began before where the standby's reader ended lost nothing of the broadcast.
    takeovers.opening("s1", "http://e3/play", trailOf(8000, { 256: 80_000 }));
    takeovers.started("s1", "http://e3/play", { at: 7990, refusals: 0, pcr: { pid: 256, ms: 78_000 } });
    expect(await scrape()).toEqual({
      gap_seconds_sum: 1.2,
      gap_seconds_count: 2,
      lost_seconds_sum: 1.5,
      lost_seconds_count: 2,
      refusals_total: 2,
    });

    // What can't be told is left out, but its refusals count.
    takeovers.opening("s1", "http://e4/play", trailOf(undefined));
    takeovers.started("s1", "http://e4/play", { at: 9000, refusals: 1 });
    expect(await scrape()).toMatchObject({ gap_seconds_count: 2, lost_seconds_count: 2, refusals_total: 3 });
  });
});
