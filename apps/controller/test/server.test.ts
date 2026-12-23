import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import type { BulkAddResponse, Settings } from "@aceswarm/shared/api-types";
import { streamIdOf } from "@aceswarm/shared/ace-id";
import { createLogger } from "@aceswarm/shared/logger";
import { createService } from "@aceswarm/shared/service";
import { expect, onTestFinished, test, vi } from "vitest";
import { HyperactiveNotAllowedError } from "../src/activity-modes.ts";
import { UnknownPathError, type Orchestrator } from "../src/orchestrator.ts";
import { registerRoutes } from "../src/server.ts";
import { DuplicateStreamError, type NewStream } from "../src/stream-store.ts";

/**
 * How long a test of this file may take. Most of what the first test takes is setting the service
 * and its routes up (about 0.1 s on an idle machine), not what it times, the close of the server
 * (a few ms). On a 1 vCPU CI runner that ran four times slower than usual the test took 9.9 s, more
 * than the 5 seconds vitest gives a test, though the server did nothing wrong. The test still
 * says that the close takes less than a second.
 */
const SLOW_RUNNER_MS = 20_000;
vi.setConfig({ testTimeout: SLOW_RUNNER_MS });

test("closing the server ends the open event streams instead of waiting for them", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  const orchestrator = { snapshot: () => ({ streams: [], paths: [] }) } as unknown as Orchestrator;
  await registerRoutes(service, orchestrator, { uiDir: "/nonexistent", transcoderUrl: "http://127.0.0.1:9" });
  await service.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = service.app.server.address() as AddressInfo;

  // A browser with the UI open: the stream never ends on its own.
  const open = Promise.withResolvers<undefined>();
  const ended = new Promise<string>((resolve, reject) => {
    get({ host: "127.0.0.1", port, path: "/api/events" }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
        open.resolve(undefined);
      });
      response.on("end", () => {
        resolve(body);
      });
    }).on("error", reject);
  });
  await open.promise;

  const started = Date.now();
  await service.app.close();
  expect(Date.now() - started).toBeLessThan(1000);
  expect(await ended).toContain("event: snapshot");
});

test("the API waits until the orchestrator started; the HLS proxy doesn't", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  const orchestrator = { snapshot: () => ({ streams: [], paths: [] }) } as unknown as Orchestrator;
  const ready = Promise.withResolvers<undefined>();
  await registerRoutes(service, orchestrator, {
    uiDir: "/nonexistent",
    transcoderUrl: "http://127.0.0.1:9",
    ready: ready.promise,
  });
  let answered = false;
  const api = service.app.inject({ method: "GET", url: "/api/snapshot" }).then((response) => {
    answered = true;
    return response;
  });
  // Nothing listens on the transcoder's port here, so the proxy answers 502 right away.
  const hls = await service.app.inject({ method: "GET", url: "/hls/abcdef/full/index.m3u8" });
  expect(hls.statusCode).toBe(502);
  expect(answered).toBe(false);

  ready.resolve(undefined);
  expect((await api).statusCode).toBe(200);
  await service.app.close();
});

test("counts the page's player of a stream there is as playing it whenever it asks for the full playlist", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  const orchestrator = { hasExternalPlaylist: (id: string) => id === "abcdef" } as unknown as Orchestrator;
  const asked: string[] = [];
  await registerRoutes(service, orchestrator, {
    uiDir: "/nonexistent",
    transcoderUrl: "http://127.0.0.1:9",
    pagePlaylist: (stream) => {
      asked.push(stream);
    },
  });
  // Whatever the transcoder answers: a player whose stream has no playlist yet asks again.
  for (const url of [
    "/hls/abcdef/full/index.m3u8",
    "/hls/mnopqr/full/index.m3u8",
    "/hls/abcdef/preview/index.m3u8",
    "/hls/abcdef/g1/full/seg_000001.ts",
  ]) {
    await service.app.inject({ method: "GET", url });
  }
  await service.app.inject({ method: "HEAD", url: "/hls/abcdef/full/index.m3u8" });
  expect(asked).toEqual(["abcdef"]);
  await service.app.close();
});

