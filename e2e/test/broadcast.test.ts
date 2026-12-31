import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPOSITORY = join(import.meta.dirname, "../..");

/** The image, digest included, that a stage of one of the Dockerfiles starts from. */
function imageOf(dockerfile: string, stage: string): string {
  const lines = readFileSync(join(REPOSITORY, dockerfile), "utf8").split("\n");
  const line = lines.find((text) => text.startsWith("FROM ") && text.endsWith(` AS ${stage}`));
  expect(line, `the stage ${stage} of ${dockerfile}`).toBeDefined();
  return line!.split(" ", 2)[1]!;
}

describe("broadcast.sh", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "aceswarm-broadcast-"));
    // Writes down what it is asked to do, one line for each call.
    writeFileSync(join(directory, "docker"), `#!/bin/sh\necho "$*" >>"${join(directory, "docker.log")}"\n`);
    chmodSync(join(directory, "docker"), 0o755);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** Runs broadcast.sh with the fake docker, and returns what that was asked to do. */
  function dockerCalls(args: string[], env: Record<string, string> = {}): string {
    const result = spawnSync("bash", [join(REPOSITORY, "e2e/broadcast.sh"), ...args], {
      encoding: "utf8",
      // Another directory: the script has to find the Dockerfiles from where it is itself.
      cwd: directory,
      env: { PATH: `${directory}:${process.env["PATH"] ?? ""}`, BC_DIR: directory, ...env },
    });
    expect(result.status, result.stderr).toBe(0);
    return readFileSync(join(directory, "docker.log"), "utf8");
  }

  it("makes the broadcasts with the ffmpeg image of the Dockerfile", () => {
    expect(dockerCalls(["input", "1"])).toContain(` ${imageOf("Dockerfile", "ffmpeg")} -hide_banner `);
  });

  it("reads a broadcast's content ID with the x86_64 engine image of the engine's Dockerfile", () => {
    // One broadcast that is live already, as far as the script can tell: its files and its engine's log.
    writeFileSync(join(directory, "count"), "1\n");
    mkdirSync(join(directory, "1/publish"), { recursive: true });
    mkdirSync(join(directory, "1/cache"));
    writeFileSync(join(directory, "1/publish/bc1.acelive"), "transport file");
    writeFileSync(join(directory, `1/cache/live.${"a".repeat(40)}.0`), "");
    writeFileSync(
      join(directory, "docker"),
      `#!/bin/sh
echo "$*" >>"${join(directory, "docker.log")}"
case "$1" in
  logs) echo "stream status changed: -1->1" ;;
  run) echo '{"content_id": "${"b".repeat(40)}"}' ;;
esac
`,
    );
    expect(dockerCalls(["wait"])).toContain(
      ` ${imageOf("engine/Dockerfile", "engine-amd64")} --get-file-info-with-id `,
    );
  });

  it("takes another image from the environment", () => {
    expect(dockerCalls(["input", "1"], { BROADCAST_FFMPEG_IMAGE: "example/ffmpeg:1" })).toContain(" example/ffmpeg:1 ");
  });
});

it("dockerfile-image.sh fails when the Dockerfile has no such stage", () => {
  const script = join(REPOSITORY, "scripts/dockerfile-image.sh");
  const result = spawnSync("bash", [script, join(REPOSITORY, "Dockerfile"), "missing"], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain('no line "FROM <image> AS missing"');
});
