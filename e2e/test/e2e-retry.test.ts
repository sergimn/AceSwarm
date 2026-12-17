import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const WORKFLOWS = join(import.meta.dirname, "../../.github/workflows");
const JOB = readFileSync(join(WORKFLOWS, "e2e-retry-job.yml"), "utf8");
const CALLER = readFileSync(join(WORKFLOWS, "e2e-retry.yml"), "utf8");
const E2E = readFileSync(join(WORKFLOWS, "e2e.yml"), "utf8");

const STEP = /^ {6}STEP: (.+)$/m.exec(JOB)?.[1] ?? "";
const MAX_ATTEMPTS = /^ {6}MAX_ATTEMPTS: (\d+)$/m.exec(JOB)?.[1] ?? "";
const RATE_LIMIT_MESSAGE =
  "gh: API rate limit exceeded for installation. If you reach out to GitHub Support for help, please include the request ID 1640:37BBCD:1DB526A:55AECE9:6B239C2C and timestamp 2026-12-17 08:24:12 UTC. (HTTP 403)";

/** The shell script of the job's step, without the indentation that the workflow gives it. */
function retryScript(): string {
  const lines = JOB.split("\n");
  const start = lines.findIndex((line) => /^ {8}run: \|$/.test(line));
  expect(start, "the script of the retry step").toBeGreaterThan(0);
  const rest = lines.slice(start + 1);
  const body: string[] = [];
  for (const line of rest) {
    if (line.trim() !== "" && !line.startsWith(" ".repeat(10))) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

interface Scenario {
  /** Whether the attempt that finished failed at the NAT step. */
  natFailure?: boolean;
  /** The run that `gh run list` finds newest for the branch. */
  newest?: { id: string; attempt: string };
  /** What the first calls to the API answer, one each: an error message, or "ok" for an answer that works. */
  failures?: string[];
  /** What `gh api rate_limit` answers: the requests left and when the limit resets (seconds from now). */
  limit?: { remaining: number; resetIn: number };
  env?: Record<string, string>;
}

interface Outcome {
  status: number | null;
  /** The gh calls, as typed, except for the questions about the rate limit. */
  calls: string[];
  /** How long it slept each time, in seconds. */
  sleeps: number[];
  /** What it printed. */
  log: string;
  githubOutput: string;
}

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Runs the script with a `gh` that answers from a scenario and a `sleep` that doesn't wait. */
function run(scenario: Scenario = {}): Outcome {
  const directory = mkdtempSync(join(tmpdir(), "e2e-retry-"));
  directories.push(directory);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const { natFailure = true, newest = { id: "100", attempt: "2" }, failures = [], limit, env = {} } = scenario;

  const jobs = {
    jobs: [
      { name: "WireGuard server", steps: [{ name: "Join the mesh", conclusion: "cancelled" }] },
      {
        name: "AceSwarm with real engines (Podman, part 1)",
        steps: [{ name: STEP, conclusion: natFailure ? "failure" : "success" }],
      },
    ],
  };
  writeFileSync(join(directory, "jobs.json"), JSON.stringify(jobs));
  writeFileSync(
    join(directory, "newest.json"),
    JSON.stringify([{ databaseId: Number(newest.id), attempt: Number(newest.attempt) }]),
  );
  writeFileSync(join(directory, "failures.txt"), failures.map((message) => `${message}\n`).join(""));
  const now = Math.floor(Date.now() / 1000);
  const core =
    limit === undefined
      ? { limit: 1000, remaining: 1000, reset: 9_999_999_999 }
      : { limit: 1000, remaining: limit.remaining, reset: now + limit.resetIn };
  writeFileSync(join(directory, "limit.json"), JSON.stringify({ resources: { core } }));

  // The first lines of failures.txt are what the API answers to the first calls, one line each. An
  // answer goes through the script's own --jq filter, so that the filters are tested as well.
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
filter=""
for ((i = 1; i < $#; i++)); do
  if [[ "\${!i}" == --jq ]]; then
    next=$((i + 1))
    filter="\${!next}"
  fi
done
answer() {
  if [[ -n "$filter" ]]; then jq -r "$filter" "$1"; else cat "$1"; fi
}
if [[ "$1 $2" == "api rate_limit" ]]; then answer "$FAKE/limit.json"; exit 0; fi
echo "$*" >>"$FAKE/calls.log"
if [[ -s "$FAKE/failures.txt" ]]; then
  reply="$(head -n 1 "$FAKE/failures.txt")"
  tail -n +2 "$FAKE/failures.txt" >"$FAKE/failures.tmp"
  mv "$FAKE/failures.tmp" "$FAKE/failures.txt"
  if [[ "$reply" != ok ]]; then
    echo "$reply" >&2
    exit 1
  fi
fi
case "$1 $2" in
  "api repos/"*) answer "$FAKE/jobs.json" ;;
  "run list") answer "$FAKE/newest.json" ;;
  "run rerun") ;;
  *) echo "unexpected call: $*" >&2; exit 99 ;;
esac
`,
  );
  writeFileSync(join(bin, "sleep"), '#!/usr/bin/env bash\necho "$1" >>"$FAKE/sleeps.log"\n');
  chmodSync(join(bin, "gh"), 0o755);
  chmodSync(join(bin, "sleep"), 0o755);
  const script = join(directory, "retry.sh");
  writeFileSync(script, retryScript());
  const githubOutput = join(directory, "github-output");
  writeFileSync(githubOutput, "");

  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
    encoding: "utf8",
    // A script that loops for ever would block the test, which vitest can't interrupt.
    timeout: 30_000,
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      FAKE: directory,
      GITHUB_OUTPUT: githubOutput,
      GH_REPO: "owner/repo",
      RUN_ID: "100",
      ATTEMPT: "2",
      BRANCH: "renovate/some-branch",
      STEP,
      MAX_ATTEMPTS,
      WAIT_SECONDS: "600",
      LAST_RESORT: "false",
      ...env,
    },
  });
  const read = (name: string): string => {
    try {
      return readFileSync(join(directory, name), "utf8");
    } catch {
      return "";
    }
  };
  return {
    status: result.status,
    calls: read("calls.log").split("\n").filter(Boolean),
    sleeps: read("sleeps.log").split("\n").filter(Boolean).map(Number),
    log: `${result.stdout}${result.stderr}`,
    githubOutput: readFileSync(githubOutput, "utf8"),
  };
}

const rerunCalls = (outcome: Outcome): string[] => outcome.calls.filter((call) => call.startsWith("run rerun"));

describe("E2E retry", () => {
  it("looks for the step that e2e.yml has", () => {
    expect(STEP).not.toBe("");
    expect(E2E).toContain(`name: ${STEP}\n`);
  });

  it("takes the run, its attempt and its branch from the run that finished, and hands over what the step prints", () => {
    expect(JOB).toContain("RUN_ID: ${{ github.event.workflow_run.id }}");
    expect(JOB).toContain("ATTEMPT: ${{ github.event.workflow_run.run_attempt }}");
    expect(JOB).toContain("BRANCH: ${{ github.event.workflow_run.head_branch }}");
    expect(JOB).toContain("WAIT_SECONDS: ${{ inputs.wait-seconds }}");
    expect(JOB).toContain("LAST_RESORT: ${{ inputs.last-resort }}");
    // The step that says "rate-limited=true" is the one that the job's output and the workflow's read.
    expect(JOB).toMatch(/^ {8}id: rerun$/m);
    expect(JOB).toContain("rate-limited: ${{ steps.rerun.outputs.rate-limited }}");
    expect(JOB).toContain("value: ${{ jobs.retry.outputs.rate-limited }}");
    expect(retryScript()).toContain('echo "rate-limited=true" >>"$GITHUB_OUTPUT"');
  });

  it("re-runs a run that stopped at a NAT, once", () => {
    const outcome = run();
    expect(outcome.status).toBe(0);
    expect(rerunCalls(outcome)).toEqual(["run rerun 100"]);
    expect(outcome.sleeps).toEqual([]);
    expect(outcome.log).toContain(`Starting attempt 3 of ${MAX_ATTEMPTS}`);
    expect(outcome.githubOutput).toBe("");
  });

  it("leaves a run alone that failed anywhere else, that a newer run replaced, or that somebody re-ran", () => {
    expect(rerunCalls(run({ natFailure: false }))).toEqual([]);
    expect(rerunCalls(run({ newest: { id: "101", attempt: "1" } }))).toEqual([]);
    const reRan = run({ newest: { id: "100", attempt: "3" } });
    expect(reRan.status).toBe(0);
    expect(rerunCalls(reRan)).toEqual([]);
    expect(reRan.log).toContain("Attempt 3 of run 100 has already started");
  });

  it("gives up at the last attempt that GitHub allows", () => {
    const outcome = run({ env: { ATTEMPT: MAX_ATTEMPTS }, newest: { id: "100", attempt: MAX_ATTEMPTS } });
    expect(outcome.status).toBe(0);
    expect(rerunCalls(outcome)).toEqual([]);
    expect(outcome.log).toContain(`giving up at ${MAX_ATTEMPTS} attempts`);
  });

  it("fails on an error that is not a rate limit, without waiting", () => {
    const outcome = run({ failures: ["gh: Resource not accessible by integration (HTTP 403)"] });
    expect(outcome.status).toBe(1);
    expect(outcome.sleeps).toEqual([]);
    expect(rerunCalls(outcome)).toEqual([]);
  });

  describe("when the API's rate limit is used up", () => {
    it("waits for it to reset, then goes on where it was", () => {
      const outcome = run({ failures: [RATE_LIMIT_MESSAGE], limit: { remaining: 0, resetIn: 120 } });
      expect(outcome.status).toBe(0);
      expect(outcome.sleeps).toHaveLength(1);
      // The reset time and five seconds more, less the seconds that went by before the script asked.
      expect(outcome.sleeps[0]).toBeGreaterThanOrEqual(120);
      expect(outcome.sleeps[0]).toBeLessThanOrEqual(125);
      expect(rerunCalls(outcome)).toEqual(["run rerun 100"]);
      expect(outcome.log).toContain("rate limit is used up until");
    });

    it("starts over after the wait, because the run can be replaced meanwhile", () => {
      // The jobs and the newest run answer, and the re-run itself is refused.
      const outcome = run({ failures: ["ok", "ok", RATE_LIMIT_MESSAGE], limit: { remaining: 0, resetIn: 60 } });
      expect(outcome.status).toBe(0);
      expect(outcome.sleeps).toHaveLength(1);
      expect(outcome.calls.map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual([
        "api repos/owner/repo/actions/runs/100/attempts/2/jobs?per_page=100",
        "run list",
        "run rerun",
        "api repos/owner/repo/actions/runs/100/attempts/2/jobs?per_page=100",
        "run list",
        "run rerun",
      ]);
    });

    it("does not re-run a run that somebody re-ran during the wait", () => {
      const outcome = run({
        failures: [RATE_LIMIT_MESSAGE],
        limit: { remaining: 0, resetIn: 60 },
        newest: { id: "100", attempt: "3" },
      });
      expect(outcome.status).toBe(0);
      expect(outcome.sleeps).toHaveLength(1);
      expect(rerunCalls(outcome)).toEqual([]);
    });

    it("hands over when the reset is further away than it may wait", () => {
      const outcome = run({ failures: [RATE_LIMIT_MESSAGE], limit: { remaining: 0, resetIn: 1800 } });
      expect(outcome.status).toBe(0);
      expect(outcome.sleeps).toEqual([]);
      expect(rerunCalls(outcome)).toEqual([]);
      expect(outcome.githubOutput).toBe("rate-limited=true\n");
    });

    it("fails if it was the last resort, so that the run shows red", () => {
      const outcome = run({
        failures: [RATE_LIMIT_MESSAGE],
        limit: { remaining: 0, resetIn: 5000 },
        env: { LAST_RESORT: "true", WAIT_SECONDS: "3900" },
      });
      expect(outcome.status).toBe(1);
      expect(outcome.githubOutput).toBe("");
      expect(outcome.log).toContain("::error::");
    });

    it("waits for as long as the reset is away when the last resort may wait that long", () => {
      const outcome = run({
        failures: [RATE_LIMIT_MESSAGE],
        limit: { remaining: 0, resetIn: 3500 },
        env: { LAST_RESORT: "true", WAIT_SECONDS: "3900" },
      });
      expect(outcome.status).toBe(0);
      expect(outcome.sleeps[0]).toBeGreaterThanOrEqual(3500);
      expect(rerunCalls(outcome)).toEqual(["run rerun 100"]);
    });

    it("waits a minute, then two, when a limit on too many requests names no reset", () => {
      const secondary = "gh: You have exceeded a secondary rate limit. Please wait a few minutes (HTTP 403)";
      const outcome = run({ failures: [secondary, secondary, "gh: HTTP 429: Too Many Requests"] });
      expect(outcome.status).toBe(0);
      expect(outcome.sleeps).toEqual([60, 120, 240]);
      expect(rerunCalls(outcome)).toEqual(["run rerun 100"]);
    });

    it("hands over when waits for a limit with no reset add up to more than it may wait", () => {
      const secondary = "gh: You have exceeded a secondary rate limit (HTTP 403)";
      // 60 + 120 + 240 s is within 600 s, and the next wait, of 300 s, is not.
      const outcome = run({ failures: Array.from({ length: 5 }, () => secondary) });
      expect(outcome.status).toBe(0);
      expect(outcome.sleeps).toEqual([60, 120, 240]);
      expect(outcome.githubOutput).toBe("rate-limited=true\n");
    });
  });
});

describe("E2E retry workflows", () => {
  it("hand a run that the first job could not wait for to a job with no runner time limit of 15 minutes", () => {
    expect(CALLER).toMatch(/runner: ubuntu-slim\n\s+wait-seconds: (\d+)\n\s+timeout-minutes: (\d+)/);
    const [, quickWait, quickTimeout] = /wait-seconds: (\d+)\n\s+timeout-minutes: (\d+)/.exec(CALLER) ?? [];
    // ubuntu-slim stops a job at 15 minutes.
    expect(Number(quickTimeout)).toBeLessThan(15);
    expect(Number(quickWait)).toBeLessThan(Number(quickTimeout) * 60);
    expect(CALLER).toContain("needs.retry.outputs.rate-limited == 'true'");
    const patient =
      /runner: ubuntu-26\.04\n\s+wait-seconds: (\d+)\n\s+timeout-minutes: (\d+)\n\s+last-resort: true/.exec(CALLER);
    expect(patient, "the patient job").not.toBeNull();
    // The hourly limit resets within 3600 s, and the job has to be allowed to wait that long.
    expect(Number(patient?.[1])).toBeGreaterThan(3600);
    expect(Number(patient?.[2]) * 60).toBeGreaterThan(Number(patient?.[1]));
  });
});