/** The addresses a playlist for IPTV apps lists. */
function listed(playlist: string): string[] {
  return playlist.split("\n").filter((line) => line.startsWith("http"));
}

test("the playlist for IPTV apps lists the enabled streams at the address the app asked, and is never kept", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  const streams = [
    { id: "abcdef", name: "Channel 11", enabled: true, hls: { external: "/hls/abcdef/external/index.m3u8" } },
    { id: "mnopqr", name: "Channel 12", enabled: false, hls: { external: "/hls/mnopqr/external/index.m3u8" } },
  ];
  const orchestrator = { snapshot: () => ({ streams, paths: [] }) } as unknown as Orchestrator;
  await registerRoutes(service, orchestrator, { uiDir: "/nonexistent", transcoderUrl: "http://127.0.0.1:9" });
  onTestFinished(async () => {
    await service.app.close();
  });
  const ask = async (headers: Record<string, string>, method: "GET" | "HEAD" = "GET") =>
    service.app.inject({ method, url: "/iptv.m3u8", headers });

  const playlist = await ask({ host: "192.0.2.10:8080" });
  expect(playlist.statusCode).toBe(200);
  expect(playlist.headers["content-type"]).toBe("audio/x-mpegurl; charset=utf-8");
  // A browser saves it under this name; an app's own request takes no notice.
  expect(playlist.headers["content-disposition"]).toBe('attachment; filename="aceswarm.m3u8"');
  expect(playlist.headers["cache-control"]).toBe("no-store");
  expect(playlist.body).toBe(
    '#EXTM3U\n#EXTINF:-1 group-title="Ace Swarm",Channel 11\nhttp://192.0.2.10:8080/hls/abcdef/external/index.m3u8\n',
  );

  // It is made for each request: a stream that is enabled, renamed, added or removed meanwhile
  // shows in the next one.
  streams[1]!.enabled = true;
  streams[0]!.name = "Renamed";
  streams.push({
    id: "ghijkl",
    name: "Channel 13",
    enabled: true,
    hls: { external: "/hls/ghijkl/external/index.m3u8" },
  });
  const next = await ask({ host: "192.0.2.10:8080" });
  expect(next.body).toContain('#EXTINF:-1 group-title="Ace Swarm",Renamed\n');
  expect(listed(next.body)).toEqual([
    "http://192.0.2.10:8080/hls/abcdef/external/index.m3u8",
    "http://192.0.2.10:8080/hls/mnopqr/external/index.m3u8",
    "http://192.0.2.10:8080/hls/ghijkl/external/index.m3u8",
  ]);
  streams.splice(0, 2);
  expect(listed((await ask({ host: "192.0.2.10:8080" })).body)).toEqual([
    "http://192.0.2.10:8080/hls/ghijkl/external/index.m3u8",
  ]);

  // The addresses are at the host the app asked, and behind a reverse proxy at the one it asked there.
  expect(listed((await ask({ host: "tv.example" })).body)).toEqual([
    "http://tv.example/hls/ghijkl/external/index.m3u8",
  ]);
  const proxied = await ask({
    host: "controller:8080",
    "x-forwarded-host": "tv.example",
    "x-forwarded-proto": "https",
  });
  expect(listed(proxied.body)).toEqual(["https://tv.example/hls/ghijkl/external/index.m3u8"]);
  // An app may only ask about it first.
  const head = await ask({ host: "192.0.2.10:8080" }, "HEAD");
  expect(head.statusCode).toBe(200);
  expect(head.body).toBe("");
  // A host that is more than a host can't be in an address, and one from a proxy isn't passed over
  // for the request's own.
  for (const headers of [
    { host: "tv.example/elsewhere" },
    { host: "192.0.2.10:8080", "x-forwarded-host": "tv.example/elsewhere" },
  ]) {
    const refused = await ask(headers);
    expect(refused.statusCode, JSON.stringify(headers)).toBe(400);
    expect(refused.json()).toEqual({
      error:
        "the streams' addresses need the host the request came to, and its Host or X-Forwarded-Host header has none, or more than a host and a port",
    });
  }
});

