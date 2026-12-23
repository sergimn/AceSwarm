import { createLogger } from "@aceswarm/shared/logger";
import { describe, expect, test, vi } from "vitest";
import {
  CHECK_PRIORITY,
  DEFAULT_DECODE_CHECK_SETTINGS,
  type CheckPriority,
  type DecodeCheck,
  type DecodeChecker,
  type DecodeCheckSettings,
  type DecodeResult,
} from "../src/decode-check.ts";
import type { LiveEdge } from "../src/live-edge.ts";
import { StandbyReaders } from "../src/standby-readers.ts";
import { concatBytes, noise, NULL_PID, pcrPacket, tablePackets, tsPackets, VIDEO_PID } from "./ts-fixtures.ts";

const logger = createLogger("test", "silent");
const settings = { idleTimeoutMs: 200, retryMs: 5 };

/** An engine whose playback URLs answer with a stream each test feeds by hand. */
function fakeEngine(status = 200) {
  const requests: { url: string; init: RequestInit; aborted: () => boolean }[] = [];
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fetch = (url: string, init: RequestInit): Promise<Response> => {
    requests.push({ url, init, aborted: () => init.signal?.aborted === true });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodies.push(controller);
        init.signal?.addEventListener("abort", () => {
          try {
            controller.error(new Error("aborted"));
          } catch {
            // Already closed.
          }
        });
      },
    });
    return Promise.resolve(new Response(body, { status }));
  };
  return { fetch, requests, bodies };
}

/** Decode checks that each test ends by hand. */
function fakeDecoder({ free = true, ...overrides }: Partial<DecodeCheckSettings> & { free?: boolean } = {}) {
  const checks: {
    fed: Uint8Array[];
    priority: CheckPriority;
    stopped: boolean;
    end: (result: DecodeResult) => void;
  }[] = [];
  const asked: { who: object; priority: CheckPriority }[] = [];
  const cancelled: object[] = [];
  const decoder: DecodeChecker = {
    settings: {
      ...DEFAULT_DECODE_CHECK_SETTINGS,
      intervalMs: 60_000,
      retryMs: 10_000,
      maxRetryMs: 30_000,
      ...overrides,
    },
    start: (who, priority): DecodeCheck | undefined => {
      asked.push({ who, priority });
      if (!free) {
        return undefined;
      }
      const { promise, resolve } = Promise.withResolvers<DecodeResult>();
      const check = { fed: [] as Uint8Array[], priority, stopped: false, end: resolve };
      checks.push(check);
      return {
        result: promise,
        feed: (chunk) => {
          check.fed.push(chunk);
        },
        stop: () => {
          check.stopped = true;
          resolve("inconclusive");
        },
      };
    },
    cancel: (who) => {
      cancelled.push(who);
    },
  };
  return { decoder, checks, asked, cancelled };
}

/** Lets every pending promise callback run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** How many bytes a check got. */
const fedBytes = (check: { fed: Uint8Array[] } | undefined): number =>
  (check?.fed ?? []).reduce((total, chunk) => total + chunk.length, 0);

/** H.264 video on PID 256, and the same after it moved to PID 211. */
const before = (counter = 0): Uint8Array =>
  tablePackets(
    [
      { pid: 256, type: 0x1b },
      { pid: 257, type: 0x0f },
    ],
    0x10_00,
    counter,
  );
const after = (counter = 0): Uint8Array =>
  tablePackets(
    [
      { pid: 211, type: 0x1b },
      { pid: 221, type: 0x0f },
    ],
    0x10_00,
    counter,
  );

async function reading() {
  const engine = fakeEngine();
  const fake = fakeDecoder();
  const clock = { now: 1000 };
  const readers = new StandbyReaders(logger, settings, {
    fetch: engine.fetch,
    now: () => clock.now,
    decoder: fake.decoder,
  });
  readers.set([{ source: "http://e1/play" }]);
  await vi.waitFor(() => {
    expect(engine.bodies).toHaveLength(1);
  });
  let fed = 0;
  /** Feeds the stream, and waits until the reader took it. */
  const feed = async (...parts: Uint8Array[]): Promise<void> => {
    const bytes = concatBytes(...parts);
    fed += bytes.length;
    engine.bodies.at(-1)?.enqueue(bytes);
    await vi.waitFor(() => {
      expect(readers.status()[0]?.bytes).toBe(fed);
    });
    await settle();
  };
  return { engine, ...fake, clock, readers, feed };
}

