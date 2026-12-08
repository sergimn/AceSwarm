/**
 * Builds of AceSwarm and how to tell them apart, for the services and the page alike (no Node.js
 * here: the page imports it). `version.ts` reads a process's own build.
 */

/** A build of AceSwarm: a release's version, `edge` for the published builds of main, `dev` for any other. */
export interface BuildInfo {
  readonly version: string;
  /** The commit the image was built from; empty when unknown. */
  readonly commit: string;
}

/** A release's version (1.2.3 or 1.2.3-rc.1), not `edge` or `dev`. */
export function isReleaseVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[\dA-Za-z.-]+)?$/.test(version);
}

/**
 * Whether two parts run the same build: one release, or one commit of another build such as
 * `edge` (two `edge` builds can differ). A build whose commit is unknown matches on its version.
 */
export function sameBuild(a: BuildInfo, b: BuildInfo): boolean {
  return (
    a.version === b.version &&
    (isReleaseVersion(a.version) || a.commit === "" || b.commit === "" || a.commit === b.commit)
  );
}

/** A build in a few words: a release's version, or another build's version and short commit. */
export function buildLabel(build: BuildInfo): string {
  return isReleaseVersion(build.version) || build.commit === ""
    ? build.version
    : `${build.version} (${build.commit.slice(0, 7)})`;
}
