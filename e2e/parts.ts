/**
 * The spec files of `e2e/tests` that each of the two halves of the suite runs. An x86_64 stack
 * runner runs one half (`E2E_PART=1` or `2`, set by the matrix of .github/workflows/e2e.yml;
 * playwright.config.ts picks the files), so a Docker and a Podman runner each take the whole suite
 * between them in about half the time. See "Time limits" in e2e/README.md.
 *
 * Every spec starts from `resetStack` and takes back what it changed, so a spec can run in either
 * half and after any other. Keep a spec's cases in its own file: a half is made of whole files, and
 * the cases of a file depend on each other (most run in serial mode).
 *
 * The minutes are the sum of Playwright's per-test times of a Podman run (PR #146, run
 * 48167139920); the halves are close to equal, and took 23 to 25 minutes in the first run of the
 * split (PR #149). When a half grows by 5 minutes or more over the other, move a spec over.
 * e2e/test/parts.test.ts fails when a spec file is in no half, or in two.
 */
export const PARTS: Record<string, readonly string[]> = {
  // 23.6 minutes.
  "1": ["isolation.spec.ts", "layout.spec.ts", "modes.spec.ts", "path-start.spec.ts", "recovery.spec.ts"],
  // 24.2 minutes.
  "2": [
    "controller-restart.spec.ts",
    "disk-cache.spec.ts",
    "engine-logs.spec.ts",
    "navigation.spec.ts",
    "paths.spec.ts",
    "standby.spec.ts",
    "streams.spec.ts",
    "wireguard-only.spec.ts",
  ],
};

/**
 * Specs that run on the arm64 runner only, whose own steps name them, so they are in no half (a run
 * without `E2E_PART` loads them on the other runners too, and they skip themselves).
 */
export const ARM64_ONLY: readonly string[] = ["arm64-disk-cache.spec.ts"];

/** The files of a half, as Playwright globs; throws for a half that doesn't exist. */
export function partFiles(part: string): string[] {
  const files = PARTS[part];
  if (files === undefined) {
    throw new Error(`E2E_PART=${part} is not a half of the suite: use ${Object.keys(PARTS).join(" or ")}`);
  }
  return files.map((file) => `**/${file}`);
}
