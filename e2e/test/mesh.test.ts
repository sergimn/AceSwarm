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

/** A time as Tailscale's API writes it. */
function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d+/, "");
}

describe("mesh.sh", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "mesh-"));
    mkdirSync(join(directory, "bin"));
    // Stand-ins for what needs a real runner: the tailnet, the interface and the other runners. From its
    // second look on, `tailscale status` shows the devices of later.json, if a test wrote one. With
    // ANSWER_AFTER, nobody answers a ping before the VXLAN has that peer too. Signing in waits for tailscaled,
    // which `prepare` starts in the background.
    const programs = {
      sudo: 'exec env "$@"',
      tailscale: `case "$1" in
        status) cat status.json; [[ ! -e later.json ]] || mv later.json status.json ;;
        ip) echo 100.64.0.7 ;;
        netcheck) echo '{"MappingVariesByDestIP": true}' ;;
        up)
          echo "$*" >up.log
          timeout 10 bash -c 'until [[ -s tailscaled.args ]]; do sleep 0.02; done'
          echo "$TAILSCALE_SAYS"
          [[ -z "$TAILSCALE_SAYS" ]]
          ;;
      esac`,
      ip: 'echo "$*" >>ip.log',
      bridge: 'echo "$*" >>bridge.log',
      ping: 'grep -qxF "${!#}" answering && grep -q "dst ${ANSWER_AFTER:-}" bridge.log',
      curl: `case "$*" in
        *DELETE*) echo "\${!#}" >>deleted.log; [[ "\${!#}" != */"\${REFUSED:-}" ]] ;;
        */oauth/token-exchange) echo '{"access_token": "the-access-token"}' ;;
        */tailnet/-/devices) [[ -z "\${NO_LIST:-}" ]] && cat api.json ;;
        *) echo '{"value": "the-token"}' ;;
      esac`,
      docker: "",
      install: "",
      tailscaled: 'echo "$*" >tailscaled.args',
      python3: "",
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

  function writeDevices(file: string, devices: Record<string, unknown>[]): void {
    const peers = Object.fromEntries(devices.map((peer, index) => [`key${String(index)}`, peer]));
    writeFileSync(join(directory, file), JSON.stringify({ Peer: peers }));
  }

  function run(args: string[], devices: Record<string, unknown>[], answering: string[], env = {}) {
    writeDevices("status.json", devices);
    writeFileSync(join(directory, "answering"), answering.map((ip) => `${ip}\n`).join(""));
    const result = spawnSync("bash", [MESH_SH, ...args], {
      encoding: "utf8",
      cwd: directory,
      env: {
        PATH: `${join(directory, "bin")}:${process.env["PATH"] ?? ""}`,
        MESH_DIR: directory,
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "2",
        MESH_TRIES: "1",
        // Looks for its peers once, and pings each one once.
        MESH_WAIT_SECONDS: "0",
        MESH_HANDSHAKE_SECONDS: "-1",
        ...env,
      },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  /** What the VXLAN was told, line by line: which hardware address is behind which address of the tailnet. */
  function entries(): string[] {
    return readFileSync(join(directory, "bridge.log"), "utf8").trim().split("\n");
  }

  /** The devices that were removed through Tailscale's API. */
  function deleted(): string[] {
    return readFileSync(join(directory, "deleted.log"), "utf8")
      .trim()
      .split("\n")
      .map((url) => url.replace("https://api.tailscale.com/api/v2/device/", ""));
  }

  const WG = device("aceswarm-e2e-77-2-wg", "100.64.0.1");
  const SOURCE = device("aceswarm-e2e-77-2-source", "100.64.0.2");

  it("joins the runners of its own run and attempt, and prints no address of the tailnet", () => {
    const others = [device("aceswarm-e2e-77-1-wg", "100.64.0.8"), device("laptop", "100.64.0.9")];
    const result = run(["join", "stack-docker-1", "wg", "source"], [...others, WG, SOURCE], ["192.0.2.1", "192.0.2.2"]);
    expect(result.status).toBe(0);
    // Each peer's own hardware address, and the one that stands for everybody.
    expect(entries()).toEqual([
      "fdb append 02:00:c0:00:02:01 dev e2e-mesh dst 100.64.0.1",
      "fdb append 00:00:00:00:00:00 dev e2e-mesh dst 100.64.0.1",
      "fdb append 02:00:c0:00:02:02 dev e2e-mesh dst 100.64.0.2",
      "fdb append 00:00:00:00:00:00 dev e2e-mesh dst 100.64.0.2",
    ]);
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

  it("waits for a runner that shows up later", () => {
    writeDevices("later.json", [WG, SOURCE]);
    const result = run(["join", "stack-docker-1", "wg", "source"], [SOURCE], ["192.0.2.1", "192.0.2.2"], {
      MESH_WAIT_SECONDS: "60",
    });
    expect(result.status).toBe(0);
    expect(readFileSync(join(directory, "joined"), "utf8")).toBe("source\nwg\n");
  });

  it("adds every runner it sees before any of them answers", () => {
    // They wait for each other: a runner answers only those that it has added.
    const result = run(["join", "stack-docker-1", "wg", "source"], [WG, SOURCE], ["192.0.2.1", "192.0.2.2"], {
      ANSWER_AFTER: "100.64.0.2",
      MESH_HANDSHAKE_SECONDS: "5",
    });
    expect(result.status).toBe(0);
    expect(readFileSync(join(directory, "joined"), "utf8")).toBe("source\nwg\n");
  });

  it("says which runners have left", () => {
    writeFileSync(join(directory, "joined"), "wg\nsource\n");
    const result = run(["status"], [WG], []);
    expect(result.output).toBe("wg: relayed, 5 MB received, 0 MB sent\nsource: has left\n");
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
    // The one that doesn't answer is taken out again, so it can't join later unnoticed.
    expect(entries().slice(-2)).toEqual([
      "fdb del 02:00:c0:00:02:06 dev e2e-mesh dst 100.64.0.6",
      "fdb del 00:00:00:00:00:00 dev e2e-mesh dst 100.64.0.6",
    ]);
    expect(result.output).toContain("the stack-arm64 runner never showed up");
  });

  const IDENTITY = {
    TS_CLIENT_ID: "client",
    TS_AUDIENCE: "audience",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.invalid",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
    TAILSCALE_SAYS: "",
  };

  it("joins as a regular device that takes nothing from the tailnet, and answers nobody until `join` adds them", () => {
    const result = run(["prepare", "source"], [], [], IDENTITY);
    expect(result.status).toBe(0);
    const up = readFileSync(join(directory, "up.log"), "utf8");
    expect(up).toContain("--client-id=client?ephemeral=false&preauthorized=true --id-token=the-token");
    expect(up).toContain("--advertise-tags=tag:ci --hostname=aceswarm-e2e-77-2-source");
    expect(up).toContain("--accept-dns=false --accept-routes=false");
    expect(result.output).toContain("::add-mask::the-token\n");
    // By this name, `leave` finds the device.
    expect(readFileSync(join(directory, "name"), "utf8")).toBe("aceswarm-e2e-77-2-source\n");
    // With `--state=mem:`, the device would be ephemeral all the same.
    expect(readFileSync(join(directory, "tailscaled.args"), "utf8")).toBe("\n");
    expect(result.output).toContain("joined the tailnet as source (its NAT picks a port per destination: true)");
    const interfaceLog = readFileSync(join(directory, "ip.log"), "utf8");
    expect(interfaceLog).toMatch(/^link add e2e-mesh address 02:00:c0:00:02:02 type vxlan .* nolearning$/m);
    expect(interfaceLog).toContain("address add 192.0.2.2/24 dev e2e-mesh");
  });

  it("takes what names the tailnet out of what Tailscale says", () => {
    const says =
      "sorry owner@example.com and owner@github, see https://login.tailscale.com/a/123 (laptop.tail1234.ts.net, 100.64.0.9, fd7a:115c:a1e0::9)";
    const result = run(["prepare", "wg"], [], [], { ...IDENTITY, TAILSCALE_SAYS: says });
    expect(result.status).toBe(1);
    expect(result.output).toContain("sorry <account> and <account>, see <link> (<name>, <address>, <address>)");
    expect(result.output).not.toMatch(/owner|login\.tailscale|laptop|100\.64\.|fd7a:/);
  });

  describe("leave", () => {
    beforeEach(() => {
      const devices = [
        { nodeId: "crashed", hostname: "aceswarm-e2e-70-1-wg", created: hoursAgo(3) },
        { nodeId: "running", hostname: "aceswarm-e2e-78-1-wg", created: hoursAgo(1.5) },
        { nodeId: "nameless", hostname: "", created: hoursAgo(1000) },
        { nodeId: "own", hostname: "aceswarm-e2e-77-2-wg", created: hoursAgo(1) },
        { nodeId: "laptop", hostname: "laptop", created: hoursAgo(1000) },
      ];
      writeFileSync(join(directory, "api.json"), JSON.stringify({ devices }));
      writeFileSync(join(directory, "name"), "aceswarm-e2e-77-2-wg\n");
    });

    it("removes this runner and those of runs that must be over, and nothing else", () => {
      const result = run(["leave"], [], [], IDENTITY);
      expect(result.status).toBe(0);
      expect(deleted()).toEqual(["own", "crashed"]);
      expect(result.output).toContain("left the tailnet");
      expect(result.output).toContain("::add-mask::the-token\n::add-mask::the-access-token\n");
      // The tokens are only there for GitHub to mask them.
      expect(result.output.replaceAll(/^::add-mask::.*$/gm, "")).not.toMatch(/token|laptop|crashed/);
    });

    it("does the same for the others if this runner never joined", () => {
      rmSync(join(directory, "name"));
      const result = run(["leave"], [], [], IDENTITY);
      expect(result.status).toBe(0);
      expect(deleted()).toEqual(["crashed"]);
      expect(result.output).toContain("this runner was not in the tailnet");
    });

    it("doesn't mind when another job removed an old one first", () => {
      const result = run(["leave"], [], [], { ...IDENTITY, REFUSED: "crashed" });
      expect(result.status).toBe(0);
      expect(result.output).toContain("left the tailnet");
      expect(result.output).not.toContain("::warning");
    });

    it.each([
      ["remove this runner", { REFUSED: "own" }],
      ["read which devices there are", { NO_LIST: "yes" }],
    ])("warns when it can't %s", (_, env) => {
      const result = run(["leave"], [], [], { ...IDENTITY, ...env });
      expect(result.status).toBe(1);
      expect(result.output).not.toContain("left the tailnet");
      expect(result.output).toContain("::warning title=Still in the tailnet::");
    });
  });

  it("explains itself in full when it gets no command", () => {
    const result = run([], [], []);
    expect(result.status).toBe(2);
    expect(result.output).toMatch(
      /^# Joins the GitHub-hosted runners.*\bprints an address or a name of the tailnet\.\n$/s,
    );
  });

  it("says why it can't join the tailnet without an identity", () => {
    const result = run(["prepare", "wg"], [], []);
    expect(result.status).toBe(1);
    expect(result.output).toContain("no Tailscale identity");
  });
});