test("the playlist for IPTV apps waits until the orchestrator started, so an app never gets an empty list for a full one", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  const streams: object[] = [];
  const orchestrator = { snapshot: () => ({ streams, paths: [] }) } as unknown as Orchestrator;
  const ready = Promise.withResolvers<undefined>();
  await registerRoutes(service, orchestrator, {
    uiDir: "/nonexistent",
    transcoderUrl: "http://127.0.0.1:9",
    ready: ready.promise,
  });
  onTestFinished(async () => {
    await service.app.close();
  });
  let answered = false;
  const playlist = service.app.inject({ method: "GET", url: "/iptv.m3u8?now" }).then((response) => {
    answered = true;
    return response;
  });
  // The proxy answers meanwhile (502: nothing listens on the transcoder's port here).
  expect((await service.app.inject({ method: "GET", url: "/hls/abcdef/full/index.m3u8" })).statusCode).toBe(502);
  expect(answered).toBe(false);

  // The stream list is loaded by the time the orchestrator has started.
  streams.push({
    id: "abcdef",
    name: "Channel 11",
    enabled: true,
    hls: { external: "/hls/abcdef/external/index.m3u8" },
  });
  ready.resolve(undefined);
  const response = await playlist;
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain("/hls/abcdef/external/index.m3u8\n");
});

/**
 * Other ways to write the address of a stream's playlist for external players, which reach the
 * transcoder as that playlist: percent-encoded letters, `..`, and `\` for `/`.
 */
const otherSpellings = (stream: string): string[] => [
  `/hls/${stream}/%65xternal/index.m3u8`,
  `/hls/${stream}/external/index%2Em3u8`,
  `/hls/${stream}/external/%69ndex.m3u8?again`,
  `/hls/%${stream.codePointAt(0)?.toString(16) ?? ""}${stream.slice(1)}/external/index.m3u8`,
  `/hls/other1/../${stream}/external/index.m3u8`,
  `/hls/${stream}/full/%2e%2e/external/index.m3u8`,
  String.raw`/hls/${stream}\external\index.m3u8`,
];

