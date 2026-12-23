import { describe, expect, it } from "vitest";
import { groupStreams, placeTaker } from "../src/stream-order.ts";

/** Streams named by a letter each: a capital for an enabled one, a small letter for a disabled one. */
function streams(letters: string): { id: string; enabled: boolean }[] {
  return Array.from(letters, (letter) => ({ id: letter.toLowerCase(), enabled: letter !== letter.toLowerCase() }));
}

function ids(group: { id: string }[]): string {
  return group.map((stream) => stream.id).join("");
}

function grouped(letters: string): { enabled: string; disabled: string } {
  const { enabled, disabled } = groupStreams(streams(letters));
  return { enabled: ids(enabled), disabled: ids(disabled) };
}

describe("groupStreams", () => {
  it("puts the disabled streams in a group of their own, both groups in the list's order", () => {
    expect(grouped("AbCdE")).toEqual({ enabled: "ace", disabled: "bd" });
  });

  it("puts a stream that is enabled again back where it was", () => {
    expect(grouped("ABCdE")).toEqual({ enabled: "abce", disabled: "d" });
  });

  it("leaves a group empty when no stream is in it", () => {
    expect(grouped("ABC")).toEqual({ enabled: "abc", disabled: "" });
    expect(grouped("abc")).toEqual({ enabled: "", disabled: "abc" });
    expect(grouped("")).toEqual({ enabled: "", disabled: "" });
  });
});

describe("placeTaker", () => {
  it("is the next stream of the group that the stream left", () => {
    // b was just disabled: c, after it, is disabled too, so d is where b was.
    expect(placeTaker(streams("AbcDE"), "b")).toBe("d");
    // b was just enabled, from between a and d.
    expect(placeTaker(streams("aBCde"), "b")).toBe("d");
  });

  it("is the last stream of that group when the one that left was at its end", () => {
    expect(placeTaker(streams("ABcd"), "c")).toBe("b");
  });

  it("is the stream itself when no other was in that group", () => {
    expect(placeTaker(streams("abc"), "b")).toBe("b");
  });
});
