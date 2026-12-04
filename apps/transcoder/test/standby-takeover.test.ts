import type { Logger } from "@aceswarm/shared/logger";
import { Registry } from "@prometheus-io/client";
import { describe, expect, test, vi } from "vitest";
import type { LentReader, StandbyTrail } from "../src/standby-readers.ts";
import { measureTakeover, StandbyTakeovers } from "../src/standby-takeover.ts";

/** A standby reader that last got bytes at `lastBytesAt`, and the PCRs given by PID; it has stopped, unless `reading`. */
function trailOf(lastBytesAt: number | undefined, pcrs: Record<number, number> = {}, reading = false): StandbyTrail {
  return { lastBytesAt, lastPcr: (pid) => pcrs[pid], reading };
}

/** A standby's reader that reads on for a takeover, with what it got so far, until it is closed. */
function lent(lastBytesAt: number | undefined, pcrs: Record<number, number> = {}): LentReader & { closes: number } {
  const reader = {
    closes: 0,
    trail: () => trailOf(lastBytesAt, pcrs, reader.closes === 0),
    close: async () => {
      reader.closes += 1;
      await Promise.resolve();
    },
  };
  return reader;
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
    const series = text.matchAll(/^aceswarm_pipeline_standby_takeovers?_(\w+)\{([^}]*stream="s1"[^}]*)\} (\S+)$/gm);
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
    // The standby's reader got bytes after the pipeline's first came.
    expect(measureTakeover(trailOf(4003, { 256: 70_000 }), start)).toEqual({ gapMs: 0, streamJumpMs: -1800 });
  });

  test("a standby's reader that still reads leaves no time without a reader", () => {
    // The engine sends in bursts: the reader's last one came 900 ms before the pipeline's first bytes.
    const start = { at: 4900, pcr: { pid: 256, ms: 68_200 } };
    expect(measureTakeover(trailOf(4000, { 256: 70_000 }, true), start)).toEqual({ gapMs: 0, streamJumpMs: -1800 });
    // One that never got bytes tells nothing, reading or not.
    expect(measureTakeover(trailOf(undefined, {}, true), start).gapMs).toBeNull();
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
  test("the standby's reader reads on until the pipeline's stream comes, and the cost is logged once", () => {
    const { takeovers, info } = logged();
    const reader = lent(4000, { 256: 70_000 });
    expect(takeovers.opening("s1", "http://e2/play", reader)).toBe(true);
    expect(takeovers.taking("s1")).toBe("http://e2/play");
    expect(reader.closes).toBe(0);
    const start = { at: 5200, pcr: { pid: 256, ms: 68_500 } };
    const cost = { how: "overlap", gapMs: 0, streamJumpMs: -1500, textAnswers: 0, failedOpens: 0 };
    expect(takeovers.started("s1", "http://e2/play", start)).toEqual(cost);
    expect(reader.closes).toBe(1);
    expect(takeovers.taking("s1")).toBeUndefined();
    expect(info.mock.calls).toEqual([[{ stream: "s1", ...cost }, "took over a standby's session"]]);
    // The same source opened again later (a new ffmpeg run) is no takeover.
    expect(takeovers.started("s1", "http://e2/play", { at: 9000 })).toBeUndefined();
    expect(info).toHaveBeenCalledTimes(1);
  });

  test("the standby's reader lets go at once when the engine turns the pipeline away", () => {
    const { takeovers, info } = logged();
    const reader = lent(4000, { 256: 70_000 });
    takeovers.opening("s1", "http://e2/play", reader);
    // A session that takes one reader: the pipeline's ended without a byte.
    takeovers.refused("s1", "http://e2/play", "failed");
    expect(reader.closes).toBe(1);
    const turnedAway = "the engine turned the pipeline away from a standby's session: its reader lets go";
    expect(info.mock.calls).toEqual([[{ stream: "s1", how: "failed" }, turnedAway]]);
    // The pipeline opened the source again, and was answered with text once before it was served.
    takeovers.refused("s1", "http://e2/play", "text");
    expect(reader.closes).toBe(1);
    expect(info).toHaveBeenCalledTimes(1);
    const start = { at: 5200, pcr: { pid: 256, ms: 71_500 } };
    const cost = { how: "released", gapMs: 1200, streamJumpMs: 1500, textAnswers: 1, failedOpens: 1 };
    expect(takeovers.started("s1", "http://e2/play", start)).toEqual(cost);
    expect(info.mock.calls[1]).toEqual([{ stream: "s1", ...cost }, "took over a standby's session"]);
  });

  test("counts every reader the engine turned away, whichever reader of the pipeline it was", () => {
    const { takeovers } = logged();
    takeovers.opening("s1", "http://e2/play", lent(4000));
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
    expect(takeovers.opening("s1", "http://e2/play", undefined)).toBe(false);
    takeovers.refused("s1", "http://e2/play", "text");
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toBeUndefined();
    const reader = lent(4000);
    takeovers.opening("s1", "http://e2/play", reader);
    takeovers.refused("s2", "http://e2/play", "text");
    takeovers.refused("s1", "http://e1/play", "failed");
    expect(takeovers.started("s2", "http://e2/play", { at: 5000 })).toBeUndefined();
    expect(takeovers.started("s1", "http://e1/play", { at: 5000 })).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
    // The takeover still waits for its own source: its reader reads on, and none of the others' refusals count.
    expect(reader.closes).toBe(0);
    const cost = { how: "overlap", gapMs: 0, streamJumpMs: null, textAnswers: 0, failedOpens: 0 };
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toEqual(cost);
  });

  test("a pipeline that opens the same source once more goes on with the takeover", () => {
    const { takeovers } = logged();
    const reader = lent(4000);
    takeovers.opening("s1", "http://e2/play", reader);
    takeovers.refused("s1", "http://e2/play", "failed");
    // The controller started the pipeline on it again: the source has no standby reader any more.
    expect(takeovers.opening("s1", "http://e2/play", undefined)).toBe(true);
    expect(reader.closes).toBe(1);
    expect(takeovers.started("s1", "http://e2/play", { at: 6000 })).toMatchObject({ how: "released", failedOpens: 1 });
  });

  test("stops the standby's reader when the pipeline opens another source, or the stream stops", () => {
    const { takeovers, info } = logged();
    const first = lent(4000);
    takeovers.opening("s1", "http://e2/play", first);
    expect(takeovers.opening("s1", "http://e3/play", undefined)).toBe(false);
    expect(first.closes).toBe(1);
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toBeUndefined();
    const second = lent(4000);
    takeovers.opening("s1", "http://e2/play", second);
    takeovers.forget("s1");
    expect(second.closes).toBe(1);
    expect(takeovers.taking("s1")).toBeUndefined();
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toBeUndefined();
    // One standby's reader makes way for the next, when the pipeline goes from one standby to another.
    const third = lent(4000);
    takeovers.opening("s1", "http://e2/play", third);
    takeovers.opening("s1", "http://e3/play", lent(4000));
    expect(third.closes).toBe(1);
    expect(takeovers.taking("s1")).toBe("http://e3/play");
    expect(info).not.toHaveBeenCalled();
  });

  test("a handover that failed stops the reader of its own source only", () => {
    const { takeovers } = logged();
    const reader = lent(4000);
    takeovers.opening("s1", "http://e2/play", reader);
    // An earlier handover, to another source, failed meanwhile.
    takeovers.forget("s1", "http://e1/play");
    expect(reader.closes).toBe(0);
    expect(takeovers.taking("s1")).toBe("http://e2/play");
    takeovers.forget("s1", "http://e2/play");
    expect(reader.closes).toBe(1);
    expect(takeovers.taking("s1")).toBeUndefined();
  });

  test("exports what each takeover cost, from zero", async () => {
    const { takeovers, scrape } = exported();
    // Nothing of a stream before it has standbys or a pipeline.
    expect(await scrape()).toEqual({});
    takeovers.track("s1");
    const none = { gap_seconds_sum: 0, gap_seconds_count: 0, lost_seconds_sum: 0, lost_seconds_count: 0 };
    expect(await scrape()).toEqual({ ...none, text: 0, failed: 0, overlap: 0, released: 0 });

    // A session that takes one reader: the standby's reader lets go, and the pipeline waits for the engine.
    takeovers.opening("s1", "http://e2/play", lent(4000, { 256: 70_000 }));
    takeovers.refused("s1", "http://e2/play", "text");
    takeovers.refused("s1", "http://e2/play", "text");
    // The refusals count as they come: a takeover that never gets the stream shows them too.
    expect(await scrape()).toEqual({ ...none, text: 2, failed: 0, overlap: 0, released: 0 });
    takeovers.started("s1", "http://e2/play", { at: 5200, pcr: { pid: 256, ms: 71_500 } });
    const first = { gap_seconds_sum: 1.2, gap_seconds_count: 1, lost_seconds_sum: 1.5, lost_seconds_count: 1 };
    const refused = { text: 2, failed: 0 };
    expect(await scrape()).toEqual({ ...first, ...refused, overlap: 0, released: 1 });

    // One whose reader read on lost no time, and nothing of the broadcast: the pipeline began before where it was.
    takeovers.opening("s1", "http://e3/play", lent(8000, { 256: 80_000 }));
    takeovers.started("s1", "http://e3/play", { at: 8700, pcr: { pid: 256, ms: 78_000 } });
    const second = { ...first, gap_seconds_count: 2, lost_seconds_count: 2 };
    expect(await scrape()).toEqual({ ...second, ...refused, overlap: 1, released: 1 });

    // What can't be told is left out, but a reader that ended without a byte counts.
    takeovers.opening("s1", "http://e4/play", lent(undefined));
    takeovers.refused("s1", "http://e4/play", "failed");
    takeovers.started("s1", "http://e4/play", { at: 9000 });
    expect(await scrape()).toEqual({ ...second, text: 2, failed: 1, overlap: 1, released: 2 });
    // A reader that is turned away when no takeover waits counts nothing.
    takeovers.refused("s1", "http://e4/play", "text");
    expect(await scrape()).toMatchObject({ text: 2, failed: 1 });
  });

  test("a stream's series start at zero once: its standbys coming back wipes nothing", async () => {
    const { takeovers, scrape } = exported();
    takeovers.track("s1");
    takeovers.opening("s1", "http://e2/play", lent(4000, { 256: 70_000 }));
    takeovers.refused("s1", "http://e2/play", "failed");
    takeovers.started("s1", "http://e2/play", { at: 5200, pcr: { pid: 256, ms: 71_500 } });
    const counted = { gap_seconds_sum: 1.2, gap_seconds_count: 1, lost_seconds_sum: 1.5, lost_seconds_count: 1 };
    const once = { ...counted, text: 0, failed: 1, overlap: 0, released: 1 };
    expect(await scrape()).toEqual(once);
    // The stream's only standby became its source, and the next one came: its readers are new.
    takeovers.track("s1");
    expect(await scrape()).toEqual(once);
    // Another stream still starts at zero.
    takeovers.track("s2");
    expect(await scrape()).toEqual(once);
  });
});