test("whoever gets a stream's playlist for external players counts as its viewer; nothing else of the proxy does", async () => {
  // A transcoder with one stream, which answers everything under it. As the real one, it has a
  // playlist for external players for any stream it is asked about.
  const asked: string[] = [];
  const transcoder = createServer((request, response) => {
    asked.push(request.url ?? "");
    const known = request.url?.startsWith("/hls/abcdef/") === true || request.url?.includes("/external/index.m3u8");
    response.writeHead(known ? 200 : 404, { "content-type": known ? "application/vnd.apple.mpegurl" : "text/plain" });
    response.end(known ? "#EXTM3U\n" : "no such stream");
  });
  await new Promise<void>((resolve) => transcoder.listen(0, "127.0.0.1", resolve));
  const { port } = transcoder.address() as AddressInfo;
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  onTestFinished(async () => {
    await service.app.close();
    transcoder.close();
  });
  const players: unknown[][] = [];
  /** The streams that are enabled: `abcdef` is; `mnopqr` is in the list, disabled; `ghijkl` is not in it. */
  const enabled = new Set(["abcdef"]);
  /** The streams whose playlist woke AceSwarm up (the orchestrator does only when it is asleep). */
  const woken: string[] = [];
  const orchestrator = {
    wakeForPlayer: (stream: string, address: string, userAgent: string | undefined) => {
      woken.push(`${stream} ${address} ${String(userAgent)}`);
      return Promise.resolve();
    },
    hasExternalPlaylist: (stream: string) => enabled.has(stream),
    reportExternalPlayer: (...player: unknown[]) => {
      players.push(player);
    },
  } as unknown as Orchestrator;
  await registerRoutes(service, orchestrator, {
    uiDir: "/nonexistent",
    transcoderUrl: `http://127.0.0.1:${String(port)}`,
  });
  const ask = async (url: string, userAgent = "VLC/3.0.20 LibVLC/3.0.20", method: "GET" | "HEAD" = "GET") =>
    service.app.inject({ method, url, headers: { "user-agent": userAgent }, remoteAddress: "192.0.2.7" });

  const playlist = await ask("/hls/abcdef/external/index.m3u8");
  expect(playlist.statusCode).toBe(200);
  expect(playlist.body).toBe("#EXTM3U\n");
  expect(players).toEqual([["abcdef", "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20"]]);
  // As the player that may wake AceSwarm up (the orchestrator does only when it is asleep), which
  // then counts it first.
  expect(woken).toEqual(["abcdef 192.0.2.7 VLC/3.0.20 LibVLC/3.0.20"]);
  // Each request counts, with what the player says of itself.
  await ask("/hls/abcdef/external/index.m3u8?again", "Lavf/61.7.100");
  expect(players.at(-1)).toEqual(["abcdef", "192.0.2.7", "Lavf/61.7.100"]);
  expect(players).toHaveLength(2);

  // The page's playlists and the segments don't: the page reports itself.
  for (const url of [
    "/hls/abcdef/full/index.m3u8",
    "/hls/abcdef/preview/index.m3u8",
    "/hls/abcdef/g1/full/seg_000001.ts",
    "/hls/abcdef/thumbnail.jpg",
    "/hls/abcdef/external/index.m3u8/more",
    "/hls/abcdef/external/other.m3u8",
  ]) {
    expect((await ask(url)).statusCode, url).toBe(200);
  }
  // Neither does a playlist the player only asked about.
  expect((await ask("/hls/abcdef/external/index.m3u8", "curl/8.5.0", "HEAD")).statusCode).toBe(200);
  expect(players).toHaveLength(2);
  // Nor do they wake AceSwarm up.
  expect(woken).toEqual(["abcdef 192.0.2.7 VLC/3.0.20 LibVLC/3.0.20", "abcdef 192.0.2.7 Lavf/61.7.100"]);

  // Only an enabled stream has that playlist. The transcoder is not asked about another: it would
  // start one, with the slate in it, for a stream that plays nothing.
  asked.length = 0;
  for (const stream of ["ghijkl", "mnopqr"]) {
    const refused = await ask(`/hls/${stream}/external/index.m3u8`);
    expect(refused.statusCode, stream).toBe(404);
    expect(refused.json(), stream).toEqual({ error: "no such stream" });
  }
  expect(asked).toEqual([]);
  expect(players).toHaveLength(2);
  // Its other addresses go to the transcoder as before, which knows what it has.
  expect((await ask("/hls/mnopqr/full/index.m3u8")).statusCode).toBe(404);
  expect(asked).toEqual(["/hls/mnopqr/full/index.m3u8"]);
  // Enabled, it has one, and whoever gets it counts.
  enabled.add("mnopqr");
  expect((await ask("/hls/mnopqr/external/index.m3u8")).statusCode).toBe(200);
  expect(players.at(-1)).toEqual(["mnopqr", "192.0.2.7", "VLC/3.0.20 LibVLC/3.0.20"]);

  // The playlist with the broadcast's own video is one for external players too: whoever gets it
  // counts, and only an enabled stream has it.
  const counted = players.length;
  expect((await ask("/hls/abcdef/original/index.m3u8", "mpv 0.37.0")).statusCode).toBe(200);
  expect(players.slice(counted)).toEqual([["abcdef", "192.0.2.7", "mpv 0.37.0"]]);
  asked.length = 0;
  expect((await ask("/hls/ghijkl/original/index.m3u8")).json()).toEqual({ error: "no such stream" });
  expect(asked).toEqual([]);
  expect(players).toHaveLength(counted + 1);

  // The same playlist's address can be written in other ways: the proxy's request to the
  // transcoder resolves `..` and `\`, and the transcoder's router decodes the path. Those are read
  // here as the transcoder reads them, so they are refused and counted like the plain one. They go
  // over a real connection: `inject` would tidy the address before the proxy sees it.
  await service.app.listen({ port: 0, host: "127.0.0.1" });
  const own = (service.app.server.address() as AddressInfo).port;
  const raw = async (path: string): Promise<number | undefined> =>
    new Promise((resolve, reject) => {
      get({ host: "127.0.0.1", port: own, path, headers: { "user-agent": "VLC/3.0.20 LibVLC/3.0.20" } }, (response) => {
        response.resume();
        response.on("end", () => {
          resolve(response.statusCode);
        });
      }).on("error", reject);
    });
  asked.length = 0;
  players.length = 0;
  for (const path of otherSpellings("ghijkl")) {
    expect(await raw(path), path).toBe(404);
  }
  expect(asked).toEqual([]);
  for (const path of otherSpellings("abcdef")) {
    expect(await raw(path), path).toBe(200);
    expect(players.at(-1), path).toEqual(["abcdef", "127.0.0.1", "VLC/3.0.20 LibVLC/3.0.20"]);
  }
  expect(players).toHaveLength(otherSpellings("abcdef").length);
  expect(asked).toHaveLength(otherSpellings("abcdef").length);

  // Nothing but the transcoder's HLS files is to be had through the proxy, however it is written.
  asked.length = 0;
  for (const path of ["/hls/../pipelines", "/hls/%2e%2e/metrics", String.raw`/hls/abcdef/..\..\pipelines`]) {
    expect(await raw(path), path).toBe(404);
  }
  expect(asked).toEqual([]);
  // Nor from another host's address: it is no address of the transcoder.
  expect(await raw("http://elsewhere.example/hls/abcdef/full/index.m3u8")).toBe(502);
  expect(asked).toEqual([]);
});

