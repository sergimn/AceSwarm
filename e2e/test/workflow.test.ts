import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PARTS } from "../parts.ts";

const E2E_DIR = join(import.meta.dirname, "..");
const WORKFLOW = readFileSync(join(E2E_DIR, "../.github/workflows/e2e.yml"), "utf8");

interface Runner {
  runtime: string;
  role: string;
  arch: string;
  part: string | undefined;
  broadcasts: string[];
}

/** The lines of the stack job's matrix, which `include:` starts and a line indented less than its entries ends. */
function matrixLines(): string[] {
  const lines = WORKFLOW.split("\n");
  const start = lines.findIndex((line) => /^ {8}include:$/.test(line));
  expect(start, "the include list of the stack job's matrix").toBeGreaterThan(0);
  const body = lines.slice(start + 1);
  const end = body.findIndex((line) => /^ {0,9}\S/.test(line));
  return body.slice(0, end === -1 ? undefined : end);
}

/** The entries of the stack job's matrix in e2e.yml, one per list item that starts with `runtime:`. */
function runners(): Runner[] {
  const entries: Record<string, string>[] = [];
  for (const line of matrixLines()) {
    // `key: value` or `key: "value"`, with a comment after it or on a line of its own.
    const match = /^\s+(- )?(\w+): ("[^"]*"|[^"#\s][^#]*?)\s*(?:#.*)?$/.exec(line);
    if (match === null) {
      continue;
    }
    if (match[1] !== undefined) {
      entries.push({});
    }
    entries.at(-1)![match[2]!] = match[3]!.replaceAll(/^"|"$/g, "");
  }
  return entries.map((entry) => ({
    runtime: entry["runtime"]!,
    role: entry["role"]!,
    arch: entry["arch"]!,
    part: entry["part"],
    broadcasts: entry["broadcasts"]!.split(","),
  }));
}

/** The steps of the workflow, each as its own text (the first line is the step's name). */
function steps(): string[] {
  return WORKFLOW.split(/^ {6}- name: /m).slice(1);
}

/** What `mesh.sh ip ROLE` prints. */
function meshIp(role: string): string {
  return execFileSync("bash", [join(E2E_DIR, "mesh.sh"), "ip", role], { encoding: "utf8" }).trim();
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
    // Two halves for each of the two runtimes, and the arm64 job.
    expect(stacks).toHaveLength(2 * Object.keys(PARTS).length + 1);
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

  it("are the roles that the WireGuard and broadcast jobs serve, which take them all from STACK_ROLES", () => {
    const served = /^ {2}STACK_ROLES: (.+)$/m.exec(WORKFLOW)?.[1]?.split(" ");
    expect(served?.toSorted((a, b) => a.localeCompare(b, "en"))).toEqual(
      stacks.map(({ role }) => role).toSorted((a, b) => a.localeCompare(b, "en")),
    );
    // The steps that name the stack runners to join, wait for or write a profile for: a list written
    // out by hand in one of them could leave a runner out.
    const lines = WORKFLOW.split("\n").filter((line) =>
      /mesh\.sh (join (wg|source) |wait-all )|vpn\.sh start /.test(line),
    );
    // The WireGuard and broadcast jobs each join and wait for the stacks, and the first writes the profiles.
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(line, "a step that lists the stack runners").toMatch(/\$\{(stacks|clients)\[@\]/);
      expect(line).not.toMatch(/stack-(docker|podman|arm64)/);
    }
    // They are optional peers there (a late stack must not fail the shared runners), and every step
    // that uses the list reads it from STACK_ROLES first.
    const joins = lines.filter((text) => text.includes("mesh.sh join"));
    expect(joins).toHaveLength(2);
    for (const line of joins) {
      expect(line).toContain('"${stacks[@]/%/?}"');
    }
    const users = steps().filter((text) => text.includes("${stacks[@]"));
    expect(users.length).toBeGreaterThanOrEqual(4);
    for (const step of users) {
      expect(step).toContain('read -ra stacks <<<"$STACK_ROLES"');
    }
    // One profile for each stack, written and then shared, each time for every client.
    const profiles = steps().find((text) => text.includes("vpn.sh start"));
    expect(profiles).toContain('clients=("${stacks[@]/#/client-}")');
    expect(profiles).toContain('for client in "${clients[@]}"');
  });

  it("are named after their label", () => {
    expect(WORKFLOW).toContain("name: AceSwarm with real engines${{ matrix.label }}");
  });

  it("run their half of the suite in the step that runs the tests, and the arm64 job none of the halves", () => {
    const step = steps().find((text) => text.startsWith("Run the tests\n"));
    expect(step, "the step that runs the tests").toBeDefined();
    expect(step).toContain("E2E_PART: ${{ matrix.part }}");
    expect(step).toContain("if: matrix.arch != 'arm64'");
    const arm64Steps = steps().filter((text) => text.split("\n", 1)[0]?.includes("arm64") === true);
    expect(arm64Steps).toHaveLength(2);
    for (const arm64Step of arm64Steps) {
      expect(arm64Step).not.toContain("E2E_PART");
    }
  });

  it("have a mesh address of their own", () => {
    const addresses = stacks.map(({ role }) => meshIp(role));
    expect(new Set(addresses).size).toBe(stacks.length);
    for (const address of addresses) {
      expect(address).toMatch(/^192\.0\.2\.\d+$/);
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

describe("the jobs that make up the mesh", () => {
  // Each job of e2e.yml as its own text.
  const jobs = WORKFLOW.slice(WORKFLOW.indexOf("\njobs:\n"))
    .split(/^ {2}(?=\w+:$)/m)
    .slice(1);

  it("can sign in to the tailnet, and give the two secrets only to the steps that join and leave it", () => {
    expect(jobs).toHaveLength(3);
    expect(WORKFLOW.slice(0, WORKFLOW.indexOf("\njobs:\n"))).not.toContain("secrets.");
    for (const job of jobs) {
      expect(job).toMatch(/^ {6}id-token: write$/m);
      const [join, leave, ...others] = job.split(/^ {6}- /m).filter((step) => step.includes("secrets."));
      expect(others).toEqual([]);
      expect(join).toMatch(/^name: Join the tailnet$/m);
      expect(join).toContain("mesh.sh prepare");
      expect(leave).toMatch(/^name: Leave the tailnet$/m);
    }
  });

  it("leave the tailnet in their last step, whatever happened before", () => {
    for (const job of jobs) {
      const last = job.split(/^ {6}- /m).at(-1);
      expect(last).toContain("mesh.sh leave");
      expect(last).toContain("if: always()");
      // Tests that passed must not fail over it.
      expect(last).toContain("continue-on-error: true");
    }
  });
});
