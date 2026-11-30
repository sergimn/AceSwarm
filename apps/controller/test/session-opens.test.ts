import type { PathStatus } from "@aceswarm/shared/api-types";
import { createLogger } from "@aceswarm/shared/logger";
import { Registry } from "@prometheus-io/client";
import { describe, expect, it } from "vitest";
import { EngineError, SessionRefusedError } from "../src/acestream.ts";
import { PathStartMetrics } from "../src/path-start-metrics.ts";
import { LOOKUP_FAILED_HOLD_MS, SessionOpens, failedOpenResult } from "../src/session-opens.ts";

const DIRECT_ENGINE = { containerId: "c-direct", ip: "172.30.0.10" };
const VPN_ENGINE = { containerId: "c-vpn", ip: "172.30.0.11" };
const ACE_ID = "a".repeat(40);

function path(id: string, up = true): PathStatus {
  return {
    id,
    kind: id === "direct" ? "direct" : "wireguard",
    label: id,
    up,
    rttMs: 20,
    loss: 0,
    handshakeAgeSeconds: null,
    score: 1,
    lastProbeAt: null,
    error: null,
  };
}

function setup(): {
  opens: SessionOpens;
  registry: Registry;
  clock: { now: number };
  enginePaths: Map<string, string>;
  playing: Map<string, string>;
} {
  const registry = new Registry();
  const clock = { now: Date.parse("2026-11-29T20:00:00.000Z") };
  const enginePaths = new Map([
    ["172.30.0.10", "direct"],
    ["172.30.0.11", "wg:one"],
  ]);
  const playing = new Map<string, string>();
  const opens: SessionOpens = new SessionOpens({
    // The gauge of the paths' state reads the view, as the controller's metrics do.
    metrics: new PathStartMetrics(registry, () => opens.view([path("direct"), path("wg:one"), path("wg:down", false)])),
    enginePath: (ip) => enginePaths.get(ip),
    playingOn: (stream) => playing.get(stream) ?? null,
    logger: createLogger("test", "silent"),
    now: () => clock.now,
  });
  return { opens, registry, clock, enginePaths, playing };
}

/** What an engine whose lookup is blocked answers. */
const loadFailed = (): Promise<never> => Promise.reject(new EngineError("start session: failed to load content"));
const opened = (): Promise<string> => Promise.resolve("session");

describe("failedOpenResult", () => {
  it("tells the engine's answer that it could not load the content from every other failure", () => {
    expect(failedOpenResult(new EngineError("start session: failed to load content"))).toBe("load-failed");
    expect(failedOpenResult(new EngineError("start session: empty response"))).toBe("other");
    // Not the engine's own answer: a timeout of the request, say.
    expect(failedOpenResult(new Error("failed to load content"))).toBe("other");
  });

  it("only says the content failed to load when the engine said so for every kind of id it was asked for", () => {
    const loadFailedBoth = ["start session: failed to load content", "start session: failed to load content"];
    expect(failedOpenResult(new SessionRefusedError(loadFailedBoth))).toBe("load-failed");
    // The known kind failed some other way, and the wrong kind was refused with the same words as a block.
    const mixed = ["start session: empty response", "start session: failed to load content"];
    expect(failedOpenResult(new SessionRefusedError(mixed))).toBe("other");
    expect(failedOpenResult(new SessionRefusedError([]))).toBe("other");
  });
});

