/**
 * Sets AceSwarm's version everywhere the repository holds it (see version-files.ts):
 *
 *   node scripts/release/set-version.ts 1.2.0
 */
import path from "node:path";
import { parseVersion } from "./semver.ts";
import { setVersion } from "./version-files.ts";

const root = path.resolve(import.meta.dirname, "../..");
const [version] = process.argv.slice(2);
if (version === undefined || parseVersion(version) === undefined) {
  process.stderr.write("usage: set-version.ts <version>, such as 1.2.0 or 1.2.0-rc.1 (no leading v)\n");
  process.exit(2);
}
const changed = setVersion(root, version);
process.stdout.write(changed.length === 0 ? `Already ${version}.\n` : `Set ${version} in ${changed.join(", ")}.\n`);
