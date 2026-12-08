import { describe, expect, it } from "vitest";
import {
  area,
  areas,
  kind,
  parseSubject,
  settingsFiles,
  stripTrailers,
  type MergedPr,
} from "../../.claude/skills/release/pr-areas.ts";

function pr(files: string[], title = "Do something", author = "Someone"): MergedPr {
  return { number: 1, title, body: "", author, commit: "0123456789abcdef", files };
}

describe("the PR material for release notes", () => {
  it("names the part of AceSwarm a file is in", () => {
    expect(area("apps/ui/src/player.ts")).toBe("UI");
    expect(area("apps/ui/test/player.test.ts")).toBe("Tests");
    expect(area("apps/controller/src/standby.ts")).toBe("Controller");
    expect(area("monitoring/grafana/dashboards/aceswarm.json")).toBe("Grafana");
    expect(area("monitoring/prometheus/rules/aceswarm.yml")).toBe("Monitoring");
    expect(area(".env.example")).toBe("Settings");
    expect(area("e2e/tests/standby.spec.ts")).toBe("Tests");
    expect(area(".github/workflows/ci.yml")).toBe("CI");
    expect(area("eslint.config.ts")).toBe("Tooling");
  });

  it("tells what users may notice from internal work and dependency updates", () => {
    expect(kind(pr(["apps/controller/src/standby.ts", "apps/controller/test/standby.test.ts"]))).toBe("user");
    expect(kind(pr(["e2e/tests/standby.spec.ts", ".github/workflows/e2e.yml", "eslint.config.ts"]))).toBe("internal");
    expect(kind(pr(["engine/Dockerfile"], "Update busybox Docker tag to v1.38.0", "renovate[bot]"))).toBe(
      "dependencies",
    );
    expect(kind(pr(["package-lock.json"], "Lock file maintenance", "renovate[bot]"))).toBe("dependencies");
    expect(kind(pr(["apps/ui/src/grid.ts"], "Update the grid when a stream is added"))).toBe("user");
  });

  it("lists the areas in a fixed order, and the settings files a PR changes", () => {
    const changed = pr(["README.md", ".env.example", "apps/ui/src/a.ts", "compose.yaml"]);
    expect(areas(changed)).toEqual(["UI", "Settings", "Docs"]);
    expect(settingsFiles(changed)).toEqual([".env.example", "compose.yaml"]);
  });

  it("reads the PR's number from a squash commit and drops the trailers", () => {
    expect(parseSubject("Fix the thing (#12)")).toEqual({ title: "Fix the thing", number: 12 });
    expect(parseSubject("Fix the thing")).toEqual({ title: "Fix the thing", number: undefined });
    expect(
      stripTrailers("Why it changed.\n\nNote: keep this.\n\nCo-Authored-By: A <a@b>\nClaude-Session: https://x\n"),
    ).toBe("Why it changed.\n\nNote: keep this.");
  });
});
