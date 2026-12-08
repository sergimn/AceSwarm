import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { SettingsStore } from "../src/settings-store.ts";

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "aceswarm-settings-"));
  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test("starts in Normal with no favourite path, and keeps changes across restarts", async () => {
  const directory = await tempDirectory();
  const store = new SettingsStore(directory);
  expect(await store.load()).toBeNull();
  expect(store.get()).toEqual({ mode: "normal", favouritePath: null });
  expect(store.stored()).toEqual({ mode: "normal", hyperactiveUntil: null, favouritePath: null });

  expect(await store.update({ mode: "hyperactive", hyperactiveUntil: 1_000_000 })).toEqual({
    mode: "hyperactive",
    favouritePath: null,
  });
  expect(store.mode).toBe("hyperactive");
  expect(await store.update({ favouritePath: "wg:vpn" })).toEqual({ mode: "hyperactive", favouritePath: "wg:vpn" });
  const file = await readFile(join(directory, "settings.json"), "utf8");
  expect(JSON.parse(file)).toEqual({
    version: 1,
    mode: "hyperactive",
    hyperactiveUntil: 1_000_000,
    favouritePath: "wg:vpn",
  });

  const reloaded = new SettingsStore(directory);
  expect(await reloaded.load()).toBeNull();
  expect(reloaded.stored()).toEqual({ mode: "hyperactive", hyperactiveUntil: 1_000_000, favouritePath: "wg:vpn" });

  expect(await reloaded.update({ favouritePath: null })).toMatchObject({ favouritePath: null });
  const cleared = await readFile(join(directory, "settings.json"), "utf8");
  expect(JSON.parse(cleared)).toMatchObject({ favouritePath: null });
});

test("starts in Normal, keeping the favourite path, for a file from before the modes", async () => {
  const directory = await tempDirectory();
  for (const old of [
    { version: 1, sharedEngines: false, hotStandby: true, favouritePath: "direct" },
    { version: 1, sharedEngines: true, hotStandby: false, favouritePath: "direct" },
  ]) {
    await writeFile(join(directory, "settings.json"), JSON.stringify(old));
    const store = new SettingsStore(directory);
    expect(await store.load()).toBeNull();
    expect(store.stored()).toEqual({ mode: "normal", hyperactiveUntil: null, favouritePath: "direct" });
    // What the modes replaced is not written again.
    await store.update({ mode: "hyperactive" });
    const written = JSON.parse(await readFile(join(directory, "settings.json"), "utf8")) as object;
    expect(Object.keys(written)).toEqual(["version", "mode", "hyperactiveUntil", "favouritePath"]);
  }
});

test("doesn't take a mode it doesn't know", async () => {
  const directory = await tempDirectory();
  await writeFile(join(directory, "settings.json"), JSON.stringify({ version: 1, mode: "turbo" }));
  const store = new SettingsStore(directory);
  expect(await store.load()).toContain("unknown format");
  expect(store.get()).toEqual({ mode: "normal", favouritePath: null });
});

test("falls back to the defaults when the file can't be understood", async () => {
  const directory = await tempDirectory();
  await writeFile(join(directory, "settings.json"), "{ not json");
  const store = new SettingsStore(directory);
  expect(await store.load()).toContain("not valid JSON");
  expect(store.get()).toEqual({ mode: "normal", favouritePath: null });

  await writeFile(join(directory, "settings.json"), JSON.stringify({ version: 2 }));
  expect(await store.load()).toContain("unknown format");
});
