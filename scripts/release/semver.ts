/**
 * AceSwarm's release versions: semver 2.0 without build metadata, since an image tag can't hold
 * the `+`. A pre-release (`1.2.0-rc.1`) comes before its release (`1.2.0`).
 */
export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** The dot-separated pre-release identifiers: `["rc", "1"]` for `1.2.0-rc.1`, none for a release. */
  readonly prerelease: readonly string[];
  /** The version as written, without a leading `v`. */
  readonly text: string;
}

const NUMBER = String.raw`0|[1-9]\d*`;
const IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)`;
const VERSION_PATTERN = new RegExp(
  String.raw`^(${NUMBER})\.(${NUMBER})\.(${NUMBER})(?:-(${IDENTIFIER}(?:\.${IDENTIFIER})*))?$`,
);

/** Parses `1.2.3` or `1.2.3-rc.1`; anything else, a leading `v` included, gives undefined. */
export function parseVersion(text: string): Version | undefined {
  const match = VERSION_PATTERN.exec(text);
  if (match === null) {
    return undefined;
  }
  const [, major = "", minor = "", patch = "", prerelease] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease === undefined ? [] : prerelease.split("."),
    text,
  };
}

/** Parses a release tag such as `v1.2.3`; other tags give undefined. */
export function parseTag(tag: string): Version | undefined {
  return tag.startsWith("v") ? parseVersion(tag.slice(1)) : undefined;
}

export function isPrerelease(version: Version): boolean {
  return version.prerelease.length > 0;
}

/** Negative when a comes before b, positive when after, 0 when they are the same version. */
export function compareVersions(a: Version, b: Version): number {
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (core !== 0) {
    return core;
  }
  if (!isPrerelease(a) || !isPrerelease(b)) {
    // A release comes after its pre-releases.
    return Number(isPrerelease(b)) - Number(isPrerelease(a));
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const order = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (order !== 0) {
      return order;
    }
  }
  return 0;
}

function compareIdentifiers(a: string | undefined, b: string | undefined): number {
  if (a === undefined || b === undefined) {
    // The one with fewer identifiers comes first: 1.0.0-rc before 1.0.0-rc.1.
    return Number(a !== undefined) - Number(b !== undefined);
  }
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    return Number(a) - Number(b);
  }
  if (aNumeric !== bNumeric) {
    // Numeric identifiers come before alphanumeric ones.
    return aNumeric ? -1 : 1;
  }
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}
