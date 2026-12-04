import { expect, test } from "vitest";
import type { EngineDiskCache } from "../src/acestream.ts";
import { DISK_CACHE_FRESH_MS, EngineDiskCaches } from "../src/engine-disk-caches.ts";

const MB = 1024 * 1024;

function cache(activeMb: number): EngineDiskCache {
  return { activeBytes: activeMb * MB, inactiveBytes: 0, limitBytes: 64 * MB, freeBytes: 50_000 * MB };
}

test("gives what each engine last said, by its container's name", () => {
  const clock = { now: 0 };
  const caches = new EngineDiskCaches(() => clock.now);
  expect(caches.of("e1")).toBeUndefined();
  caches.saw("e1", cache(10));
  caches.saw("e2", cache(20));
  clock.now += 2000;
  caches.saw("e1", cache(12));
  expect(caches.of("e1")).toEqual(cache(12));
  expect(caches.of("e2")).toEqual(cache(20));
});

test("keeps what an engine said through answers without the figures, for a while", () => {
  const clock = { now: 0 };
  const caches = new EngineDiskCaches(() => clock.now);
  caches.saw("e1", cache(10));
  // The engine sometimes answers `{}`.
  clock.now += 2000;
  caches.saw("e1", undefined);
  expect(caches.of("e1")).toEqual(cache(10));
  clock.now = DISK_CACHE_FRESH_MS;
  expect(caches.of("e1")).toEqual(cache(10));
  clock.now += 1;
  expect(caches.of("e1")).toBeUndefined();
});

test("forgets an engine no stream polls any more", () => {
  const clock = { now: 0 };
  const caches = new EngineDiskCaches(() => clock.now);
  caches.saw("gone", cache(10));
  clock.now = DISK_CACHE_FRESH_MS + 1;
  // What another engine says clears the old ones out, so that engines that went take no room.
  caches.saw("e1", cache(5));
  clock.now = 0;
  expect(caches.of("gone")).toBeUndefined();
  expect(caches.of("e1")).toEqual(cache(5));
});
