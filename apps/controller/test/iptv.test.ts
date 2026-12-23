import { expect, test } from "vitest";
import { hlsUrls } from "../src/hls-urls.ts";
import { iptvPlaylist, requestOrigin, type IptvStream } from "../src/iptv.ts";

function stream(id: string, name: string, enabled = true): IptvStream {
  return { id, infohash: "a".repeat(40), name, enabled, hls: hlsUrls(id) };
}

/** The lines of a playlist of one stream with that name. */
function named(name: string): string[] {
  return iptvPlaylist([stream("abcdef", name)], "http://192.0.2.10:8080").split("\n");
}

test("the playlist lists every enabled stream in its order, by its name and its whole address", () => {
  const streams = [stream("abcdef", "Channel 11"), stream("ghijkl", "Channel 12"), stream("mnopqr", "Channel 13")];
  expect(iptvPlaylist(streams, "http://192.0.2.10:8080")).toBe(
    [
      "#EXTM3U",
      '#EXTINF:-1 group-title="Ace Swarm",Channel 11',
      "http://192.0.2.10:8080/hls/abcdef/external/index.m3u8",
      '#EXTINF:-1 group-title="Ace Swarm",Channel 12',
      "http://192.0.2.10:8080/hls/ghijkl/external/index.m3u8",
      '#EXTINF:-1 group-title="Ace Swarm",Channel 13',
      "http://192.0.2.10:8080/hls/mnopqr/external/index.m3u8",
      "",
    ].join("\n"),
  );
  // The origin is the one the app asked at, HTTPS and a name included.
  expect(iptvPlaylist([stream("abcdef", "Channel 11")], "https://tv.example")).toContain(
    "\nhttps://tv.example/hls/abcdef/external/index.m3u8\n",
  );
});

test("a disabled stream is not in the playlist: it has no playlist to play", () => {
  const streams = [stream("abcdef", "Channel 11"), stream("ghijkl", "Channel 12", false), stream("mnopqr", "Three")];
  const lines = iptvPlaylist(streams, "http://192.0.2.10:8080").split("\n");
  expect(lines.filter((line) => line.startsWith("http"))).toEqual([
    "http://192.0.2.10:8080/hls/abcdef/external/index.m3u8",
    "http://192.0.2.10:8080/hls/mnopqr/external/index.m3u8",
  ]);
  expect(lines.join("\n")).not.toContain("Channel 12");
  // With none enabled, and with no stream at all, it is a playlist still: one that lists nothing.
  expect(iptvPlaylist([stream("ghijkl", "Channel 12", false)], "http://192.0.2.10:8080")).toBe("#EXTM3U\n");
  expect(iptvPlaylist([], "http://192.0.2.10:8080")).toBe("#EXTM3U\n");
});

test("a name stays on its line, and is found whole by an app that looks for it behind the last double quote", () => {
  // A line break in a name would start a line, and the app would take what follows for an address.
  for (const name of [
    "News\nhttp://elsewhere.example/x.m3u8",
    "News\r\n#EXTINF:-1,Other",
    "News\u{2028}HD",
    "News\u{2029}HD",
  ]) {
    const lines = named(name);
    expect(lines, name).toHaveLength(4);
    expect(lines[1], name).toMatch(/^#EXTINF:-1 group-title="Ace Swarm",News /);
    expect(lines[2], name).toBe("http://192.0.2.10:8080/hls/abcdef/external/index.m3u8");
  }
  expect(named("  News\t24  ")[1]).toBe('#EXTINF:-1 group-title="Ace Swarm",News 24');
  // A comma stays: the group's quotes come before the name. A double quote would be the last one.
  expect(named("News, sports & more")[1]).toBe('#EXTINF:-1 group-title="Ace Swarm",News, sports & more');
  expect(named('Canal "Uno", HD')[1]).toBe(`#EXTINF:-1 group-title="Ace Swarm",Canal 'Uno', HD`);
  expect(named("Notícies 24h · 日本語 📺")[1]).toBe('#EXTINF:-1 group-title="Ace Swarm",Notícies 24h · 日本語 📺');
  // A name with nothing to show leaves the stream's id.
  expect(named("\u{1} \n")[1]).toBe('#EXTINF:-1 group-title="Ace Swarm",abcdef');
});

test("the origin is where the client asked: its Host, or what a reverse proxy says it asked", () => {
  expect(requestOrigin("http", { host: "192.0.2.10:8080" })).toBe("http://192.0.2.10:8080");
  expect(requestOrigin("http", { host: "tv.example" })).toBe("http://tv.example");
  expect(requestOrigin("https", { host: "tv.example" })).toBe("https://tv.example");
  expect(requestOrigin("http", { host: "[2001:db8::1]:8080" })).toBe("http://[2001:db8::1]:8080");
  // The port a scheme has anyway is not part of the address, and a name is lower case.
  expect(requestOrigin("http", { host: "TV.Example:80" })).toBe("http://tv.example");

  // A proxy that ends HTTPS asks over HTTP, and says what the client asked.
  expect(requestOrigin("http", { host: "tv.example", "x-forwarded-proto": "https" })).toBe("https://tv.example");
  expect(requestOrigin("http", { host: "tv.example:443", "x-forwarded-proto": "HTTPS" })).toBe("https://tv.example");
  // One that puts another host in Host says which the client asked.
  expect(
    requestOrigin("http", {
      host: "controller:8080",
      "x-forwarded-host": "tv.example:8443",
      "x-forwarded-proto": "https",
    }),
  ).toBe("https://tv.example:8443");
  // Each proxy on the way adds its own values: the first are the client's.
  expect(
    requestOrigin("http", {
      host: "controller:8080",
      "x-forwarded-host": "tv.example, inner.example",
      "x-forwarded-proto": "https, http",
    }),
  ).toBe("https://tv.example");
  expect(requestOrigin("http", { host: "controller:8080", "x-forwarded-host": ["tv.example", "inner.example"] })).toBe(
    "http://tv.example",
  );
  // A scheme that is neither is not gone by, and an empty value says nothing.
  expect(requestOrigin("http", { host: "tv.example", "x-forwarded-proto": "ftp" })).toBe("http://tv.example");
  expect(requestOrigin("http", { host: "tv.example", "x-forwarded-proto": "", "x-forwarded-host": " " })).toBe(
    "http://tv.example",
  );
});

test("a request that names no host, or more than a host and a port, has no origin", () => {
  expect(requestOrigin("http", {})).toBeUndefined();
  expect(requestOrigin("http", { host: "" })).toBeUndefined();
  for (const host of [
    "tv.example/elsewhere",
    String.raw`tv.example\elsewhere`,
    "user@tv.example",
    "user:secret@tv.example",
    "tv.example?x=1",
    "tv.example#top",
    "tv example",
    "tv.example:port",
    "http://tv.example",
    ":8080",
  ]) {
    expect(requestOrigin("http", { host }), host).toBeUndefined();
    expect(requestOrigin("http", { host: "tv.example", "x-forwarded-host": host }), host).toBeUndefined();
  }
});

test("a stream whose infohash is still being looked up is left out: it has no playlist yet", () => {
  const streams = [{ ...stream("abcdef", "Channel 11"), infohash: null }, stream("ghijkl", "Channel 12")];
  const playlist = iptvPlaylist(streams, "http://192.0.2.10:8080");
  expect(playlist).not.toContain("Channel 11");
  expect(playlist).toContain("Channel 12");
});
