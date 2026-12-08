import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { releaseNotes } from "../release/changelog.ts";
import { releaseTags } from "../release/image-tags.ts";
import { IMAGES, planRelease, type PlanInput } from "../release/release-plan.ts";
import { compareVersions, parseTag, parseVersion, type Version } from "../release/semver.ts";
import { repositoryVersion, setVersion, versionUses } from "../release/version-files.ts";

const root = path.resolve(import.meta.dirname, "../..");

function version(text: string): Version {
  const parsed = parseVersion(text);
  if (parsed === undefined) {
    throw new Error(`not a version: ${text}`);
  }
  return parsed;
}

describe("the repository's version", () => {
  it("is the same everywhere the repository holds it", () => {
    const expected = repositoryVersion(root);
    const disagreeing = versionUses(root).filter((use) => use.version !== expected);
    expect(disagreeing, "run node scripts/release/set-version.ts <version>").toEqual([]);
  });

  it("is a release version", () => {
    expect(parseVersion(repositoryVersion(root))).toBeDefined();
  });

  it("pins every AceSwarm image in compose.yaml", () => {
    const compose = readFileSync(path.join(root, "compose.yaml"), "utf8");
    const images = compose
      .matchAll(/^\s+image: (.*aceswarm\}?-\w+.*)$/gm)
      .map((match) => match[1])
      .toArray();
    expect(images.length).toBeGreaterThanOrEqual(5);
    for (const image of images) {
      expect(image).toMatch(/:\$\{ACESWARM_VERSION:-[^}]+\}\}?$/);
    }
    expect(compose).toContain(
      "ENGINE_IMAGE: ${ENGINE_IMAGE:-${ACESWARM_IMAGE_PREFIX:-ghcr.io/sergimn/aceswarm}-engine:",
    );
    expect(compose).not.toMatch(/aceswarm[\w-]*:latest/);
  });
});

