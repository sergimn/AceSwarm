import { describe, expect, it } from "vitest";
import { bencode, compactPeers, inputCommand, parseAnnounce, percentDecodeBytes, Swarm } from "../tracker.ts";

describe("tracker", () => {
  it("stops and starts a broadcast's input container, and nothing else", () => {
    expect(inputCommand("POST", "/inputs/bc4/stop")).toEqual(["docker", "stop", "aceswarm-broadcast-input-4"]);
    expect(inputCommand("POST", "/inputs/bc12/start")).toEqual(["docker", "start", "aceswarm-broadcast-input-12"]);
    expect(inputCommand("GET", "/inputs/bc4/stop")).toBeUndefined();
    expect(inputCommand("POST", "/inputs/bc4/rm")).toBeUndefined();
    expect(inputCommand("POST", "/inputs/bc4;rm/stop")).toBeUndefined();
    expect(inputCommand("POST", "/inputs/x/stop")).toBeUndefined();
  });

  it("starts a broadcast's input again with one of the layouts it knows", () => {
    expect(inputCommand("POST", "/inputs/bc3/layout/hevc")).toEqual([
      "bash",
      expect.stringMatching(/\/e2e\/broadcast\.sh$/),
      "input",
      "3",
      "hevc",
    ]);
    expect(inputCommand("POST", "/inputs/bc12/layout/moved")?.slice(2)).toEqual(["input", "12", "moved"]);
    expect(inputCommand("POST", "/inputs/bc3/layout/default")?.slice(2)).toEqual(["input", "3", "default"]);
    expect(inputCommand("GET", "/inputs/bc3/layout/hevc")).toBeUndefined();
    expect(inputCommand("POST", "/inputs/bc3/layout/vp9")).toBeUndefined();
    expect(inputCommand("POST", "/inputs/bc3/layout/hevc;id")).toBeUndefined();
    expect(inputCommand("POST", "/inputs/bc3/layout/")).toBeUndefined();
  });

  const infoHash = Buffer.from("7ff57ff270e8fa6851c61af6765009a93de110ae", "hex");
  const escaped = [...infoHash].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");

  it("bencodes dictionaries with sorted keys", () => {
    expect(bencode({ peers: Buffer.from([1, 2]), interval: 15, "min interval": 5 }).toString("latin1")).toBe(
      "d8:intervali15e12:min intervali5e5:peers2:\u{1}\u{2}e",
    );
    expect(bencode(["a", 1]).toString()).toBe("l1:ai1ee");
  });

  it("decodes raw bytes from the query string", () => {
    expect(percentDecodeBytes(escaped)).toEqual(infoHash);
    // Unreserved characters stand for themselves, as Acestream sends them.
    expect(percentDecodeBytes("-%C9b")).toEqual(Buffer.from([0x2d, 0xc9, 0x62]));
  });

  it("parses announces and rejects bad ones", () => {
    expect(parseAnnounce(`info_hash=${escaped}&peer_id=x&port=8621&compact=1&event=started`)).toEqual({
      infoHash: infoHash.toString("hex"),
      port: 8621,
      event: "started",
      compact: true,
    });
    expect(parseAnnounce(`info_hash=${escaped}&port=0`)).toBeUndefined();
    expect(parseAnnounce("info_hash=short&port=8621")).toBeUndefined();
  });

  it("returns the other live peers and remembers every announce", () => {
    const swarm = new Swarm();
    const announce = { infoHash: "ab", port: 7764, event: undefined, compact: true };
    expect(swarm.announce(announce, "192.0.2.2", 1000)).toEqual([]);
    expect(swarm.announce({ ...announce, port: 8621 }, "192.0.2.3", 2000)).toEqual([
      { ip: "192.0.2.2", port: 7764, seen: 1000 },
    ]);
    // A peer that stopped announcing two minutes ago is gone.
    expect(swarm.announce({ ...announce, port: 8621 }, "192.0.2.1", 200_000)).toEqual([]);
    expect(swarm.stats()["ab"]?.map(({ ip }) => ip)).toEqual(["192.0.2.2", "192.0.2.3", "192.0.2.1"]);
  });

  it("packs peers as 6 bytes each", () => {
    expect(compactPeers([{ ip: "192.0.2.2", port: 7764, seen: 0 }])).toEqual(Buffer.from([192, 0, 2, 2, 0x1e, 0x54]));
  });
});