test("restarting a stream with no run says whether it is disabled, not running yet or unknown", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  const orchestrator = {
    restartStream: () => false,
    getStream: (id: string) =>
      id === "abcdef" ? { id, enabled: false, state: "stopped" } : id === "mnopqr" ? { id, enabled: true } : undefined,
  } as unknown as Orchestrator;
  await registerRoutes(service, orchestrator, { uiDir: "/nonexistent", transcoderUrl: "http://127.0.0.1:9" });
  const restart = async (id: string) => service.app.inject({ method: "POST", url: `/api/streams/${id}/restart` });

  const disabled = await restart("abcdef");
  expect(disabled.statusCode).toBe(404);
  expect(disabled.json()).toEqual({ error: "stream is disabled" });
  // Enabled, but its run isn't there yet: it is not disabled.
  const starting = await restart("mnopqr");
  expect(starting.statusCode).toBe(404);
  expect(starting.json()).toEqual({ error: "stream not running" });
  const unknown = await restart("ghijkl");
  expect(unknown.statusCode).toBe(404);
  expect(unknown.json()).toEqual({ error: "stream not found" });
  await service.app.close();
});

const ID_A = "6d325cda6ed591647ef5e91edd043147bce8be30";
const ID_B = "b146ee4b6e16c9df58e27bd02ffd6cea840ff212";
const ID_C = "0f1e2d3c4b5a69788796a5b4c3d2e1f001234567";

