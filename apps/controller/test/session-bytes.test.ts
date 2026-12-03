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

test("a session the stream opened counts from its start, then what each poll adds", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  const own = session("a");
  bytes.opened(own);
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
  const first = bytes.saw(other, stats(900_000_000, 2_000_000));
  expect(first).not.toHaveProperty("uploadGrew");
  expect(await values()).toEqual({ "s1 down": 0, "s1 up": 0 });
  expect(bytes.saw(other, stats(901_000_000, 2_000_000))).toMatchObject({ uploadGrew: false });
  expect(await values()).toEqual({ "s1 down": 1_000_000, "s1 up": 0 });
});

test("a new session the stream opened counts whole, the next one too; a poll whose stats failed counts nothing", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  const first = session("a");
  const second = session("b");
  bytes.opened(first);
  bytes.opened(second);
  bytes.saw(first, stats(5_000_000, 0));
  expect(bytes.saw(first, undefined)).toBeUndefined();
  bytes.saw(first, stats(8_000_000, 0));
  // A move: the new session's totals start at its own start.
  bytes.saw(second, stats(2_000_000, 0));
  expect(await values()).toEqual({ "s1 down": 10_000_000, "s1 up": 0 });
});

test("a total lower than before was started over, and one the engine leaves out counts nothing", async () => {
  const { counter: made, values } = counter();
  const bytes = new SessionBytes("s1", made);
  const own = session("a");
  bytes.opened(own);
  bytes.saw(own, stats(5_000_000, null));
  // No upload total: nothing to tell an upload by.
  expect(bytes.saw(own, stats(6_000_000, null))).not.toHaveProperty("uploadGrew");
  // The download total went missing for a poll: the next one counts from the last it had.
  bytes.saw(own, stats(null, 0));
  bytes.saw(own, stats(7_000_000, 0));
  // Started over by the engine: all of it is new.
  bytes.saw(own, stats(1_000_000, 0));
  expect(await values()).toEqual({ "s1 down": 8_000_000, "s1 up": 0 });
});

test("without a counter it still tells whether the session uploaded", () => {
  const bytes = new SessionBytes("s1", undefined);
  const own = session("a");
  bytes.opened(own);
  bytes.saw(own, stats(100, 0));
  expect(bytes.saw(own, stats(200, 50))).toMatchObject({ uploadGrew: true });
});
