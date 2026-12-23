import { expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/exec.ts";
import { Firewall } from "../src/network.ts";

/** Records the iptables rules the firewall adds to the forwarding chains. */
function recorder() {
  const rules: string[] = [];
  const runner: CommandRunner = {
    run: (_command: string, args: string[]): Promise<CommandResult> => {
      const rule = args.slice(2).join(" ");
      if (rule.startsWith("-A ACESWARM-FWD") || rule.startsWith("-A ACESWARM-DST")) {
        rules.push(rule);
      }
      return Promise.resolve({ stdout: "", stderr: "", code: 0 });
    },
  };
  return { runner, rules };
}

it("drops engine connections to private addresses before any engine is allowed out", async () => {
  const { runner, rules } = recorder();
  const firewall = new Firewall(runner, "172.31.250.0/24");
  await firewall.init("eth2");
  await firewall.allow("172.31.250.130", "eth0");

  const jump = rules.indexOf("-A ACESWARM-FWD -s 172.31.250.0/24 -j ACESWARM-DST");
  const accept = rules.indexOf("-A ACESWARM-FWD -s 172.31.250.130/32 -o eth0 -j ACCEPT");
  expect(jump).toBeGreaterThan(-1);
  expect(accept).toBeGreaterThan(jump);
  // Every private network is dropped, with no exception ahead of it. Written out rather than taken
  // from PRIVATE_NETWORKS, so that a range missing from it fails here.
  const dropped = [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16", // Rootless Podman's address for the host, where the published ports are.
    "172.16.0.0/12",
    "192.168.0.0/16",
    "224.0.0.0/4",
    "240.0.0.0/4",
  ];
  expect(rules.filter((rule) => rule.startsWith("-A ACESWARM-DST"))).toEqual(
    dropped.map((network) => `-A ACESWARM-DST -d ${network} -j DROP`),
  );
});

it("keeps one jump, after the reply accept and before every engine, when the gateway sets up again", async () => {
  const { runner, rules } = recorder();
  const firewall = new Firewall(runner, "172.31.250.0/24");
  await firewall.init("eth2");
  rules.length = 0; // init flushes the chains, so only the second set of rules is in place.
  await firewall.init("eth2");
  await firewall.allow("172.31.250.130", "eth0");

  const forward = rules.filter((rule) => rule.startsWith("-A ACESWARM-FWD"));
  expect(forward.filter((rule) => rule.endsWith("-j ACESWARM-DST"))).toHaveLength(1);
  expect(forward).toEqual([
    "-A ACESWARM-FWD -d 172.31.250.0/24 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
    "-A ACESWARM-FWD -s 172.31.250.0/24 -j ACESWARM-DST",
    "-A ACESWARM-FWD -s 172.31.250.130/32 -o eth0 -j ACCEPT",
  ]);
});

/** An iptables that holds the chain the masquerading is in, and notes what it held after every command. */
function natTable() {
  const rules: string[] = [];
  const history: string[][] = [];
  const runner: CommandRunner = {
    run: (_command: string, args: string[]): Promise<CommandResult> => {
      const [table, name, action = "", chain, ...rule] = args.slice(2);
      let code = 0;
      let stdout = "";
      if (table === "-t" && name === "nat" && chain === "ACESWARM-NAT") {
        const spec = rule.join(" ");
        switch (action) {
          case "-F": {
            rules.length = 0;
            break;
          }
          case "-A": {
            rules.push(spec);
            break;
          }
          case "-D": {
            code = rules.includes(spec) ? 0 : 1;
            if (code === 0) {
              rules.splice(rules.indexOf(spec), 1);
            }
            break;
          }
          case "-C": {
            code = rules.includes(spec) ? 0 : 1;
            break;
          }
          case "-S": {
            stdout = ["-N ACESWARM-NAT", ...rules.map((line) => `-A ACESWARM-NAT ${line}`), ""].join("\n");
            break;
          }
          default: {
            break;
          }
        }
        history.push([...rules]);
      }
      return Promise.resolve({ stdout, stderr: "", code });
    },
  };
  return { runner, rules, history };
}

const masquerade = (iface: string): string => `-s 172.31.250.0/24 -o ${iface} -j MASQUERADE`;

it("never takes away the masquerading of an interface that stays, as the gateway reloads", async () => {
  const { runner, rules, history } = natTable();
  const firewall = new Firewall(runner, "172.31.250.0/24");
  await firewall.init("eth2");
  await firewall.setOutputs(["eth0", "aswg0"]);
  const without = (...ifaces: string[]): string[][] =>
    history.splice(0).filter((held) => ifaces.some((iface) => !held.includes(masquerade(iface))));
  history.length = 0;

  await firewall.setOutputs(["eth0", "aswg0"]);
  await firewall.setOutputs(["eth0", "aswg0", "aswg1"]);
  expect(without("eth0", "aswg0")).toEqual([]);

  await firewall.setOutputs(["eth0", "aswg1"]);
  expect(without("eth0", "aswg1")).toEqual([]);
  expect(rules).toEqual([masquerade("eth0"), masquerade("aswg1")]);
});

it("lets an engine out only through an interface that is masqueraded already", async () => {
  const { runner, rules } = natTable();
  const heldAtAccept: string[][] = [];
  const watching: CommandRunner = {
    run: (command, args) => {
      if (args.includes("172.31.250.130/32") && args.includes("ACCEPT")) {
        heldAtAccept.push([...rules]);
      }
      return runner.run(command, args);
    },
  };
  const firewall = new Firewall(watching, "172.31.250.0/24");
  await firewall.init("eth2");
  await firewall.allow("172.31.250.130", "aswg0");

  expect(heldAtAccept).toEqual([[masquerade("aswg0")]]);
});

it("starts with no masquerading left from before", async () => {
  const { runner, rules } = natTable();
  rules.push(masquerade("eth9"));

  await new Firewall(runner, "172.31.250.0/24").init("eth2");

  expect(rules).toEqual([]);
});

it("stops masquerading for the direct interface once it is no longer an output", async () => {
  const { runner, rules } = natTable();
  const firewall = new Firewall(runner, "172.31.250.0/24");
  await firewall.init("eth2");
  await firewall.setOutputs(["eth0", "aswg0"]);

  await firewall.setOutputs(["aswg0"]);

  expect(rules).toEqual([masquerade("aswg0")]);
});
