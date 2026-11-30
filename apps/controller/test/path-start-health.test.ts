import { describe, expect, it } from "vitest";
import {
  PathStartHealth,
  type OpenAttempt,
  type OpenResult,
  type StartHealthChange,
} from "../src/path-start-health.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** A try of `stream` on `path` that ended at `at` seconds, after 45 seconds. */
function attempt(
  stream: string,
  path: string,
  result: OpenResult,
  at: number,
  playingOn: string | null = null,
): OpenAttempt {
  return { stream, path, result, startedAt: (at - 45) * SECOND, endedAt: at * SECOND, playingOn };
}

/** The direct path, up or down, and a VPN path that is up. */
function paths(directUp: boolean): { id: string; up: boolean }[] {
  return [
    { id: "direct", up: directUp },
    { id: "wg:one", up: true },
  ];
}

/** A try from a stream's kept transport file. */
function fromFile(stream: string, path: string, result: OpenResult, at: number): OpenAttempt {
  return { ...attempt(stream, path, result, at), via: "kept-file" };
}

/** A stream played on `path` from its kept transport file, at `at` seconds. */
function played(health: PathStartHealth, path: string, at: number): void {
  health.playedFromFile(path, at * SECOND);
}

/** Makes the direct path failing: two streams that play on the VPN could not load their content there. */
function failing(health: PathStartHealth): void {
  health.record(attempt("a", "direct", "load-failed", 100, "wg:one"));
  health.record(attempt("b", "direct", "load-failed", 110, "wg:one"));
  expect(health.get("direct").state).toBe("failing");
}

function ledger(): { health: PathStartHealth; changes: StartHealthChange[] } {
  const changes: StartHealthChange[] = [];
  const health = new PathStartHealth({
    onChange: (change) => {
      changes.push(change);
    },
  });
  return { health, changes };
}

