import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const MESH_SH = join(import.meta.dirname, "../mesh.sh");

/** A device of the tailnet, as `tailscale status --json` lists it (the fields that mesh.sh reads). */
function device(name: string, address: string, online = true): Record<string, unknown> {
  return {
    HostName: name,
    Online: online,
    TailscaleIPs: [address, "fd7a:115c:a1e0::1"],
    CurAddr: "",
    RxBytes: 5_000_000,
    TxBytes: 0,
  };
}

describe("mesh.sh", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "mesh-"));
    mkdirSync(join(directory, "bin"));
    // Stand-ins for what needs a real runner: the tailnet, the interface and the other runners.
    const programs = {
      sudo: 'exec "$@"',
      tailscale: `cat "${directory}/status.json"`,
      bridge: `echo "$*" >>"${directory}/bridge.log"`,
      ping: `grep -qxF "\${!#}" "${directory}/answering"`,
    };
    for (const [name, script] of Object.entries(programs)) {
      const file = join(directory, "bin", name);
      writeFileSync(file, `#!/usr/bin/env bash\n${script}\n`);
      chmodSync(file, 0o755);
    }
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function run(args: string[], devices: Record<string, unknown>[], answering: string[]) {
    const peers = Object.fromEntries(devices.map((peer, index) => [`key${String(index)}`, peer]));
    writeFileSync(join(directory, "status.json"), JSON.stringify({ Peer: peers }));
    writeFileSync(join(directory, "answering"), answering.map((ip) => `${ip}\n`).join(""));
    const result = spawnSync("bash", [MESH_SH, ...args], {
      encoding: "utf8",
      env: {
        PATH: `${join(directory, "bin")}:${process.env["PATH"] ?? ""}`,
        MESH_DIR: directory,
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "2",
        // Looks for its peers once, and pings each one once or twice.
        MESH_WAIT_SECONDS: "0",
        MESH_HANDSHAKE_SECONDS: "-1",
      },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  /** The tailnet addresses that the VXLAN sends to. */
  function added(): string[] {
    const log = readFileSync(join(directory, "bridge.log"), "utf8");
    return log
      .matchAll(/dst (\S+)/g)
      .map((match) => match[1]!)
      .toArray();
  }

  const WG = device("aceswarm-e2e-77-2-wg", "100.64.0.1");
  const SOURCE = device("aceswarm-e2e-77-2-source", "100.64.0.2");

  it("joins the runners of its own run and attempt, and prints no address of the tailnet", () => {
    const others = [device("aceswarm-e2e-77-1-wg", "100.64.0.8"), device("laptop", "100.64.0.9")];
    const result = run(["join", "stack-docker-1", "wg", "source"], [...others, WG, SOURCE], ["192.0.2.1", "192.0.2.2"]);
    expect(result.status).toBe(0);
    expect(added()).toEqual(["100.64.0.1", "100.64.0.2"]);
    expect(readFileSync(join(directory, "joined"), "utf8")).toBe("wg\nsource\n");
    expect(result.output).toContain("wg: relayed, 5 MB received, 0 MB sent");
    expect(result.output).not.toMatch(/100\.64\.|fd7a:|laptop/);
  });

  it("fails without a runner it needs: one that is not there, or that doesn't answer", () => {
    const gone = run(["join", "stack-docker-1", "wg", "source"], [WG], ["192.0.2.1", "192.0.2.2"]);
    expect(gone.status).toBe(1);
    expect(gone.output).toContain("the source runner never showed up");
    const silent = run(["join", "stack-docker-1", "wg", "source"], [WG, SOURCE], ["192.0.2.1"]);
    expect(silent.status).toBe(1);
    expect(silent.output).toContain("no connectivity to source (192.0.2.2)");
  });

  it("leaves out an optional runner that is not there or doesn't answer", () => {
    const silent = device("aceswarm-e2e-77-2-stack-docker-2", "100.64.0.6");
    const offline = device("aceswarm-e2e-77-2-stack-arm64", "100.64.0.5", false);
    const result = run(
      ["join", "wg", "source", "stack-docker-1?", "stack-docker-2?", "stack-arm64?"],
      [SOURCE, silent, offline],
      ["192.0.2.2"],
    );
    expect(result.status).toBe(0);
    expect(readFileSync(join(directory, "joined"), "utf8")).toBe("source\n");
    expect(result.output).toContain("the stack-docker-1 runner never showed up");
    expect(result.output).toContain("leaving out stack-docker-2");
    expect(result.output).toContain("the stack-arm64 runner never showed up");
  });

  it("says why it can't join the tailnet without an identity", () => {
    const result = run(["prepare", "wg"], [], []);
    expect(result.status).toBe(1);
    expect(result.output).toContain("no Tailscale identity");
  });
});
