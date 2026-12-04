import { describe, expect, test } from "vitest";
import { FirstPcr, LastPcrs, pcrAhead, pcrOf } from "../src/pcr.ts";
import { TsPackets } from "../src/ts-packets.ts";
import { concatBytes, packetOf, pcrPacket, tsPackets } from "./ts-fixtures.ts";

/** The clock starts over after 2^33 ticks of 90 kHz. */
const WRAP_MS = 2 ** 33 / 90;

describe("the broadcast's clock in an MPEG-TS stream", () => {
  test("reads the PCR of a packet that carries one, in ms", () => {
    expect(pcrOf(pcrPacket(0), 0)).toBe(0);
    expect(pcrOf(pcrPacket(1000), 0)).toBe(1000);
    // Above 32 bits of ticks: the clock's base has 33.
    expect(pcrOf(pcrPacket(60_000_000), 0)).toBe(60_000_000);
    // As ffmpeg's muxer writes it: a base of 126 000 ticks (1.4 s), with its reserved bits set.
    expect(pcrOf(packetOf("4741003007100000f6187e00"), 0)).toBe(1400);
    // At an offset, as in a chunk of several packets.
    const chunk = concatBytes(tsPackets(2), pcrPacket(2500));
    expect(pcrOf(chunk, 376)).toBe(2500);
  });

  test("finds none in a packet without one", () => {
    // A payload only.
    expect(pcrOf(tsPackets(1), 0)).toBeUndefined();
    // Also one whose payload begins as an adaptation field with a PCR would.
    const payload = pcrPacket(1000);
    payload[3] = ((payload[3] ?? 0) & 0xcf) | 0x10;
    expect(pcrOf(payload, 0)).toBeUndefined();
    // An adaptation field whose flags name no PCR.
    const stuffed = pcrPacket(1000);
    stuffed[5] = 0;
    expect(pcrOf(stuffed, 0)).toBeUndefined();
    // An adaptation field too short to hold one.
    const short = pcrPacket(1000);
    short[4] = 1;
    expect(pcrOf(short, 0)).toBeUndefined();
  });

  test("tells how far one reading is ahead of another, also over the clock's wrap", () => {
    expect(pcrAhead(5000, 2000)).toBe(3000);
    expect(pcrAhead(2000, 5000)).toBe(-3000);
    expect(pcrAhead(1500, 1500)).toBe(0);
    // The clock started over between the two.
    expect(pcrAhead(700, WRAP_MS - 300)).toBeCloseTo(1000, 6);
    expect(pcrAhead(WRAP_MS - 300, 700)).toBeCloseTo(-1000, 6);
  });

  test("keeps the first PCR of a stream, and the PID it came on", () => {
    const first = new FirstPcr();
    const stream = concatBytes(tsPackets(5, 257), pcrPacket(4000, 256), pcrPacket(4040, 256), pcrPacket(9000, 300));
    new TsPackets().push(stream, first.packet);
    expect(first.reading).toEqual({ pid: 256, ms: 4000 });
  });

  test("keeps the last PCR of each PID", () => {
    const last = new LastPcrs();
    const packets = new TsPackets();
    packets.push(concatBytes(tsPackets(5, 257), pcrPacket(4000, 256), pcrPacket(9000, 300)), last.packet);
    packets.push(concatBytes(pcrPacket(4040, 256), tsPackets(5, 256)), last.packet);
    expect(last.on(256)).toBe(4040);
    expect(last.on(300)).toBe(9000);
    expect(last.on(257)).toBeUndefined();
  });
});
