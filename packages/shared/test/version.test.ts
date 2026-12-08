import { expect, it } from "vitest";
import { buildInfo, isReleaseVersion } from "../src/version.ts";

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
