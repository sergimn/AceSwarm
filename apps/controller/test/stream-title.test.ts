import { createLogger } from "@aceswarm/shared/logger";
import { describe, expect, test } from "vitest";
import { EngineError } from "../src/acestream.ts";
import { defaultStreamName, isUnnamed, type StreamConfig } from "../src/stream-store.ts";
import { nameFromTitle, StreamTitle, TITLE_RETRY_MS } from "../src/stream-title.ts";

const ACE_ID = "a".repeat(40);
const ONE = "1".repeat(40);
const TWO = "2".repeat(40);
const engineA = { containerId: "a", baseUrl: "http://172.31.250.10:6878" };
const engineB = { containerId: "b", baseUrl: "http://172.31.250.11:6878" };

function title(answers = new Map<string, unknown>(), name = defaultStreamName(ACE_ID)) {
  const clock = { now: Date.parse("2026-12-03T12:00:00.000Z") };
  const asked: { baseUrl: string; infohash: string }[] = [];
  const named: string[] = [];
  const stored = { stream: { id: "s1", aceId: ACE_ID, name } as StreamConfig | undefined };
  const instance = new StreamTitle("s1", {
    ace: {
      contentName: (baseUrl, infohash) => {
        asked.push({ baseUrl, infohash });
        const ask = `${baseUrl} ${infohash}`;
        const answer = answers.has(ask) ? answers.get(ask) : "Channel One HD";
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
    },
    store: {
      get: () => stored.stream,
      nameIfUnnamed: (_id, newName) => {
        const stream = stored.stream;
        if (stream === undefined || !isUnnamed(stream) || stream.name === newName) {
          return Promise.resolve(undefined);
        }
        stored.stream = { ...stream, name: newName };
        return Promise.resolve(stored.stream);
      },
    },
    logger: createLogger("test", "silent"),
    named: (stream) => {
      named.push(stream.name);
    },
    now: () => clock.now,
  });
  return { instance, asked, named, stored, clock };
}

describe("nameFromTitle", () => {
  test("takes a title as it is, without the spaces around it", () => {
    expect(nameFromTitle("  Channel One HD [EN] ")).toBe("Channel One HD [EN]");
  });

  test("makes one space of line breaks, control characters and runs of spaces", () => {
    expect(nameFromTitle("Channel\r\nOne\0\u{2028}HD\t\t2")).toBe("Channel One HD 2");
  });

  test("leaves out characters that show nothing or turn the text around, and keeps emoji whole", () => {
    expect(nameFromTitle("Channel\u{200B}One \u{202E}HD\u{202C}\u{FEFF}")).toBe("ChannelOne HD");
    expect(nameFromTitle("\u{200B}\u{2060}\u{200E}")).toBeUndefined();
    expect(nameFromTitle("\u{3164}\u{3164}")).toBeUndefined();
    expect(nameFromTitle("\u{200D} \u{200C}")).toBeUndefined();
    // A family emoji is several joined by U+200D.
    expect(nameFromTitle("Kids \u{1F468}\u{200D}\u{1F467}")).toBe("Kids \u{1F468}\u{200D}\u{1F467}");
  });

  test("cuts a long title to 80 UTF-16 code units, never inside a character", () => {
    expect(nameFromTitle("x".repeat(100))).toBe("x".repeat(80));
    // 79 code units, then an emoji of two: it does not fit, and is left out whole.
    const cut = nameFromTitle(`${"x".repeat(79)}\u{1F3C6} final`);
    expect(cut).toBe("x".repeat(79));
    expect(nameFromTitle(`${"x".repeat(78)}\u{1F3C6} final`)).toBe(`${"x".repeat(78)}\u{1F3C6}`);
  });

  test("gives nothing for a title that is empty, blank or not text", () => {
    expect(nameFromTitle("")).toBeUndefined();
    expect(nameFromTitle(" \n\t ")).toBeUndefined();
    expect(nameFromTitle(null)).toBeUndefined();
    expect(nameFromTitle(undefined)).toBeUndefined();
    expect(nameFromTitle(42)).toBeUndefined();
  });
});

test("names a stream that has no name after its broadcast, from the engine it plays from, without waiting", async () => {
  const { instance, asked, named, stored } = title();
  instance.saw(engineA, ONE);
  expect(named).toEqual([]);
  await instance.settled();
  expect(asked).toEqual([{ baseUrl: engineA.baseUrl, infohash: ONE }]);
  expect(named).toEqual(["Channel One HD"]);
  expect(stored.stream?.name).toBe("Channel One HD");
  // Named once: the next polls ask nothing, on any engine and for any infohash.
  instance.saw(engineA, ONE);
  instance.saw(engineB, TWO);
  await instance.settled();
  expect(asked).toHaveLength(1);
});

test("never asks for a stream that has a name of its own", async () => {
  const { instance, asked, named } = title(new Map(), "My channel");
  instance.saw(engineA, ONE);
  await instance.settled();
  expect(asked).toEqual([]);
  expect(named).toEqual([]);
});

test("asks nothing while the stats tell no infohash, or once the stream is gone", async () => {
  const { instance, asked, stored } = title();
  instance.saw(engineA, undefined);
  stored.stream = undefined;
  instance.saw(engineA, ONE);
  await instance.settled();
  expect(asked).toEqual([]);
});

test("asks no more once the broadcast's title is the name the stream has", async () => {
  const { instance, asked, named } = title(new Map([[`${engineA.baseUrl} ${ONE}`, defaultStreamName(ACE_ID)]]));
  instance.saw(engineA, ONE);
  await instance.settled();
  instance.saw(engineB, ONE);
  await instance.settled();
  expect(asked).toHaveLength(1);
  expect(named).toEqual([]);
});

test("takes the title again once someone set the stream's name back to its first one", async () => {
  const { instance, asked, named, stored, clock } = title();
  instance.saw(engineA, ONE);
  await instance.settled();
  stored.stream = { ...stored.stream!, name: defaultStreamName(ACE_ID) };
  // The engine asked already is asked again after a while.
  instance.saw(engineA, ONE);
  await instance.settled();
  expect(asked).toHaveLength(1);
  clock.now += TITLE_RETRY_MS;
  instance.saw(engineA, ONE);
  await instance.settled();
  expect(asked).toHaveLength(2);
  expect(named).toEqual(["Channel One HD", "Channel One HD"]);
});

test("a name given while the engine was asked wins over the broadcast's title", async () => {
  const { instance, named, stored } = title();
  instance.saw(engineA, ONE);
  stored.stream = { ...stored.stream!, name: "Mine" };
  await instance.settled();
  expect(named).toEqual([]);
  expect(stored.stream.name).toBe("Mine");
});

test("an engine that gave no title is asked again only after a while; another engine at once", async () => {
  const { instance, asked, named, clock } = title(
    new Map<string, unknown>([
      [`${engineA.baseUrl} ${ONE}`, new EngineError("content name: cannot load")],
      [`${engineB.baseUrl} ${ONE}`, "  "],
    ]),
  );
  instance.saw(engineA, ONE);
  await instance.settled();
  instance.saw(engineA, ONE);
  clock.now += TITLE_RETRY_MS - 1;
  instance.saw(engineA, ONE);
  await instance.settled();
  expect(asked).toHaveLength(1);
  // An engine with a blank title is no better.
  instance.saw(engineB, ONE);
  await instance.settled();
  expect(asked).toHaveLength(2);
  expect(named).toEqual([]);
  clock.now += 1;
  instance.saw(engineA, ONE);
  await instance.settled();
  expect(asked).toHaveLength(3);
});
