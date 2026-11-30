import { afterEach, describe, expect, it, vi } from "vitest";
import { AcestreamClient } from "../src/acestream.ts";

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

describe("AcestreamClient.stats, the infohash", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("says what the session plays, in lower case", async () => {
    answer({ response: { status: "dl", infohash: "ABCDEF0123456789ABCDEF0123456789ABCDEF01" }, error: null });
    await expect(new AcestreamClient().stats("http://engine/stat")).resolves.toMatchObject({
      infohash: "abcdef0123456789abcdef0123456789abcdef01",
    });
  });

  it.each(["not-an-infohash", 12_345, null])("leaves out one that isn't 40 hex characters: %j", async (infohash) => {
    answer({ response: { status: "dl", infohash }, error: null });
    const stats = await new AcestreamClient().stats("http://engine/stat");
    expect(stats).toMatchObject({ status: "dl" });
    expect(stats).not.toHaveProperty("infohash");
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