/** A server over an orchestrator that keeps its streams in a list: `ID_A` is in it from the start. */
async function withStreams() {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  const streams = [{ id: "6d325cda6e", infohash: ID_A, name: "Sports", enabled: true }] as {
    id: string;
    infohash: string | null;
    name: string;
    enabled: boolean;
  }[];
  /** What the orchestrator was asked to add, call by call. */
  const asked: NewStream[][] = [];
  const add = (input: NewStream) => {
    const id = streamIdOf(input.aceId);
    const existing = streams.find((stream) => stream.id === id);
    if (existing !== undefined) {
      return { stream: existing, added: false };
    }
    const stream = {
      id,
      infohash: input.isInfohash ? input.aceId : null,
      name: input.name ?? `Stream ${input.aceId.slice(0, 6)}`,
      enabled: input.enabled ?? true,
    };
    streams.push(stream);
    return { stream, added: true };
  };
  const orchestrator = {
    addStreams: (inputs: NewStream[]) => {
      asked.push(inputs);
      return Promise.resolve(inputs.map((input) => add(input)));
    },
    addStream: (input: NewStream) => {
      asked.push([input]);
      const outcome = add(input);
      return outcome.added ? Promise.resolve(outcome.stream) : Promise.reject(new DuplicateStreamError(input.aceId));
    },
  } as unknown as Orchestrator;
  await registerRoutes(service, orchestrator, { uiDir: "/nonexistent", transcoderUrl: "http://127.0.0.1:9" });
  onTestFinished(async () => {
    await service.app.close();
  });
  const post = async (url: string, payload: unknown) =>
    service.app.inject({ method: "POST", url, payload: payload as object });
  return { post, asked, streams };
}

test("a list of streams gets a result for every line, and one wrong line doesn't stop the others", async () => {
  const { post, asked } = await withStreams();
  const text = [
    `acestream://${ID_B}`,
    "",
    "not a stream",
    `Sports ${ID_A}`,
    `magnet:?xt=urn:btih:${ID_C}`,
    `${ID_B.toUpperCase()}, ${"d".repeat(40)}`,
    "x".repeat(300),
  ].join("\n");
  const response = await post("/api/streams/bulk", { text });
  expect(response.statusCode).toBe(200);
  const body = response.json<BulkAddResponse>();
  expect({ added: body.added, duplicates: body.duplicates, invalid: body.invalid }).toEqual({
    added: 3,
    duplicates: 2,
    invalid: 2,
  });
  expect(body.results.map(({ line, status, aceId, repeatsLine }) => ({ line, status, aceId, repeatsLine }))).toEqual([
    { line: 1, status: "added", aceId: ID_B, repeatsLine: null },
    { line: 3, status: "invalid", aceId: null, repeatsLine: null },
    { line: 4, status: "duplicate", aceId: ID_A, repeatsLine: null },
    { line: 5, status: "added", aceId: ID_C, repeatsLine: null },
    { line: 6, status: "duplicate", aceId: ID_B, repeatsLine: 1 },
    { line: 6, status: "added", aceId: "d".repeat(40), repeatsLine: null },
    { line: 7, status: "invalid", aceId: null, repeatsLine: null },
  ]);
  // Every result names its line and, when the line has a stream, the stream that has it now.
  expect(body.results[0]).toMatchObject({
    text: `acestream://${ID_B}`,
    stream: { id: ID_B.slice(0, 10), enabled: true },
  });
  expect(body.results[1]).toMatchObject({ text: "not a stream", stream: null });
  expect(body.results[2]).toMatchObject({ text: `Sports ${ID_A}`, stream: { id: "6d325cda6e", name: "Sports" } });
  expect(body.results[4]?.stream).toEqual(body.results[0]?.stream);
  // A long line comes back cut.
  expect(body.results[6]?.text).toBe("x".repeat(200));
  // The streams were asked for together, each once, and as infohashes where their line said so.
  expect(asked).toEqual([
    [
      { aceId: ID_B, isInfohash: false, enabled: true },
      { aceId: ID_A, isInfohash: false, enabled: true },
      { aceId: ID_C, isInfohash: true, enabled: true },
      { aceId: "d".repeat(40), isInfohash: false, enabled: true },
    ],
  ]);
});

test("a list can be added disabled, and a list without streams adds nothing", async () => {
  const { post, asked } = await withStreams();
  const disabled = await post("/api/streams/bulk", { text: ID_B, enabled: false });
  expect(disabled.json<BulkAddResponse>()).toMatchObject({
    added: 1,
    results: [{ status: "added", stream: { id: ID_B.slice(0, 10), enabled: false } }],
  });
  expect(asked).toEqual([[{ aceId: ID_B, isInfohash: false, enabled: false }]]);

  const nothing = await post("/api/streams/bulk", { text: "#EXTM3U\n\nnot a stream\n" });
  expect(nothing.statusCode).toBe(200);
  expect(nothing.json()).toEqual({
    results: [{ line: 3, text: "not a stream", status: "invalid", aceId: null, stream: null, repeatsLine: null }],
    added: 0,
    duplicates: 0,
    invalid: 1,
  });
});

