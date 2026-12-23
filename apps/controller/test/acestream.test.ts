import { afterEach, describe, expect, it, vi } from "vitest";
import { AcestreamClient, EngineError } from "../src/acestream.ts";

function answer(body: unknown): void {
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json(body)));
}

describe("AcestreamClient.stats", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the figures the engine reports", async () => {
    answer({
      response: { status: "dl", peers: 7, speed_down: 412, speed_up: 0, downloaded: 9000, uploaded: 0 },
      error: null,
    });
    await expect(new AcestreamClient().stats("http://engine/stat")).resolves.toEqual({
      status: "dl",
      peers: 7,
      speedDown: 412,
      speedUp: 0,
      downloaded: 9000,
      uploaded: 0,
    });
  });

  it("leaves a figure the engine did not report unknown, not 0", async () => {
    answer({ response: { status: "prebuf" }, error: null });
    await expect(new AcestreamClient().stats("http://engine/stat")).resolves.toEqual({
      status: "prebuf",
      peers: null,
      speedDown: null,
      speedUp: null,
      downloaded: null,
      uploaded: null,
    });
  });
});

describe("AcestreamClient.stats, the cache figures", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads them, in bytes", async () => {
    // An engine with a 64 MiB cache on disk (ENGINE_DISK_CACHE_MB=64).
    const disk = { avail: 52_613_349_376, disk_cache_limit: 67_108_864, active_inuse: 41_943_040, inactive_inuse: 0 };
    answer({ response: { status: "dl", disk_cache_stats: disk }, error: null });
    await expect(new AcestreamClient().stats("http://engine/stat")).resolves.toMatchObject({
      diskCache: { activeBytes: 41_943_040, inactiveBytes: 0, limitBytes: 67_108_864, freeBytes: 52_613_349_376 },
    });
  });

  it.each([
    ["an empty answer, which the engine sometimes gives", {}],
    ["one without a figure", { avail: 1, disk_cache_limit: 2, active_inuse: 3 }],
    ["one with a figure that is no size", { avail: 1, disk_cache_limit: 2, active_inuse: -3, inactive_inuse: 0 }],
    ["one with a figure as text", { avail: 1, disk_cache_limit: "2", active_inuse: 3, inactive_inuse: 0 }],
    ["none at all", undefined],
    ["something else", "full"],
  ])("leaves them out for %s", async (_case, disk) => {
    answer({ response: { status: "dl", disk_cache_stats: disk }, error: null });
    const stats = await new AcestreamClient().stats("http://engine/stat");
    expect(stats).toMatchObject({ status: "dl" });
    expect(stats).not.toHaveProperty("diskCache");
  });
});

describe("AcestreamClient.transportFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks get_media_files for the file of the infohash and gives it as the engine sent it", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.resolve(
        Response.json({
          result: { infohash: "c".repeat(40), type: "live", transport_file_data: "QWNlU3RyZWFtVHJhbnNwb3J0AAI=" },
        }),
      );
    });
    await expect(new AcestreamClient().transportFile("http://engine:6878", "c".repeat(40))).resolves.toBe(
      "QWNlU3RyZWFtVHJhbnNwb3J0AAI=",
    );
    const url = new URL(asked[0] ?? "");
    expect(url.pathname).toBe("/server/api");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      api_version: "3",
      method: "get_media_files",
      infohash: "c".repeat(40),
      dump_transport_file: "1",
    });
  });

  it("fails with the engine's words when it can't give the file", async () => {
    answer({ error: { code: 0, message: "cannot get transport file" } });
    await expect(new AcestreamClient().transportFile("http://engine:6878", "c".repeat(40))).rejects.toThrow(
      "transport file: cannot get transport file",
    );
  });

  it("fails when the answer carries no file", async () => {
    answer({ result: { infohash: "c".repeat(40), type: "live" } });
    await expect(new AcestreamClient().transportFile("http://engine:6878", "c".repeat(40))).rejects.toThrow(
      "transport file: none in the answer",
    );
  });
});

