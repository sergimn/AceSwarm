/**
 * What a release publishes, worked out before anything is built: its version, image tags and
 * notes, and the problems that stop it. The release workflow runs it through `plan.ts`.
 */
import { releaseNotes } from "./changelog.ts";
import { releaseTags } from "./image-tags.ts";
import { isPrerelease, parseTag, parseVersion, type Version } from "./semver.ts";
import type { VersionUse } from "./version-files.ts";

/** The AceSwarm images: the build matrices of release.yml and ci.yml list the same. */
export const IMAGES = ["controller", "transcoder", "netgw", "engine"] as const;

export interface PlanInput {
  /** The tag being released, such as `v1.2.0`; none for a dry run. */
  readonly tag?: string;
  /** The root package.json's version. */
  readonly repositoryVersion: string;
  /** Every place that holds the version (see version-files.ts). */
  readonly uses: readonly VersionUse[];
  /** The text of CHANGELOG.md. */
  readonly changelog: string;
  /** Every tag in the repository. */
  readonly existingTags: readonly string[];
  /** Whether the commit being released is on main. */
  readonly onMain: boolean;
  /** The subject of the commit being released. */
  readonly subject: string;
  /** Such as `ghcr.io/sergimn/aceswarm`: the images are `<prefix>-<image>`. */
  readonly imagePrefix: string;
}

export interface ReleasePlan {
  readonly publish: boolean;
  readonly version: string;
  readonly tags: readonly string[];
  readonly latest: boolean;
  readonly prerelease: boolean;
  /** The GitHub release's text: the CHANGELOG.md section, then the images and how to update. */
  readonly notes: string;
  /** Problems that stop the release (and fail a dry run). */
  readonly errors: readonly string[];
  /** Problems that a dry run reports and a release would fail on. */
  readonly warnings: readonly string[];
}

export function planRelease(input: PlanInput): ReleasePlan {
  const publish = input.tag !== undefined;
  const errors: string[] = [];
  const warnings: string[] = [];
  // A dry run fails on what fails any build, and reports what only a release needs.
  const releaseProblems = publish ? errors : warnings;

  const version = parseVersion(input.repositoryVersion);
  if (version === undefined) {
    errors.push(`package.json's version "${input.repositoryVersion}" is not a release version (1.2.3 or 1.2.3-rc.1)`);
  }
  const disagreeing = input.uses.filter((use) => use.version !== input.repositoryVersion);
  for (const use of disagreeing) {
    errors.push(
      `${use.file} (${use.where}) says ${use.version || "nothing"}, package.json ${input.repositoryVersion}: run node scripts/release/set-version.ts ${input.repositoryVersion}`,
    );
  }
  if (input.tag !== undefined) {
    const tagged = parseTag(input.tag);
    if (tagged === undefined) {
      errors.push(`the tag ${input.tag} is not a release tag (v1.2.3 or v1.2.3-rc.1)`);
    } else if (tagged.text !== input.repositoryVersion) {
      errors.push(`the tag ${input.tag} is not the version in package.json, ${input.repositoryVersion}`);
    }
  }
  if (!input.onMain) {
    releaseProblems.push("the commit is not on main: release only a commit that main has");
  }
  if (publish && !input.subject.startsWith(`Release ${input.repositoryVersion} (#`)) {
    warnings.push(
      `the tagged commit is "${input.subject}", not the merge of the release's pull request: its notes and checks may not cover all of it`,
    );
  }
  const ownTag = `v${input.repositoryVersion}`;
  if (!publish && input.existingTags.includes(ownTag)) {
    warnings.push(`${ownTag} is released already: the next release needs a new version`);
  }
  const notes = releaseNotes(input.changelog, input.repositoryVersion);
  if (notes === undefined) {
    releaseProblems.push(
      `CHANGELOG.md has no notes for ${input.repositoryVersion} (a "## ${input.repositoryVersion}" section)`,
    );
  }

  const released = input.existingTags
    .filter((tag) => tag !== ownTag)
    .map((tag) => parseTag(tag))
    .filter((other): other is Version => other !== undefined);
  const { tags, latest } = version === undefined ? { tags: [], latest: false } : releaseTags(version, released);
  return {
    publish,
    version: input.repositoryVersion,
    tags,
    latest,
    prerelease: version !== undefined && isPrerelease(version),
    notes: `${notes ?? "_No notes yet._"}\n\n${footer(input.repositoryVersion, input.imagePrefix)}`,
    errors,
    warnings,
  };
}

function footer(version: string, imagePrefix: string): string {
  const images = IMAGES.map((image) => `- \`${imagePrefix}-${image}:${version}\``);
  return [
    "### Images",
    "",
    "For linux/amd64 and linux/arm64. The parts of AceSwarm only work with parts of the same version: a checkout of this release's tag runs these images.",
    "",
    ...images,
    "",
    "### Install or update",
    "",
    "In your clone of the repository (see the README for a new install):",
    "",
    "```sh",
    "git fetch --tags",
    `git checkout v${version}`,
    "docker compose pull",
    "docker compose --profile build pull engine",
    "docker compose up -d",
    "```",
    "",
    "When the notes above say so, run `docker compose down` first. Streams stop for a short time during the update and start again by themselves. An engine that was running goes on with its image until the controller replaces it with a new engine, and the next engine has this release's.",
  ].join("\n");
}
