import { describe, expect, it } from "vitest";
import { favouritePathHint, hyperactiveHint } from "../src/hints.ts";

describe("hyperactiveHint", () => {
  it("says what Normal gives the streams nobody watches while it is off", () => {
    const hint = hyperactiveHint("normal", { maxPaths: 0, failoverSeconds: 8 });
    expect(hint).toMatch(/^Off: a stream someone watches has an engine of its own and a hot standby on every other/);
    expect(hint).toContain("The others share one engine per network path, with no standby");
    expect(hyperactiveHint(undefined, undefined)).toBe(hint);
  });

  it("says every stream has its own engine and standbys while it is on, with the configured paths", () => {
    const hint = hyperactiveHint("hyperactive", { maxPaths: 2, failoverSeconds: 8 });
    expect(hint).toMatch(
      /^On: every stream has an engine of its own, and a hot standby on up to 2 other network paths/,
    );
    expect(hint).toContain("much more memory and download");
  });

  it("doesn't say that Hyperactive ends by itself", () => {
    for (const mode of ["normal", "hyperactive"] as const) {
      expect(hyperactiveHint(mode, undefined)).not.toMatch(/minute|timeout|back to Normal/i);
    }
  });
});

describe("favouritePathHint", () => {
  const vpn = { id: "wg:vpn", label: "vpn", unavailable: null };

  it("says streams stay on their path with no favourite", () => {
    const none = { text: "None: a stream stays on its path until that fails.", caution: false };
    expect(favouritePathHint(undefined, 20, "hyperactive")).toEqual(none);
    expect(favouritePathHint({ id: null, label: "None", unavailable: null }, 20, "normal")).toEqual(none);
  });

  it("says when a stream moves in Hyperactive, with the configured time", () => {
    const hint = favouritePathHint(vpn, 45, "hyperactive");
    expect(hint.caution).toBe(false);
    expect(hint.text).toContain("vpn: a stream on another path moves to it");
    expect(hint.text).toContain("hot for 45 s without a break");
    expect(hint.text).toContain("New streams start on it.");
  });

  it("says only the streams someone watches move in Normal", () => {
    const hint = favouritePathHint(vpn, 20, "normal");
    expect(hint.caution).toBe(false);
    expect(hint.text).toContain("vpn: a stream someone watches moves to it");
    expect(hint.text).toContain("New streams start on it, and the others stay where they are.");
  });

  it("warns why no stream can move to a favourite that is down, off or unknown", () => {
    expect(favouritePathHint({ ...vpn, unavailable: "down" }, 20, "hyperactive")).toEqual({
      text: "vpn is down: streams stay where they are, and they move to it once it is back.",
      caution: true,
    });
    expect(favouritePathHint({ ...vpn, unavailable: "down" }, 20, "normal")).toEqual({
      text: "vpn is down: streams stay where they are, and the ones someone watches move to it once it is back.",
      caution: true,
    });
    expect(favouritePathHint({ id: "direct", label: "Direct", unavailable: "off" }, 20, "hyperactive")).toEqual({
      text: "Direct is off while WireGuard only is on: streams stay where they are.",
      caution: true,
    });
    const unknown = favouritePathHint({ ...vpn, unavailable: "unknown" }, 20, "normal");
    expect(unknown.caution).toBe(true);
    expect(unknown.text).toContain("gateway doesn't report vpn");
  });
});
