/**
 * Release notes live in CHANGELOG.md, newest release first, one section per release under a
 * heading such as `## 1.2.0 - 2026-12-10`. The release workflow publishes a release's section as
 * its GitHub release text.
 */

/** The notes of one release: its section without the heading, or undefined when it has none. */
export function releaseNotes(changelog: string, version: string): string | undefined {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => headingVersion(line) === version);
  if (start === -1) {
    return undefined;
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  const notes = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  return notes === "" ? undefined : notes;
}

/** The version of a release heading (`## 1.2.0` or `## 1.2.0 - 2026-12-10`), else undefined. */
function headingVersion(line: string): string | undefined {
  const match = /^## (\S+)(?: - .*)?$/.exec(line.trimEnd());
  return match?.[1];
}