describe("AcestreamClient.contentName", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks get_media_files about the infohash, without its file, and gives the name as the engine sent it", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.resolve(
        Response.json({ result: { infohash: "c".repeat(40), name: "Channel One HD", type: "live" } }),
      );
    });
    await expect(new AcestreamClient().contentName("http://engine:6878", "c".repeat(40))).resolves.toBe(
      "Channel One HD",
    );
    const url = new URL(asked[0] ?? "");
    expect(url.pathname).toBe("/server/api");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      api_version: "3",
      method: "get_media_files",
      infohash: "c".repeat(40),
    });
  });

  it("gives what the answer has in place of a name, which the caller checks", async () => {
    answer({ result: { infohash: "c".repeat(40), type: "live" } });
    await expect(new AcestreamClient().contentName("http://engine:6878", "c".repeat(40))).resolves.toBeUndefined();
  });

  it("fails with the engine's words when it does not know the content", async () => {
    answer({ error: { code: 0, message: "failed to load content" } });
    await expect(new AcestreamClient().contentName("http://engine:6878", "c".repeat(40))).rejects.toThrow(
      "content name: failed to load content",
    );
    answer({ result: null, error: "not found" });
    await expect(new AcestreamClient().contentName("http://engine:6878", "c".repeat(40))).rejects.toThrow(
      "content name: not found",
    );
  });
});

describe("AcestreamClient.lookUp", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks get_media_files by the content ID or the infohash, and gives what it says of the content", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.resolve(
        Response.json({ result: { infohash: "C".repeat(40), name: "Channel One HD", transport_file_data: "QUI=" } }),
      );
    });
    const client = new AcestreamClient();
    const found = { infohash: "c".repeat(40), title: "Channel One HD", transportFile: "QUI=" };
    await expect(client.lookUp("http://engine:6878", "content_id", "a".repeat(40), 1000)).resolves.toEqual(found);
    await expect(client.lookUp("http://engine:6878", "infohash", "c".repeat(40), 1000)).resolves.toEqual(found);
    const common = { api_version: "3", method: "get_media_files", dump_transport_file: "1" };
    expect(asked.map((url) => Object.fromEntries(new URL(url).searchParams))).toEqual([
      { ...common, content_id: "a".repeat(40) },
      { ...common, infohash: "c".repeat(40) },
    ]);
  });

  it("gives no transport file when the engine gave none", async () => {
    answer({ result: { infohash: "c".repeat(40) } });
    await expect(
      new AcestreamClient().lookUp("http://engine:6878", "content_id", "a".repeat(40), 1000),
    ).resolves.toEqual({ infohash: "c".repeat(40), title: undefined, transportFile: null });
  });

  it.each([
    ["the engine's words when it finds none", { error: { code: 0, message: "cannot get transport file" } }],
    ["an answer without a well-formed infohash", { result: { infohash: "none", name: "Channel One HD" } }],
  ])("fails as the engine's own answer with %s", async (_case, body) => {
    answer(body);
    await expect(
      new AcestreamClient().lookUp("http://engine:6878", "content_id", "a".repeat(40), 1000),
    ).rejects.toBeInstanceOf(EngineError);
  });
});

describe("AcestreamClient.startSession", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens a session by the infohash, for several readers", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      const response = {
        playback_url: "http://engine/play",
        stat_url: "http://engine/stat",
        command_url: "http://engine/cmd",
      };
      return Promise.resolve(Response.json({ response, error: null }));
    });
    const client = new AcestreamClient();
    const infohash = "a".repeat(40);
    await client.startSession("http://engine:6878", infohash, "p1");
    const queries = asked.map((url) => Object.fromEntries(new URL(url).searchParams));
    // The engine keeps the rule of the last session opened for a content: one open without it
    // would turn the next reader of every session of that content away again.
    expect(queries).toEqual([{ infohash, format: "json", pid: "p1", allow_multiple_threads_reading: "1" }]);
  });
});

