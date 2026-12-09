import { expect, it } from "vitest";
import { buildInfo, buildLabel, isReleaseVersion, sameBuild } from "../src/version.ts";

it("reads the version and commit the image sets, and is dev without them", () => {
  expect(buildInfo({ ACESWARM_VERSION: "1.2.0", ACESWARM_COMMIT: "abc123" })).toEqual({
    version: "1.2.0",
    commit: "abc123",
  });
  expect(buildInfo({ ACESWARM_VERSION: " ", ACESWARM_COMMIT: "" })).toEqual({ version: "dev", commit: "" });
  expect(buildInfo({})).toEqual({ version: "dev", commit: "" });
});

it("tells a release's version from main's and local builds", () => {
  expect(isReleaseVersion("1.2.0")).toBe(true);
  expect(isReleaseVersion("1.2.0-rc.1")).toBe(true);
  expect(isReleaseVersion("edge")).toBe(false);
  expect(isReleaseVersion("dev")).toBe(false);
  expect(isReleaseVersion("unknown")).toBe(false);
});

it("tells builds apart by their version, and builds that are no release also by their commit", () => {
  expect(sameBuild({ version: "1.2.0", commit: "aaa" }, { version: "1.2.0", commit: "bbb" })).toBe(true);
  expect(sameBuild({ version: "1.2.0", commit: "aaa" }, { version: "1.1.0", commit: "aaa" })).toBe(false);
  expect(sameBuild({ version: "edge", commit: "aaa" }, { version: "edge", commit: "aaa" })).toBe(true);
  expect(sameBuild({ version: "edge", commit: "aaa" }, { version: "edge", commit: "bbb" })).toBe(false);
  // An image that doesn't say its commit matches on its version.
  expect(sameBuild({ version: "edge", commit: "" }, { version: "edge", commit: "bbb" })).toBe(true);
});

it("names a release by its version, and another build with its short commit", () => {
  expect(buildLabel({ version: "1.2.0", commit: "0123456789abcdef" })).toBe("1.2.0");
  expect(buildLabel({ version: "edge", commit: "0123456789abcdef" })).toBe("edge (0123456)");
  expect(buildLabel({ version: "dev", commit: "" })).toBe("dev");
});