test("a list that is no text, empty or too long is refused whole", async () => {
  const { post, asked, streams } = await withStreams();
  const refused = [
    {},
    { text: "" },
    { text: 5 },
    { text: [ID_B] },
    { text: ID_B, enabled: "no" },
    { text: ID_B, name: "Sports" },
    { text: `${ID_B}\n`.repeat(2500) },
  ];
  for (const payload of refused) {
    const response = await post("/api/streams/bulk", payload);
    expect(response.statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
    expect(response.json<{ error: string }>().error).toContain("at most 100000 characters");
  }
  expect(asked).toEqual([]);
  expect(streams).toHaveLength(1);
});

test("a single stream is read from untidy text too, and keeps the name it was given", async () => {
  const { post, asked } = await withStreams();
  const added = await post("/api/streams", { aceId: ` "Sports 2" - acestream://${ID_B}, `, name: "Two" });
  expect(added.statusCode).toBe(201);
  expect(added.json()).toMatchObject({ id: ID_B.slice(0, 10), infohash: null, name: "Two" });
  const magnet = await post("/api/streams", { aceId: `magnet:?xt=urn:btih:${ID_C}&dn=x` });
  expect(magnet.statusCode).toBe(201);
  expect(asked).toEqual([
    [{ aceId: ID_B, isInfohash: false, name: "Two" }],
    [{ aceId: ID_C, isInfohash: true, name: undefined }],
  ]);

  // In the list already, however it is written.
  const duplicate = await post("/api/streams", { aceId: `Sports ${ID_A.toUpperCase()}` });
  expect(duplicate.statusCode).toBe(409);
  // No stream: the text for one stream must name one.
  for (const aceId of ["not a stream", ID_A.slice(1)]) {
    const response = await post("/api/streams", { aceId });
    expect(response.statusCode, aceId).toBe(400);
    expect(response.json<{ error: string }>().error).toContain("does not look like");
  }
  // More than one: the answer says where a list goes.
  for (const aceId of [`${ID_B} ${"d".repeat(40)}`, `${ID_B}\nacestream://${"d".repeat(40)}`]) {
    const response = await post("/api/streams", { aceId });
    expect(response.statusCode, aceId).toBe(400);
    expect(response.json<{ error: string }>().error).toContain("more than one stream");
  }
});

test("a single stream is still read from every text it was read from before lists", async () => {
  const { post, asked } = await withStreams();
  const other = "d".repeat(40);
  const base32 = "aaaqeayeaudaocajbifqydiob4ibceqt";
  const texts = [
    // The same stream written twice.
    `acestream://${ID_B} http://127.0.0.1:6878/ace/getstream?id=${ID_B}`,
    // A magnet link with a space in its name, and one whose name holds another hash.
    `magnet:?dn=My Stream&xt=urn:btih:${base32}`,
    `magnet:?xt=urn:btih:${ID_C}&dn=copy of ${other}`,
    // An engine URL after other lines.
    `Sports\nhttp://127.0.0.1:6878/ace/getstream?infohash=${other}`,
  ];
  for (const aceId of texts) {
    const response = await post("/api/streams", { aceId });
    expect(response.statusCode, aceId).toBe(201);
  }
  expect(asked).toEqual([
    [{ aceId: ID_B, isInfohash: false, name: undefined }],
    [{ aceId: "000102030405060708090a0b0c0d0e0f10111213", isInfohash: true, name: undefined }],
    [{ aceId: ID_C, isInfohash: true, name: undefined }],
    [{ aceId: other, isInfohash: true, name: undefined }],
  ]);
});

test("settings change one at a time, and a favourite path is a path's id or null for none", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  let settings: Settings = { mode: "normal", favouritePath: null };
  const patches: Partial<Settings>[] = [];
  const orchestrator = {
    getSettings: () => settings,
    updateSettings: (patch: Partial<Settings>) => {
      patches.push(patch);
      if (patch.favouritePath === "wg:gone") {
        return Promise.reject(new UnknownPathError('There is no network path "wg:gone".'));
      }
      settings = { ...settings, ...patch };
      return Promise.resolve(settings);
    },
  } as unknown as Orchestrator;
  await registerRoutes(service, orchestrator, { uiDir: "/nonexistent", transcoderUrl: "http://127.0.0.1:9" });
  onTestFinished(async () => {
    await service.app.close();
  });
  const patch = async (payload: object) => service.app.inject({ method: "PATCH", url: "/api/settings", payload });

  const chosen = await patch({ favouritePath: "wg:vpn" });
  expect(chosen.statusCode).toBe(200);
  expect(chosen.json()).toEqual({ mode: "normal", favouritePath: "wg:vpn" });
  // Another setting leaves it as it is, and null takes it away.
  expect((await patch({ mode: "hyperactive" })).json()).toMatchObject({ favouritePath: "wg:vpn" });
  expect((await patch({ favouritePath: null })).json()).toEqual({ mode: "hyperactive", favouritePath: null });
  expect(patches).toEqual([{ favouritePath: "wg:vpn" }, { mode: "hyperactive" }, { favouritePath: null }]);

  // Nothing to change changes nothing.
  expect((await patch({})).json()).toEqual(settings);
  expect(patches).toHaveLength(3);

  for (const payload of [
    { favouritePath: "" },
    { favouritePath: 1 },
    { favouritePath: "x".repeat(65) },
    { path: "direct" },
    { mode: "asleep" },
    { mode: true },
    // The switches that the modes replaced.
    { sharedEngines: true },
    { hotStandby: false },
  ]) {
    const refused = await patch(payload);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({
      error: "expected { mode?, favouritePath? }, with mode one of hyperactive, normal",
    });
  }
  const unknown = await patch({ favouritePath: "wg:gone" });
  expect(unknown.statusCode).toBe(400);
  expect(unknown.json()).toEqual({ error: 'There is no network path "wg:gone".' });
  expect(settings.favouritePath).toBeNull();
});