describe("PathStartHealth", () => {
  it("says ok for a path nothing was recorded on", () => {
    expect(new PathStartHealth().get("direct")).toEqual({ state: "ok", since: null, reason: null });
  });

  it("does not blame a path for a stream that fails on every path", () => {
    const { health, changes } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100));
    health.record(attempt("a", "wg:one", "load-failed", 200));
    health.record(attempt("a", "direct", "load-failed", 300));
    expect(health.get("direct").state).toBe("ok");
    expect(health.get("wg:one").state).toBe("ok");
    expect(changes).toEqual([]);
  });

  it("suspects a path where a stream that plays from another path could not load its content", () => {
    const { health, changes } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100, "wg:one"));
    expect(health.get("direct")).toEqual({
      state: "suspect",
      since: 100 * SECOND,
      reason: "one stream could not load its content here, while it loads on another path",
    });
    expect(changes).toEqual([
      { path: "direct", from: "ok", to: "suspect", why: "stream a could not load its content here", streams: ["a"] },
    ]);
  });

  it("does not count a failure of a stream that plays from that same path", () => {
    const { health } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100, "direct"));
    expect(health.get("direct").state).toBe("ok");
  });

  it("stays suspect however often the same stream fails", () => {
    const { health } = ledger();
    for (const at of [100, 150, 200, 250]) {
      health.record(attempt("a", "direct", "load-failed", at, "wg:one"));
    }
    expect(health.get("direct")).toMatchObject({ state: "suspect", since: 100 * SECOND });
  });

  it("says failing once two streams that play elsewhere fail within the window", () => {
    const { health, changes } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100, "wg:one"));
    health.record(attempt("b", "direct", "load-failed", 190, "wg:two"));
    expect(health.get("direct")).toEqual({
      state: "failing",
      since: 190 * SECOND,
      reason: "several streams could not load their content here, while they load on other paths",
    });
    expect(changes.at(-1)).toMatchObject({ from: "suspect", to: "failing", streams: ["a", "b"] });
  });

  it("says failing at once for a decisive try, such as a canary's, of a stream that plays elsewhere", () => {
    const { health, changes } = ledger();
    health.record({ ...attempt("a", "direct", "load-failed", 100, "wg:one"), decisive: true });
    expect(health.get("direct")).toEqual({
      state: "failing",
      since: 100 * SECOND,
      reason: "a canary engine could not load a stream's content here, while it loads on another path",
    });
    expect(changes).toEqual([
      {
        path: "direct",
        from: "ok",
        to: "failing",
        why: "stream a could not load its content here (canary)",
        streams: ["a"],
      },
    ]);
  });

  it("says nothing of a decisive try of a stream that doesn't load elsewhere", () => {
    const { health } = ledger();
    health.record({ ...attempt("a", "direct", "load-failed", 100), decisive: true });
    expect(health.get("direct").state).toBe("ok");
  });

  it("stays suspect when the second stream fails after the window", () => {
    const { health } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100, "wg:one"));
    health.record(attempt("b", "direct", "load-failed", 100 + 121, "wg:one"));
    expect(health.get("direct").state).toBe("suspect");
    // The second stream's failure is the one that still adds up.
    health.record(attempt("c", "direct", "load-failed", 100 + 200, "wg:one"));
    expect(health.get("direct").state).toBe("failing");
  });

  it("blames the path when the stream opened on another path shortly before", () => {
    const { health } = ledger();
    health.record(attempt("a", "wg:one", "opened", 100));
    health.record(attempt("a", "direct", "load-failed", 100 + 120));
    expect(health.get("direct").state).toBe("suspect");
  });

  it("does not blame the path when the stream's open on another path is older than the window", () => {
    const { health } = ledger();
    health.record(attempt("a", "wg:one", "opened", 100));
    health.record(attempt("a", "direct", "load-failed", 100 + 121));
    expect(health.get("direct").state).toBe("ok");
  });

  it("blames the path afterwards, when the stream opens on another path within the window", () => {
    const { health } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100));
    health.record(attempt("a", "direct", "load-failed", 200));
    expect(health.get("direct").state).toBe("ok");
    health.record(attempt("a", "wg:one", "opened", 230));
    // Since the failure it holds against the path, not since the open that showed whose it was.
    expect(health.get("direct")).toMatchObject({ state: "suspect", since: 200 * SECOND });
    expect(health.get("wg:one").state).toBe("ok");
  });

  it("drops a failure once the window passed without an open elsewhere", () => {
    const { health } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100));
    health.record(attempt("a", "wg:one", "opened", 100 + 121));
    expect(health.get("direct").state).toBe("ok");
  });

  it("is ok again as soon as a session opens on the path, from any state", () => {
    const { health, changes } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100, "wg:one"));
    health.record(attempt("b", "direct", "load-failed", 110, "wg:one"));
    expect(health.get("direct").state).toBe("failing");
    health.record(attempt("c", "direct", "opened", 150));
    expect(health.get("direct")).toEqual({ state: "ok", since: 150 * SECOND, reason: null });
    expect(changes.at(-1)).toEqual({
      path: "direct",
      from: "failing",
      to: "ok",
      why: "a session opened here",
      streams: ["a", "b"],
    });
    // What failed before the open no longer adds up with what fails after it.
    health.record(attempt("a", "direct", "load-failed", 160, "wg:one"));
    expect(health.get("direct").state).toBe("suspect");
  });

  it("does not hold a failure against a path that opened a session after it", () => {
    const { health } = ledger();
    health.record(attempt("a", "direct", "load-failed", 100));
    health.record(attempt("b", "direct", "opened", 110));
    health.record(attempt("a", "wg:one", "opened", 120));
    expect(health.get("direct").state).toBe("ok");
  });

  it("ignores a try that ended some other way", () => {
    const { health } = ledger();
    health.record(attempt("a", "direct", "other", 100, "wg:one"));
    expect(health.get("direct").state).toBe("ok");
    health.record(attempt("a", "direct", "load-failed", 110, "wg:one"));
    health.record(attempt("b", "direct", "other", 120));
    expect(health.get("direct").state).toBe("suspect");
  });

  describe("a path that is down", () => {
    it("loses what was held against it, and nothing counts meanwhile", () => {
      const { health, changes } = ledger();
      health.observe(paths(true), 0);
      health.record(attempt("a", "direct", "load-failed", 100, "wg:one"));
      health.record(attempt("b", "direct", "load-failed", 110, "wg:one"));
      health.observe(paths(false), 120 * SECOND);
      expect(health.get("direct")).toEqual({ state: "ok", since: 120 * SECOND, reason: null });
      expect(changes.at(-1)).toMatchObject({ from: "failing", to: "ok", why: "the path went down" });
      health.record(attempt("a", "direct", "load-failed", 130, "wg:one"));
      expect(health.get("direct").state).toBe("ok");
    });

    it("starts ok when it comes back, whatever began while it was down", () => {
      const { health } = ledger();
      health.observe(paths(false), 0);
      health.observe(paths(true), 100 * SECOND);
      // Began at 95 s, while the path was down.
      health.record(attempt("a", "direct", "load-failed", 140, "wg:one"));
      expect(health.get("direct").state).toBe("ok");
      health.record(attempt("a", "direct", "load-failed", 200, "wg:one"));
      expect(health.get("direct").state).toBe("suspect");
    });

    it("drops the failures that waited for an open elsewhere", () => {
      const { health } = ledger();
      health.observe(paths(true), 0);
      health.record(attempt("a", "direct", "load-failed", 100));
      health.observe(paths(false), 105 * SECOND);
      health.observe(paths(true), 110 * SECOND);
      health.record(attempt("a", "wg:one", "opened", 120));
      expect(health.get("direct").state).toBe("ok");
    });

    it("forgets a path the gateway no longer has", () => {
      const { health, changes } = ledger();
      health.observe(paths(true), 0);
      health.record(attempt("a", "wg:one", "load-failed", 100, "direct"));
      health.observe([{ id: "direct", up: true }], 110 * SECOND);
      expect(health.get("wg:one")).toEqual({ state: "ok", since: null, reason: null });
      expect(changes.at(-1)).toMatchObject({ path: "wg:one", to: "ok", why: "the path is gone" });
    });
  });

  describe("streams played from a kept transport file", () => {
    it("make a failing path known-only, as they need no lookup: streams that have a file start there", () => {
      const { health, changes } = ledger();
      failing(health);
      // The engine opens a stale file too: a session from the file alone says nothing.
      health.record(fromFile("c", "direct", "opened", 115));
      expect(health.get("direct").state).toBe("failing");
      played(health, "direct", 120);
      expect(health.get("direct")).toEqual({
        state: "known-only",
        since: 120 * SECOND,
        reason: expect.stringContaining("from its kept transport file") as string,
      });
      expect(changes.at(-1)).toMatchObject({ path: "direct", from: "failing", to: "known-only" });

      // More streams that can't load their content there leave it so.
      health.record(attempt("d", "direct", "load-failed", 130, "wg:one"));
      expect(health.get("direct").state).toBe("known-only");
    });

    it("never make a path ok, and their failures count for nothing", () => {
      const { health } = ledger();
      health.record(attempt("a", "direct", "load-failed", 100, "wg:one"));
      health.record(fromFile("a", "direct", "opened", 110));
      played(health, "direct", 110);
      expect(health.get("direct").state).toBe("suspect");
      health.record(fromFile("b", "direct", "load-failed", 120));
      health.record(fromFile("c", "wg:one", "load-failed", 120));
      expect(health.get("direct").state).toBe("suspect");
      expect(health.get("wg:one").state).toBe("ok");

      // Once it would be failing, it is known-only: a stream played there from its file already.
      health.record(attempt("b", "direct", "load-failed", 130, "wg:one"));
      expect(health.get("direct").state).toBe("known-only");
    });

    it("say nothing about a stream loading elsewhere", () => {
      const { health } = ledger();
      health.record(fromFile("a", "wg:one", "opened", 100));
      played(health, "wg:one", 100);
      health.record(attempt("a", "direct", "load-failed", 110));
      expect(health.get("direct").state).toBe("ok");
    });

    it("leave the path once a session opens there by a stream's identifier, or the path goes down", () => {
      const { health } = ledger();
      health.observe(paths(true), 0);
      failing(health);
      played(health, "direct", 120);
      health.record(attempt("c", "direct", "opened", 130));
      expect(health.get("direct")).toEqual({ state: "ok", since: 130 * SECOND, reason: null });
      // What made it known-only went with it.
      health.record(attempt("a", "direct", "load-failed", 200, "wg:one"));
      health.record(attempt("b", "direct", "load-failed", 210, "wg:one"));
      expect(health.get("direct").state).toBe("failing");

      played(health, "direct", 220);
      health.observe(paths(false), 230 * SECOND);
      health.observe(paths(true), 240 * SECOND);
      expect(health.get("direct").state).toBe("ok");
      played(health, "direct", 250);
      health.record(attempt("a", "direct", "load-failed", 300, "wg:one"));
      health.record(attempt("b", "direct", "load-failed", 310, "wg:one"));
      expect(health.get("direct").state).toBe("known-only");
    });

    it("count for nothing while the path is down", () => {
      const { health } = ledger();
      health.observe(paths(true), 0);
      failing(health);
      health.observe(paths(false), 115 * SECOND);
      played(health, "direct", 120);
      health.observe(paths(true), 125 * SECOND);
      health.record(attempt("a", "direct", "load-failed", 200, "wg:one"));
      health.record(attempt("b", "direct", "load-failed", 210, "wg:one"));
      expect(health.get("direct").state).toBe("failing");
    });
  });

  it("keeps its own window", () => {
    const health = new PathStartHealth({ windowMs: 10 * MINUTE });
    health.record(attempt("a", "direct", "load-failed", 100, "wg:one"));
    health.record(attempt("b", "direct", "load-failed", 100 + 500, "wg:one"));
    expect(health.get("direct").state).toBe("failing");
  });
});
