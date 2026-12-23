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

/** A standby's reader whose connection had ended when the takeover began. */
const ENDED: LentReader = { trail: () => trailOf(4000, { 256: 70_000 }), close: () => Promise.resolve() };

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
    const series = text.matchAll(/^aceswarm_pipeline_standby_takeovers?_(\w+)\{[^}]*stream="s1"[^}]*\} (\S+)$/gm);
    // A histogram's buckets are left out.
    return Object.fromEntries(
      series.filter(([, name = ""]) => !name.endsWith("_bucket")).map(([, name = "", value]) => [name, Number(value)]),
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
    takeovers.opening("s1", "http://e2/play", reader);
    expect(takeovers.taking("s1")).toBe("http://e2/play");
    expect(reader.closes).toBe(0);
    const start = { at: 5200, pcr: { pid: 256, ms: 68_500 } };
    const cost = { gapMs: 0, streamJumpMs: -1500 };
    expect(takeovers.started("s1", "http://e2/play", start)).toEqual(cost);
    expect(reader.closes).toBe(1);
    expect(takeovers.taking("s1")).toBeUndefined();
    expect(info.mock.calls).toEqual([[{ stream: "s1", ...cost }, "took over a standby's session"]]);
    // The same source opened again later (a new ffmpeg run) is no takeover.
    expect(takeovers.started("s1", "http://e2/play", { at: 9000 })).toBeUndefined();
    expect(info).toHaveBeenCalledTimes(1);
  });

  test("a source that had no standby reader is no takeover, nor is another stream's or another source", () => {
    const { takeovers, info } = logged();
    takeovers.opening("s1", "http://e2/play", undefined);
    expect(takeovers.taking("s1")).toBeUndefined();
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toBeUndefined();
    const reader = lent(4000);
    takeovers.opening("s1", "http://e2/play", reader);
    expect(takeovers.started("s2", "http://e2/play", { at: 5000 })).toBeUndefined();
    expect(takeovers.started("s1", "http://e1/play", { at: 5000 })).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
    // The takeover still waits for its own source: its reader reads on.
    expect(reader.closes).toBe(0);
    const cost = { gapMs: 0, streamJumpMs: null };
    expect(takeovers.started("s1", "http://e2/play", { at: 5000 })).toEqual(cost);
  });

  test("a pipeline that opens the same source once more goes on with the takeover", () => {
    const { takeovers } = logged();
    const reader = lent(4000);
    takeovers.opening("s1", "http://e2/play", reader);
    // The controller started the pipeline on it again: the source has no standby reader any more.
    takeovers.opening("s1", "http://e2/play", undefined);
    expect(reader.closes).toBe(0);
    expect(takeovers.started("s1", "http://e2/play", { at: 6000 })).toEqual({ gapMs: 0, streamJumpMs: null });
    expect(reader.closes).toBe(1);
  });

  test("stops the standby's reader when the pipeline opens another source, or the stream stops", () => {
    const { takeovers, info } = logged();
    const first = lent(4000);
    takeovers.opening("s1", "http://e2/play", first);
    takeovers.opening("s1", "http://e3/play", undefined);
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
    const none = { gap_seconds_sum: 0, gap_seconds_count: 0, lost_seconds_sum: 0, lost_seconds_count: 0, total: 0 };
    expect(await scrape()).toEqual(none);

    // A standby whose reader had stopped getting data: the session was without a reader, and some of the broadcast went.
    takeovers.opening("s1", "http://e2/play", ENDED);
    takeovers.started("s1", "http://e2/play", { at: 5200, pcr: { pid: 256, ms: 71_500 } });
    const first = {
      gap_seconds_sum: 1.2,
      gap_seconds_count: 1,
      lost_seconds_sum: 1.5,
      lost_seconds_count: 1,
      total: 1,
    };
    expect(await scrape()).toEqual(first);

    // One whose reader read on lost no time, and nothing of the broadcast: the pipeline began before where it was.
    takeovers.opening("s1", "http://e3/play", lent(8000, { 256: 80_000 }));
    takeovers.started("s1", "http://e3/play", { at: 8700, pcr: { pid: 256, ms: 78_000 } });
    const second = { ...first, gap_seconds_count: 2, lost_seconds_count: 2, total: 2 };
    expect(await scrape()).toEqual(second);

    // What can't be told is left out, but the takeover counts.
    takeovers.opening("s1", "http://e4/play", lent(undefined));
    takeovers.started("s1", "http://e4/play", { at: 9000 });
    expect(await scrape()).toEqual({ ...second, total: 3 });
  });

  test("a stream's series start at zero once: its standbys coming back wipes nothing", async () => {
    const { takeovers, scrape } = exported();
    takeovers.track("s1");
    takeovers.opening("s1", "http://e2/play", ENDED);
    takeovers.started("s1", "http://e2/play", { at: 5200, pcr: { pid: 256, ms: 71_500 } });
    const once = { gap_seconds_sum: 1.2, gap_seconds_count: 1, lost_seconds_sum: 1.5, lost_seconds_count: 1, total: 1 };
    expect(await scrape()).toEqual(once);
    // The stream's only standby became its source, and the next one came: its readers are new.
    takeovers.track("s1");
    expect(await scrape()).toEqual(once);
    // Another stream still starts at zero.
    takeovers.track("s2");
    expect(await scrape()).toEqual(once);
  });
});
