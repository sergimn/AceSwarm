/**
 * Where the repository holds AceSwarm's version. The root package.json is the source: every
 * other place must say the same, and `set-version.ts` writes them all.
 *
 * - every workspace's package.json, with its dependencies on other workspaces
 * - package-lock.json
 * - compose.yaml: the default of `ACESWARM_VERSION`, the tag of every AceSwarm image, so that a
 *   checkout runs the images of its own version
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** One place that holds the version. */
export interface VersionUse {
  /** The file, relative to the repository's root. */
  readonly file: string;
  /** What in the file, such as `version` or `dependencies["@aceswarm/shared"]`. */
  readonly where: string;
  readonly version: string;
}

interface PackageJson {
  name?: string;
  version?: string;
  workspaces?: string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface PackageLock extends PackageJson {
  packages: Record<string, PackageJson>;
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies"] as const;
const COMPOSE_VERSION = /\$\{ACESWARM_VERSION:-([^}]*)\}/g;

/** The root package.json's version: AceSwarm's version. */
export function repositoryVersion(root: string): string {
  const version = (readJson(root, "package.json") as PackageJson).version;
  if (version === undefined) {
    throw new Error("package.json has no version");
  }
  return version;
}

/** Every place that holds the version, and what it says. */
export function versionUses(root: string): VersionUse[] {
  const workspaces = workspaceDirectories(root);
  const names = new Set(workspaces.map((dir) => (readJson(root, path.join(dir, "package.json")) as PackageJson).name));
  const uses: VersionUse[] = [];
  for (const dir of ["", ...workspaces]) {
    const file = path.join(dir, "package.json");
    uses.push(...packageUses(file, readJson(root, file) as PackageJson, names));
  }
  const lock = readJson(root, "package-lock.json") as PackageLock;
  uses.push(...packageUses("package-lock.json", lock, names));
  for (const dir of ["", ...workspaces]) {
    const entry = lock.packages[dir];
    if (entry === undefined) {
      throw new Error(`package-lock.json has no entry for the workspace "${dir}": run npm install`);
    }
    uses.push(...packageUses("package-lock.json", entry, names, `packages["${dir}"].`));
  }
  const compose = readFileSync(path.join(root, "compose.yaml"), "utf8");
  for (const match of compose.matchAll(COMPOSE_VERSION)) {
    const line = compose.slice(0, match.index).split("\n").length;
    uses.push({ file: "compose.yaml", where: `line ${String(line)}`, version: match[1] ?? "" });
  }
  return uses;
}

/** Writes `version` to every place that holds the version, and returns the files it changed. */
export function setVersion(root: string, version: string): string[] {
  const workspaces = workspaceDirectories(root);
  const names = new Set(workspaces.map((dir) => (readJson(root, path.join(dir, "package.json")) as PackageJson).name));
  const changed: string[] = [];
  const write = (file: string, text: string): void => {
    if (readFileSync(path.join(root, file), "utf8") === text) {
      return;
    }
    writeFileSync(path.join(root, file), text);
    changed.push(file);
  };
  for (const dir of ["", ...workspaces]) {
    const file = path.join(dir, "package.json");
    const manifest = readJson(root, file) as PackageJson;
    setPackageVersion(manifest, version, names);
    write(file, `${JSON.stringify(manifest, undefined, 2)}\n`);
  }
  const lock = readJson(root, "package-lock.json") as PackageLock;
  setPackageVersion(lock, version, names);
  for (const dir of ["", ...workspaces]) {
    const entry = lock.packages[dir];
    if (entry !== undefined) {
      setPackageVersion(entry, version, names);
    }
  }
  write("package-lock.json", `${JSON.stringify(lock, undefined, 2)}\n`);
  const compose = readFileSync(path.join(root, "compose.yaml"), "utf8");
  write(
    "compose.yaml",
    compose.replaceAll(COMPOSE_VERSION, () => `\${ACESWARM_VERSION:-${version}}`),
  );
  return changed;
}

/** The workspaces' folders, relative to the root, from the root package.json's `dir/*` globs. */
function workspaceDirectories(root: string): string[] {
  const patterns = (readJson(root, "package.json") as PackageJson).workspaces ?? [];
  return patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*") || pattern.slice(0, -2).includes("*")) {
      throw new Error(`unsupported workspace pattern "${pattern}": only "<folder>/*"`);
    }
    const parent = pattern.slice(0, -2);
    return readdirSync(path.join(root, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(path.join(root, parent, entry.name, "package.json")))
      .map((entry) => path.join(parent, entry.name))
      .toSorted((a, b) => a.localeCompare(b));
  });
}

function packageUses(
  file: string,
  manifest: PackageJson,
  workspaces: Set<string | undefined>,
  prefix = "",
): VersionUse[] {
  const uses: VersionUse[] = [{ file, where: `${prefix}version`, version: manifest.version ?? "" }];
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = Object.entries(manifest[field] ?? {});
    for (const [name, spec] of dependencies) {
      if (workspaces.has(name)) {
        uses.push({ file, where: `${prefix}${field}["${name}"]`, version: spec });
      }
    }
  }
  return uses;
}

function setPackageVersion(manifest: PackageJson, version: string, workspaces: Set<string | undefined>): void {
  manifest.version = version;
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = manifest[field] ?? {};
    const names = Object.keys(dependencies);
    for (const name of names) {
      if (workspaces.has(name)) {
        dependencies[name] = version;
      }
    }
  }
}

function readJson(root: string, file: string): unknown {
  return JSON.parse(readFileSync(path.join(root, file), "utf8"));
}
