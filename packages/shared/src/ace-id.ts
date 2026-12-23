/**
 * People give a stream by its content ID or by its infohash. AceSwarm knows a stream by its infohash
 * only: it is what engines report for every session, while the content ID is a hash of the
 * broadcast's transport file, which only Acestream's lookup can lead back to a stream. Both are 40
 * hexadecimal characters, so a bare value doesn't say which one it is. The controller asks an engine
 * for the infohash of everything that isn't said to be one (see `InfohashLookup`).
 */

export interface ParsedAceId {
  /** 40 lowercase hexadecimal characters. */
  id: string;
  /** The input says that `id` is an infohash (a magnet link does). Otherwise it is either of the two. */
  isInfohash: boolean;
}

const HEX_ID = /^[0-9a-f]{40}$/;
const BASE32_ID = /^[a-z2-7]{32}$/;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Decodes a 32 character base32 infohash (as some magnet links carry) to hex. */
function base32ToHex(value: string): string {
  let bits = "";
  for (const char of value) {
    bits += BASE32_ALPHABET.indexOf(char).toString(2).padStart(5, "0");
  }
  let hex = "";
  for (let index = 0; index + 4 <= bits.length; index += 4) {
    hex += Number.parseInt(bits.slice(index, index + 4), 2).toString(16);
  }
  return hex;
}

function fromMagnet(input: string): string | undefined {
  const match = /[?&]xt=urn:btih:([0-9a-z]+)/i.exec(input);
  const value = match?.[1]?.toLowerCase();
  if (value === undefined) {
    return undefined;
  }
  if (HEX_ID.test(value)) {
    return value;
  }
  return BASE32_ID.test(value) ? base32ToHex(value) : undefined;
}

/**
 * Extracts a stream identifier from what a user pasted: a bare 40 character hex value, an
 * `acestream://` link, a magnet link, or a URL with an `id`, `content_id` or `infohash` parameter.
 */
export function parseAceId(input: string): ParsedAceId | undefined {
  const text = input.trim();
  if (/^magnet:/i.test(text)) {
    const id = fromMagnet(text);
    return id === undefined ? undefined : { id, isInfohash: true };
  }
  const infohash = /[?&]infohash=([0-9a-f]{40})(?:&|$)/i.exec(text)?.[1];
  if (infohash !== undefined) {
    return { id: infohash.toLowerCase(), isInfohash: true };
  }
  const contentId = /[?&](?:id|content_id)=([0-9a-f]{40})(?:&|$)/i.exec(text)?.[1];
  if (contentId !== undefined) {
    return { id: contentId.toLowerCase(), isInfohash: false };
  }
  // The slashes at the end go in a loop: `/\/+$/` takes time quadratic in a long run of slashes
  // that isn't at the end, and a pasted list can hold a very long line.
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === "/") {
    end--;
  }
  const bare = text
    .slice(0, end)
    .replace(/^acestream:\/\//i, "")
    .toLowerCase();
  return HEX_ID.test(bare) ? { id: bare, isInfohash: false } : undefined;
}

/** How many characters of its infohash make a stream's ID. */
const STREAM_ID_LENGTH = 10;

/**
 * A stream's ID: the first 10 characters of its infohash. It is the stream's one name for machines,
 * the same in the page, the API, the metrics, the logs, the engines' container names and the
 * addresses of its video. Two of a thousand streams share one by chance once in two million lists.
 */
export function streamIdOf(infohash: string): string {
  return infohash.slice(0, STREAM_ID_LENGTH);
}
