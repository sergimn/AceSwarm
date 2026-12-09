/**
 * The material for a release's notes: every pull request squash-merged into main since the last
 * release, sorted into what users may notice, dependency updates and internal work. Not the notes
 * themselves: SKILL.md says how to write them from it.
 *
 *   git fetch origin main --tags
 *   node .claude/skills/release/gather-prs.ts [--since <tag>] [--until <ref>]
 *
 * --since is the last release by default: the newest release tag (not a pre-release) that --until
 * has. --until is origin/main by default.
 */
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { compareVersions, isPrerelease, parseTag, type Version } from "../../../scripts/release/semver.ts";
import { areas, kind, parseSubject, settingsFiles, stripTrailers, type MergedPr } from "./pr-areas.ts";

const USAGE = "Usage: node .claude/skills/release/gather-prs.ts [--since <tag>] [--until <ref>]\n";

function options(): { since?: string; until: string; help: boolean } {
  try {
    const { values } = parseArgs({
      options: {
        since: { type: "string" },
        until: { type: "string", default: "origin/main" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    return values;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n${USAGE}`);
    process.exit(2);
  }
}

const values = options();
if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
const until = values.until;
// Piped into `head`, the output may stop being read before it ends.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") {
    throw error;
  }
  process.exit(0);
});
function git(...args: string[]): string {
  try {
    return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    // A ref that doesn't exist, such as a mistyped --since: git's own message says which.
    const stderr = (error as { stderr?: string }).stderr ?? "";
    process.stderr.write(`git ${args.join(" ")} failed: ${stderr.trim() || (error as Error).message}\n`);
    process.exit(2);
  }
}

if (git("rev-parse", "--is-shallow-repository").trim() === "true") {
  process.stderr.write("This clone is shallow: run `git fetch --unshallow --tags origin` first.\n");
  process.exit(1);
}
const since = values.since ?? lastRelease();
const prs = mergedPrs(since === undefined ? until : `${since}..${until}`);
process.stdout.write(render(prs));

/** The newest release tag that `until` has, pre-releases left out. */
function lastRelease(): string | undefined {
  const releases = git("tag", "--list", "v*", "--merged", until)
    .split("\n")
    .map((tag) => parseTag(tag.trim()))
    .filter((version): version is Version => version !== undefined && !isPrerelease(version))
    .toSorted(compareVersions);
  const newest = releases.at(-1);
  return newest === undefined ? undefined : `v${newest.text}`;
}

function mergedPrs(range: string): MergedPr[] {
  // Fields end in a unit separator, commits in a record separator.
  const log = git("log", "--first-parent", "--format=%H%x1f%an%x1f%s%x1f%b%x1e", range);
  return log
    .split("\u{1E}")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [commit = "", author = "", subject = "", body = ""] = record.split("\u{1F}", 4);
      const files = git("diff-tree", "--no-commit-id", "--name-only", "-r", "--root", commit)
        .split("\n")
        .filter(Boolean);
      return { ...parseSubject(subject), body: stripTrailers(body), author, commit, files };
    });
}

function render(prs: readonly MergedPr[]): string {
  const head = git("rev-parse", "--short", until).trim();
  const lines = [
    `# Material for release notes: ${String(prs.length)} pull requests`,
    "",
    `Merged into main ${since === undefined ? "since the start" : `since ${since}`}, up to ${until} (${head}). This is what changed, not the notes: write those for users (SKILL.md).`,
  ];
  const user = prs.filter((pr) => kind(pr) === "user");
  lines.push("", `## Users may notice (${String(user.length)})`);
  for (const pr of user) {
    const settings = settingsFiles(pr);
    lines.push(
      "",
      `### ${label(pr)} ${pr.title}`,
      "",
      `Areas: ${areas(pr).join(", ")}.${settings.length > 0 ? ` Changes ${settings.join(" and ")}: check for settings to change on update.` : ""}`,
    );
    if (pr.body !== "") {
      // Quoted, so that the headings some bodies have stay inside their PR.
      lines.push("", ...pr.body.split("\n").map((line) => (line === "" ? ">" : `> ${line}`)));
    }
  }
  for (const [title, group] of [
    ["Dependency updates", prs.filter((pr) => kind(pr) === "dependencies")],
    ["Internal only", prs.filter((pr) => kind(pr) === "internal")],
  ] as const) {
    lines.push(
      "",
      `## ${title} (${String(group.length)})`,
      "",
      ...group.map((pr) => `- ${label(pr)} ${pr.title} (${areas(pr).join(", ")})`),
    );
  }
  return `${lines.join("\n")}\n`;
}

function label(pr: MergedPr): string {
  return pr.number === undefined ? pr.commit.slice(0, 7) : `#${String(pr.number)}`;
}