describe("setVersion", () => {
  let copy: string | undefined;
  afterEach(() => {
    if (copy !== undefined) {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it("writes the version to every place that holds it, and nothing else", () => {
    copy = mkdtempSync(path.join(tmpdir(), "aceswarm-version-"));
    const workspaces = ["packages", "apps"].flatMap((parent) =>
      readdirSync(path.join(root, parent)).map((name) => path.join(parent, name, "package.json")),
    );
    for (const file of ["package.json", "package-lock.json", "compose.yaml", ...workspaces]) {
      mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
      cpSync(path.join(root, file), path.join(copy, file));
    }
    const before = readFileSync(path.join(copy, "package-lock.json"), "utf8");

    const changed = setVersion(copy, "9.8.7-rc.1");

    expect(changed).toContain("compose.yaml");
    expect(changed).toContain("package-lock.json");
    expect(changed).toContain(path.join("apps", "controller", "package.json"));
    expect(repositoryVersion(copy)).toBe("9.8.7-rc.1");
    expect(versionUses(copy).filter((use) => use.version !== "9.8.7-rc.1")).toEqual([]);
    const after = readFileSync(path.join(copy, "package-lock.json"), "utf8");
    const changedLines = after.split("\n").filter((line, index) => line !== before.split("\n")[index]);
    expect(changedLines.every((line) => line.includes("9.8.7-rc.1"))).toBe(true);
    expect(setVersion(copy, "9.8.7-rc.1")).toEqual([]);
  });
});

describe("versions", () => {
  it("parses releases and pre-releases, and refuses the rest", () => {
    expect(version("1.2.3")).toMatchObject({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(version("1.2.3-rc.1").prerelease).toEqual(["rc", "1"]);
    for (const text of ["v1.2.3", "1.2", "01.2.3", "1.2.3+build.5", "1.2.3-", "1.2.3-01", "latest"]) {
      expect(parseVersion(text), text).toBeUndefined();
    }
    expect(parseTag("v1.2.3")?.text).toBe("1.2.3");
    expect(parseTag("1.2.3")).toBeUndefined();
  });

  it("orders them as semver does", () => {
    const ordered = [
      "0.9.0",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "1.10.0",
      "2.0.0",
    ];
    const shuffled = [...ordered].toReversed();
    expect(shuffled.toSorted((a, b) => compareVersions(version(a), version(b)))).toEqual(ordered);
    expect(compareVersions(version("1.0.0"), version("1.0.0"))).toBe(0);
  });
});

function tags(text: string, released: string[] = []): ReturnType<typeof releaseTags> {
  return releaseTags(
    version(text),
    released.map((other) => version(other)),
  );
}

describe("releaseTags", () => {
  it("gives the newest release every tag", () => {
    expect(tags("1.2.3", ["1.2.2", "1.1.0", "0.9.0"])).toEqual({ tags: ["1.2.3", "1.2", "1", "latest"], latest: true });
  });

  it("never gives a 0.x release a major tag", () => {
    expect(tags("0.3.1", ["0.3.0"])).toEqual({ tags: ["0.3.1", "0.3", "latest"], latest: true });
  });

  it("moves no tag for a pre-release", () => {
    expect(tags("2.0.0-rc.1", ["1.9.0"])).toEqual({ tags: ["2.0.0-rc.1"], latest: false });
  });

  it("leaves the tags of newer releases alone when fixing an older line", () => {
    expect(tags("1.4.3", ["1.5.0", "1.4.2"])).toEqual({ tags: ["1.4.3", "1.4"], latest: false });
    expect(tags("1.5.1", ["2.0.0", "1.5.0"])).toEqual({ tags: ["1.5.1", "1.5", "1"], latest: false });
  });

  it("lets a release follow its pre-releases", () => {
    expect(tags("2.0.0", ["2.0.0-rc.2", "1.9.0"])).toEqual({ tags: ["2.0.0", "2.0", "2", "latest"], latest: true });
  });
});

describe("releaseNotes", () => {
  const changelog = [
    "# Changelog",
    "",
    "Intro.",
    "",
    "## 1.1.0 - 2026-12-20",
    "",
    "### New",
    "",
    "- Something new.",
    "",
    "## 1.0.0 - 2026-12-10",
    "",
    "First release.",
    "",
    "## 0.9.0",
    "",
  ].join("\n");

  it("takes one release's section, without its heading", () => {
    expect(releaseNotes(changelog, "1.1.0")).toBe("### New\n\n- Something new.");
    expect(releaseNotes(changelog, "1.0.0")).toBe("First release.");
  });

  it("keeps a code block of the notes whole", () => {
    const notes = "## 1.0.0\n\nRun:\n\n```sh\n## not a heading\n```\n\nDone.\n\n## 0.9.0\n\nOld.\n";
    expect(releaseNotes(notes, "1.0.0")).toBe("Run:\n\n```sh\n## not a heading\n```\n\nDone.");
  });

  it("finds none for a release without a section, or with an empty one", () => {
    expect(releaseNotes(changelog, "1.2.0")).toBeUndefined();
    expect(releaseNotes(changelog, "1.1")).toBeUndefined();
    expect(releaseNotes(changelog, "0.9.0")).toBeUndefined();
  });
});

describe("planRelease", () => {
  const base: PlanInput = {
    repositoryVersion: "1.2.0",
    uses: [{ file: "compose.yaml", where: "line 30", version: "1.2.0" }],
    changelog: "# Changelog\n\n## 1.2.0 - 2026-12-10\n\nNotes.\n",
    existingTags: ["v1.1.0", "v1.0.0", "not-a-release"],
    onMain: true,
    subject: "Release 1.2.0 (#140)",
    imagePrefix: "ghcr.io/sergimn/aceswarm",
  };

  it("releases the tagged version with its notes and the images", () => {
    const plan = planRelease({ ...base, tag: "v1.2.0", existingTags: [...base.existingTags, "v1.2.0"] });
    expect(plan).toMatchObject({ publish: true, version: "1.2.0", latest: true, prerelease: false, errors: [] });
    expect(plan.tags).toEqual(["1.2.0", "1.2", "1", "latest"]);
    expect(plan.notes).toMatch(/^Notes\.\n\n### Images\n/);
    expect(plan.notes).toContain("- `ghcr.io/sergimn/aceswarm-engine:1.2.0`");
    expect(plan.notes).toContain(
      "git checkout v1.2.0\ndocker compose pull\ndocker compose --profile build pull engine\n",
    );
  });

  it("refuses a tag that is not package.json's version, a commit off main and missing notes", () => {
    const plan = planRelease({ ...base, tag: "v1.3.0", onMain: false, changelog: "# Changelog\n" });
    expect(plan.errors).toHaveLength(3);
    expect(plan.errors.join("\n")).toMatch(
      /not the version in package.json.*\n.*not on main.*\n.*no notes for 1\.2\.0/,
    );
  });

  it("warns when the tagged commit is not the merge of the release's pull request", () => {
    const plan = planRelease({ ...base, tag: "v1.2.0", subject: "Fix something else (#141)" });
    expect(plan.errors).toEqual([]);
    expect(plan.warnings).toEqual([expect.stringContaining("not the merge of the release's pull request")]);
    expect(planRelease({ ...base, subject: "Fix something else (#141)" }).warnings).toEqual([]);
  });

  it("refuses a place that holds another version", () => {
    const plan = planRelease({
      ...base,
      tag: "v1.2.0",
      uses: [{ file: "compose.yaml", where: "line 30", version: "1.1.0" }],
    });
    expect(plan.errors).toEqual([
      "compose.yaml (line 30) says 1.1.0, package.json 1.2.0: run node scripts/release/set-version.ts 1.2.0",
    ]);
  });

  it("only warns in a dry run about what only a release needs", () => {
    const plan = planRelease({ ...base, onMain: false, changelog: "", existingTags: ["v1.2.0"] });
    expect(plan.publish).toBe(false);
    expect(plan.errors).toEqual([]);
    expect(plan.warnings).toHaveLength(3);
    expect(plan.notes).toMatch(/^_No notes yet\._/);
  });
});

describe("the release workflow", () => {
  it("builds the same images as CI, and the release notes list them", () => {
    for (const workflow of ["release.yml", "ci.yml"]) {
      const text = readFileSync(path.join(root, ".github", "workflows", workflow), "utf8");
      const images = text
        .matchAll(/^\s+- image: (\S+)$/gm)
        .map((match) => match[1])
        .toArray();
      expect(images, workflow).toEqual([...IMAGES]);
    }
  });
});
