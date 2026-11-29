import { describe, expect, it } from "vitest";
import { iptvAddress, ownDeviceOnly } from "../src/iptv.ts";

describe("iptvAddress", () => {
  it("is the playlist at the page's own scheme, host and port", () => {
    expect(iptvAddress("http://192.0.2.10:8080/")).toBe("http://192.0.2.10:8080/iptv.m3u8");
    expect(iptvAddress("https://tv.example/some/page?x=1#top")).toBe("https://tv.example/iptv.m3u8");
  });
});

describe("ownDeviceOnly", () => {
  it("names the host of a page that was opened on the server itself", () => {
    expect(ownDeviceOnly("http://localhost:8080/")).toBe("localhost");
    expect(ownDeviceOnly("http://aceswarm.localhost/")).toBe("aceswarm.localhost");
    expect(ownDeviceOnly("http://127.0.0.1:8080/")).toBe("127.0.0.1");
    expect(ownDeviceOnly("http://127.1.2.3/")).toBe("127.1.2.3");
    expect(ownDeviceOnly("http://[::1]:8080/")).toBe("[::1]");
  });

  it("says nothing of an address other devices can use", () => {
    for (const page of [
      "http://192.0.2.10:8080/",
      "https://tv.example/",
      "http://localhost.example/",
      "http://127.example/",
      "http://[2001:db8::1]:8080/",
    ]) {
      expect(ownDeviceOnly(page), page).toBeUndefined();
    }
  });
});
