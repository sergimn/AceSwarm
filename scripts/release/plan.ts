/**
 * Works out a release for the release workflow, and checks it can go ahead.
 *
 *   node scripts/release/plan.ts --tag v1.2.0 --image-prefix ghcr.io/sergimn/aceswarm
 *   node scripts/release/plan.ts --dry-run --image-prefix ghcr.io/sergimn/aceswarm
 *
 * Prints the plan, writes it to $GITHUB_OUTPUT and $GITHUB_STEP_SUMMARY when they are set, and
 * exits 1 when the release can't go ahead. A dry run releases the version in package.json.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { IMAGES, planRelease, type ReleasePlan } from "./release-plan.ts";
import { repositoryVersion, versionUses } from "./version-files.ts";

const root = path.resolve(import.meta.dirname, "../..");
const { values } = parseArgs({
  options: {
    tag: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    "image-prefix": { type: "string", default: "ghcr.io/sergimn/aceswarm" },
  },
});
if ((values.tag === undefined) === !values["dry-run"]) {
  process.stderr.write("usage: plan.ts (--tag vX.Y.Z | --dry-run) [--image-prefix <prefix>]\n");
  process.exit(2);
}

const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const onMain = (() => {
  try {
    git("merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main");
    return true;
  } catch {
    return false;
  }
})();

const plan = planRelease({
  ...(values.tag !== undefined && { tag: values.tag }),
  repositoryVersion: repositoryVersion(root),
  uses: versionUses(root),
  changelog: readFileSync(path.join(root, "CHANGELOG.md"), "utf8"),
  existingTags: git("tag", "--list").split("\n").filter(Boolean),
  onMain,
  subject: git("log", "-1", "--format=%s"),
  imagePrefix: values["image-prefix"],
});

for (const error of plan.errors) {
  process.stdout.write(`::error::${error}\n`);
}
for (const warning of plan.warnings) {
  process.stdout.write(`::warning::${warning}\n`);
}
const report = summary(plan);
process.stdout.write(`${report}\n`);
if (process.env["GITHUB_OUTPUT"] !== undefined) {
  appendFileSync(process.env["GITHUB_OUTPUT"], outputs(plan));
}
if (process.env["GITHUB_STEP_SUMMARY"] !== undefined) {
  appendFileSync(process.env["GITHUB_STEP_SUMMARY"], `${report}\n`);
}
process.exit(plan.errors.length > 0 ? 1 : 0);

/** A step output that may span lines, between delimiters no value can hold. */
function multiline(name: string, value: string): string {
  const delimiter = `EOF_${randomUUID()}`;
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

function outputs(plan: ReleasePlan): string {
  return [
    `publish=${String(plan.publish)}\n`,
    `version=${plan.version}\n`,
    `latest=${String(plan.latest)}\n`,
    `prerelease=${String(plan.prerelease)}\n`,
    // The images are pushed under their version first, and get these once all of them are.
    `floating-tags=${plan.tags.slice(1).join(" ")}\n`,
    `images=${IMAGES.join(" ")}\n`,
    multiline("notes", plan.notes),
  ].join("");
}

function summary(plan: ReleasePlan): string {
  const problems = [...plan.errors.map((text) => `- Error: ${text}`), ...plan.warnings.map((text) => `- ${text}`)];
  return [
    `## ${plan.publish ? "Release" : "Dry run of the release of"} ${plan.version}`,
    "",
    `- Image tags: ${plan.tags.map((tag) => `\`${tag}\``).join(", ")}`,
    `- Pre-release: ${plan.prerelease ? "yes" : "no"}`,
    `- Latest release: ${plan.latest ? "yes" : "no"}`,
    ...(problems.length > 0 ? ["", plan.publish ? "Problems:" : "A release would fail on:", "", ...problems] : []),
    "",
    "### Release text",
    "",
    plan.notes,
  ].join("\n");
}
