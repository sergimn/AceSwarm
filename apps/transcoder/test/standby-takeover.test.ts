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
    const series = text.matchAll(/^aceswarm_pipeline_standby_takeover_(\w+)\{([^}]*stream="s1"[^}]*)\} (\S+)$/gm);
    // A series that has a `how` goes by it, and a histogram's buckets are left out.
    return Object.fromEntries(
      series
        .filter(([, name = ""]) => !name.endsWith("_bucket"))
        .map(([, name = "", labels = "", value]) => [/how="(\w+)"/.exec(labels)?.[1] ?? name, Number(value)]),
    );
  };
  return { takeovers, scrape };
}

describe("what a takeover of a standby's session cost", () => {
  test("the time no reader got data, and how much of the broadcast reached no reader", () => {
    const start = { at: 10_500, pcr: { pid: 256, ms: 73_000 } };
    expect(measureTakeover(trailOf(4000, { 256: 70_000 }), start)).toEqual({ gapMs: 6500, streamJumpMs: 3000 });
  });

  test("a pipeline that begins before where the standby's reader ended got that much again", () => {
    const start = { at: 4001, pcr: { pid: 256, ms: 68_200 } };
    // The standby's reader still read when the pipeline's first bytes came.
    expect(measureTakeover(trailOf(4003, { 256: 70_000 }), start)).toEqual({ gapMs: 0, streamJumpMs: -1800 });
  });

  test("says nothing of what it can't tell", () => {
    // A standby reader that never got bytes, and a pipeline that saw no clock.
    expect(measureTakeover(trailOf(undefined), { at: 5000 })).toEqual({ gapMs: null, streamJumpMs: null });
    // The two saw the clock on different PIDs: other programs, other clocks.
    const start = { at: 5000, pcr: { pid: 300, ms: 1000 } };
    expect(measureTakeover(trailOf(4000, { 256: 70_000 }), start).streamJumpMs).toBeNull();
  });

  test("a clock that started over between the two readings tells nothing of the broadcast", () => {
    // The broadcaster's encoder started again: its clock is hours from where it was.
    const restarted = { at: 5000, pcr: { pid: 256, ms: 2000 } };
    expect(measureTakeover(trailOf(4000, { 256: 7_200_000 }), restarted)).toEqual({ gapMs: 1000, streamJumpMs: null });
    // A minute either way still counts.
    const ahead = { at: 5000, pcr: { pid: 256, ms: 130_000 } };
    expect(measureTakeover(trailOf(4000, { 256: 70_000 }), ahead).streamJumpMs).toBe(60_000);
    const behind = { at: 5000, pcr: { pid: 256, ms: 10_000 } };
    expect(measureTakeover(trailOf(4000, { 256: 70_000 }), behind).streamJumpMs).toBe(-60_000);
    expect(measureTakeover(trailOf(4000, { 256: 70_001 }), behind).streamJumpMs).toBeNull();
  });
});