test("Hyperactive is refused while the admin doesn't allow it", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  const orchestrator = {
    getSettings: () => ({ mode: "normal", favouritePath: null }),
    updateSettings: () => Promise.reject(new HyperactiveNotAllowedError()),
  } as unknown as Orchestrator;
  await registerRoutes(service, orchestrator, { uiDir: "/nonexistent", transcoderUrl: "http://127.0.0.1:9" });
  onTestFinished(async () => {
    await service.app.close();
  });
  const refused = await service.app.inject({ method: "PATCH", url: "/api/settings", payload: { mode: "hyperactive" } });
  expect(refused.statusCode).toBe(403);
  expect(refused.json()).toEqual({
    error: "Hyperactive mode is turned off on this server (ALLOW_HYPERACTIVE_MODE).",
  });
});

test("Wake up only wakes AceSwarm up: it asks for no mode, so it never ends Hyperactive", async () => {
  const service = createService({ name: "controller", logger: createLogger("test", "silent") });
  let wakes = 0;
  const orchestrator = {
    wake: () => {
      wakes += 1;
      return Promise.resolve();
    },
    updateSettings: () => Promise.reject(new Error("no mode is asked for")),
  } as unknown as Orchestrator;
  await registerRoutes(service, orchestrator, { uiDir: "/nonexistent", transcoderUrl: "http://127.0.0.1:9" });
  onTestFinished(async () => {
    await service.app.close();
  });
  const woken = await service.app.inject({ method: "POST", url: "/api/wake" });
  expect(woken.statusCode).toBe(204);
  expect(wakes).toBe(1);
});
