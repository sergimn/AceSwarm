import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PARTS } from "../parts.ts";

const E2E_DIR = join(import.meta.dirname, "..");
const WORKFLOW = readFileSync(join(E2E_DIR, "../.github/workflows/e2e.yml"), "utf8");
const MESH_SH = readFileSync(join(E2E_DIR, "mesh.sh"), "utf8");

interface Runner {
  runtime: string;
  role: string;
  arch: string;
  part: string | undefined;
  label: string;
  broadcasts: string[];
}

/** The entries of the stack job's matrix in e2e.yml, which are the only lines that start a list item with `runtime:`. */
function runners(): Runner[] {
  const entries: Record<string, string>[] = [];
  for (const line of WORKFLOW.split("\n")) {
    const match = /^\s+(- )?(runtime|role|arch|part|label|broadcasts): "?([^"#]*)"?\s*$/.exec(line);
    if (match === null) {
      continue;
    }
    if (match[1] !== undefined) {
      entries.push({});
    }
    entries.at(-1)![match[2]!] = match[3]!;
  }
  return entries.map((entry) => ({
    runtime: entry["runtime"]!,
    role: entry["role"]!,
    arch: entry["arch"]!,
    part: entry["part"],
    label: entry["label"]!,
    broadcasts: entry["broadcasts"]!.split(","),
  }));
}

/** What `mesh.sh ip ROLE` prints. */
function meshIp(role: string): string {
  return execFileSync("bash", [join(E2E_DIR, "mesh.sh"), "ip", role], { encoding: "utf8" }).trim();
}

/** The job name `mesh.sh` has for a role (its job_name function), which it looks the peer's job up by. */
function meshJobName(role: string): string | undefined {
  return new RegExp(String.raw`^\s+${role}\) echo "([^"]+)" ;;$`, "m").exec(MESH_SH)?.[1];
}

/** How many broadcasts the source job starts (`broadcast.sh start HOST COUNT`). */
function broadcastCount(): number {
  const count = /broadcast\.sh start "[^"]*" (\d+)/.exec(WORKFLOW)?.[1];
  expect(count).toBeDefined();
  return Number(count);
}

describe("the stack jobs of the E2E workflow", () => {
  const stacks = runners();

  it("have one job per half of the suite for each x86_64 runtime, and the arm64 job", () => {
    expect(stacks.map(({ role }) => role)).toHaveLength(5);
    for (const runtime of ["docker", "podman"]) {
      const parts = stacks
        .filter((stack) => stack.runtime === runtime && stack.arch !== "arm64")
        .map(({ part = "" }) => part)
        .toSorted((a, b) => a.localeCompare(b, "en"));
      expect(parts, `the halves ${runtime} runs`).toEqual(
        Object.keys(PARTS).toSorted((a, b) => a.localeCompare(b, "en")),
      );
    }
    const arm64 = stacks.filter(({ arch }) => arch === "arm64");
    expect(arm64.map(({ role }) => role)).toEqual(["stack-arm64"]);
    expect(arm64[0]?.part).toBeUndefined();
  });

  it("are the roles that the WireGuard and broadcast jobs serve", () => {
    const served = /^ {2}STACK_ROLES: (.+)$/m.exec(WORKFLOW)?.[1]?.split(" ");
    expect(served?.toSorted((a, b) => a.localeCompare(b, "en"))).toEqual(
      stacks.map(({ role }) => role).toSorted((a, b) => a.localeCompare(b, "en")),
    );
  });

  it("have a mesh address of their own, and a job name that mesh.sh finds them by", () => {
    const addresses = stacks.map(({ role }) => meshIp(role));
    expect(new Set(addresses).size).toBe(stacks.length);
    for (const address of addresses) {
      expect(address).toMatch(/^192\.0\.2\.\d+$/);
    }
    for (const { role, label } of stacks) {
      expect(meshJobName(role), `the job name of ${role} in mesh.sh`).toBe(`AceSwarm with real engines${label}`);
    }
  });

  it("play broadcasts of their own, which the source job makes", () => {
    const played = stacks.flatMap(({ broadcasts }) => broadcasts);
    // A broadcast two runners play would show their announces together in the tracker's stats.
    expect(new Set(played).size).toBe(played.length);
    const made = Array.from({ length: broadcastCount() }, (_, index) => `bc${String(index + 1)}`);
    expect(played.toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }))).toEqual(made);
  });
});