describe("StandbyReaders", () => {
  test("only counts data that comes while the standby's live edge moves", async () => {
    const engine = fakeEngine();
    const clock = { now: 1000 };
    const edges = new Map<string, LiveEdge>();
    const stopped: string[] = [];
    const readers = new StandbyReaders(logger, settings, {
      fetch: engine.fetch,
      now: () => clock.now,
      liveEdge: {
        watch: (url, edge) => {
          edges.set(url, edge);
          return {
            edge,
            stop: () => {
              stopped.push(url);
            },
          };
        },
        liveEdge: { staleAfterMs: 60_000, noLiveAfterPolls: 10 },
      },
    });
    readers.set([{ source: "http://e1/play", stat: "http://e1/stat" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    const edge = edges.get("http://e1/stat");
    // An engine whose broadcast stopped still serves its old window.
    edge?.observe({ status: "dl", downloaded: 1_000_000, last: 5000, pos: 5000 });
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({ bytes: 940, lastDataAt: null, liveEdge: { state: "waiting" } });
    });

    for (const step of [1, 2, 3]) {
      clock.now = 1000 + step * 1000;
      edge?.observe({ status: "dl", downloaded: 1_000_000 + step * 50_000, last: 5000 + step, pos: 5000 + step });
    }
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({
        lastDataAt: new Date(4000).toISOString(),
        liveEdge: { state: "live" },
      });
    });

    clock.now = 70_000;
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({ bytes: 2820, lastDataAt: new Date(4000).toISOString() });
    });
    expect(readers.status()[0]?.liveEdge?.state).toBe("stale");
    readers.closeAll();
    expect(stopped).toEqual(["http://e1/stat"]);
  });

  test("reads a standby session, following its redirect, and reports when data last came", async () => {
    const engine = fakeEngine();
    const clock = { now: 1000 };
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => clock.now });
    expect(readers.set([{ source: "http://e1/play" }])).toMatchObject([
      { source: "http://e1/play", state: "connecting" },
    ]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    expect(engine.requests[0]?.init.redirect).toBe("follow");

    clock.now = 5000;
    engine.bodies[0]?.enqueue(tsPackets(5));
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()).toEqual([
        {
          source: "http://e1/play",
          state: "receiving",
          bytes: 1880,
          lastDataAt: new Date(5000).toISOString(),
          error: null,
          liveEdge: null,
        },
      ]);
    });
    readers.closeAll();
  });

  test.each([
    ["zeros", new Uint8Array(188 * 100)],
    ["random bytes", noise(188 * 100)],
    ["MPEG-TS padding only", tsPackets(100, NULL_PID)],
  ])("doesn't count %s as data, even while the live edge moves", async (_name, bytes) => {
    const engine = fakeEngine();
    const clock = { now: 1000 };
    let edge: LiveEdge | undefined;
    const readers = new StandbyReaders(logger, settings, {
      fetch: engine.fetch,
      now: () => clock.now,
      liveEdge: {
        watch: (_url, watched) => {
          edge = watched;
          return { edge: watched, stop: () => undefined };
        },
        liveEdge: { staleAfterMs: 60_000, noLiveAfterPolls: 10 },
      },
    });
    readers.set([{ source: "http://e1/play", stat: "http://e1/stat" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    for (const step of [0, 1, 2, 3]) {
      clock.now = 1000 + step * 1000;
      edge?.observe({ status: "dl", downloaded: 1_000_000 + step * 50_000, last: 5000 + step, pos: 5000 + step });
    }
    expect(edge?.publishable()).toBe(true);
    engine.bodies[0]?.enqueue(bytes);
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({ state: "receiving", bytes: bytes.length, lastDataAt: null });
    });
    readers.closeAll();
  });

  test("says when a standby gets plenty of data that isn't MPEG-TS video, until video comes", async () => {
    const engine = fakeEngine();
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => 5000 });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    engine.bodies[0]?.enqueue(new Uint8Array(512 * 1024));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({ bytes: 512 * 1024, error: null });
    });
    engine.bodies[0]?.enqueue(new Uint8Array(512 * 1024));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({
        lastDataAt: null,
        error: "the engine sends data that isn't MPEG-TS video",
      });
    });
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({ lastDataAt: new Date(5000).toISOString(), error: null });
    });
    readers.closeAll();
  });

  test("counts data before its first decode check ends, and checks again a minute after one passed", async () => {
    const engine = fakeEngine();
    const { decoder, checks, asked } = fakeDecoder();
    const clock = { now: 1000 };
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => clock.now, decoder });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]?.lastDataAt).toBe(new Date(1000).toISOString());
    });
    // A standby never checked asks ahead of routine re-checks.
    expect(checks).toMatchObject([{ priority: CHECK_PRIORITY.first }]);
    expect(fedBytes(checks[0])).toBe(940);

    clock.now = 2000;
    checks[0]?.end("decoded");
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({ lastDataAt: new Date(2000).toISOString(), error: null });
    });
    expect(checks).toHaveLength(1);

    clock.now = 2000 + 60_000;
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(checks).toHaveLength(2);
    });
    expect(checks[1]?.priority).toBe(CHECK_PRIORITY.routine);
    expect(asked.every(({ who }) => who === asked[0]?.who)).toBe(true);
    readers.closeAll();
    expect(checks[1]?.stopped).toBe(true);
  });

  test("stops counting data ffmpeg can't decode, says so, and waits longer after each failed check", async () => {
    const engine = fakeEngine();
    const { decoder, checks } = fakeDecoder();
    const clock = { now: 1000 };
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => clock.now, decoder });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    const failAt = async (at: number, count: number): Promise<void> => {
      clock.now = at;
      engine.bodies[0]?.enqueue(tsPackets(5));
      await vi.waitFor(() => {
        expect(checks).toHaveLength(count);
      });
      checks[count - 1]?.end("no-video");
    };
    await failAt(1000, 1);
    clock.now = 2000;
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({
        lastDataAt: new Date(1000).toISOString(),
        error: "ffmpeg decoded no video from it",
      });
    });

    // 10 s, then 20 s, then at most 30 s (maxRetryMs) between checks.
    clock.now = 1000 + 9999;
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]?.bytes).toBe(940 * 3);
    });
    expect(checks).toHaveLength(1);
    await failAt(1000 + 10_000, 2);
    await failAt(11_000 + 20_000, 3);
    clock.now = 31_000 + 29_999;
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]?.bytes).toBe(940 * 6);
    });
    expect(checks).toHaveLength(3);
    await failAt(31_000 + 30_000, 4);
    // After a failure, its data doesn't count: it asks ahead of the rest.
    expect(checks.map((check) => check.priority)).toEqual([
      CHECK_PRIORITY.first,
      CHECK_PRIORITY.afterFailure,
      CHECK_PRIORITY.afterFailure,
      CHECK_PRIORITY.afterFailure,
    ]);

    // A check that passes makes the data count again.
    clock.now = 61_000 + 30_000;
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(checks).toHaveLength(5);
    });
    checks[4]?.end("decoded");
    clock.now = 92_000;
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({ lastDataAt: new Date(92_000).toISOString(), error: null });
    });
    readers.closeAll();
  });

  test("feeds a running check every chunk, so ffmpeg gets the stream without gaps", async () => {
    const engine = fakeEngine();
    const { decoder, checks } = fakeDecoder();
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => 1000, decoder });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    const stream = tsPackets(23);
    for (const [from, to] of [
      [0, 1880],
      [1880, 1980],
      [1980, 2100],
      [2100, stream.length],
    ] as const) {
      engine.bodies[0]?.enqueue(stream.subarray(from, to));
    }
    await vi.waitFor(() => {
      expect(fedBytes(checks[0])).toBe(stream.length);
    });
    readers.closeAll();
  });

  test("a check cut short by a new connection leaves the answer as it was, and the next one comes later", async () => {
    const engine = fakeEngine();
    const { decoder, checks, cancelled } = fakeDecoder();
    const clock = { now: 1000 };
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => clock.now, decoder });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(checks).toHaveLength(1);
    });
    // Fails at 1000: the next check comes 10 s later.
    checks[0]?.end("no-video");
    await settle();
    clock.now = 11_000;
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(checks).toHaveLength(2);
    });
    expect(checks[1]?.priority).toBe(CHECK_PRIORITY.afterFailure);

    // The connection drops mid-check at 11 000: the check stops and says nothing.
    engine.bodies[0]?.close();
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(2);
    });
    expect(checks[1]?.stopped).toBe(true);
    expect(cancelled).toHaveLength(1);
    clock.now = 15_000;
    engine.bodies[1]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]).toMatchObject({ bytes: 940 * 3, error: "ffmpeg decoded no video from it" });
    });
    expect(readers.status()[0]?.lastDataAt).toBe(new Date(1000).toISOString());
    expect(checks).toHaveLength(2);

    // The next one comes 10 s after the one cut short.
    clock.now = 21_000;
    engine.bodies[1]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(checks).toHaveLength(3);
    });
    expect(checks[2]?.priority).toBe(CHECK_PRIORITY.afterFailure);

    // Cut short again at 21 000: the wait doubles, to 20 s.
    engine.bodies[1]?.close();
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(3);
    });
    clock.now = 21_000 + 19_999;
    engine.bodies[2]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]?.bytes).toBe(940 * 5);
    });
    expect(checks).toHaveLength(3);
    clock.now = 21_000 + 20_000;
    engine.bodies[2]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(checks).toHaveLength(4);
    });
    readers.closeAll();
  });

  test("checks cut short wait longer each time, within what the last answer allows", async () => {
    const engine = fakeEngine();
    const { decoder, checks } = fakeDecoder({ intervalMs: 15_000 });
    const clock = { now: 0 };
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => clock.now, decoder });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    let bytes = 0;
    /** Data at `at`, and whether it started a check. */
    const dataAt = async (at: number): Promise<boolean> => {
      const before = checks.length;
      clock.now = at;
      engine.bodies.at(-1)?.enqueue(tsPackets(5));
      bytes += 940;
      await vi.waitFor(() => {
        expect(readers.status()[0]?.bytes).toBe(bytes);
      });
      return checks.length > before;
    };
    const end = async (result: DecodeResult): Promise<void> => {
      checks.at(-1)?.end(result);
      await settle();
    };
    /** The connection drops mid-check, which ends it as saying nothing. */
    const cutShort = async (): Promise<void> => {
      const connections = engine.bodies.length;
      engine.bodies.at(-1)?.close();
      await vi.waitFor(() => {
        expect(engine.bodies).toHaveLength(connections + 1);
      });
      await settle();
    };
    /** The next check comes `wait` after `from`, not before. */
    const nextAfter = async (from: number, wait: number): Promise<void> => {
      expect(await dataAt(from + wait - 1)).toBe(false);
      expect(await dataAt(from + wait)).toBe(true);
    };

    // Three failures: 10 s, 20 s, then 30 s (maxRetryMs) between checks.
    expect(await dataAt(1000)).toBe(true);
    await end("no-video");
    await nextAfter(1000, 10_000);
    await end("no-video");
    await nextAfter(11_000, 20_000);
    await end("no-video");
    await nextAfter(31_000, 30_000);
    // Cut short at 61 000: the next waits as long as after the failures, 30 s, not 10 s.
    await cutShort();
    await nextAfter(61_000, 30_000);
    // A pass at 91 000 ends the streak of checks cut short: the next quiet one waits 10 s again.
    await end("decoded");
    await nextAfter(91_000, 15_000);
    await cutShort();
    await nextAfter(106_000, 10_000);
    // Video that decodes is checked again at least every 15 s (intervalMs), however many are cut short.
    await cutShort();
    await nextAfter(116_000, 15_000);
    readers.closeAll();
  });

  test("a running check goes on while ffmpeg takes the standby's source over, and stops with the reader", async () => {
    const engine = fakeEngine();
    const { decoder, checks, cancelled } = fakeDecoder();
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => 1000, decoder });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(checks).toHaveLength(1);
    });
    const reader = readers.lend("http://e1/play");
    expect(checks[0]?.stopped).toBe(false);
    await reader?.close();
    expect(checks[0]?.stopped).toBe(true);
    expect(cancelled.length).toBeGreaterThanOrEqual(1);
  });

  test("asks for no decode check on data that isn't MPEG-TS, and waits while none is free", async () => {
    const engine = fakeEngine();
    const zeros = fakeDecoder();
    const busy = fakeDecoder({ free: false });
    const first = new StandbyReaders(logger, settings, {
      fetch: engine.fetch,
      now: () => 1000,
      decoder: zeros.decoder,
    });
    const second = new StandbyReaders(logger, settings, {
      fetch: engine.fetch,
      now: () => 1000,
      decoder: busy.decoder,
    });
    first.set([{ source: "http://e1/play" }]);
    second.set([{ source: "http://e2/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(2);
    });
    engine.bodies[0]?.enqueue(new Uint8Array(188 * 100));
    engine.bodies[1]?.enqueue(tsPackets(100));
    engine.bodies[1]?.enqueue(tsPackets(100));
    await vi.waitFor(() => {
      expect(first.status()[0]?.bytes).toBe(188 * 100);
      expect(second.status()[0]?.bytes).toBe(188 * 200);
    });
    expect(zeros.asked).toHaveLength(0);
    // It keeps its place in line by asking on each chunk, and its data counts meanwhile.
    expect(busy.asked).toHaveLength(2);
    expect(second.status()[0]?.lastDataAt).toBe(new Date(1000).toISOString());
    first.closeAll();
    second.closeAll();
  });

  test("reads exactly the sources it is given, and stops the others", async () => {
    const engine = fakeEngine();
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch });
    readers.set([{ source: "http://e1/play" }, { source: "http://e2/play" }]);
    await vi.waitFor(() => {
      expect(engine.requests).toHaveLength(2);
    });
    readers.set([{ source: "http://e2/play" }, { source: "http://e3/play" }]);
    await vi.waitFor(() => {
      expect(engine.requests).toHaveLength(3);
    });
    expect(engine.requests.map((request) => [request.url, request.aborted()])).toEqual([
      ["http://e1/play", true],
      ["http://e2/play", false],
      ["http://e3/play", false],
    ]);
    expect(readers.size).toBe(2);
    readers.closeAll();
    expect(engine.requests.every((request) => request.aborted())).toBe(true);
    expect(readers.size).toBe(0);
  });

  test("hands on the reader of a source ffmpeg takes over: it reads on until it is closed", async () => {
    const engine = fakeEngine();
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch });
    readers.set([{ source: "http://e1/play" }, { source: "http://e2/play" }]);
    await vi.waitFor(() => {
      expect(engine.requests).toHaveLength(2);
    });
    const reader = readers.lend("http://e1/play");
    expect(engine.requests[0]?.aborted()).toBe(false);
    expect(readers.status().map(({ source }) => source)).toEqual(["http://e2/play"]);
    // It is no longer one of the standbys' readers: what stops those leaves it.
    readers.set([]);
    readers.closeAll();
    expect(engine.requests.map((request) => request.aborted())).toEqual([false, true]);
    // It never got a byte.
    expect(reader?.trail()).toMatchObject({ lastBytesAt: undefined, reading: false });
    await reader?.close();
    expect(engine.requests[0]?.aborted()).toBe(true);
    // A source without a reader has none to hand on.
    expect(readers.lend("http://e1/play")).toBeUndefined();
  });

  test("a reader handed on tells what it got up to now: when, where in the broadcast, and whether it still reads", async () => {
    const engine = fakeEngine();
    const clock = { now: 50_000 };
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch, now: () => clock.now });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    engine.bodies[0]?.enqueue(concatBytes(tsPackets(5), pcrPacket(7000), tsPackets(5), pcrPacket(7040)));
    await vi.waitFor(() => {
      expect(readers.status()[0]?.bytes).toBe(12 * 188);
    });
    // Bytes that aren't video count for when it last got something, and carry no clock.
    clock.now = 53_000;
    engine.bodies[0]?.enqueue(new Uint8Array(4096));
    await vi.waitFor(() => {
      expect(readers.status()[0]?.bytes).toBe(12 * 188 + 4096);
    });
    clock.now = 60_000;
    const reader = readers.lend("http://e1/play");
    expect(reader?.trail()).toMatchObject({ lastBytesAt: 53_000, reading: true });
    expect(reader?.trail().lastPcr(VIDEO_PID)).toBe(7040);
    expect(reader?.trail().lastPcr(257)).toBeUndefined();
    // It reads on: what comes after counts too.
    clock.now = 61_000;
    engine.bodies[0]?.enqueue(concatBytes(tsPackets(10), pcrPacket(7080), tsPackets(5)));
    await vi.waitFor(() => {
      expect(reader?.trail().lastPcr(VIDEO_PID)).toBe(7080);
    });
    expect(reader?.trail()).toMatchObject({ lastBytesAt: 61_000, reading: true });
    await reader?.close();
    expect(reader?.trail()).toMatchObject({ lastBytesAt: 61_000, reading: false });
  });

  test("a reader whose connection ended does not read, until the next one brings the stream", async () => {
    const engine = fakeEngine();
    const readers = new StandbyReaders(
      logger,
      { idleTimeoutMs: 200, retryMs: 20 },
      { fetch: engine.fetch, now: () => 1000 },
    );
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    engine.bodies[0]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(readers.status()[0]?.bytes).toBe(5 * 188);
    });
    const reader = readers.lend("http://e1/play");
    expect(reader?.trail().reading).toBe(true);
    engine.bodies[0]?.close();
    await vi.waitFor(() => {
      expect(reader?.trail().reading).toBe(false);
    });
    // It asks again, as a standby's reader does: connected is not reading yet.
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(2);
    });
    expect(reader?.trail().reading).toBe(false);
    engine.bodies[1]?.enqueue(tsPackets(5));
    await vi.waitFor(() => {
      expect(reader?.trail().reading).toBe(true);
    });
    await reader?.close();
  });

  test("connects again when the engine ends the stream", async () => {
    const engine = fakeEngine();
    const readers = new StandbyReaders(logger, settings, { fetch: engine.fetch });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.bodies).toHaveLength(1);
    });
    engine.bodies[0]?.close();
    await vi.waitFor(() => {
      expect(engine.requests).toHaveLength(2);
    });
    readers.closeAll();
  });

  test("drops a connection that brings no data, and connects again", async () => {
    const engine = fakeEngine();
    const readers = new StandbyReaders(logger, { idleTimeoutMs: 20, retryMs: 5 }, { fetch: engine.fetch });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(engine.requests.length).toBeGreaterThanOrEqual(2);
    });
    expect(engine.requests[0]?.aborted()).toBe(true);
    expect(readers.status()[0]?.lastDataAt).toBeNull();
    readers.closeAll();
  });

  test("says what the engine answered when it refuses the session", async () => {
    const engine = fakeEngine(500);
    const readers = new StandbyReaders(logger, { idleTimeoutMs: 200, retryMs: 1000 }, { fetch: engine.fetch });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(readers.status()).toMatchObject([{ state: "waiting", error: "the engine answered 500" }]);
    });
    readers.closeAll();
  });

  test("text in place of the stream is no data: it says what the engine answered, and asks again", async () => {
    const requests: string[] = [];
    // What an engine answers a reader it turns away, as one more reader of a session that takes one.
    const refuses = (url: string): Promise<Response> => {
      requests.push(url);
      return Promise.resolve(new Response("failed to seek", { headers: { "content-type": "text/plain" } }));
    };
    const readers = new StandbyReaders(logger, { idleTimeoutMs: 200, retryMs: 5 }, { fetch: refuses, now: () => 1000 });
    readers.set([{ source: "http://e1/play" }]);
    await vi.waitFor(() => {
      expect(requests.length).toBeGreaterThanOrEqual(2);
    });
    const error = 'the engine answered "failed to seek" instead of video';
    expect(readers.status()).toMatchObject([{ bytes: 0, lastDataAt: null, error }]);
    // Nor does it count as bytes of the session, for a pipeline that takes it over.
    const reader = readers.lend("http://e1/play");
    expect(reader?.trail()).toMatchObject({ lastBytesAt: undefined, reading: false });
    await reader?.close();
  });

  describe("when the broadcast changes its layout mid-stream", () => {
    test("ends a running check without an answer, and starts the next one at once", async () => {
      const { checks, clock, readers, feed } = await reading();
      await feed(before(), tsPackets(5, 256));
      expect(checks).toHaveLength(1);

      // ffmpeg stays on the streams it found: the check would get no more video, and fail a standby that is fine.
      clock.now = 4000;
      await feed(after(1), tsPackets(5, 211));
      expect(checks[0]?.stopped).toBe(true);
      expect(readers.status()[0]).toMatchObject({ error: null, lastDataAt: new Date(4000).toISOString() });

      // Not ten seconds later, as after a check that went quiet.
      clock.now = 4100;
      await feed(tsPackets(5, 211));
      expect(checks).toHaveLength(2);
      expect(checks[1]?.priority).toBe(CHECK_PRIORITY.first);
      expect(checks[1]?.stopped).toBe(false);

      // And it does not count as a check that went quiet: the first that does waits ten seconds, not twenty.
      checks[1]?.end("inconclusive");
      await settle();
      clock.now = 4100 + 9999;
      await feed(tsPackets(5, 211));
      expect(checks).toHaveLength(2);
      clock.now = 4100 + 10_000;
      await feed(tsPackets(5, 211));
      expect(checks).toHaveLength(3);
      readers.closeAll();
    });

    test("checks a standby again at once, as what the last check found may not hold for the new layout", async () => {
      const { checks, clock, readers, feed } = await reading();
      await feed(before(), tsPackets(5, 256));
      checks[0]?.end("decoded");
      await settle();
      clock.now = 5000;
      // The same tables again are no change: the next check is a minute away.
      await feed(before(1), tsPackets(5, 256));
      expect(checks).toHaveLength(1);

      await feed(after(2), tsPackets(5, 211));
      expect(checks).toHaveLength(2);
      expect(checks[1]?.priority).toBe(CHECK_PRIORITY.routine);
      // The new check gets the stream from the chunk that brought the change, tables first.
      expect(fedBytes(checks[1])).toBe(7 * 188);
      checks[1]?.end("no-video");
      await settle();
      await feed(tsPackets(5, 211));
      expect(readers.status()[0]).toMatchObject({
        error: "ffmpeg decoded no video from it",
        lastDataAt: new Date(5000).toISOString(),
      });
      readers.closeAll();
    });

    test("starts no check at every change of tables that keep changing", async () => {
      const { checks, clock, readers, feed } = await reading();
      await feed(before(), tsPackets(5, 256));
      checks[0]?.end("decoded");
      await settle();
      // The first change gets its check at once.
      clock.now = 10_000;
      await feed(after(1), tsPackets(5, 211));
      expect(checks).toHaveLength(2);

      // The tables flip on, twice a second. Each flip ends the check that runs, which would get no
      // more video, but the next one waits: three seconds after the last one started.
      for (let flip = 1; flip <= 5; flip += 1) {
        clock.now = 10_000 + flip * 500;
        await feed(flip % 2 === 1 ? before(1 + flip) : after(1 + flip), tsPackets(5, flip % 2 === 1 ? 256 : 211));
      }
      expect(checks[1]?.stopped).toBe(true);
      expect(checks).toHaveLength(2);
      clock.now = 12_999;
      await feed(tsPackets(5, 256));
      expect(checks).toHaveLength(2);
      clock.now = 13_000;
      await feed(tsPackets(5, 256));
      expect(checks).toHaveLength(3);
      expect(checks[2]?.stopped).toBe(false);

      // And the one after that six seconds later, as the tables have not settled.
      clock.now = 13_500;
      await feed(after(7), tsPackets(5, 211));
      expect(checks[2]?.stopped).toBe(true);
      clock.now = 18_999;
      await feed(tsPackets(5, 211));
      expect(checks).toHaveLength(3);
      clock.now = 19_000;
      await feed(tsPackets(5, 211));
      expect(checks).toHaveLength(4);
      readers.closeAll();
    });

    test("takes the first tables of a new connection for no change", async () => {
      const { engine, checks, clock, readers, feed } = await reading();
      await feed(before(), tsPackets(5, 256));
      checks[0]?.end("decoded");
      await settle();
      engine.bodies[0]?.close();
      await vi.waitFor(() => {
        expect(engine.bodies).toHaveLength(2);
      });
      clock.now = 5000;
      // The broadcast changed while the reader was away: that is this connection's layout from its start.
      await feed(after(), tsPackets(5, 211));
      expect(checks).toHaveLength(1);
      readers.closeAll();
    });
  });
});
