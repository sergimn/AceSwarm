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