describe("SessionOpens", () => {
  it("returns what the try returned and counts it on the engine's path", async () => {
    const { opens, registry, clock } = setup();
    const session = await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, () => {
      clock.now += 3000;
      return opened();
    });
    expect(session).toBe("session");
    const scrape = await registry.metrics();
    expect(scrape).toContain('aceswarm_path_session_opens_total{path="direct",result="opened",by="stream",via="id"} 1');
    expect(scrape).toContain(
      `aceswarm_path_last_session_open_timestamp_seconds{path="direct"} ${String(clock.now / 1000)}`,
    );
  });

  it("starts the counts of each path the gateway reports at zero, before its first try", async () => {
    const { opens, registry } = setup();
    opens.observe([path("direct"), path("wg:one", false)]);
    const scrape = await registry.metrics();
    for (const id of ["direct", "wg:one"]) {
      expect(scrape).toContain(
        `aceswarm_path_session_opens_total{path="${id}",result="load-failed",by="stream",via="id"} 0`,
      );
      expect(scrape).toContain(
        `aceswarm_path_session_opens_total{path="${id}",result="opened",by="standby",via="kept-file"} 0`,
      );
      expect(scrape).toContain(`aceswarm_path_session_open_seconds_count{path="${id}",result="other",via="id"} 0`);
    }
    // Once per path: a try counted since stays counted.
    await expect(
      opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, loadFailed),
    ).rejects.toThrow();
    opens.observe([path("direct"), path("wg:one")]);
    const again = await registry.metrics();
    expect(again).toContain(
      'aceswarm_path_session_opens_total{path="direct",result="load-failed",by="stream",via="id"} 1',
    );
    expect(again).toContain('aceswarm_path_session_open_seconds_count{path="direct",result="load-failed",via="id"} 1');
  });

  it("times each try it counts, by path, result and how it was asked for", async () => {
    const { opens, registry, clock } = setup();
    await expect(
      opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, () => {
        clock.now += 90_000;
        return loadFailed();
      }),
    ).rejects.toThrow();
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream", via: "kept-file" }, () => {
      clock.now += 200;
      return opened();
    });
    // An engine without a path is not counted, so not timed either.
    const none = { containerId: "c-none", ip: "172.30.0.99" };
    await opens.run({ stream: "a", engine: none, aceId: ACE_ID, by: "stream" }, opened);
    const scrape = await registry.metrics();
    const seconds = "aceswarm_path_session_open_seconds";
    expect(scrape).toContain(`${seconds}_sum{path="direct",result="load-failed",via="id"} 90`);
    expect(scrape).toContain(`${seconds}_bucket{le="80",path="direct",result="load-failed",via="id"} 0`);
    expect(scrape).toContain(`${seconds}_bucket{le="100",path="direct",result="load-failed",via="id"} 1`);
    expect(scrape).toContain(`${seconds}_sum{path="direct",result="opened",via="kept-file"} 0.2`);
    expect(scrape).toContain(`${seconds}_bucket{le="0.25",path="direct",result="opened",via="kept-file"} 1`);
    expect(scrape).not.toContain(`${seconds}_count{path=""`);
    expect(scrape.match(new RegExp(`^${seconds}_count`, "gm"))).toHaveLength(2);
  });

  it("throws what the try threw, and holds the engine's answer against the path of a stream that plays elsewhere", async () => {
    const { opens, registry, clock, playing } = setup();
    playing.set("a", "wg:one");
    const failed = opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "standby" }, () => {
      clock.now += 45_000;
      return loadFailed();
    });
    await expect(failed).rejects.toThrow("start session: failed to load content");
    const [direct, vpn] = opens.view([path("direct"), path("wg:one")]);
    expect(direct).toMatchObject({
      id: "direct",
      up: true,
      startHealth: "suspect",
      startHealthSince: "2026-11-29T20:00:45.000Z",
      startHealthReason: "one stream could not load its content here, while it loads on another path",
    });
    expect(vpn).toMatchObject({ startHealth: "ok", startHealthSince: null, startHealthReason: null });
    const scrape = await registry.metrics();
    expect(scrape).toContain(
      'aceswarm_path_session_opens_total{path="direct",result="load-failed",by="standby",via="id"} 1',
    );
    expect(scrape).not.toContain("aceswarm_path_last_session_open_timestamp_seconds{");
    expect(scrape).toContain('aceswarm_path_start_health{path="direct",state="suspect"} 1');
    expect(scrape).toContain('aceswarm_path_start_health{path="direct",state="ok"} 0');
    expect(scrape).toContain('aceswarm_path_start_health{path="wg:one",state="ok"} 1');
    // A path that is down has no value: nothing can start there, whatever the tries said.
    expect(scrape).not.toContain('path="wg:down"');
  });

  it("says failing once a second stream fails there, and ok once a session opens", async () => {
    const { opens, playing } = setup();
    playing.set("a", "wg:one");
    playing.set("b", "wg:one");
    await expect(
      opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "standby" }, loadFailed),
    ).rejects.toThrow();
    await expect(
      opens.run({ stream: "b", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "move" }, loadFailed),
    ).rejects.toThrow();
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("failing");
    await opens.run({ stream: "c", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened);
    expect(opens.view([path("direct")])[0]).toMatchObject({ startHealth: "ok", startHealthReason: null });
  });

  it("does not clear the path with a session of a content the engine already loaded", async () => {
    const { opens, registry, playing, clock } = setup();
    // The engine on the direct path loaded the content before the lookup was blocked there.
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened);
    clock.now += 60_000;
    playing.set("b", "wg:one");
    playing.set("c", "wg:one");
    const other = "b".repeat(40);
    await expect(
      opens.run({ stream: "b", engine: DIRECT_ENGINE, aceId: other, by: "standby" }, loadFailed),
    ).rejects.toThrow();
    await expect(
      opens.run({ stream: "c", engine: DIRECT_ENGINE, aceId: other, by: "standby" }, loadFailed),
    ).rejects.toThrow();
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("failing");
    // Another session of what it has needs no lookup, so it opens there all the same.
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened);
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("failing");
    expect(await registry.metrics()).toContain(
      'aceswarm_path_session_opens_total{path="direct",result="opened",by="stream",via="id"} 2',
    );
    // A new container on the same address had to load it.
    const replaced = { containerId: "c-direct-2", ip: DIRECT_ENGINE.ip };
    await opens.run({ stream: "a", engine: replaced, aceId: ACE_ID, by: "stream" }, opened);
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("ok");
  });

  it("does not move the time of the last open for a session of a content the engine already loaded", async () => {
    const { opens, registry, clock } = setup();
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened);
    const first = clock.now / 1000;
    clock.now += 60_000;
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened);
    const scrape = await registry.metrics();
    expect(scrape).toContain('aceswarm_path_session_opens_total{path="direct",result="opened",by="stream",via="id"} 2');
    expect(scrape).toContain(`aceswarm_path_last_session_open_timestamp_seconds{path="direct"} ${String(first)}`);
  });

  it("counts a session opened from a kept transport file apart, and takes a stream that played from it as a sign that such streams start", async () => {
    const { opens, registry, playing } = setup();
    playing.set("b", "wg:one");
    playing.set("c", "wg:one");
    for (const stream of ["b", "c"]) {
      await expect(
        opens.run({ stream, engine: DIRECT_ENGINE, aceId: "b".repeat(40), by: "stream" }, loadFailed),
      ).rejects.toThrow();
    }
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("failing");

    // It needs no lookup: it doesn't make the path ok, nor is it the path's last open. The engine
    // opens a stale file too: only video from it says that such streams start there.
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream", via: "kept-file" }, opened);
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("failing");
    opens.playedFromFile(DIRECT_ENGINE, false);
    const [direct] = opens.view([path("direct")]);
    expect(direct?.startHealth).toBe("known-only");
    expect(direct?.startHealthReason).toContain("kept transport file");
    const scrape = await registry.metrics();
    expect(scrape).toContain(
      'aceswarm_path_session_opens_total{path="direct",result="opened",by="stream",via="kept-file"} 1',
    );
    expect(scrape).not.toContain("aceswarm_path_last_session_open_timestamp_seconds{");
    expect(scrape).toContain('aceswarm_path_start_health{path="direct",state="known-only"} 1');

    // A failed one is counted, and holds nothing against the path, though the stream plays on another.
    playing.set("d", "direct");
    const failed = { stream: "d", engine: VPN_ENGINE, aceId: ACE_ID, by: "stream", via: "kept-file" } as const;
    await expect(opens.run(failed, loadFailed)).rejects.toThrow();
    expect(await registry.metrics()).toContain(
      'aceswarm_path_session_opens_total{path="wg:one",result="load-failed",by="stream",via="kept-file"} 1',
    );
    expect(opens.view([path("wg:one")])[0]?.startHealth).toBe("ok");
  });

  it("knows the content of a session a stream took over, after a controller restart", async () => {
    const { opens, playing } = setup();
    playing.set("b", "wg:one");
    playing.set("c", "wg:one");
    await expect(
      opens.run({ stream: "b", engine: DIRECT_ENGINE, aceId: "b".repeat(40), by: "standby" }, loadFailed),
    ).rejects.toThrow();
    await expect(
      opens.run({ stream: "c", engine: DIRECT_ENGINE, aceId: "c".repeat(40), by: "standby" }, loadFailed),
    ).rejects.toThrow();
    opens.tookOver({ engine: DIRECT_ENGINE, aceId: ACE_ID });
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened);
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("failing");
  });

  it("never lets its own count change how a try ends", async () => {
    const { opens } = setup();
    const broken = new SessionOpens({
      metrics: new PathStartMetrics(new Registry(), () => []),
      enginePath: () => "direct",
      playingOn: () => {
        throw new Error("no view");
      },
      logger: createLogger("test", "silent"),
    });
    await expect(broken.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened)).resolves.toBe(
      "session",
    );
    await expect(
      broken.run({ stream: "a", engine: VPN_ENGINE, aceId: ACE_ID, by: "stream" }, loadFailed),
    ).rejects.toThrow("failed to load content");
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("ok");
  });

  it("makes the path failing with a canary's decisive try", async () => {
    const { opens, registry, playing } = setup();
    playing.set("a", "wg:one");
    await expect(
      opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "canary", decisive: true }, loadFailed),
    ).rejects.toThrow();
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("failing");
    expect(await registry.metrics()).toContain(
      'aceswarm_path_session_opens_total{path="direct",result="load-failed",by="canary",via="id"} 1',
    );
  });

  it("clears the path with a content the engine loads for the first time", async () => {
    const { opens, playing, clock } = setup();
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened);
    clock.now += 60_000;
    playing.set("b", "wg:one");
    await expect(
      opens.run({ stream: "b", engine: DIRECT_ENGINE, aceId: "b".repeat(40), by: "standby" }, loadFailed),
    ).rejects.toThrow();
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("suspect");
    await opens.run({ stream: "c", engine: DIRECT_ENGINE, aceId: "c".repeat(40), by: "standby" }, opened);
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("ok");
  });

  it("counts a failure that is not the engine's answer, and holds it against nothing", async () => {
    const { opens, registry, playing } = setup();
    playing.set("a", "wg:one");
    const failed = opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "move" }, () =>
      Promise.reject(new Error("timeout")),
    );
    await expect(failed).rejects.toThrow("timeout");
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("ok");
    expect(await registry.metrics()).toContain(
      'aceswarm_path_session_opens_total{path="direct",result="other",by="move",via="id"} 1',
    );
  });

  it("leaves out a try on an engine without a path at the gateway", async () => {
    const { opens, registry, playing } = setup();
    playing.set("a", "wg:one");
    await expect(
      opens.run(
        { stream: "a", engine: { containerId: "c-none", ip: "172.30.0.99" }, aceId: ACE_ID, by: "stream" },
        loadFailed,
      ),
    ).rejects.toThrow();
    expect(await registry.metrics()).not.toContain("aceswarm_path_session_opens_total{");
  });

  it("leaves out a try on an engine whose path changed meanwhile", async () => {
    const { opens, registry, enginePaths, playing } = setup();
    playing.set("a", "wg:one");
    const failed = opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, () => {
      enginePaths.set("172.30.0.10", "wg:one");
      return loadFailed();
    });
    await expect(failed).rejects.toThrow();
    expect(await registry.metrics()).not.toContain("aceswarm_path_session_opens_total{");
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("ok");
  });

  it("says the lookup may fail on a path where a stream played from its kept file after its identifier failed to load there", async () => {
    const { opens, clock } = setup();
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(false);
    // A content that loads nowhere (a broadcast that ended) says nothing about the lookup.
    await expect(
      opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, loadFailed),
    ).rejects.toThrow();
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(false);
    // Nor does a session from a kept file, which the engine opens for a stale file too.
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream", via: "kept-file" }, opened);
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(false);
    // Nor a stream that played from its file where the lookup was not tried.
    opens.playedFromFile(DIRECT_ENGINE, false);
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(false);

    // Its content plays from the file there, so the lookup is what failed. The path's state stays
    // ok: the stream plays nowhere else.
    opens.playedFromFile(DIRECT_ENGINE, true);
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("ok");
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(true);
    expect(opens.lookupMayFail(VPN_ENGINE)).toBe(false);
    // Neither another session from a kept file, nor one of a content the engine had loaded, nor a
    // failure that is not the engine's answer changes that.
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "standby", via: "kept-file" }, opened);
    await opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "stream" }, opened);
    await expect(
      opens.run({ stream: "c", engine: DIRECT_ENGINE, aceId: "c".repeat(40), by: "stream" }, () =>
        Promise.reject(new Error("timeout")),
      ),
    ).rejects.toThrow();
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(true);
    // Another stream opens there by its identifier, on an engine that had to load it.
    clock.now += 60_000;
    await opens.run({ stream: "b", engine: DIRECT_ENGINE, aceId: "b".repeat(40), by: "stream" }, opened);
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(false);
  });

  it("forgets it after a while, or when the path goes down or is gone", () => {
    const { opens, clock } = setup();
    opens.playedFromFile(DIRECT_ENGINE, true);
    clock.now += LOOKUP_FAILED_HOLD_MS - 1;
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(true);
    clock.now += 1;
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(false);

    opens.playedFromFile(DIRECT_ENGINE, true);
    opens.observe([path("direct", false), path("wg:one")]);
    opens.observe([path("direct"), path("wg:one")]);
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(false);

    opens.playedFromFile(DIRECT_ENGINE, true);
    opens.observe([path("wg:one")]);
    opens.observe([path("direct"), path("wg:one")]);
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(false);
  });

  it("says the lookup may fail on a path that is not ok, however long ago, and not on an engine without a path", async () => {
    const { opens, playing, clock } = setup();
    playing.set("a", "wg:one");
    await expect(
      opens.run({ stream: "a", engine: DIRECT_ENGINE, aceId: ACE_ID, by: "standby" }, loadFailed),
    ).rejects.toThrow();
    clock.now += 2 * LOOKUP_FAILED_HOLD_MS;
    expect(opens.view([path("direct")])[0]?.startHealth).toBe("suspect");
    expect(opens.lookupMayFail(DIRECT_ENGINE)).toBe(true);
    expect(opens.lookupMayFail({ ip: "172.30.0.99" })).toBe(false);
    opens.playedFromFile({ ip: "172.30.0.99" }, true);
  });

  it("holds nothing against a path the gateway says is down", async () => {
    const { opens, playing } = setup();
    playing.set("a", "direct");
    opens.observe([path("direct"), path("wg:one", false)]);
    await expect(
      opens.run({ stream: "a", engine: VPN_ENGINE, aceId: ACE_ID, by: "standby" }, loadFailed),
    ).rejects.toThrow();
    expect(opens.view([path("wg:one", false)])[0]?.startHealth).toBe("ok");
  });
});
