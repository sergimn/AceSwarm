/**
 * The version of AceSwarm a process runs. Its image says it (`ACESWARM_VERSION` and
 * `ACESWARM_COMMIT`, see the Dockerfile): a release's version, `edge` for the published builds of
 * main, `dev` for any other build. Outside an image it is `dev`.
 */
export interface BuildInfo {
  readonly version: string;
  /** The commit the image was built from; empty when unknown. */
  readonly commit: string;
}

export function buildInfo(env: Readonly<Record<string, string | undefined>> = process.env): BuildInfo {
  const version = env["ACESWARM_VERSION"]?.trim() ?? "";
  return { version: version === "" ? "dev" : version, commit: env["ACESWARM_COMMIT"]?.trim() ?? "" };
}

/** A release's version (1.2.3 or 1.2.3-rc.1), not `edge` or `dev`. */
export function isReleaseVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[\dA-Za-z.-]+)?$/.test(version);
}
