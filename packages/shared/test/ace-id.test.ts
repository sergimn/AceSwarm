import { describe, expect, it } from "vitest";
import { parseAceId, streamIdOf } from "../src/ace-id.ts";

const HEX = "6d325cda6ed591647ef5e91edd043147bce8be30";

describe("parseAceId", () => {
  it("does not take a bare 40 hex value for an infohash", () => {
    expect(parseAceId(HEX)).toEqual({ id: HEX, isInfohash: false });
  });

  it("normalizes case, whitespace and acestream:// links", () => {
    expect(parseAceId(`  ${HEX.toUpperCase()}  `)).toEqual({ id: HEX, isInfohash: false });
    expect(parseAceId(`acestream://${HEX}`)).toEqual({ id: HEX, isInfohash: false });
    expect(parseAceId(`ACESTREAM://${HEX}/`)).toEqual({ id: HEX, isInfohash: false });
  });

  it("reads engine URLs, which say whether the value is an infohash", () => {
    expect(parseAceId(`http://127.0.0.1:6878/ace/getstream?infohash=${HEX}`)).toEqual({ id: HEX, isInfohash: true });
    expect(parseAceId(`http://127.0.0.1:6878/ace/getstream?id=${HEX}&pid=1`)).toEqual({ id: HEX, isInfohash: false });
    expect(parseAceId(`http://host/ace/manifest.m3u8?content_id=${HEX}`)).toEqual({ id: HEX, isInfohash: false });
  });

  it("treats magnet links as infohashes, hex or base32", () => {
    expect(parseAceId(`magnet:?xt=urn:btih:${HEX}&dn=x`)).toEqual({ id: HEX, isInfohash: true });
    // Base32 of 0x00..0x13 (20 bytes).
    const base32 = "aaaqeayeaudaocajbifqydiob4ibceqt";
    expect(parseAceId(`magnet:?xt=urn:btih:${base32}`)).toEqual({
      id: "000102030405060708090a0b0c0d0e0f10111213",
      isInfohash: true,
    });
  });

  it("rejects anything else", () => {
    expect(parseAceId("")).toBeUndefined();
    expect(parseAceId(HEX.slice(1))).toBeUndefined();
    expect(parseAceId(`${HEX}0`)).toBeUndefined();
    expect(parseAceId("magnet:?xt=urn:btih:nothex")).toBeUndefined();
    expect(parseAceId(`https://example.com/?q=${HEX}`)).toBeUndefined();
  });
});

describe("streamIdOf", () => {
  it("is the first 10 characters of the infohash", () => {
    expect(streamIdOf(HEX)).toBe("6d325cda6e");
  });
});
