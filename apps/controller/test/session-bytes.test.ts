import { Counter, Registry } from "@prometheus-io/client";
import { expect, test } from "vitest";
import type { EngineSession, EngineStats } from "../src/acestream.ts";
import { SessionBytes } from "../src/session-bytes.ts";

function counter(): { counter: Counter<"stream" | "direction">; values: () => Promise<Record<string, number>> } {
  const registry = new Registry();
  const made = new Counter({
    name: "aceswarm_stream_session_bytes_total",
    help: "test",
    labelNames: ["stream", "direction"],
    registers: [registry],
  });
  const values = async (): Promise<Record<string, number>> => {
    const { values: series } = await made.get();
    return Object.fromEntries(
      series.map(({ labels, value }) => {
        const { stream, direction } = labels as Record<string, string>;
        return [`${stream} ${direction}`, value];
      }),
    );
  };
  return { counter: made, values };
}

function session(id: string): EngineSession {
  return {
    playbackUrl: `http://172.31.250.10:6878/ace/r/${id}`,
    statUrl: `http://172.31.250.10:6878/ace/stat/${id}`,
    commandUrl: `http://172.31.250.10:6878/ace/cmd/${id}`,
  };
}

function stats(downloaded: number | null, uploaded: number | null): EngineStats {
  return { status: "dl", peers: 3, speedDown: 500, speedUp: 0, downloaded, uploaded };
}

test("both directions of a stream start at zero, before its first poll", async () => {
  const { counter: made, values } = counter();
  new SessionBytes("s1", made);
  expect(await values()).toEqual({ "s1 down": 0, "s1 up": 0 });
});

test("a session the stream opened to play from counts from its start, then what each poll adds", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  const own = session("a");
  bytes.playing(own, true);
  // The first poll comes a few seconds after the session opened, with its first burst.
  expect(bytes.saw(own, stats(12_000_000, 0))).toMatchObject({ uploadGrew: false });
  expect(await values()).toEqual({ "s1 down": 12_000_000, "s1 up": 0 });
  expect(bytes.saw(own, stats(13_000_000, 4096))).toMatchObject({ uploadGrew: true });
  expect(bytes.saw(own, stats(14_500_000, 4096))).toMatchObject({ uploadGrew: false });
  expect(await values()).toEqual({ "s1 down": 14_500_000, "s1 up": 4096 });
});

test("a session the stream did not open counts from its first poll, which can't tell an upload", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  // One a previous run of the controller left (it counted what came before), or a standby's.
  const other = session("taken-over");
  bytes.playing(other, false);
  const first = bytes.saw(other, stats(900_000_000, 2_000_000));
  expect(first).not.toHaveProperty("uploadGrew");
  expect(await values()).toEqual({ "s1 down": 0, "s1 up": 0 });
  expect(bytes.saw(other, stats(901_000_000, 2_000_000))).toMatchObject({ uploadGrew: false });
  expect(await values()).toEqual({ "s1 down": 1_000_000, "s1 up": 0 });
});

test("a new session the stream opened counts whole, the next one too; a poll whose stats failed counts nothing, nor uses the mark", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  const first = session("a");
  const second = session("b");
  bytes.playing(first, true);
  expect(bytes.saw(first, undefined)).toBeUndefined();
  bytes.saw(first, stats(5_000_000, 0));
  bytes.saw(first, stats(8_000_000, 0));
  // A move that opened the new session: its totals start at its own start.
  bytes.playing(second, true);
  bytes.saw(second, stats(2_000_000, 0));
  expect(await values()).toEqual({ "s1 down": 10_000_000, "s1 up": 0 });
});

test("a total lower than before is an older answer, and it counts nothing, as one the engine leaves out", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  const own = session("a");
  bytes.playing(own, true);
  bytes.saw(own, stats(5_000_000, null));
  // No upload total: nothing to tell an upload by.
  expect(bytes.saw(own, stats(6_000_000, null))).not.toHaveProperty("uploadGrew");
  // The download total went missing for a poll: the next one counts from the last it had.
  bytes.saw(own, stats(null, 0));
  bytes.saw(own, stats(7_000_000, 4096));
  // Two polls overlapped, and the older answer came last: nothing moved back, and nothing is new.
  expect(bytes.saw(own, stats(6_500_000, 0))).toMatchObject({ uploadGrew: false });
  expect(await values()).toEqual({ "s1 down": 7_000_000, "s1 up": 4096 });
  // The next answer counts from the highest totals seen.
  bytes.saw(own, stats(7_500_000, 4096));
  expect(await values()).toEqual({ "s1 down": 7_500_000, "s1 up": 4096 });
});

test("it tells whether the session uploaded", () => {
  const { counter: made } = counter();
  const bytes = new SessionBytes("s1", made);
  const own = session("a");
  bytes.playing(own, true);
  bytes.saw(own, stats(100, 0));
  expect(bytes.saw(own, stats(200, 50))).toMatchObject({ uploadGrew: true });
});

test("a session the stream opened but did not play from at once counts from its first poll", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  // A start that a standby won: the stream plays from the standby's session, and the session it
  // opened on its own engine stays there for a standby, which downloads meanwhile.
  const standby = session("standby");
  const opened = session("own");
  bytes.playing(standby, false);
  bytes.saw(standby, stats(50_000_000, 0));
  bytes.saw(standby, stats(51_000_000, 0));
  // Hours later, a failover to it: what it downloaded as a standby was never played.
  bytes.playing(opened, false);
  bytes.saw(opened, stats(3_000_000_000, 1_000_000));
  bytes.saw(opened, stats(3_002_000_000, 1_000_000));
  expect(await values()).toEqual({ "s1 down": 3_000_000, "s1 up": 0 });
});

test("the mark goes with the first poll of the session the stream plays from, or once it plays from another", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  const a = session("a");
  const b = session("b");
  bytes.playing(a, true);
  bytes.saw(a, stats(4_000_000, 0));
  // A failover to b, and back to a's session object: a's start was counted already.
  bytes.playing(b, false);
  bytes.saw(b, stats(1_000_000, 0));
  bytes.playing(a, false);
  bytes.saw(a, stats(6_000_000, 0));
  expect(await values()).toEqual({ "s1 down": 4_000_000, "s1 up": 0 });
  // A session it opened to play from, but a failover before its first poll: from that poll then.
  const c = session("c");
  bytes.playing(c, true);
  bytes.playing(b, false);
  bytes.saw(b, stats(1_500_000, 0));
  bytes.playing(c, false);
  bytes.saw(c, stats(9_000_000, 0));
  expect(await values()).toEqual({ "s1 down": 4_000_000, "s1 up": 0 });
});