describe("takeovers of a stream's standby sessions", () => {
  test("logs what the takeover cost once the pipeline's stream comes, once", () => {
    const { takeovers, info } = logged();
    takeovers.opening("s1", "http://e2/play", trailOf(4000, { 256: 70_000 }));
    takeovers.refused("s1", "http://e2/play", "text");
    const start = { at: 5200, pcr: { pid: 256, ms: 71_500 } };
    const cost = { gapMs: 1200, streamJumpMs: 1500, textAnswers: 1, failedOpens: 0 };
    expect(takeovers.started("s1", "http://e2/play", start)).toEqual(cost);
    expect(info.mock.calls).toEqual([[{ stream: "s1", ...cost }, "took over a standby's session"]]);
    // The same source opened again later (a new ffmpeg run) is no takeover.
    expect(takeovers.started("s1", "http://e2/play", { at: 9000 })).toBeUndefined();
    expect(info).toHaveBeenCalledTimes(1);
  });

  test("counts every reader the engine turned away, whichever reader of the pipeline it was", () => {
    const { takeovers } = logged();
    takeovers.opening("s1", "http://e2/play", trailOf(4000));
    // The first reader was answered with text twice, and then ended without a byte.
    takeovers.refused("s1", "http://e2/play", "text");
    takeovers.refused("s1", "http://e2/play", "text");
    takeovers.refused("s1", "http://e2/play", "failed");
    // The pipeline opened the source again: that reader was turned away once more, and then served.
    takeovers.refused("s1", "http://e2/play", "text");
    expect(takeovers.started("s1", "http://e2/play", { at: 9000 })).toMatchObject({ textAnswers: 3, failedOpens: 1 });
  });

  test("a source that had no standby reader is no takeover, nor is another stream's or another source", () => {
    const { takeovers, info } = logged();
    takeovers.opening("s1", "http://e2/play", undefined);
    takeovers.refused("s1", "http://e2/play", "text");
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toBeUndefined();
    takeovers.opening("s1", "http://e2/play", trailOf(4000));
    takeovers.refused("s2", "http://e2/play", "text");
    takeovers.refused("s1", "http://e1/play", "failed");
    expect(takeovers.started("s2", "http://e2/play", { at: 5000 })).toBeUndefined();
    expect(takeovers.started("s1", "http://e1/play", { at: 5000 })).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
    // The takeover still waits for its own source, and counted none of the others' refusals.
    const cost = { gapMs: 1000, streamJumpMs: null, textAnswers: 0, failedOpens: 0 };
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toEqual(cost);
  });

  test("forgets a takeover when the pipeline opens another source, or the stream stops", () => {
    const { takeovers, info } = logged();
    takeovers.opening("s1", "http://e2/play", trailOf(4000));
    takeovers.opening("s1", "http://e3/play", undefined);
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toBeUndefined();
    takeovers.opening("s1", "http://e2/play", trailOf(4000));
    takeovers.forget("s1");
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
  });

  test("exports what each takeover cost, from zero", async () => {
    const { takeovers, scrape } = exported();
    // Nothing of a stream before it has standbys or a pipeline.
    expect(await scrape()).toEqual({});
    takeovers.track("s1");
    const none = { gap_seconds_sum: 0, gap_seconds_count: 0, lost_seconds_sum: 0, lost_seconds_count: 0 };
    expect(await scrape()).toEqual({ ...none, text: 0, failed: 0 });

    takeovers.opening("s1", "http://e2/play", trailOf(4000, { 256: 70_000 }));
    takeovers.refused("s1", "http://e2/play", "text");
    takeovers.refused("s1", "http://e2/play", "text");
    // The refusals count as they come: a takeover that never gets the stream shows them too.
    expect(await scrape()).toEqual({ ...none, text: 2, failed: 0 });
    takeovers.started("s1", "http://e2/play", { at: 5200, pcr: { pid: 256, ms: 71_500 } });
    const first = { gap_seconds_sum: 1.2, gap_seconds_count: 1, lost_seconds_sum: 1.5, lost_seconds_count: 1 };
    expect(await scrape()).toEqual({ ...first, text: 2, failed: 0 });

    // One that began before where the standby's reader ended lost nothing of the broadcast.
    takeovers.opening("s1", "http://e3/play", trailOf(8000, { 256: 80_000 }));
    takeovers.started("s1", "http://e3/play", { at: 7990, pcr: { pid: 256, ms: 78_000 } });
    expect(await scrape()).toEqual({ ...first, gap_seconds_count: 2, lost_seconds_count: 2, text: 2, failed: 0 });

    // What can't be told is left out, but a reader that ended without a byte counts.
    takeovers.opening("s1", "http://e4/play", trailOf(undefined));
    takeovers.refused("s1", "http://e4/play", "failed");
    takeovers.started("s1", "http://e4/play", { at: 9000 });
    expect(await scrape()).toEqual({ ...first, gap_seconds_count: 2, lost_seconds_count: 2, text: 2, failed: 1 });
    // A reader that is turned away when no takeover waits counts nothing.
    takeovers.refused("s1", "http://e4/play", "text");
    expect(await scrape()).toMatchObject({ text: 2, failed: 1 });
  });

  test("a stream's series start at zero once: its standbys coming back wipes nothing", async () => {
    const { takeovers, scrape } = exported();
    takeovers.track("s1");
    takeovers.opening("s1", "http://e2/play", trailOf(4000, { 256: 70_000 }));
    takeovers.refused("s1", "http://e2/play", "failed");
    takeovers.started("s1", "http://e2/play", { at: 5200, pcr: { pid: 256, ms: 71_500 } });
    const counted = { gap_seconds_sum: 1.2, gap_seconds_count: 1, lost_seconds_sum: 1.5, lost_seconds_count: 1 };
    expect(await scrape()).toEqual({ ...counted, text: 0, failed: 1 });
    // The stream's only standby became its source, and the next one came: its readers are new.
    takeovers.track("s1");
    expect(await scrape()).toEqual({ ...counted, text: 0, failed: 1 });
    // Another stream still starts at zero.
    takeovers.track("s2");
    expect(await scrape()).toEqual({ ...counted, text: 0, failed: 1 });
  });
});
