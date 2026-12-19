import { describe, expect, it } from "vitest";
import { TAKE_OVER_PATIENCE_MS } from "../src/key-frame-starts.ts";
import { Encoder, readPackets } from "./es-fixtures.ts";
import { open, recordingSink, type RecordingSink } from "./reader-fixtures.ts";
import { concatBytes, tablePackets, type TableStream } from "./ts-fixtures.ts";

const H264: TableStream[] = [
  { pid: 256, type: 0x1b },
  { pid: 257, type: 0x0f },
];
const HEVC: TableStream[] = [
  { pid: 256, type: 0x24 },
  { pid: 257, type: 0x0f },
];
const START = 900_000;

/** The packets of a picture whose PES header says it has no timestamp, as some broadcasts send key frames. */
function untimed(packets: Uint8Array): Uint8Array {
  const copy = Uint8Array.from(packets);
  const at = Buffer.from(copy).indexOf(Buffer.from([0, 0, 1, 0xe0]));
  // The PTS and DTS flags; the timestamp's bytes stay as stuffing, which the header's length covers.
  copy[at + 7] = 0;
  return copy;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/** What a reader whose owner asks for nothing passes on of the same stream. */
async function plainly(...parts: Uint8Array[]): Promise<Uint8Array> {
  const { sink, feed } = open();
  await feed(...parts);
  return sink.bytes();
}

/** The stream's tables in front of the rest, as a new run gets them; returns the rest. */
function afterTables(sink: RecordingSink): Uint8Array {
  const bytes = sink.bytes();
  expect(readPackets(bytes.subarray(0, 2 * 188)).map((packet) => packet.pid)).toEqual([0, 0x10_00]);
  return bytes.subarray(2 * 188);
}

/** A reader of an H.264 stream, and an encoder of its pictures with their sound. */
function reading() {
  const opened = open();
  const encoder = new Encoder({ video: 256, audio: 257, start: START });
  return { ...opened, encoder };
}

describe("readSource handing over to a new run when its owner asks", () => {
  it("hands over right before the next key frame: the old sink ends there, the new one begins with the tables and then that picture", async () => {
    const { sink, feed, reader, encoder } = reading();
    const before = concatBytes(tablePackets(H264), encoder.picture("idr"), encoder.picture("p"));
    await feed(before);
    const next = recordingSink();
    let asked = 0;
    reader.handOver?.(() => {
      asked += 1;
      return next;
    });
    // Pictures that are no key frames go on to the old run.
    const meanwhile = concatBytes(encoder.picture("p"), encoder.picture("p"));
    await feed(meanwhile);
    expect(asked).toBe(0);
    expect(sink.ended).toBe(false);

    const last = encoder.picture("p");
    const from = concatBytes(encoder.picture("idr"), encoder.picture("p"));
    await feed(concatBytes(last, from));
    expect(asked).toBe(1);
    expect(sink.ended).toBe(true);
    expect(sink.late).toBe(0);
    expect(next.ended).toBe(false);
    // Nothing is lost between them, and nothing is passed on twice.
    expect(same(sink.bytes(), await plainly(before, meanwhile, last))).toBe(true);
    expect(same(afterTables(next), from)).toBe(true);

    // Asked once: the new sink gets the rest as it comes.
    const more = encoder.picture("idr");
    await feed(more);
    expect(asked).toBe(1);
    expect(same(afterTables(next), concatBytes(from, more))).toBe(true);
  });

  it("skips an HEVC key frame without a timestamp, which ffmpeg can't start a copy on, for the next one that has one", async () => {
    const opened = open();
    const encoder = new Encoder({ video: 256, audio: 257, start: START, codec: "hevc" });
    const { sink, feed, reader } = opened;
    const before = concatBytes(tablePackets(HEVC), encoder.picture("idr"));
    await feed(before);
    const next = recordingSink();
    reader.handOver?.(() => next);

    const meanwhile = concatBytes(encoder.picture("p"), untimed(encoder.video("idr")), encoder.picture("p"));
    await feed(meanwhile);
    expect(sink.ended).toBe(false);

    const from = concatBytes(encoder.picture("idr"), encoder.picture("p"));
    await feed(from);
    expect(sink.ended).toBe(true);
    expect(same(sink.bytes(), await plainly(before, meanwhile))).toBe(true);
    expect(same(afterTables(next), from)).toBe(true);
  });

  it("takes any picture with a timestamp once it waited long enough for a key frame", async () => {
    const { sink, feed, reader, encoder, clock } = reading();
    await feed(tablePackets(H264), encoder.picture("idr"));
    const next = recordingSink();
    reader.handOver?.(() => next);
    await feed(encoder.picture("p"));
    expect(sink.ended).toBe(false);

    clock.now += TAKE_OVER_PATIENCE_MS;
    const from = encoder.picture("p");
    await feed(from);
    expect(sink.ended).toBe(true);
    expect(same(afterTables(next), from)).toBe(true);
  });

  it("goes on with the same sink when the owner hands over none", async () => {
    const { sink, feed, reader, encoder } = reading();
    const before = concatBytes(tablePackets(H264), encoder.picture("idr"));
    await feed(before);
    reader.handOver?.(() => undefined);
    const after = concatBytes(encoder.picture("idr"), encoder.picture("p"));
    await feed(after);
    expect(sink.ended).toBe(false);
    expect(same(sink.bytes(), await plainly(before, after))).toBe(true);
  });

  it("waits for the stream's first tables, so the new run knows what it reads", async () => {
    const { feed, reader, encoder } = reading();
    const next = recordingSink();
    let asked = 0;
    reader.handOver?.(() => {
      asked += 1;
      return next;
    });
    // A key frame before any tables is held back with the stream, for the run that knows its layout.
    await feed(encoder.picture("idr"));
    expect(asked).toBe(0);

    const after = encoder.picture("idr");
    await feed(tablePackets(H264), after);
    expect(asked).toBe(1);
    expect(same(afterTables(next), after)).toBe(true);
  });

  it("takes the latest ask only", async () => {
    const { feed, reader, encoder } = reading();
    await feed(tablePackets(H264), encoder.picture("idr"));
    const asks: string[] = [];
    reader.handOver?.(() => {
      asks.push("first");
      return undefined;
    });
    reader.handOver?.(() => {
      asks.push("second");
      return undefined;
    });
    await feed(encoder.picture("idr"));
    expect(asks).toEqual(["second"]);
  });
});
