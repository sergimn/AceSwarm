import type { BuildInfo } from "./builds.ts";

export { buildLabel, isReleaseVersion, sameBuild, type BuildInfo } from "./builds.ts";

/**
 * The version of AceSwarm a process runs. Its image says it (`ACESWARM_VERSION` and
 * `ACESWARM_COMMIT`, see the Dockerfile): a release's version, `edge` for the published builds of
 * main, `dev` for any other build. Outside an image it is `dev`.
 */
export function buildInfo(env: Readonly<Record<string, string | undefined>> = process.env): BuildInfo {
  const version = env["ACESWARM_VERSION"]?.trim() ?? "";
  return { version: version === "" ? "dev" : version, commit: env["ACESWARM_COMMIT"]?.trim() ?? "" };
}