describe("AcestreamClient.startSessionFromFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hands the engine the file as a data: URL, which it opens without a lookup", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.resolve(
        Response.json({
          response: {
            playback_url: "http://engine/play",
            stat_url: "http://engine/stat",
            command_url: "http://engine/cmd",
          },
          error: null,
        }),
      );
    });
    // "+", "/" and "=" are base64's own: they must reach the engine as they are.
    const file = "QWNl+U3Ry/ZWFt==";
    await expect(new AcestreamClient().startSessionFromFile("http://engine:6878", file, "p1")).resolves.toEqual({
      playbackUrl: "http://engine/play",
      statUrl: "http://engine/stat",
      commandUrl: "http://engine/cmd",
    });
    const url = new URL(asked[0] ?? "");
    expect(url.pathname).toBe("/ace/getstream");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      url: `data:application/octet-stream;base64,${file}`,
      format: "json",
      pid: "p1",
      allow_multiple_threads_reading: "1",
    });
  });

  it("fails without the request, which holds the file, when the engine doesn't answer or answers badly", async () => {
    const file = "QUJD".repeat(500);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("connect ECONNREFUSED")));
    const refused = await new AcestreamClient().startSessionFromFile("http://engine:6878", file, "p1").catch(String);
    expect(refused).toBe("EngineError: start session from a transport file: no usable answer from the engine");
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("URI Too Long", { status: 414 })));
    const tooLong = await new AcestreamClient().startSessionFromFile("http://engine:6878", file, "p1").catch(String);
    expect(tooLong).toBe("EngineError: start session from a transport file: the engine answered HTTP 414");
  });

  it("fails with the engine's words when it refuses the file", async () => {
    answer({ response: null, error: "failed to analyze content" });
    await expect(new AcestreamClient().startSessionFromFile("http://engine:6878", "QUJD", "p1")).rejects.toThrow(
      "start session: failed to analyze content",
    );
  });
});

describe("AcestreamClient.version", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the version and platform the engine says it runs, as engines answered in the E2E", async () => {
    answer({
      result: { platform: "android", version: "3.2.17", code: 3_021_700, websocket_port: 44_991 },
      error: null,
    });
    await expect(new AcestreamClient().version("http://engine")).resolves.toEqual({
      version: "3.2.17",
      platform: "android",
    });
  });

  it.each([undefined, "", 3])("leaves the platform unknown when the engine gives none: %j", async (platform) => {
    answer({ result: { platform, version: "3.2.11" }, error: null });
    await expect(new AcestreamClient().version("http://engine")).resolves.toEqual({
      version: "3.2.11",
      platform: null,
    });
  });

  it("fails with the engine's words when it gives no version", async () => {
    answer({ result: null, error: "not ready" });
    await expect(new AcestreamClient().version("http://engine")).rejects.toThrow("version check failed: not ready");
  });
});

describe("AcestreamClient.connected", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks get_network_connection_status and says what the engine answered", async () => {
    const asked: string[] = [];
    let connected = true;
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.resolve(Response.json({ result: { connected } }));
    });
    await expect(new AcestreamClient().connected("http://engine:6878")).resolves.toBe(true);
    connected = false;
    await expect(new AcestreamClient().connected("http://engine:6878")).resolves.toBe(false);
    const url = new URL(asked[0] ?? "");
    expect(`${url.origin}${url.pathname}`).toBe("http://engine:6878/server/api");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      api_version: "3",
      method: "get_network_connection_status",
    });
  });

  it("fails with the engine's words when it gives an error", async () => {
    answer({ error: { code: 0, message: "unknown method" } });
    await expect(new AcestreamClient().connected("http://engine:6878")).rejects.toThrow(
      "connection status: unknown method",
    );
    answer({ error: "unknown method" });
    await expect(new AcestreamClient().connected("http://engine:6878")).rejects.toThrow(
      "connection status: unknown method",
    );
  });

  it.each([{ result: {} }, { result: { connected: "yes" } }, { result: { connected: 1 } }, { result: null }])(
    "fails on an answer with no yes or no in it: %j",
    async (body) => {
      answer(body);
      await expect(new AcestreamClient().connected("http://engine:6878")).rejects.toThrow(
        "connection status: none in the answer",
      );
    },
  );
});
