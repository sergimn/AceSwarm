import { compareVersions, isPrerelease, type Version } from "./semver.ts";

export interface ReleaseTags {
  /** Every tag the release's images get, the version itself first. */
  readonly tags: readonly string[];
  /** Whether this is the newest release, which `latest` and GitHub's "Latest release" name. */
  readonly latest: boolean;
}

/**
 * The image tags of a release, given the versions released before it (other tags than its own).
 *
 * - A pre-release gets its own version only, and moves no tag.
 * - A release gets its version, plus `<major>.<minor>`, `<major>` and `latest` while no newer
 *   release has them. Releases come from main, so each is the newest; should an older one come
 *   anyway (1.4.3 after 1.5.0), it leaves `1` and `latest` alone. `0` is never a tag: before
 *   1.0.0 every minor version may break compatibility.
 */
export function releaseTags(version: Version, released: readonly Version[]): ReleaseTags {
  if (isPrerelease(version)) {
    return { tags: [version.text], latest: false };
  }
  const newer = released.filter((other) => !isPrerelease(other) && compareVersions(other, version) > 0);
  const tags = [version.text];
  if (newer.every((other) => other.major !== version.major || other.minor !== version.minor)) {
    tags.push(`${String(version.major)}.${String(version.minor)}`);
  }
  if (version.major > 0 && newer.every((other) => other.major !== version.major)) {
    tags.push(String(version.major));
  }
  const latest = newer.length === 0;
  if (latest) {
    tags.push("latest");
  }
  return { tags, latest };
}
