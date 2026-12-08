/**
 * Sorts the pull requests merged since the last release for gather-prs.ts: which parts of
 * AceSwarm each one touches, whether it changes a setting, and whether users can notice it.
 */

export interface MergedPr {
  /** The PR's number, from its squash commit's subject; undefined for a commit pushed directly. */
  readonly number: number | undefined;
  readonly title: string;
  /** The squash commit's body without its trailers: what changed and why. */
  readonly body: string;
  readonly author: string;
  readonly commit: string;
  readonly files: readonly string[];
}

export type PrKind = "user" | "dependencies" | "internal";

/** The part of the repository a file is in, by its path; first match wins. */
const AREAS: readonly (readonly [RegExp, string])[] = [
  [/(^|\/)test\//, "Tests"],
  [/\.test\.ts$/, "Tests"],
  [/^e2e\//, "Tests"],
  [/^\.github\//, "CI"],
  [/^\.claude\//, "Agent skills"],
  [/^scripts\//, "Release tooling"],
  [/^(RELEASING|CHANGELOG)\.md$/, "Release tooling"],
  [/^apps\/ui\//, "UI"],
  [/^apps\/controller\//, "Controller"],
  [/^apps\/transcoder\//, "Transcoder"],
  [/^apps\/netgw\//, "Network gateway"],
  [/^packages\/shared\//, "Shared code"],
  [/^engine\//, "Engine image"],
  [/^monitoring\/grafana\//, "Grafana"],
  [/^monitoring\//, "Monitoring"],
  [/^(compose\.yaml|\.env\.example)$/, "Settings"],
  [/^Dockerfile$/, "Images"],
  [/^(README\.md|docs\/)/, "Docs"],
  [/(^|\/)package(-lock)?\.json$/, "Dependencies"],
];

/** Areas no user notices on their own. */
const INTERNAL_AREAS = new Set(["Tests", "CI", "Agent skills", "Release tooling", "Tooling"]);

export function area(file: string): string {
  return AREAS.find(([pattern]) => pattern.test(file))?.[1] ?? "Tooling";
}

/** The areas a PR touches, in the order of AREAS. */
export function areas(pr: MergedPr): string[] {
  const touched = new Set(pr.files.map((file) => area(file)));
  const order = [...new Set(AREAS.map(([, name]) => name)), "Tooling"];
  return order.filter((name) => touched.has(name));
}

/** The files a user edits or reads to set AceSwarm up, which a release's notes must account for. */
export function settingsFiles(pr: MergedPr): string[] {
  return pr.files.filter((file) => file === "compose.yaml" || file === ".env.example");
}

/** Renovate's PRs are dependency updates; a PR that touches only internal areas is internal. */
export function kind(pr: MergedPr): PrKind {
  if (/renovate/i.test(pr.author) || /^(Update |Lock file maintenance)/.test(pr.title)) {
    return "dependencies";
  }
  const touched = areas(pr);
  return touched.length > 0 && touched.every((name) => INTERNAL_AREAS.has(name)) ? "internal" : "user";
}

/** A squash commit's subject is the PR's title with ` (#123)` after it. */
export function parseSubject(subject: string): { title: string; number: number | undefined } {
  const match = /^(.*) \(#(\d+)\)$/.exec(subject);
  return match === null
    ? { title: subject, number: undefined }
    : { title: match[1] ?? subject, number: Number(match[2]) };
}

const TRAILER = /^(co-authored-by|claude-session|signed-off-by|reviewed-by): /i;

/** A commit body without the trailers at its end (Co-Authored-By: and the like). */
export function stripTrailers(body: string): string {
  const lines = body.trimEnd().split("\n");
  while (lines.length > 0 && TRAILER.test(lines.at(-1) ?? "")) {
    lines.pop();
  }
  return lines.join("\n").trim();
}
