import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ARM64_ONLY, PARTS, partFiles } from "../parts.ts";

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
    expect(partFiles("1")).toContain("**/path-start.spec.ts");
    expect(partFiles("2")).not.toContain("**/path-start.spec.ts");
    expect(() => partFiles("3")).toThrow(/E2E_PART=3 is not a half of the suite: use 1 or 2/);
  });
});
