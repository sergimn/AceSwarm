import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ARM64_ONLY, PARTS, partFiles } from "../parts.ts";

/**
 * How long a test of this file may take. The first test that loads Playwright's configuration
 * also loads `@playwright/test` itself, which takes about 0.25 s on an idle machine but 11.6 s on a
 * CI runner that ran slowly, more than the 5 seconds vitest gives a test, though nothing under
 * test was wrong. The other tests only read lists and take a few ms.
 */
const SLOW_RUNNER_MS = 20_000;
vi.setConfig({ testTimeout: SLOW_RUNNER_MS });

const SPECS = readdirSync(join(import.meta.dirname, "../tests"))
  .filter((file) => file.endsWith(".spec.ts"))
  .toSorted((a, b) => a.localeCompare(b, "en"));

describe("the halves of the E2E suite", () => {
  it("run every spec file once, so a new spec can't go unrun or run twice", () => {
    const listed = [...Object.values(PARTS).flat(), ...ARM64_ONLY].toSorted((a, b) => a.localeCompare(b, "en"));
    expect(listed).toEqual(SPECS);
  });

  it("keep the arm64-only specs out of the x86_64 halves", () => {
    for (const files of Object.values(PARTS)) {
      for (const file of ARM64_ONLY) {
        expect(files).not.toContain(file);
      }
    }
  });

  it("are globs of the files in a half, and refuse a half that doesn't exist", () => {
    for (const [part, files] of Object.entries(PARTS)) {
      expect(partFiles(part)).toEqual(files.map((file) => `**/${file}`));
    }
    expect(() => partFiles("none")).toThrow(
      `E2E_PART=none is not a half of the suite: use ${Object.keys(PARTS).join(" or ")}`,
    );
  });
});

/** The configuration as Playwright loads it when `E2E_PART` is `part` (unset for undefined). */
async function configFor(part: string | undefined): Promise<{ testMatch?: unknown }> {
  vi.resetModules();
  vi.stubEnv("E2E_PART", part);
  return (await import("../playwright.config.ts")).default;
}

describe("Playwright's configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("runs the files of the half in E2E_PART", async () => {
    for (const part of Object.keys(PARTS)) {
      expect((await configFor(part)).testMatch).toEqual(partFiles(part));
    }
  });

  it("runs every spec without E2E_PART, as the arm64 runner does", async () => {
    expect((await configFor(undefined)).testMatch).toBeUndefined();
    expect((await configFor("")).testMatch).toBeUndefined();
  });

  it("refuses a half that doesn't exist, instead of running nothing", async () => {
    await expect(configFor("none")).rejects.toThrow(/E2E_PART=none/);
  });
});
